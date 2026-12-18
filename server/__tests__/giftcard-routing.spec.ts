import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * GIFT CARD PROVIDER ROUTING ENGINE — offline unit tests.
 *
 * Covers the new per-direction routing contract:
 *   - default config: auto mode on both directions
 *   - manual mode: pinned provider wins (when configured)
 *   - auto BUY: lowest partner total wins (sogo vs prestmit quotes)
 *   - per-product override: pinned SKU always routes to its provider
 *   - health failover: unhealthy provider (2+ misses) is skipped
 *   - cross-provider SELL match: better rate switches the trade
 *   - config persistence round-trip through system_settings
 *
 * No network access — db, settings and provider clients are mocked.
 */

vi.mock("../db", () => ({ query: vi.fn(async () => ({ rows: [] })) }));

const settingsMock: Record<string, string> = {};
vi.mock("../services/app-config", () => ({
  getSetting: vi.fn(async (key: string, _fallback: string) => settingsMock[key] ?? ""),
}));

// Mock BOTH provider clients so the engine never touches the network.
vi.mock("../services/sogo", () => ({
  isSogoConfigured: vi.fn(() => true),
  isSogoSandbox: vi.fn(() => true),
  sogoErr: vi.fn((e: any) => String(e?.message || e)),
  giftcardSellCatalog: vi.fn(async () => []),
  giftcardSellRates: vi.fn(async () => []),
  giftcardBuyCountries: vi.fn(async () => []),
  giftcardBuyCalculate: vi.fn(async () => ({ total_price_ngn: 1600 })),
  giftcardBuy: vi.fn(async () => ({})),
}));

vi.mock("../services/prestmit", () => ({
  isPrestmitConfigured: vi.fn(() => true),
  isPrestmitSandbox: vi.fn(() => false),
  prestmitErr: vi.fn((e: any) => String(e?.message || e)),
  sellRateCalculatorData: vi.fn(async () => ({ sellableGiftcards: [] })),
  buyCalculate: vi.fn(async () => ({ NAIRA: 1500 })),
  buyCheckAvailability: vi.fn(async () => true),
  buyConfigV2: vi.fn(async () => ({})),
  buyConfig: vi.fn(async () => ({})),
  fetchBuyableGiftcards: vi.fn(async () => ({ data: [], meta: {} })),
  createBuyTrade: vi.fn(async () => ({ ok: true })),
  createSellTrade: vi.fn(async () => ({ ok: true })),
  serviceAvailability: vi.fn(async () => ({})),
  prestmitKeyKind: vi.fn(() => "sandbox"),
  prestmitBaseUrl: vi.fn(() => "dev-api.prestmit.io"),
  sellHistory: vi.fn(async () => []),
  buyHistory: vi.fn(async () => []),
  fetchCardCodes: vi.fn(async () => ({})),
}));

import { query } from "../db";
import * as sogo from "../services/sogo";
import * as prestmit from "../services/prestmit";
import {
  getRoutingConfig,
  updateRoutingConfig,
  resolveBuyRoute,
  resolveSellRoute,
  probeAllProviders,
  getProviderHealth,
  invalidateRoutingCaches,
} from "../features/personal/giftcard-routing";

const OLD_ENV = process.env;

function lastSettingWrite(): { key: string; value: string } | null {
  const calls = (query as any).mock?.calls || [];
  for (let i = calls.length - 1; i >= 0; i--) {
    const [sql, params] = calls[i];
    if (typeof sql === "string" && sql.includes("system_settings") && Array.isArray(params)) {
      return { key: params[0], value: params[1] };
    }
  }
  return null;
}

beforeEach(() => {
  process.env = { ...OLD_ENV };
  process.env.SOGO_SECRET_KEY = "sogo_sk_test_x";
  process.env.PRESTMIT_API_KEY = "key_dev_x";
  process.env.PRESTMIT_API_SECRET = "sec";
  for (const k of Object.keys(settingsMock)) delete settingsMock[k];
  (query as any).mockClear?.();
  invalidateRoutingCaches();
  // Reset in-memory config cache by writing an empty setting.
  settingsMock["giftcard_routing_config"] = "";
  settingsMock["giftcard_provider_health"] = "";
});

describe("giftcard routing config", () => {
  it("defaults to auto mode on both directions", async () => {
    const cfg = await getRoutingConfig();
    expect(cfg.buy.mode).toBe("auto");
    expect(cfg.sell.mode).toBe("auto");
    expect(cfg.product_routes.buy).toEqual({});
  });

  it("persists a manual provider and per-product route", async () => {
    await updateRoutingConfig({
      buy: { mode: "manual", manual_provider: "prestmit" },
      product_routes: { buy: { "922": "sogo" } },
    });
    const written = lastSettingWrite();
    expect(written?.key).toBe("giftcard_routing_config");
    const parsed = JSON.parse(written!.value);
    expect(parsed.buy.mode).toBe("manual");
    expect(parsed.buy.manual_provider).toBe("prestmit");
    expect(parsed.product_routes.buy["922"]).toBe("sogo");
  });
});

describe("resolveBuyRoute", () => {
  it("AUTO: picks the LOWEST partner total (prestmit 1500 beats sogo 1600)", async () => {
    const route = await resolveBuyRoute("922", 15, 1);
    expect(route.provider).toBe("prestmit");
    expect(route.quote?.partner_total).toBe(1500);
    expect(route.reason).toContain("best partner cost");
  });

  it("AUTO: switches to sogo when it is cheaper", async () => {
    (prestmit.buyCalculate as any).mockResolvedValueOnce({ NAIRA: 2000 });
    const route = await resolveBuyRoute("922", 15, 1);
    expect(route.provider).toBe("sogo");
    expect(route.quote?.partner_total).toBe(1600);
  });

  it("per-product override beats the auto winner", async () => {
    settingsMock["giftcard_routing_config"] = JSON.stringify({
      buy: { mode: "auto" },
      sell: { mode: "auto" },
      product_routes: { buy: { "922": "sogo" }, sell: {} },
    });
    const route = await resolveBuyRoute("922", 15, 1);
    expect(route.provider).toBe("sogo");
    expect(route.reason).toContain("product route");
  });

  it("failover: unhealthy prestmit (2+ misses) routes to sogo even when cheaper", async () => {
    settingsMock["giftcard_provider_health"] = JSON.stringify({
      prestmit: {
        buy: { ok: false, checked_at: new Date().toISOString(), latency_ms: null, error: "down", misses: 2 },
        sell: { ok: true, checked_at: null, latency_ms: null, error: null, misses: 0 },
      },
      sogo: {
        buy: { ok: true, checked_at: null, latency_ms: null, error: null, misses: 0 },
        sell: { ok: true, checked_at: null, latency_ms: null, error: null, misses: 0 },
      },
    });
    const route = await resolveBuyRoute("922", 15, 1);
    expect(route.provider).toBe("sogo");
    expect(route.reason).not.toContain("prestmit");
  });
});

describe("resolveSellRoute", () => {
  it("stays on the owner provider when rates are equal and no match exists", async () => {
    (prestmit.sellRateCalculatorData as any).mockResolvedValue({
      sellableGiftcards: [{ id: 7, name: "Test Card eCodes", rate: 900, form: "Ecode", country: "USA", category: { name: "Test Card" } }],
    });
    (sogo.giftcardSellCatalog as any).mockResolvedValue([
      { slug: "test-card", name: "Test Card", countries: [{ code: "US", currency: "USD" }], card_types: ["ecode"] },
    ]);
    (sogo.giftcardSellRates as any).mockResolvedValue([{ slug: "test-card", rates: { USD: { ecode: { NGN: 900 } } } }]);
    const route = await resolveSellRoute({ ownerProvider: "prestmit", productId: "7", country: "US", form: "ecode" });
    expect(route.provider).toBe("prestmit");
    expect(route.productId).toBe("7");
  });

  it("AUTO: switches to the provider that pays a BETTER rate", async () => {
    (prestmit.sellRateCalculatorData as any).mockResolvedValue({
      sellableGiftcards: [{ id: 7, name: "Test Card eCodes", rate: 900, form: "Ecode", country: "USA", category: { name: "Test Card" } }],
    });
    (sogo.giftcardSellCatalog as any).mockResolvedValue([
      { slug: "test-card", name: "Test Card", countries: [{ code: "US", currency: "USD" }], card_types: ["ecode"] },
    ]);
    (sogo.giftcardSellRates as any).mockResolvedValue([{ slug: "test-card", rates: { USD: { ecode: { NGN: 950 } } } }]);
    const route = await resolveSellRoute({ ownerProvider: "prestmit", productId: "7", country: "US", form: "ecode" });
    expect(route.provider).toBe("sogo");
    expect(route.switchedFrom).toBe("prestmit");
    expect(route.rate).toBe(950);
    expect(route.reason).toContain("pays better");
  });

  it("failover: manual provider unhealthy → routes to the healthy alternative", async () => {
    settingsMock["giftcard_routing_config"] = JSON.stringify({
      buy: { mode: "auto" },
      sell: { mode: "manual", manual_provider: "prestmit" },
      product_routes: { buy: {}, sell: {} },
    });
    settingsMock["giftcard_provider_health"] = JSON.stringify({
      prestmit: {
        buy: { ok: true, checked_at: null, latency_ms: null, error: null, misses: 0 },
        sell: { ok: false, checked_at: new Date().toISOString(), latency_ms: null, error: "down", misses: 3 },
      },
      sogo: {
        buy: { ok: true, checked_at: null, latency_ms: null, error: null, misses: 0 },
        sell: { ok: true, checked_at: null, latency_ms: null, error: null, misses: 0 },
      },
    });
    (prestmit.sellRateCalculatorData as any).mockResolvedValue({
      sellableGiftcards: [{ id: 7, name: "Test Card eCodes", rate: 900, form: "Ecode", country: "USA", category: { name: "Test Card" } }],
    });
    (sogo.giftcardSellCatalog as any).mockResolvedValue([
      { slug: "test-card", name: "Test Card", countries: [{ code: "US", currency: "USD" }], card_types: ["ecode"] },
    ]);
    (sogo.giftcardSellRates as any).mockResolvedValue([{ slug: "test-card", rates: { USD: { ecode: { NGN: 850 } } } }]);
    const route = await resolveSellRoute({ ownerProvider: "prestmit", productId: "7", country: "US", form: "ecode" });
    expect(route.provider).toBe("sogo");
    expect(route.reason).toContain("unhealthy");
  });
});

describe("provider health probes", () => {
  it("records failures and accumulates misses, persisting to system_settings", async () => {
    (sogo.giftcardBuyCountries as any).mockRejectedValueOnce(new Error("boom"));
    (sogo.giftcardSellCatalog as any).mockRejectedValueOnce(new Error("boom"));
    (prestmit.serviceAvailability as any).mockResolvedValue({ buy: true, sell: true });
    const health = await probeAllProviders();
    expect(health.sogo.buy.ok).toBe(false);
    expect(health.sogo.buy.misses).toBe(1);
    expect(health.prestmit.buy.ok).toBe(true);
    const written = lastSettingWrite();
    expect(written?.key).toBe("giftcard_provider_health");
    const persisted = JSON.parse(written!.value);
    expect(persisted.sogo.buy.misses).toBe(1);
  });

  it("getProviderHealth falls back to healthy defaults when never probed", async () => {
    const health = await getProviderHealth();
    expect(health.sogo.buy.misses).toBe(0);
    expect(health.prestmit.sell.misses).toBe(0);
  });
});

describe("noteProviderOutcome — real-traffic health recording", () => {
  it("a failed lookup accumulates misses and a success resets them", async () => {
    const { noteProviderOutcome } = await import("../features/personal/giftcard-routing");
    await noteProviderOutcome("prestmit", "sell", false, "This service is not currently available via the Partner API. (service_unavailable)");
    let health = await getProviderHealth();
    expect(health.prestmit.sell.ok).toBe(false);
    expect(health.prestmit.sell.misses).toBe(1);
    expect(health.prestmit.sell.error).toContain("service_unavailable");

    await noteProviderOutcome("prestmit", "sell", false, "still down");
    health = await getProviderHealth();
    expect(health.prestmit.sell.misses).toBe(2);

    await noteProviderOutcome("prestmit", "sell", true);
    health = await getProviderHealth();
    expect(health.prestmit.sell.ok).toBe(true);
    expect(health.prestmit.sell.misses).toBe(0);
    expect(health.prestmit.sell.error).toBeNull();

    const written = lastSettingWrite();
    expect(written?.key).toBe("giftcard_provider_health");
  });

  it("two consecutive real failures flip manual-mode sell routing to the other provider", async () => {
    const { noteProviderOutcome, updateRoutingConfig } = await import("../features/personal/giftcard-routing");
    await updateRoutingConfig({ sell: { mode: "manual", manual_provider: "prestmit" } });
    await noteProviderOutcome("prestmit", "sell", false, "down 1");
    await noteProviderOutcome("prestmit", "sell", false, "down 2");

    // A sogo-owned card (slug id): manual prestmit is unhealthy → the engine
    // must fail over to sogo (the healthy configured alternative).
    const route = await resolveSellRoute({ ownerProvider: "sogo", productId: "amazon-us", country: "US", form: "ecode" });
    expect(route.provider).toBe("sogo");
    expect(route.reason).toContain("unhealthy");
  });
});

// ---------------------------------------------------------------------------
// DESK-AWARE READ ROUTING — the admin desk must reach the USER side.
//
// Catalog / countries / currencies / check-availability reads resolve their
// provider through deskAwareActiveProvider(). Before this existed the desk's
// MANUAL pin (e.g. BUY → Prestmit) only governed quotes/orders while the
// catalog kept following the coarse personal_provider_routing toggle
// (default sogo) — the admin pinned Prestmit and users still saw Sogo.
// ---------------------------------------------------------------------------
describe("deskAwareActiveProvider (catalog/lookup read routing)", () => {
  it("MANUAL desk: the pinned provider leads reads for that direction", async () => {
    const { deskAwareActiveProvider } = await import("../features/personal/giftcard-routing");
    settingsMock["giftcard_routing_config"] = JSON.stringify({
      buy: { mode: "manual", manual_provider: "prestmit" },
      sell: { mode: "auto", manual_provider: "sogo" },
      product_routes: { buy: {}, sell: {} },
    });
    invalidateRoutingCaches();
    await expect(deskAwareActiveProvider("buy")).resolves.toBe("prestmit");
    // SELL stays AUTO → the coarse per-service toggle decides (default sogo).
    await expect(deskAwareActiveProvider("sell")).resolves.toBe("sogo");
  });

  it("MANUAL desk: a provider whose env keys are missing cannot be pinned — falls back to the coarse toggle", async () => {
    const { deskAwareActiveProvider } = await import("../features/personal/giftcard-routing");
    (prestmit.isPrestmitConfigured as any).mockReturnValue(false);
    settingsMock["giftcard_routing_config"] = JSON.stringify({
      buy: { mode: "manual", manual_provider: "prestmit" },
      sell: { mode: "auto", manual_provider: "sogo" },
      product_routes: { buy: {}, sell: {} },
    });
    invalidateRoutingCaches();
    await expect(deskAwareActiveProvider("buy")).resolves.toBe("sogo");
    (prestmit.isPrestmitConfigured as any).mockReturnValue(true);
    invalidateRoutingCaches();
  });

  it("AUTO desk: the coarse per-service toggle (personal_provider_routing) decides the read source", async () => {
    const { deskAwareActiveProvider } = await import("../features/personal/giftcard-routing");
    settingsMock["giftcard_routing_config"] = "";
    settingsMock["personal_provider_routing"] = JSON.stringify({ giftcards: "prestmit" });
    invalidateRoutingCaches();
    await expect(deskAwareActiveProvider("buy")).resolves.toBe("prestmit");
    await expect(deskAwareActiveProvider("sell")).resolves.toBe("prestmit");
    delete settingsMock["personal_provider_routing"];
    invalidateRoutingCaches();
    // Unset coarse toggle → default sogo in AUTO desk mode.
    await expect(deskAwareActiveProvider("buy")).resolves.toBe("sogo");
  });
});
