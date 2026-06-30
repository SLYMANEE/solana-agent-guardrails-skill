# Dual-Key Architecture — Owner Key / Agent Key Separation

Load this when setting up the wallet architecture for a new agent, configuring Squads for agent key delegation, or explaining the custody model to a team.

> **Note:** This file covers the *why* and minimum viable *setup pattern*. For full Squads V4 SDK mechanics (proposals, vault transactions, batch operations), load the [squads skill](https://github.com/sendaifun/skills) which covers the complete SDK surface.

---

## The fundamental tension

Every agent-driven dApp has to resolve three constraints simultaneously:

1. **The agent needs autonomy** — it must be able to sign and broadcast transactions without human approval on every action, or it's not an agent, it's a co-signer workflow
2. **The owner needs control** — there must be a master kill-switch that can halt, limit, or revoke the agent's signing authority at any time
3. **The platform cannot hold the funds** — if your platform custodies the assets, you become a money transmitter in most jurisdictions, with severe legal consequences

These three constraints are mutually exclusive with a single-keypair design. A single keypair either gives the agent full control (violates #2) or requires human approval (violates #1), and any custodial arrangement violates #3.

**The solution: dual-key architecture via Squads V4.**

---

## The model

```
┌─────────────────────────────────────────────────────┐
│                  Squads Multisig                     │
│                                                      │
│  Owner Key ──── Voter + Executor role                │
│  (human-held)   Full control: approve, execute,      │
│                 revoke agent, modify limits          │
│                                                      │
│  Agent Key ──── Proposer-only role                   │
│  (TEE / server) Can only create proposals.           │
│                 Cannot approve or execute.           │
│                 Bounded by spending limits.          │
│                                                      │
│  Vault PDA ──── Holds all assets                     │
│  (program-      Not controlled by either key         │
│   controlled)   directly — only via multisig logic   │
└─────────────────────────────────────────────────────┘
```

**Key insight:** The vault PDA is owned by the Squads program, not by either keypair. Neither the Owner nor the Agent can drain it unilaterally — the Owner needs to execute an approved proposal, and the Agent can only propose, not execute.

**For agent autonomy within limits:** Configure a Squads spending limit on the Agent Key. Transfers within the limit execute without requiring Owner approval. Transfers above the limit require Owner co-signature. This is the mechanism that gives the agent autonomous operation within a safe envelope.

---

## Minimum viable setup

```typescript
import * as multisig from "@sqds/multisig";
import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";

const { Permission, Permissions } = multisig.types;

async function setupAgentWallet(
  connection: Connection,
  feePayer: Keypair,     // pays for setup transactions
  ownerKey: PublicKey,   // human-held, stored securely offline or in HSM
  agentKey: PublicKey,   // agent's keypair, stored in TEE or server enclave
) {
  // 1. Generate a one-time createKey for deterministic multisig PDA derivation
  const createKey = Keypair.generate();

  const [multisigPda] = multisig.getMultisigPda({
    createKey: createKey.publicKey,
  });

  const [vaultPda] = multisig.getVaultPda({
    multisigPda,
    index: 0, // primary vault
  });

  // 2. Create the multisig
  //    - Owner: Voter + Executor (full control)
  //    - Agent: Proposer only (can only create proposals, never execute)
  //    - Threshold: 1 (owner alone can execute approved proposals)
  const signature = await multisig.rpc.multisigCreateV2({
    connection,
    createKey,
    creator: feePayer,
    multisigPda,
    configAuthority: ownerKey, // owner controls multisig config changes
    threshold: 1,
    members: [
      {
        key: ownerKey,
        permissions: Permissions.all(), // Proposer + Voter + Executor
      },
      {
        key: agentKey,
        permissions: Permissions.fromPermissions([Permission.Initiate]),
        // Initiate = Proposer only. Agent can propose but never approve/execute.
      },
    ],
    timeLock: 0, // no timelock for normal operations; add if you want delay on large txs
    rentCollector: ownerKey, // rent reclaimed to owner
  });

  console.log("Multisig PDA:", multisigPda.toBase58());
  console.log("Vault PDA:", vaultPda.toBase58());
  console.log("Setup tx:", signature);

  // 3. Fund the vault (send assets HERE, not to multisigPda)
  // vaultPda is the address to use for deposits
  // NEVER send funds to multisigPda directly — they cannot be recovered

  return { multisigPda, vaultPda, createKey: createKey.publicKey };
}
```

---

## Configuring spending limits for agent autonomy

Spending limits are the on-chain mechanism that allows the agent to execute autonomously within a predefined envelope, without requiring Owner approval on every transaction.

```typescript
async function addAgentSpendingLimit(
  connection: Connection,
  feePayer: Keypair,
  ownerKeypair: Keypair,  // must be the configAuthority
  multisigPda: PublicKey,
  agentKey: PublicKey,
  mint: PublicKey,        // which token the limit applies to
  dailyLimitRawUnits: bigint, // e.g. 1000_000_000n for 1000 USDC (6 decimals)
) {
  // Derive the spending limit PDA
  const [spendingLimitPda] = multisig.getSpendingLimitPda({
    multisigPda,
    createKey: agentKey, // use agent key as the createKey for uniqueness
  });

  const signature = await multisig.rpc.multisigAddSpendingLimit({
    connection,
    feePayer,
    multisigPda,
    configAuthority: ownerKeypair,
    spendingLimit: spendingLimitPda,
    createKey: agentKey,
    vaultIndex: 0,
    mint,                          // PublicKey.default for SOL
    amount: dailyLimitRawUnits,
    period: multisig.types.Period.Day, // Day | Week | Month
    members: [agentKey],           // which members this limit applies to
    destinations: [],              // [] = any destination allowed
    rentPayer: feePayer,
  });

  console.log("Spending limit added:", spendingLimitPda.toBase58());
  return spendingLimitPda;
}
```

**How spending limits work in practice:**
- Agent proposes a transfer within the daily limit → executes immediately without Owner approval
- Agent proposes a transfer above the daily limit → enters standard proposal flow, requires Owner to vote + execute
- Owner can modify or remove the spending limit at any time via `multisigRemoveSpendingLimit`
- Spending limits reset at the configured period (Day/Week/Month) relative to the limit's creation time

---

## Agent key storage — where to put it

The agent key is the most sensitive operational secret in this architecture. Options in descending order of security:

| Option | Security | Operational complexity | Use case |
|---|---|---|---|
| Hardware TEE (AWS Nitro, Intel TDX) | Highest — key never leaves enclave | High | Production, high-value agents |
| KMS-backed HSM (AWS KMS, GCP KMS) | High — key operations only, never exported | Medium | Production, most teams |
| Encrypted secrets manager (Vault, AWS Secrets Manager) | Medium — encrypted at rest, decrypted in memory | Low | Early production |
| Environment variable | Low — exposed in process memory | None | Development only |

**Never** store the agent key in plaintext on disk or in your application's database.

---

## Emergency halt procedure

When an agent misbehaves and you need to stop it immediately:

```typescript
async function emergencyHaltAgent(
  connection: Connection,
  ownerKeypair: Keypair,
  multisigPda: PublicKey,
  agentKey: PublicKey,
) {
  // Remove the agent key from the multisig entirely
  // This immediately revokes all signing capability
  const signature = await multisig.rpc.multisigRemoveMember({
    connection,
    feePayer: ownerKeypair,
    multisigPda,
    configAuthority: ownerKeypair,
    oldMember: agentKey,
    rentCollector: ownerKeypair.publicKey,
  });

  console.log("Agent key removed. All pending proposals by agent are now invalid.");
  return signature;
}
```

After removal, any pending proposals the agent created that haven't been executed yet are effectively abandoned — the Owner can choose to execute them manually or let them expire.
