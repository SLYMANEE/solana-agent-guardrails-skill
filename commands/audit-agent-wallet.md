# /audit-agent-wallet

Audit an existing agent wallet setup against the guardrails checklist. Identifies missing protections and generates the configuration needed to fill them.

## Usage
```
/audit-agent-wallet
```

Run this command and the agent will ask for your current setup, then produce a gap analysis and remediation steps.

## What the agent checks

**Architecture audit:**
- [ ] Is there a separation between Owner Key and Agent Key?
- [ ] Does the Agent Key have Proposer-only role (not Voter or Executor)?
- [ ] Is the vault a PDA controlled by Squads (not a raw keypair)?
- [ ] Is there an on-chain spending limit configured for the Agent Key?
- [ ] Is there an emergency halt procedure documented and tested?
- [ ] Where is the Agent Key stored? (TEE / KMS / env var — flag if env var)

**Code audit:**
- [ ] Is `guardrails.ts` (or equivalent) integrated into the signing pipeline?
- [ ] Is the decimal sanity check running before transaction construction?
- [ ] Is the daily spend limit configured and tracked persistently (not just in-memory)?
- [ ] Is simulation running before broadcast?
- [ ] Is `recordSpend()` called after every successful transaction?
- [ ] Are guardrail failures logged and alerting firing?

**Output format:**

```
Agent Wallet Audit — [project name]

Architecture:
  ✅ Owner/Agent key separation: confirmed
  ⚠️  Agent key role: currently has Voter permissions — should be Proposer only
  ❌ On-chain spending limit: not configured
  ✅ Emergency halt: documented

Code:
  ❌ Decimal sanity check: not found in signing pipeline
  ✅ Daily spend limit: configured at $500/day
  ⚠️  Spend tracking: in-memory only — resets on server restart
  ❌ Simulation: not running pre-broadcast
  ✅ Guardrail failures: logged to Datadog

Priority remediations:
  1. Add decimal sanity check (HIGH — this is the Lobstar Wilde class of bug)
  2. Restrict Agent Key to Proposer role in Squads config
  3. Configure on-chain spending limit via Squads
  4. Switch to Redis-backed spend tracker for persistence across restarts

Generating remediation code for items 1–4...
```

## Behavior instructions for agent

Load `threat-model.md`, `dual-key-architecture.md`, `preflight-checks.md`, and `spend-limits.md` for this command. Ask the user about their current setup before generating the gap analysis. Generate concrete remediation code for every gap identified — don't just describe the problem.
