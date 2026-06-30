# Spend Limits — Application Layer & On-Chain Config

Load this when designing spend-limit configuration, daily caps, or emergency halt patterns.

---

## Two layers, both required

Spend limits exist at two layers in the defense-in-depth model:

**Application layer (`guardrails.ts`):** Runs before the transaction is signed. Fast, cheap, configurable without on-chain transactions. Can be bypassed if your server is compromised.

**On-chain layer (Squads spending limits):** Enforced by the Squads program and Solana validators. Cannot be bypassed by compromised application code. Requires an on-chain transaction to modify (which requires Owner key).

Both must exist. The application layer catches things fast and cheaply. The on-chain layer is the last line of defense that holds even if everything above it fails.

---

## Designing your spend limit configuration

### Start conservative, loosen with data

Spend limits are meaningless if set so high they never fire, and unusable if so low they block legitimate activity. The right approach:

1. Run your agent in a shadow mode (guardrails active, blocking disabled, just logging) for 1–2 weeks
2. Observe the actual distribution of transfer sizes and daily volumes
3. Set limits at 2x–3x your observed P99 — high enough not to interrupt normal operation, low enough to catch a catastrophic runaway

### Configuration dimensions

```typescript
interface SpendLimitConfig {
  // Per-transaction limits
  perTxLimitUsd: number;        // Hard cap per single transaction
  perTxLimitRaw?: bigint;       // Raw units cap (alternative to USD)

  // Aggregate limits
  dailyLimitUsd: number;        // Rolling 24h cap in USD equivalent
  weeklyLimitUsd?: number;      // Optional weekly cap for slower-cycling agents

  // Anomaly sensitivity
  magnitudeThreshold: number;   // X times rolling average before flagging
  lookbackCount: number;        // How many past txs to use for rolling average

  // Alerting thresholds (fire alert before hitting hard limit)
  alertAtPctOfDailyLimit: number; // e.g. 0.8 = alert at 80% of daily limit
}
```

### Recommended starting values by agent type

| Agent type | perTxLimitUsd | dailyLimitUsd | magnitudeThreshold |
|---|---|---|---|
| Rewards/airdrop distributor | $50 | $500 | 10x |
| DeFi yield optimizer | $500 | $5,000 | 20x |
| Trading/arbitrage agent | $2,000 | $20,000 | 50x |
| Payment processor | $1,000 | $10,000 | 5x |
| Treasury manager | $10,000 | $100,000 | 3x |

These are starting points. Calibrate based on your observed traffic.

---

## Application-layer spend tracking

`guardrails.ts` uses a simple interface for spend tracking — you provide the persistence layer:

```typescript
interface SpendTracker {
  getDailySpent(signerAddress: PublicKey, mint: PublicKey): Promise<number>; // USD
  recordSpend(signerAddress: PublicKey, mint: PublicKey, usdAmount: number): Promise<void>;
  reset(signerAddress: PublicKey): Promise<void>; // for manual resets
}
```

**Implementation options:**

```typescript
// Simple in-memory (resets on restart — fine for short-lived agents)
class InMemorySpendTracker implements SpendTracker {
  private dailySpend = new Map<string, number>();
  private lastReset = new Map<string, Date>();

  async getDailySpent(signer: PublicKey, mint: PublicKey): Promise<number> {
    const key = `${signer.toBase58()}:${mint.toBase58()}`;
    const lastReset = this.lastReset.get(key) ?? new Date(0);
    if (Date.now() - lastReset.getTime() > 86_400_000) {
      this.dailySpend.set(key, 0);
      this.lastReset.set(key, new Date());
    }
    return this.dailySpend.get(key) ?? 0;
  }

  async recordSpend(signer: PublicKey, mint: PublicKey, usdAmount: number): Promise<void> {
    const key = `${signer.toBase58()}:${mint.toBase58()}`;
    const current = await this.getDailySpent(signer, mint);
    this.dailySpend.set(key, current + usdAmount);
  }

  async reset(signer: PublicKey): Promise<void> {
    // Clear all entries for this signer
    for (const key of this.dailySpend.keys()) {
      if (key.startsWith(signer.toBase58())) {
        this.dailySpend.delete(key);
        this.lastReset.delete(key);
      }
    }
  }
}

// Redis-backed (persistent across restarts — recommended for production)
class RedisSpendTracker implements SpendTracker {
  constructor(private redis: Redis) {}

  async getDailySpent(signer: PublicKey, mint: PublicKey): Promise<number> {
    const key = `guardrails:daily:${signer.toBase58()}:${mint.toBase58()}`;
    const value = await this.redis.get(key);
    return value ? parseFloat(value) : 0;
  }

  async recordSpend(signer: PublicKey, mint: PublicKey, usdAmount: number): Promise<void> {
    const key = `guardrails:daily:${signer.toBase58()}:${mint.toBase58()}`;
    const current = await this.getDailySpent(signer, mint);
    const newValue = current + usdAmount;
    // Set with 25h TTL (slightly longer than 24h to handle rolling window edge cases)
    await this.redis.setex(key, 90_000, newValue.toString());
  }

  async reset(signer: PublicKey): Promise<void> {
    const pattern = `guardrails:daily:${signer.toBase58()}:*`;
    const keys = await this.redis.keys(pattern);
    if (keys.length > 0) await this.redis.del(...keys);
  }
}
```

---

## On-chain spend limits via Squads

See `dual-key-architecture.md` for the full `addAgentSpendingLimit` setup.

Key points for limit design:
- Set the Squads on-chain limit **higher** than your application-layer limit (e.g. 2x). The application limit is your normal operating envelope; the on-chain limit is your absolute ceiling.
- For USDC and stablecoins, the raw unit calculation is: `dailyLimitRawUnits = dailyLimitUsd * 10^6` (6 decimals)
- For SOL: `dailyLimitLamports = dailyLimitSol * 1_000_000_000`

```typescript
// Example: $1000 USDC daily application limit → $2000 on-chain ceiling
const applicationDailyLimitUsd = 1000;
const onChainDailyLimitRawUnits = BigInt(2000 * 1_000_000); // 2000 USDC in raw units

await addAgentSpendingLimit(
  connection,
  feePayer,
  ownerKeypair,
  multisigPda,
  agentKey,
  USDC_MINT,
  onChainDailyLimitRawUnits,
);
```

---

## Alerting integration

Spend limits are only useful if you know when they're approaching. Wire up alerts at your alert threshold:

```typescript
// In guardrails.ts recordSpend:
const pctUsed = (dailySpent + usdValue) / config.dailyLimitUsd;
if (pctUsed >= config.alertAtPctOfDailyLimit) {
  await config.onAlert?.({
    type: 'daily_limit_approaching',
    pctUsed,
    spent: dailySpent + usdValue,
    limit: config.dailyLimitUsd,
  });
}
```

Alert channels to consider: Slack webhook, PagerDuty, email, Telegram bot. For production agents handling meaningful value, PagerDuty with on-call rotation is the right call — a runaway agent at 3am needs a human in the loop.
