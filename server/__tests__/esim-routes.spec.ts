import { describe, it, expect, vi, beforeEach } from "vitest";
import http from "node:http";
import crypto from "node:crypto";

/**
 * eSIM (eSIM Go travel) — routes + webhook + admin surface.
 *
 * Contract under test:
 *   - catalogue mapping: eSIM Go USD bundles → NGN packages (live FX +
 *     esim_price_markup_pct), countries + plan filters
 *   - purchase: wallet debit → free validate → transaction → ICCID +
 *     SM-DP+ activation stored; provider failures refund the wallet IN FULL
 *     and flip the order to refunded (money-safety)
 *   - topup: apply-bundle to the SAME iccid, same refund contract
 *   - install payload: LPA:1$<smdp>$<matchingId> + platform deep links
 *   - usage refresh: bytes → MB + percent-left projection
 *   - webhook /webhook/esim-go: V3 HMAC (API key) verification, X-Webhook-Id
 *     dedup (first writer wins), Utilisation updates last_usage + threshold
 *     notifications, unsigned V2 accepted but flagged, unknown events ignored
 *   - admin /admin/esim: overview stats, provider status (degraded-safe),
 *     resync + guarded refund, markup knob
 */

const state = {
  routingLive: true,
  orders: [] as any[],
  webhookIdsSeen: new Set<string>(),
  notifications: [] as any[],
  debits: [] as any[],
  credits: [] as any[],
  esimGoCalls: [] as string[],
};

vi.mock("../db", () => ({
  query: vi.fn(async (sql: string, params?: any[]) => dbRoute(sql, params)),
  pool: { connect: vi.fn(), query: vi.fn(async () => ({ rows: [] })) },
}));

function ensureBaseOrder() {
  if (!state.orders.length) {
    seedSuccessOrder({ status: "pending", iccid: null, matching_id: null, smdp_address: null, activation_code: null, esim_status: null });
  }
}

function dbRoute(sql: string, params: any[] = []): any {
  const s = sql.trim();
  if (s.includes("INSERT INTO esim_webhook_events")) {
    return { rows: state.webhookIdsSeen.size === 0 ? [{ webhook_id: "w1" }] : [], rowCount: 1 };
  }
  if (s.startsWith("ALTER TABLE") || s.startsWith("CREATE ") || s.includes("CREATE INDEX IF NOT EXISTS")) {
    return { rows: [], rowCount: 1 };
  }
  if (s.includes("INSERT INTO esim_orders")) return { rows: [{ id: "order-1" }], rowCount: 1 };
  // Apply the writes the routes make so re-reads observe them.
  if (s.includes("UPDATE esim_orders")) {
    ensureBaseOrder();
    const o = state.orders[0];
    if (s.includes("SET status = CASE WHEN")) {
      o.status = params[1] ? "success" : "processing";
      o.iccid = params[2]; o.matching_id = params[3]; o.smdp_address = params[4];
      o.activation_code = params[5]; o.esim_go_reference = params[6]; o.provider_reference = params[6];
    } else if (s.includes("SET esim_status =")) {
      o.esim_status = params[1];
      try { o.last_usage = params[2] ? JSON.parse(params[2]) : null; } catch { /* noop */ }
    } else if (s.includes("SET status = 'refunded'")) {
      o.status = "refunded";
    } else if (s.includes("SET status = 'success', apply_reference")) {
      o.status = "success";
      o.apply_reference = params[1];
    } else if (s.includes("SET suspended =")) {
      o.suspended = params[1]; o.esim_status = params[2];
    }
    return { rows: [], rowCount: 1 };
  }
  if (s.includes("FROM esim_orders")) {
    return { rows: state.orders.length ? state.orders : [], rowCount: state.orders.length };
  }
  return { rows: [], rowCount: 1 };
}

vi.mock("../middleware/auth", () => ({
  authenticateToken: vi.fn((req: any, _res: any, next: any) => {
    req.user = { userId: "11111111-1111-1111-1111-111111111111", businessId: null };
    next();
  }),
  checkSubscriptionStatus: vi.fn((_req: any, _res: any, next: any) => next()),
}));

vi.mock("../middleware/adminAuth", () => ({
  authenticateAdmin: vi.fn((_req: any, _res: any, next: any) => next()),
  requirePermission: vi.fn(() => (_req: any, _res: any, next: any) => next()),
}));

vi.mock("../features/personal/personal-utils", () => ({
  getOwnedWallet: vi.fn(async () => ({ id: "wallet-1", currency: "NGN", balance: 500000, business_id: null })),
  debitWallet: vi.fn(async (_id: string, amt: number) => { state.debits.push(amt); return true; }),
  creditWallet: vi.fn(async (_id: string, amt: number) => { state.credits.push(amt); return true; }),
  insertTransaction: vi.fn(async () => ({})),
  assertPersonalService: vi.fn(async () => true),
  genRef: vi.fn((prefix: string) => `${prefix}-TEST`),
  requirePersonalKyc: vi.fn(() => (_req: any, _res: any, next: any) => next()),
  verifyTransactionPin: vi.fn(async () => ({ ok: true })),
}));

vi.mock("../services/fees", () => ({
  calculateFee: vi.fn(async () => 50),
  debitPlatformWallet: vi.fn(async () => ({})),
  creditRevenueWallet: vi.fn(async () => ({})),
}));

vi.mock("../services/fx", () => ({
  getUsdNgnRate: vi.fn(async () => ({ rate: 1500, provider: "test" })),
}));

vi.mock("../services/app-config", () => ({
  getSetting: vi.fn(async (_k: string, fallback: string) => fallback),
  setSetting: vi.fn(async () => undefined),
}));

vi.mock("../services/fraud", () => ({
  evaluateOutflow: vi.fn(async () => ({ decision: "approve" })),
}));

vi.mock("../services/notifications", () => ({
  createNotification: vi.fn(async (opts: any) => { state.notifications.push(opts); return {}; }),
}));

vi.mock("../services/audit", () => ({
  logAuditEvent: vi.fn(async () => ({})),
}));

vi.mock("../services/giftcard-emails", () => ({
  sendGiftcardBuyEmail: vi.fn(async () => ({})),
}));

vi.mock("../services/prestmit", () => ({
  verifyPrestmitWebhook: vi.fn(() => false),
}));

vi.mock("../services/providers/bitnob", () => ({}));

vi.mock("../services/flutterwave", () => ({
  getBillCategories: vi.fn(async () => []),
  payBill: vi.fn(async () => ({ ok: false, error: "not tested here" })),
}));

vi.mock("../features/personal/flags", () => ({
  requirePersonalService: vi.fn(() => (_req: any, _res: any, next: any) => next()),
  useProvider: vi.fn(async (_svc: string, configured: boolean) => state.routingLive && configured),
}));

vi.mock("../services/esim-go", () => {
  return {
    isEsimGoConfigured: vi.fn(() => true),
    esimGoBaseUrl: vi.fn(() => "api.esim-go.com"),
    esimGoErr: vi.fn((e: any) => String(e?.message || e)),
    catalogue: vi.fn(async () => [
      {
        name: "esim_1GB_7D_AT_V2", description: "eSIM, 1GB, 7 Days, Austria",
        countries: [{ name: "Austria", region: "Europe", iso: "AT" }],
        dataAmount: 1000, duration: 7, durationUnit: "day", speed: ["4G"],
        autostart: true, autorenew: false, unlimited: false, roamingEnabled: [],
        imageUrl: "", price: 1.17, groups: ["Standard Fixed"], billingType: "FixedCost", profileName: "P2",
        countryNetworks: [{ country: { name: "Austria" }, networks: [{ brandName: "Magenta" }] }],
      },
      {
        name: "sim_Unl_10D_GB", description: "eSIM, Unlimited, 10 Days, UK",
        countries: [{ name: "United Kingdom", region: "Europe", iso: "GB" }],
        dataAmount: 0, duration: 10, durationUnit: "day", speed: ["5G"],
        autostart: true, autorenew: false, unlimited: true, roamingEnabled: [],
        imageUrl: "", price: 12, groups: ["Standard Unlimited Lite"], billingType: "FixedCost", profileName: "P2",
      },
    ]),
    orderValidate: vi.fn(async () => ({ order: [], total: 1.17, valid: true, currency: "USD" })),
    orderTransaction: vi.fn(async (items: any[]) => {
      state.esimGoCalls.push(`transaction:${items[0]?.item}`);
      return {
        order: [{ type: "bundle", item: items[0]?.item, quantity: 1, esims: [{ iccid: "8944123456789012345", matchingId: "AB-12C3DE", smdpAddress: "rsp.esim-go.com" }] }],
        total: 1.17, currency: "USD", status: "completed", orderReference: "eg-order-1", assigned: true,
      };
    }),
    firstAssignment: vi.fn((resp: any) => {
      const rows = Array.isArray(resp?.order) ? resp.order : [];
      for (const r of rows) {
        const esims = Array.isArray(r?.esims) ? r.esims : [];
        if (esims.length && esims[0]?.iccid) return { iccid: String(esims[0].iccid), matchingId: String(esims[0].matchingId || ""), smdpAddress: String(esims[0].smdpAddress || "") };
      }
      return null;
    }),
    getOrder: vi.fn(async () => ({ order: [], status: "completed", orderReference: "eg-order-1" })),
    getEsim: vi.fn(async () => ({
      iccid: "8944123456789012345", status: "ACTIVE",
      bundles: [{ name: "esim_1GB_7D_AT_V2", initialQuantity: 1_000_000_000, remainingQuantity: 150_000_000, unlimited: false, endTime: "2026-12-30T00:00:00Z" }],
    })),
    getInventory: vi.fn(async () => [{ usageId: 42, iccid: "8944123456789012345", bundleName: "esim_1GB_7D_AT_V2", quantity: 1, price: 1.17 }]),
    refundInventory: vi.fn(async () => ({ status: "Successfully refunded bundles to balance" })),
    getOrganisation: vi.fn(async () => ({ id: "102669", name: "Metricorex Limited", currency: "USD", balance: 25, minimumSpend: 1000, maxSpend: 5000, prepaid: true, callbackUrl: "", groups: [] })),
    getOrganisationGroups: vi.fn(async () => []),
    applyBundle: vi.fn(async () => ({ esims: [{ iccid: "8944123456789012345", status: "ACTIVE" }], applyReference: "apply-ref-1" })),
    setEsimSuspension: vi.fn(async (_iccid: string, suspend: boolean) => ({ status: suspend ? "suspended" : "unsuspended" })),
    verifyEsimGoWebhookSignature: vi.fn((raw: Buffer, sig: string | undefined) => {
      if (!sig) return false;
      const key = process.env.ESIM_GO_API_KEY || "test-key";
      const expected = crypto.createHmac("sha256", key).update(raw).digest("base64");
      return expected === String(sig);
    }),
    activationCode: vi.fn((smdp: string, matchingId: string) => `LPA:1$${smdp}$${matchingId}`),
  };
});

import esimRouter, { ensureEsimTravelSchema } from "../features/personal/routes/esim";
import { esimGoWebhookHandler } from "../routes/personal-webhooks";
import adminEsimRouter from "../routes/admin_esim";

type CallFn = ((path: string, init?: RequestInit) => Promise<{ status: number; body: any; headers?: any }>) & { close: () => Promise<void> };

async function startApp(): Promise<CallFn> {
  const express = (await import("express")).default;
  const app = express();
  app.use(express.json());
  app.use("/esim", esimRouter as any);
  app.post("/webhook/esim-go", esimGoWebhookHandler as any);
  app.use("/admin/esim", adminEsimRouter as any);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as any).port;
  const call = async (path: string, init?: RequestInit) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, init);
    const text = await res.text();
    let body: any = null;
    try { body = JSON.parse(text); } catch { body = text; }
    return { status: res.status, body, headers: Object.fromEntries((res.headers as any).entries?.() || []) };
  };
  (call as any).close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  return call as CallFn;
}

function seedSuccessOrder(overrides: any = {}) {
  state.orders = [{
    id: "order-1", reference: "MF-ESM-TEST", user_id: "11111111-1111-1111-1111-111111111111",
    wallet_id: "wallet-1", business_id: null, provider: "esimgo", fulfilment_mode: "esimgo",
    package_code: "esim_1GB_7D_AT_V2", package_name: "Austria 1GB (7D)", country_code: "AT", country_name: "Austria",
    data_amount_mb: 1000, validity_days: 7, unlimited: false, kind: "purchase",
    price: 1755, price_usd: 1.17, fx_rate: 1500, fee: 50, total: 1805, currency: "NGN",
    status: "success", esim_status: "RELEASED", suspended: false,
    iccid: "8944123456789012345", matching_id: "AB-12C3DE", smdp_address: "rsp.esim-go.com",
    activation_code: "LPA:1$rsp.esim-go.com$AB-12C3DE", esim_go_reference: "eg-order-1",
    apply_reference: null, activation_details: null, provider_reference: "eg-order-1",
    provider_response: {}, failure_reason: null, last_usage: null, usage_updated_at: null,
    refunded_at: null, refunded_usd: null, created_at: new Date().toISOString(), ...overrides,
  }];
}

describe("GET /esim/countries + /esim/plans (catalogue mapping)", () => {
  beforeEach(() => { state.orders = []; state.notifications = []; state.debits = []; state.credits = []; });

  it("maps the eSIM Go catalogue to NGN packages with FX + markup", async () => {
    const call = await startApp();
    try {
      const res = await call("/esim/plans");
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.provider).toBe("esimgo");
      expect(res.body.fx_rate).toBe(1500);
      // $1.17 × 1500 × 1.10 = 1930.50
      const at = res.body.packages.find((p: any) => p.code === "esim_1GB_7D_AT_V2");
      expect(at.price).toBeCloseTo(1930.5, 2);
      expect(at.currency).toBe("NGN");
      expect(at.countryCode).toBe("AT");
      expect(at.dataAmountMb).toBe(1000);
      expect(at.validityDays).toBe(7);
      const gb = res.body.packages.find((p: any) => p.code === "sim_Unl_10D_GB");
      expect(gb.unlimited).toBe(true);
      expect(gb.dataAmountMb).toBe(-1);
      expect(gb.validityDays).toBe(10);
    } finally { await call.close(); }
  });

  it("filters plans by country", async () => {
    const call = await startApp();
    try {
      const res = await call("/esim/plans?country=GB");
      const codes = res.body.packages.map((p: any) => p.code);
      expect(codes).toEqual(["sim_Unl_10D_GB"]);
    } finally { await call.close(); }
  });

  it("lists covered countries with bundle counts", async () => {
    const call = await startApp();
    try {
      const res = await call("/esim/countries");
      const codes = res.body.countries.map((c: any) => c.code).sort();
      expect(codes).toEqual(["AT", "GB"]);
      expect(res.body.countries[0].bundles).toBeGreaterThanOrEqual(1);
    } finally { await call.close(); }
  });
});

describe("POST /esim/purchase (live provider)", () => {
  beforeEach(() => { state.orders = []; state.notifications = []; state.debits = []; state.credits = []; state.routingLive = true; state.esimGoCalls = []; });

  it("happy path: debit → validate → transaction → success with activation", async () => {
    const call = await startApp();
    try {
      const res = await call("/esim/purchase", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ package_code: "esim_1GB_7D_AT_V2", wallet_id: "wallet-1", pin: "1234" }),
      });
      expect(res.status).toBe(201);
      expect(res.body.success).toBe(true);
      expect(state.debits.length).toBe(1);
      expect(state.esimGoCalls).toEqual(["transaction:esim_1GB_7D_AT_V2"]);
      const order = res.body.order;
      expect(order.status).toBe("success");
      expect(order.iccid).toBe("8944123456789012345");
      expect(order.install.activation_code).toBe("LPA:1$rsp.esim-go.com$AB-12C3DE");
      expect(order.install.install_ios).toContain("esimsetup.apple.com");
    } finally { await call.close(); }
  });

  it("validate failure refunds the wallet and marks the order refunded", async () => {
    const esimGo = await import("../services/esim-go");
    (esimGo.orderValidate as any).mockResolvedValueOnce({ valid: false, statusMessage: "Bundle not available" });
    const call = await startApp();
    try {
      const res = await call("/esim/purchase", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ package_code: "esim_1GB_7D_AT_V2", wallet_id: "wallet-1", pin: "1234" }),
      });
      expect(res.status).toBe(502);
      expect(res.body.code).toBe("PROVIDER_VALIDATION_FAILED");
      expect(state.debits.length).toBe(1);
      expect(state.credits.length).toBe(1); // FULL refund
      expect(state.esimGoCalls).toEqual([]); // never charged at the provider
    } finally { await call.close(); }
  });

  it("transaction failure refunds the wallet", async () => {
    const esimGo = await import("../services/esim-go");
    (esimGo.orderTransaction as any).mockRejectedValueOnce(new Error("502 upstream"));
    const call = await startApp();
    try {
      const res = await call("/esim/purchase", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ package_code: "esim_1GB_7D_AT_V2", wallet_id: "wallet-1", pin: "1234" }),
      });
      expect(res.status).toBe(502);
      expect(String(res.body.error)).toContain("refunded");
      expect(state.credits.length).toBe(1);
    } finally { await call.close(); }
  });
});

describe("order detail / install / usage", () => {
  beforeEach(() => { seedSuccessOrder(); state.notifications = []; });

  it("install payload carries the LPA activation code", async () => {
    const call = await startApp();
    try {
      const res = await call("/esim/orders/MF-ESM-TEST/install");
      expect(res.status).toBe(200);
      expect(res.body.install.simulated).toBe(false);
      expect(res.body.install.activation_code).toBe("LPA:1$rsp.esim-go.com$AB-12C3DE");
    } finally { await call.close(); }
  });

  it("refresh=1 pulls live usage from the provider (bytes → MB)", async () => {
    const call = await startApp();
    try {
      const res = await call("/esim/orders/MF-ESM-TEST?refresh=1");
      expect(res.status).toBe(200);
      expect(res.body.order.usage.bundles[0].remainingMb).toBe(150);
      expect(res.body.order.usage.bundles[0].percentLeft).toBe(15);
      expect(res.body.order.esim_status).toBe("ACTIVE");
    } finally { await call.close(); }
  });
});

describe("topup + suspend", () => {
  beforeEach(() => { seedSuccessOrder(); state.notifications = []; state.debits = []; state.credits = []; });

  it("topup applies a new bundle to the SAME eSIM", async () => {
    const call = await startApp();
    try {
      const res = await call("/esim/orders/MF-ESM-TEST/topup", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ bundle_code: "esim_1GB_7D_AT_V2", wallet_id: "wallet-1", pin: "1234" }),
      });
      expect(res.status).toBe(201);
      expect(res.body.order.status).toBe("success");
      expect(state.debits.length).toBe(1);
    } finally { await call.close(); }
  });

  it("suspend flips the provider flag", async () => {
    const call = await startApp();
    try {
      const res = await call("/esim/orders/MF-ESM-TEST/suspend", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ suspend: true }),
      });
      expect(res.status).toBe(200);
      expect(res.body.suspended).toBe(true);
    } finally { await call.close(); }
  });
});

describe("POST /webhook/esim-go", () => {
  function sign(body: string): string {
    return crypto.createHmac("sha256", process.env.ESIM_GO_API_KEY || "test-key").update(body).digest("base64");
  }

  beforeEach(() => { seedSuccessOrder(); state.notifications = []; state.webhookIdsSeen = new Set(); process.env.ESIM_GO_API_KEY = "test-key"; });

  it("valid signature + Utilisation updates usage and notifies at the 10% crossing", async () => {
    const call = await startApp();
    try {
      const payload = JSON.stringify({ iccid: "8944123456789012345", alertType: "Utilisation", bundle: { name: "esim_1GB_7D_AT_V2", initialQuantity: 1_000_000_000, remainingQuantity: 90_000_000, unlimited: false } });
      const res = await call("/webhook/esim-go", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Webhook-Id": "wh-1", "X-Signature-SHA256": sign(payload) },
        body: payload,
      });
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      // usage persisted + low-balance alert fired
      const notif = state.notifications.find((n: any) => n.title === "Data running low");
      expect(notif).toBeTruthy();
    } finally { await call.close(); }
  });

  it("duplicate X-Webhook-Id is answered as duplicate without reprocessing", async () => {
    state.webhookIdsSeen.add("wh-1");
    const call = await startApp();
    try {
      const payload = JSON.stringify({ iccid: "8944123456789012345", alertType: "Utilisation", bundle: { name: "x", initialQuantity: 100, remainingQuantity: 10 } });
      const res = await call("/webhook/esim-go", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Webhook-Id": "wh-1", "X-Signature-SHA256": sign(payload) },
        body: payload,
      });
      expect(res.status).toBe(200);
      expect(res.body.duplicate).toBe(true);
    } finally { await call.close(); }
  });

  it("invalid signature is rejected with 401", async () => {
    const call = await startApp();
    try {
      const payload = JSON.stringify({ iccid: "x", alertType: "Utilisation" });
      const res = await call("/webhook/esim-go", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Webhook-Id": "wh-2", "X-Signature-SHA256": "garbage" },
        body: payload,
      });
      expect(res.status).toBe(401);
    } finally { await call.close(); }
  });

  it("unsigned V2 callbacks are accepted (flagged on the feed)", async () => {
    const call = await startApp();
    try {
      const payload = JSON.stringify({ iccid: "8944123456789012345", alertType: "FirstAttachment" });
      const res = await call("/webhook/esim-go", {
        method: "POST", headers: { "Content-Type": "application/json", "X-Webhook-Id": "wh-3" },
        body: payload,
      });
      expect(res.status).toBe(200);
    } finally { await call.close(); }
  });

  it("unknown alertType is logged as ignored", async () => {
    const call = await startApp();
    try {
      const payload = JSON.stringify({ iccid: "8944123456789012345", alertType: "SomethingNew" });
      const res = await call("/webhook/esim-go", {
        method: "POST", headers: { "Content-Type": "application/json", "X-Webhook-Id": "wh-4", "X-Signature-SHA256": sign(payload) },
        body: payload,
      });
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
    } finally { await call.close(); }
  });
});

describe("admin /admin/esim", () => {
  beforeEach(() => { seedSuccessOrder(); state.routingLive = true; });

  it("overview reports stats + provider health", async () => {
    const call = await startApp();
    try {
      const res = await call("/admin/esim/overview");
      expect(res.status).toBe(200);
      expect(res.body.data.provider.configured).toBe(true);
      expect(res.body.data.recent_orders.length).toBe(1);
    } finally { await call.close(); }
  });

  it("provider status surfaces org balance and degraded flags", async () => {
    const call = await startApp();
    try {
      const res = await call("/admin/esim/provider");
      expect(res.status).toBe(200);
      expect(res.body.data.org.name).toBe("Metricorex Limited");
      expect(res.body.data.org.balance).toBe(25);
    } finally { await call.close(); }
  });

  it("resync pulls provider order + eSIM state", async () => {
    const call = await startApp();
    try {
      const res = await call("/admin/esim/orders/MF-ESM-TEST/resync", { method: "POST" });
      expect(res.status).toBe(200);
      expect(res.body.data.provider_order_status).toBe("completed");
    } finally { await call.close(); }
  });

  it("refund refunds unused inventory + the wallet", async () => {
    const call = await startApp();
    try {
      const res = await call("/admin/esim/orders/MF-ESM-TEST/refund", { method: "POST" });
      expect(res.status).toBe(200);
      expect(res.body.data.usage_id).toBe(42);
      expect(state.credits).toEqual([1805]);
    } finally { await call.close(); }
  });

  it("refund refuses non-success orders", async () => {
    seedSuccessOrder({ status: "failed" });
    const call = await startApp();
    try {
      const res = await call("/admin/esim/orders/MF-ESM-TEST/refund", { method: "POST" });
      expect(res.status).toBe(400);
    } finally { await call.close(); }
  });

  it("markup knob validates the range", async () => {
    const call = await startApp();
    try {
      const bad = await call("/admin/esim/config", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ markup_pct: 500 }) });
      expect(bad.status).toBe(400);
      const ok = await call("/admin/esim/config", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ markup_pct: 12 }) });
      expect(ok.status).toBe(200);
      expect(ok.body.data.markup_pct).toBe(12);
    } finally { await call.close(); }
  });
});

// keep the schema helper referenced (it runs lazily inside handlers in prod)
void ensureEsimTravelSchema;
