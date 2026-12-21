import { query } from "../db";

/**
 * Unified webhook feed logger — squad / monnify / flutterwave (generic router)
 * plus prestmit / bitnob / stablecoin / sogo / livekit (personal + calling
 * webhooks) all land in `squad_webhooks` so the Admin Console "Webhooks"
 * screen shows ONE feed with the per-provider report.
 *
 * WHY THIS EXISTS. The previous loggers (one per route file) swallowed insert
 * failures with a console.warn. When the deployed table drifted (missing
 * extended columns after a partial migration / manual restore), every personal
 * webhook insert failed INVISIBLY — the admin Prestmit report froze at its
 * last successful event and looked like "the webhook report stopped coming".
 *
 * Contract:
 *  · Logging must NEVER break webhook processing — all failures are caught.
 *  · Events must LAND even when the extended columns are broken — tiered
 *    fallbacks degrade to the base (event_type, payload, status) shape.
 *  · Failures are LOUD — the DB error is logged once per distinct message
 *    with a [webhook-log] prefix so `docker logs` / Render logs show WHY.
 */

const LOG_STATUSES = ["processed", "duplicate", "ignored", "rejected", "failed"] as const;
export type WebhookLogStatus = (typeof LOG_STATUSES)[number];

let columnsEnsured = false;
const warnedErrors = new Set<string>();

/** Idempotent, once-per-process: guarantee the extended feed columns exist.
 *  The base table (db.ts) only ships event_type/payload/status/created_at —
 *  provider/reference/signature_valid/error come from migrations.ts. If
 *  migrations were skipped on a hand-restored database, the full INSERT would
 *  fail forever; this self-heals that class of drift. */
export async function ensureWebhookLogColumns(): Promise<void> {
  if (columnsEnsured) return;
  try {
    await query(`ALTER TABLE squad_webhooks ADD COLUMN IF NOT EXISTS provider VARCHAR(50) DEFAULT 'squad'`);
    await query(`ALTER TABLE squad_webhooks ADD COLUMN IF NOT EXISTS reference VARCHAR(160)`);
    await query(`ALTER TABLE squad_webhooks ADD COLUMN IF NOT EXISTS signature_valid BOOLEAN`);
    await query(`ALTER TABLE squad_webhooks ADD COLUMN IF NOT EXISTS error TEXT`);
    await query(`CREATE INDEX IF NOT EXISTS idx_squad_webhooks_created_at ON squad_webhooks(created_at DESC)`);
    await query(`CREATE INDEX IF NOT EXISTS idx_squad_webhooks_provider ON squad_webhooks(provider)`);
    columnsEnsured = true;
  } catch (e: any) {
    // Permissions/drift — the tiered fallback below still lands the event.
    warnOnce(`column ensure failed: ${e?.message}`);
  }
}

function warnOnce(message: string): void {
  if (warnedErrors.has(message)) return;
  warnedErrors.add(message);
  console.error(`[webhook-log] ${message}`);
}

/**
 * Record a provider webhook event on the admin feed. Never throws.
 * Degradation ladder: full row → base+provider → base (feed still counts it,
 * provider attribution falls back to COALESCE(provider,'squad') server-side).
 */
export async function logWebhookEvent(input: {
  provider: string;
  eventType?: string | null;
  reference?: string | null;
  payload?: any;
  status?: WebhookLogStatus;
  signatureValid?: boolean | null;
  error?: string | null;
}): Promise<void> {
  const eventType = String(input.eventType || "unknown").slice(0, 160);
  const payloadJson = JSON.stringify(input.payload ?? {});
  const status: WebhookLogStatus = LOG_STATUSES.includes((input.status || "processed") as WebhookLogStatus)
    ? (input.status || "processed")
    : "processed";
  const provider = String(input.provider || "unknown").slice(0, 40);
  const reference = String(input.reference || "").slice(0, 160) || null;
  const signatureValid = input.signatureValid === undefined ? null : input.signatureValid;
  const error = input.error ? String(input.error).slice(0, 2000) : null;

  try {
    await ensureWebhookLogColumns();
    await query(
      `INSERT INTO squad_webhooks (event_type, payload, status, provider, reference, signature_valid, error)
       VALUES ($1, $2::jsonb, $3, $4, $5, $6, $7)`,
      [eventType, payloadJson, status, provider, reference, signatureValid, error],
    );
  } catch (fullErr: any) {
    // Extended columns unavailable/dead — degrade so the event still lands.
    try {
      await query(
        `INSERT INTO squad_webhooks (event_type, payload, status, provider)
         VALUES ($1, $2::jsonb, $3, $4)`,
        [eventType, payloadJson, status, provider],
      );
      warnOnce(`full insert failed (${fullErr?.message}) — degraded to base+provider columns for ${provider}`);
    } catch (provErr: any) {
      try {
        await query(
          `INSERT INTO squad_webhooks (event_type, payload, status)
           VALUES ($1, $2::jsonb, $3)`,
          [eventType, payloadJson, status],
        );
        warnOnce(`provider insert failed (${provErr?.message}) — degraded to base columns for ${provider}`);
      } catch (baseErr: any) {
        warnOnce(`ALL inserts failed for ${provider} ${eventType}: ${baseErr?.message}`);
      }
    }
  }
}
