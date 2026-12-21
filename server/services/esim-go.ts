import crypto from "crypto";
import axios, { AxiosInstance } from "axios";

/**
 * eSIM Go Travel API service — REAL travel eSIM provisioning (190+ countries).
 *
 * Account: Metricorex Limited (org id 102669) — prepaid USD balance.
 * Auth: X-API-Key header (portal → Account Settings → API Details).
 * Base: https://api.esim-go.com/v2.5 (verified live; older guides used
 *       /api/2.5-style paths — they 404, v2.5 is the current surface).
 *
 * Verified endpoint surface (docs.esim-go.com + live probes, 2026-12):
 *   GET  /catalogue                         bundle list (price USD, MB, days)
 *   GET  /catalogue/{bundleName}            single bundle detail
 *   GET  /catalogue/prices                  consumption pricing
 *   POST /orders                            type=validate|transaction
 *                                           { type, assign, order:[{type:"bundle",
 *                                             item, quantity, iccids?, allowReassign?}] }
 *   GET  /orders                            list orders (?limit=)
 *   GET  /orders/{orderReference}           order detail incl. esims[] (iccid,
 *                                           matchingId, smdpAddress)
 *   GET  /esims                             list assigned eSIMs
 *   GET  /esims/{iccid}                     eSIM detail + bundle status/usage
 *   GET  /esims/{iccid}/bundles             bundles on the eSIM
 *   GET  /esims/{iccid}/history             lifecycle history
 *   GET  /esims/{iccid}/location            last known location
 *   POST /esims/{iccid}/refresh             re-download profile support
 *   POST /esims/{iccid}/suspend             suspend / unsuspend ({"suspend":true|false})
 *   DELETE /esims/{iccid}                   delete profile
 *   POST /esims/apply                       apply a bundle (new or existing eSIM)
 *                                           { iccid?, name, allowReassign? } → applyReference
 *   POST /esims/{iccid}/bundles/{name}      apply bundle by path
 *   DELETE /esims/{iccid}/bundles/{name}    revoke bundle
 *   GET  /esims/assignments?orderReference= QR codes (zip/png) — deprecated in favour
 *                                           of iccid-based install details
 *   GET  /esims/qr/{reference}              QR png for order/apply reference
 *   GET  /inventory                         unused inventory rows (usageId → refunds)
 *   POST /inventory/refund                  { usageId, quantity } → refund to balance
 *   GET  /organisation                      account: balance, min/maxSpend, prepaid
 *   GET  /organisation/groups               bundle groups available to the account
 *   POST /organisation/balance              topup (portal-managed in practice)
 *   GET  /networks                          network list (?country=)
 *   POST /webhooks/{id}/retry               resend a failed webhook
 *   POST /webhooks/retry                    resend failed webhooks in a range
 *
 * Webhook (callback) contract — set in Portal: Account Settings → API Details →
 *   Callback URL (+ Callback Version = V3). Headers on every event:
 *     X-Webhook-Id         UUID, STABLE across retries/resends → dedup key
 *     X-Signature-SHA256   V3 only: base64(HMAC_SHA256(API_KEY, raw body))
 *   Payload: { iccid, alertType, bundle: { id, reference, name, description,
 *     initialQuantity (bytes), remainingQuantity (bytes), startTime, endTime,
 *     unlimited } } — alertTypes: Utilisation, FirstAttachment, FirstUse,
 *     LocationUpdate, ProfileStatusChange, BalanceThreshold, Topup,
 *     EsimDeletionScheduled, EsimDeleted, MsisdnEnabled, MsisdnDisabled, SmsFailed.
 */

const DEFAULT_BASE = "https://api.esim-go.com/v2.5";

/**
 * Resolve the API key DYNAMICALLY (not at module load): env-override.ts can
 * mutate process.env after imports (same lesson as prestmit.ts — a stale
 * snapshot silently signs webhooks with the wrong key).
 */
function currentApiKey(): string {
  return (process.env.ESIM_GO_API_KEY || "").trim();
}

function resolveBaseUrl(): string {
  const override = (process.env.ESIM_GO_BASE_URL || "").trim();
  return override || DEFAULT_BASE;
}

export function isEsimGoConfigured(): boolean {
  return !!currentApiKey();
}

/** Host (no path, no secrets) for diagnostics surfaces. */
export function esimGoBaseUrl(): string {
  try { return new URL(resolveBaseUrl()).host; } catch { return ""; }
}

function client(): AxiosInstance {
  const instance = axios.create({
    baseURL: resolveBaseUrl(),
    timeout: 45_000,
    headers: { "X-API-Key": currentApiKey() },
  });
  return instance;
}

export function esimGoErr(e: any): string {
  const d = e?.response?.data;
  if (typeof d === "string" && d.trim()) return d.slice(0, 300);
  const msg = d?.message || d?.error || e?.message || "eSIM Go request failed";
  return String(msg).slice(0, 300);
}

function isNotFound(e: any): boolean {
  return e?.response?.status === 404;
}

// ---------------------------------------------------------------------------
// Catalogue
// ---------------------------------------------------------------------------
export interface EsimGoBundle {
  name: string;
  description: string;
  countries: { name: string; region: string; iso: string }[];
  dataAmount: number;            // MB (0 when unlimited)
  duration: number;
  durationUnit: string;          // day | week | month
  speed: string[];
  autostart: boolean;
  autorenew: boolean;
  unlimited: boolean;
  roamingEnabled: string[];
  imageUrl: string;
  price: number;                 // USD
  groups: string[];
  billingType: string;           // FixedCost | ...
  profileName: string;
  allowances?: { type: string; service: string; description: string; amount: number; unit: string; unlimited: boolean }[];
  countryNetworks?: { country: { name: string; region: string; iso: string }; networks: { name: string; brandName: string; tadig: string; mccMnc: string[]; speeds: string[] }[] }[];
}

export async function catalogue(): Promise<EsimGoBundle[]> {
  const { data } = await client().get("/catalogue");
  return Array.isArray(data?.bundles) ? data.bundles as EsimGoBundle[] : [];
}

export async function bundleDetail(name: string): Promise<EsimGoBundle | null> {
  try {
    const { data } = await client().get(`/catalogue/${encodeURIComponent(name)}`);
    return (data ?? null) as EsimGoBundle | null;
  } catch (e: any) {
    if (isNotFound(e)) return null;
    throw e;
  }
}

// ---------------------------------------------------------------------------
// Orders
// ---------------------------------------------------------------------------
export interface EsimGoOrderItemInput {
  item: string;                  // bundle name (CASE SENSITIVE)
  quantity: number;
  iccids?: string[];             // when applying to an existing eSIM
  allowReassign?: boolean;
}

export interface EsimGoEsimAssignment {
  iccid: string;
  matchingId: string;
  smdpAddress: string;
}

/** Free dry-run — confirms price + availability without charging the balance. */
export async function orderValidate(items: EsimGoOrderItemInput[]): Promise<any> {
  const { data } = await client().post("/orders", {
    type: "validate",
    assign: true,
    order: items.map((i) => ({ type: "bundle", item: i.item, quantity: i.quantity, ...(i.iccids ? { iccids: i.iccids } : {}), ...(i.allowReassign !== undefined ? { allowReassign: i.allowReassign } : {}) })),
  });
  return data;
}

/**
 * REAL purchase. assign=true auto-provisions a fresh eSIM and returns the
 * ICCID + SM-DP+ activation tuple in order[].esims[].
 */
export async function orderTransaction(items: EsimGoOrderItemInput[]): Promise<any> {
  const { data } = await client().post("/orders", {
    type: "transaction",
    assign: true,
    order: items.map((i) => ({ type: "bundle", item: i.item, quantity: i.quantity, ...(i.iccids ? { iccids: i.iccids } : {}), ...(i.allowReassign !== undefined ? { allowReassign: i.allowReassign } : {}) })),
  });
  return data;
}

/** First esims[] assignment from a transaction response (convenience). */
export function firstAssignment(orderResponse: any): EsimGoEsimAssignment | null {
  const rows = Array.isArray(orderResponse?.order) ? orderResponse.order : [];
  for (const row of rows) {
    const esims = Array.isArray(row?.esims) ? row.esims : [];
    if (esims.length && esims[0]?.iccid) {
      return { iccid: String(esims[0].iccid), matchingId: String(esims[0].matchingId || ""), smdpAddress: String(esims[0].smdpAddress || "") };
    }
  }
  return null;
}

export async function getOrder(orderReference: string): Promise<any> {
  const { data } = await client().get(`/orders/${encodeURIComponent(orderReference)}`);
  return data;
}

export async function listOrders(limit = 20): Promise<any[]> {
  const { data } = await client().get("/orders", { params: { limit } });
  return Array.isArray(data?.orders) ? data.orders : [];
}

// ---------------------------------------------------------------------------
// eSIMs
// ---------------------------------------------------------------------------
export async function listEsims(page = 1, limit = 50): Promise<{ esims: any[]; rows: number }> {
  const { data } = await client().get("/esims", { params: { page, limit } });
  return { esims: Array.isArray(data?.esims) ? data.esims : [], rows: Number(data?.rows || 0) };
}

export async function getEsim(iccid: string): Promise<any | null> {
  try {
    const { data } = await client().get(`/esims/${encodeURIComponent(iccid)}`);
    return data ?? null;
  } catch (e: any) {
    if (isNotFound(e)) return null;
    throw e;
  }
}

export async function getEsimBundles(iccid: string): Promise<any[]> {
  try {
    const { data } = await client().get(`/esims/${encodeURIComponent(iccid)}/bundles`);
    return Array.isArray(data?.bundles) ? data.bundles : Array.isArray(data) ? data : [];
  } catch (e: any) {
    if (isNotFound(e)) return [];
    throw e;
  }
}

export async function getEsimHistory(iccid: string): Promise<any[]> {
  try {
    const { data } = await client().get(`/esims/${encodeURIComponent(iccid)}/history`);
    return Array.isArray(data?.history) ? data.history : Array.isArray(data) ? data : [];
  } catch (e: any) {
    if (isNotFound(e)) return [];
    throw e;
  }
}

export async function applyBundle(input: { iccid?: string; name: string; allowReassign?: boolean }): Promise<any> {
  const body: any = { name: input.name };
  if (input.iccid) body.iccid = input.iccid;
  if (input.allowReassign !== undefined) body.allowReassign = input.allowReassign;
  const { data } = await client().post("/esims/apply", body);
  return data;
}

export async function revokeBundle(iccid: string, bundleName: string): Promise<any> {
  const { data } = await client().delete(`/esims/${encodeURIComponent(iccid)}/bundles/${encodeURIComponent(bundleName)}`);
  return data;
}

export async function setEsimSuspension(iccid: string, suspend: boolean): Promise<any> {
  const { data } = await client().post(`/esims/${encodeURIComponent(iccid)}/suspend`, { suspend });
  return data;
}

// ---------------------------------------------------------------------------
// Inventory + refunds (unused bundles → back to balance)
// ---------------------------------------------------------------------------
export async function getInventory(): Promise<any[]> {
  const { data } = await client().get("/inventory");
  return Array.isArray(data) ? data : Array.isArray(data?.inventory) ? data.inventory : [];
}

export async function refundInventory(usageId: number, quantity = 1): Promise<any> {
  const { data } = await client().post("/inventory/refund", { usageId, quantity });
  return data;
}

// ---------------------------------------------------------------------------
// Organisation (balance / spend caps)
// ---------------------------------------------------------------------------
export interface EsimGoOrganisation {
  id: string;
  name: string;
  currency: string;
  balance: number;
  minimumSpend: number;
  maxSpend: number;
  prepaid: boolean;
  callbackUrl: string;
  groups: string[];
  [k: string]: any;
}

export async function getOrganisation(): Promise<EsimGoOrganisation | null> {
  const { data } = await client().get("/organisation");
  const org = Array.isArray(data?.organisations) ? data.organisations[0] : data;
  return (org ?? null) as EsimGoOrganisation | null;
}

export async function getOrganisationGroups(): Promise<any[]> {
  const { data } = await client().get("/organisation/groups");
  return Array.isArray(data?.groups) ? data.groups : [];
}

// ---------------------------------------------------------------------------
// Webhooks (V3 callbacks)
// ---------------------------------------------------------------------------
/**
 * Verify the V3 callback signature. The HMAC key is the API KEY (NOT a
 * separate secret) and the signed bytes are the RAW request body.
 * Header: X-Signature-SHA256, value: base64 digest.
 */
export function verifyEsimGoWebhookSignature(rawBody: Buffer | string, signatureHeader: string | undefined): boolean {
  const key = currentApiKey();
  if (!key || !signatureHeader) return false;
  try {
    const expected = crypto.createHmac("sha256", key).update(rawBody).digest("base64");
    const given = String(signatureHeader).trim();
    if (given.length !== expected.length) return false;
    return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(given));
  } catch {
    return false;
  }
}

/** Ask eSIM Go to resend a failed callback by its X-Webhook-Id. */
export async function retryWebhook(webhookId: string): Promise<any> {
  const { data } = await client().post(`/webhooks/${encodeURIComponent(webhookId)}/retry`);
  return data;
}

/** eSIM status values seen on esims[] + ProfileStatusChange callbacks. */
export const ESIM_GO_STATUS = {
  released: "RELEASED",       // profile downloaded / ready to install
  active: "ACTIVE",           // attached + usable
  suspended: "SUSPENDED",
  disabled: "DISABLED",
  deleted: "DELETED",
} as const;

/** Build the standard LPA activation code from the SM-DP+ tuple. */
export function activationCode(smdpAddress: string, matchingId: string): string {
  return `LPA:1$${smdpAddress}$${matchingId}`;
}
