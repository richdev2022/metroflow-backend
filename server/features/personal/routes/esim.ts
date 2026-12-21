import express from "express";
import crypto from "crypto";
import { query } from "../../../db";
import { AuthenticatedRequest, authenticateToken, checkSubscriptionStatus } from "../../../middleware/auth";
import {
  getOwnedWallet, debitWallet, creditWallet, insertTransaction, verifyTransactionPin,
  assertPersonalService, genRef, requirePersonalKyc,
} from "../personal-utils";
import { calculateFee, debitPlatformWallet, creditRevenueWallet } from "../../../services/fees";
import { getUsdNgnRate } from "../../../services/fx";
import { getSetting } from "../../../services/app-config";
import { evaluateOutflow } from "../../../services/fraud";
import { createNotification } from "../../../services/notifications";
import { requirePersonalService, useProvider } from "../flags";
import * as esimGo from "../../../services/esim-go";
import { getBillCategories, payBill } from "../../../services/flutterwave";

/**
 * eSIM — REAL travel eSIM via the eSIM Go Travel API (Metricorex org 102669,
 * prepaid USD). Mounted at /esim.
 *
 *   GET  /countries                     covered countries (eSIM Go catalogue)
 *   GET  /plans?country=&q=&group=      bundles priced in NGN (live USD→NGN FX
 *                                       + esim_price_markup_pct, default 10%)
 *   GET  /plans/:code                   bundle detail (networks per country)
 *   POST /purchase                      wallet → validate → transaction → eSIM
 *                                       with ICCID + SM-DP+ activation code
 *   GET  /orders                        my eSIM orders (usage summary)
 *   GET  /orders/:reference             order detail (?refresh=1 → live usage)
 *   GET  /orders/:reference/install     LPA activation code + deep install links
 *   GET  /orders/:reference/qr          QR PNG straight from eSIM Go (live orders)
 *   POST /orders/:reference/topup       add another bundle to the SAME eSIM
 *   POST /orders/:reference/suspend     suspend / unsuspend the eSIM profile
 *
 *   /data/* — legacy Flutterwave NG phone-number data top-up (unchanged
 *   behaviour, previously mounted at /esim/* — travel eSIM now owns /esim).
 *     GET  /data/countries, GET /data/plans, POST /data/purchase
 *
 * Provider routing (Personal Products console): auto | esimgo | simulator.
 * With no ESIM_GO_API_KEY (or routing pinned to simulator) a clearly-labelled
 * SIMULATOR fulfils orders so the whole flow stays exercisable in staging.
 *
 * Wallet effects mirror the Prestmit gift-card contract: debit on purchase,
 * instant refund on provider failure, revenue fee credit, platform vendor
 * settlement. Webhooks land on /webhook/esim-go (personal-webhooks.ts).
 */

const router = express.Router();
// Personal Products console kill-switch for the whole eSIM surface.
router.use(requirePersonalService("esim"));

// ---------------------------------------------------------------------------
// Schema — additive evolution over the Flutterwave-era esim_orders table.
// ---------------------------------------------------------------------------
export async function ensureEsimTravelSchema(): Promise<void> {
  // customer_ref was NOT NULL for the phone-top-up era; travel eSIMs don't
  // need a phone number.
  try { await query(`ALTER TABLE esim_orders ALTER COLUMN customer_ref DROP NOT NULL`); } catch { /* older/newer shape */ }
  await query(`
    ALTER TABLE esim_orders
      ADD COLUMN IF NOT EXISTS iccid VARCHAR(32),
      ADD COLUMN IF NOT EXISTS matching_id VARCHAR(80),
      ADD COLUMN IF NOT EXISTS smdp_address VARCHAR(160),
      ADD COLUMN IF NOT EXISTS activation_code VARCHAR(220),
      ADD COLUMN IF NOT EXISTS esim_go_reference VARCHAR(80),
      ADD COLUMN IF NOT EXISTS apply_reference VARCHAR(80),
      ADD COLUMN IF NOT EXISTS kind VARCHAR(16) NOT NULL DEFAULT 'purchase',
      ADD COLUMN IF NOT EXISTS bundle_group VARCHAR(60),
      ADD COLUMN IF NOT EXISTS price_usd DECIMAL(12,4),
      ADD COLUMN IF NOT EXISTS fx_rate DECIMAL(14,4),
      ADD COLUMN IF NOT EXISTS price DECIMAL(12,2) NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS unlimited BOOLEAN NOT NULL DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS fulfilment_mode VARCHAR(16),
      ADD COLUMN IF NOT EXISTS esim_status VARCHAR(20),
      ADD COLUMN IF NOT EXISTS suspended BOOLEAN NOT NULL DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS last_usage JSONB,
      ADD COLUMN IF NOT EXISTS usage_updated_at TIMESTAMP,
      ADD COLUMN IF NOT EXISTS refunded_usd DECIMAL(12,4)
  `);
  await query(`CREATE INDEX IF NOT EXISTS idx_esim_orders_iccid ON esim_orders(iccid)`);
  await query(`CREATE INDEX IF NOT EXISTS idx_esim_orders_status ON esim_orders(status)`);
  // X-Webhook-Id dedup — eSIM Go retries keep the SAME webhook id.
  await query(`
    CREATE TABLE IF NOT EXISTS esim_webhook_events (
      webhook_id VARCHAR(64) PRIMARY KEY,
      alert_type VARCHAR(60),
      iccid VARCHAR(32),
      payload JSONB,
      processed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
}

// ---------------------------------------------------------------------------
// Catalogue + pricing cache
// ---------------------------------------------------------------------------
interface TravelPackage {
  code: string;
  name: string;
  description: string;
  dataAmountMb: number;
  validityDays: number;
  unlimited: boolean;
  price: number;                // NGN (final, markup applied)
  price_usd: number;
  fee: number;                  // NGN (calculateFee 'esim')
  total: number;                // NGN price + fee
  currency: "NGN";
  countryCode: string;
  countryName: string;
  region: string;
  imageUrl: string;
  group: string;
  speed: string[];
  autostart: boolean;
  autorenew: boolean;
  networks?: { country: string; networks: string[] }[];
}

let catalogueCache: { bundles: esimGo.EsimGoBundle[]; fetchedAt: number } | null = null;
const CATALOGUE_TTL_MS = 15 * 60_000;
let fxCache: { rate: number; provider: string; fetchedAt: number } | null = null;
const FX_TTL_MS = 10 * 60_000;
let markupCache: { pct: number; fetchedAt: number } | null = null;
const MARKUP_TTL_MS = 10 * 60_000;

async function loadCatalogue(): Promise<{ bundles: esimGo.EsimGoBundle[]; live: boolean }> {
  if (await useProvider("esim", esimGo.isEsimGoConfigured())) {
    const now = Date.now();
    if (catalogueCache && now - catalogueCache.fetchedAt < CATALOGUE_TTL_MS) {
      return { bundles: catalogueCache.bundles, live: true };
    }
    try {
      const bundles = await esimGo.catalogue();
      catalogueCache = { bundles, fetchedAt: now };
      return { bundles, live: true };
    } catch (e: any) {
      console.warn("[esim] eSIM Go catalogue failed:", esimGo.esimGoErr(e));
      return { bundles: [], live: true }; // surface empty rather than fake data
    }
  }
  return { bundles: [], live: false };
}

async function usdNgn(): Promise<{ rate: number; provider: string }> {
  const now = Date.now();
  if (fxCache && now - fxCache.fetchedAt < FX_TTL_MS) return { rate: fxCache.rate, provider: fxCache.provider };
  const fx = await getUsdNgnRate(); // throws when every source fails
  fxCache = { rate: fx.rate, provider: fx.provider, fetchedAt: now };
  return fx;
}

async function markupPct(): Promise<number> {
  const now = Date.now();
  if (markupCache && now - markupCache.fetchedAt < MARKUP_TTL_MS) return markupCache.pct;
  const raw = Number(await getSetting("esim_price_markup_pct", "10"));
  const pct = Number.isFinite(raw) && raw >= 0 && raw <= 100 ? raw : 10;
  markupCache = { pct, fetchedAt: now };
  return pct;
}

/** Primary country = first catalogue country (regional bundles list the
 *  region name first, single-country bundles the country itself). */
function primaryCountry(bundle: esimGo.EsimGoBundle): { iso: string; name: string; region: string } {
  const c = bundle.countries?.[0] || { iso: "GL", name: "Global", region: "Global" };
  return { iso: String(c.iso || "GL").toUpperCase(), name: c.name || "Global", region: c.region || "Global" };
}

function humanValidity(bundle: esimGo.EsimGoBundle): number {
  const n = Number(bundle.duration || 0);
  const unit = String(bundle.durationUnit || "day").toLowerCase();
  if (unit.startsWith("week")) return n * 7;
  if (unit.startsWith("month")) return n * 30;
  return n;
}

function isoDays(bundle: esimGo.EsimGoBundle): string {
  return `${bundle.duration}${String(bundle.durationUnit || "day").charAt(0).toUpperCase()}`;
}

function packageName(bundle: esimGo.EsimGoBundle): string {
  if (bundle.unlimited) return `${primaryCountry(bundle).name} Unlimited (${isoDays(bundle)})`;
  const gb = (bundle.dataAmount || 0) >= 1000;
  return `${primaryCountry(bundle).name} ${gb ? `${(bundle.dataAmount / 1000).toFixed(bundle.dataAmount % 1000 === 0 ? 0 : 1)}GB` : `${bundle.dataAmount}MB`} (${isoDays(bundle)})`;
}

/** Catalogue bundle → NGN-priced TravelPackage. */
async function toTravelPackage(bundle: esimGo.EsimGoBundle, feeOverride?: number): Promise<TravelPackage> {
  const country = primaryCountry(bundle);
  const { rate } = await usdNgn();
  const pct = await markupPct();
  const price = Math.round(bundle.price * rate * (1 + pct / 100) * 100) / 100;
  const fee = feeOverride !== undefined ? feeOverride : await calculateFee(price, "esim");
  const fee2 = Math.round(fee * 100) / 100;
  return {
    code: bundle.name,
    name: packageName(bundle),
    description: bundle.description || "",
    dataAmountMb: bundle.unlimited ? -1 : Number(bundle.dataAmount || 0),
    validityDays: humanValidity(bundle),
    unlimited: !!bundle.unlimited,
    price,
    price_usd: bundle.price,
    fee: fee2,
    total: Math.round((price + fee2) * 100) / 100,
    currency: "NGN",
    countryCode: country.iso,
    countryName: country.name,
    region: country.region,
    imageUrl: bundle.imageUrl || "",
    group: (bundle.groups && bundle.groups[0]) || "",
    speed: bundle.speed || [],
    autostart: !!bundle.autostart,
    autorenew: !!bundle.autorenew,
  };
}

// ---------------------------------------------------------------------------
// SIMULATOR (used when routing = simulator / no key configured)
// ---------------------------------------------------------------------------
const SIMULATED_BUNDLES: esimGo.EsimGoBundle[] = [
  simBundle("sim_1GB_7D_NG", 1000, 7, 4.5, [{ iso: "NG", name: "Nigeria", region: "Africa" }]),
  simBundle("sim_1GB_7D_GB", 1000, 7, 5.2, [{ iso: "GB", name: "United Kingdom", region: "Europe" }]),
  simBundle("sim_3GB_15D_US", 3000, 15, 11.5, [{ iso: "US", name: "United States", region: "North America" }]),
  simBundle("sim_1GB_7D_AE", 1000, 7, 4.52, [{ iso: "AE", name: "United Arab Emirates", region: "Middle East" }]),
  simBundle("sim_Global_1GB_7D", 1000, 7, 14.5, [{ iso: "GL", name: "Global", region: "Global" }]),
];

function simBundle(name: string, mb: number, days: number, price: number, countries: any[]): esimGo.EsimGoBundle {
  return {
    name, description: `SIMULATED eSIM, ${mb >= 1000 ? `${mb / 1000}GB` : `${mb}MB`}, ${days} Days`,
    countries, dataAmount: mb, duration: days, durationUnit: "day", speed: ["4G", "5G"],
    autostart: true, autorenew: false, unlimited: false, roamingEnabled: [], imageUrl: "",
    price, groups: ["Simulated"], billingType: "FixedCost", profileName: "Simulated",
  };
}

function simulateTransaction(reference: string): any {
  return {
    order: [{
      type: "bundle", item: "simulated", quantity: 1,
      esims: [{
        iccid: `89${Date.now()}`.padEnd(19, "7").slice(0, 19),
        matchingId: crypto.randomBytes(9).toString("hex").toUpperCase(),
        smdpAddress: "simulator.metricorex.com",
      }],
    }],
    total: 0, currency: "USD", status: "completed",
    statusMessage: "SIMULATED eSIM assigned — configure ESIM_GO_API_KEY to go live",
    orderReference: `SIM-${reference}`, simulated: true,
  };
}

// ---------------------------------------------------------------------------
// Usage extraction — eSIM Go returns bytes; we surface MB + percent.
// ---------------------------------------------------------------------------
interface UsageRow { name: string; remainingMb: number; initialMb: number; percentLeft: number; unlimited: boolean; endTime: string | null }

function extractUsage(esimDetail: any): { status: string | null; bundles: UsageRow[] } {
  const rows = Array.isArray(esimDetail?.bundles) ? esimDetail.bundles : [];
  const bundles: UsageRow[] = rows.map((b: any) => {
    const initialBytes = Number(b?.initialQuantity ?? 0);
    const remainingBytes = Number(b?.remainingQuantity ?? 0);
    const unlimited = !!b?.unlimited;
    return {
      name: String(b?.name || b?.bundleName || ""),
      remainingMb: unlimited ? -1 : Math.round(remainingBytes / 1_000_000),
      initialMb: unlimited ? -1 : Math.round(initialBytes / 1_000_000),
      percentLeft: unlimited || initialBytes <= 0 ? -1 : Math.round((remainingBytes / initialBytes) * 100),
      unlimited,
      endTime: b?.endTime ? String(b.endTime) : null,
    };
  });
  return { status: esimDetail?.status ? String(esimDetail.status) : null, bundles };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const INSTALL_LINK_IOS = (code: string) => `https://esimsetup.apple.com/esim_qrcode_provisioning?carddata=${encodeURIComponent(code)}`;
const INSTALL_LINK_ANDROID = (code: string) => `https://esimsetup.android.com/esim_qrcode_provisioning?carddata=${encodeURIComponent(code)}`;

function activationPayload(order: any): any {
  if (order.fulfilment_mode === "esimgo" && order.activation_code) {
    return {
      simulated: false,
      iccid: order.iccid,
      activation_code: order.activation_code,           // LPA:1$<smdp>$<matchingId>
      matching_id: order.matching_id,
      smdp_address: order.smdp_address,
      install_ios: INSTALL_LINK_IOS(order.activation_code),
      install_android: INSTALL_LINK_ANDROID(order.activation_code),
      qr_note: "Scan with your camera, or paste the activation code in Settings → Add eSIM.",
    };
  }
  // Simulator orders carry the full simulated activation blob.
  return order.activation_details || {
    simulated: true,
    activation_code: order.activation_details?.activation_code || "",
    qr_note: order.activation_details?.qr_note || "Simulated eSIM",
  };
}

async function notify(userId: string, businessId: string | null, title: string, message: string, reference: string, actionType = "view_order"): Promise<void> {
  try {
    await createNotification({
      businessId: String(businessId || ""), userId: String(userId),
      type: "system", title, message,
      actionUrl: "/esim", actionType,
      metadata: { reference }, isActionable: true, expiresInHours: 720,
    });
  } catch { /* best effort */ }
}

async function findOrder(reference: string, userId?: string): Promise<any> {
  const params: any[] = [String(reference)];
  let sql = `SELECT * FROM esim_orders WHERE reference = $1 OR esim_go_reference = $1`;
  if (userId) { sql += ` AND user_id = $2`; params.push(userId); }
  const r = await query(`${sql} LIMIT 1`, params);
  return r.rows[0] ?? null;
}

/** Record a wallet refund row + flip the order status (shared by failures). */
async function refundPurchase(order: any, reason: string, providerResponse: any, refundedUsd?: number): Promise<void> {
  await creditWallet(order.wallet_id, Number(order.total));
  await insertTransaction({
    userId: order.user_id, businessId: order.business_id ?? null, walletId: order.wallet_id,
    reference: `${order.reference}-REFUND`, type: "credit", transactionType: "esim_refund",
    amount: Number(order.total), currency: order.currency || "NGN",
    description: `Refund — eSIM purchase failed (${reason})`,
  });
  await query(
    `UPDATE esim_orders SET status = 'refunded', failure_reason = $2, provider_response = $3::jsonb,
       refunded_at = CURRENT_TIMESTAMP, refunded_usd = $4, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
    [order.id, String(reason).slice(0, 500), JSON.stringify(providerResponse ?? null), refundedUsd ?? null],
  );
}

// ===========================================================================
// TRAVEL eSIM ROUTES
// ===========================================================================

/**
 * @openapi
 * /esim/countries:
 *   get:
 *     summary: Travel eSIM covered countries (eSIM Go catalogue)
 *     description: Distinct destination countries with their bundle counts and region, from the live eSIM Go catalogue (cached 15 min). Falls back to the simulator catalogue when no API key is configured.
 *     tags: [eSIM]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200:
 *         description: Country list with bundle counts
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean }
 *                 provider: { type: string, enum: [esimgo, simulated] }
 *                 countries:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       code: { type: string, example: AT }
 *                       name: { type: string, example: Austria }
 *                       region: { type: string, example: Europe }
 *                       bundles: { type: integer }
 *       503:
 *         description: Catalogue temporarily unavailable
 */

router.get("/countries", authenticateToken, async (_req, res) => {
  try {
    await ensureEsimTravelSchema();
    const { bundles, live } = await loadCatalogue();
    const counts = new Map<string, { code: string; name: string; region: string; bundles: number }>();
    for (const b of bundles) {
      for (const c of b.countries || []) {
        const code = String(c.iso || "").toUpperCase();
        if (!code) continue;
        const cur = counts.get(code) || { code, name: c.name, region: c.region || "", bundles: 0 };
        cur.bundles += 1;
        counts.set(code, cur);
      }
    }
    const countries = Array.from(counts.values()).sort((a, b) => a.name.localeCompare(b.name));
    return res.json({ success: true, provider: live ? "esimgo" : "simulated", countries });
  } catch (e: any) {
    console.error("[esim] countries error:", e?.message);
    return res.status(503).json({ success: false, error: "eSIM catalogue is temporarily unavailable — retry shortly." });
  }
});

/**
 * @openapi
 * /esim/plans:
 *   get:
 *     summary: Travel eSIM bundles priced in NGN
 *     description: |
 *       Every eSIM Go catalogue bundle converted to NGN (live USD→NGN FX rate
 *       + esim_price_markup_pct admin knob, default 10%). Filters: country
 *       (ISO-2), free-text q (name/description/country), group (bundle group),
 *       unlimited=1. `fee`/`total` mirror what /purchase will charge.
 *     tags: [eSIM]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: query
 *         name: country
 *         schema: { type: string, example: AT }
 *         description: ISO-2 destination filter
 *       - in: query
 *         name: q
 *         schema: { type: string }
 *         description: Free-text search across bundle name/description/country
 *       - in: query
 *         name: group
 *         schema: { type: string, example: Standard Fixed }
 *       - in: query
 *         name: unlimited
 *         schema: { type: string, enum: ["1"] }
 *     responses:
 *       200:
 *         description: NGN-priced package list + pricing metadata
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean }
 *                 provider: { type: string, enum: [esimgo, simulated] }
 *                 currency: { type: string, example: NGN }
 *                 fx_rate: { type: number, example: 1500 }
 *                 markup_pct: { type: number, example: 10 }
 *                 packages:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       code: { type: string, example: esim_1GB_7D_AT_V2 }
 *                       name: { type: string, example: "Austria 1GB (7D)" }
 *                       dataAmountMb: { type: integer, description: "-1 when unlimited" }
 *                       validityDays: { type: integer }
 *                       unlimited: { type: boolean }
 *                       price: { type: number, description: NGN }
 *                       price_usd: { type: number }
 *                       fee: { type: number, description: NGN }
 *                       total: { type: number, description: NGN price + fee }
 *                       currency: { type: string, example: NGN }
 *                       countryCode: { type: string }
 *                       countryName: { type: string }
 *                       region: { type: string }
 *                       imageUrl: { type: string }
 *                       group: { type: string }
 *                       speed: { type: array, items: { type: string } }
 *       503:
 *         description: Catalogue temporarily unavailable
 */

router.get("/plans", authenticateToken, async (req, res) => {
  try {
    await ensureEsimTravelSchema();
    const { bundles, live } = await loadCatalogue();
    const country = String(req.query.country || "").toUpperCase();
    const q = String(req.query.q || "").toLowerCase();
    const group = String(req.query.group || "");
    const unlimitedOnly = String(req.query.unlimited || "") === "1";
    const packages: TravelPackage[] = [];
    for (const b of bundles) {
      const country0 = primaryCountry(b);
      if (country && country0.iso !== country) continue;
      if (unlimitedOnly && !b.unlimited) continue;
      if (group && !(b.groups || []).includes(group)) continue;
      if (q && !(`${b.name} ${b.description} ${country0.name}`.toLowerCase().includes(q))) continue;
      packages.push(await toTravelPackage(b));
    }
    packages.sort((a, b) => (a.countryName === b.countryName ? a.price - b.price : a.countryName.localeCompare(b.countryName)));
    const { rate, provider } = await usdNgn();
    return res.json({
      success: true, provider: live ? "esimgo" : "simulated",
      currency: "NGN", fx_rate: rate, fx_provider: provider, markup_pct: await markupPct(),
      packages,
    });
  } catch (e: any) {
    console.error("[esim] plans error:", e?.message);
    return res.status(503).json({ success: false, error: "eSIM catalogue is temporarily unavailable — retry shortly." });
  }
});

/**
 * @openapi
 * /esim/plans/{code}:
 *   get:
 *     summary: Bundle detail incl. per-country networks
 *     tags: [eSIM]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: code
 *         required: true
 *         schema: { type: string }
 *         description: Bundle name from the catalogue (CASE SENSITIVE, e.g. esim_1GB_7D_AT_V2)
 *     responses:
 *       200:
 *         description: Full bundle with countryNetworks projection
 *       404:
 *         description: Bundle not found in the catalogue
 */

router.get("/plans/:code", authenticateToken, async (req, res) => {
  try {
    const { bundles, live } = await loadCatalogue();
    const bundle = bundles.find((b) => b.name === String(req.params.code));
    if (!bundle) return res.status(404).json({ success: false, error: "Bundle not found in the catalogue" });
    const pkg = await toTravelPackage(bundle);
    pkg.networks = (bundle.countryNetworks || []).map((cn: any) => ({
      country: cn.country?.name || "",
      networks: (cn.networks || []).map((n: any) => n.brandName || n.name).filter(Boolean),
    }));
    return res.json({ success: true, provider: live ? "esimgo" : "simulated", package: pkg });
  } catch (e: any) {
    console.error("[esim] plan detail error:", e?.message);
    return res.status(502).json({ success: false, error: esimGo.esimGoErr(e) || "Failed to load bundle" });
  }
});

/**
 * @openapi
 * /esim/purchase:
 *   post:
 *     summary: Buy a travel eSIM from an NGN wallet
 *     description: |
 *       Full purchase pipeline: KYC + transaction PIN + fraud gate → wallet
 *       debit → free provider validate → eSIM Go transaction (charges the
 *       platform's prepaid USD balance) → ICCID + SM-DP+ activation stored.
 *       Any provider failure refunds the wallet IN FULL and marks the order
 *       refunded. When the provider assigns no eSIM immediately the order
 *       stays `processing` and completes via webhook or admin resync.
 *     tags: [eSIM]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [package_code, wallet_id, pin]
 *             properties:
 *               package_code: { type: string, example: esim_1GB_7D_AT_V2 }
 *               wallet_id: { type: string, format: uuid }
 *               pin: { type: string, description: Transaction PIN }
 *               quantity: { type: integer, minimum: 1, maximum: 5, default: 1 }
 *     responses:
 *       201:
 *         description: eSIM purchased — order carries iccid + install payload
 *       202:
 *         description: Payment accepted, eSIM being prepared (pending assignment)
 *       400:
 *         description: Validation / balance / PIN errors
 *       403:
 *         description: Fraud rejection
 *       502:
 *         description: Provider failed — wallet refunded
 */

router.post("/purchase", authenticateToken, requirePersonalKyc(), checkSubscriptionStatus, async (req: AuthenticatedRequest, res) => {
  try {
    if (!(await assertPersonalService(res, "esim"))) return;
    await ensureEsimTravelSchema();
    const userId = req.user!.userId;
    const packageCode = String(req.body?.package_code || "").trim();
    const quantity = Math.max(1, Math.min(5, Number(req.body?.quantity || 1)));
    const pin = typeof req.body?.pin === "string" ? req.body.pin : undefined;
    if (!packageCode) return res.status(400).json({ success: false, error: "Choose an eSIM bundle" });

    const { bundles, live } = await loadCatalogue();
    const bundle = bundles.find((b) => b.name === packageCode);
    if (!bundle) return res.status(400).json({ success: false, error: "That bundle is no longer available — refresh the list" });

    const wallet = await getOwnedWallet(String(req.body?.wallet_id || ""), userId, req.user!.businessId ?? null);
    if (!wallet) return res.status(404).json({ success: false, error: "Wallet not found" });
    if (wallet.currency !== "NGN") return res.status(400).json({ success: false, error: "eSIM purchases are charged in NGN" });
    const pinCheck = await verifyTransactionPin(pin, { userId, businessId: req.user!.businessId ?? null, wallet });
    if (!pinCheck.ok) return res.status(400).json({ success: false, error: pinCheck.error, code: pinCheck.code });

    const pkg = await toTravelPackage(bundle);
    const price = Math.round(pkg.price * quantity * 100) / 100;
    const fee = Math.round((await calculateFee(price, "esim")) * 100) / 100;
    const total = Math.round((price + fee) * 100) / 100;

    // FRAUD GATE (outflow)
    const fraudResult = await evaluateOutflow({
      flow: "esim", userId, businessId: req.user!.businessId ?? null, walletId: wallet.id,
      amount: total, currency: "NGN",
      ip: (String(req.headers["x-forwarded-for"] || "")).split(",")[0]?.trim() || req.ip || null,
      userAgent: (req.headers["user-agent"] as string) || null,
      deviceId: (req.headers["x-device-id"] as string) || null,
      beneficiary: { accountName: `esim:${pkg.code}` },
      channel: `esim:${pkg.countryCode}`,
    });
    if (fraudResult.decision === "reject") {
      return res.status(403).json({ success: false, error: "This order was declined by our security system.", code: "FRAUD_REJECTED" });
    }
    if (fraudResult.decision === "hold") {
      return res.status(202).json({
        success: false, code: "FRAUD_HOLD",
        message: "Order received but held for a quick security review. Complete verification in the app to release it.",
        fraud: { decision: "hold", dueDiligenceId: fraudResult.dueDiligenceId },
      });
    }

    const reference = genRef("MF-ESM");
    if (!(await debitWallet(wallet.id, total))) {
      return res.status(400).json({ success: false, code: "INSUFFICIENT_BALANCE", error: `You need ₦${total.toLocaleString()} for this bundle` });
    }
    await insertTransaction({
      userId, businessId: wallet.business_id ?? null, walletId: wallet.id, reference,
      type: "debit", transactionType: "esim_order", amount: total, currency: "NGN",
      fee, description: `eSIM ${pkg.name}${quantity > 1 ? ` ×${quantity}` : ""}`,
    });
    await debitPlatformWallet(price, "NGN", `${reference}-VENDOR`, "eSIM vendor settlement (eSIM Go)", "esim");
    if (fee > 0) await creditRevenueWallet(fee, "NGN", reference, "eSIM convenience fee", "esim");

    const insertRes = await query(
      `INSERT INTO esim_orders
        (user_id, wallet_id, reference, provider, fulfilment_mode, package_code, package_name,
         country_code, country_name, data_amount_mb, validity_days, unlimited, kind,
         price, price_usd, fx_rate, fee, total, currency, bundle_group, status)
       VALUES ($1,$2,$3,'esimgo',$4,$5,$6,$7,$8,$9,$10,$11,'purchase',$12,$13,$14,$15,$16,'NGN',$17,'pending')
       RETURNING id`,
      [userId, wallet.id, reference, live ? "esimgo" : "simulated", bundle.name, pkg.name,
       pkg.countryCode, pkg.countryName, pkg.dataAmountMb, pkg.validityDays, pkg.unlimited,
       price, bundle.price, (await usdNgn()).rate, fee, total, pkg.group],
    );
    const orderId = insertRes.rows[0].id;
    const failOrder = { id: orderId, reference, wallet_id: wallet.id, user_id: userId, business_id: wallet.business_id, total, currency: "NGN" };

    // ---- LIVE: validate (free) → transaction (charges the eSIM Go balance)
    if (live) {
      try {
        const validation = await esimGo.orderValidate([{ item: bundle.name, quantity }]);
        if (validation?.valid === false) {
          await refundPurchase(failOrder, validation?.statusMessage || "Bundle unavailable at provider", validation);
          return res.status(502).json({ success: false, code: "PROVIDER_VALIDATION_FAILED", error: "The provider could not confirm this bundle — your wallet was refunded. Try another bundle or retry shortly." });
        }
      } catch (e: any) {
        await refundPurchase(failOrder, esimGo.esimGoErr(e), null);
        return res.status(502).json({ success: false, code: "PROVIDER_ERROR", error: `Provider rejected the order: ${esimGo.esimGoErr(e)}` });
      }

      try {
        const tx = await esimGo.orderTransaction([{ item: bundle.name, quantity }]);
        const assignment = esimGo.firstAssignment(tx);
        const code = assignment ? esimGo.activationCode(assignment.smdpAddress, assignment.matchingId) : "";
        await query(
          `UPDATE esim_orders SET status = CASE WHEN $2 THEN 'success' ELSE 'processing' END,
             iccid = $3, matching_id = $4, smdp_address = $5, activation_code = $6,
             esim_go_reference = $7, provider_response = $8::jsonb, provider_reference = $7,
             updated_at = CURRENT_TIMESTAMP
           WHERE id = $1`,
          [orderId, !!assignment, assignment?.iccid || null, assignment?.matchingId || null,
           assignment?.smdpAddress || null, code || null, tx?.orderReference || null, JSON.stringify(tx ?? null)],
        );
        if (assignment) {
          await notify(userId, wallet.business_id, "Your eSIM is ready", `${pkg.name} — open the eSIM screen to install it.`, reference);
          return res.status(201).json({
            success: true, message: "eSIM purchased — install it from the order screen.",
            order: orderView(await findOrder(reference, userId)),
          });
        }
        // Paid but no eSIM assigned yet → webhook / admin resync completes it.
        return res.status(202).json({
          success: true, pending: true, message: "Payment accepted — your eSIM is being prepared.",
          order: orderView(await findOrder(reference, userId)),
        });
      } catch (e: any) {
        const err = esimGo.esimGoErr(e);
        await refundPurchase(failOrder, err, null);
        return res.status(502).json({ success: false, code: "PROVIDER_ERROR", error: `Purchase failed and was refunded: ${err}` });
      }
    }

    // ---- SIMULATOR: instantly fulfilled with a clearly-labelled activation
    const sim = simulateTransaction(reference);
    const assignment = esimGo.firstAssignment(sim);
    const simCode = `LPA:1$${assignment!.smdpAddress}$${assignment!.matchingId}`;
    await query(
      `UPDATE esim_orders SET status = 'success', fulfilment_mode = 'simulated',
         iccid = $2, matching_id = $3, smdp_address = $4, activation_code = $5,
         provider_reference = $6, provider_response = $7::jsonb,
         activation_details = $8::jsonb, updated_at = CURRENT_TIMESTAMP
       WHERE id = $1`,
      [orderId, assignment!.iccid, assignment!.matchingId, assignment!.smdpAddress, simCode,
       sim.orderReference, JSON.stringify(sim),
       JSON.stringify({ simulated: true, activation_code: simCode, qr_note: "Simulated eSIM — configure ESIM_GO_API_KEY to go live" })],
    );
    await notify(userId, wallet.business_id, "Your eSIM is ready", `${pkg.name} (simulated) — install it from the eSIM screen.`, reference);
    return res.status(201).json({
      success: true, message: "Simulated eSIM purchased — install it from the order screen.",
      order: orderView(await findOrder(reference, userId)),
    });
  } catch (e: any) {
    console.error("[esim] purchase error:", e?.message);
    return res.status(500).json({ success: false, error: "Could not complete the eSIM purchase" });
  }
});

/**
 * @openapi
 * /esim/orders:
 *   get:
 *     summary: My eSIM orders (purchase + top-up, usage summary)
 *     tags: [eSIM]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200:
 *         description: Latest 100 orders, newest first
 */

router.get("/orders", authenticateToken, checkSubscriptionStatus, async (req: AuthenticatedRequest, res) => {
  try {
    await ensureEsimTravelSchema();
    const r = await query(
      `SELECT * FROM esim_orders WHERE user_id = $1 ORDER BY created_at DESC LIMIT 100`,
      [req.user!.userId],
    );
    return res.json({ success: true, orders: r.rows.map(orderView) });
  } catch (e: any) {
    console.error("[esim] orders error:", e?.message);
    return res.status(500).json({ success: false, error: "Could not load eSIM orders" });
  }
});

/**
 * @openapi
 * /esim/orders/{reference}:
 *   get:
 *     summary: eSIM order detail (optional live usage refresh)
 *     description: |
 *       `?refresh=1` pulls live bundle usage (remaining MB, percent left) from
 *       eSIM Go for live orders with an ICCID and persists the snapshot.
 *       Without refresh the last stored snapshot (or webhook update) is served.
 *     tags: [eSIM]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: reference
 *         required: true
 *         schema: { type: string }
 *       - in: query
 *         name: refresh
 *         schema: { type: string, enum: ["1"] }
 *     responses:
 *       200:
 *         description: Order projection incl. install payload + usage
 *       404:
 *         description: Order not found
 */

router.get("/orders/:reference", authenticateToken, checkSubscriptionStatus, async (req: AuthenticatedRequest, res) => {
  try {
    await ensureEsimTravelSchema();
    const order = await findOrder(String(req.params.reference), req.user!.userId);
    if (!order) return res.status(404).json({ success: false, error: "Order not found" });
    if (String(req.query.refresh || "") === "1" && order.iccid && order.fulfilment_mode === "esimgo") {
      try {
        const detail = await esimGo.getEsim(String(order.iccid));
        const usage = extractUsage(detail);
        await query(
          `UPDATE esim_orders SET esim_status = $2, last_usage = $3::jsonb, usage_updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
          [order.id, usage.status, JSON.stringify(usage)],
        );
        return res.json({ success: true, order: orderView(await findOrder(String(req.params.reference), req.user!.userId)) });
      } catch (e: any) {
        // Serve the stored snapshot when the provider call fails.
        console.warn("[esim] usage refresh failed:", esimGo.esimGoErr(e));
      }
    }
    return res.json({ success: true, order: orderView(order) });
  } catch (e: any) {
    console.error("[esim] order detail error:", e?.message);
    return res.status(500).json({ success: false, error: "Could not load the order" });
  }
});

/**
 * @openapi
 * /esim/orders/{reference}/install:
 *   get:
 *     summary: eSIM install payload (LPA activation code + deep links)
 *     description: |
 *       Returns the `LPA:1$<smdp>$<matchingId>` activation code, the ICCID,
 *       and one-tap install deep links for iOS/Android. QR renders client-side
 *       from the activation code; live orders can also fetch a provider QR via
 *       /orders/{reference}/qr.
 *     tags: [eSIM]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: reference
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Install payload
 *       400:
 *         description: eSIM not ready yet
 *       404:
 *         description: Order not found
 */

router.get("/orders/:reference/install", authenticateToken, checkSubscriptionStatus, async (req: AuthenticatedRequest, res) => {
  try {
    await ensureEsimTravelSchema();
    const order = await findOrder(String(req.params.reference), req.user!.userId);
    if (!order) return res.status(404).json({ success: false, error: "Order not found" });
    if (order.status !== "success") return res.status(400).json({ success: false, error: "This eSIM is not ready yet" });
    return res.json({ success: true, install: activationPayload(order) });
  } catch (e: any) {
    return res.status(500).json({ success: false, error: "Could not load install details" });
  }
});

/**
 * @openapi
 * /esim/orders/{reference}/qr:
 *   get:
 *     summary: Provider QR code PNG (live orders)
 *     description: Proxies the eSIM Go QR endpoint (orderReference / applyReference). Simulated orders answer 400 with the activation code instead.
 *     tags: [eSIM]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: reference
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: image/png QR code
 *       400:
 *         description: Simulated order — render the activation code client-side
 *       502:
 *         description: QR unavailable from the provider
 */

router.get("/orders/:reference/qr", authenticateToken, checkSubscriptionStatus, async (req: AuthenticatedRequest, res) => {
  try {
    await ensureEsimTravelSchema();
    const order = await findOrder(String(req.params.reference), req.user!.userId);
    if (!order) return res.status(404).json({ success: false, error: "Order not found" });
    if (order.fulfilment_mode !== "esimgo") {
      return res.status(400).json({ success: false, error: "Simulated eSIMs have no provider QR — render the activation code client-side", activation_code: order.activation_code });
    }
    const ref = order.apply_reference || order.esim_go_reference || order.reference;
    const { data } = await (await import("axios")).default.get(
      `${process.env.ESIM_GO_BASE_URL || "https://api.esim-go.com/v2.5"}/esims/qr/${encodeURIComponent(ref)}`,
      { headers: { "X-API-Key": (process.env.ESIM_GO_API_KEY || "").trim() }, responseType: "arraybuffer", timeout: 30_000 },
    );
    res.setHeader("Content-Type", "image/png");
    return res.send(Buffer.from(data));
  } catch (e: any) {
    return res.status(502).json({ success: false, error: esimGo.esimGoErr(e) || "QR unavailable — use the activation code instead" });
  }
});

/**
 * @openapi
 * /esim/orders/{reference}/topup:
 *   post:
 *     summary: Add a new bundle to an EXISTING eSIM
 *     description: |
 *       Charges the NGN wallet and applies the chosen bundle to the same
 *       ICCID via eSIM Go /esims/apply (allowReassign=false so incompatible
 *       bundles fail safely). Provider failure refunds the wallet in full.
 *       Creates a linked order row with kind="topup".
 *     tags: [eSIM]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: reference
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [bundle_code, wallet_id, pin]
 *             properties:
 *               bundle_code: { type: string, example: esim_1GB_7D_AT_V2 }
 *               wallet_id: { type: string, format: uuid }
 *               pin: { type: string }
 *     responses:
 *       201:
 *         description: Top-up applied
 *       400:
 *         description: Only active eSIMs can be topped up / balance / PIN errors
 *       502:
 *         description: Apply failed — wallet refunded
 */

router.post("/orders/:reference/topup", authenticateToken, requirePersonalKyc(), checkSubscriptionStatus, async (req: AuthenticatedRequest, res) => {
  try {
    if (!(await assertPersonalService(res, "esim"))) return;
    await ensureEsimTravelSchema();
    const userId = req.user!.userId;
    const order = await findOrder(String(req.params.reference), userId);
    if (!order) return res.status(404).json({ success: false, error: "Order not found" });
    if (order.status !== "success" || !order.iccid) return res.status(400).json({ success: false, error: "Only an active eSIM can be topped up" });

    const bundleCode = String(req.body?.bundle_code || "").trim();
    const pin = typeof req.body?.pin === "string" ? req.body.pin : undefined;
    const { bundles, live } = await loadCatalogue();
    const bundle = bundles.find((b) => b.name === bundleCode);
    if (!bundle) return res.status(400).json({ success: false, error: "That bundle is no longer available — refresh the list" });

    const wallet = await getOwnedWallet(String(req.body?.wallet_id || ""), userId, req.user!.businessId ?? null);
    if (!wallet) return res.status(404).json({ success: false, error: "Wallet not found" });
    if (wallet.currency !== "NGN") return res.status(400).json({ success: false, error: "eSIM purchases are charged in NGN" });
    const pinCheck = await verifyTransactionPin(pin, { userId, businessId: req.user!.businessId ?? null, wallet });
    if (!pinCheck.ok) return res.status(400).json({ success: false, error: pinCheck.error, code: pinCheck.code });

    const pkg = await toTravelPackage(bundle);
    const fee = Math.round((await calculateFee(pkg.price, "esim")) * 100) / 100;
    const total = Math.round((pkg.price + fee) * 100) / 100;
    const reference = genRef("MF-EST");

    if (!(await debitWallet(wallet.id, total))) {
      return res.status(400).json({ success: false, code: "INSUFFICIENT_BALANCE", error: `You need ₦${total.toLocaleString()} for this top-up` });
    }
    await insertTransaction({
      userId, businessId: wallet.business_id ?? null, walletId: wallet.id, reference,
      type: "debit", transactionType: "esim_topup", amount: total, currency: "NGN",
      fee, description: `eSIM top-up — ${pkg.name}`,
    });
    await debitPlatformWallet(pkg.price, "NGN", `${reference}-VENDOR`, "eSIM top-up vendor settlement (eSIM Go)", "esim");
    if (fee > 0) await creditRevenueWallet(fee, "NGN", reference, "eSIM convenience fee", "esim");

    const insertRes = await query(
      `INSERT INTO esim_orders
        (user_id, wallet_id, reference, provider, fulfilment_mode, package_code, package_name,
         country_code, country_name, data_amount_mb, validity_days, unlimited, kind, parent_reference,
         iccid, price, price_usd, fx_rate, fee, total, currency, bundle_group, status)
       VALUES ($1,$2,$3,'esimgo',$4,$5,$6,$7,$8,$9,$10,$11,'topup',$12,$13,$14,$15,$16,$17,$18,$19,'NGN',$20,'pending')
       RETURNING id`,
      [userId, wallet.id, reference, live ? "esimgo" : "simulated", bundle.name, pkg.name, pkg.countryCode, pkg.countryName,
       pkg.dataAmountMb, pkg.validityDays, pkg.unlimited, order.reference, order.iccid,
       pkg.price, bundle.price, (await usdNgn()).rate, fee, total, pkg.group],
    );
    const failOrder = { id: insertRes.rows[0].id, reference, wallet_id: wallet.id, user_id: userId, business_id: wallet.business_id, total, currency: "NGN" };

    if (live) {
      // Compatibility is enforced by the provider (allowReassign=false): an
      // incompatible bundle fails the apply and the wallet is refunded.
      try {
        const apply = await esimGo.applyBundle({ iccid: String(order.iccid), name: bundle.name, allowReassign: false });
        const applyRef = String(apply?.applyReference || "");
        await query(
          `UPDATE esim_orders SET status = 'success', apply_reference = $2, provider_reference = $2,
             provider_response = $3::jsonb, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
          [insertRes.rows[0].id, applyRef, JSON.stringify(apply ?? null)],
        );
        await notify(userId, wallet.business_id, "Top-up applied", `${pkg.name} was added to your eSIM.`, reference);
        return res.status(201).json({ success: true, message: "Top-up applied to your eSIM.", order: orderView(await findOrder(reference, userId)) });
      } catch (e: any) {
        await refundPurchase(failOrder, esimGo.esimGoErr(e), null);
        return res.status(502).json({ success: false, error: `Top-up failed and was refunded: ${esimGo.esimGoErr(e)}` });
      }
    }

    // SIMULATOR top-up — same bookkeeping, instant success.
    await query(
      `UPDATE esim_orders SET status = 'success', apply_reference = $2, provider_reference = $2,
         updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
      [insertRes.rows[0].id, `SIM-APPLY-${reference}`],
    );
    await notify(userId, wallet.business_id, "Top-up applied", `${pkg.name} (simulated) was added to your eSIM.`, reference);
    return res.status(201).json({ success: true, message: "Top-up applied to your eSIM.", order: orderView(await findOrder(reference, userId)) });
  } catch (e: any) {
    console.error("[esim] topup error:", e?.message);
    return res.status(500).json({ success: false, error: "Could not complete the top-up" });
  }
});

/**
 * @openapi
 * /esim/orders/{reference}/suspend:
 *   post:
 *     summary: Suspend or unsuspend the eSIM profile
 *     tags: [eSIM]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: reference
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               suspend: { type: boolean, default: true }
 *     responses:
 *       200:
 *         description: New suspension state
 *       400:
 *         description: Simulated orders don't support suspension
 *       502:
 *         description: Provider call failed
 */

router.post("/orders/:reference/suspend", authenticateToken, checkSubscriptionStatus, async (req: AuthenticatedRequest, res) => {
  try {
    await ensureEsimTravelSchema();
    const order = await findOrder(String(req.params.reference), req.user!.userId);
    if (!order) return res.status(404).json({ success: false, error: "Order not found" });
    if (order.fulfilment_mode !== "esimgo" || !order.iccid) return res.status(400).json({ success: false, error: "Only live eSIMs support suspension" });
    const suspend = !(String(req.body?.suspend ?? "true") === "false");
    await esimGo.setEsimSuspension(String(order.iccid), suspend);
    await query(`UPDATE esim_orders SET suspended = $2, esim_status = $3, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
      [order.id, suspend, suspend ? "SUSPENDED" : "ACTIVE"]);
    return res.json({ success: true, suspended: suspend });
  } catch (e: any) {
    return res.status(502).json({ success: false, error: esimGo.esimGoErr(e) || "Suspension failed" });
  }
});

/** Frontend projection of an esim_orders row. */
function orderView(o: any): any {
  if (!o) return null;
  const usage = o.last_usage && typeof o.last_usage === "object" ? o.last_usage : null;
  return {
    id: o.id,
    reference: o.reference,
    provider_reference: o.provider_reference || o.esim_go_reference || null,
    kind: o.kind || "purchase",
    parent_reference: o.parent_reference || null,
    provider: o.provider,
    fulfilment_mode: o.fulfilment_mode,
    package_code: o.package_code,
    package_name: o.package_name,
    country_code: o.country_code,
    country_name: o.country_name,
    bundle_group: o.bundle_group || null,
    data_amount_mb: o.data_amount_mb,
    validity_days: o.validity_days,
    unlimited: o.unlimited,
    price: Number(o.price || 0),
    price_usd: o.price_usd !== null && o.price_usd !== undefined ? Number(o.price_usd) : null,
    fee: Number(o.fee || 0),
    total: Number(o.total || 0),
    currency: o.currency,
    status: o.status,
    esim_status: o.esim_status || null,
    suspended: !!o.suspended,
    iccid: o.iccid || null,
    activation_details: o.activation_details,
    install: o.status === "success" ? activationPayload(o) : null,
    usage: usage ? {
      status: usage.status ?? null,
      bundles: usage.bundles || [],
      updated_at: o.usage_updated_at || null,
    } : null,
    failure_reason: o.failure_reason || null,
    created_at: o.created_at,
  };
}

// ===========================================================================
// LEGACY — Flutterwave NG phone-number data top-up (previously owned /esim/*).
// Kept under /data/* so existing clients keep working while travel eSIM
// (eSIM Go) owns the top-level paths.
// ===========================================================================

const DATA_COUNTRIES = [{ code: "NG", name: "Nigeria" }];

function parseMb(name: string): number {
  const gb = name.match(/([\d.]+)\s*gb/i);
  if (gb) return Math.round(parseFloat(gb[1]) * 1024);
  const mb = name.match(/([\d.]+)\s*mb/i);
  if (mb) return Math.round(parseFloat(mb[1]));
  return 0;
}

function parseValidity(name: string): number {
  const days = name.match(/(\d+)\s*day/i);
  if (days) return parseInt(days[1], 10);
  const weeks = name.match(/(\d+)\s*week/i);
  if (weeks) return parseInt(weeks[1], 10) * 7;
  const months = name.match(/(\d+)\s*month/i);
  if (months) return parseInt(months[1], 10) * 30;
  return 30;
}

async function loadDataPlans(country = "NG"): Promise<any[]> {
  const items = await getBillCategories(country);
  const plans: any[] = [];
  for (const it of items) {
    const label = `${it.biller_name} ${it.short_name}`.toLowerCase();
    const isData = /\d+\s*(gb|mb)|data|sme|gifting/.test(label);
    if (!isData || it.is_amount_fixed !== true || !(Number(it.amount) > 0)) continue;
    plans.push({
      code: String(it.item_code),
      providerCode: String(it.biller_code),
      name: (it.short_name || it.biller_name || "Data bundle").trim(),
      dataAmountMb: parseMb(`${it.short_name} ${it.biller_name}`),
      validityDays: parseValidity(it.short_name),
      price: Number(it.amount),
      countryCode: "NG",
      countryName: "Nigeria",
    });
  }
  return plans;
}

/**
 * @openapi
 * /esim/data/countries:
 *   get:
 *     summary: "[Legacy] NG phone-number data top-up — covered countries"
 *     description: Legacy Flutterwave data-bundle top-up surface (previously owned /esim/*). Travel eSIM now owns the top-level paths.
 *     tags: [eSIM Legacy Data]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200:
 *         description: Country list
 */

router.get("/data/countries", authenticateToken, async (_req, res) => {
  res.json({ success: true, countries: DATA_COUNTRIES });
});

/**
 * @openapi
 * /esim/data/plans:
 *   get:
 *     summary: "[Legacy] NG phone-number data bundles (Flutterwave live catalog)"
 *     tags: [eSIM Legacy Data]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: query
 *         name: country
 *         schema: { type: string, default: NG }
 *     responses:
 *       200:
 *         description: Data package list
 *       503:
 *         description: Catalogue temporarily unavailable
 */

router.get("/data/plans", authenticateToken, async (req, res) => {
  try {
    const country = String(req.query.country || "NG").toUpperCase();
    if (!DATA_COUNTRIES.some((c) => c.code === country)) {
      return res.json({ success: true, packages: [] });
    }
    const plans = await loadDataPlans(country);
    res.json({ success: true, packages: plans });
  } catch (e: any) {
    console.error("esim data plans error:", e?.message);
    res.status(503).json({ success: false, error: "Data catalogue is temporarily unavailable — retry shortly." });
  }
});

/**
 * @openapi
 * /esim/data/purchase:
 *   post:
 *     summary: "[Legacy] Buy an NG data bundle for a phone number"
 *     description: Direct-to-carrier data top-up via Flutterwave bills (customer_ref required, NG format 0XXXXXXXXXX). Failure refunds the wallet.
 *     tags: [eSIM Legacy Data]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [package_code, wallet_id, pin, customer_ref]
 *             properties:
 *               package_code: { type: string }
 *               wallet_id: { type: string, format: uuid }
 *               pin: { type: string }
 *               customer_ref: { type: string, example: "08031234567" }
 *     responses:
 *       201:
 *         description: Data delivered
 *       400:
 *         description: Validation / balance / PIN errors
 *       502:
 *         description: Purchase failed and was refunded
 */

router.post("/data/purchase", authenticateToken, requirePersonalKyc(), checkSubscriptionStatus, async (req: AuthenticatedRequest, res) => {
  try {
    if (!(await assertPersonalService(res, "esim"))) return;
    await ensureEsimTravelSchema();
    const userId = req.user!.userId;
    const packageCode = String(req.body?.package_code || "");
    const pin = typeof req.body?.pin === "string" ? req.body.pin : undefined;
    const customerRef = String(req.body?.customer_ref || "").trim() || null;
    if (!packageCode) return res.status(400).json({ success: false, error: "Choose a data package" });
    if (!customerRef || !/^0[789][01]\d{8}$/.test(customerRef)) {
      return res.status(400).json({ success: false, error: "Enter the phone number to receive the data" });
    }

    const plans = await loadDataPlans("NG");
    const plan = plans.find((p) => p.code === packageCode);
    if (!plan) return res.status(400).json({ success: false, error: "That package is no longer available — refresh the list" });

    const wallet = await getOwnedWallet(String(req.body?.wallet_id || ""), userId, req.user!.businessId ?? null);
    if (!wallet) return res.status(404).json({ success: false, error: "Wallet not found" });
    if (wallet.currency !== "NGN") return res.status(400).json({ success: false, error: "Data purchases are charged in NGN" });
    const pinCheck = await verifyTransactionPin(pin, { userId, businessId: req.user!.businessId ?? null, wallet });
    if (!pinCheck.ok) return res.status(400).json({ success: false, error: pinCheck.error, code: pinCheck.code });

    const fee = await calculateFee(plan.price, "bill");
    const total = Math.round((plan.price + fee) * 100) / 100;
    if (Number(wallet.balance) < total) {
      return res.status(400).json({ success: false, code: "INSUFFICIENT_BALANCE", error: `You need ₦${total.toLocaleString()} for this bundle` });
    }
    const reference = genRef("MF-ESD");
    if (!(await debitWallet(wallet.id, total))) {
      return res.status(400).json({ success: false, code: "INSUFFICIENT_BALANCE", error: "Insufficient wallet balance" });
    }
    await insertTransaction({
      userId, businessId: wallet.business_id, walletId: wallet.id, reference,
      type: "debit", transactionType: "esim_order", amount: total, currency: "NGN",
      fee, description: `Data bundle — ${plan.name} (${customerRef})`,
    });
    await debitPlatformWallet(plan.price, "NGN", `${reference}-VENDOR`, "Data bundle vendor settlement", "esim");
    if (fee > 0) await creditRevenueWallet(fee, "NGN", reference, "Data bundle convenience fee", "esim");

    const dbInsert = await query(
      `INSERT INTO esim_orders
        (user_id, wallet_id, reference, provider, fulfilment_mode, package_code, package_name, country_code, country_name,
         data_amount_mb, validity_days, customer_ref, price, total, fee, currency, status)
       VALUES ($1,$2,$3,'flutterwave','flutterwave',$4,$5,'NG','Nigeria',$6,$7,$8,$9,$10,$11,'NGN','pending') RETURNING id`,
      [userId, wallet.id, reference, plan.code, plan.name, plan.dataAmountMb, plan.validityDays, customerRef, plan.price, total, fee],
    );

    const result = await payBill({ reference, customer: customerRef, amount: plan.price, type: plan.providerCode });
    if (result.ok) {
      await query(
        `UPDATE esim_orders SET status = 'success', provider_reference = $2, provider_response = $3::jsonb,
         activation_details = $4::jsonb WHERE id = $1`,
        [dbInsert.rows[0].id, result.provider_reference || null, JSON.stringify(result.raw),
         JSON.stringify({
           activation_code: `Data bundle ${plan.name} sent to ${customerRef}`,
           qr_note: `No QR needed — the bundle is live on ${customerRef}.`,
           simulated: false,
         })],
      );
      createNotification({
        businessId: "", userId, type: "debit", title: "Data delivered",
        message: `${plan.name} is now active on ${customerRef}.`,
      }).catch(() => {});
      const fresh = await query(`SELECT * FROM esim_orders WHERE id = $1`, [dbInsert.rows[0].id]);
      const o = fresh.rows[0];
      return res.status(201).json({
        success: true,
        message: "Data delivered — the bundle is live.",
        order: {
          id: o.id, reference: o.provider_reference || o.reference, country_name: o.country_name,
          package_name: o.package_name, data_amount_mb: o.data_amount_mb, validity_days: o.validity_days,
          total: Number(o.total), status: o.status, activation_details: o.activation_details,
          created_at: o.created_at,
        },
      });
    }
    // Failed → refund
    await creditWallet(wallet.id, total);
    await insertTransaction({
      userId, businessId: wallet.business_id, walletId: wallet.id, reference: `${reference}-REFUND`,
      type: "credit", transactionType: "esim_refund", amount: total, currency: "NGN",
      description: "Refund — data bundle purchase failed",
    });
    await query(
      `UPDATE esim_orders SET status = 'failed', failure_reason = $2, refunded_at = CURRENT_TIMESTAMP, provider_response = $3::jsonb WHERE id = $1`,
      [dbInsert.rows[0].id, result.error || "Fulfilment failed", JSON.stringify(result.raw || null)],
    );
    return res.status(502).json({ success: false, error: result.error || "The data purchase failed and was refunded." });
  } catch (e: any) {
    console.error("esim data purchase error:", e?.message);
    res.status(500).json({ success: false, error: "Could not complete the purchase" });
  }
});

export default router;
