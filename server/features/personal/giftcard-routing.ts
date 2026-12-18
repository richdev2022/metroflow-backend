import { query } from "../../db";
import { getSetting } from "../../services/app-config";
import * as sogo from "../../services/sogo";
import * as prestmit from "../../services/prestmit";

/**
 * GIFT CARD PROVIDER ROUTING ENGINE — best-rate + availability, per direction.
 *
 * The admin can route BUY and SELL gift card traffic independently:
 *
 *   mode: "auto"   → every request is routed to the HEALTHY CONFIGURED
 *                    provider with the BEST rate (lowest partner cost for buy,
 *                    highest NGN payout for sell). If the winner fails, the
 *                    next candidate is tried automatically.
 *   mode: "manual" → the admin's provider is preferred; if it is DOWN
 *                    (2+ consecutive failed health probes) traffic fails over
 *                    to the other configured provider automatically.
 *
 * Per-PRODUCT overrides always win: the admin can pin an individual gift card
 * (by provider product key) to a specific provider for either direction.
 *
 * Persistence (system_settings JSON, no new tables needed):
 *   giftcard_routing_config  → { buy:{mode,manual_provider}, sell:{...},
 *                                product_routes:{ buy:{sku:provider}, sell:{id:provider} } }
 *   giftcard_provider_health → { provider: { buy:{ok,checked_at,latency_ms,error,misses},
 *                                             sell:{...} } }
 *
 * Frontend contract is unchanged: endpoints keep returning a `provider` field
 * so the UI can badge Sogo vs Prestmit per request.
 */

export type GiftcardDirection = "buy" | "sell";
export type GiftcardProviderId = "sogo" | "prestmit" | "simulator";

const CONFIG_KEY = "giftcard_routing_config";
const HEALTH_KEY = "giftcard_provider_health";

export const GIFTCARD_PROVIDERS: readonly GiftcardProviderId[] = ["sogo", "prestmit", "simulator"];

interface DirectionConfig { mode: "auto" | "manual"; manual_provider: GiftcardProviderId; }
export interface GiftcardRoutingConfig {
  buy: DirectionConfig;
  sell: DirectionConfig;
  product_routes: { buy: Record<string, GiftcardProviderId>; sell: Record<string, GiftcardProviderId> };
}

export interface ProviderHealthEntry {
  ok: boolean;
  checked_at: string | null;
  latency_ms: number | null;
  error: string | null;
  misses: number;
}
export type ProviderHealth = Record<string, { buy: ProviderHealthEntry; sell: ProviderHealthEntry }>;

const DEFAULT_CONFIG: GiftcardRoutingConfig = {
  buy: { mode: "auto", manual_provider: "sogo" },
  sell: { mode: "auto", manual_provider: "sogo" },
  product_routes: { buy: {}, sell: {} },
};

const UNHEALTHY_AFTER_MISSES = 2;

// In-process caches (the settings table is the source of truth).
let configCache: { value: GiftcardRoutingConfig; at: number } | null = null;
let healthCache: { value: ProviderHealth; at: number } | null = null;
const CONFIG_TTL_MS = 15_000;
const HEALTH_TTL_MS = 30_000;
const RATE_TABLE_TTL_MS = 60_000;
let rateTableCache: { value: SellRateTable; at: number } | null = null;

function isProviderConfigured(p: GiftcardProviderId): boolean {
  if (p === "sogo") return sogo.isSogoConfigured();
  if (p === "prestmit") return prestmit.isPrestmitConfigured();
  return true; // simulator always available as a last resort
}

/**
 * DESK-AWARE ACTIVE PROVIDER for catalog/lookup READS, per direction.
 *
 * Two routing layers exist for gift cards:
 *   1. the GIFT CARD ROUTING DESK (giftcard_routing_config — per-direction
 *      auto/manual + per-product pins), and
 *   2. the coarse per-service toggle (personal_provider_routing.giftcards,
 *      default sogo) from the personal providers console.
 *
 * Catalog / countries / currencies / check-availability reads must follow the
 * DESK first — otherwise the admin pins BUY to Prestmit and the user side
 * keeps seeing Sogo products:
 *   - MANUAL mode → the pinned provider leads every read for that direction
 *     when it is configured; when the pinned provider's env keys are missing
 *     we fall back to the coarse toggle (a bad pin can never blank the catalog).
 *   - AUTO mode   → the coarse toggle keeps deciding the read source;
 *     per-trade best-rate still resolves at quote/order time.
 */
export async function deskAwareActiveProvider(
  direction: GiftcardDirection,
): Promise<GiftcardProviderId> {
  try {
    const cfg = await getRoutingConfig();
    const desk = cfg?.[direction];
    if (
      desk?.mode === "manual" &&
      (desk.manual_provider === "sogo" || desk.manual_provider === "prestmit") &&
      isProviderConfigured(desk.manual_provider)
    ) {
      return desk.manual_provider;
    }
  } catch { /* desk config unavailable → legacy coarse toggle */ }
  // Lazy import — keeps the routing engine dependency-light (provider-routing
  // pulls the bitnob client) and avoids any module-load cycles. The cast is
  // sound: SERVICE_PROVIDERS.giftcards only ever holds sogo|prestmit|simulator.
  const { getActiveProvider } = await import("./provider-routing");
  return (await getActiveProvider("giftcards")) as GiftcardProviderId;
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------
export async function getRoutingConfig(): Promise<GiftcardRoutingConfig> {
  if (configCache && Date.now() - configCache.at < CONFIG_TTL_MS) return configCache.value;
  let parsed: any = {};
  try {
    const raw = await getSetting(CONFIG_KEY, "");
    parsed = raw ? JSON.parse(raw) : {};
  } catch { /* corrupt setting → defaults */ }
  const value: GiftcardRoutingConfig = {
    buy: {
      mode: parsed?.buy?.mode === "manual" ? "manual" : "auto",
      manual_provider: GIFTCARD_PROVIDERS.includes(parsed?.buy?.manual_provider) ? parsed.buy.manual_provider : DEFAULT_CONFIG.buy.manual_provider,
    },
    sell: {
      mode: parsed?.sell?.mode === "manual" ? "manual" : "auto",
      manual_provider: GIFTCARD_PROVIDERS.includes(parsed?.sell?.manual_provider) ? parsed.sell.manual_provider : DEFAULT_CONFIG.sell.manual_provider,
    },
    product_routes: {
      buy: (parsed?.product_routes?.buy && typeof parsed.product_routes.buy === "object") ? parsed.product_routes.buy : {},
      sell: (parsed?.product_routes?.sell && typeof parsed.product_routes.sell === "object") ? parsed.product_routes.sell : {},
    },
  };
  configCache = { value, at: Date.now() };
  return value;
}

export async function updateRoutingConfig(patch: {
  buy?: Partial<DirectionConfig>;
  sell?: Partial<DirectionConfig>;
  product_routes?: Partial<GiftcardRoutingConfig["product_routes"]>;
}): Promise<GiftcardRoutingConfig> {
  const current = await getRoutingConfig();
  const next: GiftcardRoutingConfig = {
    buy: { ...current.buy, ...(patch.buy || {}) },
    sell: { ...current.sell, ...(patch.sell || {}) },
    product_routes: {
      buy: { ...current.product_routes.buy, ...(patch.product_routes?.buy || {}) },
      sell: { ...current.product_routes.sell, ...(patch.product_routes?.sell || {}) },
    },
  };
  await query(
    `INSERT INTO system_settings (key, value, description, updated_at)
     VALUES ($1, $2, $3, CURRENT_TIMESTAMP)
     ON CONFLICT (key) DO UPDATE SET value = $2, updated_at = CURRENT_TIMESTAMP`,
    [CONFIG_KEY, JSON.stringify(next), "Gift card provider routing — per-direction mode/manual provider + per-product overrides"],
  );
  configCache = { value: next, at: Date.now() };
  return next;
}

export async function clearProductRoute(direction: GiftcardDirection, productKey: string): Promise<GiftcardRoutingConfig> {
  const current = await getRoutingConfig();
  const routes = { ...current.product_routes[direction] };
  delete routes[productKey];
  return updateRoutingConfig({ product_routes: { [direction]: routes } } as any);
}

// ---------------------------------------------------------------------------
// Health probes — light endpoint per provider/direction
// ---------------------------------------------------------------------------
async function probeProvider(provider: GiftcardProviderId, direction: GiftcardDirection): Promise<ProviderHealthEntry> {
  const started = Date.now();
  try {
    if (provider === "sogo") {
      if (direction === "sell") await sogo.giftcardSellCatalog();
      else await sogo.giftcardBuyCountries();
    } else if (provider === "prestmit") {
      // /general/service-availability is the cheapest authenticated ping and
      // reports per-service buy/sell enabled flags.
      const avail = await prestmit.serviceAvailability();
      const buyEnabled = avail?.buy !== false && avail?.giftcard_buy !== false;
      const sellEnabled = avail?.sell !== false && avail?.giftcard_sell !== false;
      if (direction === "buy" && !buyEnabled) throw new Error("Prestmit reports buy service disabled");
      if (direction === "sell" && !sellEnabled) throw new Error("Prestmit reports sell service disabled");
    }
    return { ok: true, checked_at: new Date().toISOString(), latency_ms: Date.now() - started, error: null, misses: 0 };
  } catch (e: any) {
    return { ok: false, checked_at: new Date().toISOString(), latency_ms: Date.now() - started, error: String(e?.message || e).slice(0, 300), misses: 1 };
  }
}

export async function getProviderHealth(): Promise<ProviderHealth> {
  if (healthCache && Date.now() - healthCache.at < HEALTH_TTL_MS) return healthCache.value;
  let parsed: any = {};
  try {
    const raw = await getSetting(HEALTH_KEY, "");
    parsed = raw ? JSON.parse(raw) : {};
  } catch { /* ignore */ }
  const value: ProviderHealth = {};
  for (const p of ["sogo", "prestmit"] as const) {
    value[p] = {
      buy: parsed?.[p]?.buy || { ok: true, checked_at: null, latency_ms: null, error: null, misses: 0 },
      sell: parsed?.[p]?.sell || { ok: true, checked_at: null, latency_ms: null, error: null, misses: 0 },
    };
  }
  healthCache = { value, at: Date.now() };
  return value;
}

/** Probe every configured provider on both directions and persist the result. */
export async function probeAllProviders(): Promise<ProviderHealth> {
  const prev = await getProviderHealth();
  const next: ProviderHealth = {};
  for (const p of ["sogo", "prestmit"] as const) {
    next[p] = {} as any;
    for (const d of ["buy", "sell"] as const) {
      const configured = isProviderConfigured(p);
      const result = configured
        ? await probeProvider(p, d)
        : { ok: false, checked_at: new Date().toISOString(), latency_ms: null, error: "provider not configured (env keys missing)", misses: (prev[p]?.[d]?.misses || 0) + 1 };
      // Accumulate consecutive misses so a single blip doesn't fail a provider over.
      const misses = result.ok ? 0 : (prev[p]?.[d]?.misses || 0) + result.misses;
      next[p][d] = { ...result, misses };
    }
  }
  await query(
    `INSERT INTO system_settings (key, value, description, updated_at)
     VALUES ($1, $2, $3, CURRENT_TIMESTAMP)
     ON CONFLICT (key) DO UPDATE SET value = $2, updated_at = CURRENT_TIMESTAMP`,
    [HEALTH_KEY, JSON.stringify(next), "Gift card provider health — latest probe result per provider/direction"],
  );
  healthCache = { value: next, at: Date.now() };
  return next;
}

function isHealthy(health: ProviderHealth, provider: GiftcardProviderId, direction: GiftcardDirection): boolean {
  const entry = health?.[provider]?.[direction];
  if (!entry) return true; // never probed → assume healthy
  return entry.ok || entry.misses < UNHEALTHY_AFTER_MISSES;
}

/**
 * Record a live success/failure observed on a REAL request path (not a
 * scheduled probe) into the persisted health table. This is what makes
 * manual-mode failover + the admin health surface react to actual traffic:
 * two consecutive real failures flip the provider unhealthy, one success
 * resets it. Best-effort — never throws into the request path.
 */
export async function noteProviderOutcome(
  provider: GiftcardProviderId,
  direction: GiftcardDirection,
  ok: boolean,
  error?: string,
  latencyMs?: number,
): Promise<void> {
  if (provider === "simulator") return;
  try {
    const prev = await getProviderHealth();
    const entry = prev?.[provider]?.[direction] || { ok: true, checked_at: null, latency_ms: null, error: null, misses: 0 };
    const nextEntry: ProviderHealthEntry = ok
      ? { ok: true, checked_at: new Date().toISOString(), latency_ms: latencyMs ?? null, error: null, misses: 0 }
      : { ok: false, checked_at: new Date().toISOString(), latency_ms: latencyMs ?? null, error: String(error || "failed").slice(0, 300), misses: (entry.misses || 0) + 1 };
    const next: ProviderHealth = {
      ...prev,
      [provider]: { ...prev[provider], [direction]: nextEntry },
    } as ProviderHealth;
    await query(
      `INSERT INTO system_settings (key, value, description, updated_at)
       VALUES ($1, $2, $3, CURRENT_TIMESTAMP)
       ON CONFLICT (key) DO UPDATE SET value = $2, updated_at = CURRENT_TIMESTAMP`,
      [HEALTH_KEY, JSON.stringify(next), "Gift card provider health — latest probe result per provider/direction"],
    );
    healthCache = { value: next, at: Date.now() };
  } catch { /* health notes must never break the request they observe */ }
}

// ---------------------------------------------------------------------------
// Rate tables — for "best rate wins" resolution
// ---------------------------------------------------------------------------
export interface SellRateTable {
  prestmit: Array<{ id: string; name: string; rate: number | null; country: string | null; form: string | null; category: string | null }>;
  sogo: Array<{ slug: string; name: string; rateNgn: number | null; countries: string[]; cardTypes: string[] }>;
  fetchedAt: string;
}

async function buildSellRateTable(): Promise<SellRateTable> {
  const [prestmitData, sogoCatalog, sogoRates] = await Promise.all([
    prestmit.isPrestmitConfigured() ? prestmit.sellRateCalculatorData().catch(() => null) : Promise.resolve(null),
    sogo.isSogoConfigured() ? sogo.giftcardSellCatalog().catch(() => [] as any[]) : Promise.resolve([] as any[]),
    sogo.isSogoConfigured() ? sogo.giftcardSellRates().catch(() => null) : Promise.resolve(null),
  ]);
  const rateBySlug = new Map<string, any>();
  for (const r of Array.isArray(sogoRates) ? sogoRates : []) rateBySlug.set(String(r?.slug), r?.rates || r);

  const prestmitRows = ((prestmitData?.sellableGiftcards || []) as any[]).map((s) => ({
    id: String(s.id),
    name: String(s.name || `Gift card ${s.id}`),
    rate: s.rate != null ? Number(s.rate) : null,
    country: s.country ? String(s.country).toUpperCase() : null,
    form: s.form ? String(s.form).toLowerCase() : null,
    category: s.category?.name ? String(s.category.name) : null,
  }));
  const sogoRows = ((sogoCatalog || []) as any[]).map((entry) => {
    const rates = rateBySlug.get(String(entry.slug));
    let rateNgn: number | null = null;
    try {
      const first = (entry.countries || [])[0] || {};
      const cur = String(first.currency || "USD").toUpperCase();
      const rateEntry = rates?.[cur] || null;
      if (rateEntry) rateNgn = typeof rateEntry.ecode === "object" ? Number(rateEntry.ecode?.NGN) : Number(rateEntry.ecode) || null;
    } catch { /* display hint only */ }
    return {
      slug: String(entry.slug),
      name: String(entry.name || entry.slug),
      rateNgn,
      countries: (entry.countries || []).map((c: any) => String(c?.code || c?.country_code || "").toUpperCase()).filter(Boolean),
      cardTypes: (entry.card_types || entry.sub_types || []).map((t: any) => String(typeof t === "string" ? t : t?.name || t?.type || "").toLowerCase()).filter(Boolean),
    };
  });
  return { prestmit: prestmitRows, sogo: sogoRows, fetchedAt: new Date().toISOString() };
}

export async function getSellRateTable(): Promise<SellRateTable> {
  if (rateTableCache && Date.now() - rateTableCache.at < RATE_TABLE_TTL_MS) return rateTableCache.value;
  const value = await buildSellRateTable();
  rateTableCache = { value, at: Date.now() };
  return value;
}

export function invalidateRateTable(): void {
  rateTableCache = null;
}

/** Bust ALL in-process routing caches (config, health, rates) — the settings
 * table remains the source of truth. Used after admin writes and by tests. */
export function invalidateRoutingCaches(): void {
  configCache = null;
  healthCache = null;
  rateTableCache = null;
}

/** Normalize a brand name for cross-provider matching ("iTunes eCodes" ≈ "itunes"). */
function normalizeBrand(name: string): string {
  return String(name || "")
    .toLowerCase()
    .replace(/gift\s*card|giftcard|e-?codes?|physical|card|usa|us|uk|canada|euro|europe|ghana|nigeria/g, "")
    .replace(/[^a-z0-9]/g, "")
    .trim();
}

/**
 * Cross-provider sell match: find the equivalent card on the OTHER provider
 * (same normalized brand + compatible country + card form) and return its
 * NGN-per-unit rate. Best effort — returns null when no confident match.
 * Reads from the cached rate table (getSellRateTable primes it).
 */
export async function findCrossProviderSellMatchAsync(
  fromProvider: "sogo" | "prestmit",
  productId: string,
  opts: { country?: string | null; form?: string | null },
): Promise<{ provider: "sogo" | "prestmit"; key: string; name: string; rate: number | null } | null> {
  const other: "sogo" | "prestmit" = fromProvider === "sogo" ? "prestmit" : "sogo";
  if (!isProviderConfigured(other)) return null;
  const table = await getSellRateTable();
  const country = String(opts.country || "").toUpperCase();
  const form = String(opts.form || "").toLowerCase();

  if (fromProvider === "prestmit") {
    const me = table.prestmit.find((r) => r.id === String(productId));
    if (!me) return null;
    const brand = normalizeBrand(me.category || me.name);
    let best: { slug: string; rate: number | null; name: string } | null = null;
    for (const row of table.sogo) {
      if (normalizeBrand(row.name) !== brand) continue;
      if (country && row.countries.length && !row.countries.includes(country)) continue;
      if (form && row.cardTypes.length && form === "ecode" && !row.cardTypes.some((t) => t.includes("ecode") || t.includes("code"))) continue;
      if (form && row.cardTypes.length && form === "physical" && !row.cardTypes.some((t) => t.includes("physical"))) continue;
      if (!best || ((row.rateNgn ?? -1) > (best.rate ?? -1))) best = { slug: row.slug, rate: row.rateNgn, name: row.name };
    }
    return best ? { provider: "sogo", key: best.slug, name: best.name, rate: best.rate } : null;
  }

  // sogo → prestmit
  const me = table.sogo.find((r) => r.slug === String(productId));
  if (!me) return null;
  const brand = normalizeBrand(me.name);
  let best: { id: string; rate: number | null; name: string } | null = null;
  for (const row of table.prestmit) {
    const rowBrand = normalizeBrand(row.category || row.name);
    if (rowBrand !== brand) continue;
    if (country && row.country && row.country !== country) continue;
    if (form && row.form && !row.form.includes(form === "physical" ? "physical" : "code")) continue;
    if (!best || ((row.rate ?? -1) > (best.rate ?? -1))) best = { id: row.id, rate: row.rate, name: row.name };
  }
  return best ? { provider: "prestmit", key: best.id, name: best.name, rate: best.rate } : null;
}

// ---------------------------------------------------------------------------
// BUY route resolution — best (lowest) partner total among healthy providers
// ---------------------------------------------------------------------------
export interface BuyQuote {
  provider: GiftcardProviderId;
  ok: boolean;
  partner_total: number | null;
  isAvailable: boolean;
  raw?: any;
  error?: string;
}

export async function quoteBuyOn(provider: GiftcardProviderId, sku: string | number, price: number, quantity: number): Promise<BuyQuote> {
  if (provider === "simulator") {
    return { provider, ok: true, partner_total: Math.round(Number(price) * Number(quantity) * 1550), isAvailable: true };
  }
  if (provider === "sogo") {
    try {
      const raw = await sogo.giftcardBuyCalculate(Number(sku), price, quantity);
      return { provider, ok: true, partner_total: Number(raw?.total_price_ngn ?? 0) || null, isAvailable: true, raw };
    } catch (e: any) {
      return { provider, ok: false, partner_total: null, isAvailable: false, error: sogo.sogoErr(e) };
    }
  }
  try {
    const [q, avail] = await Promise.all([
      prestmit.buyCalculate(Number(sku), price, quantity),
      prestmit.buyCheckAvailability(Number(sku), price, quantity).catch(() => true),
    ]);
    const total = Number(q?.NAIRA ?? q?.totalPaymentAmount ?? 0) || null;
    return { provider, ok: total != null, partner_total: total, isAvailable: !!avail && q?.isAvailable !== false, raw: q };
  } catch (e: any) {
    return { provider, ok: false, partner_total: null, isAvailable: false, error: prestmit.prestmitErr(e) };
  }
}

export interface ResolvedBuyRoute {
  provider: GiftcardProviderId;
  quote: BuyQuote | null;
  reason: string;
  candidates: BuyQuote[];
}

/**
 * Resolve which provider should fulfil a BUY order.
 * Order: per-product override → manual provider (if healthy) → auto best rate.
 * Unhealthy providers are skipped while a healthy alternative exists.
 */
export async function resolveBuyRoute(sku: string | number, price: number, quantity: number): Promise<ResolvedBuyRoute> {
  const cfg = await getRoutingConfig();
  const health = await getProviderHealth();
  const configured: GiftcardProviderId[] = GIFTCARD_PROVIDERS.filter((p) => isProviderConfigured(p));
  const key = String(sku);

  const pinned = cfg.product_routes.buy[key];
  if (pinned && isProviderConfigured(pinned) && isHealthy(health, pinned, "buy")) {
    const quote = await quoteBuyOn(pinned, sku, price, quantity);
    if (quote.ok) return { provider: pinned, quote, reason: `product route pins this card to ${pinned}`, candidates: [quote] };
    // pinned provider failed to quote → fall through to the normal chain
  }

  const candidates: GiftcardProviderId[] = [];
  if (cfg.buy.mode === "manual") {
    const preferred = cfg.buy.manual_provider;
    if (isProviderConfigured(preferred)) candidates.push(preferred);
  }
  for (const p of configured) if (!candidates.includes(p)) candidates.push(p);
  if (!candidates.includes("simulator")) candidates.push("simulator");

  // Health pass: drop providers that failed 2+ consecutive probes while
  // keeping at least one fallback.
  const healthy = candidates.filter((p) => p === "simulator" || isHealthy(health, p, "buy"));
  const effective = healthy.length ? healthy : candidates;

  // Auto mode: quote every real provider, pick the LOWEST partner total.
  if (cfg.buy.mode === "auto") {
    const quotable = effective.filter((p) => p !== "simulator");
    const quotes = (await Promise.all(quotable.map((p) => quoteBuyOn(p, sku, price, quantity)))).filter((q) => q.ok && (q.partner_total ?? 0) > 0);
    if (quotes.length) {
      quotes.sort((a, b) => (a.partner_total ?? Infinity) - (b.partner_total ?? Infinity));
      return { provider: quotes[0].provider, quote: quotes[0], reason: `auto: best partner cost ₦${quotes[0].partner_total} on ${quotes[0].provider}`, candidates: quotes };
    }
  }

  // Manual mode (or auto quoting failed everywhere): first provider whose
  // quote succeeds, in candidate order.
  for (const p of effective) {
    const quote = await quoteBuyOn(p, sku, price, quantity);
    if (quote.ok) return { provider: p, quote, reason: cfg.buy.mode === "manual" ? `manual: ${p}` : `fallback quote on ${p}`, candidates: [quote] };
  }
  return { provider: "simulator", quote: null, reason: "no provider could quote this order", candidates: [] };
}

// ---------------------------------------------------------------------------
// SELL route resolution — best (highest) NGN rate among healthy providers
// ---------------------------------------------------------------------------
export interface ResolvedSellRoute {
  provider: "sogo" | "prestmit" | "simulator";
  productId: string;
  switchedFrom?: "sogo" | "prestmit";
  rate: number | null;
  name?: string | null;
  reason: string;
}

/**
 * Resolve which provider should take a SELL trade. The caller supplies the
 * catalog entry the user selected (provider-owned product id + country/form).
 * In auto mode we compare the owning provider's rate against the cross-provider
 * match and route to whoever pays MORE naira. Manual mode honours the admin's
 * provider unless it is unhealthy AND a configured alternative exists.
 */
export async function resolveSellRoute(input: {
  ownerProvider: "sogo" | "prestmit";
  productId: string;
  country?: string | null;
  form?: string | null;
  amount?: number | null;
}): Promise<ResolvedSellRoute> {
  const cfg = await getRoutingConfig();
  const health = await getProviderHealth();
  const table = await getSellRateTable();

  const ownRate = input.ownerProvider === "prestmit"
    ? (table.prestmit.find((r) => r.id === String(input.productId))?.rate ?? null)
    : (table.sogo.find((r) => r.slug === String(input.productId))?.rateNgn ?? null);

  const pinned = cfg.product_routes.sell[String(input.productId)];
  if (pinned && (pinned === "sogo" || pinned === "prestmit") && isProviderConfigured(pinned) && isHealthy(health, pinned, "sell")) {
    // The pinned provider must actually own a matching product.
    const matchForPin = pinned === input.ownerProvider
      ? null
      : await findCrossProviderSellMatchAsync(input.ownerProvider, input.productId, { country: input.country, form: input.form });
    const pinnedOwns = pinned === input.ownerProvider ? true : !!matchForPin;
    if (pinnedOwns) {
      return {
        provider: pinned,
        productId: pinned === input.ownerProvider ? String(input.productId) : matchForPin!.key,
        rate: pinned === input.ownerProvider ? ownRate : matchForPin!.rate,
        name: pinned === input.ownerProvider ? null : (matchForPin!.name || null),
        reason: `product route pins this card to ${pinned}`,
      };
    }
  }

  if (cfg.sell.mode === "manual") {
    const preferred = cfg.sell.manual_provider;
    const preferredHealthy = isProviderConfigured(preferred) && isHealthy(health, preferred, "sell");
    const preferredIsOwner = preferred === input.ownerProvider;
    if (preferredHealthy && preferredIsOwner) {
      return { provider: preferred, productId: String(input.productId), rate: ownRate, reason: `manual: ${preferred}` };
    }
    if (preferredHealthy && (preferred === "sogo" || preferred === "prestmit")) {
      const match = await findCrossProviderSellMatchAsync(input.ownerProvider, input.productId, { country: input.country, form: input.form });
      if (match && match.provider === preferred) {
        return { provider: preferred, productId: match.key, rate: match.rate, name: match.name || null, reason: `manual: ${preferred} (cross-provider match)` };
      }
      if (!match) {
        // The preferred provider has no equivalent card — stay on the owner.
        return { provider: input.ownerProvider, productId: String(input.productId), rate: ownRate, reason: `manual: ${preferred} has no matching card — staying on ${input.ownerProvider}` };
      }
      // match exists on another provider — fall through to auto comparison.
    }
    if (!preferredHealthy) {
      const alt: "sogo" | "prestmit" = preferred === "sogo" ? "prestmit" : "sogo";
      if (isProviderConfigured(alt) && isHealthy(health, alt, "sell")) {
        const match = alt === input.ownerProvider
          ? null
          : await findCrossProviderSellMatchAsync(input.ownerProvider, input.productId, { country: input.country, form: input.form });
        if (alt === input.ownerProvider) return { provider: alt, productId: String(input.productId), rate: ownRate, reason: `failover: ${preferred} unhealthy → ${alt}` };
        if (match) return { provider: alt, productId: match.key, rate: match.rate, name: match.name || null, reason: `failover: ${preferred} unhealthy → ${alt}` };
      }
    }
  }

  // AUTO: compare rates — best NGN-per-unit wins (owner rate vs cross match).
  const match = await findCrossProviderSellMatchAsync(input.ownerProvider, input.productId, { country: input.country, form: input.form });
  if (match && (match.rate ?? -1) > (ownRate ?? -1)) {
    return {
      provider: match.provider,
      productId: match.key,
      switchedFrom: input.ownerProvider,
      rate: match.rate,
      name: match.name || null,
      reason: `auto: ${match.provider} pays better (₦${match.rate}/unit vs ₦${ownRate}/unit on ${input.ownerProvider})`,
    };
  }
  return { provider: input.ownerProvider, productId: String(input.productId), rate: ownRate, reason: match ? `auto: ${input.ownerProvider} rate is best` : "auto: no cross-provider match" };
}

/** Admin status snapshot (routing config + health + resolved defaults). */
export async function getRoutingStatusSnapshot() {
  const cfg = await getRoutingConfig();
  const health = await getProviderHealth();
  return {
    config: cfg,
    health,
    providers: GIFTCARD_PROVIDERS.map((p) => ({
      id: p,
      configured: isProviderConfigured(p),
      buy: { healthy: p === "simulator" ? true : isHealthy(health, p, "buy"), ...(health[p]?.buy || {}) },
      sell: { healthy: p === "simulator" ? true : isHealthy(health, p, "sell"), ...(health[p]?.sell || {}) },
    })),
    prestmit: {
      configured: prestmit.isPrestmitConfigured(),
      sandbox: prestmit.isPrestmitSandbox(),
      pin_configured: await prestmit.prestmitPinConfigured(),
    },
    sogo: { configured: sogo.isSogoConfigured(), sandbox: sogo.isSogoSandbox() },
  };
}
