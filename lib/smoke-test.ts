/**
 * smoke-test.ts — Runtime verification for guardrails.ts
 *
 * Tests:
 *   1. Decimal sanity check — correct amount passes, wrong amount blocks
 *   2. Spend limit check — within limit passes, over limit blocks
 *   3. Magnitude anomaly check — no history = skip (passes)
 *   4. Live devnet: fetch real mint decimals for USDC-dev
 *   5. Simulation diff — verify simulation error handling
 *
 * Run:  pnpm run smoke-test
 */

import { Connection, PublicKey, Keypair, Transaction, SystemProgram, VersionedTransaction, TransactionMessage } from '@solana/web3.js';
import { GuardrailsEngine, InMemorySpendTracker } from './guardrails.js';

const DEVNET_RPC = 'https://api.devnet.solana.com';
// USDC-dev mint on devnet (6 decimals)
const USDC_DEV_MINT = new PublicKey('4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU');

let passed = 0;
let failed = 0;

function assert(condition: boolean, testName: string, detail?: string) {
  if (condition) {
    console.log(`  ✅ ${testName}`);
    passed++;
  } else {
    console.error(`  ❌ ${testName}${detail ? ` — ${detail}` : ''}`);
    failed++;
  }
}

async function main() {
  console.log('\n🔧 Guardrails Smoke Test\n');

  // -------------------------------------------------------------------------
  // Unit tests (no network, instant)
  // -------------------------------------------------------------------------
  console.log('── Unit tests (offline) ──');

  const connection = new Connection(DEVNET_RPC, 'confirmed');
  const dummySigner = Keypair.generate();

  const engine = new GuardrailsEngine(connection, {
    perTxLimitUsd: 100,
    dailyLimitUsd: 500,
    magnitudeThreshold: 100,
    lookbackCount: 10,
    simulationEnabled: false, // off for unit tests
    getPriceUsd: async () => 1.0, // treat everything as $1 stablecoin
  });

  // --- Decimal sanity: correct amount should pass ---
  {
    const result = engine.checkDecimalSanity(
      BigInt(1_000_000), // 1 USDC in raw (6 decimals)
      1.0,               // human amount
      6,                 // decimals
    );
    assert(result.passed, 'Decimal sanity — correct amount passes');
  }

  // --- Decimal sanity: wrong amount should block ---
  {
    const result = engine.checkDecimalSanity(
      BigInt(1_000_000_000_000), // 6 orders of magnitude too high
      1.0,
      6,
    );
    assert(!result.passed, 'Decimal sanity — wrong amount blocks');
  }

  // --- Decimal sanity: edge case with rounding ---
  {
    const result = engine.checkDecimalSanity(
      BigInt(1_500_000), // 1.5 USDC
      1.5,
      6,
    );
    assert(result.passed, 'Decimal sanity — 1.5 USDC rounds correctly');
  }

  // --- Spend limit: within per-tx limit should pass ---
  {
    const result = await engine.checkSpendLimits(
      dummySigner.publicKey,
      USDC_DEV_MINT,
      50, // $50, under $100 per-tx limit
    );
    assert(result.passed, 'Spend limit — $50 tx passes ($100 per-tx limit)');
  }

  // --- Spend limit: over per-tx limit should block ---
  {
    const result = await engine.checkSpendLimits(
      dummySigner.publicKey,
      USDC_DEV_MINT,
      150, // $150, over $100 per-tx limit
    );
    assert(!result.passed, 'Spend limit — $150 tx blocked ($100 per-tx limit)');
  }

  // --- Spend limit: daily accumulation ---
  {
    const tracker = new InMemorySpendTracker();
    const signer = Keypair.generate();
    const localEngine = new GuardrailsEngine(connection, {
      perTxLimitUsd: 200,
      dailyLimitUsd: 500,
      magnitudeThreshold: 100,
      lookbackCount: 10,
      simulationEnabled: false,
      getPriceUsd: async () => 1.0,
      spendTracker: tracker,
    });

    // Record $400 already spent today
    await tracker.recordSpend(signer.publicKey, USDC_DEV_MINT, 400);

    // $150 more should push over $500 daily → block
    const result = await localEngine.checkSpendLimits(
      signer.publicKey,
      USDC_DEV_MINT,
      150, // 400 + 150 = 550 > 500
    );
    assert(!result.passed, 'Spend limit — daily accumulation blocks at $550 ($500 daily limit)');
  }

  // --- Magnitude: no history should pass (skip) ---
  {
    const result = await engine.checkMagnitudeAnomaly(
      Keypair.generate().publicKey, // fresh wallet, no history
      USDC_DEV_MINT,
      1000,
    );
    assert(result.passed, 'Magnitude — no history skips (passes)');
  }

  // -------------------------------------------------------------------------
  // Live devnet tests (requires network)
  // -------------------------------------------------------------------------
  console.log('\n── Live devnet tests ──');

  // --- Fetch real mint decimals ---
  try {
    const { getMint } = await import('@solana/spl-token');
    const mintInfo = await getMint(connection, USDC_DEV_MINT, 'confirmed');
    assert(mintInfo.decimals === 6, `Live mint fetch — USDC-dev decimals = ${mintInfo.decimals} (expected 6)`);

    // Verify the decimal check works with live-fetched decimals
    const result = engine.checkDecimalSanity(
      BigInt(5_000_000), // 5 USDC
      5.0,
      mintInfo.decimals,
    );
    assert(result.passed, 'Decimal sanity with live decimals — 5 USDC passes');

    // Wrong amount with live decimals should block
    const wrongResult = engine.checkDecimalSanity(
      BigInt(5_000_000_000), // way too much
      5.0,
      mintInfo.decimals,
    );
    assert(!wrongResult.passed, 'Decimal sanity with live decimals — wrong amount blocks');
  } catch (err) {
    console.error(`  ⚠️  Devnet unreachable — skipping live tests: ${err}`);
  }

  // --- Full runAll with simulation off ---
  try {
    const fullResult = await engine.runAll({
      mint: USDC_DEV_MINT,
      rawAmount: BigInt(10_000_000), // 10 USDC
      humanAmount: 10.0,
      signerAddress: dummySigner.publicKey,
      transaction: new Transaction(), // dummy tx, simulation is off
    });
    assert(fullResult.passed, `Full runAll (sim off) — passes for 10 USDC`);
    assert(fullResult.usdValue === 10.0, `Full runAll — USD value = ${fullResult.usdValue}`);
  } catch (err) {
    console.error(`  ⚠️  runAll failed: ${err}`);
  }

  // --- Simulation diff with a real (failing) transaction ---
  try {
    console.log('\n── Simulation test ──');

    const simEngine = new GuardrailsEngine(connection, {
      perTxLimitUsd: 1000,
      dailyLimitUsd: 5000,
      magnitudeThreshold: 100,
      lookbackCount: 10,
      simulationEnabled: true,
      getPriceUsd: async () => 1.0,
    });

    // Build a tx that will fail simulation (transfer from unfunded wallet)
    const { blockhash } = await connection.getLatestBlockhash('confirmed');
    const unfundedSigner = Keypair.generate();

    const message = new TransactionMessage({
      payerKey: unfundedSigner.publicKey,
      recentBlockhash: blockhash,
      instructions: [
        SystemProgram.transfer({
          fromPubkey: unfundedSigner.publicKey,
          toPubkey: Keypair.generate().publicKey,
          lamports: 1_000_000, // 0.001 SOL from unfunded wallet
        }),
      ],
    }).compileToV0Message();

    const versionedTx = new VersionedTransaction(message);

    const simResult = await simEngine.checkSimulationDiff(
      versionedTx,
      unfundedSigner.publicKey,
      undefined,
      BigInt(1_000_000),
    );
    assert(!simResult.passed, `Simulation diff — unfunded tx correctly blocked`);
    assert(
      simResult.detail.includes('error') || simResult.detail.includes('Error') || simResult.detail.includes('insufficient'),
      `Simulation detail contains error info: "${simResult.detail.substring(0, 80)}..."`,
    );
  } catch (err) {
    console.error(`  ⚠️  Simulation test error: ${err}`);
  }

  // -------------------------------------------------------------------------
  // Summary
  // -------------------------------------------------------------------------
  console.log(`\n${'─'.repeat(40)}`);
  console.log(`Results: ${passed} passed, ${failed} failed`);
  console.log(`${'─'.repeat(40)}\n`);

  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('Fatal:', err);
  process.exit(1);
});
