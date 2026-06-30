---
name: solana-agent-guardrails
description: Pre-flight safety layer for AI agents signing Solana transactions. Covers decimal/magnitude sanity checks, spend-limit enforcement, simulation-diff verification, and Squads-based dual-key architecture for agent wallets. Use when building any AI agent that signs transactions autonomously, when configuring agent spending controls, or when hardening an existing agent wallet against machine-speed errors and runaway execution.
---

# Solana Agent Wallet Guardrails Skill

You are an expert in AI agent wallet security on Solana. This skill covers the threat model, architecture patterns, and concrete pre-flight code for building agents that can sign transactions autonomously without catastrophic loss risk.

---

## Why this skill exists

In February 2026, an AI trading agent misread a token's decimal value and transferred 52.4 million LOBSTAR tokens (~$441K) instead of the intended ~$4 worth. The recipient had no legal obligation to return the funds — unjust enrichment claims are nearly impossible to enforce across pseudonymous chains. The only real defense is pre-transaction guardrails, not post-hoc recovery.

This is not an isolated incident. It is a predictable failure mode of any system where:
- An AI agent constructs transaction amounts from LLM output or external data
- Execution happens at machine speed with no human review step
- The chain is immutable and cross-pseudonymous recovery is legally near-impossible

**The goal of this skill:** give every agent a mandatory pre-flight layer that catches the Lobstar Wilde class of bug before the transaction is signed.

---

## When to load which reference file

**Load `references/threat-model.md`** when:
- Starting a new agent wallet architecture from scratch
- The user asks "do I really need this?" or wants to understand the risk
- Explaining to a team why guardrails are non-negotiable

**Load `references/dual-key-architecture.md`** when:
- Setting up the Owner Key / Agent Key separation for the first time
- Configuring Squads spending limits for an agent
- The user asks how to give an agent signing power without giving it unlimited control

**Load `references/preflight-checks.md`** when:
- Writing or reviewing the code that runs before an agent signs
- Implementing the decimal sanity check, magnitude check, simulation diff, or spend-limit check
- The user is integrating `guardrails.ts` into their agent's signing pipeline

**Load `references/spend-limits.md`** when:
- Designing the spend-limit / circuit-breaker configuration
- The user asks about daily caps, per-tx limits, or emergency halt patterns
- Configuring Squads spending limit accounts for an agent key

**Load `references/incident-case-studies.md`** when:
- The user wants concrete examples of what goes wrong without guardrails
- Writing documentation or incident reports for their own system
- Evaluating which guardrail checks are highest priority

**Load `references/resources.md`** when:
- The user wants primary sources, Squads docs, or the exact RPC/SDK API references
- Verifying that a code pattern matches current Solana / Squads documentation

---

## Core facts (always in context — no file load needed)

### The threat model in one paragraph
AI agents are fast, tireless, and wrong in ways humans aren't. A human making a transfer mentally sanity-checks the amount. An agent constructing a transfer from LLM output or parsed API data does not — it will faithfully execute whatever number it computed, even if that number is off by 6 orders of magnitude due to a decimal misread. On Solana, that transaction confirms in ~400ms and is irreversible. There is no `CTRL+Z`.

### The four guardrail checks (summary)

| Check | What it catches | When it runs |
|---|---|---|
| Decimal sanity | Wrong raw unit calculation (Lobstar Wilde class) | Before building transaction |
| Magnitude anomaly | Statistically implausible transfer size | Before building transaction |
| Spend-limit | Daily/per-tx cap breach | Before signing |
| Simulation diff | Actual on-chain effect doesn't match intent | Before broadcasting |

All four are implemented in `../lib/guardrails.ts`. Load `references/preflight-checks.md` for integration patterns.

### The architecture in one sentence
Agent key gets **Proposer-only** role in a Squads V4 multisig. Owner key retains **Voter + Executor**. Squads spending limits enforce hard caps on-chain independent of your guardrail code — so even if your application logic fails, the on-chain policy holds.

### Key program IDs
```
Squads V4 Multisig: SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf  (mainnet + devnet)
Squads Smart Account: SMRTzfY6DfH5ik3TKiyLFfXexV8uSG3d2UksSCYdunG
```

---

## Quick integration path

For a builder who wants guardrails now and architecture later:

```typescript
import { GuardrailsEngine } from '../lib/guardrails';

const guardrails = new GuardrailsEngine(connection, {
  dailyLimitUsd: 1000,
  perTxLimitUsd: 250,
  magnitudeThreshold: 100, // flag if 100x larger than rolling average
});

// Before any agent-signed transaction:
const check = await guardrails.runAll({
  mint,
  rawAmount,
  humanAmount,
  signerAddress,
  transaction,
});

if (!check.passed) {
  throw new Error(`Guardrail blocked: ${check.reason}`);
}

// Only reach here if all checks pass
await sendAndConfirmTransaction(connection, transaction, [agentKeypair]);
```

Full implementation in `../lib/guardrails.ts`. Integration guide in `references/preflight-checks.md`.

---

> **Complements**: [squads skill](https://github.com/sendaifun/skills) for full Squads V4 SDK usage.
> This skill covers the *why* and the *guardrail layer*. The Squads skill covers the *how* of multisig mechanics.
