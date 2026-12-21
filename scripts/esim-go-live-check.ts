/**
 * eSIM Go LIVE sanity check — read-only + free validate, NO real purchase.
 *
 *   npx tsx scripts/esim-go-live-check.ts
 *
 * Uses ESIM_GO_API_KEY from the environment (or .env). Verifies:
 *   1. Key accepted (GET /organisation) + balance state (prepaid USD)
 *   2. Catalogue reachable + bundle count + NGN price sample
 *   3. Free order validate for the cheapest bundle (valid flag semantics:
 *      valid=false with balance 0 means "cannot cover" — top up to fix)
 *   4. Webhook callback URL currently registered on the org
 *
 * Exit code 0 = key + catalogue healthy (even when balance is 0); 1 = real failure.
 */
import fs from "fs";
import path from "path";

// Load .env the same way the server does (no dependency on dotenv internals).
const envPath = path.resolve(process.cwd(), ".env");
if (fs.existsSync(envPath) && !process.env.ESIM_GO_API_KEY) {
  for (const line of fs.readFileSync(envPath, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}

const KEY = (process.env.ESIM_GO_API_KEY || "").trim();
const BASE = (process.env.ESIM_GO_BASE_URL || "https://api.esim-go.com/v2.5").trim();

if (!KEY) {
  console.error("ESIM_GO_API_KEY is not set (env or .env) — nothing to check.");
  process.exit(1);
}

const H = { "X-API-Key": KEY };
async function get(pathname: string): Promise<{ status: number; body: any }> {
  const res = await fetch(`${BASE}${pathname}`, { headers: H, signal: AbortSignal.timeout(30_000) });
  const text = await res.text();
  try { return { status: res.status, body: JSON.parse(text) }; } catch { return { status: res.status, body: text }; }
}
async function post(pathname: string, body: any): Promise<{ status: number; body: any }> {
  const res = await fetch(`${BASE}${pathname}`, {
    method: "POST", headers: { ...H, "Content-Type": "application/json" },
    body: JSON.stringify(body), signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  try { return { status: res.status, body: JSON.parse(text) }; } catch { return { status: res.status, body: text }; }
}

let healthy = true;

// 1. Organisation
const org = await get("/organisation");
if (org.status !== 200) {
  console.error(`✗ organisation: HTTP ${org.status}`, org.body);
  process.exit(1);
}
const o = org.body?.organisations?.[0] || org.body || {};
console.log(`✓ organisation: ${o.name} (id ${o.id}, ${o.country})`);
console.log(`  balance: $${o.balance} (prepaid=${o.prepaid}, minSpend=${o.minimumSpend}, maxSpend=${o.maxSpend})`);
console.log(`  groups: ${(o.groups || []).join(", ")}`);
if (Number(o.balance) <= 0) {
  console.log("  ⚠ balance is $0 — live purchases will fail validation until the account is topped up in the eSIM Go portal.");
}
const callback = String(o.callbackUrl || "");
console.log(`  callbackUrl: ${callback || "(NOT SET — register https://api.metricorex.com/api/webhook/esim-go in the portal)"}`);

// 2. Catalogue
const cat = await get("/catalogue");
const bundles: any[] = Array.isArray(cat.body?.bundles) ? cat.body.bundles : [];
if (cat.status !== 200 || bundles.length === 0) {
  console.error(`✗ catalogue: HTTP ${cat.status}, bundles=${bundles.length}`);
  healthy = false;
} else {
  const cheapest = [...bundles].sort((a, b) => a.price - b.price)[0];
  const isos = new Set(bundles.flatMap((b: any) => (b.countries || []).map((c: any) => c.iso)));
  console.log(`✓ catalogue: ${bundles.length} bundles across ${isos.size} countries`);
  console.log(`  cheapest: ${cheapest.name} — $${cheapest.price} (${cheapest.dataAmount}MB / ${cheapest.duration}${cheapest.durationUnit?.[0]})`);
  console.log(`  sample NGN price @₦1,500/$ + 10% markup: ₦${Math.round(cheapest.price * 1500 * 1.1 * 100) / 100}`);
  console.log(`  Nigeria in catalogue: ${isos.has("NG") ? "yes" : "NO (ask eSIM Go to enable NG bundles on the account)"}`);
}

// 3. Free validate (never charges the balance)
if (bundles.length) {
  const cheapest = [...bundles].sort((a, b) => a.price - b.price)[0];
  const v = await post("/orders", { type: "validate", assign: true, order: [{ type: "bundle", item: cheapest.name, quantity: 1 }] });
  if (v.status === 200) {
    console.log(`✓ validate ${cheapest.name}: valid=${v.body?.valid} total=$${v.body?.total} ${v.body?.valid === false ? "(invalid while balance cannot cover it — top up)" : ""}`);
  } else {
    console.error(`✗ validate: HTTP ${v.status}`, v.body);
    healthy = false;
  }
}

// 4. Webhook surface self-test note
console.log("");
console.log("Webhook URL to register in the eSIM Go portal (Callback Version = V3):");
console.log("  https://api.metricorex.com/api/webhook/esim-go");
console.log("Signature: base64(HMAC_SHA256(ESIM_GO_API_KEY, raw body)) in X-Signature-SHA256; dedup via X-Webhook-Id.");

process.exit(healthy ? 0 : 1);
