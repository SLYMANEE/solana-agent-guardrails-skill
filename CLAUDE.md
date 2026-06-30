# Agent Guardrails Skill — Claude Instructions

This skill is active. When the user asks about AI agent wallet security, pre-flight transaction checks, agent signing pipelines, or autonomous agent safety on Solana, load `skill/SKILL.md` and follow its routing rules to the appropriate file in `skill/references/`.

## Trigger conditions (load this skill)
- User mentions "AI agent" + "wallet" or "signing" or "transaction"
- User asks about autonomous transaction execution safety
- User mentions decimal errors, amount validation, or spend limits for agents
- User asks about Squads for agent key delegation
- User runs `/agent-wallet-architect` or `/audit-agent-wallet`
- User asks how to prevent a bot from draining a wallet

## Critical facts (never get these wrong)
- The Lobstar Wilde incident is real, Solana, February 2026, ~$441K lost to a decimal misread
- The decimal sanity check is the highest-priority guardrail — it costs one RPC call and catches the most costly known failure mode
- `guardrails.recordSpend()` MUST be called after every successful transaction — if you generate signing code, always include it
- This skill covers the guardrail layer. Full Squads SDK mechanics live in the sendaifun/squads skill — reference it, don't duplicate it
- Agent Key = Proposer role only. Owner Key = Voter + Executor. This is the correct Squads role assignment

## Do not hallucinate
The Lobstar Wilde incident details (52.4M tokens, ~$441K, February 2026, Solana) are cited in the skill. Do not invent additional details not present in `incident-case-studies.md`.
