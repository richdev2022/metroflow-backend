import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * GIFT CARD ADMIN — provider-agnostic rebrand.
 *
 * Gift card configuration is provider-agnostic (the platform routes across
 * sogo + prestmit): the PRICING knobs now live on the gift card
 * configuration surface (routing desk, GET/PUT /api/admin/personal/giftcards/
 * config). The Prestmit PARTNER ACCOUNT (wallet, banks, payouts, trades,
 * webhook posture) is provider-SCOPED:
 * /api/admin/personal/giftcards/providers/prestmit/*, with the legacy
 * /api/admin/personal/prestmit/* mount kept as a compat alias for one deploy
 * cycle.
 *
 * Pins:
 *  1. the routing desk and the provider-account router register the SAME
 *     pricing handler implementation (one source of truth, two paths);
 *  2. pricing PUT writes the platform flags and audits as
 *     giftcards.pricing.updated (NOT prestmit.config.updated);
 *  3. the provider account endpoints answer on the provider-scoped router
 *     (wallet happy path + read-endpoint fail-open contract).
 */

vi.mock("../db", () => ({ query: vi.fn(async () => ({ rows: [] })) }));
vi.mock("../services/audit", () => ({ logAuditEvent: vi.fn(async () => ({ ok: true })) }));
vi.mock("../middleware/adminAuth", () => ({
  authenticateAdmin: (_a: any, _b: any, c: any) => c(),
  requirePermission: () => (_a: any, _b: any, c: any) => c(),
}));

vi.mock("../services/prestmit", () => ({
  prestmitErr: (e: any) => e?.message || "prestmit error",
  isPrestmitConfigured: () => true,
  isPrestmitSandbox: () => false,
  prestmitKeyKind: () => "live",
  prestmitBaseUrl: () => "https://api.prestmit.com",
  userInfo: async () => ({ id: 1, email: "partner@example.com" }),
  serviceAvailability: async () => ({ buy: true, sell: true }),
  commissionsAndFees: async () => ({ sell: { percentage: 3 } }),
  walletDetails: async (kind: string) =>
    kind === "NAIRA" ? { balance: 1000, currency: "NGN" } : { balance: 50, currency: "GHS" },
  nigerianBanks: async () => [{ name: "GTBank", code: "058" }],
  ghanaianBanks: async () => [],
}));

import accountRouter, { getGiftcardPricingHandler, putGiftcardPricingHandler } from "../routes/admin_giftcards_account";
import routingRouter from "../routes/admin_giftcard_routing";
import { logAuditEvent } from "../services/audit";
import { setPercent } from "../features/personal/flags";

vi.mock("../features/personal/flags", () => ({
  getPercent: vi.fn(async (key: string) => (key === "giftcard_sell_fee_percent" ? 5 : 4.5)),
  setPercent: vi.fn(async () => ({ ok: true })),
}));

function routeHandler(router: any, path: string, method = "get"): ((req: any, res: any) => Promise<any>) | undefined {
  const layer = router.stack.find(
    (l: any) => l.route && l.route.path === path && l.route.methods[method.toLowerCase()],
  );
  return layer?.route?.stack?.[0]?.handle;
}

function makeRes() {
  return {
    statusCode: 0,
    body: null as any,
    status(c: number) { if (!this.statusCode) this.statusCode = c; return this; },
    json(b: any) { if (!this.statusCode) this.statusCode = 200; this.body = b; return this; },
  };
}

beforeEach(() => vi.clearAllMocks());

describe("gift card config — provider-agnostic rebrand", () => {
  it("routing desk registers /config with the SAME pricing handlers as the provider account", () => {
    expect(routeHandler(routingRouter, "/config", "get")).toBe(getGiftcardPricingHandler);
    expect(routeHandler(routingRouter, "/config", "put")).toBe(putGiftcardPricingHandler);
    // compat alias on the provider-account router = same implementation
    expect(routeHandler(accountRouter, "/config", "get")).toBe(getGiftcardPricingHandler);
    expect(routeHandler(accountRouter, "/config", "put")).toBe(putGiftcardPricingHandler);
  });

  it("pricing GET returns both platform fee knobs (no Prestmit-keyed pricing)", async () => {
    const res = makeRes();
    await getGiftcardPricingHandler({}, res as any);
    expect(res.statusCode).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.giftcard_sell_fee_percent).toBe(5);
    expect(res.body.data.giftcard_buy_fee_percent).toBe(4.5);
    // provider commissions ride along as OPTIONAL read-only info
    expect(res.body.data.provider_commissions).toBeDefined();
  });

  it("pricing PUT writes platform flags and audits giftcards.pricing.updated", async () => {
    const res = makeRes();
    await putGiftcardPricingHandler({ body: { giftcard_sell_fee_percent: 6.5 } }, res as any);
    expect(res.statusCode).toBe(200);
    expect(setPercent).toHaveBeenCalledWith("giftcard_sell_fee_percent", 6.5, 5, 50);
    expect(logAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({ action: "giftcards.pricing.updated" }),
    );
  });

  it("provider-scoped account router serves the Prestmit wallet with fail-open reads", async () => {
    const wallet = routeHandler(accountRouter, "/wallet");
    expect(wallet).toBeDefined();
    const res = makeRes();
    await wallet!({}, res as any);
    expect(res.statusCode).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.configured).toBe(true);
    expect(res.body.data.naira_wallet.balance).toBe(1000);
    expect(res.body.data.cedis_wallet.balance).toBe(50);
  });

  it("bank lookup degrades instead of crashing (stable array fields contract)", async () => {
    const prestmitModule = await import("../services/prestmit") as any;
    prestmitModule.nigerianBanks = async () => { throw new Error("provider down"); };
    const banks = routeHandler(accountRouter, "/banks/ng");
    const res = makeRes();
    await banks!({}, res as any);
    expect(res.statusCode).toBe(200);
    expect(res.body.degraded).toBe(true);
    expect(res.body.error).toBe("provider down");
    expect(res.body.banks).toEqual([]);
  });
});
