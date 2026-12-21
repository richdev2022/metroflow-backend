import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import http from "node:http";

/**
 * BUY CATALOG — search / status filter / sort / pagination + availability
 * labels, and the POST /giftcards/buy/check-availability stock probe.
 *
 * Contract under test:
 *   - every catalog card carries `availability`: available | pre_order |
 *     out_of_stock (| unknown on probe failure), probed at the card's
 *     MINIMUM price via Prestmit check-availability (cached)
 *   - status=available keeps pre-order cards (orderable) and excludes
 *     known out-of-stock; status=out_of_stock / pre_order filter exactly
 *   - search, region (countryCode 2-char), currency (currencyCode 3-char),
 *     sort (title/price) and page/perPage pagination work with EXACT totals
 *   - the region filter is LOCAL (regions[].code) — it is never forwarded
 *     upstream as currencyCode (the old bug that made the filter a no-op)
 *   - POST /buy/check-availability answers the exact amount+quantity question
 */

vi.mock("../db", () => ({
  query: vi.fn(async () => ({ rows: [] })),
}));

vi.mock("../services/app-config", () => ({
  getSetting: vi.fn(async (_key: string, fallback: string) => fallback),
}));

vi.mock("../services/sogo", () => ({
  isSogoConfigured: vi.fn(() => true),
  isSogoSandbox: vi.fn(() => true),
  sogoErr: vi.fn((e: any) => String(e?.message || e)),
  giftcardBuyCountries: vi.fn(async () => [{ country_code: "NG", currency_code: "NGN" }]),
  giftcardBuyProducts: vi.fn(async () => []),
  giftcardBuyCalculate: vi.fn(async () => ({ total_price_ngn: 1600 })),
}));

vi.mock("../services/prestmit", () => ({
  isPrestmitConfigured: vi.fn(() => true),
  isPrestmitSandbox: vi.fn(() => true),
  prestmitErr: vi.fn((e: any) => String(e?.message || e)),
  prestmitKeyKind: vi.fn(() => "sandbox"),
  prestmitBaseUrl: vi.fn(() => "dev-api.prestmit.io"),
  buyConfigV2: vi.fn(async () => ({})),
  buyConfig: vi.fn(async () => ({})),
  fetchBuyableGiftcards: vi.fn(async () => ({ data: [], meta: {} })),
  buyCalculate: vi.fn(async () => ({ NAIRA: 1500 })),
  buyCheckAvailability: vi.fn(async () => true),
  createBuyTrade: vi.fn(async () => ({ ok: true })),
  createSellTrade: vi.fn(async () => ({ ok: true })),
  sellHistory: vi.fn(async () => []),
  buyHistory: vi.fn(async () => []),
  fetchCardCodes: vi.fn(async () => ({})),
  sellRateCalculatorData: vi.fn(async () => ({ sellableGiftcards: [] })),
  sellCategories: vi.fn(async () => []),
  sellSubcategories: vi.fn(async () => []),
  sellCountries: vi.fn(async () => []),
  sellPayoutMethods: vi.fn(async () => []),
  buyCurrencies: vi.fn(async () => []),
  verifyPrestmitWebhook: vi.fn(() => false),
}));

vi.mock("../middleware/auth", () => ({
  authenticateToken: vi.fn((req: any, _res: any, next: any) => {
    req.user = { userId: "11111111-1111-1111-1111-111111111111", businessId: null };
    next();
  }),
  checkSubscriptionStatus: vi.fn((_req: any, _res: any, next: any) => next()),
}));

vi.mock("../features/personal/personal-utils", () => ({
  getOwnedWallet: vi.fn(async () => null),
  debitWallet: vi.fn(async () => true),
  creditWallet: vi.fn(async () => true),
  insertTransaction: vi.fn(async () => ({})),
  assertPersonalService: vi.fn(async () => true),
  genRef: vi.fn((prefix: string) => `${prefix}-TEST`),
  requirePersonalKyc: vi.fn(() => (_req: any, _res: any, next: any) => next()),
  verifyTransactionPin: vi.fn(async () => ({ ok: true })),
}));

vi.mock("../services/fees", () => ({
  calculateFee: vi.fn(async () => 0),
  creditRevenueWallet: vi.fn(async () => ({})),
}));

vi.mock("../middleware/upload", () => ({
  upload: { array: vi.fn(() => (_req: any, _res: any, next: any) => next()) },
}));

vi.mock("../services/notifications", () => ({
  createNotification: vi.fn(async () => ({})),
}));

vi.mock("../features/personal/routes/roundup", () => ({
  maybeApplyRoundUp: vi.fn(async () => undefined),
}));

vi.mock("../features/personal/provider-routing", () => ({
  getActiveProvider: vi.fn(async () => "prestmit"),
}));

import * as prestmit from "../services/prestmit";
import * as sogo from "../services/sogo";
import { invalidateRoutingCaches } from "../features/personal/giftcard-routing";
import giftcardRouter, { resetBuyCatalogCaches, resetCatalogCaches } from "../features/personal/routes/giftcards";

type CallFn = ((path: string, init?: RequestInit) => Promise<{ status: number; body: any }>) & { close: () => Promise<void> };

async function startApp(): Promise<CallFn> {
  const express = (await import("express")).default;
  const app = express();
  app.use(express.json());
  app.use("/giftcards", giftcardRouter as any);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as any).port;
  const call = async (path: string, init?: RequestInit) => {
    const res = await fetch(`http://127.0.0.1:${port}/giftcards${path}`, init);
    const body = await res.json().catch(() => null);
    return { status: res.status, body };
  };
  (call as any).close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  return call as CallFn;
}

let call: CallFn | null = null;

/** 4-card, 2-page fake Prestmit buy catalog. */
function mockCatalog() {
  const page1 = {
    data: [
      {
        sku: 4611, upc: 122, title: "Amazon Gift Card",
        description: { title: "Gift card details", content: "Shop at Amazon." },
        minPrice: 10, maxPrice: 1000,
        currency: { currency: "US Dollar", symbol: "$", code: "USD" },
        preOrder: false,
        categories: [{ name: "Shopping" }],
        regions: [{ name: "United States", code: "US" }],
        imageUrl: "https://img/amazon.png",
      },
      {
        sku: 4613, upc: 1222, title: "iTunes $50",
        description: null,
        minPrice: 10, maxPrice: 1000,
        currency: { currency: "US Dollar", symbol: "$", code: "USD" },
        preOrder: true,
        categories: [{ name: "Entertainment" }],
        regions: [{ name: "United States", code: "US" }],
        imageUrl: "https://img/itunes.png",
      },
      {
        sku: 4614, upc: 1223, title: "Steam Wallet",
        description: null,
        minPrice: 20, maxPrice: 500,
        currency: { currency: "US Dollar", symbol: "$", code: "USD" },
        preOrder: false,
        categories: [{ name: "Gaming" }],
        regions: [{ name: "United Kingdom", code: "GB" }],
        imageUrl: "https://img/steam.png",
      },
    ],
    meta: { current_page: 1, last_page: 2, total: 4, per_page: 25 },
  };
  const page2 = {
    data: [
      {
        sku: 4615, upc: 1224, title: "Visa Prepaid",
        description: null,
        minPrice: 25, maxPrice: 200,
        currency: { currency: "British Pound", symbol: "£", code: "GBP" },
        preOrder: false,
        categories: [{ name: "Shopping" }],
        regions: [{ name: "United States", code: "US" }],
        imageUrl: "https://img/visa.png",
      },
    ],
    meta: { current_page: 2, last_page: 2, total: 4, per_page: 25 },
  };
  (prestmit.fetchBuyableGiftcards as any).mockImplementation(async (params: any) => {
    const p = Number(params?.page || 1);
    if (p === 1) return page1;
    if (p === 2) return page2;
    return { data: [], meta: { current_page: p, last_page: 2, total: 4, per_page: 25 } };
  });
  // Stock: Amazon + Steam in stock, iTunes checked at min price is out of
  // stock (but it is a PRE-ORDER card → still orderable), Visa out of stock.
  (prestmit.buyCheckAvailability as any).mockImplementation(async (sku: number) => sku !== 4613 && sku !== 4615);
}

beforeEach(() => {
  resetBuyCatalogCaches();
  resetCatalogCaches();
  invalidateRoutingCaches();
  mockCatalog();
});

afterEach(async () => {
  if (call?.close) await call.close();
  call = null;
  vi.restoreAllMocks();
});

const skus = (r: { body: any }) => r.body.giftcards.map((c: any) => c.sku);

describe("GET /giftcards/buy/catalog — availability labels + pipeline", () => {
  it("every card carries an availability label probed at its MINIMUM price", async () => {
    call = await startApp();
    const r = await call("/buy/catalog");
    expect(r.status).toBe(200);
    const bySku = Object.fromEntries(r.body.giftcards.map((c: any) => [c.sku, c]));
    expect(bySku[4611].availability).toBe("available");
    expect(bySku[4613].availability).toBe("out_of_stock");
    expect(bySku[4614].availability).toBe("available");
    expect(bySku[4615].availability).toBe("out_of_stock");
    // Probe used the card's own minimum price + qty 1.
    expect(prestmit.buyCheckAvailability).toHaveBeenCalledWith(4611, 10, 1);
    expect(prestmit.buyCheckAvailability).toHaveBeenCalledWith(4615, 25, 1);
  });

  it("region filter is LOCAL (regions[].code) — never forwarded upstream as currencyCode", async () => {
    call = await startApp();
    const r = await call("/buy/catalog?countryCode=GB");
    expect(r.status).toBe(200);
    expect(skus(r)).toEqual([4614]);
    const firstCall = (prestmit.fetchBuyableGiftcards as any).mock.calls[0][0] || {};
    expect(firstCall.currencyCode).toBeUndefined();
    expect(firstCall.page).toBe(1);
  });

  it("status=available keeps pre-order cards, drops known out-of-stock", async () => {
    call = await startApp();
    const r = await call("/buy/catalog?status=available");
    expect(skus(r)).toEqual(expect.arrayContaining([4611, 4613, 4614]));
    expect(skus(r)).not.toContain(4615);
    expect(r.body.applied.status).toBe("available");
  });

  it("status=out_of_stock and status=pre_order filter exactly", async () => {
    call = await startApp();
    const oos = await call("/buy/catalog?status=out_of_stock");
    expect(skus(oos)).toEqual([4615]);
    const pre = await call("/buy/catalog?status=pre_order");
    expect(skus(pre)).toEqual([4613]);
  });

  it("search matches title and category", async () => {
    call = await startApp();
    const r = await call("/buy/catalog?search=amazon");
    expect(skus(r)).toEqual([4611]);
    const g = await call("/buy/catalog?search=gaming");
    expect(skus(g)).toEqual([4614]);
  });

  it("currency filter accepts 3-char currencyCode", async () => {
    call = await startApp();
    const r = await call("/buy/catalog?currencyCode=GBP");
    expect(skus(r)).toEqual([4615]);
  });

  it("sorts by title and price", async () => {
    call = await startApp();
    const asc = await call("/buy/catalog?sort=title_asc");
    expect(skus(asc)).toEqual([4611, 4613, 4614, 4615]);
    const desc = await call("/buy/catalog?sort=title_desc");
    expect(skus(desc)).toEqual([4615, 4614, 4613, 4611]);
    const price = await call("/buy/catalog?sort=price_desc");
    expect(skus(price)).toEqual([4615, 4614, 4611, 4613]);
  });

  it("paginates with exact totals and meta", async () => {
    call = await startApp();
    const r = await call("/buy/catalog?perPage=2&page=2");
    expect(r.status).toBe(200);
    expect(r.body.total).toBe(4);
    expect(r.body.total_pages).toBe(2);
    expect(r.body.giftcards).toHaveLength(2);
    expect(r.body.page).toBe(2);
    expect(r.body.meta).toMatchObject({ current_page: 2, per_page: 2, last_page: 2, total: 4, from: 3, to: 4 });
    // Beyond-the-end pages clamp instead of going blank.
    const over = await call("/buy/catalog?perPage=2&page=99");
    expect(over.body.page).toBe(2);
    expect(over.body.giftcards).toHaveLength(2);
  });

  it("serves from cache — a second request does NOT refetch the catalog", async () => {
    call = await startApp();
    await call("/buy/catalog");
    const callsAfterFirst = (prestmit.fetchBuyableGiftcards as any).mock.calls.length;
    await call("/buy/catalog?status=available");
    expect((prestmit.fetchBuyableGiftcards as any).mock.calls.length).toBe(callsAfterFirst);
  });
});

describe("POST /giftcards/buy/check-availability", () => {
  it("answers the exact SKU+amount+quantity question", async () => {
    call = await startApp();
    const r = await call("/buy/check-availability", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ giftCardSKU: 4611, price: 100, quantity: 2 }),
    });
    expect(r.status).toBe(200);
    expect(r.body.success).toBe(true);
    expect(r.body.provider).toBe("prestmit");
    // sku passes through opaquely (sogo ids are strings, prestmit numeric).
    expect(r.body.data).toEqual({ isAvailable: true, sku: "4611", price: 100, quantity: 2 });
    expect(prestmit.buyCheckAvailability).toHaveBeenCalledWith(4611, 100, 2);
  });

  it("reports out-of-stock without throwing", async () => {
    call = await startApp();
    const r = await call("/buy/check-availability", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ giftCardSKU: 4615, price: 50 }),
    });
    expect(r.status).toBe(200);
    expect(r.body.data.isAvailable).toBe(false);
    expect(r.body.data.quantity).toBe(1);
  });

  it("provider outage → clean 502 (never isAvailable:false)", async () => {
    (prestmit.buyCheckAvailability as any).mockRejectedValue(new Error("service_unavailable"));
    (sogo.giftcardBuyCalculate as any).mockRejectedValue(new Error("sogo down"));
    call = await startApp();
    const r = await call("/buy/check-availability", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ giftCardSKU: 4611, price: 100 }),
    });
    expect(r.status).toBe(502);
    expect(r.body.success).toBe(false);
    expect(typeof r.body.error).toBe("string");
  });

  it("rejects a missing/invalid body", async () => {
    call = await startApp();
    const noSku = await call("/buy/check-availability", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ price: 100 }),
    });
    expect(noSku.status).toBe(400);
    const badPrice = await call("/buy/check-availability", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ giftCardSKU: 4611, price: -5 }),
    });
    expect(badPrice.status).toBe(400);
  });
});
