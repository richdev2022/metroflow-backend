import express from "express";
import { query, pool } from "../../../db";
import { AuthenticatedRequest, authenticateToken, checkSubscriptionStatus } from "../../../middleware/auth";
import {
  getOwnedWallet, debitWallet, creditWallet, insertTransaction,
  assertPersonalService, genRef, requirePersonalKyc, verifyTransactionPin,
} from "../personal-utils";
import { calculateFee, creditRevenueWallet } from "../../../services/fees";
import * as prestmit from "../../../services/prestmit";
import * as sogo from "../../../services/sogo";
import { userSafeErr } from "../user-safe-errors";
import { getActiveProvider } from "../provider-routing";
import {
  resolveBuyRoute,
  resolveSellRoute,
  quoteBuyOn,
  getSellRateTable,
  getRoutingConfig,
  getProviderHealth,
  noteProviderOutcome,
  deskAwareActiveProvider,
} from "../giftcard-routing";
import { upload } from "../../../middleware/upload";
import { createNotification } from "../../../services/notifications";

// ---------------------------------------------------------------------------
// Catalog TTL cache — screen-open latency.
//
// Measured live (prod, 2026-12-21): GET /giftcards/sell/catalog costs 2.0-2.4s
// PER REQUEST because it round-trips the provider (catalog + rates) on every
// hit with zero caching, and every mobile/web screen open awaits it. Provider
// card lists and rates barely move minute-to-minute, so the standard fix is a
// short in-process TTL cache of the provider payload: the first caller pays
// the provider round-trip, everyone else in the TTL window gets ~10ms, and on
// a provider outage the last-known-good payload is served STALE instead of a
// 502. Volatile knobs (sell fee percent) stay OUTSIDE the cache and are
// re-applied per request.
// ---------------------------------------------------------------------------
type CatalogCacheEntry = { at: number; ttl: number; fresh: any; stale: any };
const catalogCaches = new Map<string, CatalogCacheEntry>();

async function cachedCatalog<T>(
  key: string,
  ttlMs: number,
  producer: () => Promise<T>,
): Promise<{ value: T; stale: boolean }> {
  const hit = catalogCaches.get(key);
  if (hit && Date.now() - hit.at < hit.ttl) return { value: hit.fresh as T, stale: false };
  try {
    const value = await producer();
    catalogCaches.set(key, { at: Date.now(), ttl: ttlMs, fresh: value, stale: value });
    return { value, stale: false };
  } catch (e) {
    // Provider down — serve the last-known-good payload rather than failing.
    if (hit?.stale != null) {
      console.warn(`[giftcards] ${key} producer failed (${e?.message}) — serving stale cache from ${new Date(hit.at).toISOString()}`);
      return { value: hit.stale as T, stale: true };
    }
    throw e;
  }
}

/** Test/ops hook: drop every catalog cache entry (specs mock the provider
 *  modules per test — a shared TTL cache would leak payloads across cases). */
export function resetCatalogCaches(): void {
  catalogCaches.clear();
}
import { sendGiftcardBuyEmail, sendGiftcardSellEmail } from "../../../services/giftcard-emails";
import { maybeApplyRoundUp } from "./roundup";

/**
 * GIFT CARDS — REAL Prestmit integration (buy + sell, no simulation).
 * Mounted at /giftcards.
 *
 *   GET  /giftcards/status                        → provider configured?
 *   GET  /giftcards/sell/catalog                  → Prestmit sellable catalog + rates + logos
 *   GET  /giftcards/sell/categories               → brand categories (lookup)
 *   GET  /giftcards/sell/subcategories            → card variants w/ rates (lookup)
 *   GET  /giftcards/sell/countries                → country filters (flags/currencies)
 *   GET  /giftcards/sell/payout-methods           → NAIRA/CEDIS/BITCOINS payout info
 *   GET  /giftcards/sell/history                  → my sell trades
 *   POST /giftcards/sell            (multipart)   → REAL sell trade → Prestmit review
 *   POST /giftcards/sell/:reference/sync          → poll Prestmit; settle or reject
 *   GET  /giftcards/buy/catalog                   → buyable catalog (search + region/currency/category/status filters + sort + pagination; each card carries an availability label probed via check-availability)
 *   POST /giftcards/buy/check-availability        → stock check for one SKU+amount+quantity (Prestmit check-availability passthrough)
 *   GET  /giftcards/buy/currencies                → currency filter for the catalog
 *   POST /giftcards/buy/calculate                 → payment calc + stock check
 *   POST /giftcards/buy                           → REAL purchase (debits wallet)
 *   GET  /giftcards/buy/history                   → my purchases
 *   GET  /giftcards/buy/:reference/codes          → card codes after fulfilment
 *
 * Money:
 *   SELL: no upfront charge. When Prestmit approves the trade (webhook or
 *         sync), the user's NGN wallet is credited the payout MINUS our
 *         sell fee percent (admin-configurable); the fee lands in revenue.
 *   BUY:  wallet is debited (Prestmit total + our service fee) before the
 *         Prestmit order; failures auto-refund.
 *
 * NOTE (buy): Prestmit requires the PARTNER ACCOUNT 4-digit PIN — configured
 * via PRESTMIT_ACCOUNT_PIN in the server env.
 */

const router = express.Router();

/**
 * PROVIDER ROUTING — giftcards: "sogo" (default) | "prestmit" | "simulator".
 * Every endpoint below dispatches on this; the frontend contract is stable
 * across providers. Sogo catalog entries use string ids (slug / product_id),
 * Prestmit entries keep numeric ids — `giftcard_id` / `giftCardSKU` are
 * passed through opaquely and validated per active provider.
 */
async function activeGiftcardProvider() {
  return getActiveProvider("giftcards");
}


// ---------------------------------------------------------------------------
// Schema (idempotent)
// ---------------------------------------------------------------------------
export async function ensureGiftcardRoutesSchema(): Promise<void> {
  await query(`
    CREATE TABLE IF NOT EXISTS giftcard_sell_trades (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      business_id VARCHAR(255),
      user_id UUID NOT NULL,
      wallet_id UUID,
      reference VARCHAR(80) UNIQUE NOT NULL,
      provider_reference VARCHAR(80),
      giftcard_id VARCHAR(40),
      giftcard_name VARCHAR(200),
      amount DECIMAL(15,2) NOT NULL,
      rate DECIMAL(12,4),
      payout_amount DECIMAL(15,2) DEFAULT 0,
      payout_method VARCHAR(20) DEFAULT 'NAIRA',
      currency VARCHAR(3) DEFAULT 'NGN',
      status VARCHAR(24) DEFAULT 'pending',
      comments TEXT,
      attachments JSONB,
      rejection_reason TEXT,
      credited_at TIMESTAMP,
      provider_response JSONB,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await query(`
    CREATE TABLE IF NOT EXISTS giftcard_buy_orders (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      business_id VARCHAR(255),
      user_id UUID NOT NULL,
      wallet_id UUID,
      reference VARCHAR(80) UNIQUE NOT NULL,
      provider_reference VARCHAR(120),
      giftcard_sku VARCHAR(120),
      giftcard_name VARCHAR(200),
      quantity INTEGER DEFAULT 1,
      card_price DECIMAL(15,2),
      fee DECIMAL(15,2) DEFAULT 0,
      total_charged DECIMAL(15,2),
      currency VARCHAR(3) DEFAULT 'NGN',
      payment_method VARCHAR(20) DEFAULT 'NAIRA',
      status VARCHAR(24) DEFAULT 'pending',
      card_codes JSONB,
      failure_reason TEXT,
      refunded_at TIMESTAMP,
      provider_response JSONB,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  // Provider column (sogo | prestmit) — idempotent backfill for rows created
  // before routing existed.
  await query(`ALTER TABLE giftcard_sell_trades ADD COLUMN IF NOT EXISTS provider VARCHAR(20)`);
  await query(`ALTER TABLE giftcard_buy_orders ADD COLUMN IF NOT EXISTS provider VARCHAR(20)`);
  await query(`UPDATE giftcard_sell_trades SET provider = 'prestmit' WHERE provider IS NULL`);
  await query(`UPDATE giftcard_buy_orders SET provider = 'prestmit' WHERE provider IS NULL`);
  // settled_at was referenced by live UPDATE statements but never declared —
  // every Sogo buy completion / cron sweep failed with "column does not exist".
  await query(`ALTER TABLE giftcard_buy_orders ADD COLUMN IF NOT EXISTS settled_at TIMESTAMP`);
}

async function ensureSchema() {
  await ensureGiftcardRoutesSchema();
}

const uploadCardMedia = upload.array("attachments", 10);

// Our margin on sell payouts / buy orders — admin-editable via the Personal
// Products console (settings giftcard_sell_fee_percent / giftcard_buy_fee_percent).
const SELL_FEE_PERCENT_FALLBACK = 5;
const BUY_FEE_PERCENT_FALLBACK = 5;
async function sellFeePercent(): Promise<number> {
  const { getPercent } = await import("../flags");
  return getPercent("giftcard_sell_fee_percent", SELL_FEE_PERCENT_FALLBACK);
}
async function buyFeePercent(): Promise<number> {
  const { getPercent } = await import("../flags");
  return getPercent("giftcard_buy_fee_percent", BUY_FEE_PERCENT_FALLBACK);
}

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------
router.get("/status", authenticateToken, async (_req: AuthenticatedRequest, res) => {
  const provider = await activeGiftcardProvider();
  // Desk-aware effective providers per direction — the coarse `provider`
  // above is kept for backward compatibility; the desk pins a direction to a
  // specific provider in MANUAL mode and that is what the user side sees.
  const buy_provider = await deskAwareActiveProvider("buy");
  const sell_provider = await deskAwareActiveProvider("sell");
  res.json({
    success: true,
    data: {
      provider,
      buy_provider,
      sell_provider,
      configured:
        provider === "sogo" ? sogo.isSogoConfigured()
        : provider === "prestmit" ? prestmit.isPrestmitConfigured()
        : true,
      prestmit: {
        configured: prestmit.isPrestmitConfigured(),
        sandbox: prestmit.isPrestmitSandbox(),
        key_kind: prestmit.prestmitKeyKind(),
        provider_host: prestmit.prestmitBaseUrl(),
        pin_configured: await prestmit.prestmitPinConfigured(),
      },
      sogo: sogo.sandboxInfo(),
      routing: await getRoutingConfig(),
      // Live health (real traffic + probes) — the clients badge which
      // provider actually served the catalog and the admin console shows
      // misses per provider/direction.
      health: await getProviderHealth(),
    },
  });
});

// ---------------------------------------------------------------------------
// SELL — catalogue + lookups
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// PROVIDER FAILOVER FOR CATALOG/LOOKUP READS — the "auto routing" contract.
// The active provider is tried FIRST; when its API cannot serve the read
// (e.g. Prestmit answers "This service is not currently available via the
// Partner API (service_unavailable)" for the sell rate-calculator), the
// remaining configured provider is tried before the client ever sees a 502.
// Every attempt is recorded into the persisted provider-health table so the
// admin surface + manual-mode failover react to real traffic.
// ---------------------------------------------------------------------------
type RealProvider = "sogo" | "prestmit";

function isRealProviderConfigured(p: RealProvider): boolean {
  return p === "sogo" ? sogo.isSogoConfigured() : prestmit.isPrestmitConfigured();
}

/** Providers to try for a catalog/lookup read, in order: the ACTIVE provider
 * first, then every other CONFIGURED real provider.
 *
 * The active provider is DESK-AWARE: when the gift card routing desk pins a
 * direction to MANUAL (e.g. BUY → Prestmit) that provider leads the reads for
 * that direction — only the desk's AUTO mode defers to the coarse per-service
 * toggle. Without this, the admin desk toggle never reaches the user side. */
async function lookupChain(direction: "buy" | "sell"): Promise<RealProvider[]> {
  const active = await deskAwareActiveProvider(direction);
  const chain: RealProvider[] = [];
  if (active === "sogo" || active === "prestmit") chain.push(active);
  const other: RealProvider = active === "sogo" ? "prestmit" : "sogo";
  if (isRealProviderConfigured(other) && !chain.includes(other)) chain.push(other);
  // Probe order refinement: a provider that failed 2+ consecutive real calls
  // for this direction moves to the BACK of the chain (still tried last —
  // never silently dropped, because health may be stale).
  const health = await getProviderHealth();
  const missCount = (p: RealProvider) => health?.[p]?.[direction]?.misses || 0;
  return chain.sort((a, b) => missCount(a) - missCount(b));
}

async function noteLookup(provider: RealProvider, direction: "buy" | "sell", ok: boolean, error?: string, latencyMs?: number): Promise<void> {
  try { await noteProviderOutcome(provider, direction, ok, error, latencyMs); } catch { /* best effort */ }
}

const COUNTRY_NAME_TO_ISO: Record<string, string> = {
  NIGERIA: "NG", GHANA: "GH", "UNITED STATES": "US", USA: "US", "US": "US",
  "UNITED KINGDOM": "GB", UK: "GB", CANADA: "CA", AUSTRALIA: "AU",
  EUROPE: "EU", "EUROPEAN UNION": "EU", GERMANY: "DE", FRANCE: "FR",
  ITALY: "IT", SPAIN: "ES", NETHERLANDS: "NL", IRELAND: "IE", MEXICO: "MX",
  BRAZIL: "BR", INDIA: "IN", "SOUTH AFRICA": "ZA", KENYA: "KE", JAPAN: "JP",
  CHINA: "CN", "UNITED ARAB EMIRATES": "AE", UAE: "AE", "SAUDI ARABIA": "SA",
  TURKEY: "TR", SWEDEN: "SE", NORWAY: "NO", DENMARK: "DK", POLAND: "PL",
  BELGIUM: "BE", AUSTRIA: "AT", SWITZERLAND: "CH", "NEW ZEALAND": "NZ",
};

/** Prestmit SELL market codes (lookup/sell-giftcard-countries `code` values)
 * → display names + the ISO-2 used for the flag emoji. */
const PRESTMIT_SELL_COUNTRIES: Record<string, { label: string; iso2: string | null; currency: string | null }> = {
  USA: { label: "United States", iso2: "US", currency: "USD" },
  UK: { label: "United Kingdom", iso2: "GB", currency: "GBP" },
  EURO: { label: "European Union", iso2: "EU", currency: "EUR" },
  CANADA: { label: "Canada", iso2: "CA", currency: "CAD" },
  OTHERS: { label: "Others", iso2: null, currency: null },
};

/** Name tokens → Prestmit market for rows whose `country` field is null.
 * Prestmit only trades 5 markets (USA/UK/EURO/CANADA/OTHERS) but brands the
 * rows with country names ("Germany Amazon Cash Receipt", "Australia eBay…"). */
const PRESTMIT_NAME_TOKEN_MARKETS: Record<string, string> = {
  // UK market
  UK: "UK", BRITAIN: "UK", ENGLAND: "UK", "GREAT BRITAIN": "UK",
  // EU market
  EURO: "EURO", EUROPE: "EURO", EUROPEAN: "EURO", GERMANY: "EURO", FRANCE: "EURO",
  SPAIN: "EURO", ITALY: "EURO", IRELAND: "EURO", NETHERLANDS: "EURO", BELGIUM: "EURO",
  AUSTRIA: "EURO", FINLAND: "EURO", GREECE: "EURO", LUXEMBOURG: "EURO", PORTUGAL: "EURO",
  SWEDEN: "EURO", DENMARK: "EURO", NORWAY: "EURO", SWITZERLAND: "EURO",
  // Canada
  CANADA: "CANADA", CANADIAN: "CANADA", CAD: "CANADA",
  // Everything Prestmit files under "Others"
  AUSTRALIA: "OTHERS", AUSTRALIAN: "OTHERS", AUD: "OTHERS", NZD: "OTHERS",
  "NEW ZEALAND": "OTHERS", SINGAPORE: "OTHERS", UAE: "OTHERS", EMIRATES: "OTHERS",
};

/** The Prestmit country code for a sellable row. Live data populates
 * `sellableGiftcards[].country` directly; the SANDBOX (and some accounts)
 * ship it NULL with the market embedded in the product name
 * ("USA Amazon Cash Receipt…", "Germany Amazon Cash Receipt"). Derive it from
 * the name tokens so every catalog row carries a usable country — without
 * this the sell country picker has nothing to filter on and the per-card
 * country chips never render. */
export function derivePrestmitSellCountry(row: any): string | null {
  const raw = String(row?.country ?? "").trim().toUpperCase();
  if (raw) {
    if (PRESTMIT_SELL_COUNTRIES[raw]) return raw;
    // Live may also answer ISO codes or full names — canonize both.
    const iso = COUNTRY_NAME_TO_ISO[raw];
    if (iso === "US") return "USA";
    if (iso === "GB") return "UK";
    if (iso === "CA") return "CANADA";
    if (iso === "EU") return "EURO";
    return raw;
  }
  const tokens = String(row?.name ?? "").toUpperCase().split(/[^A-Z]+/).filter(Boolean);
  const tokenSet = new Set(tokens);
  if (tokenSet.has("USA") || tokenSet.has("US")) return "USA";
  // Whole-name markets ("NEW ZEALAND") need the joined string too.
  const joined = ` ${tokens.join(" ")} `;
  for (const [token, market] of Object.entries(PRESTMIT_NAME_TOKEN_MARKETS)) {
    if (tokenSet.has(token) || joined.includes(` ${token} `)) return market;
  }
  return null; // genuinely unmarked — clients still show the card under every country
}

/** Prestmit sell-country row → the unified client shape
 * { code, label, iso2, flag, currency, currency_symbol }. */
export function normalizePrestmitSellCountry(c: any): any | null {
  const code = String(c?.code || c?.iso3 || c?.iso2 || "").trim().toUpperCase();
  if (!code) return null;
  const known = PRESTMIT_SELL_COUNTRIES[code];
  const cur = c?.currency && typeof c.currency === "object"
    ? String(c.currency?.code || "").toUpperCase()
    : String(c?.currency || "").toUpperCase() || null;
  return {
    code,
    label: String(c?.name || known?.label || code),
    iso2: String(c?.iso2 || known?.iso2 || "").toUpperCase() || null,
    flag: c?.flag || (known?.iso2 ? known.iso2.replace(/./g, (ch) => String.fromCodePoint(0x1f1e6 + ch.charCodeAt(0) - 65)) : null),
    currency: cur || known?.currency || null,
    currency_symbol: c?.currency?.symbol || null,
  };
}

/** Best-effort ISO-2 code from either a code ("US") or a display name. */
function toCountryCode(raw: unknown): string | null {
  const v = String(raw ?? "").trim();
  if (!v) return null;
  if (/^[A-Z]{2}$/.test(v.toUpperCase())) return v.toUpperCase();
  return COUNTRY_NAME_TO_ISO[v.toUpperCase()] || null;
}

/**
 * UNIFIED sell-catalog entry shape — BOTH providers normalize into this exact
 * shape so the web + mobile clients can render either provider's catalog with
 * zero branching. Legacy field aliases (`rate`, `minimum`, `category_name`,
 * `currency`) ride along so the older mobile field reads keep working:
 *   { id, provider, name, category_name, image, country_code, country_label,
 *     currency, countries[], card_types[], sub_types[], min_amount,
 *     max_amount, rate_ngn, rate, minimum, form, terms }
 */
function normalizeSogoSellEntry(entry: any): any {
  const rawCountries = Array.isArray(entry.countries) ? entry.countries : [];
  const countries = rawCountries
    .map((c: any) => {
      if (typeof c === "string") return { code: c.toUpperCase(), label: c, currency: "USD" };
      const code = String(c.code || c.country_code || c.iso || "").toUpperCase() || null;
      if (!code) return null;
      return {
        code,
        label: String(c.label || c.country_name || c.name || code),
        currency: String(c.currency || c.currency_code || "USD").toUpperCase(),
      };
    })
    .filter(Boolean);
  const first = countries[0] || {};
  // ecode NGN rate for the brand's first country/currency — display hint only.
  let rateNgn: number | null = null;
  try {
    const cur = String(first.currency || "USD");
    const rateEntry = entry?.__rates?.[cur] || null;
    if (rateEntry) rateNgn = typeof rateEntry.ecode === "object" ? Number(rateEntry.ecode?.NGN) : Number(rateEntry.ecode) || null;
  } catch { /* display hint only */ }
  return {
    id: String(entry.slug || ""),
    provider: "sogo",
    name: String(entry.name || entry.slug || "Gift card"),
    category_name: "Gift card",
    image: entry.logo_url || null,
    country_code: first.code || null,
    country_label: first.label || null,
    currency: first.currency || "USD",
    countries,
    card_types: entry.card_types || [],
    sub_types: entry.sub_types || [],
    min_amount: entry.min_amount != null ? Number(entry.min_amount) : null,
    max_amount: entry.max_amount != null ? Number(entry.max_amount) : null,
    rate_ngn: rateNgn,
    // Legacy aliases — the mobile client reads `rate` / `minimum` and the
    // web fallback chain reads `rate`; keep every read path alive.
    rate: rateNgn,
    minimum: entry.min_amount != null ? Number(entry.min_amount) : null,
    form: "code",
    terms: entry.redeem_instruction?.concise || null,
  };
}

/** Prestmit sellable rows → the SAME unified shape (aliases included).
 *  [categoryImage] — Prestmit puts the brand artwork on giftCardCategories[],
 *  NOT on sellableGiftcards[] (the docs' sample even shows category images
 *  while every sellable row carries only { id, name }) — the old normalizer
 *  dropped that map's image column, so every sell card rendered with a null
 *  image while the BUY catalog showed artwork. */
function normalizePrestmitSellEntry(s: any, categoryName?: string | null, categoryImage?: string | null): any {
  // Prestmit market code ("USA"/"UK"/"EURO"/"CANADA"/"OTHERS") — derived from
  // the row's country field or its NAME when the API nulls the field. This is
  // the value the sell country picker filters on, and the routing hint.
  const code = derivePrestmitSellCountry(s);
  const countryInfo = code ? PRESTMIT_SELL_COUNTRIES[code] : null;
  const form = String(s.form || "ecode").toLowerCase();
  const cardType = form.includes("physical") ? "physical" : "ecode";
  const rate = s.rate != null && Number.isFinite(Number(s.rate)) ? Number(s.rate) : null;
  const minimum = s.minimum != null && Number.isFinite(Number(s.minimum)) ? Number(s.minimum) : null;
  const currency = String(s.currency || countryInfo?.currency || "USD").toUpperCase();
  return {
    id: String(s.id),
    provider: "prestmit",
    name: String(s.name || `Gift card ${s.id}`),
    category_name: categoryName || s.category?.name || "Gift card",
    image: s.image || s.logo || s.logo_url || s.image_url || s.cardImage || s.picture || categoryImage || null,
    country_code: code,
    country_label: countryInfo?.label || null,
    currency,
    countries: code ? [{ code, label: countryInfo?.label || code, currency }] : [],
    card_types: [cardType],
    sub_types: [],
    min_amount: minimum,
    max_amount: null,
    rate_ngn: rate,
    rate,
    minimum,
    form: s.form || null,
    terms: s.terms || null,
  };
}

router.get("/sell/catalog", authenticateToken, checkSubscriptionStatus, async (_req, res) => {
  try {
    if (!(await assertPersonalService(res, "giftcards"))) return;
    // Fee percent stays OUTSIDE the TTL cache — it's an admin knob and must
    // always reflect the current value.
    const { getPercent } = await import("../flags");
    const sellFeePercent = await getPercent("giftcard_sell_fee_percent", 5);
    const { value: payload, stale } = await cachedCatalog("sell-catalog:v1", 90_000, async () => {
      const chain = await lookupChain("sell");
      let lastError: any = null;

      for (const provider of chain) {
        try {
          if (provider === "sogo") {
            const started = Date.now();
            // Rates are an ENHANCEMENT — a rates blip must never blank the whole
            // catalogue (the "sell catalogue unavailable" production report).
            const catalog = await sogo.giftcardSellCatalog();
            const rates = await sogo.giftcardSellRates().catch((e: any) => {
              console.warn("[giftcards] sell rates unavailable (catalog still served):", e?.message);
              return null;
            });
            const rateBySlug = new Map<string, any>();
            for (const r of Array.isArray(rates) ? rates : []) rateBySlug.set(String(r.slug), r.rates || r);
            const giftcards = (catalog || []).map((entry: any) =>
              normalizeSogoSellEntry({ ...entry, __rates: rateBySlug.get(String(entry.slug)) }));
            await noteLookup("sogo", "sell", true, undefined, Date.now() - started);
            return { provider, giftcards };
          }

          // ---- Prestmit sell catalog (unified shape) -------------------------
          const started = Date.now();
          const data = await prestmit.sellRateCalculatorData();
          const subs = data?.sellableGiftcards || [];
          // Category artwork: Prestmit exposes brand images ONLY on
          // giftCardCategories[] — sellableGiftcards[] rows carry no image of
          // their own. Keep BOTH name and image (dropping the image is what
          // blanked every sell card's artwork).
          const cats = new Map<number, { name: string; image: string | null }>(
            (data?.giftCardCategories || []).map((c: any) => [Number(c.id), { name: String(c.name ?? ""), image: c.image || null }]),
          );
          const giftcards = subs
            .filter((s: any) => s?.id != null)
            .map((s: any) => {
              const catId = Number(s.category_id ?? s.categoryId ?? s.category?.id ?? -1);
              const cat = cats.get(catId);
              return normalizePrestmitSellEntry(s, cat?.name, cat?.image);
            });
          await noteLookup("prestmit", "sell", true, undefined, Date.now() - started);
          return {
            provider,
            giftcards,
            rate_conversions: data?.rateConversions || null,
            payout_methods: data?.sellGiftcardPayoutMethods || null,
          };
        } catch (e: any) {
          lastError = e;
          console.warn(`[giftcards] sell catalog on ${provider} failed — ${e?.message}; trying next provider`);
          await noteLookup(provider, "sell", false, e?.message);
        }
      }
      console.error("gc sell catalog error:", lastError?.message);
      throw lastError || new Error("No gift card sell provider is currently available");
    });
    res.json({
      success: true,
      sell_fee_percent: sellFeePercent,
      ...payload,
      ...(stale ? { catalog_cached: "stale" } : {}),
    });
  } catch (e: any) {
    console.error("gc sell catalog error:", e?.message);
    res.status(502).json({ success: false, error: userSafeErr(sogo.sogoErr(e)) });
  }
});

router.get("/sell/categories", authenticateToken, async (_req, res) => {
  try {
    const cats = await prestmit.sellCategories();
    res.json({ success: true, categories: cats });
  } catch (e: any) {
    res.status(502).json({ success: false, error: userSafeErr(prestmit.prestmitErr(e)) });
  }
});

/**
 * LIVE SELL RATE CALCULATOR — full rate structure for every sellable brand
 * (or one brand via ?slug=). Powers the per-card rate display on the Sell
 * screen: rates are keyed card currency → card type → payout currency, with
 * sub-type/tier structures passed through untouched for the client to render.
 */
router.get("/sell/rates", authenticateToken, checkSubscriptionStatus, async (req, res) => {
  try {
    const slug = String(req.query.slug || "").trim().toLowerCase() || undefined;
    const chain = await lookupChain("sell");
    let lastError: any = null;
    for (const provider of chain) {
      try {
        if (provider === "sogo") {
          const rates = await sogo.giftcardSellRates(slug);
          // Live platform fee so client payout calculators never hardcode a guess.
          return res.json({ success: true, provider, data: rates, sell_fee_percent: await sellFeePercent() });
        }
        // Prestmit: rates ride on the rate-calculator data — return the
        // sellable list (filtered to the requested card when it matches by id
        // or display name; the client derives slug from the card name).
        const data = await prestmit.sellRateCalculatorData();
        let rows: any[] = data?.sellableGiftcards || [];
        if (slug) {
          const byId = rows.filter((s: any) => String(s.id) === slug);
          const byName = byId.length ? byId : rows.filter((s: any) =>
            String(s.name || "").toLowerCase().replace(/[^a-z0-9]+/g, "-") === slug);
          if (byName.length) rows = byName;
        }
        return res.json({ success: true, provider, data: rows, sell_fee_percent: await sellFeePercent() });
      } catch (e: any) {
        lastError = e;
        console.warn(`[giftcards] sell rates on ${provider} failed — ${e?.message}; trying next provider`);
        await noteLookup(provider, "sell", false, e?.message);
      }
    }
    console.error("gc sell rates error:", lastError?.message);
    res.status(502).json({ success: false, error: userSafeErr(lastError ? sogo.sogoErr(lastError) : "No gift card sell provider is currently available") });
  } catch (e: any) {
    console.error("gc sell rates error:", e?.message);
    res.status(502).json({ success: false, error: userSafeErr(sogo.sogoErr(e)) });
  }
});

router.get("/sell/subcategories", authenticateToken, async (req, res) => {
  try {
    const params: Record<string, any> = {};
    for (const k of ["categoryID", "category_id", "form", "country"]) {
      const v = req.query[k];
      if (v) params[k.replace("category_id", "categoryID")] = String(v);
    }
    const subs = await prestmit.sellSubcategories(params);
    res.json({ success: true, subcategories: subs });
  } catch (e: any) {
    res.status(502).json({ success: false, error: userSafeErr(prestmit.prestmitErr(e)) });
  }
});

router.get("/sell/countries", authenticateToken, async (_req, res) => {
  const chain = await lookupChain("sell");
  let lastError: any = null;
  for (const provider of chain) {
    try {
      if (provider === "sogo") {
        const catalog = await sogo.giftcardSellCatalog();
        const seen = new Map<string, any>();
        for (const brand of catalog || []) {
          for (const c of brand.countries || []) {
            if (c?.code && !seen.has(String(c.code))) {
              const iso2 = String(c.code).toUpperCase();
              seen.set(String(c.code), {
                code: c.code,
                label: c.label || c.code,
                iso2,
                flag: /^[A-Z]{2}$/.test(iso2) ? iso2.replace(/./g, (ch) => String.fromCodePoint(0x1f1e6 + ch.charCodeAt(0) - 65)) : null,
                currency: c.currency || null,
                currency_symbol: null,
              });
            }
          }
        }
        return res.json({ success: true, provider, countries: Array.from(seen.values()) });
      }
      // Prestmit — normalized to the SAME unified shape the sogo branch
      // returns (code/label/iso2/flag/currency) so web + mobile render one
      // component for either provider.
      const raw = await prestmit.sellCountries();
      const countries = raw.map(normalizePrestmitSellCountry).filter(Boolean);
      if (countries.length) {
        return res.json({ success: true, provider, countries });
      }
      // Fallback: derive the country list from the sell catalogue itself —
      // the picker must never render empty while cards are sellable.
      const data = await prestmit.sellRateCalculatorData().catch(() => null);
      const byCode = new Map<string, any>();
      for (const s of data?.sellableGiftcards || []) {
        const code = derivePrestmitSellCountry(s);
        if (code && !byCode.has(code)) {
          const info = PRESTMIT_SELL_COUNTRIES[code];
          byCode.set(code, {
            code,
            label: info?.label || code,
            iso2: info?.iso2 || null,
            flag: info?.iso2 ? info.iso2.replace(/./g, (ch) => String.fromCodePoint(0x1f1e6 + ch.charCodeAt(0) - 65)) : null,
            currency: info?.currency || null,
            currency_symbol: null,
          });
        }
      }
      return res.json({ success: true, provider, countries: Array.from(byCode.values()) });
    } catch (e: any) {
      lastError = e;
      await noteLookup(provider, "sell", false, e?.message);
    }
  }
  res.status(502).json({ success: false, error: userSafeErr(lastError ? prestmit.prestmitErr(lastError) : "No gift card sell provider is currently available") });
});

router.get("/sell/payout-methods", authenticateToken, async (_req, res) => {
  try {
    const methods = await prestmit.sellPayoutMethods();
    res.json({ success: true, payout_methods: methods });
  } catch (e: any) {
    res.status(502).json({ success: false, error: userSafeErr(prestmit.prestmitErr(e)) });
  }
});

router.get("/sell/history", authenticateToken, checkSubscriptionStatus, async (req: AuthenticatedRequest, res) => {
  try {
    // Search / status / date-range / pagination — the history screens (web +
    // mobile) drive this with a toolbar; with NO params the behavior is the
    // legacy "latest 100" so old clients keep working (pagination is additive).
    const { search, status, startDate, endDate } = req.query as Record<string, string>;
    const page = Math.max(1, Number(req.query?.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(req.query?.limit) || 100));
    const offset = (page - 1) * limit;

    const where: string[] = [`user_id = $1`];
    const params: any[] = [req.user!.userId];
    if (search && String(search).trim()) {
      params.push(`%${String(search).trim()}%`);
      where.push(`(COALESCE(provider_reference, '') ILIKE $${params.length} OR COALESCE(reference, '') ILIKE $${params.length} OR COALESCE(giftcard_name, '') ILIKE $${params.length})`);
    }
    if (status && String(status).trim()) {
      const statuses = String(status).split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
      if (statuses.length) {
        params.push(statuses);
        where.push(`LOWER(status) = ANY($${params.length})`);
      }
    }
    if (startDate) {
      params.push(String(startDate));
      where.push(`created_at >= $${params.length}::date`);
    }
    if (endDate) {
      params.push(String(endDate));
      where.push(`created_at < ($${params.length}::date + INTERVAL '1 day')`);
    }

    const count = await query(`SELECT COUNT(*)::int AS total FROM giftcard_sell_trades WHERE ${where.join(" AND ")}`, params);
    const rows = await query(
      `SELECT * FROM giftcard_sell_trades WHERE ${where.join(" AND ")} ORDER BY created_at DESC LIMIT ${limit} OFFSET ${offset}`,
      params,
    );
    const trades = rows.rows.map((t) => ({
      id: t.id,
      giftcard_name: t.giftcard_name,
      giftcard_id: t.giftcard_id,
      reference: t.provider_reference || t.reference,
      amount: Number(t.amount),
      rate: t.rate != null ? Number(t.rate) : null,
      payout_amount: Number(t.payout_amount),
      payout_method: t.payout_method,
      currency: t.currency,
      status: t.status,
      provider: t.provider,
      comments: t.comments,
      rejection_reason: t.rejection_reason,
      attachments: t.attachments,
      created_at: t.created_at,
      credited_at: t.credited_at,
      updated_at: t.updated_at,
    }));
    const total = count.rows[0]?.total || 0;
    res.json({ success: true, trades, pagination: { total, page, limit, pages: Math.max(1, Math.ceil(total / limit)) } });
  } catch (e: any) {
    console.error("gc sell history error:", e?.message);
    res.status(500).json({ success: false, error: "Could not load your trades" });
  }
});

router.post("/sell", authenticateToken, requirePersonalKyc(), checkSubscriptionStatus, uploadCardMedia, async (req: AuthenticatedRequest, res) => {
  // The catalog entry the client selected belongs to THIS provider; routing
  // may still move the trade to the other provider (auto best-rate / manual /
  // per-product overrides).
  let catalogProvider = await activeGiftcardProvider();
  // FAILOVER-AWARE OWNERSHIP: the sell CATALOG the user picked from may have
  // been served by the OTHER provider (auto failover when the active one can't
  // serve sell — e.g. Prestmit "service_unavailable"). Sogo ids are slugs
  // ("amazon-us"), Prestmit ids are numeric — when both providers are
  // configured the id shape tells us who owns the card, so the trade always
  // lands on a provider that actually has this product.
  if (sogo.isSogoConfigured() && prestmit.isPrestmitConfigured()) {
    catalogProvider = /^\d+$/.test(String(req.body?.giftcard_id || "").trim()) ? "prestmit" : "sogo";
  }
  let provider: string = catalogProvider;
  try {
    if (!(await assertPersonalService(res, "giftcards"))) return;
    const userId = req.user!.userId;
    const amount = Number(req.body?.amount);
    const payoutMethod = String(req.body?.payout_method || "NAIRA").toUpperCase();
    const comments = req.body?.comments ? String(req.body.comments).slice(0, 1000) : undefined;
    let rawId = String(req.body?.giftcard_id || "").trim();
    if (!rawId || !Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ success: false, error: "giftcard_id and a positive amount are required" });
    }

    // TRANSACTION PIN — every personal money move verifies the caller's PIN
    // (same helper as /crypto/sell + /bills/pay; honors the biometric bypass).
    // The sell trade credits the caller's wallet on approval, so a hijacked
    // session must not be able to lodge a trade in the first place. The mobile
    // client already sends `pin` on the sell payload.
    const pinCheck = await verifyTransactionPin(req.body?.pin, { userId });
    if (!pinCheck.ok) {
      return res.status(400).json({ success: false, code: pinCheck.code, error: pinCheck.error });
    }

    // Resolve wallet up-front: the NGN (or fallback) personal wallet receives the payout.
    const wallet = await query(
      `SELECT id FROM wallets WHERE user_id = $1 AND business_id IS NULL AND status = 'active'
       ORDER BY CASE WHEN currency = 'NGN' THEN 0 ELSE 1 END LIMIT 1`,
      [userId],
    );
    if (!wallet.rows.length) return res.status(400).json({ success: false, error: "No active personal wallet found" });
    const walletId = wallet.rows[0].id;

    // Upload card photos to our storage, then attach to the provider call.
    const files = (req.files as any[]) || [];
    const stored: Array<{ url: string; buffer?: Buffer; mime?: string; filename?: string }> = [];
    for (const f of files.slice(0, 10)) {
      if (!/^image\/(jpe?g|png)$/i.test(String(f.mimetype))) continue;
      try {
        const up = await (await import("../../../services/media-upload")).uploadMediaBuffer({
          buffer: f.buffer, originalname: f.originalname, mimeType: f.mimetype, folder: "giftcards", userId,
        });
        stored.push({ url: up.url, buffer: f.buffer, mime: f.mimetype, filename: f.originalname });
      } catch (e: any) {
        console.warn("giftcard attachment upload failed:", e?.message);
      }
    }

    const reference = genRef("MF-GCS");
    let giftcardName = `Gift card ${rawId}`;

    // ---- PROVIDER ROUTING (sell) ------------------------------------------
    // resolveSellRoute may switch this trade to the other provider when that
    // provider pays a better rate (auto), when the configured provider is
    // down (failover), or when the admin pinned this product.
    const cardTypeRaw = String(req.body?.card_type || "").trim().toLowerCase();
    const cardType = (cardTypeRaw === "physical" ? "physical" : "ecode") as "ecode" | "physical";
    const cardCountry = String(req.body?.card_country || "").trim().toUpperCase();
    let cardCurrency = String(req.body?.card_currency || "").trim().toUpperCase();
    const subType = req.body?.sub_type ? String(req.body.sub_type).trim() : undefined;
    const ecode = req.body?.additional_info ? String(req.body.additional_info).trim() : undefined;
    if (catalogProvider === "sogo" || catalogProvider === "prestmit") {
      try {
        let hintCountry: string | null = cardCountry || null;
        let hintForm: string | null = cardTypeRaw || null;
        if (catalogProvider === "prestmit" && (!hintCountry || !hintForm)) {
          const entry = (await getSellRateTable().catch(() => null as any))?.prestmit.find((r) => r.id === String(rawId));
          if (entry) {
            hintCountry = hintCountry || entry.country || null;
            hintForm = hintForm || entry.form || null;
          }
        }
        const sellRoute = await resolveSellRoute({
          ownerProvider: catalogProvider as "sogo" | "prestmit",
          productId: rawId,
          country: hintCountry,
          form: hintForm,
        });
        if (sellRoute.provider !== catalogProvider && sellRoute.provider !== "simulator") {
          console.log(`[giftcards] sell ${reference}: routed ${catalogProvider} → ${sellRoute.provider} (${sellRoute.reason})`);
          provider = sellRoute.provider;
          rawId = sellRoute.productId;
          if (sellRoute.name) giftcardName = sellRoute.name;
        }
      } catch (routeError: any) {
        console.warn("[giftcards] sell routing failed — staying on catalog provider:", routeError?.message);
      }
    }

    if (provider === "sogo") {
      // ---- SOGO SELL (slug-based; ecode needs the code text, physical needs images) ----
      const images = stored.filter((s) => s.buffer);
      if (!cardCountry) {
        return res.status(400).json({ success: false, error: "card_country is required (from the card's catalog entry)" });
      }
      if (cardType === "ecode" && !ecode) {
        return res.status(400).json({ success: false, error: "additional_info (the e-code text) is required for e-code cards" });
      }
      if (cardType === "physical" && images.length === 0) {
        return res.status(400).json({ success: false, error: "Attach 1-5 photos of the physical card (and receipt when available)" });
      }

      const catalog = await sogo.giftcardSellCatalog().catch(() => []);
      const brand = (catalog || []).find((c: any) => String(c.slug) === rawId);
      if (!brand) {
        return res.status(400).json({ success: false, error: `Unknown gift card brand "${rawId}" — refresh the catalog and try again` });
      }
      giftcardName = String(brand.name || rawId);
      // Card currency may be absent when routing switched the trade here from
      // a Prestmit catalog entry — derive it from the brand's country list.
      if (!cardCurrency) {
        const cc = (brand.countries || []).find((x: any) => String(x?.code || x?.country_code || "").toUpperCase() === cardCountry);
        cardCurrency = String(cc?.currency || cc?.currency_code || "USD").toUpperCase();
      }

      const dbInsert = await query(
        `INSERT INTO giftcard_sell_trades
           (user_id, wallet_id, reference, provider, giftcard_id, giftcard_name, amount, payout_method,
            status, comments, attachments)
         VALUES ($1,$2,$3,'sogo',$4,$5,$6,$7,'pending',$8,$9::jsonb) RETURNING *`,
        [userId, walletId, reference, rawId, giftcardName, amount, payoutMethod,
         comments || null, JSON.stringify(stored.map((s) => s.url))],
      );

      try {
        const result = await sogo.giftcardSell({
          slug: rawId,
          card_country: cardCountry,
          card_type: cardType as "ecode" | "physical",
          sub_type: subType,
          card_currency: cardCurrency,
          card_amount: amount,
          additional_info: ecode,
          images: cardType === "physical"
            ? images.map((s) => ({ buffer: s.buffer!, filename: s.filename!, contentType: s.mime }))
            : undefined,
          payout_currency: "NGN",
          reference,
        });
        const tx = result?.transaction || result || {};
        const status = sogo.sogoStatus(tx) || "pending";
        await query(
          `UPDATE giftcard_sell_trades
           SET provider_reference = $2, status = $3, provider_response = $4::jsonb, updated_at = CURRENT_TIMESTAMP
           WHERE id = $1`,
          [dbInsert.rows[0].id, sogo.sogoReference(result) || reference, status, JSON.stringify(result)],
        );
        // EMAIL — trade received confirmation (full details to the seller).
        sendGiftcardSellEmail(dbInsert.rows[0].id, "received").catch(() => {});
        return res.status(201).json({
          success: true,
          provider,
          message: "Trade submitted — you'll be paid once it's reviewed.",
          data: { reference: tx.reference || reference, status },
        });
      } catch (providerError: any) {
        await query(
          `UPDATE giftcard_sell_trades SET status = 'failed', failure_reason = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
          [dbInsert.rows[0].id, sogo.sogoErr(providerError)],
        );
        return res.status(502).json({ success: false, error: sogo.sogoErr(providerError) });
      }
    }

    // ---- PRESTMIT SELL (numeric ids) -------------------------------------
    const giftcardId = Number(rawId);
    if (!Number.isFinite(giftcardId)) {
      return res.status(400).json({ success: false, error: "giftcard_id must be the numeric catalog id for the active provider" });
    }
    // The e-code text (additional_info) is legitimate evidence on its own —
    // e-code-only submissions (no photo) were wrongly 400-ing even though the
    // client pasted the full code.
    if (!stored.length && !comments && !ecode) {
      return res.status(400).json({ success: false, error: "Attach a photo of the gift card or paste the eCode" });
    }
    const prestmitComments = comments || ecode || "Submitted via MetriCorex";

    const nameLookup = await prestmit.sellRateCalculatorData().catch(() => null);
    const gc = (nameLookup?.sellableGiftcards || []).find((s: any) => Number(s.id) === giftcardId);
    giftcardName = gc?.name || giftcardName;

    const dbInsert = await query(
      `INSERT INTO giftcard_sell_trades
         (user_id, wallet_id, reference, provider, giftcard_id, giftcard_name, amount, payout_method,
          status, comments, attachments)
       VALUES ($1,$2,$3,'prestmit',$4,$5,$6,$7,'pending',$8,$9::jsonb) RETURNING *`,
      [userId, walletId, reference, String(giftcardId), giftcardName, amount, payoutMethod,
       prestmitComments || null, JSON.stringify(stored.map((s) => s.url))],
    );

    try {
      const result = await prestmit.createSellTrade({
        giftcardId,
        amount,
        payoutMethod,
        comments: prestmitComments,
        uniqueIdentifier: reference,
        attachments: stored
          .filter((s) => s.buffer)
          .map((s) => ({ filename: s.filename!, buffer: s.buffer!, contentType: s.mime! })),
      });
      if (!result.ok) {
        await query(
          `UPDATE giftcard_sell_trades SET status = 'failed', failure_reason = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
          [dbInsert.rows[0].id, result.message || "Sell trade rejected"],
        );
        return res.status(502).json({ success: false, error: result.message || "Sell trade rejected" });
      }
      const trade = result.raw?.trade || result.raw?.data?.trade || {};
      await query(
        `UPDATE giftcard_sell_trades
         SET provider_reference = $2, rate = $3, payout_amount = $4, status = $5,
             provider_response = $6::jsonb, updated_at = CURRENT_TIMESTAMP
         WHERE id = $1`,
        [dbInsert.rows[0].id, result.reference || null,
         result.rate != null ? Number(result.rate) : null,
         result.totalAmount != null ? Number(result.totalAmount) : 0,
         String(result.status || "PENDING").toLowerCase(), JSON.stringify(result.raw || result)],
      );
      // EMAIL — trade received confirmation (full details to the seller).
      sendGiftcardSellEmail(dbInsert.rows[0].id, "received").catch(() => {});
      return res.status(201).json({
        success: true,
        provider,
        message: "Trade submitted — you'll be paid once it's reviewed.",
        data: { reference: result.reference || reference, status: String(result.status || "pending").toLowerCase() },
      });
    } catch (providerError: any) {
      await query(
        `UPDATE giftcard_sell_trades SET status = 'failed', failure_reason = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
        [dbInsert.rows[0].id, prestmit.prestmitErr(providerError)],
      );
      return res.status(502).json({ success: false, error: prestmit.prestmitErr(providerError) });
    }
  } catch (e: any) {
    console.error("gc sell error:", e?.message);
    res.status(500).json({ success: false, error: "Could not submit trade" });
  }
});

/**
 * Settle ONE sell trade from live PROVIDER state: credit the user wallet
 * (payout minus our sell fee) when the provider approves, or mark the trade
 * rejected with the provider's reason. Shared by the sync endpoint and the
 * webhook path. Dispatches on trade.provider (sogo | prestmit).
 */
export async function settleSellTradeFromProvider(tradeId: string): Promise<{ updated: boolean; status: string }> {
  const r = await query(`SELECT * FROM giftcard_sell_trades WHERE id = $1`, [tradeId]);
  const trade = r.rows[0];
  if (!trade || trade.status === "settled") return { updated: false, status: trade?.status || "pending" };
  if (!trade.provider_reference) return { updated: false, status: trade.status };

  // ---- SOGO: transaction-status settlement -----------------------------
  if ((trade.provider || "prestmit") === "sogo") {
    const remote = await sogo.getTransaction(trade.provider_reference).catch(() => null);
    if (!remote) return { updated: false, status: trade.status };
    const pStatus = sogo.sogoStatus(remote?.transaction || remote);
    if (pStatus === "completed") {
      const gross = Number(remote?.payout_amount ?? remote?.amount ?? trade.payout_amount ?? 0);
      const feePct = await sellFeePercent();
      const fee = Math.round(gross * (feePct / 100) * 100) / 100;
      const net = Math.max(0, Math.round((gross - fee) * 100) / 100);
      if (net > 0 && trade.wallet_id) {
        await creditWallet(trade.wallet_id, net);
        await insertTransaction({
          userId: trade.user_id, businessId: trade.business_id, walletId: trade.wallet_id,
          reference: `GCSP-${trade.reference}`, type: "credit", transactionType: "giftcard_sell",
          amount: net, currency: trade.currency || "NGN", fee,
          description: `Gift card sale payout — ${trade.giftcard_name || "card"}`,
        });
        if (fee > 0) {
          await creditRevenueWallet(fee, trade.currency || "NGN", `GCSP-${trade.reference}`, "Gift card sell fee", "giftcards").catch(() => {});
        }
      }
      await query(
        `UPDATE giftcard_sell_trades SET status = 'settled', credited_at = CURRENT_TIMESTAMP,
           payout_amount = GREATEST(payout_amount, $2), provider_response = $3::jsonb, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
        [trade.id, gross, JSON.stringify(remote)],
      );
      try {
        await createNotification({
          businessId: String(trade.business_id || ""), userId: String(trade.user_id),
          type: "credit", title: "Gift card sale approved",
          message: `₦${net.toLocaleString()} has been credited for your ${trade.giftcard_name || "gift card"} sale.`,
          actionUrl: "/giftcards", actionType: "view_transaction",
          metadata: { reference: trade.reference }, isActionable: false, expiresInHours: 168,
        });
      } catch { /* best effort */ }
      // EMAIL — sale approved + payout credited.
      await sendGiftcardSellEmail(trade.id, "settled").catch(() => {});
      return { updated: true, status: "settled" };
    }
    if (pStatus === "cancelled" || pStatus === "failed") {
      await query(
        `UPDATE giftcard_sell_trades SET status = $2, rejection_reason = $3,
           provider_response = $4::jsonb, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
        [trade.id, pStatus === "cancelled" ? "rejected" : "failed",
         String(remote?.failure_reason || remote?.reason || "Rejected by review").slice(0, 500), JSON.stringify(remote)],
      );
      try {
        await createNotification({
          businessId: String(trade.business_id || ""), userId: String(trade.user_id),
          type: "system", title: "Gift card sale update",
          message: `Your ${trade.giftcard_name || "gift card"} sale was not completed. ${remote?.failure_reason || ""}`.trim(),
          actionUrl: "/giftcards", actionType: "view_transaction",
          metadata: { reference: trade.reference }, isActionable: false, expiresInHours: 168,
        });
      } catch { /* best effort */ }
      // EMAIL — trade rejected/failed notice.
      await sendGiftcardSellEmail(trade.id, "rejected").catch(() => {});
      return { updated: true, status: pStatus === "cancelled" ? "rejected" : "failed" };
    }
    return { updated: false, status: trade.status };
  }

  // ---- PRESTMIT: sell-history settlement --------------------------------
  const remote = await prestmit.sellHistory({ referenceOrID: trade.provider_reference }).catch(() => []);
  const match = Array.isArray(remote) ? remote.find((t: any) => String(t.reference) === String(trade.provider_reference)) : null;
  if (!match) return { updated: false, status: trade.status };

  const pStatus = String(match.status || "").toUpperCase();
  if (pStatus === "SUCCESS" || pStatus === "COMPLETED") {
    if (trade.status === "settled") return { updated: false, status: "settled" };
    const gross = Number(match.totalAmount ?? trade.payout_amount ?? 0);
    const feePct = await sellFeePercent();
    const fee = Math.round(gross * (feePct / 100) * 100) / 100;
    const net = Math.max(0, Math.round((gross - fee) * 100) / 100);
    if (net > 0 && trade.wallet_id) {
      await creditWallet(trade.wallet_id, net);
      await insertTransaction({
        userId: trade.user_id, businessId: trade.business_id, walletId: trade.wallet_id,
        reference: `GCSP-${trade.reference}`, type: "credit", transactionType: "giftcard_sell",
        amount: net, currency: trade.currency || "NGN",
        fee,
        description: `Gift card sale payout — ${trade.giftcard_name || "card"}`,
      });
      if (fee > 0) {
        await creditRevenueWallet(fee, trade.currency || "NGN", `GCSP-${trade.reference}`, "Gift card sell fee", "giftcards").catch(() => {});
      }
    }
    await query(
      `UPDATE giftcard_sell_trades SET status = 'settled', credited_at = CURRENT_TIMESTAMP,
         payout_amount = GREATEST(payout_amount, $2), provider_response = $3::jsonb, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
      [trade.id, gross, JSON.stringify(match)],
    );
    try {
      await createNotification({
        businessId: String(trade.business_id || ""),
        userId: String(trade.user_id),
        type: "credit",
        title: "Gift card sale approved",
        message: `₦${net.toLocaleString()} has been credited for your ${trade.giftcard_name || "gift card"} sale.`,
        actionUrl: "/giftcards",
        actionType: "view_transaction",
        metadata: { reference: trade.reference },
        isActionable: false,
        expiresInHours: 168,
      });
    } catch { /* best effort */ }
    // EMAIL — sale approved + payout credited.
    await sendGiftcardSellEmail(trade.id, "settled").catch(() => {});
    return { updated: true, status: "settled" };
  }

  if (["REJECTED", "FAILED", "CANCELLED"].includes(pStatus)) {
    const newStatus = pStatus === "REJECTED" ? "rejected" : pStatus.toLowerCase();
    await query(
      `UPDATE giftcard_sell_trades SET status = $2, rejection_reason = $3,
         provider_response = $4::jsonb, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
      [trade.id, newStatus, String(match.rejectionReason || match.comments || "Rejected by review").slice(0, 500), JSON.stringify(match)],
    );
    try {
      await createNotification({
        businessId: String(trade.business_id || ""),
        userId: String(trade.user_id),
        type: "system",
        title: "Gift card sale update",
        message: `Your ${trade.giftcard_name || "gift card"} sale was ${newStatus}. ${match.rejectionReason || ""}`.trim(),
        actionUrl: "/giftcards",
        actionType: "view_transaction",
        metadata: { reference: trade.reference },
        isActionable: false,
        expiresInHours: 168,
      });
    } catch { /* best effort */ }
    // EMAIL — trade rejected/failed notice.
    await sendGiftcardSellEmail(trade.id, "rejected").catch(() => {});
    return { updated: true, status: newStatus };
  }
  return { updated: false, status: trade.status };
}

router.post("/sell/:reference/sync", authenticateToken, checkSubscriptionStatus, async (req: AuthenticatedRequest, res) => {
  try {
    const row = await query(
      `SELECT id FROM giftcard_sell_trades WHERE (reference = $1 OR provider_reference = $1) AND user_id = $2`,
      [req.params.reference, req.user!.userId],
    );
    if (!row.rows.length) return res.status(404).json({ success: false, error: "Trade not found" });
    const tradeRow = await query(`SELECT provider FROM giftcard_sell_trades WHERE id = $1`, [row.rows[0].id]);
    const provider = tradeRow.rows[0]?.provider || "prestmit";
    if (provider === "sogo" && sogo.isSogoSandbox()) {
      // Sandbox does not persist transactions — status lives in the create
      // response / webhook only.
      const cur = await query(`SELECT status FROM giftcard_sell_trades WHERE id = $1`, [row.rows[0].id]);
      return res.json({ success: true, data: { updated: false, status: cur.rows[0]?.status || "pending" } });
    }
    const result = await settleSellTradeFromProvider(row.rows[0].id);
    const updated = await query(`SELECT status FROM giftcard_sell_trades WHERE id = $1`, [row.rows[0].id]);
    res.json({ success: true, data: { ...result, status: updated.rows[0]?.status || result.status } });
  } catch (e: any) {
    res.status(502).json({ success: false, error: userSafeErr(prestmit.prestmitErr(e)) });
  }
});

// ---------------------------------------------------------------------------
// BUY
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// BUY — catalog pipeline (search / filters / status / sort / pagination) +
// availability probes. Prestmit only LISTS active cards (inactive/delisted
// cards are excluded upstream), but an individual card at a given amount can
// still be OUT OF STOCK — POST /giftcard-trade/buy/check-availability answers
// that per SKU+price+quantity.
// ---------------------------------------------------------------------------

type BuyAvailability = "available" | "pre_order" | "out_of_stock" | "unknown";

/** In-memory availability cache — key `${provider}:${sku}:${price}:${qty}`.
 *  Stock moves slowly; 2 minutes keeps label traffic cheap without lying. */
const AVAILABILITY_TTL_MS = 120_000;
const availabilityCache = new Map<string, { at: number; value: BuyAvailability }>();

async function probeBuyAvailability(provider: RealProvider, sku: string | number, price: number, qty = 1): Promise<BuyAvailability> {
  const key = `${provider}:${String(sku)}:${Number(price)}:${Number(qty)}`;
  const hit = availabilityCache.get(key);
  if (hit && Date.now() - hit.at < AVAILABILITY_TTL_MS) return hit.value;
  let value: BuyAvailability;
  try {
    if (provider === "sogo") {
      // Sogo exposes no stock endpoint — a listed product that still prices
      // is treated as available (its order step stays authoritative).
      await sogo.giftcardBuyCalculate(Number(sku), price, qty);
      value = "available";
    } else {
      const ok = await prestmit.buyCheckAvailability(Number(sku), price, qty);
      value = ok === false ? "out_of_stock" : "available";
    }
  } catch {
    value = "unknown";
  }
  availabilityCache.set(key, { at: Date.now(), value });
  if (availabilityCache.size > 4000) {
    for (const k of Array.from(availabilityCache.keys()).slice(0, 1500)) availabilityCache.delete(k);
  }
  return value;
}

const PROBE_CONCURRENCY = 6;
/** Hard cap on upstream availability calls per catalog request. */
const PROBE_LIMIT = 120;

/** Probe a bounded set of cards at their MINIMUM price (qty 1) with limited
 *  concurrency — this drives the product-level stock label. The exact
 *  amount a user is about to buy is re-checked by POST /buy/check-availability
 *  and the calculate quote. */
async function probeBuyAvailabilityBatch(cards: BuyCatalogEntry[]): Promise<void> {
  const targets = cards.filter((c) => c && c.sku != null).slice(0, PROBE_LIMIT);
  let idx = 0;
  const workers = Array.from({ length: Math.min(PROBE_CONCURRENCY, targets.length) }, async () => {
    while (idx < targets.length) {
      const i = idx++;
      const c = targets[i];
      c.availability = await probeBuyAvailability("prestmit", c.sku, Number(c.min_price) > 0 ? Number(c.min_price) : 1, 1);
    }
  });
  await Promise.all(workers);
}

interface BuyCatalogEntry { [k: string]: any }

/** Full buyable catalog (normalized), cached 5 min — the catalog is small
 *  (≤ a few hundred cards), and serving search/sort/filter/pagination
 *  locally gives EXACT totals for every filter combination. The first page
 *  fetch is allowed to THROW so the failover chain can move providers. */
const BUY_CATALOG_TTL_MS = 300_000;
let prestmitBuyCatalogCache: { at: number; cards: BuyCatalogEntry[] } | null = null;

/** Test/ops hook — clears the buy catalog + availability caches so the next
 *  request refetches from the provider. */
export function resetBuyCatalogCaches(): void {
  prestmitBuyCatalogCache = null;
  availabilityCache.clear();
}

async function loadPrestmitBuyCatalog(): Promise<BuyCatalogEntry[]> {
  if (prestmitBuyCatalogCache && Date.now() - prestmitBuyCatalogCache.at < BUY_CATALOG_TTL_MS) {
    return prestmitBuyCatalogCache.cards;
  }
  const cards: BuyCatalogEntry[] = [];
  const seen = new Set<string>();
  let firstPageError: any = null;
  for (let p = 1; p <= 12; p++) {                       // 12 × 25 = 300 cards max
    let rawList: any[] = [];
    let lastPage = p;
    try {
      const pageData = await prestmit.fetchBuyableGiftcards({ page: p, perPage: 25 });
      rawList = pageData?.data || pageData?.availableGiftCards || [];
      lastPage = Number(pageData?.meta?.last_page || 1);
    } catch (e: any) {
      if (p === 1) { firstPageError = e; break; }       // page 1 failed → failover
      break;                                            // partial catalog beats none
    }
    for (const c of rawList || []) {
      const sku = c?.sku != null ? String(c.sku) : "";
      if (!sku || seen.has(sku)) continue;
      seen.add(sku);
      cards.push({
        sku: Number.isFinite(Number(c.sku)) ? Number(c.sku) : sku,
        provider: "prestmit",
        upc: c.upc ?? null,
        title: String(c.title || `Gift card ${sku}`),
        description: c.description || null,
        image: c.imageUrl || c.image || c.logo || c.logo_url || c.image_url || c.picture || null,
        min_price: Number(c.minPrice ?? 0),
        max_price: Number(c.maxPrice ?? 0),
        currency: c.currency?.code || null,
        currency_symbol: c.currency?.symbol || null,
        categories: (c.categories || []).map((x: any) => String(x?.name || "")).filter(Boolean),
        regions: (c.regions || [])
          .map((x: any) => ({ name: String(x?.name || ""), code: String(x?.code || "").toUpperCase() }))
          .filter((r: any) => r.code),
        pre_order: !!c.preOrder,
        availability: "unknown" as BuyAvailability,
      });
    }
    if (p >= lastPage) break;
  }
  if (!cards.length) throw firstPageError || new Error("Prestmit buy catalog is empty");
  prestmitBuyCatalogCache = { at: Date.now(), cards };
  return cards;
}

/** One catalog pipeline for BOTH providers: filter → availability →
 *  status filter → sort → paginate. */
async function buildBuyCatalogPage(provider: RealProvider, allCards: BuyCatalogEntry[], req: any) {
  const search = String(req.query.search || "").trim().toLowerCase();
  const cc = String(req.query.countryCode || "").trim().toUpperCase();
  const cur = String(req.query.currencyCode || "").trim().toUpperCase();
  // A 2-char code is a REGION (US, GB…), a 3-char code is a CURRENCY
  // (USD, NGN…) — the step-1 country picker sends region codes, which the
  // old code forwarded to Prestmit as currencyCode (silently ignored there).
  const region = /^[A-Z]{2}$/.test(cc) ? cc : "";
  const currency = /^[A-Z]{3}$/.test(cur) ? cur : /^[A-Z]{3}$/.test(cc) ? cc : "";
  const category = String(req.query.category || "").trim().toLowerCase();
  const status = String(req.query.status || "all").trim().toLowerCase();   // all|available|out_of_stock|pre_order
  const sort = String(req.query.sort || "default").trim().toLowerCase();   // default|title_asc|title_desc|price_asc|price_desc
  const page = Math.max(1, Number(req.query.page) || 1);
  const perPage = Math.min(Math.max(Number(req.query.perPage) || 25, 1), 50);

  let rows = allCards;
  if (search) {
    rows = rows.filter((c) =>
      String(c.title || "").toLowerCase().includes(search)
      || String(c.brand || "").toLowerCase().includes(search)
      || (c.categories || []).some((x: string) => String(x || "").toLowerCase().includes(search))
      || (c.regions || []).some((r: any) => String(r?.name || "").toLowerCase().includes(search)));
  }
  // "Global" (config-v2 code `gl`) selects everything; cards WITHOUT any
  // region data adopt the picked country — the same semantics as the sogo
  // branch and the sell flow (a provider row without a country list can
  // never silently vanish under a region filter).
  if (region && region !== "GL" && region !== "GLOBAL") {
    rows = rows.filter((c) => !(c.regions || []).length || (c.regions || []).some((r: any) => String(r?.code || "").toUpperCase() === region));
  }
  if (currency) rows = rows.filter((c) => String(c.currency || "").toUpperCase() === currency);
  if (category) rows = rows.filter((c) => (c.categories || []).some((x: string) => String(x || "").toLowerCase().includes(category)));

  // Availability labels — Prestmit: probe each filtered card at its minimum
  // price (cached); Sogo: listed ⇒ available.
  if (provider === "prestmit") await probeBuyAvailabilityBatch(rows);
  else for (const c of rows) c.availability = "available";

  // Status filter (pre-order cards are orderable ⇒ they count as available).
  if (status === "pre_order") rows = rows.filter((c) => !!c.pre_order);
  else if (status === "available") rows = rows.filter((c) => !!c.pre_order || c.availability !== "out_of_stock");
  else if (status === "out_of_stock") rows = rows.filter((c) => !c.pre_order && c.availability === "out_of_stock");

  const sorted = [...rows];
  if (sort === "title_asc") sorted.sort((a, b) => String(a.title || "").localeCompare(String(b.title || "")));
  else if (sort === "title_desc") sorted.sort((a, b) => String(b.title || "").localeCompare(String(a.title || "")));
  else if (sort === "price_asc") sorted.sort((a, b) => Number(a.min_price || 0) - Number(b.min_price || 0));
  else if (sort === "price_desc") sorted.sort((a, b) => Number(b.min_price || 0) - Number(a.min_price || 0));

  const total = sorted.length;
  const totalPages = Math.max(1, Math.ceil(total / perPage));
  const safePage = Math.min(page, totalPages);
  const start = (safePage - 1) * perPage;
  return {
    cards: sorted.slice(start, start + perPage),
    page: safePage,
    perPage,
    total,
    totalPages,
    from: total ? start + 1 : null,
    to: Math.min(start + perPage, total),
    applied: {
      search: search || null,
      country_code: region || null,
      currency_code: currency || null,
      category: category || null,
      status,
      sort,
    },
  };
}

router.get("/buy/catalog", authenticateToken, checkSubscriptionStatus, async (req, res) => {
  try {
    if (!(await assertPersonalService(res, "giftcards"))) return;

    // SCREEN-OPEN FAST PATH — the exact shape every client requests when the
    // gift card screen opens (no search, first page, default filters). That
    // request is served through the TTL cache so the 1.5-2s provider
    // round-trip is paid once per minute per country instead of once per user
    // tap; every other (filtered/searched/paged) shape runs the live chain.
    const cc = String(req.query.countryCode || "").trim().toUpperCase();
    const isScreenOpenShape =
      !String(req.query.search || "").trim() &&
      String(req.query.status || "all") === "all" &&
      String(req.query.sort || "default") === "default" &&
      (Number(req.query.page) || 1) <= 1;

    const runChain = async (): Promise<Record<string, any>> => {
      const chain = await lookupChain("buy");
      let lastError: any = null;

      for (const provider of chain) {
        try {
          if (provider === "sogo") {
            const started = Date.now();
            // Sogo REQUIRES country_code on /buy/products — pass the picked
            // region (the pipeline filters regions locally as well); search is
            // ALSO applied server-side by sogo AND re-applied locally so the
            // exact same filter/sort/pagination contract serves both providers.
            const scc = String(req.query.countryCode || "").trim().toUpperCase();
            const raw = await sogo.giftcardBuyProducts({
              country_code: scc || undefined,
              search: String(req.query.search || "").trim() || undefined,
              page: 1,
            });
            const products: any[] = Array.isArray(raw) ? raw : (raw?.data || raw?.products || []);
            const giftcards: BuyCatalogEntry[] = products.map((p: any) => ({
              sku: String(p.product_id),
              provider: "sogo",
              title: p.product_name || p.brand_name || `Product ${p.product_id}`,
              brand: p.brand_name || null,
              description: p.redeem_instruction?.concise || null,
              image: (p.logo_urls || [])[0] || null,
              min_price: p.min_recipient_denomination != null ? Number(p.min_recipient_denomination) : (p.fixed_recipient_denominations?.[0] != null ? Number(p.fixed_recipient_denominations[0]) : 0),
              max_price: p.max_recipient_denomination != null ? Number(p.max_recipient_denomination) : (p.fixed_recipient_denominations?.slice(-1)?.[0] != null ? Number(p.fixed_recipient_denominations.slice(-1)[0]) : 0),
              denomination_type: p.denomination_type || null,
              denominations: p.fixed_recipient_denominations || [],
              currency: p.currency_code || "USD",
              currency_symbol: null,
              categories: p.category_name ? [String(p.category_name)] : [],
              // Rows WITHOUT region data ADOPT the picked country — the same
              // semantics as the sell flow (a provider row without a country
              // list can never silently vanish under a region filter).
              regions: p.country_code
                ? [{ name: String(p.country_name || p.country_code), code: String(p.country_code).toUpperCase() }]
                : (scc ? [{ name: scc, code: scc }] : []),
              pre_order: false,
              availability: "available" as BuyAvailability,
              category: p.category_name || null,
              country_code: p.country_code || null,
              country_name: p.country_name || null,
              country_flag_url: p.country_flag_url || null,
            }));
            const pageData = await buildBuyCatalogPage(provider, giftcards, req);
            await noteLookup("sogo", "buy", true, undefined, Date.now() - started);
            return {
              provider,
              enabled: true,
              payment_methods: ["NAIRA"],
              giftcards: pageData.cards,
              page: pageData.page,
              per_page: pageData.perPage,
              total: pageData.total,
              total_pages: pageData.totalPages,
              meta: {
                current_page: pageData.page,
                per_page: pageData.perPage,
                from: pageData.from,
                to: pageData.to,
                last_page: pageData.totalPages,
                total: pageData.total,
              },
              applied: pageData.applied,
            };
          }

          // ---- Prestmit buy catalog (legacy response shape preserved) -------
          const started = Date.now();
          const allCards = await loadPrestmitBuyCatalog();
          const pageData = await buildBuyCatalogPage(provider, allCards, req);
          // Config V2 is the CURRENT endpoint (plain /config is deprecated by
          // Prestmit) — fall back to v1 for accounts that have not been
          // migrated; a config failure must NOT blank the catalog.
          const cfg = await prestmit.buyConfigV2().catch(() => prestmit.buyConfig().catch(() => null));
          await noteLookup("prestmit", "buy", true, undefined, Date.now() - started);
          return {
            provider,
            enabled: cfg ? cfg.enabled !== false : true,
            payment_methods: cfg?.paymentMethods || ["NAIRA", "CEDIS"],
            payment_methods_all: cfg?.paymentMethodsAll || cfg?.paymentMethodsAvailability || null,
            giftcards: pageData.cards,
            page: pageData.page,
            per_page: pageData.perPage,
            total: pageData.total,
            total_pages: pageData.totalPages,
            meta: {
              current_page: pageData.page,
              per_page: pageData.perPage,
              from: pageData.from,
              to: pageData.to,
              last_page: pageData.totalPages,
              total: pageData.total,
            },
            applied: pageData.applied,
          };
        } catch (e: any) {
          lastError = e;
          console.warn(`[giftcards] buy catalog on ${provider} failed — ${e?.message}; trying next provider`);
          await noteLookup(provider, "buy", false, e?.message);
        }
      }
      console.error("gc buy catalog error:", lastError?.message);
      throw lastError || new Error("No gift card buy provider is currently available");
    };

    if (isScreenOpenShape) {
      const { value: payload, stale } = await cachedCatalog(`buy-catalog:v1:${cc || "_"}`, 60_000, runChain);
      return res.json({ success: true, ...(stale ? { catalog_cached: "stale" } : {}), ...payload });
    }
    return res.json({ success: true, ...(await runChain()) });
  } catch (e: any) {
    console.error("gc buy catalog error:", e?.message);
    res.status(502).json({ success: false, error: userSafeErr(sogo.sogoErr(e)) });
  }
});
router.get("/buy/currencies", authenticateToken, async (_req, res) => {
  const chain = await lookupChain("buy");
  let lastError: any = null;
  for (const provider of chain) {
    try {
      if (provider === "sogo") {
        const countries = await sogo.giftcardBuyCountries();
        const currencies = Array.from(new Set((countries || []).map((c: any) => c.currency_code).filter(Boolean)));
        return res.json({ success: true, provider, currencies, countries });
      }
      const currencies = await prestmit.buyCurrencies();
      return res.json({ success: true, provider, currencies });
    } catch (e: any) {
      lastError = e;
      await noteLookup(provider, "buy", false, e?.message);
    }
  }
  res.status(502).json({ success: false, error: userSafeErr(lastError ? prestmit.prestmitErr(lastError) : "No gift card buy provider is currently available") });
});

/**
 * BUY FLOW STEP 1 — countries with buyable products. The client's buy flow
 * is: pick country → products for that country → calculate → buy.
 * FAILOVER: the active provider is tried first, then the other configured
 * provider — a "service_unavailable" on one provider can never blank the
 * whole buy flow.
 */
router.get("/buy/countries", authenticateToken, checkSubscriptionStatus, async (_req, res) => {
  // Country lists change rarely — 5-minute TTL cache turns the 1.4s provider
  // round-trip into a near-instant hit for every screen open (stale served on
  // provider outages rather than blanking the picker).
  try {
    const { value: payload, stale } = await cachedCatalog("buy-countries:v1", 300_000, async () => {
      const chain = await lookupChain("buy");
      let lastError: any = null;
      for (const provider of chain) {
        try {
          if (provider === "sogo") {
            const countries = await sogo.giftcardBuyCountries();
            return { provider, countries };
          }
          // Prestmit — the authoritative country list lives in BUY CONFIG V2
          // (`countries[]` — the endpoint Prestmit documents for building the
          // product selector: name, code, flag, currency). The catalog's region
          // objects are merged in as a SECONDARY source for accounts whose config
          // lacks the key. BOTH sources coming up empty is treated as a provider
          // FAILURE so the failover chain can move on — a quiet 200 with
          // `countries: []` here is what blanked the buy country picker after the
          // Prestmit switch.
          const cfg = await prestmit.buyConfigV2().catch(() => prestmit.buyConfig().catch(() => null));
          const seen = new Map<string, any>();
          const addCountry = (codeRaw: any, name: string | null, extra: any = {}) => {
            const code = String(codeRaw ?? "").trim().toUpperCase();
            if (!code || seen.has(code)) return;
            // "Global" (config-v2 `gl`) is a region placeholder, not a country —
            // it keeps the provider's globe emoji instead of a flag derived from
            // the 2-char code (which would render Greenland's 🇬🇱).
            const isGlobal = code === "GL" || code === "GLOBAL";
            const iso2 = isGlobal ? "" : (String(extra.iso2 || "").toUpperCase() || (/^[A-Z]{2}$/.test(code) ? code : ""));
            const providedFlag = extra.flag ? String(extra.flag) : null;
            const derivedFlag = iso2 ? iso2.replace(/./g, (ch) => String.fromCodePoint(0x1f1e6 + ch.charCodeAt(0) - 65)) : null;
            // A bare globe emoji carries no country information — only Global keeps it.
            const flag = providedFlag && providedFlag !== "🌐" ? providedFlag : (isGlobal ? (providedFlag || "🌐") : derivedFlag);
            seen.set(code, {
              country_code: code,
              country_name: String(name || code),
              // Unified-shape aliases — clients render one component for either
              // provider (the sell picker ships code/label/iso2/flag/currency).
              code,
              label: String(name || code),
              iso2: iso2 || null,
              flag: flag || null,
              currency: extra.currency || null,
              currency_symbol: extra.currency_symbol || null,
            });
          };
          // 1) CONFIG countries[] — rows { name, code, flag, currency:{currency, symbol, code} }
          for (const c of Array.isArray(cfg?.countries) ? cfg.countries : []) {
            addCountry(
              c?.code || c?.country_code || c?.iso2,
              c?.name || c?.country_name || null,
              {
                flag: c?.flag ? String(c.flag) : null,
                currency: c?.currency?.code ? String(c.currency.code).toUpperCase()
                  : (typeof c?.currency === "string" && c.currency ? c.currency.toUpperCase() : null),
                currency_symbol: c?.currency?.symbol || null,
              },
            );
          }
          // 2) CONFIG availableGiftCards[].regions — region objects on the config catalog
          for (const c of Array.isArray(cfg?.availableGiftCards) ? cfg.availableGiftCards : []) {
            for (const r of Array.isArray(c?.regions) ? c.regions : []) {
              addCountry(r?.code, r?.name || null);
            }
          }
          // 3) CATALOG — regions from fetch-buyable-giftcards (bounded pages; the
          // config response above already proves the provider is alive, so page
          // errors are swallowed instead of aborting the merged list).
          for (let p = 1; p <= 3; p++) {
            const pageData = await prestmit.fetchBuyableGiftcards({ page: p, perPage: 25 }).catch(() => null);
            const cards = pageData?.data || [];
            for (const c of cards || []) {
              for (const r of c.regions || []) {
                addCountry(r?.code, r?.name || null);
              }
            }
            const lastPage = Number(pageData?.meta?.last_page || 1);
            if (p >= lastPage) break;
          }
          const countries = Array.from(seen.values());
          if (!countries.length) throw new Error("prestmit buy countries unavailable");
          return { provider, countries };
        } catch (e: any) {
          lastError = e;
          await noteLookup(provider, "buy", false, e?.message);
        }
      }
      console.error("gc buy countries error:", lastError?.message);
      throw lastError || new Error("No gift card buy provider is currently available");
    });
    return res.json({ success: true, ...(stale ? { catalog_cached: "stale" } : {}), ...payload });
  } catch (e: any) {
    return res.status(502).json({ success: false, error: userSafeErr(prestmit.prestmitErr(e)) });
  }
});

/**
 * STOCK CHECK — the authoritative per-amount availability probe for ONE card
 * (Prestmit POST /giftcard-trade/buy/check-availability, body
 * { giftCardSKU, price, quantity } → { isAvailable }). The BUY CATALOG
 * attaches a product-level label probed at each card's minimum price; THIS
 * endpoint checks the EXACT amount/quantity the user is about to buy — the
 * buy sheet calls it before checkout and the calculate quote re-confirms it.
 * Body: { giftCardSKU, price, quantity? }
 *   → { success, provider, data: { isAvailable, sku, price, quantity } }
 */
router.post("/buy/check-availability", authenticateToken, checkSubscriptionStatus, async (req: AuthenticatedRequest, res) => {
  try {
    if (!(await assertPersonalService(res, "giftcards"))) return;
    const sku = String(req.body?.giftCardSKU || "").trim();
    const price = Number(req.body?.price);
    const quantity = Math.max(1, Number(req.body?.quantity) || 1);
    if (!sku || !Number.isFinite(price) || price <= 0) {
      return res.status(400).json({ success: false, error: "giftCardSKU and a positive price are required" });
    }
    const chain = await lookupChain("buy");
    let lastError: any = null;
    for (const provider of chain) {
      try {
        if (provider === "sogo") {
          // No stock endpoint — a product that still prices is orderable.
          await sogo.giftcardBuyCalculate(Number(sku), price, quantity);
          availabilityCache.set(`sogo:${sku}:${price}:${quantity}`, { at: Date.now(), value: "available" });
          return res.json({ success: true, provider, data: { isAvailable: true, sku, price, quantity } });
        }
        const ok = await prestmit.buyCheckAvailability(Number(sku), price, quantity);
        const value: BuyAvailability = ok === false ? "out_of_stock" : "available";
        availabilityCache.set(`prestmit:${sku}:${price}:${quantity}`, { at: Date.now(), value });
        return res.json({ success: true, provider, data: { isAvailable: ok !== false, sku, price, quantity } });
      } catch (e: any) {
        lastError = e;
        await noteLookup(provider, "buy", false, e?.message);
      }
    }
    console.error("gc buy check-availability error:", lastError?.message);
    res.status(502).json({
      success: false,
      error: userSafeErr(lastError ? prestmit.prestmitErr(lastError) : "Availability check is temporarily unavailable"),
    });
  } catch (e: any) {
    console.error("gc buy check-availability error:", e?.message);
    res.status(502).json({ success: false, error: userSafeErr(prestmit.prestmitErr(e)) });
  }
});

// Contract note: the personal-web client reads the quote from r.data ITSELF
// (no data wrapper) — { partner_total, fee, total, isAvailable }.
router.post("/buy/calculate", authenticateToken, checkSubscriptionStatus, async (req: AuthenticatedRequest, res) => {
  let provider = await activeGiftcardProvider();
  try {
    const sku = String(req.body?.giftCardSKU || "").trim();
    const price = Number(req.body?.price);
    const quantity = Math.max(1, Number(req.body?.quantity) || 1);
    if (!sku || !Number.isFinite(price) || price <= 0) {
      return res.status(400).json({ success: false, error: "giftCardSKU and a positive price are required" });
    }
    let naira = 0;
    let available = true;
    let raw: any = null;
    // ROUTING (buy): the engine quotes every healthy configured provider and
    // picks the LOWEST partner cost (auto mode), honours manual / per-product
    // overrides, and reports the winning provider so the UI can badge it.
    const route = await resolveBuyRoute(sku, price, quantity);
    if (route.provider !== "simulator") provider = route.provider;
    if (route.quote?.ok && Number(route.quote.partner_total) > 0) {
      raw = route.quote.raw;
      naira = Number(route.quote.partner_total);
      available = route.quote.isAvailable !== false;
    } else if (provider === "sogo") {
      raw = await sogo.giftcardBuyCalculate(Number(sku), price, quantity);
      naira = Number(raw?.total_price_ngn ?? 0);
    } else if (provider === "prestmit") {
      const [q, ok] = await Promise.all([
        prestmit.buyCalculate(Number(sku), price, quantity),
        prestmit.buyCheckAvailability(Number(sku), price, quantity).catch(() => true),
      ]);
      raw = q;
      naira = Number(q?.NAIRA ?? q?.totalPaymentAmount ?? 0);
      available = ok && q?.isAvailable !== false;
    }
    const feePct = await buyFeePercent();
    const fee = Math.round(naira * (feePct / 100) * 100) / 100;
    const total = Math.round((naira + fee) * 100) / 100;
    res.json({ ...raw, provider, partner_total: naira, fee, total, isAvailable: available && raw?.isAvailable !== false });
  } catch (e: any) {
    console.error("gc calculate error:", e?.message);
    res.status(502).json({ success: false, error: userSafeErr(provider === "prestmit" ? prestmit.prestmitErr(e) : sogo.sogoErr(e)) });
  }
});

router.post("/buy", authenticateToken, requirePersonalKyc(), checkSubscriptionStatus, async (req: AuthenticatedRequest, res) => {
  let provider = await activeGiftcardProvider();
  try {
    if (!(await assertPersonalService(res, "giftcards"))) return;
    await ensureSchema();
    const userId = req.user!.userId;
    const sku = String(req.body?.giftCardSKU || "").trim();
    const price = Number(req.body?.price);
    const quantity = Math.max(1, Number(req.body?.quantity) || 1);
    const giftcardName = String(req.body?.giftcard_name || `SKU ${sku}`).slice(0, 160);
    if (!sku || !Number.isFinite(price) || price <= 0) {
      return res.status(400).json({ success: false, error: "giftCardSKU and a positive price are required" });
    }

    // TRANSACTION PIN — every personal money move verifies the caller's PIN
    // (same helper as /crypto/sell + /bills/pay; honors the biometric bypass).
    // The web (client/features/personal/GiftCards.tsx) and mobile
    // (giftcards_screen.dart) clients already send `pin`; we must enforce it
    // here so a hijacked session cannot drain the wallet buying gift cards.
    const pinCheck = await verifyTransactionPin(req.body?.pin, { userId });
    if (!pinCheck.ok) {
      return res.status(400).json({ success: false, code: pinCheck.code, error: pinCheck.error });
    }

    // Wallet resolution: normalize empty/missing wallet_id (an empty string
    // reaches Postgres as a uuid cast error → 500) and fall back to the
    // caller's primary NGN wallet — the same contract as /bills/pay.
    const requestedWalletId = String(req.body?.wallet_id || "").trim();
    let wallet = requestedWalletId
      ? await getOwnedWallet(requestedWalletId, userId, req.user!.businessId ?? null)
      : null;
    if (!wallet) {
      const fallback = await query(
        `SELECT id, business_id, balance, currency FROM wallets
          WHERE user_id = $1 AND business_id IS NULL AND UPPER(currency) = 'NGN' AND status = 'active'
          ORDER BY created_at ASC LIMIT 1`,
        [userId],
      );
      wallet = fallback.rows[0] || null;
    }
    if (!wallet) return res.status(404).json({ success: false, error: "Wallet not found" });
    if (wallet.currency !== "NGN") {
      return res.status(400).json({ success: false, error: "Gift card purchases are charged in NGN — use your Naira wallet." });
    }

    // ---- Quote + fee (exact provider total — never trust client math) ----
    // ROUTING (buy): auto best-rate / manual / per-product overrides resolve
    // the provider AND its live quote in one shot.
    const route = await resolveBuyRoute(sku, price, quantity);
    if (route.provider !== "simulator") provider = route.provider;
    if (route.quote?.isAvailable === false) {
      return res.status(400).json({ success: false, error: "This gift card is currently out of stock" });
    }
    let partnerTotal = Number(route.quote?.partner_total ?? 0);
    if (!(partnerTotal > 0)) {
      return res.status(400).json({ success: false, error: "Could not price this order — check the card and try again" });
    }
    const feePct = await buyFeePercent();
    const fee = Math.round(partnerTotal * (feePct / 100) * 100) / 100;
    const total = Math.round((partnerTotal + fee) * 100) / 100;
    if (Number(wallet.balance) < total) {
      return res.status(400).json({ success: false, code: "INSUFFICIENT_BALANCE", error: `You need ₦${total.toLocaleString()} for this purchase` });
    }

    const reference = genRef("MF-GCB");
    if (!(await debitWallet(wallet.id, total))) {
      return res.status(400).json({ success: false, code: "INSUFFICIENT_BALANCE", error: "Insufficient wallet balance" });
    }
    await insertTransaction({
      userId, businessId: wallet.business_id, walletId: wallet.id, reference,
      type: "debit", transactionType: "giftcard_buy", amount: total, currency: wallet.currency,
      fee, description: `Gift card purchase — ${giftcardName} ×${quantity}`,
    });

    const dbInsert = await query(
      `INSERT INTO giftcard_buy_orders
         (user_id, wallet_id, reference, provider, giftcard_sku, giftcard_name, quantity, card_price, fee, total_charged,
          currency, payment_method, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'NAIRA','pending') RETURNING id`,
      [userId, wallet.id, reference, provider, String(sku), giftcardName, quantity, price, fee, total, wallet.currency],
    );
    const orderId = dbInsert.rows[0].id;

    // Money currently held for this order. When a fallback provider quotes a
    // different total, the hold is refunded + re-debited at the exact amount.
    let chargedTotal = total;
    let chargedFee = fee;

    const refundAndFail = async (message: string) => {
      await creditWallet(wallet.id, chargedTotal);
      await insertTransaction({
        userId, businessId: wallet.business_id, walletId: wallet.id,
        reference: `${reference}-REFUND`, type: "credit", transactionType: "giftcard_buy_refund",
        amount: chargedTotal, currency: wallet.currency, description: `Refund — gift card order failed`,
      });
      await query(
        `UPDATE giftcard_buy_orders SET status = 'failed', failure_reason = $2, refunded_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
        [orderId, String(message).slice(0, 500)],
      );
    };

    const settleWalletFor = async (nextPartner: number, nextFee: number, nextTotal: number, attempt: string): Promise<boolean> => {
      if (Math.abs(nextTotal - chargedTotal) < 0.01) return true;
      await creditWallet(wallet.id, chargedTotal);
      await insertTransaction({
        userId, businessId: wallet.business_id, walletId: wallet.id,
        reference: `${reference}-REPRICE`, type: "credit", transactionType: "giftcard_buy_reprice",
        amount: chargedTotal, currency: wallet.currency,
        description: `Order re-routed to ${attempt} — original hold released`,
      });
      if (!(await debitWallet(wallet.id, nextTotal))) return false;
      await insertTransaction({
        userId, businessId: wallet.business_id, walletId: wallet.id,
        reference: `${reference}-R2`, type: "debit", transactionType: "giftcard_buy",
        amount: nextTotal, currency: wallet.currency, fee: nextFee,
        description: `Gift card purchase — ${giftcardName} ×${quantity} (provider ${attempt})`,
      });
      chargedTotal = nextTotal;
      chargedFee = nextFee;
      await query(
        `UPDATE giftcard_buy_orders SET fee = $2, total_charged = $3, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
        [orderId, nextFee, nextTotal],
      );
      return true;
    };

    // Candidate providers: routing winner first, then every other CONFIGURED
    // real provider — downtime/rejection on the winner auto-switches to the
    // next. The simulator is only used when routing explicitly resolved it
    // (nothing else configured) — never as a silent money fallback.
    const candidates: string[] = [];
    if (route.provider === "simulator") {
      candidates.push("simulator");
    } else {
      candidates.push(route.provider);
      for (const p of ["sogo", "prestmit"] as const) {
        const configured = p === "sogo" ? sogo.isSogoConfigured() : prestmit.isPrestmitConfigured();
        if (configured && !candidates.includes(p)) candidates.push(p);
      }
    }

    let lastError: any = (route.quote && !route.quote.ok && route.quote.error) ? new Error(route.quote.error) : null;
    let success: { provider: string; payload: { reference: string; status: string; message: string } } | null = null;

    for (const attempt of candidates) {
      try {
        let quote = attempt === route.provider ? route.quote : null;
        if (!quote || !quote.ok || !(Number(quote.partner_total) > 0)) {
          const fresh = await quoteBuyOn(attempt as any, sku, price, quantity);
          if (!fresh.ok || !(Number(fresh.partner_total) > 0)) {
            lastError = new Error(fresh.error || `${attempt} could not price this order`);
            continue;
          }
          quote = fresh;
        }
        const attemptPartner = Number(quote.partner_total);
        const attemptFee = Math.round(attemptPartner * (feePct / 100) * 100) / 100;
        const attemptTotal = Math.round((attemptPartner + attemptFee) * 100) / 100;
        if (!(await settleWalletFor(attemptPartner, attemptFee, attemptTotal, attempt))) {
          lastError = new Error("Insufficient wallet balance for the best available provider");
          break;
        }

        if (attempt === "sogo") {
          // Slippage guard: expected_amount_ngn = the exact quote for THIS provider.
          const result = await sogo.giftcardBuy({
            product_id: Number(sku), amount: price, quantity,
            expected_amount_ngn: attemptPartner, reference,
          });
          const d = result?.transaction || result || {};
          const status = sogo.sogoStatus(d) || "processing";
          const mapped = ["completed", "processing", "refunded", "cancelled", "failed"].includes(status) ? status : "processing";
          if (mapped === "refunded" || mapped === "cancelled" || mapped === "failed") {
            lastError = new Error(String(d.failure_reason || `The partner rejected this order (${mapped})`));
            continue; // AUTO-SWITCH: try the next provider
          }
          const codes = mapped === "completed" ? (d.gift_card_codes || d.codes || null) : null;
          await query(
            `UPDATE giftcard_buy_orders SET provider = 'sogo', provider_reference = $2, status = $3, provider_response = $4::jsonb,
             card_codes = $5::jsonb, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
            [orderId, d.reference || reference, mapped, JSON.stringify(result), codes ? JSON.stringify(codes) : null],
          );
          success = {
            provider: "sogo",
            payload: {
              reference: d.reference || reference, status: mapped,
              message: mapped === "completed" ? "Purchase complete — codes delivered!" : "Order placed — codes arrive as soon as fulfilment completes.",
            },
          };
          break;
        }

        if (attempt === "prestmit") {
          // Admin-managed DB setting wins over the (historically stale) .env
          // value — see services/prestmit.ts getPrestmitAccountPin().
          const accountPin = await prestmit.getPrestmitAccountPin();
          if (!accountPin) {
            lastError = new Error("PRESTMIT_PIN_MISSING");
            continue; // try the next configured provider instead of failing outright
          }
          const result = await prestmit.createBuyTrade({
            giftCardSKU: Number(sku), price, quantity, paymentMethod: "NAIRA",
            accountPin, uniqueIdentifier: reference,
            twoFactorCode: (req.body?.two_factor_code || req.body?.["2fa_code"] || null) as string | null,
          });
          if (!result.ok) {
            lastError = new Error(result.message || "Buy trade rejected");
            continue; // AUTO-SWITCH: try the next provider
          }
          const d = result.raw?.data || result.raw || {};
          const status = String(d.status || "PENDING").toLowerCase();
          const codes = status === "completed" ? (d.cardCodes || d.codes || null) : null;
          await query(
            `UPDATE giftcard_buy_orders SET provider = 'prestmit', provider_reference = $2, status = $3, provider_response = $4::jsonb,
             card_codes = $5::jsonb, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
            [orderId, result.reference || null, status, JSON.stringify(result.raw || result), codes ? JSON.stringify(codes) : null],
          );
          success = {
            provider: "prestmit",
            payload: {
              reference: result.reference || reference, status,
              message: status === "completed" ? "Purchase complete — codes delivered!" : "Order placed — codes arrive as soon as fulfilment completes.",
            },
          };
          break;
        }

        // ---- SIMULATOR (only when routing resolved it) ----
        const codes = [{ code: `SIM-${Date.now()}`, pin: "1234", serial: `SIMSERIAL-${reference}` }];
        await query(
          `UPDATE giftcard_buy_orders SET provider = 'simulator', provider_reference = $2, status = 'completed', provider_response = $3::jsonb,
           card_codes = $4::jsonb, settled_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
          [orderId, `SIM-${reference}`, JSON.stringify({ simulator: true }), JSON.stringify(codes)],
        );
        success = { provider: "simulator", payload: { reference, status: "completed", message: "Purchase complete — codes delivered!" } };
        break;
      } catch (attemptError: any) {
        lastError = attemptError;
        continue;
      }
    }

    if (!success) {
      await refundAndFail(String(lastError?.message || lastError || "All gift card providers failed this order"));
      const code = String(lastError?.message || "") === "PRESTMIT_PIN_MISSING" ? "PRESTMIT_PIN_MISSING" : undefined;
      return res.status(502).json({
        success: false, code,
        error: `${String(lastError?.message || lastError || "Could not complete this purchase")} — your wallet has been refunded.`,
      });
    }

    if (chargedFee > 0) creditRevenueWallet(chargedFee, "NGN", reference, "Gift card buy fee", "giftcards").catch(() => {});
    // ROUND-UP AUTO-SAVE: spare change on the completed NGN purchase.
    maybeApplyRoundUp({ userId, amount: chargedTotal, sourceType: "giftcard", sourceReference: reference });
    // EMAIL — order confirmation to the user (delivery email with codes is
    // sent from the settlement paths when fulfilment completes later).
    sendGiftcardBuyEmail(orderId, success.payload.status === "completed" ? "completed" : "received").catch(() => {});
    return res.status(201).json({
      success: true,
      provider: success.provider,
      message: success.payload.message,
      data: success.payload,
    });
  } catch (e: any) {
    console.error("gc buy error:", e?.message);
    res.status(500).json({ success: false, error: "Could not complete purchase" });
  }
});

router.get("/buy/history", authenticateToken, checkSubscriptionStatus, async (req: AuthenticatedRequest, res) => {
  try {
    // Search / status / date-range / pagination — same contract as /sell/history;
    // with NO params the behavior is the legacy "latest 100" (pagination is additive).
    const { search, status, startDate, endDate } = req.query as Record<string, string>;
    const page = Math.max(1, Number(req.query?.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(req.query?.limit) || 100));
    const offset = (page - 1) * limit;

    const where: string[] = [`user_id = $1`];
    const params: any[] = [req.user!.userId];
    if (search && String(search).trim()) {
      params.push(`%${String(search).trim()}%`);
      where.push(`(COALESCE(provider_reference, '') ILIKE $${params.length} OR COALESCE(reference, '') ILIKE $${params.length} OR COALESCE(giftcard_name, '') ILIKE $${params.length} OR COALESCE(giftcard_sku, '') ILIKE $${params.length})`);
    }
    if (status && String(status).trim()) {
      const statuses = String(status).split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
      if (statuses.length) {
        params.push(statuses);
        where.push(`LOWER(status) = ANY($${params.length})`);
      }
    }
    if (startDate) {
      params.push(String(startDate));
      where.push(`created_at >= $${params.length}::date`);
    }
    if (endDate) {
      params.push(String(endDate));
      where.push(`created_at < ($${params.length}::date + INTERVAL '1 day')`);
    }

    const count = await query(`SELECT COUNT(*)::int AS total FROM giftcard_buy_orders WHERE ${where.join(" AND ")}`, params);
    const rows = await query(
      `SELECT * FROM giftcard_buy_orders WHERE ${where.join(" AND ")} ORDER BY created_at DESC LIMIT ${limit} OFFSET ${offset}`,
      params,
    );
    const orders = rows.rows.map((o) => ({
      id: o.id,
      giftcard_name: o.giftcard_name,
      giftcard_sku: o.giftcard_sku,
      quantity: Number(o.quantity),
      reference: o.provider_reference || o.reference,
      card_price: o.card_price != null ? Number(o.card_price) : null,
      fee: o.fee != null ? Number(o.fee) : null,
      total_charged: Number(o.total_charged),
      currency: o.currency,
      payment_method: o.payment_method,
      status: o.status,
      provider: o.provider,
      card_codes: o.card_codes ?? null,
      failure_reason: o.failure_reason,
      created_at: o.created_at,
      settled_at: o.settled_at,
      updated_at: o.updated_at,
      refunded_at: o.refunded_at,
    }));
    const total = count.rows[0]?.total || 0;
    res.json({ success: true, orders, pagination: { total, page, limit, pages: Math.max(1, Math.ceil(total / limit)) } });
  } catch (e: any) {
    res.status(500).json({ success: false, error: "Could not load orders" });
  }
});

router.get("/buy/:reference/codes", authenticateToken, checkSubscriptionStatus, async (req: AuthenticatedRequest, res) => {
  try {
    const row = await query(
      `SELECT * FROM giftcard_buy_orders WHERE (provider_reference = $1 OR reference = $1) AND user_id = $2`,
      [req.params.reference, req.user!.userId],
    );
    if (!row.rows.length) return res.status(404).json({ success: false, error: "Order not found" });
    const order = row.rows[0];
    let codes = order.card_codes;
    if (!codes && order.provider_reference && order.status !== "failed") {
      try {
        if ((order.provider || "prestmit") === "sogo") {
          // Sogo never leaks codes in webhooks — fetch via the Transactions API.
          const remote = await sogo.getTransaction(order.provider_reference);
          codes = remote?.gift_card_codes || remote?.codes || null;
          if (codes) {
            await query(
              `UPDATE giftcard_buy_orders SET card_codes = $2::jsonb, status = CASE WHEN status != 'completed' THEN 'completed' ELSE status END, settled_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
              [order.id, JSON.stringify(codes)],
            );
          }
        } else {
          const remote = await prestmit.fetchCardCodes(order.provider_reference);
          codes = remote?.cardCodes || remote?.codes || (Array.isArray(remote) ? remote : remote?.data || null) || null;
          if (codes) {
            await query(`UPDATE giftcard_buy_orders SET card_codes = $2::jsonb, status = CASE WHEN status != 'completed' THEN 'completed' ELSE status END, updated_at = CURRENT_TIMESTAMP WHERE id = $1`, [order.id, JSON.stringify(codes)]);
          }
        }
      } catch { /* keep null */ }
    }
    res.json({ success: true, data: { status: order.status, codes } });
  } catch (e: any) {
    res.status(500).json({ success: false, error: "Could not fetch card codes" });
  }
});

/**
 * Settle ONE buy order from its provider's live state — shared by the
 * user-facing "reconfirm status" endpoint (POST /buy/:reference/sync) and
 * usable from the sweeps. Completing credits nothing (the wallet was charged
 * up-front; codes are fetched), failing refunds the charged amount.
 */
export async function settleBuyOrderFromProvider(orderId: string): Promise<{ updated: boolean; status: string; codes?: any }> {
  const r = await query(`SELECT * FROM giftcard_buy_orders WHERE id = $1`, [orderId]);
  const order = r.rows[0];
  if (!order) return { updated: false, status: "pending" };
  if (order.status === "completed" || order.status === "failed") return { updated: false, status: order.status };
  if (!order.provider_reference) return { updated: false, status: order.status };

  if ((order.provider || "prestmit") === "sogo") {
    if (sogo.isSogoSandbox()) return { updated: false, status: order.status };
    const remote = await sogo.getTransaction(order.provider_reference).catch(() => null);
    if (!remote) return { updated: false, status: order.status };
    const status = sogo.sogoStatus(remote?.transaction || remote);
    const codes = remote?.gift_card_codes || remote?.codes || null;
    if (status === "completed" || codes) {
      await query(
        `UPDATE giftcard_buy_orders SET status = 'completed', card_codes = COALESCE($2::jsonb, card_codes), settled_at = CURRENT_TIMESTAMP, provider_response = $3::jsonb, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
        [order.id, codes ? JSON.stringify(codes) : null, JSON.stringify(remote)],
      );
      // EMAIL — delivery confirmation with the full code set.
      await sendGiftcardBuyEmail(order.id, "completed").catch(() => {});
      return { updated: true, status: "completed", codes: codes || order.card_codes };
    }
    if (["refunded", "cancelled", "failed"].includes(status) && order.status !== "failed") {
      await creditWallet(order.wallet_id, Number(order.total_charged));
      await insertTransaction({
        userId: order.user_id, businessId: order.business_id, walletId: order.wallet_id,
        reference: `${order.reference}-REFUND`, type: "credit", transactionType: "giftcard_buy_refund",
        amount: Number(order.total_charged), currency: order.currency,
        description: "Refund — gift card order failed",
      });
      await query(
        `UPDATE giftcard_buy_orders SET status = 'failed', failure_reason = $2, refunded_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
        [order.id, String(remote?.failure_reason || status).slice(0, 500)],
      );
      // EMAIL — refund notice.
      await sendGiftcardBuyEmail(order.id, "refunded").catch(() => {});
      return { updated: true, status: "failed" };
    }
    return { updated: false, status: order.status };
  }

  // ---- PRESTMIT (default): buy history is the source of truth -------------
  const history = await prestmit.buyHistory({ referenceOrID: order.provider_reference });
  const match = Array.isArray(history) ? history.find((t: any) => String(t.reference) === String(order.provider_reference)) : null;
  if (!match) return { updated: false, status: order.status };
  const status = String(match.status || "").toUpperCase();
  if (status === "COMPLETED" || status === "SUCCESS") {
    let codes: any = null;
    try {
      const remote = await prestmit.fetchCardCodes(order.provider_reference);
      codes = remote?.cardCodes || remote?.codes || (Array.isArray(remote) ? remote : remote?.data || null) || null;
    } catch { /* codes may not be ready yet */ }
    await query(
      `UPDATE giftcard_buy_orders SET status = 'completed', card_codes = COALESCE($2::jsonb, card_codes), settled_at = CURRENT_TIMESTAMP, provider_response = $3::jsonb, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
      [order.id, codes ? JSON.stringify(codes) : null, JSON.stringify(match)],
    );
    // EMAIL — delivery confirmation with the full code set.
    await sendGiftcardBuyEmail(order.id, "completed").catch(() => {});
    return { updated: true, status: "completed", codes: codes || order.card_codes };
  }
  if (["FAILED", "REJECTED", "REFUNDED", "CANCELLED"].includes(status) && order.status !== "failed") {
    await creditWallet(order.wallet_id, Number(order.total_charged));
    await insertTransaction({
      userId: order.user_id, businessId: order.business_id, walletId: order.wallet_id,
      reference: `${order.reference}-REFUND`, type: "credit", transactionType: "giftcard_buy_refund",
      amount: Number(order.total_charged), currency: order.currency,
      description: "Refund — gift card order failed (provider)",
    });
    await query(
      `UPDATE giftcard_buy_orders SET status = 'failed', failure_reason = $2, refunded_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
      [order.id, String(match.rejectionReason || match.failure_reason || status).slice(0, 500)],
    );
    // EMAIL — refund notice.
    await sendGiftcardBuyEmail(order.id, "refunded").catch(() => {});
    return { updated: true, status: "failed" };
  }
  return { updated: false, status: order.status };
}

/**
 * POST /buy/:reference/sync — user-facing "Reconfirm status" CTA. Pulls the
 * order's live state from the provider (Prestmit buy history / Sogo
 * transactions) and settles completion or refund on the spot instead of
 * waiting for the background sweep.
 */
router.post("/buy/:reference/sync", authenticateToken, checkSubscriptionStatus, async (req: AuthenticatedRequest, res) => {
  try {
    const row = await query(
      `SELECT id, provider, status FROM giftcard_buy_orders WHERE (reference = $1 OR provider_reference = $1) AND user_id = $2`,
      [req.params.reference, req.user!.userId],
    );
    if (!row.rows.length) return res.status(404).json({ success: false, error: "Order not found" });
    const result = await settleBuyOrderFromProvider(row.rows[0].id);
    const updated = await query(
      `SELECT status, card_codes, failure_reason FROM giftcard_buy_orders WHERE id = $1`,
      [row.rows[0].id],
    );
    res.json({
      success: true,
      data: {
        updated: result.updated,
        status: updated.rows[0]?.status || result.status,
        card_codes: updated.rows[0]?.card_codes ?? undefined,
        failure_reason: updated.rows[0]?.failure_reason ?? undefined,
      },
    });
  } catch (e: any) {
    res.status(502).json({ success: false, error: userSafeErr(prestmit.prestmitErr(e)) });
  }
});

/**
 * Background sweep for SOGO giftcard orders (called from the index.ts
 * poller): settle sell trades (credit wallets on completion) and pull codes
 * for completed buy orders. Safe to run concurrently — every write is
 * guarded by status transitions.
 */
export async function processSogoGiftcardSync(): Promise<void> {
  if (!sogo.isSogoConfigured() || sogo.isSogoSandbox()) return;
  try {
    const sells = await query(
      `SELECT id FROM giftcard_sell_trades WHERE provider = 'sogo' AND status IN ('pending','processing') ORDER BY created_at ASC LIMIT 25`,
    );
    for (const t of sells.rows) {
      await settleSellTradeFromProvider(t.id).catch(() => {});
    }
    const buys = await query(
      `SELECT id, provider_reference, status FROM giftcard_buy_orders WHERE provider = 'sogo' AND status IN ('pending','processing') ORDER BY created_at ASC LIMIT 25`,
    );
    for (const b of buys.rows) {
      try {
        const remote = await sogo.getTransaction(b.provider_reference);
        const status = sogo.sogoStatus(remote?.transaction || remote);
        const codes = remote?.gift_card_codes || remote?.codes || null;
        if (status === "completed" || codes) {
          await query(
            `UPDATE giftcard_buy_orders SET status = 'completed', card_codes = COALESCE($2::jsonb, card_codes), settled_at = CURRENT_TIMESTAMP, provider_response = $3::jsonb, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
            [b.id, codes ? JSON.stringify(codes) : null, JSON.stringify(remote)],
          );
          // EMAIL — delivery confirmation with the full code set.
          await sendGiftcardBuyEmail(b.id, "completed").catch(() => {});
        } else if (["refunded", "cancelled", "failed"].includes(status)) {
          const o = await query(`SELECT * FROM giftcard_buy_orders WHERE id = $1`, [b.id]);
          if (o.rows[0] && o.rows[0].status !== "failed") {
            await creditWallet(o.rows[0].wallet_id, Number(o.rows[0].total_charged));
            await insertTransaction({
              userId: o.rows[0].user_id, businessId: o.rows[0].business_id, walletId: o.rows[0].wallet_id,
              reference: `${o.rows[0].reference}-REFUND`, type: "credit", transactionType: "giftcard_buy_refund",
              amount: Number(o.rows[0].total_charged), currency: o.rows[0].currency,
              description: "Refund — gift card order failed",
            });
            await query(
              `UPDATE giftcard_buy_orders SET status = 'failed', failure_reason = $2, refunded_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
              [b.id, String(remote?.failure_reason || status).slice(0, 500)],
            );
            // EMAIL — refund notice.
            await sendGiftcardBuyEmail(b.id, "refunded").catch(() => {});
          }
        }
      } catch { /* still unfulfilled — retry next sweep */ }
    }
  } catch (e: any) {
    console.warn("[giftcards] sogo sync failed:", e?.message);
  }
}

/**
 * Background sweep for PRESTMIT giftcard trades (runs alongside the Sogo
 * sweep from the index.ts poller): settle sell trades (credit wallets when
 * Prestmit approves) and complete/refund buy orders from live state — the
 * webhook path alone is not reliable enough to leave Prestmit trades pending
 * forever when an event is missed. Buy refunds follow the provider's recheck
 * contract: only a CANCELLED (final) provider status returns money — a FAILED
 * status is recorded without a refund and kept under observation.
 */

/**
 * Refund a buy order ATOMICALLY — the shared money path for the provider
 * "cancelled" webhook AND the reconciliation sweep.
 *
 * MONEY SAFETY. A single transaction (1) claims the row via a status-guarded
 * UPDATE — only the caller that actually flips the status may move money, so
 * concurrent webhook + sweep delivery of the same cancellation can never
 * double-credit; (2) writes the ledger row FIRST with the unique
 * `transactions.reference` as the replay guard; (3) moves the balance only
 * when the ledger row was freshly inserted. A replayed cancellation rolls
 * back and exits without touching the balance.
 */
export async function refundGiftcardBuyOrder(order: any, reason: string): Promise<boolean> {
  const amount = Number(order.total_charged);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // 1) CLAIM the cancellation — lose the race → nothing to do.
    const claimed = await client.query(
      `UPDATE giftcard_buy_orders
         SET status = 'refunded', failure_reason = $2, refunded_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
       WHERE id = $1 AND status NOT IN ('completed','refunded')
       RETURNING wallet_id, user_id, total_charged, currency`,
      [order.id, String(reason || "").slice(0, 500)],
    );
    if (!claimed.rows.length) {
      await client.query("COMMIT");
      return false;
    }
    const row = claimed.rows[0];
    const walletId = row.wallet_id ?? order.wallet_id;
    const userId = row.user_id ?? order.user_id ?? null;
    if (amount > 0 && walletId) {
      // 2) Ledger first (unique reference = replay guard), 3) then balance.
      const ins = await client.query(
        `INSERT INTO transactions
           (business_id, user_id, amount, currency, status, reference, type, description,
            transaction_type, wallet_id, direction)
         VALUES ($1,$2,$3,$4,'success',$5,'credit',$6,'giftcard_buy_refund',$7,'credit')
         ON CONFLICT (reference) DO NOTHING RETURNING id`,
        [
          order.business_id ?? null,
          userId,
          amount,
          String(row.currency || order.currency || "NGN"),
          `${order.reference}-REFUND`,
          "Refund — gift card order cancelled by provider",
          walletId,
        ],
      );
      if (ins.rows.length) {
        await client.query(
          `UPDATE wallets SET balance = balance + $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2`,
          [amount, walletId],
        );
      }
    }
    await client.query("COMMIT");
    return true;
  } catch (e: any) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

export async function processPrestmitGiftcardSync(): Promise<void> {
  if (!prestmit.isPrestmitConfigured()) return;
  try {
    const sells = await query(
      `SELECT id FROM giftcard_sell_trades WHERE provider = 'prestmit' AND status IN ('pending','processing') ORDER BY created_at ASC LIMIT 25`,
    );
    for (const t of sells.rows) {
      await settleSellTradeFromProvider(t.id).catch(() => {});
    }
    const buys = await query(
      `SELECT id, provider_reference FROM giftcard_buy_orders
        WHERE provider = 'prestmit' AND status IN ('pending','processing','failed') AND provider_reference IS NOT NULL
        ORDER BY created_at ASC LIMIT 25`,
    );
    for (const b of buys.rows) {
      try {
        const history = await prestmit.buyHistory({ referenceOrID: b.provider_reference });
        const match = Array.isArray(history) ? history.find((t: any) => String(t.reference) === String(b.provider_reference)) : null;
        if (!match) continue;
        const status = String(match.status || "").toUpperCase();
        if (status === "COMPLETED" || status === "SUCCESS") {
          let codes: any = null;
          try {
            const remote = await prestmit.fetchCardCodes(b.provider_reference);
            codes = remote?.cardCodes || remote?.codes || (Array.isArray(remote) ? remote : remote?.data || null) || null;
          } catch { /* codes may not be ready yet */ }
          const order = await query(`SELECT user_id, business_id, giftcard_name, status FROM giftcard_buy_orders WHERE id = $1`, [b.id]);
          // A refunded order must NOT silently become "completed" — the user's
          // money already went back; delivering codes now would be unpaid.
          if (order.rows[0]?.status === "refunded") {
            console.warn(`[giftcards] prestmit sync: ${b.provider_reference} reports completed AFTER refund — needs ops review`);
            continue;
          }
          const upd = await query(
            `UPDATE giftcard_buy_orders SET status = 'completed', card_codes = COALESCE($2::jsonb, card_codes), settled_at = CURRENT_TIMESTAMP, provider_response = $3::jsonb, updated_at = CURRENT_TIMESTAMP
              WHERE id = $1 AND status NOT IN ('completed','refunded') RETURNING id`,
            [b.id, codes ? JSON.stringify(codes) : null, JSON.stringify(match)],
          );
          if (!upd.rows.length) continue; // another writer (webhook) got there first
          try {
            await createNotification({
              businessId: String(order.rows[0]?.business_id || ""),
              userId: String(order.rows[0]?.user_id || ""),
              type: "system", title: "Gift card delivered",
              message: `Your ${order.rows[0]?.giftcard_name || "gift card"} purchase is complete — codes are ready.`,
              actionUrl: "/giftcards", actionType: "view_transaction",
              metadata: { reference: b.provider_reference }, isActionable: false, expiresInHours: 168,
            });
          } catch { /* best effort */ }
          // EMAIL — delivery confirmation with the full code set.
          await sendGiftcardBuyEmail(b.id, "completed").catch(() => {});
        } else if (["CANCELLED", "CANCELED", "REFUNDED"].includes(status)) {
          // FINAL failure — the recheck confirmed the order can never be
          // fulfilled (and the provider has reversed its own ledger): return
          // the user's money via the atomic claim-refund.
          const o = await query(`SELECT * FROM giftcard_buy_orders WHERE id = $1`, [b.id]);
          const order = o.rows[0];
          if (!order) continue;
          const refunded = await refundGiftcardBuyOrder(order, String(match.rejectionReason || match.failure_reason || `Provider status: ${status}`));
          if (!refunded) continue; // already settled elsewhere
          try {
            await createNotification({
              businessId: String(order.business_id || ""),
              userId: String(order.user_id || ""),
              type: "system", title: "Gift card order refunded",
              message: `The recheck confirmed your ${order.giftcard_name || "gift card"} order could not be fulfilled. The full amount has been refunded to your wallet.`,
              actionUrl: "/giftcards", actionType: "view_transaction",
              metadata: { reference: order.reference }, isActionable: false, expiresInHours: 168,
            });
          } catch { /* best effort */ }
          // EMAIL — refund notice.
          await sendGiftcardBuyEmail(b.id, "refunded").catch(() => {});
        } else if (["FAILED", "REJECTED"].includes(status)) {
          // FAILED = initial failure AWAITING RECHECK — do NOT refund. Record
          // the failure so the UI shows "under review"; the order stays in
          // this sweep (failed is in the polled set) so a later recheck
          // completion (Failed → Completed) or cancellation is still caught.
          await query(
            `UPDATE giftcard_buy_orders SET status = 'failed', failure_reason = $2, provider_response = $3::jsonb, updated_at = CURRENT_TIMESTAMP
              WHERE id = $1 AND status IN ('pending','processing')`,
            [b.id, String(match.rejectionReason || match.failure_reason || `Provider status: ${status}`).slice(0, 500), JSON.stringify(match)],
          );
        }
      } catch { /* still unfulfilled — retry next sweep */ }
    }
  } catch (e: any) {
    console.warn("[giftcards] prestmit sync failed:", e?.message);
  }
}

export default router;
