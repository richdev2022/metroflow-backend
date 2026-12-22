import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * ADMIN REVENUE ANALYTICS — GET /api/admin/revenue/analytics.
 *
 * Pins the Dashboard revenue contract:
 *   - per-product fault isolation: one broken product table must degrade to
 *     `degraded` + zero-slot, never 500 the whole payload (the Personal
 *     Overview lesson);
 *   - gift card SELL revenue is the platform margin (amount − payout_amount),
 *     not the card value;
 *   - currency buckets: NGN headline totals; USD (virtual cards) carried
 *     separately on overall.usd30d;
 *   - the 30-day daily series merges across products into one NGN/USD curve.
 */

vi.mock("../db", () => ({ query: vi.fn() }));
vi.mock("../middleware/adminAuth", () => ({
  authenticateAdmin: (_a: any, _b: any, c: any) => c(),
  requirePermission: () => (_a: any, _b: any, c: any) => c(),
}));

import router from "../routes/admin_revenue";

const { query: queryMock } = (await import("../db")) as any;

// Pull the GET /analytics handler off the exported router (no supertest).
function getAnalyticsHandler(): (req: any, res: any) => Promise<void> {
  const layer = (router as any).stack.find(
    (l: any) => l.route && l.route.methods.get && l.route.path === "/analytics",
  );
  return layer.route.stack[0].handle;
}

function makeRes() {
  return {
    statusCode: 0,
    body: null as any,
    status(c: number) { if (!this.statusCode) this.statusCode = c; return this; },
    json(b: any) { if (!this.statusCode) this.statusCode = 200; this.body = b; return this; },
  };
}

// One canned scalar row per revenue table (the SQL always names the table).
// NOTE: transfers/swap/boosts/subscriptions all read `transactions`; the mock
// answers by table, so they all receive the same canned row — expected values
// below are COMPUTED from this map, never hand-summed.
const SCALAR_ROWS: Record<string, any[]> = {
  transactions: [{ currency: "NGN", rev30d: 500, rev_prev30d: 400, rev_mtd: 300, rev_all: 5000, gmv30d: 20000, tx30d: 100 }],
  bill_payments: [{ currency: "NGN", rev30d: 200, rev_prev30d: 250, rev_mtd: 150, rev_all: 4000, gmv30d: 8000, tx30d: 40 }],
  giftcard_sell_trades: [{ currency: "NGN", rev30d: 120, rev_prev30d: 100, rev_mtd: 90, rev_all: 1500, gmv30d: 1200, tx30d: 12 }],
  giftcard_buy_orders: [{ currency: "NGN", rev30d: 80, rev_prev30d: 90, rev_mtd: 60, rev_all: 1200, gmv30d: 1600, tx30d: 10 }],
  esim_orders: [{ currency: "NGN", rev30d: 60, rev_prev30d: 40, rev_mtd: 45, rev_all: 900, gmv30d: 1000, tx30d: 20 }],
  virtual_card_transactions: [{ currency: "USD", rev30d: 30, rev_prev30d: 25, rev_mtd: 20, rev_all: 300, gmv30d: 600, tx30d: 15 }],
  crypto_sales: [{ currency: "NGN", rev30d: 90, rev_prev30d: 70, rev_mtd: 55, rev_all: 1100, gmv30d: 3000, tx30d: 9 }],
  savings_transactions: [{ currency: "NGN", rev30d: 10, rev_prev30d: 12, rev_mtd: 6, rev_all: 200, gmv30d: 500, tx30d: 5 }],
  live_gifts: [{ currency: "NGN", rev30d: 15, rev_prev30d: 10, rev_mtd: 8, rev_all: 150, gmv30d: 150, tx30d: 30 }],
  market_orders: [{ currency: "NGN", rev30d: 25, rev_prev30d: 20, rev_mtd: 14, rev_all: 300, gmv30d: 500, tx30d: 6 }],
  store_orders: [{ currency: "NGN", rev30d: 40, rev_prev30d: 30, rev_mtd: 22, rev_all: 500, gmv30d: 800, tx30d: 8 }],
  invoice_payments: [{ currency: "NGN", rev30d: 35, rev_prev30d: 28, rev_mtd: 20, rev_all: 450, gmv30d: 700, tx30d: 7 }],
  payment_link_payments: [{ currency: "NGN", rev30d: 20, rev_prev30d: 18, rev_mtd: 12, rev_all: 250, gmv30d: 400, tx30d: 4 }],
  donation_contributions: [{ currency: "NGN", rev30d: 5, rev_prev30d: 4, rev_mtd: 3, rev_all: 80, gmv30d: 100, tx30d: 3 }],
  ai_credit_purchases: [{ currency: "NGN", rev30d: 45, rev_prev30d: 30, rev_mtd: 25, rev_all: 400, gmv30d: 450, tx30d: 9 }],
};

const SERIES_ROWS: Record<string, any[]> = {};
for (const table of Object.keys(SCALAR_ROWS)) {
  SERIES_ROWS[table] = Array.from({ length: 30 }, (_, i) => {
    const day = new Date(Date.now() - (29 - i) * 86400000).toISOString().slice(0, 10);
    return { day, ngn: 10, usd: 2 };
  });
}

// Mirror of the backend product→table mapping, used only to COMPUTE expected
// values from the canned rows.
const PRODUCT_TABLE: Record<string, string> = {
  transfers: "transactions",
  bills: "bill_payments",
  giftcards_sell: "giftcard_sell_trades",
  giftcards_buy: "giftcard_buy_orders",
  esim: "esim_orders",
  virtualcards: "virtual_card_transactions",
  crypto: "crypto_sales",
  swap: "transactions",
  boosts: "transactions",
  savings: "savings_transactions",
  live_gifts: "live_gifts",
  marketplace: "market_orders",
  store: "store_orders",
  invoices: "invoice_payments",
  payment_links: "payment_link_payments",
  donations: "donation_contributions",
  ai_credits: "ai_credit_purchases",
  subscriptions: "custom", // wallet_id-NULL credit rows; mock answers below
};

const SUBS_ROW = { currency: "NGN", rev30d: 70, rev_prev30d: 60, rev_mtd: 40, rev_all: 900, gmv30d: 0, tx30d: 10 };

const rowsFor = (table: string) => (table === "custom" ? [SUBS_ROW] : SCALAR_ROWS[table]);
const ngnSum = (field: string) =>
  Object.values(PRODUCT_TABLE).reduce(
    (a, t) => a + rowsFor(t).filter((r) => r.currency === "NGN").reduce((s, r) => s + (Number(r[field]) || 0), 0),
    0,
  );

function installHealthyMock() {
  queryMock.mockImplementation(async (sql: string) => {
    const s = String(sql);
    const isSeries = s.includes("generate_series");
    // subscriptions custom SQL: the wallet_id-NULL credit rows
    if (s.includes("wallet_id IS NULL")) return { rows: isSeries ? SERIES_ROWS.transactions : [SUBS_ROW] };
    for (const [table, rows] of Object.entries(SCALAR_ROWS)) {
      // scalars read "FROM <table>"; series read "LEFT JOIN <table> t"
      if (s.includes(`FROM ${table}`) || s.includes(`JOIN ${table} `)) {
        return { rows: isSeries ? SERIES_ROWS[table] : rows };
      }
    }
    throw new Error(`unexpected query in test mock: ${s.slice(0, 120)}`);
  });
}

beforeEach(installHealthyMock);
afterEach(() => vi.restoreAllMocks());

describe("GET /admin/revenue/analytics", () => {
  it("200 with all 18 products, computed overall math, shares and take rates", async () => {
    const res = makeRes();
    await getAnalyticsHandler()({}, res as any);
    expect(res.statusCode).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.degraded).toEqual([]);

    const d = res.body.data;
    expect(d.products).toHaveLength(18);

    // NGN headline = Σ per-product NGN rev30d (computed, not hand-summed).
    expect(d.overall.revenue30d).toBeCloseTo(ngnSum("rev30d"), 5);
    expect(d.overall.revenuePrev30d).toBeCloseTo(ngnSum("rev_prev30d"), 5);
    // USD carried separately (virtual cards are the only USD product).
    expect(d.overall.usd30d).toBe(30);
    // GMV headline excludes virtualcards (USD) — computed the same way.
    const gmvNgn = Object.values(PRODUCT_TABLE).reduce(
      (a, t) => a + rowsFor(t).filter((r) => r.currency === "NGN").reduce((s, r) => s + (Number(r.gmv30d) || 0), 0),
      0,
    );
    expect(d.overall.gmv30d).toBeCloseTo(gmvNgn, 5);
    // Delta % matches the computed totals.
    expect(d.overall.deltaPct).toBeCloseTo(
      ((ngnSum("rev30d") - ngnSum("rev_prev30d")) / ngnSum("rev_prev30d")) * 100, 5,
    );

    // Sorted desc by NGN revenue.
    for (let i = 1; i < d.products.length; i++) {
      expect(d.products[i - 1].revenue30d_ngn).toBeGreaterThanOrEqual(d.products[i].revenue30d_ngn);
    }

    // Share percentages sum to ~100 (NGN products only).
    const shareSum = d.products.reduce((a: number, p: any) => a + (p.sharePct || 0), 0);
    expect(shareSum).toBeGreaterThan(99);
    expect(shareSum).toBeLessThan(101);

    // Per-product take rate + delta math (bills: 200/8000, delta (200-250)/250).
    const bills = d.products.find((p: any) => p.key === "bills");
    expect(bills.takeRate).toBeCloseTo((200 / 8000) * 100, 5);
    expect(bills.deltaPct).toBeCloseTo(((200 - 250) / 250) * 100, 5);

    // Series: 30 days; every product feeds 10 NGN/day into the merged curve.
    expect(d.series.ngn).toHaveLength(30);
    expect(d.series.usd).toHaveLength(30);
    const nProducts = 18;
    expect(d.series.ngn[0].revenue).toBeCloseTo(10 * nProducts, 5);
    expect(d.series.usd[0].revenue).toBeCloseTo(2 * nProducts, 5);
  });

  it("gift card sell revenue is the margin (amount − payout_amount), verified in SQL", async () => {
    await getAnalyticsHandler()({}, makeRes() as any);
    const sqls: string[] = queryMock.mock.calls.map((c: any[]) => String(c[0]));
    const sell = sqls.find((s) => s.includes("giftcard_sell_trades") && !s.includes("generate_series"));
    expect(sell).toContain("amount - payout_amount");
    // …and it must NOT read the legacy gift_card_trades table anywhere.
    expect(sqls.every((s) => !s.includes("gift_card_trades"))).toBe(true);
  });

  it("a broken product table degrades that product only — rest still serves", async () => {
    queryMock.mockImplementation(async (sql: string) => {
      const s = String(sql);
      if (s.includes("FROM esim_orders")) throw new Error('relation "esim_orders" does not exist');
      const isSeries = s.includes("generate_series");
      if (s.includes("wallet_id IS NULL")) return { rows: isSeries ? SERIES_ROWS.transactions : [SUBS_ROW] };
      for (const [table, rows] of Object.entries(SCALAR_ROWS)) {
        if (s.includes(`FROM ${table}`) || s.includes(`JOIN ${table} `)) {
          return { rows: isSeries ? SERIES_ROWS[table] : rows };
        }
      }
      throw new Error(`unexpected query: ${s.slice(0, 60)}`);
    });
    const res = makeRes();
    await getAnalyticsHandler()({}, res as any);
    expect(res.statusCode).toBe(200);
    expect(res.body.data.degraded).toEqual(["esim"]);
    expect(res.body.data.products.find((p: any) => p.key === "esim")).toBeUndefined();
    expect(res.body.data.products.find((p: any) => p.key === "bills")).toBeDefined();
    // Overall totals survive: still the computed NGN sum minus esim's 60.
    expect(res.body.data.overall.revenue30d).toBeCloseTo(ngnSum("rev30d") - 60, 5);
  });
});
