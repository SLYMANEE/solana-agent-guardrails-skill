# Pre-Flight Checks — Integration Guide

Load this when writing or reviewing the code that runs before an agent signs, or when integrating `lib/guardrails.ts` into a signing pipeline.

---

## The four checks and what they actually do

### Check 1 — Decimal sanity

**The bug it catches:** Agent computes raw token amount without fetching `mint.decimals`, producing a value that is orders-of-magnitude wrong.

**How it works:**
1. Fetch the token mint's `decimals` field live from chain
2. Compute `expectedRaw = humanAmount * 10^decimals`
3. Assert `rawAmount === expectedRaw` (within a small floating-point tolerance)
4. If they don't match → reject before the transaction is even built

**Why "fetch live" matters:** Hardcoding decimals for known tokens (USDC=6, SOL=9) is tempting but dangerous for unknown mints. The guardrail fetches live for any mint not in the known cache. A compromised or spoofed mint address returning wrong decimals would still be caught because the check compares the agent's stated human intent against the derived raw amount.

```typescript
// The core check, simplified:
const mintInfo = await getMint(connection, mint, 'confirmed', tokenProgramId);
const expectedRaw = BigInt(Math.round(humanAmount * 10 ** mintInfo.decimals));
const tolerance = BigInt(1); // allow 1 raw unit rounding error
if (rawAmount > expectedRaw + tolerance || rawAmount < expectedRaw - tolerance) {
  return { passed: false, reason: `Decimal mismatch: expected ${expectedRaw} raw units for ${humanAmount} human units, got ${rawAmount}` };
}
```

---

### Check 2 — Magnitude anomaly

**The bug it catches:** Statistically implausible transfer amount — correct decimals, wrong order of magnitude. Catches hallucinated amounts, loop accumulation errors, and prompt injection that inflates amounts.

**How it works:**
1. Fetch the last N confirmed token transfers from the signing address (via `getSignaturesForAddress` + `getParsedTransaction`)
2. Compute the rolling average and standard deviation of those transfer amounts (in human-readable units)
3. Flag if `humanAmount > rollingAverage * magnitudeThreshold`

**Calibration note:** The default threshold of 100x is conservative for most use cases. A DeFi arbitrage agent may legitimately send 100x its average trade size on a large opportunity — calibrate `magnitudeThreshold` and `lookbackCount` to your agent's actual behavior profile. Start conservative (10x–50x), then loosen after observing real traffic.

```typescript
// The core check, simplified:
const recentAmounts = await getRecentTransferAmounts(connection, signerAddress, mint, lookbackCount);
if (recentAmounts.length > 0) {
  const avg = recentAmounts.reduce((a, b) => a + b, 0) / recentAmounts.length;
  if (humanAmount > avg * magnitudeThreshold) {
    return { passed: false, reason: `Magnitude anomaly: ${humanAmount} is ${(humanAmount/avg).toFixed(1)}x the rolling average of ${avg.toFixed(2)}` };
  }
}
// If no history exists, skip this check (new wallet) or apply an absolute cap
```

---

### Check 3 — Spend-limit enforcement

**The bug it catches:** Aggregate drain via many small transactions, or a single large transaction that exceeds configured safety caps.

**How it works:**
1. Check daily spend tracker (in-memory or persistent store, your choice)
2. Check per-transaction cap
3. If either would be exceeded → reject

This is the **application-layer** enforcement. The **on-chain** enforcement is the Squads spending limit (see `dual-key-architecture.md`). Both should exist — the application check fires earlier (cheaper), the on-chain check is the last line of defense if application code is compromised.

```typescript
// The core check, simplified:
if (usdValue > config.perTxLimitUsd) {
  return { passed: false, reason: `Per-tx limit exceeded: $${usdValue} > $${config.perTxLimitUsd}` };
}
const dailySpent = await getDailySpent(signerAddress); // your persistence layer
if (dailySpent + usdValue > config.dailyLimitUsd) {
  return { passed: false, reason: `Daily limit exceeded: $${dailySpent + usdValue} > $${config.dailyLimitUsd}` };
}
```

**USD conversion note:** `guardrails.ts` uses a simple price oracle interface (pass a `getPriceUsd(mint)` function). Use Pyth, Jupiter's price API, or a simple hardcoded map for known stablecoins (USDC = $1.00 always, no oracle needed).

---

### Check 4 — Simulation diff

**The bug it catches:** The transaction errors out, or has unexpected side effects — a transfer-hook fee, a wrong recipient, or a raw amount that silently diverged from the agent's stated intent before broadcast.

**How it works:**
1. Build the transaction (or receive it pre-built)
2. Simulate with `connection.simulateTransaction` (`sigVerify: false`, `replaceRecentBlockhash: true`), passing the sender/recipient token accounts in `accounts`
3. If the simulation returns an error or failure logs → reject immediately
4. When the **sender token account** is supplied: read its pre-balance, decode the post-simulation balance from the returned account state, and assert the amount that actually left the sender equals `rawAmount`
5. If the balance diff doesn't match intent → reject

**Two modes:** if you pass `senderTokenAccount`, the check performs the strict balance diff above. If you omit it (e.g. a native SOL transfer), the check still runs but only verifies the transaction simulates without error — it does not assert a diff. Pass the ATA whenever you can; it's the difference between "this tx won't revert" and "this tx moves exactly what I think it does."

```typescript
// The core check, simplified — see guardrails.ts for the full implementation:
const simulation = await connection.simulateTransaction(versionedTx, {
  commitment: 'confirmed',
  replaceRecentBlockhash: true,  // fresh blockhash — avoids "blockhash not found"
  sigVerify: false,               // pre-sign simulation, no signatures yet
  accounts: { encoding: 'base64', addresses: [senderATA.toBase58()] },
});

if (simulation.value.err) {
  return { passed: false, reason: `Simulation failed: ${JSON.stringify(simulation.value.err)}` };
}

// Decode pre/post sender balance and diff against the stated raw amount
const preAmount = AccountLayout.decode((await connection.getAccountInfo(senderATA))!.data).amount;
const postAmount = AccountLayout.decode(Buffer.from(simulation.value.accounts![0]!.data[0], 'base64')).amount;
const actualDelta = preAmount - postAmount;   // tokens that left the sender
if (actualDelta !== rawAmount) {
  return { passed: false, reason: `Diff mismatch: sent ${actualDelta}, expected ${rawAmount}` };
}
```

---

## Integration pattern — full pipeline

```typescript
import { GuardrailsEngine } from '../lib/guardrails';
import { sendAndConfirmTransaction } from '@solana/web3.js';

// Initialize once at agent startup
const guardrails = new GuardrailsEngine(connection, {
  dailyLimitUsd: 500,
  perTxLimitUsd: 100,
  magnitudeThreshold: 50,    // flag if 50x rolling average
  lookbackCount: 20,          // use last 20 txs for rolling average
  simulationEnabled: true,
  getPriceUsd: async (mint) => {
    // For stablecoins, hardcode:
    if (mint.equals(USDC_MINT)) return 1.0;
    // For others, query Pyth or Jupiter price API
    return await fetchPythPrice(mint);
  },
});

// In your agent's execution loop:
async function agentExecuteTransfer(
  mint: PublicKey,
  rawAmount: bigint,
  humanAmount: number,
  recipientAddress: PublicKey,
  agentKeypair: Keypair,
) {
  // Step 0: Derive the token accounts (ATAs) involved
  const senderTokenAccount = getAssociatedTokenAddressSync(mint, agentKeypair.publicKey);
  const recipientTokenAccount = getAssociatedTokenAddressSync(mint, recipientAddress);

  // Step 1: Build the transaction (do NOT sign yet)
  const transaction = await buildTransferTransaction(
    connection, agentKeypair.publicKey, recipientAddress, mint, rawAmount
  );

  // Step 2: Run all guardrail checks
  const result = await guardrails.runAll({
    mint,
    rawAmount,
    humanAmount,
    signerAddress: agentKeypair.publicKey,
    transaction,
    senderTokenAccount,      // enables the strict simulation balance diff
    recipientTokenAccount,
  });

  if (!result.passed) {
    // Log for observability, alert owner if configured
    console.error(`[GUARDRAIL BLOCKED] ${result.reason}`);
    await notifyOwner(result); // implement your alerting here
    throw new Error(`Transaction blocked by guardrail: ${result.reason}`);
  }

  // Step 3: Sign and broadcast only after all checks pass
  transaction.sign([agentKeypair]);
  const signature = await sendAndConfirmTransaction(connection, transaction, [agentKeypair]);

  // Step 4: Update daily spend tracker
  await guardrails.recordSpend(agentKeypair.publicKey, mint, result.usdValue);

  return signature;
}
```

---

## What to do when a guardrail fires

| Check that fired | Likely cause | Recommended action |
|---|---|---|
| Decimal sanity | Mint decimals misconfigured in agent logic | Log + alert + halt agent for manual review |
| Magnitude anomaly | Unusual market condition OR agent hallucination | Log + alert + require human confirmation for this tx |
| Spend limit (per-tx) | Single large transaction | Log + alert + require Owner approval via Squads |
| Spend limit (daily) | Many transactions or one large one | Log + alert + halt agent for the day |
| Simulation fail | Program error, bad instruction, insufficient funds | Log + reject + debug instruction construction |
| Simulation diff | Unexpected hook, fee, or side effect | Log + alert + manual review of transaction |

**Never silently swallow guardrail blocks.** Every guardrail fire is a signal — either the agent has a bug, an attacker is probing it, or your limits need calibration. Log everything, alert on anything unexpected, and build an observability dashboard if the agent handles meaningful value.
