# solana-agent-guardrails-skill

A production-grade AI skill for the [Solana AI Kit](https://github.com/solanabr/solana-ai-kit) that gives AI agents a mandatory pre-flight safety layer before signing any transaction on Solana.

---

## The problem

In February 2026, an AI trading agent misread a token's decimal value and transferred 52.4 million LOBSTAR tokens (~$441K) instead of the intended ~$4 worth. The recipient had no legal obligation to return the funds. The owner had no recourse.

This is not an isolated incident. It is a predictable failure mode of any system where an AI agent constructs transaction amounts from LLM output or parsed data, executes at machine speed without human review, and operates on an immutable chain where recovery is impossible.

**The only real defense is pre-transaction guardrails.**

---

## What this skill does

Provides two things:

**1. A working TypeScript module (`lib/guardrails.ts`)** — drop into any agent signing pipeline. Runs four checks before every transaction:

- **Decimal sanity** — fetches `mint.decimals` live, asserts raw amount matches human intent (catches the Lobstar Wilde class of bug directly)
- **Magnitude anomaly** — compares against rolling average of recent transfers, flags statistically implausible amounts
- **Spend limits** — daily cap + per-tx cap, with configurable alerting threshold
- **Simulation diff** — simulates the transaction before broadcast, catches unexpected errors and side effects

**2. Architecture guidance** — minimum viable Squads V4 setup for Owner Key / Agent Key separation with on-chain spending limits, emergency halt procedure, and agent key storage recommendations.

---

## Quick start

```bash
npm install @solana/web3.js @solana/spl-token
```

```typescript
import { GuardrailsEngine } from "./lib/guardrails";

const guardrails = new GuardrailsEngine(connection, {
  dailyLimitUsd: 500,
  perTxLimitUsd: 100,
  magnitudeThreshold: 50,
  lookbackCount: 20,
  simulationEnabled: true,
  getPriceUsd: async (mint) => 1.0, // replace with Pyth for non-stablecoins
});

// Before signing:
const result = await guardrails.runAll({
  mint,
  rawAmount,
  humanAmount,
  signerAddress,
  transaction,
});
if (!result.passed) throw new Error(`Blocked: ${result.reason}`);

// After confirming:
await guardrails.recordSpend(signerAddress, mint, result.usdValue);
```

---

## Install skill

```bash
git clone https://github.com/slymanee/solana-agent-guardrails-skill
cd solana-agent-guardrails-skill
chmod +x install.sh
./install.sh
```

Or as a submodule:

```bash
git submodule add https://github.com/slymanee/solana-agent-guardrails-skill ext/solana-agent-guardrails-skill
```

---

## Structure

```
solana-agent-guardrails-skill/
├── CLAUDE.md                        ← Claude Code auto-load triggers + critical facts
├── skill/
│   ├── SKILL.md                     ← entry point + routing rules
│   └── references/
│       ├── threat-model.md          ← the Lobstar Wilde incident + 5 failure modes
│       ├── dual-key-architecture.md ← Squads Owner/Agent key setup
│       ├── preflight-checks.md      ← integration guide for guardrails.ts
│       ├── spend-limits.md          ← spend limit design and tracking
│       ├── incident-case-studies.md ← case studies + priority ranking
│       └── resources.md             ← primary sources + API references
├── lib/
│   └── guardrails.ts               ← the working TS module
├── agents/
│   └── agent-wallet-architect.md
├── commands/
│   └── audit-agent-wallet.md       ← /audit-agent-wallet gap analysis
├── install.sh
├── package.json                    ← deps + `pnpm typecheck`
├── tsconfig.json
├── LICENSE                         ← MIT
└── README.md
```

---

## Verify the module

The TypeScript module is type-checked against `@solana/web3.js` v1 and `@solana/spl-token`:

```bash
pnpm install        # or: npm install
pnpm typecheck      # runs tsc --noEmit
```

---

## Complements

- [squads skill](https://github.com/sendaifun/skills) — full Squads V4 SDK mechanics (proposals, voting, vault operations). This skill covers the guardrail layer on top of Squads, not Squads itself.
- [Solana AI Kit](https://github.com/solanabr/solana-ai-kit) — the parent kit this skill is built for.

---

## License

MIT — see [LICENSE](LICENSE).
