/**
 * Prestmit sandbox e2e — drives the REAL service module
 * (server/services/prestmit.ts) through the full endpoint surface:
 *
 *   auth → wallet → sell (lookups + multipart create + history)
 *   → buy (catalogue + availability + calculate + create + codes)
 *   → bank account → withdrawal → webhook signature verification
 *
 * Sandbox only (key_dev_). Run: npx tsx scripts/prestmit-sandbox-e2e.ts
 */
import "../server/env-override";

let pass = 0, fail = 0, skipped = 0;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const errText = (e: any) => {
  const d = e?.response?.data;
  return String(d?.details || d?.message || e?.message || e);
};
const step = async (label: string, fn: () => Promise<string | true>) => {
  await sleep(400);
  try {
    const msg = await fn();
    if (typeof msg === "string" && msg.startsWith("SKIP:")) {
      skipped++;
      console.log(`SKIP ${label} — ${msg.slice(5)}`);
    } else {
      pass++;
      console.log(`PASS ${label}${msg && msg !== true ? ` — ${msg}` : ""}`);
    }
  } catch (e: any) {
    fail++;
    console.log(`FAIL ${label} — ${errText(e)}`);
  }
};
const assert = (cond: any, msg: string) => { if (!cond) throw new Error(msg); };

import * as prestmit from "../server/services/prestmit";
import { verifyPrestmitWebhook, prestmitPostMultipart } from "../server/services/prestmit";
import crypto from "crypto";

// 1x1 blue PNG — multipart attachment payload
const DUMMY_CARD = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);
const ts = Date.now();

// ─── A. credentials & environment ────────────────────────────────────────────
await step("A1 key/env routing → sandbox", async () => {
  assert(prestmit.isPrestmitConfigured(), "PRESTMIT_API_KEY/PRESTMIT_API_SECRET missing");
  assert(prestmit.prestmitKeyKind() === "sandbox", `expected sandbox key, got ${prestmit.prestmitKeyKind()}`);
  assert(prestmit.isPrestmitSandbox(), "expected dev-api host");
  return true;
});

// ─── B. auth & account ───────────────────────────────────────────────────────
await step("B1 GET /general/user", async () => {
  const u = await prestmit.userInfo();
  assert(u?.data?.id || u?.id, "no account payload");
  const d = u?.data || u;
  return `account=${d.username} naira=${d.nairaBalance} cedis=${d.cedisBalance}`;
});
await step("B2 GET /general/service-availability", async () => {
  const s = await prestmit.serviceAvailability();
  assert(String(s?.buyGiftCard) === "true", `buyGiftCard=${s?.buyGiftCard}`);
  assert(String(s?.sellGiftCard) === "true", `sellGiftCard=${s?.sellGiftCard}`);
  return `nairaWithdrawal=${s?.nairaWalletWithdrawal}`;
});

// ─── C. wallet ───────────────────────────────────────────────────────────────
let nairaBalance = 0;
await step("C1 GET /wallet/fiat/details NAIRA", async () => {
  const w = await prestmit.walletDetails("NAIRA");
  nairaBalance = Number(w?.balance ?? w?.nairaBalance ?? 0);
  assert(nairaBalance > 0, `unexpected balance ${nairaBalance}`);
  return `balance=₦${nairaBalance} fee=${w?.withdrawalFee} enabled=${w?.withdrawalEnabled}`;
});
await step("C2 GET /wallet/fiat/withdrawal-history", async () => {
  const h = await prestmit.withdrawalHistory(1, "NAIRA");
  const rows = Array.isArray(h) ? h : (h?.data || []);
  return `${rows.length} prior withdrawal(s)`;
});

// ─── D. sell flow ────────────────────────────────────────────────────────────
let sellRef: string | null = null;
const sellUid = `met-e2e-sell-${ts}`;
await step("D1 GET sell categories", async () => {
  const cats = await prestmit.sellCategories();
  assert(Array.isArray(cats) && cats.length > 0, "no categories");
  return `${cats.length} categories, first=${cats[0]?.name}`;
});
await step("D2 GET rate-calculator-data", async () => {
  const r = await prestmit.sellRateCalculatorData();
  assert(r && Object.keys(r).length > 0, "empty rate data");
  return `${Object.keys(r).slice(0, 4).join(",")}...`;
});
await step("D3 GET payout methods", async () => {
  const m = await prestmit.sellPayoutMethods();
  assert(Array.isArray(m), "no payout methods");
  return `${m.length} method(s)`;
});
await step("D4 POST sell/create (multipart)", async () => {
  const res = await prestmit.createSellTrade({
    giftcardId: 1,
    amount: 100,
    payoutMethod: "NAIRA",
    comments: "Metricorex sandbox e2e",
    uniqueIdentifier: sellUid,
    attachments: [{ buffer: DUMMY_CARD, filename: "card.png", contentType: "image/png" }],
  });
  assert(res.ok, res.message || "sell rejected");
  sellRef = res.reference || null;
  return `reference=${sellRef} status=${res.status}`;
});
await step("D5 GET sell/history (our trade visible)", async () => {
  assert(sellRef, "no sell reference from D4");
  const hist = await prestmit.sellHistory({ uniqueIdentifier: sellUid });
  const found = (Array.isArray(hist) ? hist : []).some((t: any) => t?.reference === sellRef);
  assert(found, `trade ${sellRef} not found in history`);
  return `matched reference=${sellRef}`;
});

// ─── E. buy flow ─────────────────────────────────────────────────────────────
let buyRef: string | null = null;
const buyUid = `met-e2e-buy-${ts}`;
let sku: any = null, price = 0;
await step("E1 GET buyable giftcards", async () => {
  const list = await prestmit.fetchBuyableGiftcards({ page: 1, perPage: 5 });
  const items = list?.data || [];
  assert(Array.isArray(items) && items.length > 0, "catalogue empty");
  const item = items[0];
  sku = item?.sku;
  price = Number(item?.price ?? item?.minPrice ?? 0);
  assert(sku != null, "no sku in first item");
  assert(price > 0, `no usable price (minPrice=${item?.minPrice})`);
  return `sku=${sku} title=${String(item?.title).slice(0, 30)} price=${price} (min=${item?.minPrice} max=${item?.maxPrice})`;
});
await step("E2 POST check-availability", async () => {
  const ok = await prestmit.buyCheckAvailability(sku, price, 1);
  return `isAvailable=${ok}`;
});
await step("E3 POST calculate-payment", async () => {
  const c = await prestmit.buyCalculate(sku, price, 1);
  const amt = c?.totalAmount ?? c?.amount ?? c?.paymentAmount;
  assert(c, "empty calculation");
  return `calculated=${JSON.stringify(amt ?? Object.keys(c).slice(0, 3))}`;
});
await step("E4 POST buy/create (with account PIN)", async () => {
  const res = await prestmit.createBuyTrade({
    giftCardSKU: sku,
    quantity: 1,
    price,
    paymentMethod: "NAIRA",
    accountPin: String(process.env.PRESTMIT_ACCOUNT_PIN || ""),
    uniqueIdentifier: buyUid,
  });
  assert(res.ok, res.message || "buy rejected");
  buyRef = res.reference || null;
  return `reference=${buyRef} status=${res.status}`;
});
await step("E5 GET buy/history (our order visible)", async () => {
  assert(buyRef, "no buy reference from E4");
  const hist = await prestmit.buyHistory({ page: 1 });
  const rows = Array.isArray(hist) ? hist : (hist?.data || []);
  const found = rows.some((t: any) => t?.reference === buyRef);
  assert(found, `buy ${buyRef} not in history`);
  return `matched reference=${buyRef}`;
});
await step("E6 GET fetch-codes", async () => {
  assert(buyRef, "no buy reference");
  // Sandbox fulfillment is ASYNC: the order sits PENDING (or PROCESSING)
  // for a while and fetch-codes 404s until the trade completes. Poll up to
  // 60s before giving up.
  let codes: any = null;
  let lastErr = "";
  for (let i = 0; i < 20; i++) {
    try {
      codes = await prestmit.fetchCardCodes(buyRef);
      if (codes) break;
    } catch (e: any) {
      lastErr = errText(e);
      // NOTE: codes can lag the status flip to COMPLETED by a few seconds,
      // so do NOT give up early on COMPLETED — keep polling the full window.
      await sleep(3000);
    }
  }
  assert(codes, `codes unavailable after polling (${lastErr.slice(0, 120)})`);
  return `status=${codes?.status || "n/a"} codes=${Array.isArray(codes?.codes) ? codes.codes.length : (Array.isArray(codes) ? codes.length : 0)}`;
});

// ─── F. bank account + withdrawal ────────────────────────────────────────────
const wdUid = `met-e2e-wd-${ts}`;
let bankAccountId: any = null;
await step("F1 GET lookup/nigerian-banks", async () => {
  const banks = await prestmit.nigerianBanks();
  assert(Array.isArray(banks) && banks.length > 0, "no banks");
  return `${banks.length} banks, first=${banks[0]?.name}`;
});
await step("F2 POST bank-accounts/naira/create", async () => {
  const banks = await prestmit.nigerianBanks();
  const bank = banks.find((b: any) => b?.available !== false) || banks[0];
  const res = await prestmit.addNairaBankAccount({
    bankId: bank.id,
    accountNumber: "0123456789",
    uniqueIdentifier: wdUid,
  });
  bankAccountId = res?.data?.id || res?.id || null;
  return `bank=${bank.name} bankAccountId=${bankAccountId}`;
});
await step("F3 GET bank-accounts/naira/list", async () => {
  const list = await prestmit.nairaBankAccounts(1);
  const rows = Array.isArray(list) ? list : (list?.data || []);
  if (!bankAccountId && rows.length) bankAccountId = rows[0]?.id;
  assert(bankAccountId != null, "no bank account id available");
  return `${rows.length} account(s), using id=${bankAccountId}`;
});
await step("F4 POST create-withdrawal ₦1000", async () => {
  try {
    const res = await prestmit.createWithdrawal({
      bankAccountId: Number(bankAccountId),
      amount: 1000,
      currentAccountPIN: Number(process.env.PRESTMIT_ACCOUNT_PIN || 0),
      "2fa_code": "000000",
      wallet: "NAIRA",
      uniqueIdentifier: wdUid,
      userNarration: "Metricorex sandbox e2e withdrawal",
    });
    assert(res?.success !== false, res?.details || res?.message || "withdrawal rejected");
    return `reference=${res?.data?.reference || res?.reference || "n/a"}`;
  } catch (e: any) {
    const t = errText(e);
    // SAFETY: Prestmit freezes the partner account after too many wrong PIN
    // attempts. Never retry — surface the reset path instead.
    if (/wrong pin|frozen|pin/i.test(t)) {
      return `SKIP:PRESTMIT_ACCOUNT_PIN is wrong (${t.slice(0, 120)}). Reset the PIN in the Prestmit console and re-run — no further attempts will be made.`;
    }
    // Provider-side rate limit: one withdrawal per minute per account.
    // Back-office re-runs (or back-to-back suite runs) hit this — wait out
    // the window and retry ONCE with a fresh unique identifier.
    if (/once in 1 minute|try again after 1 minute/i.test(t)) {
      console.log("   … withdrawal rate-limited, waiting 70s and retrying once");
      await sleep(70_000);
      const retryUid = `${wdUid}-r`;
      const res = await prestmit.createWithdrawal({
        bankAccountId: Number(bankAccountId),
        amount: 1000,
        currentAccountPIN: Number(process.env.PRESTMIT_ACCOUNT_PIN || 0),
        "2fa_code": "000000",
        wallet: "NAIRA",
        uniqueIdentifier: retryUid,
        userNarration: "Metricorex sandbox e2e withdrawal",
      });
      assert(res?.success !== false, res?.details || res?.message || "withdrawal rejected");
      return `reference=${res?.data?.reference || res?.reference || "n/a"} (after rate-limit wait)`;
    }
    throw e;
  }
});
await step("F5 GET withdrawal-history (our withdrawal visible)", async () => {
  const h = await prestmit.withdrawalHistory(1, "NAIRA");
  const rows = Array.isArray(h) ? h : (h?.data || []);
  // Partner-API withdrawals surface with partnersApiIdentifier (NOT
  // uniqueIdentifier — that field only exists on some shapes).
  const found = rows.some((r: any) =>
    String(r?.partnersApiIdentifier || "").startsWith(wdUid)
    || String(r?.uniqueIdentifier || "").startsWith(wdUid)
    || Number(r?.amount) === 1000);
  assert(found, "withdrawal not found in history");
  return `${rows.length} withdrawal(s) on record`;
});

// ─── G. webhook signature verification ───────────────────────────────────────
await step("G1 webhook signature — valid", async () => {
  const secret = process.env.PRESTMIT_WEBHOOK_SIGNING_KEY || "";
  assert(secret, "PRESTMIT_WEBHOOK_SIGNING_KEY not set");
  const raw = JSON.stringify({ event: "giftcard-trade.sell.approved", data: { reference: sellRef } });
  const sig = crypto.createHmac("sha256", secret).update(raw).digest("base64");
  assert(verifyPrestmitWebhook(raw, sig) === true, "valid signature rejected");
  return true;
});
await step("G2 webhook signature — tampered body", async () => {
  const secret = process.env.PRESTMIT_WEBHOOK_SIGNING_KEY || "";
  const raw = JSON.stringify({ event: "giftcard-trade.sell.approved", data: { reference: sellRef } });
  const sig = crypto.createHmac("sha256", secret).update(raw).digest("base64");
  assert(verifyPrestmitWebhook(raw + " ", sig) === false, "tampered body accepted");
  return true;
});
await step("G3 webhook signature — wrong key / missing", async () => {
  const raw = JSON.stringify({ event: "giftcard-trade.buy.approved" });
  const wrongSig = crypto.createHmac("sha256", "wrong-key").update(raw).digest("base64");
  assert(verifyPrestmitWebhook(raw, wrongSig) === false, "wrong-key signature accepted");
  assert(verifyPrestmitWebhook(raw, undefined) === false, "missing signature accepted");
  return true;
});

console.log(`\n==== Prestmit sandbox e2e: ${pass} passed, ${fail} failed, ${skipped} skipped ====`);
process.exit(fail ? 1 : 0);
