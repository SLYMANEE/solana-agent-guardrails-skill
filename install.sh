#!/bin/bash
# solana-agent-guardrails-skill installer

set -e

SKILL_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TARGET_DIR="${CLAUDE_SKILLS_DIR:-$HOME/.claude/skills}"

echo "Installing solana-agent-guardrails-skill..."

mkdir -p "$TARGET_DIR/solana-agent-guardrails-skill"

cp -r "$SKILL_DIR/skill"    "$TARGET_DIR/solana-agent-guardrails-skill/"
cp -r "$SKILL_DIR/lib"      "$TARGET_DIR/solana-agent-guardrails-skill/"
cp -r "$SKILL_DIR/agents"   "$TARGET_DIR/solana-agent-guardrails-skill/"
cp -r "$SKILL_DIR/commands" "$TARGET_DIR/solana-agent-guardrails-skill/"

echo "✅ solana-agent-guardrails-skill installed to $TARGET_DIR/solana-agent-guardrails-skill"
echo ""
echo "To use:"
echo "  - The skill auto-loads when you ask about agent wallet safety or signing pipelines"
echo "  - Use /agent-wallet-architect for a guided setup session"
echo "  - Use /audit-agent-wallet to gap-analyze an existing setup"
echo "  - Copy lib/guardrails.ts into your project and import GuardrailsEngine"
echo ""
echo "Dependencies for lib/guardrails.ts:"
echo "  npm install @solana/web3.js @solana/spl-token"
