/**
 * PROVIDER LIQUIDITY ENGINE — pre-funding suggestions + reconciliation-officer alerts.
 *
 * The platform's service float lives OUTSIDE the app: users fund their wallets
 * through Flutterwave (collections), but the money the platform spends on their
 * behalf is provider-side — Sogo pays bills/giftcard-buys/RMB, Prestmit settles
 * giftcard buys, Bitnob funds virtual cards, and Flutterwave (or whichever
 * provider is the active transfer rail) settles every bank payout. When one of
 * those balances runs dry, live transactions start failing even though the
 * platform ledger is perfectly healthy — so operators must PRE-FUND providers
 * ahead of demand.
 *
 * This engine answers, per provider wallet, the reconciliation officer's three
 * questions from the live provider balance + observed transaction velocity:
 *
 *   1. How fast is this wallet being drained?   (outflow rate from order tables)
 *   2. How fast does it refill by itself?       (sell-trade settlements, crypto
 *      deposit settlements, collections)
 *   3. How much should we top up NOW so the next `target_cover_days` keep
 *      flowing, including open commitments?
 *
 *   suggested_topup = ceil(net_daily_burn * target_cover_days * (1+buffer%) )
 *                     + pending_commitments − available_balance     (≥ 0)
 *
 * Where the money comes from (the ops runbook encoded in `fund_from_hint`):
 *   Flutterwave (collections float) is the source — sweep Flutterwave →
 *   Sogo/Prestmit for service operations and → Bitnob for virtual cards.
 *   Sogo/Prestmit partly refill themselves when users SELL gift cards to the
 *   platform (the provider pays us) and when Sogo settles crypto deposits.
 *
 * Alerts: `runLiquidityAlertCheck()` (cron every 15 min + on-demand POST) writes
 * dedupe-keyed rows into `admin_notifications` (the admin console bell + the
 * live liquidity alarm hook), emails the reconciliation officers and FCM-pushes
 * any officer's app-user id registered in `liquidity_officer_user_ids`.
 *
 * Every DB read below is wrapped in `.catch(() => EMPTY)` so a missing table or
 * a degraded provider can never break the overview — the feature degrades to
 * "balance only, no velocity" instead of erroring.
 */

import { query } from "../db";
import { getSetting, setSetting } from "./app-config";
import { getAllProviderBalances, ProviderBalanceSnapshot } from "./provider-balances";
import { getActiveTransferProviderName } from "./providers/factory";
import { logAuditEvent } from "./audit";
import { sendEmail } from "./email-sender";
import { sendPushToUsers } from "./push";

// ---------------------------------------------------------------------------
// Configuration (system_settings key `liquidity_config`)
// ---------------------------------------------------------------------------

export interface LiquidityConfig {
  /** Velocity lookback window in days (1-30). Default 7. */
  window_days: number;
  /** Days of net outflow the float should cover after the top-up. Default 3. */
  target_cover_days: number;
  /** Safety margin on top of the target cover, in %. Default 10. */
  buffer_pct: number;
  /** Minimum hours between two alerts for the same provider/currency/urgency. Default 6. */
  alert_cooldown_hours: number;
  /** Master switch for the automatic cron alerting. Default true. */
  enabled: boolean;
}

export const DEFAULT_LIQUIDITY_CONFIG: LiquidityConfig = {
  window_days: 7,
  target_cover_days: 3,
  buffer_pct: 10,
  alert_cooldown_hours: 6,
  enabled: true,
};

const CONFIG_KEY = "liquidity_config";
const OFFICER_EMAILS_KEY = "liquidity_officer_emails";
const OFFICER_USER_IDS_KEY = "liquidity_officer_user_ids";
const LAST_DIGEST_KEY = "liquidity_last_digest_at";
const NOTIF_TYPE = "liquidity_topup";

function clampInt(v: unknown, lo: number, hi: number, dflt: number): number {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return dflt;
  return Math.min(hi, Math.max(lo, n));
}

export async function getLiquidityConfig(): Promise<LiquidityConfig> {
  try {
    const raw = await getSetting(CONFIG_KEY, "");
    if (raw) {
      const p = typeof raw === "string" ? JSON.parse(raw) : raw;
      if (p && typeof p === "object") {
        return {
          window_days: clampInt((p as any).window_days, 1, 30, DEFAULT_LIQUIDITY_CONFIG.window_days),
          target_cover_days: clampInt((p as any).target_cover_days, 1, 30, DEFAULT_LIQUIDITY_CONFIG.target_cover_days),
          buffer_pct: clampInt((p as any).buffer_pct, 0, 100, DEFAULT_LIQUIDITY_CONFIG.buffer_pct),
          alert_cooldown_hours: clampInt((p as any).alert_cooldown_hours, 1, 168, DEFAULT_LIQUIDITY_CONFIG.alert_cooldown_hours),
          enabled: (p as any).enabled !== false,
        };
      }
    }
  } catch {
    /* fall through to defaults */
  }
  return { ...DEFAULT_LIQUIDITY_CONFIG };
}

export async function saveLiquidityConfig(patch: Partial<LiquidityConfig>): Promise<LiquidityConfig> {
  const current = await getLiquidityConfig();
  const next: LiquidityConfig = {
    window_days: clampInt(patch.window_days ?? current.window_days, 1, 30, current.window_days),
    target_cover_days: clampInt(patch.target_cover_days ?? current.target_cover_days, 1, 30, current.target_cover_days),
    buffer_pct: clampInt(patch.buffer_pct ?? current.buffer_pct, 0, 100, current.buffer_pct),
    alert_cooldown_hours: clampInt(patch.alert_cooldown_hours ?? current.alert_cooldown_hours, 1, 168, current.alert_cooldown_hours),
    enabled: patch.enabled == null ? current.enabled : patch.enabled !== false,
  };
  await setSetting(CONFIG_KEY, JSON.stringify(next), "Provider liquidity pre-funding policy");
  return next;
}

/** Reconciliation officers: admin-managed list first, then the .env bootstrap chain. */
export async function getLiquidityOfficerEmails(): Promise<string[]> {
  try {
    const raw = await getSetting(OFFICER_EMAILS_KEY, "");
    if (raw) {
      const p = typeof raw === "string" ? JSON.parse(raw) : raw;
      if (Array.isArray(p)) {
        const emails = p.map((e) => String(e).trim().toLowerCase()).filter((e) => /.+@.+\..+/.test(e));
        if (emails.length > 0) return Array.from(new Set(emails));
      }
    }
  } catch {
    /* fall through to env */
  }
  return (
    parseEmailList(
      process.env.LIQUIDITY_OFFICER_EMAILS ||
        process.env.DISPUTE_ADMIN_EMAILS ||
        process.env.KYC_ADMIN_EMAILS ||
        process.env.SUPPORT_ALERT_EMAIL ||
        process.env.ADMIN_ALERT_EMAIL ||
        "",
    ) || []
  );
}

export async function saveLiquidityOfficerEmails(emails: string[]): Promise<string[]> {
  const clean = Array.from(
    new Set((emails || []).map((e) => String(e).trim().toLowerCase()).filter((e) => /.+@.+\..+/.test(e))),
  );
  await setSetting(OFFICER_EMAILS_KEY, JSON.stringify(clean), "Reconciliation officers receiving liquidity alerts");
  return clean;
}

/** App-user ids that also receive an FCM push (officers who use the mobile app). */
export async function getLiquidityOfficerUserIds(): Promise<string[]> {
  try {
    const raw = await getSetting(OFFICER_USER_IDS_KEY, "");
    if (raw) {
      const p = typeof raw === "string" ? JSON.parse(raw) : raw;
      if (Array.isArray(p)) return p.map((x) => String(x).trim()).filter(Boolean);
    }
  } catch {
    /* ignore */
  }
  return [];
}

function parseEmailList(raw: string): string[] {
  return String(raw || "")
    .split(/[,;\s]+/)
    .map((s) => s.trim().toLowerCase())
    .filter((s) => /.+@.+\..+/.test(s));
}

// ---------------------------------------------------------------------------
// Forecast math — PURE, unit-tested (server/__tests__/liquidity.spec.ts)
// ---------------------------------------------------------------------------

export type Urgency = "none" | "medium" | "high" | "critical";

export interface FlowRow {
  /** Human label of the flow source, e.g. "Bill payments". */
  label: string;
  amount: number;
  count: number;
}

export interface WalletFlowInput {
  currency: string;
  available_balance: number;
  ledger_balance?: number;
  /** Realized outflows over the window (rows: {label, amount, count}). */
  outflows: FlowRow[];
  /** Realized inflows over the window. */
  inflows: FlowRow[];
  /** Outflow totals seen in the last 24h (recency signal). */
  outflows_24h?: FlowRow[];
  /** Open commitments that will consume the balance within ~24h. */
  pending_commitments: number;
  /** The provider_low_balance_thresholds value for this currency (fallback policy). */
  low_threshold?: number;
  low_flag?: boolean;
  /** Ops runbook line for this provider ("top up from Flutterwave..."). */
  fund_from_hint?: string;
}

export interface WalletForecast extends WalletFlowInput {
  outflow_7d: number;
  inflow_7d: number;
  outflow_24h: number;
  daily_outflow: number;
  daily_inflow: number;
  net_daily_burn: number;
  /** null = self-funding / no observed burn. */
  days_of_cover: number | null;
  target_balance: number;
  suggested_topup: number;
  urgency: Urgency;
  reasons: string[];
  fund_from_hint: string;
}

export const FUND_FROM_HINTS: Record<string, string> = {
  flutterwave: "Collections float — user funding lands here. Sweep surplus to Sogo/Prestmit/Bitnob.",
  sogo: "Top up from Flutterwave (transfer to the Sogo settlement account). Refills itself from gift-card sells and crypto-deposit settlements.",
  prestmit: "Top up from Flutterwave (Prestmit wallet funding). Refills itself when users sell gift cards (NAIRA/CEDIS payouts).",
  bitnob: "Top up from Flutterwave (USDT transfer to Bitnob) for virtual cards + stablecoin ops.",
};

const ROUND_DP: Record<string, number> = { NGN: 0, GHS: 0, USD: 2, USDT: 2, USDC: 2 };

function roundTo(currency: string, n: number): number {
  const dp = ROUND_DP[String(currency).toUpperCase()] ?? 2;
  const f = Math.pow(10, dp);
  return Math.round(n * f) / f;
}

function sumRows(rows: FlowRow[] | undefined): number {
  return (rows || []).reduce((a, r) => a + (Number(r.amount) || 0), 0);
}

/**
 * The one place that turns observed flows into a funding decision.
 * No DB / network access — every input is supplied, so this is unit-testable.
 */
export function computeWalletForecast(input: WalletFlowInput, config: LiquidityConfig): WalletForecast {
  const currency = String(input.currency || "").toUpperCase();
  const available = Number(input.available_balance) || 0;
  const windowDays = Math.max(1, config.window_days || DEFAULT_LIQUIDITY_CONFIG.window_days);
  const coverDays = Math.max(1, config.target_cover_days || DEFAULT_LIQUIDITY_CONFIG.target_cover_days);
  const bufferPct = Math.max(0, config.buffer_pct ?? DEFAULT_LIQUIDITY_CONFIG.buffer_pct);

  const outflow7 = Math.max(0, sumRows(input.outflows));
  const inflow7 = Math.max(0, sumRows(input.inflows));
  const outflow24 = Math.max(0, sumRows(input.outflows_24h));
  const pending = Math.max(0, Number(input.pending_commitments) || 0);

  const dailyOut = outflow7 / windowDays;
  const dailyIn = inflow7 / windowDays;
  // Observed 24h burn is a recency override: if yesterday was much heavier than
  // the 7-day average, plan for the heavier rate (spikes are the usual cause of
  // dry floats, not the average).
  const recentDailyOut = outflow24; // last 24h IS one day of data
  const effectiveDailyOut = Math.max(dailyOut, recentDailyOut);
  const netDailyBurn = Math.max(0, effectiveDailyOut - dailyIn);

  const daysOfCover = netDailyBurn > 0 ? available / netDailyBurn : available > 0 ? null : 0;

  const targetBalance = roundTo(
    currency,
    netDailyBurn * coverDays * (1 + bufferPct / 100) + pending,
  );
  let suggested = Math.max(0, roundTo(currency, targetBalance - available));

  const reasons: string[] = [];
  let urgency: Urgency = "none";

  const hasActivity = outflow7 > 0 || inflow7 > 0 || pending > 0;

  if (!hasActivity) {
    // No observed demand in the window — fall back to the low-balance policy so
    // an idle-but-starving wallet still gets a concrete number, not silence.
    const thr = Number(input.low_threshold);
    if (input.low_flag || (Number.isFinite(thr) && available <= thr)) {
      const floorTop = Number.isFinite(thr) ? Math.max(0, roundTo(currency, thr * 2 - available)) : 0;
      suggested = Math.max(suggested, floorTop);
      urgency = floorTop > 0 ? "medium" : "none";
      if (floorTop > 0) {
        reasons.push(
          `No transactions in the last ${windowDays}d, but the balance is at/below the alert floor (${thr} ${currency}). Suggesting 2x the alert threshold.`,
        );
      }
    }
    return {
      ...input,
      outflow_7d: roundTo(currency, outflow7),
      inflow_7d: roundTo(currency, inflow7),
      outflow_24h: roundTo(currency, outflow24),
      daily_outflow: roundTo(currency, dailyOut),
      daily_inflow: roundTo(currency, dailyIn),
      net_daily_burn: 0,
      days_of_cover: available > 0 ? null : 0,
      target_balance: roundTo(currency, Math.max(0, suggested)),
      suggested_topup: suggested,
      urgency,
      reasons,
      fund_from_hint:
        input.fund_from_hint || "Top up from the collections float (Flutterwave).",
    } as WalletForecast;
  }

  const pendingExceeds = pending > 0 && pending >= available && netDailyBurn + pending > available;

  if (available <= 0 && (netDailyBurn > 0 || pending > 0)) {
    urgency = "critical";
    reasons.push("Balance is empty/negative while transactions are still flowing — live orders will fail.");
  } else if (daysOfCover != null && daysOfCover < 0.5) {
    urgency = "critical";
    reasons.push(`Less than half a day of cover left (${daysOfCover.toFixed(2)}d at the observed burn rate).`);
  } else if (pendingExceeds || (daysOfCover != null && daysOfCover < 1)) {
    urgency = "high";
    if (pendingExceeds) reasons.push(`Open commitments (${pending.toLocaleString()} ${currency}) already exceed the available balance.`);
    else reasons.push(`Less than one day of cover left (${daysOfCover!.toFixed(2)}d).`);
  } else if (suggested > 0) {
    urgency = "medium";
    reasons.push(`Cover is below the ${coverDays}-day target (observed burn ${netDailyBurn.toFixed(0)} ${currency}/day net).`);
  } else if (input.low_flag) {
    urgency = "medium";
  }

  if (netDailyBurn > 0) {
    reasons.push(
      `Burn ≈ ${roundTo(currency, effectiveDailyOut).toLocaleString()} ${currency}/day out vs ${roundTo(currency, dailyIn).toLocaleString()} ${currency}/day in over the last ${windowDays}d.`,
    );
  } else {
    reasons.push("Inflows currently cover outflows (self-funding) — no top-up needed while that holds.");
  }
  if (pending > 0) reasons.push(`Open commitments queued against this balance: ${pending.toLocaleString()} ${currency}.`);

  return {
    ...input,
    outflow_7d: roundTo(currency, outflow7),
    inflow_7d: roundTo(currency, inflow7),
    outflow_24h: roundTo(currency, outflow24),
    daily_outflow: roundTo(currency, dailyOut),
    daily_inflow: roundTo(currency, dailyIn),
    net_daily_burn: roundTo(currency, netDailyBurn),
    days_of_cover: daysOfCover == null ? null : Math.round(daysOfCover * 100) / 100,
    target_balance: roundTo(currency, Math.max(targetBalance, 0)),
    suggested_topup: suggested,
    urgency,
    reasons,
    fund_from_hint:
      input.fund_from_hint || "Top up from the collections float (Flutterwave).",
  } as WalletForecast;
}

// ---------------------------------------------------------------------------
// Velocity measurement — one pass per source, 7d + 24h via FILTER
// ---------------------------------------------------------------------------

interface RawFlows {
  out: FlowRow[];
  out24: FlowRow[];
  inflow: FlowRow[];
  pending: number;
}

const EMPTY_FLOWS: RawFlows = { out: [], out24: [], inflow: [], pending: 0 };

function row(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

async function q(sql: string, params: any[] = []): Promise<any[]> {
  try {
    const res = await query(sql, params);
    return res.rows || [];
  } catch {
    return [];
  }
}

/** Sogo NGN: bills + giftcard buys + RMB consume; giftcard sells + crypto deposits refill. */
async function sogoFlows(since7: string, since1: string): Promise<RawFlows> {
  const [bills, buys, rmb, sells, deposits] = await Promise.all([
    q(
      `SELECT
         COALESCE(SUM(amount) FILTER (WHERE created_at >= $1), 0) AS out1,
         COALESCE(SUM(amount) FILTER (WHERE created_at >= $2), 0) AS out7,
         COUNT(*) FILTER (WHERE created_at >= $2 AND status = 'success') AS c7,
         COALESCE(SUM(amount) FILTER (WHERE status = 'pending'), 0) AS pend
       FROM bill_payments
       WHERE status IN ('success', 'pending')`,
      [since1, since7],
    ),
    q(
      `SELECT
         COALESCE(SUM(card_price * quantity) FILTER (WHERE created_at >= $1), 0) AS out1,
         COALESCE(SUM(card_price * quantity) FILTER (WHERE created_at >= $2), 0) AS out7,
         COUNT(*) FILTER (WHERE created_at >= $2 AND status = 'completed') AS c7,
         COALESCE(SUM(card_price * quantity) FILTER (WHERE status IN ('pending', 'processing')), 0) AS pend
       FROM giftcard_buy_orders
       WHERE provider = 'sogo' AND status IN ('completed', 'pending', 'processing')`,
      [since1, since7],
    ),
    q(
      `SELECT
         COALESCE(SUM(ngn_gross) FILTER (WHERE created_at >= $1), 0) AS out1,
         COALESCE(SUM(ngn_gross) FILTER (WHERE created_at >= $2), 0) AS out7,
         COUNT(*) FILTER (WHERE created_at >= $2 AND status = 'completed') AS c7,
         COALESCE(SUM(ngn_gross) FILTER (WHERE status = 'processing'), 0) AS pend
       FROM rmb_orders
       WHERE status IN ('completed', 'processing')`,
      [since1, since7],
    ),
    q(
      `SELECT
         COALESCE(SUM(amount) FILTER (WHERE COALESCE(credited_at, updated_at, created_at) >= $1), 0) AS in1,
         COALESCE(SUM(amount) FILTER (WHERE COALESCE(credited_at, updated_at, created_at) >= $2), 0) AS in7,
         COUNT(*) FILTER (WHERE COALESCE(credited_at, updated_at, created_at) >= $2) AS c7
       FROM giftcard_sell_trades
       WHERE provider = 'sogo' AND status IN ('approved', 'settled')`,
      [since1, since7],
    ),
    q(
      `SELECT
         COALESCE(SUM(COALESCE(ngn_gross, ngn_net, 0)) FILTER (WHERE COALESCE(updated_at, created_at) >= $1), 0) AS in1,
         COALESCE(SUM(COALESCE(ngn_gross, ngn_net, 0)) FILTER (WHERE COALESCE(updated_at, created_at) >= $2), 0) AS in7,
         COUNT(*) FILTER (WHERE COALESCE(updated_at, created_at) >= $2) AS c7
       FROM crypto_deposit_sales
       WHERE status = 'completed'`,
      [since1, since7],
    ),
  ]);
  return {
    out: [
      { label: "Bill payments", amount: row(bills[0]?.out7), count: row(bills[0]?.c7) },
      { label: "Gift card purchases", amount: row(buys[0]?.out7), count: row(buys[0]?.c7) },
      { label: "RMB orders", amount: row(rmb[0]?.out7), count: row(rmb[0]?.c7) },
    ].filter((r) => r.amount > 0 || r.count > 0),
    out24: [{ label: "All service purchases", amount: row(bills[0]?.out1) + row(buys[0]?.out1) + row(rmb[0]?.out1), count: 0 }].filter((r) => r.amount > 0),
    inflow: [
      { label: "Gift card sell settlements", amount: row(sells[0]?.in7), count: row(sells[0]?.c7) },
      { label: "Crypto deposit settlements", amount: row(deposits[0]?.in7), count: row(deposits[0]?.c7) },
    ].filter((r) => r.amount > 0 || r.count > 0),
    pending: row(bills[0]?.pend) + row(buys[0]?.pend) + row(rmb[0]?.pend),
  };
}

/** Prestmit NGN/GHS: giftcard buys consume; giftcard sell settlements refill. */
async function prestmitFlows(since7: string, since1: string): Promise<Record<string, RawFlows>> {
  const [buys, sells] = await Promise.all([
    q(
      `SELECT
         payment_method,
         COALESCE(SUM(card_price * quantity) FILTER (WHERE created_at >= $1), 0) AS out1,
         COALESCE(SUM(card_price * quantity) FILTER (WHERE created_at >= $2), 0) AS out7,
         COUNT(*) FILTER (WHERE created_at >= $2 AND status = 'completed') AS c7,
         COALESCE(SUM(card_price * quantity) FILTER (WHERE status IN ('pending', 'processing')), 0) AS pend
       FROM giftcard_buy_orders
       WHERE provider = 'prestmit' AND status IN ('completed', 'pending', 'processing')
       GROUP BY payment_method`,
      [since1, since7],
    ),
    q(
      `SELECT
         payout_method,
         COALESCE(SUM(amount) FILTER (WHERE COALESCE(credited_at, updated_at, created_at) >= $1), 0) AS in1,
         COALESCE(SUM(amount) FILTER (WHERE COALESCE(credited_at, updated_at, created_at) >= $2), 0) AS in7,
         COUNT(*) FILTER (WHERE COALESCE(credited_at, updated_at, created_at) >= $2) AS c7
       FROM giftcard_sell_trades
       WHERE provider = 'prestmit' AND status IN ('approved', 'settled')
       GROUP BY payout_method`,
      [since1, since7],
    ),
  ]);
  const out: Record<string, RawFlows> = {
    NGN: { ...EMPTY_FLOWS },
    GHS: { ...EMPTY_FLOWS },
  };
  const curOf = (m: unknown) => (String(m || "NAIRA").toUpperCase() === "CEDIS" ? "GHS" : "NGN");
  for (const b of buys) {
    const c = curOf(b.payment_method);
    out[c] = out[c] || { ...EMPTY_FLOWS };
    out[c].out.push({ label: "Gift card purchases", amount: row(b.out7), count: row(b.c7) });
    out[c].out24.push({ label: "Gift card purchases", amount: row(b.out1), count: 0 });
    out[c].pending += row(b.pend);
  }
  for (const s of sells) {
    const c = curOf(s.payout_method);
    out[c] = out[c] || { ...EMPTY_FLOWS };
    out[c].inflow.push({ label: "Gift card sell settlements", amount: row(s.in7), count: row(s.c7) });
  }
  for (const c of Object.keys(out)) {
    out[c].out = out[c].out.filter((r) => r.amount > 0 || r.count > 0);
    out[c].out24 = out[c].out24.filter((r) => r.amount > 0);
    out[c].inflow = out[c].inflow.filter((r) => r.amount > 0 || r.count > 0);
  }
  return out;
}

/** Bitnob USD (+ any other currency the card feed reports): card funding consumes. */
async function bitnobFlows(since7: string, since1: string): Promise<Record<string, RawFlows>> {
  const rows = await q(
    `SELECT
       currency,
       COALESCE(SUM(amount) FILTER (WHERE created_at >= $1), 0) AS out1,
       COALESCE(SUM(amount) FILTER (WHERE created_at >= $2), 0) AS out7,
       COUNT(*) FILTER (WHERE created_at >= $2) AS c7
     FROM virtual_card_transactions
     WHERE type = 'fund' AND status = 'success'
     GROUP BY currency`,
    [since1, since7],
  );
  const out: Record<string, RawFlows> = {};
  for (const r of rows) {
    const c = String(r.currency || "USD").toUpperCase();
    out[c] = {
      out: [{ label: "Virtual card funding", amount: row(r.out7), count: row(r.c7) }].filter((x) => x.amount > 0 || x.count > 0),
      out24: [{ label: "Virtual card funding", amount: row(r.out1), count: 0 }].filter((x) => x.amount > 0),
      inflow: [],
      pending: 0,
    };
  }
  return out;
}

/**
 * Payout rail (active transfer provider — default Flutterwave): transfer_queue
 * consumes; collections (`transactions` credits with a payment_provider) refill.
 * Returns flows keyed by provider key so Monnify/Squad rails attribute correctly.
 */
async function payoutRailFlows(since7: string, since1: string): Promise<{ flows: Record<string, RawFlows>; rail: string }> {
  let transferProvider = "flutterwave";
  try {
    transferProvider = String((await getActiveTransferProviderName()) || "flutterwave").toLowerCase();
  } catch {
    /* default */
  }
  const [transfers, collections] = await Promise.all([
    q(
      `SELECT
         currency,
         COALESCE(SUM(amount) FILTER (WHERE COALESCE(updated_at, created_at) >= $1), 0) AS out1,
         COALESCE(SUM(amount) FILTER (WHERE COALESCE(updated_at, created_at) >= $2), 0) AS out7,
         COUNT(*) FILTER (WHERE COALESCE(updated_at, created_at) >= $2 AND status = 'success') AS c7,
         COALESCE(SUM(amount) FILTER (WHERE status IN ('pending', 'processing')), 0) AS pend
       FROM transfer_queue
       WHERE status IN ('success', 'pending', 'processing')
       GROUP BY currency`,
      [since1, since7],
    ),
    q(
      `SELECT
         payment_provider,
         currency,
         COALESCE(SUM(amount) FILTER (WHERE created_at >= $1), 0) AS in1,
         COALESCE(SUM(amount) FILTER (WHERE created_at >= $2), 0) AS in7,
         COUNT(*) FILTER (WHERE created_at >= $2) AS c7
       FROM transactions
       WHERE status = 'success'
         AND payment_provider IS NOT NULL
         AND (direction = 'credit' OR (direction IS NULL AND type = 'credit'))
       GROUP BY payment_provider, currency`,
      [since1, since7],
    ),
  ]);
  const out: Record<string, RawFlows> = {};

  for (const t of transfers) {
    const c = String(t.currency || "NGN").toUpperCase();
    const key = `${transferProvider}:${c}`;
    out[key] = {
      out: [{ label: "Bank transfers / payouts", amount: row(t.out7), count: row(t.c7) }].filter((x) => x.amount > 0 || x.count > 0),
      out24: [{ label: "Bank transfers / payouts", amount: row(t.out1), count: 0 }].filter((x) => x.amount > 0),
      inflow: [],
      pending: row(t.pend),
    };
  }
  for (const col of collections) {
    const prov = String(col.payment_provider || "").toLowerCase();
    const c = String(col.currency || "NGN").toUpperCase();
    const key = `${prov}:${c}`;
    out[key] = out[key] || { out: [], out24: [], inflow: [], pending: 0 };
    out[key].inflow.push({ label: "User collections (funding, invoices, links, store)", amount: row(col.in7), count: row(col.c7) });
    out[key].inflow = out[key].inflow.filter((r) => r.amount > 0 || r.count > 0);
  }
  return { flows: out, rail: transferProvider };
}

// ---------------------------------------------------------------------------
// Full forecast
// ---------------------------------------------------------------------------

export interface ProviderForecast {
  provider: string;
  label: string;
  role: string;
  configured: boolean;
  ok: boolean;
  error: string | null;
  fund_from_hint: string;
  wallets: WalletForecast[];
}

export interface LiquidityOverview {
  generated_at: string;
  config: LiquidityConfig;
  window_days: number;
  transfer_rail: string;
  providers: ProviderForecast[];
  /** Flattened, urgency-ordered list of wallets that need pre-funding now. */
  actions_needed: Array<WalletForecast & { provider: string; provider_label: string }>;
  officers_emails: string[];
  officers_push_user_ids: string[];
  last_digest_at: string | null;
}

export async function getLiquidityOverview(config?: LiquidityConfig): Promise<LiquidityOverview> {
  const cfg = config || (await getLiquidityConfig());
  const now = Date.now();
  const since7 = new Date(now - cfg.window_days * 24 * 3600 * 1000).toISOString();
  const since1 = new Date(now - 24 * 3600 * 1000).toISOString();

  const [snapshots, sogo, prestmit, bitnob, railResult, officers, pushIds, lastDigest] = await Promise.all([
    getAllProviderBalances().catch(() => ({ providers: [] as ProviderBalanceSnapshot[], any_low: [] as any[], fetched_at: new Date().toISOString() })),
    sogoFlows(since7, since1),
    prestmitFlows(since7, since1),
    bitnobFlows(since7, since1),
    payoutRailFlows(since7, since1),
    getLiquidityOfficerEmails(),
    getLiquidityOfficerUserIds(),
    getSetting(LAST_DIGEST_KEY, "").catch(() => ""),
  ]);
  const rail = railResult.flows;
  const transferRail = railResult.rail;

  const lowsByWallet = new Map<string, any>();
  for (const w of snapshots.any_low || []) lowsByWallet.set(`${(w as any).provider}:${w.currency}`, w);

  // provider_low_balance_thresholds for the no-activity fallback policy
  let thresholds: Record<string, number> = {};
  try {
    const raw = await getSetting("provider_low_balance_thresholds", "");
    if (raw) thresholds = typeof raw === "string" ? JSON.parse(raw) : raw;
  } catch {
    /* defaults not needed for display */
  }

  const providers: ProviderForecast[] = (snapshots.providers || []).map((snap) => {
    const key = snap.provider;
    const wallets = (snap.wallets || []).map((w) => {
      const currency = String(w.currency || "").toUpperCase();
      const flows: RawFlows =
        key === "sogo"
          ? sogo
          : key === "prestmit"
            ? prestmit[currency] || prestmit["NGN"] || EMPTY_FLOWS
            : key === "bitnob"
              ? bitnob[currency] || EMPTY_FLOWS
              : rail[`${key}:${currency}`] || EMPTY_FLOWS;
      const lowRec = lowsByWallet.get(`${key}:${currency}`);
      const forecast = computeWalletForecast(
        {
          currency,
          available_balance: w.available_balance,
          ledger_balance: w.ledger_balance,
          outflows: flows.out,
          inflows: flows.inflow,
          outflows_24h: flows.out24,
          pending_commitments: flows.pending,
          low_threshold: thresholds[currency],
          low_flag: !!w.low || !!(lowRec && lowRec.low),
          fund_from_hint: FUND_FROM_HINTS[key] || FUND_FROM_HINTS.flutterwave,
        },
        cfg,
      );
      return forecast;
    });
    return {
      provider: key,
      label: snap.label,
      role: snap.role,
      configured: snap.configured,
      ok: snap.ok,
      error: snap.error,
      fund_from_hint: FUND_FROM_HINTS[key] || FUND_FROM_HINTS.flutterwave,
      wallets,
    };
  });

  const actions_needed = providers
    .flatMap((p) => p.wallets.map((w) => ({ ...w, provider: p.provider, provider_label: p.label || p.provider })))
    .filter((w) => w.suggested_topup > 0 && w.urgency !== "none")
    .sort((a, b) => {
      const rank: Record<Urgency, number> = { critical: 0, high: 1, medium: 2, none: 3 };
      return rank[a.urgency] - rank[b.urgency] || b.suggested_topup - a.suggested_topup;
    });

  return {
    generated_at: new Date().toISOString(),
    config: cfg,
    window_days: cfg.window_days,
    transfer_rail: transferRail,
    providers,
    actions_needed,
    officers_emails: officers,
    officers_push_user_ids: pushIds,
    last_digest_at: lastDigest || null,
  };
}

// ---------------------------------------------------------------------------
// Alert routine — cron + admin "Run check now"
// ---------------------------------------------------------------------------

export interface AlertCheckResult {
  ran_at: string;
  forced: boolean;
  actions: Array<{ provider: string; currency: string; urgency: Urgency; suggested_topup: number; available_balance: number }>;
  notifications_created: number;
  emails_sent: number;
  pushes_sent: number;
  skipped?: string;
}

function fmtN(currency: string, n: number): string {
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency, maximumFractionDigits: 2 }).format(n);
  } catch {
    return `${currency} ${Number(n).toLocaleString()}`;
  }
}

function esc(s: string): string {
  return String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Evaluate liquidity and raise alerts. Idempotent within the cooldown:
 * one admin_notification per (provider, currency, urgency) per cooldown window,
 * one email digest per cooldown window (unless `force`).
 */
export async function runLiquidityAlertCheck(opts: { force?: boolean; reason?: string } = {}): Promise<AlertCheckResult> {
  const cfg = await getLiquidityConfig();
  const result: AlertCheckResult = {
    ran_at: new Date().toISOString(),
    forced: !!opts.force,
    actions: [],
    notifications_created: 0,
    emails_sent: 0,
    pushes_sent: 0,
  };
  if (!cfg.enabled && !opts.force) {
    result.skipped = "liquidity alerting disabled in config";
    return result;
  }

  const overview = await getLiquidityOverview(cfg);
  result.actions = overview.actions_needed.map((w) => ({
    provider: w.provider,
    currency: w.currency,
    urgency: w.urgency,
    suggested_topup: w.suggested_topup,
    available_balance: w.available_balance,
  }));
  if (overview.actions_needed.length === 0) return result;

  const cooldownMs = Math.max(1, cfg.alert_cooldown_hours) * 3600 * 1000;
  const fresh: Array<WalletForecast & { provider: string; provider_label: string }> = [];

  for (const action of overview.actions_needed) {
    const dedupeKey = `${NOTIF_TYPE}:${action.provider}:${action.currency}:${action.urgency}`.slice(0, 120);
    const recent = await q(
      `SELECT 1 FROM admin_notifications
        WHERE type = $1 AND dedupe_key = $2 AND created_at >= $3
        LIMIT 1`,
      [NOTIF_TYPE, dedupeKey, new Date(Date.now() - cooldownMs).toISOString()],
    );
    if (recent.length > 0 && !opts.force) continue;

    const title =
      action.urgency === "critical"
        ? `URGENT — pre-fund ${action.provider_label} ${action.currency} now`
        : action.urgency === "high"
          ? `Pre-fund ${action.provider_label} ${action.currency} within 24h`
          : `Top-up suggested: ${action.provider_label} ${action.currency}`;
    const body =
      `Suggested top-up: ${fmtN(action.currency, action.suggested_topup)}\n` +
      `Available balance: ${fmtN(action.currency, action.available_balance)}\n` +
      `Net burn: ${fmtN(action.currency, action.net_daily_burn)}/day · cover: ${action.days_of_cover == null ? "self-funding" : `${action.days_of_cover}d`}\n` +
      `${action.reasons.join(" ")}`;

    const inserted = await q(
      `INSERT INTO admin_notifications (type, title, body, dedupe_key)
       VALUES ($1, $2, $3, $4)
       RETURNING id`,
      [NOTIF_TYPE, title, body, dedupeKey],
    ).catch(() => [] as any[]);
    if (inserted.length > 0) {
      result.notifications_created += 1;
      fresh.push(action);
    }
  }

  if (fresh.length === 0) return result;

  // Email digest — one email per officer per cooldown window.
  const lastDigest = overview.last_digest_at ? Date.parse(overview.last_digest_at) : 0;
  const digestDue = opts.force || !Number.isFinite(lastDigest) || Date.now() - lastDigest >= cooldownMs;
  if (digestDue && overview.officers_emails.length > 0) {
    const rowsHtml = fresh
      .map(
        (w) => `<tr>
          <td style="padding:8px;border:1px solid #eee">${esc(w.provider_label)} — ${esc(w.currency)}</td>
          <td style="padding:8px;border:1px solid #eee"><b>${esc(w.urgency)}</b></td>
          <td style="padding:8px;border:1px solid #eee">${esc(fmtN(w.currency, w.available_balance))}</td>
          <td style="padding:8px;border:1px solid #eee">${esc(fmtN(w.currency, w.net_daily_burn))}/day</td>
          <td style="padding:8px;border:1px solid #eee">${w.days_of_cover == null ? "self-funding" : `${esc(String(w.days_of_cover))}d`}</td>
          <td style="padding:8px;border:1px solid #eee"><b style="color:#b45309">${esc(fmtN(w.currency, w.suggested_topup))}</b></td>
        </tr>`,
      )
      .join("");
    const html = `
      <div style="font-family:Arial,Helvetica,sans-serif;max-width:640px">
        <h2 style="margin:0 0 8px">Provider pre-funding required</h2>
        <p style="margin:0 0 12px;color:#555">
          Based on the last ${overview.window_days} days of transaction velocity (${esc(opts.reason || "scheduled check")}),
          the following provider balances need a top-up to keep service transactions flowing.
        </p>
        <table style="border-collapse:collapse;width:100%;font-size:13px">
          <thead><tr style="background:#f7f7f7">
            <th align="left" style="padding:8px;border:1px solid #eee">Provider</th>
            <th align="left" style="padding:8px;border:1px solid #eee">Urgency</th>
            <th align="left" style="padding:8px;border:1px solid #eee">Available</th>
            <th align="left" style="padding:8px;border:1px solid #eee">Net burn</th>
            <th align="left" style="padding:8px;border:1px solid #eee">Cover</th>
            <th align="left" style="padding:8px;border:1px solid #eee">Suggested top-up</th>
          </tr></thead>
          <tbody>${rowsHtml}</tbody>
        </table>
        <p style="margin:12px 0 0;color:#555;font-size:12px">
          Runbook: Flutterwave is the collections float — sweep to Sogo/Prestmit for service operations and to Bitnob for virtual cards.
          Open Admin → Provider's Balance → Liquidity for the full breakdown.
        </p>
      </div>`;
    for (const email of overview.officers_emails) {
      const sent = await sendEmail(email, "Reconciliation Officer", `Pre-funding required — ${fresh.length} provider wallet(s) low`, html).catch(() => false);
      if (sent) result.emails_sent += 1;
    }
    await setSetting(LAST_DIGEST_KEY, new Date().toISOString(), "Last liquidity digest sent").catch(() => {});
  }

  // FCM push to officers who also use the mobile app (registered device tokens).
  if (overview.officers_push_user_ids.length > 0) {
    try {
      const first = fresh[0];
      await sendPushToUsers(
        overview.officers_push_user_ids.map((userId) => ({ userId })),
        {
          title: "Provider pre-funding required",
          body: `${first.provider_label} ${first.currency}: top up ${fmtN(first.currency, first.suggested_topup)}${fresh.length > 1 ? ` (+${fresh.length - 1} more)` : ""}.`,
          data: { type: "liquidity_topup", deepLink: "admin://liquidity" },
          collapseKey: "liquidity_topup",
        },
        { type: "liquidity_topup", inApp: false },
      );
      result.pushes_sent = overview.officers_push_user_ids.length;
    } catch {
      /* push is best-effort */
    }
  }

  await logAuditEvent({
    action: "liquidity.alert.check",
    entityType: "liquidity",
    entityId: opts.reason || "cron",
    newValues: {
      actions: result.actions,
      notifications_created: result.notifications_created,
      emails_sent: result.emails_sent,
      pushed: result.pushes_sent,
    },
  }).catch(() => {});

  return result;
}
