import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import http from "node:http";

/**
 * GIFT CARD ROUTE FAILOVER — HTTP-layer proof of the "auto routing" contract.
 *
 * Owner-reported production failure: GET /giftcards/sell/catalog returned 502
 * "This service is not currently available via the Partner API.
 * (service_unavailable)" when the ACTIVE provider (Prestmit) cannot serve its
 * sell rate-calculator — even though Sogo was configured and healthy.
 *
 * These tests boot the REAL giftcards router (express) with the provider
 * services mocked, then assert the failover chain:
 *   - active prestmit sell unavailable → catalog served by sogo (200, unified shape)
 *   - buy catalog failover in both directions
 *   - every provider that fails is recorded into the health table
 *   - sell POST infers the card owner from the id shape (slug → sogo, numeric → prestmit)
 *   - when NO provider can serve a read, the client still gets a clean 502 (never a crash)
 */

vi.mock("../db", () => ({
  query: vi.fn(async (sql: string) => {
    const s = String(sql);
    // Wallet resolution (sell payout target / buy source).
    if (s.includes("FROM wallets")) {
      return { rows: [{ id: "w1", business_id: null, balance: 1000000, currency: "NGN" }] };
    }
    if (s.includes("RETURNING") && (s.includes("giftcard_sell_trades") || s.includes("giftcard_buy_orders"))) {
      return { rows: [{ id: "row-1" }] };
    }
    return { rows: [] };
  }),
}));

const settingsMock: Record<string, string> = {};
vi.mock("../services/app-config", () => ({
  getSetting: vi.fn(async (key: string, _fallback: string) => settingsMock[key] ?? ""),
}));

vi.mock("../services/sogo", () => ({
  isSogoConfigured: vi.fn(() => true),
  isSogoSandbox: vi.fn(() => true),
  sandboxInfo: vi.fn(() => ({ sandbox: true })),
  sogoErr: vi.fn((e: any) => String(e?.message || e)),
  sogoStatus: vi.fn(() => "pending"),
  sogoReference: vi.fn(() => "SGO-REF"),
  giftcardSellCatalog: vi.fn(async () => []),
  giftcardSellRates: vi.fn(async () => []),
  giftcardSell: vi.fn(async () => ({})),
  giftcardBuyCountries: vi.fn(async () => [{ country_code: "NG", currency_code: "NGN" }]),
  giftcardBuyProducts: vi.fn(async () => []),
  giftcardBuyCalculate: vi.fn(async () => ({ total_price_ngn: 1600 })),
  giftcardBuy: vi.fn(async () => ({})),
  getTransaction: vi.fn(async () => null),
}));

vi.mock("../services/prestmit", () => ({
  isPrestmitConfigured: vi.fn(() => true),
  isPrestmitSandbox: vi.fn(() => true),
  prestmitErr: vi.fn((e: any) => String(e?.message || e)),
  prestmitKeyKind: vi.fn(() => "sandbox"),
  prestmitBaseUrl: vi.fn(() => "dev-api.prestmit.io"),
  sellRateCalculatorData: vi.fn(async () => ({ sellableGiftcards: [] })),
  sellCategories: vi.fn(async () => []),
  sellSubcategories: vi.fn(async () => []),
  sellCountries: vi.fn(async () => [{ code: "US" }]),
  sellPayoutMethods: vi.fn(async () => []),
  buyCurrencies: vi.fn(async () => []),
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

// The admin toggle decides which provider is ACTIVE (prestmit in the
// owner-reported failure).
vi.mock("../features/personal/provider-routing", () => ({
  getActiveProvider: vi.fn(async () => "prestmit"),
}));

import { query } from "../db";
import * as sogo from "../services/sogo";
import * as prestmit from "../services/prestmit";
import { invalidateRoutingCaches } from "../features/personal/giftcard-routing";
import giftcardRouter, { resetBuyCatalogCaches, resetCatalogCaches } from "../features/personal/routes/giftcards";

const OLD_ENV = process.env;

/** Boot the real router on an ephemeral port and return a JSON fetch helper. */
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

beforeEach(() => {
  process.env = { ...OLD_ENV };
  process.env.PRESTMIT_API_KEY = "key_dev_x";
  process.env.PRESTMIT_API_SECRET = "sec";
  process.env.SOGO_SECRET_KEY = "sogo_sk_test_x";
  for (const k of Object.keys(settingsMock)) delete settingsMock[k];
  (query as any).mockClear?.();
  invalidateRoutingCaches();
  resetBuyCatalogCaches();
  resetCatalogCaches();
});

afterEach(async () => {
  if (call?.close) await call.close();
  call = null;
  process.env = OLD_ENV;
  vi.restoreAllMocks();
});

describe("GET /giftcards/sell/catalog — provider failover", () => {
  it("OWNER-REPORTED BUG: active prestmit sell unavailable → sogo serves the catalog (200)", async () => {
    (prestmit.sellRateCalculatorData as any).mockRejectedValue(
      new Error("This service is not currently available via the Partner API. (service_unavailable)"));
    (sogo.giftcardSellCatalog as any).mockResolvedValue([
      {
        slug: "amazon-us",
        name: "Amazon US",
        logo_url: "https://cdn.example/amazon.png",
        countries: [{ code: "US", label: "United States", currency: "USD" }],
        card_types: ["ecode", "physical"],
        min_amount: 25,
      },
    ]);
    (sogo.giftcardSellRates as any).mockResolvedValue([{ slug: "amazon-us", rates: { USD: { ecode: { NGN: 950 } } } }]);

    call = await startApp();
    const r = await call("/sell/catalog");
    expect(r.status).toBe(200);
    expect(r.body.success).toBe(true);
    // The catalog was served by the FAILover provider, and the client can badge it.
    expect(r.body.provider).toBe("sogo");
    expect(Array.isArray(r.body.giftcards)).toBe(true);
    expect(r.body.giftcards.length).toBe(1);
    const card = r.body.giftcards[0];
    // Unified shape — legacy aliases ride along for the older clients.
    expect(card.id).toBe("amazon-us");
    expect(card.rate_ngn).toBe(950);
    expect(card.rate).toBe(950);
    expect(card.minimum).toBe(25);
    expect(card.min_amount).toBe(25);
    // The failing provider attempt was recorded into the health table.
    const written = (query as any).mock?.calls || [];
    const healthWrites = written.filter(
      (c: any[]) => typeof c[0] === "string" && String(c[0]).includes("system_settings") && c[1]?.[0] === "giftcard_provider_health");
    expect(healthWrites.length).toBeGreaterThan(0);
    const persisted = JSON.parse(healthWrites[healthWrites.length - 1][1][1]);
    expect(persisted.prestmit.sell.ok).toBe(false);
    expect(persisted.prestmit.sell.misses).toBeGreaterThan(0);
    expect(persisted.sogo.sell.ok).toBe(true);
  });

  it("prestmit healthy → serves its catalog (unified shape, aliases included)", async () => {
    (prestmit.sellRateCalculatorData as any).mockResolvedValue({
      sellableGiftcards: [{ id: 12, name: "iTunes eCodes", rate: 900, minimum: 10, country: "US", form: "ecode", currency: "USD" }],
      giftCardCategories: [{ id: 3, name: "Music" }],
    });
    call = await startApp();
    const r = await call("/sell/catalog");
    expect(r.status).toBe(200);
    expect(r.body.provider).toBe("prestmit");
    const card = r.body.giftcards[0];
    expect(card.id).toBe("12");
    expect(card.provider).toBe("prestmit");
    expect(card.rate_ngn).toBe(900);
    expect(card.rate).toBe(900);
    expect(card.minimum).toBe(10);
    // Sell rows carry the PRESTMIT MARKET code ("USA"/"UK"/"EURO"/"CANADA"/
    // "OTHERS") — the value the sell-country picker filters on — not ISO-2.
    expect(card.country_code).toBe("USA");
    expect(card.country_label).toBe("United States");
    expect(card.countries[0]).toMatchObject({ code: "USA", currency: "USD" });
    expect(card.card_types).toContain("ecode");
  });

  it("NO provider can serve sell → clean 502 (never a crash)", async () => {
    (prestmit.sellRateCalculatorData as any).mockRejectedValue(new Error("service_unavailable"));
    (sogo.giftcardSellCatalog as any).mockRejectedValue(new Error("sogo down"));
    call = await startApp();
    const r = await call("/sell/catalog");
    expect(r.status).toBe(502);
    expect(r.body.success).toBe(false);
    expect(typeof r.body.error).toBe("string");
  });
});

describe("GET /giftcards/buy/* — provider failover", () => {
  it("buy catalog: active prestmit fails → sogo serves the products", async () => {
    (prestmit.fetchBuyableGiftcards as any).mockRejectedValue(new Error("service_unavailable"));
    (sogo.giftcardBuyProducts as any).mockResolvedValue([
      { product_id: "SG-1", product_name: "Steam NG", category_name: "Gaming", currency_code: "USD", min_recipient_denomination: 10, max_recipient_denomination: 200 },
    ]);
    call = await startApp();
    const r = await call("/buy/catalog?countryCode=NG");
    expect(r.status).toBe(200);
    expect(r.body.provider).toBe("sogo");
    expect(r.body.giftcards[0].sku).toBe("SG-1");
    expect(r.body.giftcards[0].provider).toBe("sogo");
  });

  it("buy countries: active prestmit fails → sogo serves the country list", async () => {
    (prestmit.fetchBuyableGiftcards as any).mockRejectedValue(new Error("service_unavailable"));
    call = await startApp();
    const r = await call("/buy/countries");
    expect(r.status).toBe(200);
    expect(r.body.provider).toBe("sogo");
    expect(r.body.countries.length).toBeGreaterThan(0);
  });

  it("buy countries: prestmit config-v2 countries serve the picker even when catalog rows carry no regions", async () => {
    // The live failure — catalog succeeds but exposes no region objects, so
    // the old regions-only derivation answered a quiet 200 with an EMPTY list.
    (prestmit.buyConfigV2 as any).mockResolvedValue({
      enabled: true,
      paymentMethods: ["NAIRA", "CEDIS"],
      countries: [
        { name: "United States", code: "us", flag: "🇺🇸", currency: { currency: "US Dollar", symbol: "$", code: "USD" } },
        { name: "Global", code: "gl", flag: "🌐", currency: { currency: "Global", symbol: "$", code: "glc" } },
      ],
    });
    (prestmit.fetchBuyableGiftcards as any).mockResolvedValue({ data: [{ sku: 4611, title: "Amazon", regions: [] }], meta: { last_page: 1 } });
    call = await startApp();
    const r = await call("/buy/countries");
    expect(r.status).toBe(200);
    expect(r.body.provider).toBe("prestmit");
    expect(r.body.countries.length).toBe(2);
    const us = r.body.countries.find((c: any) => c.country_code === "US");
    expect(us).toMatchObject({ country_name: "United States", code: "US", label: "United States", flag: "🇺🇸", currency: "USD", currency_symbol: "$" });
    // Global keeps its placeholder flag (the code-derived US flag must not leak).
    const gl = r.body.countries.find((c: any) => c.country_code === "GL");
    expect(gl.flag).toBe("🌐");
  });

  it("buy countries: config countries AND catalog regions merge without duplicates", async () => {
    (prestmit.buyConfigV2 as any).mockResolvedValue({
      countries: [{ name: "United States", code: "us", currency: { code: "usd" } }],
      availableGiftCards: [{ sku: 1, regions: [{ name: "Canada", code: "ca" }] }],
    });
    (prestmit.fetchBuyableGiftcards as any).mockResolvedValue({
      data: [{ sku: 4611, regions: [{ name: "United States", code: "US" }, { name: "Canada", code: "CA" }] }],
      meta: { last_page: 1 },
    });
    call = await startApp();
    const r = await call("/buy/countries");
    expect(r.status).toBe(200);
    const codes = r.body.countries.map((c: any) => c.country_code).sort();
    expect(codes).toEqual(["CA", "US"]);
    expect(r.body.countries.find((c: any) => c.country_code === "US").flag).toBe("🇺🇸");
  });

  it("buy countries: prestmit with NO config countries and NO regions fails over to sogo (never an empty 200)", async () => {
    (prestmit.buyConfigV2 as any).mockResolvedValue({});
    (prestmit.fetchBuyableGiftcards as any).mockResolvedValue({ data: [{ sku: 4611, regions: [] }], meta: { last_page: 1 } });
    call = await startApp();
    const r = await call("/buy/countries");
    expect(r.status).toBe(200);
    expect(r.body.provider).toBe("sogo");
    expect(r.body.countries.length).toBeGreaterThan(0);
  });

  it("buy currencies: prestmit answers the {success, currencies} envelope with a NON-empty list", async () => {
    (prestmit.buyCurrencies as any).mockResolvedValue([
      { name: "US Dollar", code: "usd", symbol: "$" },
      { name: "Nigerian Naira", code: "ngn", symbol: "₦" },
    ]);
    call = await startApp();
    const r = await call("/buy/currencies");
    expect(r.status).toBe(200);
    expect(r.body.provider).toBe("prestmit");
    expect(r.body.currencies.map((c: any) => c.code)).toEqual(["usd", "ngn"]);
  });

  it("buy catalog: a region filter keeps cards without region data (they adopt the picked country)", async () => {
    (prestmit.buyConfigV2 as any).mockResolvedValue({ enabled: true });
    (prestmit.fetchBuyableGiftcards as any).mockResolvedValue({
      data: [
        { sku: 4611, title: "Amazon Gift Card", minPrice: 10, maxPrice: 100, currency: { code: "USD", symbol: "$" }, regions: [] },
        { sku: 4613, title: "iTunes", minPrice: 10, maxPrice: 100, currency: { code: "USD", symbol: "$" }, regions: [{ name: "Canada", code: "CA" }] },
      ],
      meta: { last_page: 1 },
    });
    call = await startApp();
    const r = await call("/buy/catalog?countryCode=US");
    expect(r.status).toBe(200);
    expect(r.body.provider).toBe("prestmit");
    // 4611 (no regions) adopts US; 4613 is Canada-only and stays filtered out.
    expect(r.body.giftcards.map((g: any) => g.sku)).toEqual([4611]);
    // Picking Global selects everything.
    const all = await call("/buy/catalog?countryCode=GL");
    expect(all.body.giftcards.length).toBe(2);
  });
});

describe("POST /giftcards/sell — failover-aware ownership", () => {
  function sellReq(body: Record<string, unknown>): RequestInit {
    return {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    };
  }

  it("a slug id routes the trade to sogo even when prestmit is the active provider", async () => {
    (sogo.giftcardSellCatalog as any).mockResolvedValue([
      { slug: "amazon-us", name: "Amazon US", countries: [{ code: "US", currency: "USD" }], card_types: ["ecode"] },
    ]);
    (sogo.giftcardSell as any).mockResolvedValue({ transaction: { reference: "SGO-REF", status: "PENDING" } });
    call = await startApp();
    const r = await call("/sell", sellReq({
      giftcard_id: "amazon-us",
      amount: 50,
      pin: "1998",
      card_type: "ecode",
      card_country: "US",
      card_currency: "USD",
      additional_info: "XJKS9S7SK2L1AMZ",
    }));
    expect(r.status).toBe(201);
    expect(r.body.provider).toBe("sogo");
    expect(sogo.giftcardSell).toHaveBeenCalled();
  });

  it("a numeric id routes the trade to prestmit", async () => {
    (prestmit.sellRateCalculatorData as any).mockResolvedValue({
      sellableGiftcards: [{ id: 12, name: "iTunes eCodes", rate: 900, country: "US", form: "ecode" }],
      giftCardCategories: [],
    });
    (prestmit.createSellTrade as any).mockResolvedValue({ ok: true, reference: "PT-REF", status: "PENDING" });
    call = await startApp();
    const r = await call("/sell", sellReq({ giftcard_id: "12", amount: 50, pin: "1998", additional_info: "XJKS9S7SK2L1ITN" }));
    expect(r.status).toBe(201);
    expect(r.body.provider).toBe("prestmit");
    expect(prestmit.createSellTrade).toHaveBeenCalled();
  });
});
