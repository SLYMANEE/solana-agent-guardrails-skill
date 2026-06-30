/**
 * guardrails.ts — Pre-flight safety layer for AI agents signing Solana transactions
 *
 * Drop this into your agent's signing pipeline. Run `guardrails.runAll()` before
 * any agent-signed transaction. Block if any check fails.
 *
 * Catches:
 *   1. Decimal misreads (the Lobstar Wilde class of bug)
 *   2. Magnitude anomalies (statistically implausible amounts)
 *   3. Spend-limit breaches (daily cap + per-tx cap)
 *   4. Simulation mismatches (unexpected on-chain side effects)
 */

import {
  Connection,
  PublicKey,
  Transaction,
  VersionedTransaction,
} from '@solana/web3.js';
import {
  getMint,
  AccountLayout,
  TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
} from '@solana/spl-token';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface GuardrailsConfig {
  /** Hard cap per single transaction in USD equivalent */
  perTxLimitUsd: number;
  /** Rolling 24-hour spend cap in USD equivalent */
  dailyLimitUsd: number;
  /** Flag if humanAmount > rollingAverage * magnitudeThreshold */
  magnitudeThreshold: number;
  /** Number of past transactions to use for rolling average */
  lookbackCount: number;
  /** Whether to run the simulation diff check (adds ~200ms) */
  simulationEnabled: boolean;
  /** Resolve USD price for a mint. Return 1.0 for known stablecoins. */
  getPriceUsd: (mint: PublicKey) => Promise<number>;
  /** Optional: called when spend approaches dailyLimitUsd * alertAtPct */
  onAlert?: (alert: GuardrailAlert) => Promise<void>;
  /** Fraction of daily limit at which to fire alert (default: 0.8) */
  alertAtPctOfDailyLimit?: number;
  /** Spend tracker implementation (default: InMemorySpendTracker) */
  spendTracker?: SpendTracker;
}

export interface GuardrailCheckInput {
  /** The token mint being transferred */
  mint: PublicKey;
  /** Raw on-chain units (e.g. 1_000_000n for 1 USDC) */
  rawAmount: bigint;
  /** Human-readable amount the agent intends to send (e.g. 1.0) */
  humanAmount: number;
  /** The wallet signing the transaction */
  signerAddress: PublicKey;
  /** The built (but unsigned) transaction */
  transaction: Transaction | VersionedTransaction;
  /**
   * Sender's token account (ATA) for this mint. Required for the simulation
   * diff check to verify the on-chain balance change matches `rawAmount`.
   * If omitted, the simulation check only verifies the tx executes without
   * error (no strict balance diff is performed).
   */
  senderTokenAccount?: PublicKey;
  /** Recipient's token account (ATA). Optional — tracked for observability. */
  recipientTokenAccount?: PublicKey;
}

export interface GuardrailResult {
  passed: boolean;
  reason?: string;
  checksFailed: string[];
  usdValue: number;
  details: Record<string, unknown>;
}

export interface GuardrailAlert {
  type: 'daily_limit_approaching' | 'daily_limit_exceeded' | 'per_tx_limit_exceeded';
  pctUsed?: number;
  spent?: number;
  limit: number;
  usdValue: number;
}

export interface SpendTracker {
  getDailySpent(signerAddress: PublicKey, mint: PublicKey): Promise<number>;
  recordSpend(signerAddress: PublicKey, mint: PublicKey, usdAmount: number): Promise<void>;
  reset(signerAddress: PublicKey): Promise<void>;
}

// ---------------------------------------------------------------------------
// Known mint cache (avoid unnecessary RPC calls for well-known tokens)
// ---------------------------------------------------------------------------

const KNOWN_MINT_DECIMALS: Record<string, number> = {
  'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v': 6,  // USDC
  'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB': 6,  // USDT
  '2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo': 6,  // PYUSD
  'So11111111111111111111111111111111111111112':   9,  // Wrapped SOL
};

const KNOWN_STABLECOIN_PRICES: Record<string, number> = {
  'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v': 1.0,  // USDC
  'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB': 1.0,  // USDT
  '2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo': 1.0,  // PYUSD
};

// ---------------------------------------------------------------------------
// Default in-memory spend tracker
// ---------------------------------------------------------------------------

export class InMemorySpendTracker implements SpendTracker {
  private dailySpend = new Map<string, number>();
  private lastReset = new Map<string, number>();

  async getDailySpent(signer: PublicKey, mint: PublicKey): Promise<number> {
    const key = `${signer.toBase58()}:${mint.toBase58()}`;
    const lastReset = this.lastReset.get(key) ?? 0;
    if (Date.now() - lastReset > 86_400_000) {
      this.dailySpend.set(key, 0);
      this.lastReset.set(key, Date.now());
    }
    return this.dailySpend.get(key) ?? 0;
  }

  async recordSpend(signer: PublicKey, mint: PublicKey, usdAmount: number): Promise<void> {
    const key = `${signer.toBase58()}:${mint.toBase58()}`;
    const current = await this.getDailySpent(signer, mint);
    this.dailySpend.set(key, current + usdAmount);
  }

  async reset(signer: PublicKey): Promise<void> {
    for (const key of this.dailySpend.keys()) {
      if (key.startsWith(signer.toBase58())) {
        this.dailySpend.delete(key);
        this.lastReset.delete(key);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// GuardrailsEngine
// ---------------------------------------------------------------------------

export class GuardrailsEngine {
  private spendTracker: SpendTracker;

  constructor(
    private connection: Connection,
    private config: GuardrailsConfig,
  ) {
    this.spendTracker = config.spendTracker ?? new InMemorySpendTracker();
  }

  /**
   * Run all configured guardrail checks.
   * Returns a GuardrailResult — check .passed before signing.
   */
  async runAll(input: GuardrailCheckInput): Promise<GuardrailResult> {
    const checksFailed: string[] = [];
    const details: Record<string, unknown> = {};
    let usdValue = 0;

    try {
      // --- Resolve USD price first (needed by spend checks) ---
      const priceUsd = KNOWN_STABLECOIN_PRICES[input.mint.toBase58()]
        ?? await this.config.getPriceUsd(input.mint);

      // --- Resolve decimals ---
      let decimals = KNOWN_MINT_DECIMALS[input.mint.toBase58()];
      if (decimals === undefined) {
        const tokenProgramId = await this.detectTokenProgram(input.mint);
        const mintInfo = await getMint(
          this.connection,
          input.mint,
          'confirmed',
          tokenProgramId,
        );
        decimals = mintInfo.decimals;
      }
      details.decimals = decimals;

      usdValue = input.humanAmount * priceUsd;
      details.usdValue = usdValue;

      // --- Check 1: Decimal sanity ---
      const decimalResult = this.checkDecimalSanity(input.rawAmount, input.humanAmount, decimals);
      if (!decimalResult.passed) {
        checksFailed.push('decimal_sanity');
        details.decimalSanity = decimalResult.detail;
      }

      // --- Check 2: Magnitude anomaly ---
      const magnitudeResult = await this.checkMagnitudeAnomaly(
        input.signerAddress,
        input.mint,
        input.humanAmount,
      );
      if (!magnitudeResult.passed) {
        checksFailed.push('magnitude_anomaly');
        details.magnitudeAnomaly = magnitudeResult.detail;
      }

      // --- Check 3: Spend limits ---
      const spendResult = await this.checkSpendLimits(
        input.signerAddress,
        input.mint,
        usdValue,
      );
      if (!spendResult.passed) {
        checksFailed.push('spend_limit');
        details.spendLimit = spendResult.detail;
      }

      // --- Check 4: Simulation diff ---
      if (this.config.simulationEnabled) {
        const simResult = await this.checkSimulationDiff(
          input.transaction,
          input.rawAmount,
          input.senderTokenAccount,
          input.recipientTokenAccount,
        );
        if (!simResult.passed) {
          checksFailed.push('simulation_diff');
          details.simulationDiff = simResult.detail;
        }
      }

    } catch (err) {
      checksFailed.push('internal_error');
      details.error = String(err);
    }

    const passed = checksFailed.length === 0;
    const reason = passed
      ? undefined
      : `Guardrail checks failed: ${checksFailed.join(', ')}`;

    return { passed, reason, checksFailed, usdValue, details };
  }

  /**
   * Call this after a successful transaction to update the spend tracker.
   */
  async recordSpend(signerAddress: PublicKey, mint: PublicKey, usdValue: number): Promise<void> {
    await this.spendTracker.recordSpend(signerAddress, mint, usdValue);
  }

  // ---------------------------------------------------------------------------
  // Individual checks (exported for testing)
  // ---------------------------------------------------------------------------

  checkDecimalSanity(
    rawAmount: bigint,
    humanAmount: number,
    decimals: number,
  ): { passed: boolean; detail: string } {
    const expectedRaw = BigInt(Math.round(humanAmount * 10 ** decimals));
    const tolerance = BigInt(2); // allow 2 raw unit rounding tolerance

    const diff = rawAmount > expectedRaw
      ? rawAmount - expectedRaw
      : expectedRaw - rawAmount;

    if (diff > tolerance) {
      return {
        passed: false,
        detail: `Raw amount ${rawAmount} does not match expected ${expectedRaw} for ${humanAmount} human units at ${decimals} decimals (diff: ${diff})`,
      };
    }
    return { passed: true, detail: `OK: ${rawAmount} ≈ ${expectedRaw}` };
  }

  async checkMagnitudeAnomaly(
    signerAddress: PublicKey,
    mint: PublicKey,
    humanAmount: number,
  ): Promise<{ passed: boolean; detail: string }> {
    try {
      const recentAmounts = await this.getRecentTransferAmounts(signerAddress, mint);

      if (recentAmounts.length === 0) {
        // No history — skip magnitude check, log it
        return { passed: true, detail: 'No transfer history — magnitude check skipped' };
      }

      const avg = recentAmounts.reduce((a, b) => a + b, 0) / recentAmounts.length;
      const ratio = humanAmount / avg;

      if (ratio > this.config.magnitudeThreshold) {
        return {
          passed: false,
          detail: `Amount ${humanAmount} is ${ratio.toFixed(1)}x the rolling average of ${avg.toFixed(4)} (threshold: ${this.config.magnitudeThreshold}x)`,
        };
      }
      return { passed: true, detail: `OK: ${ratio.toFixed(1)}x rolling average` };
    } catch (_) {
      // If we can't fetch history, pass but log
      return { passed: true, detail: 'Could not fetch transfer history — magnitude check skipped' };
    }
  }

  async checkSpendLimits(
    signerAddress: PublicKey,
    mint: PublicKey,
    usdValue: number,
  ): Promise<{ passed: boolean; detail: string }> {
    // Per-tx check
    if (usdValue > this.config.perTxLimitUsd) {
      await this.config.onAlert?.({
        type: 'per_tx_limit_exceeded',
        limit: this.config.perTxLimitUsd,
        usdValue,
      });
      return {
        passed: false,
        detail: `Per-tx limit exceeded: $${usdValue.toFixed(2)} > $${this.config.perTxLimitUsd}`,
      };
    }

    // Daily check
    const dailySpent = await this.spendTracker.getDailySpent(signerAddress, mint);
    const projectedDaily = dailySpent + usdValue;

    if (projectedDaily > this.config.dailyLimitUsd) {
      await this.config.onAlert?.({
        type: 'daily_limit_exceeded',
        spent: projectedDaily,
        limit: this.config.dailyLimitUsd,
        usdValue,
      });
      return {
        passed: false,
        detail: `Daily limit exceeded: $${projectedDaily.toFixed(2)} > $${this.config.dailyLimitUsd} (already spent: $${dailySpent.toFixed(2)})`,
      };
    }

    // Alert threshold
    const alertPct = this.config.alertAtPctOfDailyLimit ?? 0.8;
    if (projectedDaily >= this.config.dailyLimitUsd * alertPct) {
      await this.config.onAlert?.({
        type: 'daily_limit_approaching',
        pctUsed: projectedDaily / this.config.dailyLimitUsd,
        spent: projectedDaily,
        limit: this.config.dailyLimitUsd,
        usdValue,
      });
    }

    return {
      passed: true,
      detail: `OK: $${projectedDaily.toFixed(2)} / $${this.config.dailyLimitUsd} daily`,
    };
  }

  async checkSimulationDiff(
    transaction: Transaction | VersionedTransaction,
    expectedRawDelta: bigint,
    senderTokenAccount?: PublicKey,
    recipientTokenAccount?: PublicKey,
  ): Promise<{ passed: boolean; detail: string }> {
    try {
      // Track the token accounts whose post-simulation state we want to read.
      // Order matters: simulation.value.accounts mirrors this array.
      const trackedAccounts: PublicKey[] = [];
      if (senderTokenAccount) trackedAccounts.push(senderTokenAccount);
      if (recipientTokenAccount) trackedAccounts.push(recipientTokenAccount);

      const txToSimulate = transaction instanceof VersionedTransaction
        ? transaction
        : VersionedTransaction.deserialize(transaction.serialize());

      // preflightCommitment must match the blockhash commitment; we use
      // replaceRecentBlockhash so the simulation can't fail on a stale blockhash.
      const simulation = await this.connection.simulateTransaction(
        txToSimulate,
        {
          commitment: 'confirmed',
          replaceRecentBlockhash: true,
          sigVerify: false,
          accounts: trackedAccounts.length > 0
            ? { encoding: 'base64', addresses: trackedAccounts.map(a => a.toBase58()) }
            : undefined,
        },
      );

      if (simulation.value.err) {
        return {
          passed: false,
          detail: `Simulation returned error: ${JSON.stringify(simulation.value.err)}`,
        };
      }

      const unitsConsumed = simulation.value.unitsConsumed ?? 0;

      // Scan logs for common failure patterns the err field may not surface.
      const logs = simulation.value.logs ?? [];
      const failingLogs = logs.filter(log =>
        log.includes('failed') || log.includes('Error') || log.includes('insufficient'),
      );
      if (failingLogs.length > 0) {
        return {
          passed: false,
          detail: `Simulation logs indicate failure: ${failingLogs.join('; ')}`,
        };
      }

      // --- Strict balance diff (only when a sender token account is given) ---
      // Confirms the amount actually leaving the sender equals the agent's
      // stated rawAmount — catches transfer-hook fees, wrong recipients, or a
      // raw amount that silently diverged from intent before broadcast.
      if (senderTokenAccount) {
        const preInfo = await this.connection.getAccountInfo(senderTokenAccount, 'confirmed');
        if (!preInfo) {
          return {
            passed: false,
            detail: `Sender token account ${senderTokenAccount.toBase58()} not found on chain`,
          };
        }
        const preAmount = AccountLayout.decode(preInfo.data).amount;

        const postAccount = simulation.value.accounts?.[0];
        if (!postAccount) {
          return {
            passed: false,
            detail: 'Simulation did not return post-state for the sender token account',
          };
        }
        const postBuf = Buffer.from(postAccount.data[0], 'base64');
        const postAmount = AccountLayout.decode(postBuf).amount;

        const actualDelta = preAmount - postAmount; // tokens leaving the sender
        if (actualDelta !== expectedRawDelta) {
          return {
            passed: false,
            detail: `Simulation diff mismatch: sender balance changed by ${actualDelta} raw units, expected ${expectedRawDelta} (${unitsConsumed} CUs)`,
          };
        }

        return {
          passed: true,
          detail: `Simulation diff OK — sender sent exactly ${actualDelta} raw units (${unitsConsumed} CUs)`,
        };
      }

      return {
        passed: true,
        detail: `Simulation OK — no error, ${unitsConsumed} CUs consumed (no balance diff: senderTokenAccount not provided)`,
      };
    } catch (err) {
      return {
        passed: false,
        detail: `Simulation threw: ${String(err)}`,
      };
    }
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  private async detectTokenProgram(mint: PublicKey): Promise<PublicKey> {
    const mintInfo = await this.connection.getAccountInfo(mint);
    if (!mintInfo) throw new Error(`Mint account not found: ${mint.toBase58()}`);
    return mintInfo.owner.equals(TOKEN_2022_PROGRAM_ID)
      ? TOKEN_2022_PROGRAM_ID
      : TOKEN_PROGRAM_ID;
  }

  private async getRecentTransferAmounts(
    signerAddress: PublicKey,
    mint: PublicKey,
  ): Promise<number[]> {
    const signatures = await this.connection.getSignaturesForAddress(signerAddress, {
      limit: this.config.lookbackCount,
    });

    if (signatures.length === 0) return [];

    const txs = await Promise.all(
      signatures.map(sig =>
        this.connection.getParsedTransaction(sig.signature, {
          commitment: 'confirmed',
          maxSupportedTransactionVersion: 0,
        }),
      ),
    );

    const amounts: number[] = [];
    for (const tx of txs) {
      if (!tx) continue;
      for (const ix of tx.transaction.message.instructions) {
        if ('parsed' in ix && ix.parsed?.type === 'transferChecked') {
          const info = ix.parsed.info;
          if (info?.mint === mint.toBase58() && info?.authority === signerAddress.toBase58()) {
            const tokenAmount = info?.tokenAmount?.uiAmount;
            if (typeof tokenAmount === 'number' && tokenAmount > 0) {
              amounts.push(tokenAmount);
            }
          }
        }
      }
    }

    return amounts;
  }
}
