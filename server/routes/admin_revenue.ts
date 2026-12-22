/**
 * ADMIN — Revenue analytics (mounted at /api/admin/revenue).
 *
 * GET /analytics — the Dashboard revenue view:
 *   - overall: platform revenue for 30d / prev 30d / MTD, NGN headline +
 *     USD, GMV, take rate and the 30d delta.
 *   - products: one row PER PRODUCT the platform monetises — revenue, GMV,
 *     transaction count, take rate, share of total and the period delta.
 *   - series: 30-day daily revenue (NGN + USD) merged across products.
 *   - degraded: product keys whose own queries failed — everything else
 *     still serves (the Personal Overview 500 taught us: never let one
 *     missing table blank a whole admin page).
 *
 * REVENUE DEFINITIONS (what the platform actually earns — NOT GMV):
 *   Per-product fees/margins/commissions from each product's OWN
 *   authoritative record, so no product double counts:
 *     transfers      → transactions rows transaction_type='fee' (only the
 *                      transfer rails write those — services/transfer.ts and
 *                      services/fees.ts chargeAncillaryFee, whose only caller
 *                      is routes/transfers.ts)
 *     bills          → bill_payments.fee                      (success)
 *     giftcards_sell → amount − payout_amount                 (settled)
 *     giftcards_buy  → giftcard_buy_orders.fee                (completed)
 *     esim           → esim_orders.fee                        (success)
 *     virtualcards   → virtual_card_transactions.fee          (completed, USD)
 *     crypto         → crypto_sales.fee                       (completed)
 *     swap           → transactions swap rows .fee            (success)
 *     boosts         → transactions boost rows .fee           (success)
 *     savings        → savings_transactions.fee               (success)
 *     live_gifts     → commission_amount                      (completed)
 *     marketplace    → market_orders.fee                      (paid/shipped/completed)
 *     store          → store_orders.fee                       (paid)
 *     invoices       → invoice_payments.fee                   (success)
 *     payment_links  → payment_link_payments.fee              (success)
 *     donations      → donation_contributions.fee             (success)
 *     ai_credits     → ai_credit_purchases.amount             (success; pure
 *                      digital good — the full purchase price is revenue)
 *     subscriptions  → transactions subscription/referral_bonus credit
 *                      rows with wallet_id IS NULL (established /overview
 *                      convention)
 *
 * Auth: self-contained (authenticateAdmin + view_dashboard), same shape as
 * the other feature admin routers mounted from index.ts.
 */

import express from "express";
import { query } from "../db";
import { authenticateAdmin, requirePermission } from "../middleware/adminAuth";

const router = express.Router();
router.use(authenticateAdmin);
router.use(requirePermission("view_dashboard"));

const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

interface ProductSpec {
  key: string;
  label: string;
  /** Currency the product bills in when the table has no per-row currency. */
  fixedCurrency?: string;
  scalars: string;
  series: string;
}

// Scalar windows: rev30d (NOW-30d), revPrev30d (60-30d ago), revMtd (since
// month start), revAll; gmv30d + tx30d in the same window. The currency is
// injected as an expression: a literal ('NGN') for fixed-currency products
// whose tables may not even carry a currency column, or COALESCE(currency,..)
// where rows bill in mixed currencies. Grouped by currency so mixed-currency
// products split cleanly.
const scalarSelect = (revenueExpr: string, gmvExpr: string, table: string, statusFilter: string, currencyExpr: string) => `
    SELECT
      ${currencyExpr} AS currency,
      COALESCE(SUM(${revenueExpr}) FILTER (WHERE created_at > NOW() - INTERVAL '30 days'), 0)::float8 AS rev30d,
      COALESCE(SUM(${revenueExpr}) FILTER (WHERE created_at > NOW() - INTERVAL '60 days' AND created_at <= NOW() - INTERVAL '30 days'), 0)::float8 AS rev_prev30d,
      COALESCE(SUM(${revenueExpr}) FILTER (WHERE created_at >= date_trunc('month', NOW())), 0)::float8 AS rev_mtd,
      COALESCE(SUM(${revenueExpr}), 0)::float8 AS rev_all,
      COALESCE(SUM(${gmvExpr}) FILTER (WHERE created_at > NOW() - INTERVAL '30 days'), 0)::float8 AS gmv30d,
      COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '30 days')::int AS tx30d
    FROM ${table}
    WHERE ${statusFilter}
    GROUP BY currency`;

// 30-day daily series, NGN and USD buckets in one pass (other currencies are
// tracked in the scalar payload, not the trend chart). ngnCond/usdCond let
// fixed-currency products land their whole sum in the right bucket.
const seriesSelect = (revenueExpr: string, table: string, statusFilter: string, ngnCond: string, usdCond: string) => `
    SELECT to_char(d.day, 'YYYY-MM-DD') AS day,
           COALESCE(SUM(${revenueExpr}) FILTER (WHERE ${ngnCond}), 0)::float8 AS ngn,
           COALESCE(SUM(${revenueExpr}) FILTER (WHERE ${usdCond}), 0)::float8 AS usd
    FROM generate_series(CURRENT_DATE - INTERVAL '29 days', CURRENT_DATE, INTERVAL '1 day') AS d(day)
    LEFT JOIN ${table} t
      ON date_trunc('day', t.created_at) = d.day
     AND ${statusFilter.replace(/\bcreated_at\b/g, "t.created_at")}
    GROUP BY d.day
    ORDER BY d.day`;

// Table carries a per-row currency column (nullable in places).
const CUR = "COALESCE(currency, 'NGN')";
const NGN_USD = ["t.currency = 'NGN'", "t.currency = 'USD'"] as const;
const NGN_ONLY = ["TRUE", "FALSE"] as const;
const USD_ONLY = ["FALSE", "TRUE"] as const;

const PRODUCTS: ProductSpec[] = [
  {
    key: "transfers",
    label: "Transfers",
    scalars: scalarSelect("fee", "amount", "transactions",
      "status = 'success' AND transaction_type = 'fee' AND type = 'debit'", CUR),
    series: seriesSelect("fee", "transactions",
      "status = 'success' AND transaction_type = 'fee' AND type = 'debit'", ...NGN_USD),
  },
  {
    key: "bills",
    label: "Bills (airtime/data/TV)",
    fixedCurrency: "NGN",
    scalars: scalarSelect("fee", "total", "bill_payments", "status = 'success'", "'NGN'"),
    series: seriesSelect("fee", "bill_payments", "status = 'success'", ...NGN_ONLY),
  },
  {
    // Platform margin: the card's face value minus what we credit the user.
    key: "giftcards_sell",
    label: "Gift cards — sell",
    fixedCurrency: "NGN",
    scalars: scalarSelect("(amount - payout_amount)", "amount", "giftcard_sell_trades", "status = 'settled'", "'NGN'"),
    series: seriesSelect("(amount - payout_amount)", "giftcard_sell_trades", "status = 'settled'", ...NGN_ONLY),
  },
  {
    key: "giftcards_buy",
    label: "Gift cards — buy",
    fixedCurrency: "NGN",
    scalars: scalarSelect("fee", "total_charged", "giftcard_buy_orders", "status = 'completed'", "'NGN'"),
    series: seriesSelect("fee", "giftcard_buy_orders", "status = 'completed'", ...NGN_ONLY),
  },
  {
    key: "esim",
    label: "eSIM (travel data)",
    fixedCurrency: "NGN",
    scalars: scalarSelect("fee", "total", "esim_orders", "status = 'success'", "'NGN'"),
    series: seriesSelect("fee", "esim_orders", "status = 'success'", ...NGN_ONLY),
  },
  {
    key: "virtualcards",
    label: "Virtual cards (USD)",
    fixedCurrency: "USD",
    scalars: scalarSelect("fee", "amount", "virtual_card_transactions", "status = 'completed'", "'USD'"),
    series: seriesSelect("fee", "virtual_card_transactions", "status = 'completed'", ...USD_ONLY),
  },
  {
    key: "crypto",
    label: "Crypto → NGN",
    fixedCurrency: "NGN",
    scalars: scalarSelect("fee", "settlement_amount", "crypto_sales", "status = 'completed'", "'NGN'"),
    series: seriesSelect("fee", "crypto_sales", "status = 'completed'", ...NGN_ONLY),
  },
  {
    key: "swap",
    label: "Swap",
    scalars: scalarSelect("fee", "amount", "transactions",
      "status = 'success' AND transaction_type = 'swap'", CUR),
    series: seriesSelect("fee", "transactions",
      "status = 'success' AND transaction_type = 'swap'", ...NGN_USD),
  },
  {
    key: "boosts",
    label: "Post boosts",
    scalars: scalarSelect("fee", "amount", "transactions",
      "status = 'success' AND transaction_type = 'boost'", CUR),
    series: seriesSelect("fee", "transactions",
      "status = 'success' AND transaction_type = 'boost'", ...NGN_USD),
  },
  {
    key: "savings",
    label: "Savings vaults",
    fixedCurrency: "NGN",
    scalars: scalarSelect("fee", "CASE WHEN type IN ('deposit','auto_save') THEN amount ELSE 0 END",
      "savings_transactions", "status = 'success'", "'NGN'"),
    series: seriesSelect("fee", "savings_transactions", "status = 'success'", ...NGN_ONLY),
  },
  {
    key: "live_gifts",
    label: "Live gifts",
    fixedCurrency: "NGN",
    scalars: scalarSelect("commission_amount", "total_amount", "live_gifts", "status = 'completed'", "'NGN'"),
    series: seriesSelect("commission_amount", "live_gifts", "status = 'completed'", ...NGN_ONLY),
  },
  {
    key: "marketplace",
    label: "Marketplace",
    fixedCurrency: "NGN",
    scalars: scalarSelect("fee", "total", "market_orders", "status IN ('paid','shipped','completed')", "'NGN'"),
    series: seriesSelect("fee", "market_orders", "status IN ('paid','shipped','completed')", ...NGN_ONLY),
  },
  {
    key: "store",
    label: "Storefront (business)",
    scalars: scalarSelect("fee", "total", "store_orders", "status = 'paid'", CUR),
    series: seriesSelect("fee", "store_orders", "status = 'paid'", ...NGN_USD),
  },
  {
    key: "invoices",
    label: "Invoices",
    scalars: scalarSelect("fee", "amount", "invoice_payments", "status = 'success'", CUR),
    series: seriesSelect("fee", "invoice_payments", "status = 'success'", ...NGN_USD),
  },
  {
    key: "payment_links",
    label: "Payment links",
    scalars: scalarSelect("fee", "amount", "payment_link_payments", "status = 'success'", CUR),
    series: seriesSelect("fee", "payment_link_payments", "status = 'success'", ...NGN_USD),
  },
  {
    key: "donations",
    label: "Donations",
    scalars: scalarSelect("fee", "amount", "donation_contributions", "status = 'success'", CUR),
    series: seriesSelect("fee", "donation_contributions", "status = 'success'", ...NGN_USD),
  },
  {
    key: "ai_credits",
    label: "AI credit packs",
    fixedCurrency: "NGN",
    // Pure digital good: the full purchase price is revenue; GMV mirrors it.
    scalars: scalarSelect("amount", "amount", "ai_credit_purchases", "status = 'success'", "'NGN'"),
    series: seriesSelect("amount", "ai_credit_purchases", "status = 'success'", ...NGN_ONLY),
  },
  {
    key: "subscriptions",
    label: "Subscriptions",
    scalars: `
    SELECT
      COALESCE(currency, 'NGN') AS currency,
      COALESCE(SUM(amount) FILTER (WHERE created_at > NOW() - INTERVAL '30 days'), 0)::float8 AS rev30d,
      COALESCE(SUM(amount) FILTER (WHERE created_at > NOW() - INTERVAL '60 days' AND created_at <= NOW() - INTERVAL '30 days'), 0)::float8 AS rev_prev30d,
      COALESCE(SUM(amount) FILTER (WHERE created_at >= date_trunc('month', NOW())), 0)::float8 AS rev_mtd,
      COALESCE(SUM(amount), 0)::float8 AS rev_all,
      0::float8 AS gmv30d,
      COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '30 days')::int AS tx30d
    FROM transactions
    WHERE status = 'success' AND transaction_type IN ('subscription', 'referral_bonus')
      AND type = 'credit' AND wallet_id IS NULL
    GROUP BY currency`,
    series: `
    SELECT to_char(d.day, 'YYYY-MM-DD') AS day,
           COALESCE(SUM(t.amount) FILTER (WHERE t.currency = 'NGN'), 0)::float8 AS ngn,
           COALESCE(SUM(t.amount) FILTER (WHERE t.currency = 'USD'), 0)::float8 AS usd
    FROM generate_series(CURRENT_DATE - INTERVAL '29 days', CURRENT_DATE, INTERVAL '1 day') AS d(day)
    LEFT JOIN transactions t
      ON date_trunc('day', t.created_at) = d.day
     AND t.status = 'success' AND t.transaction_type IN ('subscription', 'referral_bonus')
     AND t.type = 'credit' AND t.wallet_id IS NULL
    GROUP BY d.day
    ORDER BY d.day`,
  },
];

// Fixed-currency products have no currency column — their rows are stamped
// here instead of in SQL.
function normalizeRows(rows: any[], spec: ProductSpec): any[] {
  if (!spec.fixedCurrency) return rows;
  return rows.map((r) => ({ ...r, currency: spec.fixedCurrency }));
}

interface CurrencyBucket { ngn: number; usd: number; other: Array<{ currency: string; amount: number }> }

function bucketFromRows(rows: any[], field: string): CurrencyBucket {
  const b: CurrencyBucket = { ngn: 0, usd: 0, other: [] };
  for (const r of rows || []) {
    const cur = String(r.currency || "NGN").toUpperCase();
    const v = num(r[field]);
    if (cur === "NGN") b.ngn += v;
    else if (cur === "USD") b.usd += v;
    else {
      const hit = b.other.find((o) => o.currency === cur);
      if (hit) hit.amount += v;
      else b.other.push({ currency: cur, amount: v });
    }
  }
  return b;
}

router.get("/analytics", async (_req, res) => {
  const PERIOD_DAYS = 30;

  const scalarResults = await Promise.allSettled(
    PRODUCTS.map((p) => query(p.scalars)),
  );
  const seriesResults = await Promise.allSettled(
    PRODUCTS.map((p) => query(p.series)),
  );

  const degraded: string[] = [];
  const products: any[] = [];
  const seriesNgn = new Map<string, number>();
  const seriesUsd = new Map<string, number>();

  // Seed every day of the window so empty days still chart as zero.
  for (let i = PERIOD_DAYS - 1; i >= 0; i--) {
    const day = new Date(Date.now() - i * 86400000).toISOString().slice(0, 10);
    seriesNgn.set(day, 0);
    seriesUsd.set(day, 0);
  }

  let revenue30dTotal = 0;
  let revenuePrev30dTotal = 0;
  let gmv30dTotal = 0;
  let tx30dTotal = 0;

  PRODUCTS.forEach((spec, i) => {
    const s = scalarResults[i];
    if (s.status === "rejected") {
      degraded.push(spec.key);
      console.error(`[admin/revenue] product "${spec.key}" scalars failed:`, (s as any).reason?.message);
      return;
    }
    const rows = normalizeRows(s.value.rows, spec);
    const b30 = bucketFromRows(rows, "rev30d");
    const bPrev = bucketFromRows(rows, "rev_prev30d");
    const bMtd = bucketFromRows(rows, "rev_mtd");
    const bAll = bucketFromRows(rows, "rev_all");
    const bGmv = bucketFromRows(rows, "gmv30d");
    const tx30d = rows.reduce((acc, r) => acc + num(r.tx30d), 0);

    const rev30d = b30.ngn + b30.usd + b30.other.reduce((a, o) => a + o.amount, 0);
    const revPrev30d = bPrev.ngn + bPrev.usd + bPrev.other.reduce((a, o) => a + o.amount, 0);
    const gmv30d = bGmv.ngn + bGmv.usd + bGmv.other.reduce((a, o) => a + o.amount, 0);
    // Mixed-currency products report the NGN bucket in the headline totals;
    // USD volume stays on the row + overall.usd30d.
    const rev30dNgn = b30.ngn;
    const gmv30dNgn = bGmv.ngn;

    revenue30dTotal += rev30dNgn;
    revenuePrev30dTotal += bPrev.ngn;
    gmv30dTotal += gmv30dNgn;
    tx30dTotal += tx30d;

    products.push({
      key: spec.key,
      label: spec.label,
      currency: spec.fixedCurrency || "NGN",
      revenue30d: rev30d,
      revenue30d_ngn: b30.ngn,
      revenue30d_usd: b30.usd,
      revenue30d_other: b30.other,
      revenuePrev30d: revPrev30d,
      revenueMtd: bMtd.ngn + bMtd.usd + bMtd.other.reduce((a, o) => a + o.amount, 0),
      revenueAll: bAll.ngn + bAll.usd + bAll.other.reduce((a, o) => a + o.amount, 0),
      deltaPct: revPrev30d > 0 ? ((rev30d - revPrev30d) / revPrev30d) * 100 : null,
      gmv30d,
      tx30d,
      // What the platform keeps per unit of GMV it processes.
      takeRate: gmv30d > 0 ? (rev30d / gmv30d) * 100 : null,
      sharePct: null as number | null, // filled after totals below
    });

    const sr = seriesResults[i];
    if (sr.status === "fulfilled") {
      for (const row of sr.value.rows) {
        const day = String(row.day).slice(0, 10);
        if (seriesNgn.has(day)) seriesNgn.set(day, (seriesNgn.get(day) || 0) + num(row.ngn));
        if (seriesUsd.has(day)) seriesUsd.set(day, (seriesUsd.get(day) || 0) + num(row.usd));
      }
    } else {
      console.error(`[admin/revenue] product "${spec.key}" series failed:`, (sr as any).reason?.message);
    }
  });

  for (const p of products) {
    p.sharePct = revenue30dTotal > 0 ? (p.revenue30d_ngn / revenue30dTotal) * 100 : null;
  }

  // NGN-only totals for the headline (USD revenue shown alongside, not mixed).
  const mtdNgn = products.reduce((a, p) => a + num(p.revenueMtd), 0);
  const deltaPct = revenuePrev30dTotal > 0 ? ((revenue30dTotal - revenuePrev30dTotal) / revenuePrev30dTotal) * 100 : null;
  const takeRate = gmv30dTotal > 0 ? (revenue30dTotal / gmv30dTotal) * 100 : null;

  products.sort((a, b) => b.revenue30d_ngn - a.revenue30d_ngn || b.revenue30d_usd - a.revenue30d_usd);

  res.json({
    success: true,
    data: {
      window_days: PERIOD_DAYS,
      overall: {
        revenue30d: revenue30dTotal,
        revenuePrev30d: revenuePrev30dTotal,
        deltaPct,
        revenueMtd: mtdNgn,
        gmv30d: gmv30dTotal,
        tx30d: tx30dTotal,
        takeRate,
        // Currency detail per product row (virtual cards = USD, etc.).
        usd30d: products.reduce((a, p) => a + num(p.revenue30d_usd), 0),
      },
      products,
      series: {
        ngn: Array.from(seriesNgn.entries()).map(([day, revenue]) => ({ day, revenue })),
        usd: Array.from(seriesUsd.entries()).map(([day, revenue]) => ({ day, revenue })),
      },
      degraded,
      generatedAt: new Date().toISOString(),
    },
  });
});

export default router;
