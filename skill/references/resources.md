# Resources

Primary sources for this skill.

---

## Incident sources
- **Lobstar Wilde incident** — search "Lobstar Wilde Solana AI agent decimal" for contemporaneous coverage (February 2026)
- **arXiv survey on AI agent wallet security** — "Navigating the Landscape of Blockchain-Secured AI Agent Frameworks" (March 2026, arXiv:2601.04583)
- **Crossmint AI agent wallet architecture** — https://www.crossmint.com/learn/ai-agent-wallet-architecture

## Squads Protocol
- **Developer docs** — https://docs.squads.so/main/v/development/development/overview
- **SDK typedoc** — https://v4-sdk-typedoc.vercel.app
- **GitHub (v4 program + SDK)** — https://github.com/Squads-Protocol/v4
- **Squads sendaifun skill** — covers full V4 SDK mechanics; load this for implementation depth beyond what this skill covers

## Solana transaction mechanics
- **simulateTransaction RPC** — https://solana.com/docs/rpc/http/simulatetransaction
- **Transaction confirmation best practices** — https://solana.com/docs/core/transactions/confirmation
- **@solana/spl-token getMint** — https://solana-labs.github.io/solana-program-library/token/js/functions/getMint.html
- **SimulateTransactionConfig** — https://solana-foundation.github.io/solana-web3.js/types/SimulateTransactionConfig.html

## SPL Token / Token-2022
- **Token-2022 extensions** — https://spl.solana.com/token-2022
- **getMint for Token-2022** — pass `TOKEN_2022_PROGRAM_ID` as fourth argument: `getMint(connection, mint, 'confirmed', TOKEN_2022_PROGRAM_ID)`

---

*Last verified: June 2026.*
