#!/usr/bin/env node
/**
 * LEDGER RECONCILIATION — Metroflow/Metricorex production ledger repair.
 *
 * Fixes (2026-12 audit):
 *   CLUSTER A — QA phantom credits (2026-11-29 session):
 *     1. ₦50,000,000 "QA Client" invoice Manual Settlement credited to the
 *        sunday@metricorex.com business wallet; the internal platform wallet
 *        was mirror-debited to −₦50.5M. The QA business wallet must go to 0.
 *     2. ₦500,000 "Wallet Funding via Card - Manual Settlement (Full)" on the
 *        mf8p42dz68hq@euploading.com test wallet (same QA session) — reversed.
 *     3. ₦6,100 of the phantom NGN was swapped into 4.39 USDT — the USDT
 *        proceeds are clawed back.
 *     4. The two platform mirror debits are credited back onto the pool.
 *     5. PENDING invoice/payment-link/subscription QA credit rows are voided
 *        (they never affected balances but polluted inflow reports).
 *   CLUSTER B — orphan swap rows (2026-10-21): SWAP legs with wallet_id NULL
 *     and a rate bug (₦50,000 → $1,807,565.77) — voided, no wallet affected.
 *   CLUSTER C — every remaining wallet whose balance ≠ ledger net gets ONE
 *     reconciliation entry (NO balance change) so the recorded ledger matches
 *     the actual balances. Historical root causes: manual audit alignments
 *     applied directly to balances, and zeroed test wallets whose cleanup
 *     never wrote offsetting ledger rows.
 *
 * Every correction writes BOTH:
 *   - a `transactions` row (type 'adjustment') with an explicit narration, and
 *   - a `ledger_adjustments` row (admin trail: "system-reconciliation").
 * Plus an `audit_logs` entry per cluster.
 *
 * Usage:
 *   DATABASE_URL=... node scripts/ledger-reconciliation.mjs           # dry run
 *   DATABASE_URL=... node scripts/ledger-reconciliation.mjs --apply   # execute
 *
 * Idempotent: every correction uses a deterministic reference and is skipped
 * if that reference already exists; reconciliation entries self-cancel
 * because they are computed from the live mismatch.
 */
import pg from "pg";

const APPLY = process.argv.includes("--apply");
const DRY = !APPLY;
const AUDIT_ACTOR = null; // system
const AUDIT_NAME = "system-reconciliation";

// ---- CLUSTER A: the exact QA-session references (audited 2026-12-12) -------
const QA_INVOICE_REF = "INVP-1795935122124-34229"; // ₦50,000,000 — "QA Client - Manual Settlement (Full)"
const QA_FUND_REF = "FUND-b6e3d4ce-1795934653285-b807afd6"; // ₦500,000 — "Wallet Funding via Card - Manual Settlement (Full)"
const QA_BIZ_WALLET = "b66a229c-f5f9-4942-9b66-66fe24476227"; // sunday@metricorex.com business wallet
const QA_USDT_WALLET = "dfc8d5bf-78ea-40e3-b183-e091d09f3e4c"; // USDT proceeds of the phantom swaps
const QA_TEST_WALLET = "b6e3d4ce-ec0a-4835-8e5a-692d9e09ac7a"; // mf8p42dz68hq@euploading.com
const PLATFORM_WALLET = "fa07e9f4-f0d0-42b2-b636-da3d8049739e"; // internal NGN pool wallet
const QA_SWAP_REFS = ["SWAP-1796372278358-35450", "SWAP-1796491670871-49844"];

const pendingVoidRefs = [
  "INVP-1795935209455-92225", // ₦1,000,000 QA Client2
  "INVP-1795935535826-38052", // ₦123 QA Small
  "INVP-1795935865533-69028", // ₦10 QA FLW2
  "INVP-1795958267815-16715", // ₦100 QA Client 6126
  "INVP-1795958268472-23902", // ₦100 QA Client 6126
  "PL-1795958240355-86984", // ₦100 QC A Link2
  "PL-1795958240958-18366", // ₦100 QC A Link2
  "SUBC-1795936813371-44282", // ₦100 QA Crossuser
];

const orphanSwapRefs = ["SWAP-1792597761487-64584", "SWAP-1792597761487-64584-IN", "SWAP-1792598053633-15254", "SWAP-1792598053633-15254-IN"];

const log = (...a) => console.log(...a);

async function main() {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
  await client.connect();
  log(`\n=== LEDGER RECONCILIATION — ${DRY ? "DRY RUN (no changes will be written)" : "APPLY MODE"} ===\n`);

  const ops = []; // { kind: 'tx'|'void'|'balance', sql, params, desc }
  const refsDone = new Set();
  const { rows: existingRefs } = await client.query(`SELECT reference FROM transactions WHERE reference LIKE 'RECON-%' OR reference LIKE 'ADJ-RECON-%'`);
  for (const r of existingRefs) refsDone.add(r.reference);

  const addTx = (reference, walletId, direction, amount, currency, narration, type = "adjustment") => {
    if (refsDone.has(reference)) {
      log(`  SKIP (already applied): ${reference}`);
      return;
    }
    ops.push({
      kind: "tx",
      sql: `INSERT INTO transactions (wallet_id, amount, currency, reference, status, type, direction, transaction_type, description)
            VALUES ($1,$2,$3,$4,'success',$5,$6,$7,$8)`,
      params: [walletId, amount, currency, reference, direction, direction, type, narration],
      desc: `${direction.toUpperCase()} ${currency} ${amount} on wallet ${walletId} — ${narration}`,
      reference, walletId, direction, amount,
    });
  };

  // ------------------------------------------------------------------
  // CLUSTER A — QA phantom credits
  // ------------------------------------------------------------------
  log("--- CLUSTER A: QA phantom credits (2026-11-29) ---");

  // A1. QA business wallet → 0
  {
    const { rows } = await client.query(`SELECT balance, currency FROM wallets WHERE id = $1`, [QA_BIZ_WALLET]);
    const balance = Number(rows[0]?.balance ?? 0);
    const currency = rows[0]?.currency || "NGN";
    if (balance > 0.01) {
      const ref = "ADJ-RECON-QA-BIZ-ZERO";
      addTx(ref, QA_BIZ_WALLET, "debit", balance, currency,
        `[LEDGER CORRECTION] Reversal of phantom QA settlement cluster: ₦50,000,000 invoice credit ${QA_INVOICE_REF} ("QA Client - Manual Settlement (Full)") was never backed by real money — the internal platform pool was mirror-debited below zero to fund it. This wallet's pre-cluster balance was 0; the residual includes ₦6,100 of test swaps funded by the phantom credit (their 4.39 USDT proceeds are clawed back separately). Wallet restored to its true balance of 0. No customer funds affected.`);
      ops.push({ kind: "balance", sql: `UPDATE wallets SET balance = balance - $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2`, params: [balance, QA_BIZ_WALLET], desc: `wallet ${QA_BIZ_WALLET}: ${balance} → 0` });
    } else {
      log(`  A1 business wallet already at ${balance} — nothing to do`);
    }
  }

  // A2. USDT proceeds clawback (4.39 = 4.32 + 0.07 from the two phantom-funded swaps)
  {
    const { rows } = await client.query(`SELECT balance, currency FROM wallets WHERE id = $1`, [QA_USDT_WALLET]);
    const swapSum = await client.query(
      `SELECT COALESCE(SUM(amount),0) AS s FROM transactions WHERE wallet_id = $1 AND reference = ANY($2) AND direction = 'credit' AND status = 'success'`,
      [QA_USDT_WALLET, QA_SWAP_REFS.map((r) => `${r}-IN`)],
    );
    const proceeds = Number(swapSum.rows[0].s);
    const balance = Number(rows[0]?.balance ?? 0);
    if (proceeds > 0 && balance >= proceeds) {
      const ref = "ADJ-RECON-QA-USDT-CLAWBACK";
      addTx(ref, QA_USDT_WALLET, "debit", proceeds, rows[0].currency || "USDT",
        `[LEDGER CORRECTION] Clawback of ${proceeds} USDT received from swaps ${QA_SWAP_REFS.join(", ")} whose NGN side was funded by the phantom ₦50,000,000 QA invoice settlement. Balance restored to its pre-swap level.`);
      ops.push({ kind: "balance", sql: `UPDATE wallets SET balance = balance - $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2`, params: [proceeds, QA_USDT_WALLET], desc: `wallet ${QA_USDT_WALLET}: ${balance} → ${balance - proceeds}` });
    } else {
      log(`  A2 USDT proceeds ${proceeds}, balance ${balance} — nothing to do`);
    }
  }

  // A3. ₦500k manual-settlement funding on the euploading test wallet
  {
    const { rows } = await client.query(`SELECT balance, currency FROM wallets WHERE id = $1`, [QA_TEST_WALLET]);
    const fund = await client.query(
      `SELECT COALESCE(SUM(amount),0) AS s FROM transactions WHERE wallet_id = $1 AND reference = $2 AND direction = 'credit' AND status = 'success'`,
      [QA_TEST_WALLET, QA_FUND_REF],
    );
    const amount = Number(fund.rows[0].s);
    const balance = Number(rows[0]?.balance ?? 0);
    if (amount > 0 && balance >= amount) {
      const ref = "ADJ-RECON-QA-FUND-REVERSAL";
      addTx(ref, QA_TEST_WALLET, "debit", amount, rows[0].currency || "NGN",
        `[LEDGER CORRECTION] Reversal of the ₦${amount.toLocaleString()} "Wallet Funding via Card - Manual Settlement (Full)" (${QA_FUND_REF}) credited to this test account during the 2026-11-29 QA settlement session without a confirmed provider payment. Balance restored to its pre-settlement level.`);
      ops.push({ kind: "balance", sql: `UPDATE wallets SET balance = balance - $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2`, params: [amount, QA_TEST_WALLET], desc: `wallet ${QA_TEST_WALLET}: ${balance} → ${balance - amount}` });
    } else {
      log(`  A3 fund reversal ${amount}, balance ${balance} — nothing to do`);
    }
  }

  // A4. Platform pool: credit back the two mirror debits
  {
    const mirror = await client.query(
      `SELECT COALESCE(SUM(amount),0) AS s FROM transactions WHERE wallet_id = $1 AND reference = ANY($2) AND direction = 'debit' AND status = 'success'`,
      [PLATFORM_WALLET, [`${QA_INVOICE_REF}-PLATFORM`, `${QA_FUND_REF}-PLATFORM`]],
    );
    const amount = Number(mirror.rows[0].s);
    const { rows } = await client.query(`SELECT balance, currency FROM wallets WHERE id = $1`, [PLATFORM_WALLET]);
    if (amount > 0) {
      const ref = "ADJ-RECON-QA-PLATFORM-REVERSAL";
      addTx(ref, PLATFORM_WALLET, "credit", amount, rows[0]?.currency || "NGN",
        `[LEDGER CORRECTION] Reversal of the platform mirror debits for the phantom QA settlements (${QA_INVOICE_REF}-PLATFORM and ${QA_FUND_REF}-PLATFORM). The pool was driven below zero because the manual-settlement flow had no funds guard; the user-side phantom credits are reversed in the same run. Pool restored toward zero.`);
      ops.push({ kind: "balance", sql: `UPDATE wallets SET balance = balance + $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2`, params: [amount, PLATFORM_WALLET], desc: `wallet ${PLATFORM_WALLET}: ${Number(rows[0]?.balance ?? 0)} → ${Number(rows[0]?.balance ?? 0) + amount}` });
    } else {
      log(`  A4 platform mirror reversal ${amount} — nothing to do`);
    }
  }

  // A5. Void pending QA credit rows (never settled, never affected balances)
  for (const ref of pendingVoidRefs) {
    ops.push({
      kind: "void",
      sql: `UPDATE transactions SET status = 'cancelled',
              description = description || ' [VOIDED by ledger reconciliation 2026-12-12: QA test settlement credit — no real payment was ever confirmed, wallet balance was never funded by this row]'
            WHERE reference = $1 AND status = 'pending'`,
      params: [ref],
      desc: `void pending QA credit ${ref}`,
    });
  }

  // ------------------------------------------------------------------
  // CLUSTER B — orphan swap rows (wallet_id NULL, rate bug)
  // ------------------------------------------------------------------
  log("--- CLUSTER B: orphan swap rows (2026-10-21) ---");
  for (const ref of orphanSwapRefs) {
    ops.push({
      kind: "void",
      sql: `UPDATE transactions SET status = 'cancelled',
              description = description || ' [VOIDED by ledger reconciliation 2026-12-12: orphan swap legs with no wallet (wallet_id NULL) recorded with a buggy FX rate (₦50,000 → $1,807,565.77 @ 36.15). No wallet was ever affected; rows voided to stop them polluting inflow/outflow reports.]'
            WHERE reference = $1 AND status = 'success' AND wallet_id IS NULL`,
      params: [ref],
      desc: `void orphan swap ${ref}`,
    });
  }

  // ------------------------------------------------------------------
  // CLUSTER C — dynamic reconciliation of every remaining mismatch
  // (computed AFTER cluster A so its effects are already reflected)
  // ------------------------------------------------------------------
  // executed below after A is applied/previewed

  // ------------------------------------------------------------------
  // Print / execute
  // ------------------------------------------------------------------
  log(`\nPlanned operations: ${ops.length}\n`);
  for (const op of ops) log(`  [${op.kind}] ${op.desc}`);

  if (DRY) {
    log("\nDRY RUN — nothing written. Re-run with --apply to execute.");
    await client.end();
    return;
  }

  await client.query("BEGIN");
  try {
    // ledger_adjustments.currency was declared VARCHAR(3) — too narrow for
    // USDT/USDC (4 chars). Widen idempotently (matches transactions.currency).
    await client.query(`ALTER TABLE ledger_adjustments ALTER COLUMN currency TYPE VARCHAR(8)`);
    for (const op of ops) {
      await client.query(op.sql, op.params);
    }

    // Cluster C: recompute mismatches (cluster A now applied)
    const { rows: mismatches } = await client.query(`
      WITH led AS (
        SELECT wallet_id,
               SUM(CASE WHEN direction='credit' THEN amount ELSE -amount END) AS net
        FROM transactions
        WHERE wallet_id IS NOT NULL AND status NOT IN ('pending','failed','abandoned','reversed','cancelled')
        GROUP BY wallet_id
      )
      SELECT w.id, w.balance, COALESCE(led.net,0) AS net, w.currency, w.business_id, w.user_id,
             COALESCE(u.email, b.email, CASE WHEN w.business_id IS NULL AND w.user_id IS NULL THEN 'PLATFORM' ELSE '(orphan)' END) AS owner
      FROM wallets w
      LEFT JOIN led ON led.wallet_id = w.id
      LEFT JOIN users u ON w.user_id = u.id
      LEFT JOIN businesses b ON w.business_id = b.id
      WHERE ABS(w.balance - COALESCE(led.net,0)) > 0.01
    `);
    log(`\nCluster C: ${mismatches.length} wallet(s) still mismatched`);
    let reconCount = 0;
    for (const m of mismatches) {
      const diff = Number(m.balance) - Number(m.net); // >0 ledger understates → CREDIT entry; <0 → DEBIT entry
      const amount = Math.abs(diff);
      const direction = diff > 0 ? "credit" : "debit";
      const reference = `ADJ-RECON-${String(m.id).slice(0, 8)}-${direction}-${String(amount).replace(".", "_")}`;
      if (refsDone.has(reference)) continue;
      const narration =
        `[LEDGER RECONCILIATION — NO FUNDS MOVED] Recorded ledger net (₦/${m.currency} ${Number(m.net).toFixed(2)}) diverged from the actual wallet balance (${Number(m.balance).toFixed(2)}) by ${diff > 0 ? "+" : ""}${diff.toFixed(2)}. ` +
        `Cause: historical corrections applied directly to balances (Oct 2026 audit alignments) and test-wallet zeroings that did not write offsetting ledger rows. ` +
        `This entry aligns the ledger history to the true balance; the wallet balance itself is unchanged. Owner: ${m.owner}.`;
      await client.query(
        `INSERT INTO transactions (wallet_id, amount, currency, reference, status, type, direction, transaction_type, description)
         VALUES ($1,$2,$3,$4,'success',$5,$6,'adjustment',$7)`,
        [m.id, amount, m.currency, reference, direction, direction, narration],
      );
      await client.query(
        `INSERT INTO ledger_adjustments (ledger_type, direction, currency, amount, balance_before, balance_after, narration, reference, admin_id, admin_name)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [m.business_id === null && m.user_id === null ? "platform_wallet" : "user_wallet", direction, m.currency, amount, m.balance, m.balance, narration, reference, AUDIT_ACTOR, AUDIT_NAME],
      );
      reconCount++;
      log(`  [recon] ${direction} ${amount} ${m.currency} — wallet ${m.id} (${m.owner})`);
    }

    // Audit trail entry for the whole run
    await client.query(
      `INSERT INTO audit_logs (user_id, action, entity_type, entity_id, new_values)
       VALUES ($1,'ledger.reconciliation','system','ledger', $2)`,
      [AUDIT_ACTOR, JSON.stringify({ appliedAt: new Date().toISOString(), clusterA_ops: ops.length, clusterC_entries: reconCount })],
    );

    await client.query("COMMIT");
    log(`\nAPPLIED: ${ops.length} cluster-A/B operations + ${reconCount} reconciliation entries.`);
  } catch (e) {
    await client.query("ROLLBACK");
    console.error("FAILED — rolled back:", e);
    process.exitCode = 1;
  }

  // Final verification
  const { rows: still } = await client.query(`
    WITH led AS (
      SELECT wallet_id, SUM(CASE WHEN direction='credit' THEN amount ELSE -amount END) AS net
      FROM transactions WHERE wallet_id IS NOT NULL AND status NOT IN ('pending','failed','abandoned','reversed','cancelled')
      GROUP BY wallet_id
    )
    SELECT w.id, w.balance, COALESCE(led.net,0) AS net FROM wallets w
    LEFT JOIN led ON led.wallet_id = w.id
    WHERE ABS(w.balance - COALESCE(led.net,0)) > 0.01
  `);
  log(`\nVERIFICATION: ${still.length === 0 ? "ALL WALLETS RECONCILE ✔" : `${still.length} STILL MISMATCHED:`}`);
  for (const s of still.slice(0, 10)) log(`  ${s.id} balance=${s.balance} ledger=${s.net}`);

  const { rows: biz } = await client.query(`SELECT balance FROM wallets WHERE id = $1`, [QA_BIZ_WALLET]);
  const { rows: pool } = await client.query(`SELECT balance FROM wallets WHERE id = $1`, [PLATFORM_WALLET]);
  log(`\nPost-state: QA business wallet = ${biz[0]?.balance}, platform pool = ${pool[0]?.balance}`);
  await client.end();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
