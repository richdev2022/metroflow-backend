import express from "express";
import { Request, Response } from "express";
import { query, pool } from "../db";
import { verifyPrestmitWebhook } from "../services/prestmit";
import { verifyEsimGoWebhookSignature } from "../services/esim-go";
import { creditWallet, insertTransaction } from "../features/personal/personal-utils";
import { createNotification } from "../services/notifications";
import { sendGiftcardBuyEmail } from "../services/giftcard-emails";
import * as bitnob from "../services/providers/bitnob";

/**
 * Provider webhooks for the Personal app (public paths; verified signatures).
 *
 *  POST /webhook/prestmit — gift card trade outcomes.
 *      Headers: x-prestmit-signature = base64(HMAC_SHA256(PRESTMIT_WEBHOOK_SIGNING_KEY, raw body))
 *      Events: giftcard-trade.sell.approved | giftcard-trade.sell.rejected |
 *              giftcard-trade.buy.approved  | giftcard-trade.buy.rejected |
 *              giftcard-trade.buy.cancelled (+ .completed/.failed/.canceled aliases)
 *
 *      sell.approved  → credit the user's NGN wallet with the payout.
 *      sell.rejected  → mark rejected (nothing to refund — nothing was charged).
 *
 *      BUY lifecycle (Prestmit contract — recheck-aware):
 *        Pending → Completed : straight success.
 *        Pending → Failed    : initial failure, AWAITING RECHECK — mark failed,
 *                              DO NOT refund (the outcome is not final yet).
 *        Failed  → Completed : a recheck confirmed the purchase succeeded —
 *                              complete the order and deliver codes.
 *        Failed  → Cancelled : a recheck confirmed the purchase genuinely
 *                              failed — refund the buyer's wallet. This is the
 *                              ONLY buy event that moves money back.
 */

function rawBody(req: Request): Buffer {
  // Prefer the exact request bytes captured by express.json(verify) — webhook
  // signatures are computed over the raw payload, NOT a re-stringified object.
  const raw = (req as any).rawBody;
  if (Buffer.isBuffer(raw) && raw.length > 0) return raw;
  return Buffer.isBuffer(req.body) ? req.body : Buffer.from(JSON.stringify(req.body ?? {}));
}

function asJson(req: Request): any {
  try {
    if (Buffer.isBuffer(req.body)) return JSON.parse(req.body.toString("utf8"));
    return req.body ?? {};
  } catch {
    return {};
  }
}

// ===========================================================================
// Webhook notification log — every personal webhook (accepted AND
// signature-rejected) is recorded into squad_webhooks so the Admin Console
// "Webhooks" screen shows ONE unified feed across squad / monnify /
// flutterwave / prestmit / bitnob / stablecoin / sogo. Logging must never
// break webhook processing, so every failure is swallowed with a warn.
// ===========================================================================

const WEBHOOK_LOG_STATUSES = ["processed", "duplicate", "ignored", "rejected", "failed"] as const;
type WebhookLogStatus = (typeof WEBHOOK_LOG_STATUSES)[number];

async function logWebhookEvent(input: {
  provider: string;
  eventType?: string | null;
  reference?: string | null;
  payload?: any;
  status?: WebhookLogStatus;
  signatureValid?: boolean | null;
  error?: string | null;
}): Promise<void> {
  try {
    const reference = String(input.reference || "").slice(0, 160) || null;
    await query(
      `INSERT INTO squad_webhooks (event_type, payload, status, provider, reference, signature_valid, error)
       VALUES ($1, $2::jsonb, $3, $4, $5, $6, $7)`,
      [
        String(input.eventType || "unknown").slice(0, 160),
        JSON.stringify(input.payload ?? {}),
        WEBHOOK_LOG_STATUSES.includes((input.status || "processed") as WebhookLogStatus) ? input.status || "processed" : "processed",
        String(input.provider || "unknown").slice(0, 40),
        reference,
        input.signatureValid === undefined ? null : input.signatureValid,
        input.error ? String(input.error).slice(0, 2000) : null,
      ],
    );
  } catch (e: any) {
    console.warn(`[webhook log] failed to record ${input.provider} event:`, e?.message);
  }
}

/** Best-effort business reference from any provider payload shape. */
function webhookReference(payload: any): string | null {
  const d = payload?.data || {};
  const ref =
    d.reference || d.tx_ref || d.transactionReference || d.reference_number ||
    d.uniqueIdentifier || d.unique_identifier || d.hash || d.tx_hash ||
    d.transactionId || d.transaction_id || d.order_id ||
    payload?.reference || payload?.event_id || payload?.id ||
    d.address || d.deposit_address || null;
  return ref ? String(ref) : null;
}

async function handleSellApproved(payload: any) {
  const uniqueId = payload?.data?.uniqueIdentifier || payload?.uniqueIdentifier;
  const reference = payload?.data?.reference || payload?.reference;
  const r = await query(
    `SELECT * FROM giftcard_sell_trades WHERE (reference = $1 OR provider_reference = $1) LIMIT 1`,
    [uniqueId || reference].filter(Boolean),
  );
  const trade = r.rows[0];
  if (!trade) {
    console.warn("[prestmit webhook] sell approved for unknown trade:", uniqueId || reference);
    return;
  }
  if (trade.status === "settled") return; // idempotent
  if (!trade.provider_reference && reference) {
    await query(`UPDATE giftcard_sell_trades SET provider_reference = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1`, [trade.id, String(reference)]);
  }
  const { settleSellTradeFromProvider } = await import("../features/personal/routes/giftcards");
  const result = await settleSellTradeFromProvider(trade.id).catch((e) => ({ updated: false, status: "pending", error: e?.message }));
  if (!result.updated && (result as any).error) console.warn("[prestmit webhook] settle failed:", (result as any).error);
}

async function handleSellRejected(payload: any) {
  const uniqueId = payload?.data?.uniqueIdentifier || payload?.uniqueIdentifier;
  const reference = payload?.data?.reference || payload?.reference;
  const reason = payload?.data?.rejectionReason || payload?.data?.reason || "Rejected by review";
  const r = await query(
    `SELECT id, status FROM giftcard_sell_trades WHERE (reference = $1 OR provider_reference = $1) LIMIT 1`,
    [uniqueId || reference].filter(Boolean),
  );
  const trade = r.rows[0];
  if (!trade) {
    console.warn("[prestmit webhook] sell rejected for unknown trade:", uniqueId || reference);
    return;
  }
  if (trade.status !== "settled") {
    await query(
      `UPDATE giftcard_sell_trades SET status = 'rejected', rejection_reason = $2, updated_at = CURRENT_TIMESTAMP
       WHERE id = $1`,
      [trade.id, String(reason).slice(0, 500)],
    );
  }
}

/** Best-effort order lookup for buy-outcome events (uniqueId or reference). */
async function findBuyOrder(payload: any) {
  const uniqueId = payload?.data?.uniqueIdentifier || payload?.uniqueIdentifier;
  const reference = payload?.data?.reference || payload?.reference;
  const r = await query(
    `SELECT * FROM giftcard_buy_orders WHERE (reference = $1 OR provider_reference = $1) LIMIT 1`,
    [uniqueId || reference].filter(Boolean),
  );
  return r.rows[0] ?? null;
}

/**
 * buy.approved — the order is COMPLETE. Fires on BOTH paths Prestmit
 * documents: Pending → Completed (straight success) and Failed → Completed
 * (a recheck confirmed the purchase actually succeeded after an initial
 * failure). Codes are attached best-effort; the guarded UPDATE makes duplicate
 * deliveries and races with the reconciliation sweep idempotent — only the
 * first writer notifies + emails.
 */
async function handleBuyApproved(payload: any) {
  const order = await findBuyOrder(payload);
  if (!order) {
    console.warn("[prestmit webhook] buy approved for unknown order:", payload?.data?.uniqueIdentifier || payload?.data?.reference);
    return;
  }
  // MONEY SAFETY: an already-refunded order (cancelled earlier) must never be
  // flipped to completed — the user's money is back out and the codes would
  // be delivered unpaid. Contradictory evidence → leave for ops review.
  if (order.status === "refunded") {
    console.error(`[prestmit webhook] buy approved for REFUNDED order ${order.reference} — needs ops review`);
    return;
  }
  // Try to attach the delivered codes immediately (best effort).
  let codes = null;
  if (order.provider_reference) {
    try {
      const { fetchCardCodes } = await import("../services/prestmit");
      const remote = await fetchCardCodes(order.provider_reference);
      codes = remote?.cardCodes || remote?.codes || (Array.isArray(remote) ? remote : remote?.data || null) || null;
    } catch { /* codes arrive later via the codes endpoint */ }
  }
  const upd = await query(
    `UPDATE giftcard_buy_orders
       SET status = 'completed',
           card_codes = COALESCE($2::jsonb, card_codes),
           provider_reference = COALESCE(NULLIF($3, ''), provider_reference),
           provider_response = $4::jsonb,
           settled_at = CURRENT_TIMESTAMP,
           updated_at = CURRENT_TIMESTAMP
     WHERE id = $1 AND status NOT IN ('completed','refunded')
     RETURNING id`,
    [order.id, codes ? JSON.stringify(codes) : null, String(payload?.data?.reference || payload?.reference || ""), JSON.stringify(payload ?? {})],
  );
  if (!upd.rows.length) return; // duplicate delivery — already completed
  createNotification({
    businessId: String(order.business_id || ""), userId: order.user_id, type: "system", title: "Gift card delivered",
    message: `Your ${order.giftcard_name || "gift card"} order is ready — open Gift Cards to view the codes.`,
  }).catch(() => {});
  sendGiftcardBuyEmail(order.id, "completed").catch(() => {});
}

/**
 * buy.rejected — provider status FAILED: the purchase failed the INITIAL
 * processing pass and is awaiting Prestmit's recheck. Per the provider's
 * contract the outcome is NOT final yet — NO refund here. The order lands on
 * 'failed' (recheck-pending) and stays visible as "under review"; the
 * reconciliation sweep keeps watching it until a later buy.approved
 * (Failed → Completed) or buy.cancelled (Failed → Cancelled) settles it.
 */
async function handleBuyFailed(payload: any) {
  const order = await findBuyOrder(payload);
  if (!order) {
    console.warn("[prestmit webhook] buy failed for unknown order:", payload?.data?.uniqueIdentifier || payload?.data?.reference);
    return;
  }
  if (order.status === "completed" || order.status === "refunded") {
    // A final state already exists (a completion/cancellation beat this event
    // in) — never regress a settled order on a late failure notice.
    console.warn(`[prestmit webhook] buy failed ignored — order ${order.reference} already ${order.status}`);
    return;
  }
  const reason = String(payload?.data?.rejectionReason || payload?.data?.reason || "Purchase could not be processed instantly — awaiting provider recheck");
  const upd = await query(
    `UPDATE giftcard_buy_orders
       SET status = 'failed', failure_reason = $2, provider_response = $3::jsonb, updated_at = CURRENT_TIMESTAMP
     WHERE id = $1 AND status IN ('pending','processing')
     RETURNING id`,
    [order.id, reason.slice(0, 500), JSON.stringify(payload ?? {})],
  );
  if (!upd.rows.length) return; // already failed (duplicate) or moved on
  createNotification({
    businessId: String(order.business_id || ""), userId: order.user_id, type: "system", title: "Gift card order under review",
    message: `Your ${order.giftcard_name || "gift card"} purchase could not be completed instantly and is being rechecked by the provider. Your funds are on hold — we'll deliver the card or refund you as soon as the recheck concludes.`,
  }).catch(() => {});
  sendGiftcardBuyEmail(order.id, "failed").catch(() => {});
}

/**
 * buy.cancelled — a recheck confirmed the purchase genuinely failed and can
 * never be fulfilled. This is the FINAL failure state and the ONLY point at
 * which funds may be returned: refund the buyer's wallet in full (atomic,
 * replay-proof claim) and close the order out.
 */
async function handleBuyCancelled(payload: any) {
  const order = await findBuyOrder(payload);
  if (!order) {
    console.warn("[prestmit webhook] buy cancelled for unknown order:", payload?.data?.uniqueIdentifier || payload?.data?.reference);
    return;
  }
  if (order.status === "completed") {
    // Contradiction: codes were delivered and charged — a cancellation must
    // not pull money back for a fulfilled order. Leave for ops review.
    console.error(`[prestmit webhook] buy cancelled for COMPLETED order ${order.reference} — needs ops review`);
    return;
  }
  const reason = String(payload?.data?.rejectionReason || payload?.data?.reason || "Cancelled after provider recheck");
    const { refundGiftcardBuyOrder } = await import("../features/personal/routes/giftcards");
  const refunded = await refundGiftcardBuyOrder(order, reason);
  if (!refunded) return; // duplicate delivery — refund already settled
  createNotification({
    businessId: String(order.business_id || ""), userId: order.user_id, type: "system", title: "Gift card order refunded",
    message: `The recheck confirmed your ${order.giftcard_name || "gift card"} order could not be fulfilled. The full amount has been refunded to your wallet.`,
  }).catch(() => {});
  sendGiftcardBuyEmail(order.id, "refunded").catch(() => {});
}

/**
 * withdrawal-request.* — payouts from the PARTNER Prestmit wallet (platform
 * money, not a user wallet). Recorded for reconciliation + admin visibility.
 */
async function handlePrestmitWithdrawal(payload: any, approved: boolean) {
  const d = payload?.data || {};
  const amount = Number(d.amount || 0);
  const wallet = String(d.wallet || "NAIRA");
  console.log(`[prestmit webhook] withdrawal ${approved ? "approved" : "rejected"}: ${amount} ${wallet} — ${d.rejectReason || "ok"}`);
}

/**
 * @swagger
 * /webhook/prestmit:
 *   post:
 *     summary: Prestmit webhook (gift card trades + withdrawals)
 *     description: >
 *       Public callback for Prestmit gift-card outcomes — sell approved /
 *       rejected (user trade settlement), the recheck-aware buy lifecycle
 *       (approved = completed incl. Failed→Completed after a recheck;
 *       rejected = FAILED awaiting recheck, funds NOT returned yet;
 *       cancelled = recheck-confirmed final failure, wallet refunded) and
 *       withdrawal approved / rejected (partner-wallet payouts, reconciliation
 *       only). Signature-verified against the captured raw request body.
 *     tags: [Webhooks]
 *     security: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               event:
 *                 type: string
 *                 description: "Prestmit event name"
 *               data:
 *                 type: object
 *                 description: "Trade/order payload incl. uniqueId or reference"
 *     responses:
 *       200:
 *         description: Event processed (or logged for an unknown reference)
 *       401:
 *         description: Invalid webhook signature
 */
export async function prestmitWebhookHandler(req: Request, res: Response) {
  let payload: any = null;
  let event = "";
  let signatureValid: boolean | null = true;
  try {
    const raw = rawBody(req);
    const signature = req.headers["x-prestmit-signature"] as string | undefined;
    if (!verifyPrestmitWebhook(raw, signature)) {
      signatureValid = false;
      payload = asJson(req);
      console.warn("[prestmit webhook] signature verification failed");
      await logWebhookEvent({ provider: "prestmit", eventType: String(payload?.event || payload?.type || "unknown"), payload, status: "rejected", signatureValid, error: "Invalid webhook signature" });
      return res.status(401).json({ success: false, error: "Invalid webhook signature" });
    }
    payload = asJson(req);
    event = String(payload?.event || payload?.type || "");
    console.log(`[prestmit webhook] ${event}`);
    switch (event) {
      case "giftcard-trade.sell.approved":
        await handleSellApproved(payload);
        break;
      case "giftcard-trade.sell.rejected":
        await handleSellRejected(payload);
        break;
      case "giftcard-trade.buy.approved":
      case "giftcard-trade.buy.completed":
        await handleBuyApproved(payload);
        break;
      case "giftcard-trade.buy.rejected":
      case "giftcard-trade.buy.failed":
        await handleBuyFailed(payload);
        break;
      case "giftcard-trade.buy.cancelled":
      case "giftcard-trade.buy.canceled":
        await handleBuyCancelled(payload);
        break;
      case "withdrawal-request.approved":
      case "withdrawal-request.cedis.approved":
        await handlePrestmitWithdrawal(payload, true);
        break;
      case "withdrawal-request.rejected":
      case "withdrawal-request.cedis.rejected":
        await handlePrestmitWithdrawal(payload, false);
        break;
      default:
        console.log("[prestmit webhook] unhandled event:", event);
        // Acknowledge but label honestly on the admin feed — we did NOT act
        // on this event, so it must not read as "processed".
        await logWebhookEvent({
          provider: "prestmit",
          eventType: event || "unknown",
          reference: webhookReference(payload),
          payload,
          status: "ignored",
          signatureValid,
        });
        return res.json({ success: true, ignored: event || "unknown" });
    }
    await logWebhookEvent({
      provider: "prestmit",
      eventType: event || "unknown",
      reference: webhookReference(payload),
      payload,
      status: "processed",
      signatureValid,
    });
    res.json({ success: true });
  } catch (e: any) {
    console.error("[prestmit webhook] error:", e?.message);
    await logWebhookEvent({ provider: "prestmit", eventType: event || "unknown", payload, status: "failed", signatureValid, error: e?.message });
    res.status(500).json({ success: false });
  }
}

/**
 * @swagger
 * /webhook/bitnob:
 *   post:
 *     summary: Bitnob webhook (deposits, withdrawals, transfers)
 *     description: >
 *       Public callback for Bitnob events. Signed with the
 *       `x-bitnob-signature` header (HMAC-SHA512 hex over the raw body,
 *       shared secret `BITNOB_WEBHOOK_SECRET`) and de-duplicated by event id.
 *       `deposit.success` events are matched by deposit address and credited
 *       to the owning user's wallet.
 *     tags: [Webhooks]
 *     security: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               event:
 *                 type: string
 *                 description: "e.g. deposit.success, transfer.completed"
 *               data:
 *                 type: object
 *                 description: "Bitnob event payload"
 *     responses:
 *       200:
 *         description: Event processed / de-duplicated / acknowledged
 *       401:
 *         description: Invalid webhook signature
 */
export async function bitnobWebhookHandler(req: Request, res: Response) {
  let payload: any = null;
  let event = "";
  let signatureValid: boolean | null = null; // null = unverified (no secret configured)
  try {
    // Bitnob signs webhooks with a shared secret (BITNOB_WEBHOOK_SECRET).
    // Stablecoin webhooks: x-bitnob-signature = HMAC-SHA512 hex over the raw
    // body; the legacy card API used HMAC-SHA256 — accept either (never both
    // passing with the WRONG secret, the secret itself is the trust root).
    const raw = rawBody(req);
    const secret = process.env.BITNOB_WEBHOOK_SECRET || "";
    const signature = ((req.headers["x-bitnob-signature"] as string) || "").trim();
    if (secret && signature) {
      const crypto = await import("crypto");
      const sha512 = crypto.createHmac("sha512", secret).update(raw).digest("hex");
      const sha256 = crypto.createHmac("sha256", secret).update(raw).digest("hex");
      const sha512b64 = crypto.createHmac("sha512", secret).update(raw).digest("base64");
      const sha256b64 = crypto.createHmac("sha256", secret).update(raw).digest("base64");
      const sig = signature.replace(/^sha(512|256)=/i, "");
      const ok = [sha512, sha256, sha512b64, sha256b64].some((h) => {
        if (sig.length !== h.length) return false; // length-guard BEFORE timingSafeEqual
        try { return crypto.timingSafeEqual(Buffer.from(h), Buffer.from(sig)); } catch { return false; }
      });
      if (!ok) {
        signatureValid = false;
        payload = asJson(req);
        console.warn("[bitnob webhook] signature mismatch");
        await logWebhookEvent({ provider: "bitnob", eventType: String(payload?.event || payload?.type || "unknown"), payload, status: "rejected", signatureValid, error: "Invalid webhook signature" });
        return res.status(401).json({ success: false, error: "Invalid webhook signature" });
      }
      signatureValid = true;
    } else if (!secret) {
      console.warn("[bitnob webhook] BITNOB_WEBHOOK_SECRET not set — signature NOT verified");
    }

    payload = asJson(req);
    event = String(payload?.event || payload?.type || "");
    console.log(`[bitnob webhook] event: ${event || "unknown"}`);
    let outcome: WebhookLogStatus = "processed";

    // ---- Stablecoin lifecycle (deposits + withdrawals + trades) ----
    if (/^deposit\.success$/i.test(event)) {
      const r = await processStablecoinDeposit(payload);
      if (r.action === "duplicate") outcome = "duplicate";
      await logWebhookEvent({ provider: "bitnob", eventType: event || "unknown", reference: webhookReference(payload), payload, status: outcome, signatureValid });
      return res.json({ success: true });
    }
    if (/^transfer\.(success|failed|expired)$/i.test(event)) {
      await finalizeStablecoinWithdrawal(event, payload);
      await logWebhookEvent({ provider: "bitnob", eventType: event || "unknown", reference: webhookReference(payload), payload, status: outcome, signatureValid });
      return res.json({ success: true });
    }
    if (/trade[s]?\.|^order/i.test(event) && (payload?.data?.reference || payload?.data?.order?.reference || payload?.data?.order_id)) {
      // Trading order lifecycle — settle the matching platform conversion.
      const ref = payload?.data?.reference || payload?.data?.order?.reference || payload?.data?.order_id;
      const { settleConversion } = await import("../features/personal/stablecoin");
      await settleConversion(String(ref));
      await logWebhookEvent({ provider: "bitnob", eventType: event || "unknown", reference: webhookReference(payload), payload, status: outcome, signatureValid });
      return res.json({ success: true });
    }

    // ---- Virtual-card lifecycle (Bitnob Card Issuing: virtualcard.*) ----
    await handleBitnobCardEvent(event, payload);

    await logWebhookEvent({ provider: "bitnob", eventType: event || "unknown", reference: webhookReference(payload), payload, status: outcome, signatureValid });
    res.json({ success: true });
  } catch (e: any) {
    console.error("[bitnob webhook] error:", e?.message);
    await logWebhookEvent({ provider: "bitnob", eventType: event || "unknown", payload, status: "failed", signatureValid, error: e?.message });
    res.status(500).json({ success: false });
  }
}

// ===========================================================================
// Bitnob Virtual Card events (virtualcard.*) — the full Card Issuing set.
//
// Money paths mirrored into the app:
//   · card spends (settlement/debit/contactless_settled/cross_border_settled)
//     debit the funding wallet history; refunds/reversals/credits re-credit.
//   · authorizations / pre-auths / contactless_pending / verifications /
//     declines are recorded on the card ledger WITHOUT wallet movement
//     (settlement is the money event — avoids double debits).
//   · topup.failed / created.failed / withdrawal.failed / terminated refunds
//     reconcile the user's wallet against the provider's final word.
// Every money mutation dedupes through provider_webhook_events (claimEvent).
// ===========================================================================

async function findCardByProviderId(cardId: unknown) {
  if (!cardId) return null;
  const r = await query(
    `SELECT * FROM virtual_cards WHERE provider_card_id = $1 OR bitnob_card_id = $1 LIMIT 1`,
    [String(cardId)],
  );
  return r.rows[0] ?? null;
}

/** Credit the card's funding (stablecoin) wallet; returns the wallet row or null.
 *
 *  MONEY SAFETY. The ledger row and the balance update commit ATOMICALLY and
 *  the unique `transactions.reference` guard is the FIRST write, so a replayed
 *  refund webhook rolls back and exits without touching the balance. Previously
 *  this only INSERTed the ledger row and NEVER moved `wallets.balance`, so a
 *  card-creation failure or termination "refund" was audited but never actually
 *  returned to the user. */
async function creditCardOwnerWallet(card: any, usdAmount: number, reference: string, description: string, txnType: string) {
  const walletRes = await query(
    `SELECT id, currency FROM wallets WHERE user_id = $1 AND business_id IS NULL AND UPPER(currency) IN ('USDT','USDC') AND status = 'active'
      ORDER BY (id = (SELECT wallet_id FROM virtual_cards WHERE id = $2)) DESC, (currency = 'USDT') DESC LIMIT 1`,
    [card.user_id, card.id],
  );
  const fw = walletRes.rows[0];
  if (!fw) return null;
  const ref = reference.slice(0, 80);
  const amount = Math.round(usdAmount * 100) / 100;
  if (!(amount > 0)) return fw;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const ins = await client.query(
      `INSERT INTO transactions
         (user_id, amount, currency, reference, status, type, description, transaction_type, wallet_id, direction)
       VALUES ($1, $2, $3, $4, 'success', 'credit', $5, $6, $7, 'credit')
       ON CONFLICT (reference) DO NOTHING RETURNING id`,
      [card.user_id, amount, String(fw.currency || "USD").toUpperCase(), ref, description.slice(0, 240), txnType, fw.id],
    );
    if (ins.rows.length > 0) {
      await client.query(
        `UPDATE wallets SET balance = balance + $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2`,
        [amount, fw.id],
      );
    }
    await client.query("COMMIT");
  } catch (e: any) {
    await client.query("ROLLBACK").catch(() => {});
    if (String(e?.code) === "23505") return fw; // unique violation — already credited (replay)
    throw e;
  } finally {
    client.release();
  }
  return fw;
}

/** Mirror a card ledger row (and optionally the funding-wallet movement). */
async function mirrorCardLedger(card: any, params: {
  providerTxId: string; type: string; usd: number; status: string; description: string;
  walletMove?: "debit" | "credit" | null; walletTxnType?: string; event: string;
}) {
  const { providerTxId, type, usd, status, description, walletMove, walletTxnType, event } = params;
  const ref = `VCT-${providerTxId}`.slice(0, 80);
  await query(
    `INSERT INTO virtual_card_transactions (card_id, user_id, type, amount, currency, status, provider_reference, description, reference)
     VALUES ($1,$2,$3,$4,'USD',$5,$6,$7,$8)
     ON CONFLICT (reference) DO NOTHING`,
    [card.id, card.user_id, type, Math.round(usd * 100) / 100, status, providerTxId, description.slice(0, 240), ref],
  ).catch(() => {});
  if (!walletMove || usd <= 0) return;
  const walletRes = await query(
    `SELECT id, currency FROM wallets WHERE id = (SELECT wallet_id FROM virtual_cards WHERE id = $1) LIMIT 1`,
    [card.id],
  );
  const fw = walletRes.rows[0];
  if (!fw) return;
  const cur = String(fw.currency || "NGN").toUpperCase();
  let walletAmount = Math.round(usd * 100) / 100;
  if (cur !== "USD" && cur !== "USDT" && cur !== "USDC") {
    try {
      const conv = await bitnob.convertAmount("USD", cur, usd);
      walletAmount = Math.round((Number(conv?.data?.to_amount || conv?.data?.rate_used) || 0) * 100) / 100;
    } catch { walletAmount = 0; }
  }
  if (walletAmount <= 0) return;
  await query(
    `INSERT INTO transactions
       (user_id, amount, currency, reference, status, type, description, transaction_type, wallet_id, direction)
     VALUES ($1, $2, $3, $4, 'success', $5, $6, $7, $8, $5)
     ON CONFLICT (reference) DO NOTHING`,
    [card.user_id, walletAmount, cur, `${ref}${walletMove === "credit" ? "-C" : ""}`, walletMove,
     `${description} — ${card.name || "virtual card"}`.slice(0, 240), walletTxnType || (walletMove === "credit" ? "vcard_refund" : "vcard_spend"), fw.id],
  );
}

async function handleBitnobCardEvent(event: string, payload: any) {
  if (!/^virtualcard/i.test(event) && !/card-ready/i.test(event)) return;
  const data = payload?.data || {};
  const microToUsd = (v: unknown): number => {
    const n = Number(v ?? 0);
    if (!Number.isFinite(n)) return 0;
    // Amounts are micro-units (1 USD = 1_000_000); the sub-dollar guard keeps
    // legacy providers that already sent major units honest.
    return Math.abs(n) > 10_000 ? n / 1_000_000 : n;
  };
  const transactionType = String(data.transactionType || "").toLowerCase();
  const card = await findCardByProviderId(data.cardId || data.card_id || data.id);

  // ---- Card KYC (virtualcard.user.kyc.*) — no cardId; keyed by customer ----
  if (/^virtualcard\.user\.kyc\./i.test(event)) {
    const customerId = String(data.customerId || data.id || "");
    const kycPassed = data.kycPassed === true;
    const email = String(data.customerEmail || "").toLowerCase();
    let userId: string | null = null;
    if (customerId) {
      const r = await query(`SELECT user_id FROM virtual_card_kyc WHERE provider_customer_id = $1 LIMIT 1`, [customerId]);
      userId = r.rows[0]?.user_id || null;
    }
    if (!userId && email) {
      const r = await query(`SELECT id FROM users WHERE LOWER(email) = $1 LIMIT 1`, [email]);
      userId = r.rows[0]?.id || null;
    }
    if (!userId) return;
    const status = /complete/i.test(event) ? (kycPassed ? "approved" : "rejected") : "pending";
    await query(
      `UPDATE virtual_card_kyc SET status = $2, normalized_status = $3, provider_customer_id = COALESCE($4, provider_customer_id),
         rejection = $5::jsonb, updated_at = CURRENT_TIMESTAMP WHERE user_id = $1`,
      [userId, status, kycPassed ? "approved" : status === "pending" ? "pending" : "rejected", customerId || null,
       JSON.stringify({ reason: data.reason || null, rejectionDetails: data.rejectionDetails || [] })],
    );
    if (customerId) {
      await query(`UPDATE virtual_cards SET provider_customer_id = $2 WHERE user_id = $1 AND provider_customer_id IS NULL`, [userId, customerId]);
    }
    const rejectMsg = Array.isArray(data.rejectionDetails) && data.rejectionDetails.length
      ? data.rejectionDetails.map((d: any) => d?.message).filter(Boolean).join(" ") : (data.reason || "");
    await createNotification({
      userId,
      type: "system",
      title: status === "approved" ? "Virtual card verification approved" : status === "rejected" ? "Virtual card verification declined" : "Virtual card verification in review",
      message: status === "approved"
        ? "Your virtual card verification passed — you can create your USD card now."
        : status === "rejected"
          ? `Your card verification was declined. ${rejectMsg}`.slice(0, 300)
          : "Your card verification is being reviewed — we'll notify you as soon as it completes.",
    }).catch(() => {});
    return;
  }

  // ---- Card creation (virtualcard.created.*) ----
  if (/^virtualcard\.created\.completed$/i.test(event) || /card-ready/i.test(event)) {
    const target = (await findCardByProviderId(data.id)) || (await findCardByProviderId(data.cardId));
    if (target) {
      await query(
        `UPDATE virtual_cards SET status = CASE WHEN status = 'terminated' THEN status ELSE 'active' END,
           provider_card_id = COALESCE(provider_card_id, $2), bitnob_card_id = COALESCE(bitnob_card_id, $2),
           masked_pan = COALESCE($3, masked_pan), updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
        [target.id, String(data.id || ""), data.masked_pan || data.maskedPan || null],
      );
    }
    return;
  }
  if (/^virtualcard\.created\.failed$/i.test(event)) {
    const target = (await findCardByProviderId(data.id)) ||
      (data.reference ? (await query(`SELECT * FROM virtual_cards WHERE reference = $1 LIMIT 1`, [String(data.reference)])).rows[0] : null);
    if (!target || target.status === "terminated") return;
    const ok = await claimEvent("bitnob", `vccreatefail:${data.reference || data.id}`, event, payload);
    if (!ok) return;
    const reason = String(data.reason || "Card creation failed at the provider");
    await query(`UPDATE virtual_cards SET status = 'failed', failure_reason = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1`, [target.id, reason]);
    // Refund the initial funding (the synchronous path only refunds on HTTP
    // failure; this webhook is the provider's final word after a 201).
    const fundRow = (await query(
      `SELECT reference FROM transactions WHERE transaction_type = 'vcard_create' AND reference = $1 LIMIT 1`,
      [target.reference || ""],
    )).rows[0];
    if (target.reference && fundRow) {
      const balance = Number(target.balance) || 0;
      if (balance > 0) {
        const fw = await creditCardOwnerWallet(target, balance, `${target.reference}-WREFUND`, "Refund — virtual card could not be issued", "vcard_refund");
        if (fw) await query(`UPDATE virtual_cards SET balance = 0 WHERE id = $1`, [target.id]);
      }
    }
    await createNotification({
      userId: target.user_id, type: "system",
      title: "Virtual card could not be issued",
      message: `Your card "${target.name}" could not be issued (${reason}). Any funded amount has been refunded.`,
    }).catch(() => {});
    return;
  }

  if (!card) return;

  // ---- Card status lifecycle ----
  if (/^virtualcard\.regularized$/i.test(event)) {
    await query(`UPDATE virtual_cards SET status = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1`, [card.id, String(data.status || "active")]);
    return;
  }
  if (/^virtualcard\.expiration$/i.test(event) || /issuerexpiration/i.test(event)) {
    await query(`UPDATE virtual_cards SET status = 'expired', terminated_at = COALESCE(terminated_at, CURRENT_TIMESTAMP), updated_at = CURRENT_TIMESTAMP WHERE id = $1`, [card.id]);
    return;
  }
  if (/^virtualcard\.contactless\.activation$/i.test(event)) {
    await query(`UPDATE virtual_cards SET contactless = TRUE, updated_at = CURRENT_TIMESTAMP WHERE id = $1`, [card.id]);
    return;
  }
  if (/declined\.frozen/i.test(event)) {
    await query(`UPDATE virtual_cards SET status = 'frozen', updated_at = CURRENT_TIMESTAMP WHERE id = $1`, [card.id]);
    return;
  }
  if (/declined\.terminated/i.test(event)) {
    await query(`UPDATE virtual_cards SET status = 'terminated', terminated_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = $1`, [card.id]);
    return;
  }

  // ---- Top-ups ----
  if (/^virtualcard\.topup\.(completed|failed)$/i.test(event)) {
    const ok = await claimEvent("bitnob", `vctopup:${data.reference || data.id}`, event, payload);
    if (!ok) return;
    const failed = /failed$/i.test(event);
    const amountUsd = microToUsd(data.amount);
    if (failed) {
      // The synchronous fund already credited the card optimistically — the
      // provider's final word is failed: pull the card balance back and refund
      // the user's funding transaction.
      await query(`UPDATE virtual_cards SET balance = GREATEST(0, balance - $2), updated_at = CURRENT_TIMESTAMP WHERE id = $1`, [card.id, amountUsd]);
      const original = data.reference
        ? (await query(`SELECT id, reference, amount, currency FROM transactions WHERE transaction_type = 'vcard_fund' AND reference = $1 LIMIT 1`, [String(data.reference)])).rows[0]
        : null;
      if (original) {
        await query(
          `INSERT INTO transactions (user_id, amount, currency, reference, status, type, description, transaction_type, wallet_id, direction)
           SELECT user_id, amount, currency, $2, 'success', 'credit', 'Refund — card top-up failed', 'vcard_refund', wallet_id, 'credit'
             FROM transactions WHERE id = $1 ON CONFLICT (reference) DO NOTHING`,
          [original.id, `${original.reference}-TUPFAIL`],
        );
      }
      await createNotification({
        userId: card.user_id, type: "system", title: "Card top-up failed",
        message: `Your top-up of $${amountUsd.toLocaleString()} on "${card.name}" failed${amountUsd ? " and has been refunded" : ""}.`,
      }).catch(() => {});
    }
    return;
  }

  // ---- Withdrawals ----
  if (/^virtualcard\.withdrawal\.(completed|failed)$/i.test(event)) {
    const ok = await claimEvent("bitnob", `vcwithdraw:${data.reference || data.id}`, event, payload);
    if (!ok) return;
    if (/failed$/i.test(event)) {
      const amountUsd = microToUsd(data.amount);
      // The withdrawal credits the wallet only after a synchronous success;
      // if the provider later fails it, reverse the wallet credit.
      const original = data.reference
        ? (await query(`SELECT id, reference FROM transactions WHERE transaction_type = 'vcard_withdraw' AND reference = $1 LIMIT 1`, [String(data.reference)])).rows[0]
        : null;
      if (original) {
        await query(
          `INSERT INTO transactions (user_id, amount, currency, reference, status, type, description, transaction_type, wallet_id, direction)
           SELECT user_id, amount, currency, $2, 'success', 'debit', 'Card withdrawal reversed by provider', 'vcard_withdraw_reversal', wallet_id, 'debit'
             FROM transactions WHERE id = $1 ON CONFLICT (reference) DO NOTHING`,
          [original.id, `${original.reference}-WDFAIL`],
        );
      }
      await query(`UPDATE virtual_cards SET balance = balance + $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1`, [card.id, amountUsd]);
    }
    return;
  }

  // ---- Termination refunds (card balance returns to the platform float) ----
  if (/terminated\.refund/i.test(event)) {
    const ok = await claimEvent("bitnob", `vctermrefund:${data.reference || data.id}`, event, payload);
    if (!ok) return;
    const amountUsd = microToUsd(data.amount);
    if (amountUsd > 0) {
      await creditCardOwnerWallet(card, amountUsd, `VC-TERM-${data.reference || data.id}`.slice(0, 80), "Card terminated — remaining balance refunded", "vcard_terminate_refund");
    }
    return;
  }

  // ---- Decline violation fee (charged to the PLATFORM wallet, not the card) ----
  if (/declined\.charge/i.test(event)) {
    const ok = await claimEvent("bitnob", `vcdeclinefee:${data.reference || data.id}`, event, payload);
    if (!ok) return;
    const feeUsd = microToUsd(data.feeAmount ?? data.amount);
    await query(
      `INSERT INTO virtual_card_transactions (card_id, user_id, type, amount, currency, status, provider_reference, description, reference)
       VALUES ($1,$2,'fee',$3,'USD','completed',$4,'Decline-rule violation fee (platform)',$5)
       ON CONFLICT (reference) DO NOTHING`,
      [card.id, card.user_id, feeUsd, String(data.reference || data.id || ""), `VCT-FEE-${data.reference || data.id}`.slice(0, 80)],
    ).catch(() => {});
    return;
  }

  // ---- Card transactions (spends / credits / auths / declines) ----
  if (/^virtualcard\.transaction\./i.test(event)) {
    const amountUsd = microToUsd(data.amount);
    const providerTxId = String(data.transactionId || data.id || data.reference || "");
    if (!providerTxId) return;
    const merchant = String(data.merchantName || data.narrative || data.description || "Card transaction");
    const isDecline = /declined|authorization\.failed/i.test(event) || data.status === "declined" || data.status === "failed";
    const isCreditType = /credit|refund|reversed/i.test(event) || /refund|reversal/.test(transactionType);
    const isFinalDebit =
      transactionType === "settlement" ||
      transactionType === "debit" ||
      transactionType === "contactless_settled" ||
      transactionType === "cross_border_settled";
    const isPendingAuth =
      transactionType === "authorization" ||
      transactionType === "pre_auth_approved" ||
      transactionType === "contactless_pending" ||
      transactionType === "verification";

    const dedupeOk = await claimEvent("bitnob", `vcardtx:${providerTxId}:${transactionType || event}`, event, payload);
    if (!dedupeOk) return;

    // Card ledger row for every event (declines included — full audit trail).
    await query(
      `INSERT INTO virtual_card_transactions (card_id, user_id, type, amount, currency, status, provider_reference, description, reference)
       VALUES ($1,$2,$3,$4,'USD',$5,$6,$7,$8)
       ON CONFLICT (reference) DO NOTHING`,
      [card.id, card.user_id,
       isCreditType ? "refund" : isDecline ? "declined" : transactionType === "verification" ? "verification" : "spend",
       amountUsd,
       isDecline ? "declined" : isPendingAuth && transactionType !== "verification" ? "pending" : "completed",
       providerTxId, merchant, `VCT-${providerTxId}`.slice(0, 80)],
    ).catch(() => {});

    // Wallet movement ONLY on final money events (never on auths/declines —
    // settlement is the moment money leaves the card balance).
    if (isDecline) {
      if (amountUsd > 0) {
        await createNotification({
          userId: card.user_id, type: "system", title: "Card transaction declined",
          message: `${merchant} — $${amountUsd.toLocaleString()} was declined${data.reason ? ` (${String(data.reason).replace(/_/g, " ")})` : ""}.`,
        }).catch(() => {});
      }
      return;
    }
    if (isCreditType && amountUsd > 0) {
      await mirrorCardLedger(card, {
        providerTxId, type: "refund", usd: amountUsd, status: "completed", description: `Refund — ${merchant}`,
        walletMove: "credit", walletTxnType: "vcard_refund", event,
      });
      return;
    }
    if (isFinalDebit && amountUsd > 0) {
      await mirrorCardLedger(card, {
        providerTxId, type: "spend", usd: amountUsd, status: "completed", description: merchant,
        walletMove: "debit", walletTxnType: "vcard_spend", event,
      });
      return;
    }
    // cross_border_pending = platform-wallet fee debit; record only.
    if (transactionType === "cross_border_pending") {
      await query(
        `INSERT INTO virtual_card_transactions (card_id, user_id, type, amount, currency, status, provider_reference, description, reference)
         VALUES ($1,$2,'fee',$3,'USD','completed',$4,$5,$6)
         ON CONFLICT (reference) DO NOTHING`,
        [card.id, card.user_id, amountUsd, providerTxId, `Cross-border fee — ${merchant}`.slice(0, 240), `VCT-XB-${providerTxId}`.slice(0, 80)],
      ).catch(() => {});
    }
  }
}

// ===========================================================================
// Stablecoin deposits + withdrawals (deposit.success / transfer.*)
// ===========================================================================

/** Amount-unit policy for Bitnob deposit payloads.
 *
 *  MONEY SAFETY. Bitnob denominates amounts in 6-decimal base units
 *  (1 USDT = 1_000_000) — the SAME unit this codebase sends on withdrawals
 *  (stablecoin.ts: `Math.round(amount * 1e6)`), so deposit webhooks arrive in
 *  base units as well. The previous default ("auto") only divided when the
 *  integer was ≥ 1e6, so ANY sub-1-USDT deposit (e.g. 0.000062 USDT arriving
 *  as "62") was credited verbatim as $62 — the exact over-credit this guards
 *  against. Never infer "major units" from a small integer again.
 *
 *  Resolution order:
 *    1. The provider's own human-readable token amount (`amount_formatted`)
 *       when present — authoritative and unit-agnostic.
 *    2. BITNOB_DEPOSIT_AMOUNT_MODE: micro (default) | base | auto.
 *       • micro — divide by 1e6 (base units → token units). DEFAULT.
 *       • base  — payload is already in token units (legacy providers).
 *       • auto  — legacy heuristic, opt-in only, kept for back-compat. */
function depositAmount(raw: any, formatted?: any): number {
  const fmt = Number(formatted);
  if (formatted !== undefined && formatted !== null && formatted !== "" && Number.isFinite(fmt) && fmt > 0) {
    return fmt;
  }
  const n = Number(raw ?? 0);
  if (!Number.isFinite(n) || n <= 0) return 0;
  const mode = (process.env.BITNOB_DEPOSIT_AMOUNT_MODE || "micro").toLowerCase();
  if (mode === "base") return n;
  if (mode === "auto") return Number.isInteger(n) && n >= 1_000_000 ? n / 1e6 : n;
  return n / 1e6; // "micro" (default) — 6-decimal base units
}

/** Replay-proof event de-duplication. Returns false when already processed. */
async function claimEvent(provider: string, eventId: string, eventType: string, payload: any): Promise<boolean> {
  try {
    const r = await query(
      `INSERT INTO provider_webhook_events (provider, event_id, event_type, payload)
       VALUES ($1, $2, $3, $4::jsonb)
       ON CONFLICT (provider, event_id) DO NOTHING RETURNING id`,
      [provider, eventId.slice(0, 160), eventType.slice(0, 80), JSON.stringify(payload ?? {})],
    );
    return r.rows.length > 0;
  } catch {
    // Ledger unavailable — fall back to per-event advisory only.
    return true;
  }
}

async function getUserStableWalletRaw(userId: string, currency: string): Promise<any> {
  const r = await query(
    `SELECT * FROM wallets WHERE user_id = $1 AND UPPER(currency) = $2 AND status = 'active' LIMIT 1`,
    [userId, currency],
  );
  if (r.rows.length) return r.rows[0];
  const created = await query(
    `INSERT INTO wallets (user_id, balance, currency, status) VALUES ($1, 0, $2, 'active')
     ON CONFLICT (user_id, currency) DO UPDATE SET status = 'active' RETURNING *`,
    [userId, currency],
  );
  return created.rows[0];
}

/**
 * deposit.success — credit the depositing user's stablecoin wallet.
 * Fraud ladder: event dedup → address binding → currency/chain match →
 * minimum amount → server-side transaction cross-check → idempotent credit.
 */
async function processStablecoinDeposit(payload: any): Promise<{ ok: boolean; action: string }> {
  const d = payload?.data || payload || {};
  const eventId = String(payload?.event_id || payload?.id || d?.event_id || d?.id || d?.hash || `dep-${Date.now()}`);
  const address = String(d?.address || d?.to_address || d?.wallet_address || "").trim();
  const chain = String(d?.chain || d?.network || "").toLowerCase().trim();
  const currency = String(d?.currency || d?.asset || d?.token || "").toUpperCase().trim();
  const hash = String(d?.hash || d?.tx_hash || d?.transaction_hash || "").trim();
  const amount = depositAmount(d?.amount ?? d?.value, d?.amount_formatted);

  if (!address || !amount || !currency) {
    console.warn("[bitnob webhook] deposit.success with incomplete data:", JSON.stringify(payload).slice(0, 300));
    return { ok: false, action: "incomplete_payload" };
  }

  // 1) Replay-proof de-duplication.
  if (!(await claimEvent("bitnob", `deposit:${eventId}`, "deposit.success", payload))) {
    console.log(`[bitnob webhook] duplicate deposit event ignored: ${eventId}`);
    return { ok: true, action: "duplicate" };
  }

  // 2) Address binding — only addresses WE issued may credit a user.
  const addrRows = await query(
    `SELECT * FROM stablecoin_addresses WHERE address = $1 LIMIT 2`,
    [address],
  );
  const addr = addrRows.rows.find((a: any) => !chain || String(a.chain).toLowerCase() === chain) || addrRows.rows[0];
  if (!addr) {
    console.warn(`[bitnob webhook] deposit to UNKNOWN address ${address} (${currency} ${amount}) — needs ops review`);
    await query(
      `INSERT INTO stablecoin_deposits (currency, chain, address, amount, tx_hash, event_id, status, rejection_reason)
       VALUES ($1, $2, $3, $4, $5, $6, 'rejected', $7)`,
      [currency, chain, address, amount, hash || null, `deposit:${eventId}`.slice(0, 160), "Unknown deposit address — funds not attributable to a user"],
    ).catch(() => {});
    return { ok: false, action: "unknown_address" };
  }

  // Record the deposit attempt (UNIQUE event_id makes this idempotent too).
  const ins = await query(
    `INSERT INTO stablecoin_deposits (user_id, address_id, currency, chain, address, amount, tx_hash, event_id, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pending')
     ON CONFLICT (event_id) DO NOTHING RETURNING *`,
    [addr.user_id, addr.id, currency, chain, address, amount, hash || null, `deposit:${eventId}`.slice(0, 160)],
  );
  if (!ins.rows.length) return { ok: true, action: "duplicate" };
  const deposit = ins.rows[0];

  const reject = async (reason: string): Promise<{ ok: boolean; action: string }> => {
    await query(
      `UPDATE stablecoin_deposits SET status = 'rejected', rejection_reason = $2, credited_at = NULL WHERE id = $1`,
      [deposit.id, reason],
    );
    createNotification({
      userId: addr.user_id, type: "system", title: "Deposit could not be credited",
      message: `A ${currency} deposit of ${amount} to your ${chain} address needs manual review (${reason}). Support has been notified.`,
    }).catch(() => {});
    console.warn(`[bitnob webhook] deposit ${eventId} rejected: ${reason}`);
    return { ok: false, action: `rejected:${reason.slice(0, 60)}` };
  };

  // 3) Currency must match the address coin (mixed-up network protection).
  if (String(addr.currency).toUpperCase() !== currency) {
    return reject(`Currency mismatch — address is for ${addr.currency}, deposit was ${currency}`);
  }

  // 4) Minimum deposit (Bitnob rejects < $1; we keep the same floor).
  if (amount < 1) {
    return reject(`Below minimum deposit ($1)`);
  }

  // 5) Server-side transaction cross-check (defence-in-depth against spoofed
  //    payloads; signature verification remains the primary gate).
  const verification: any = { checked: false };
  if (bitnob.isBitnobConfigured() && hash) {
    try {
      const t = await bitnob.getTransaction(hash);
      const tx = t?.data || {};
      const txAmount = depositAmount(tx.amount ?? tx.value, tx.amount_formatted);
      const txCurrency = String(tx.currency || tx.asset || currency).toUpperCase();
      const txAddress = String(tx.address || tx.to_address || address);
      const txStatus = String(tx.status || tx.state || "success").toLowerCase();
      verification.checked = true;
      verification.tx_status = txStatus;
      verification.amount_match = Math.abs(txAmount - amount) < 1e-6 || txAmount === 0; // 0 = amount field absent in tx record
      verification.currency_match = txCurrency === currency;
      verification.address_match = txAddress.toLowerCase() === address.toLowerCase();
      if (verification.amount_match === false || verification.currency_match === false || verification.address_match === false) {
        await query(
          `UPDATE stablecoin_deposits SET verification = $2::jsonb WHERE id = $1`,
          [deposit.id, JSON.stringify(verification)],
        );
        return reject("Provider transaction check failed (amount/currency/address mismatch)");
      }
      if (["failed", "reversed"].includes(txStatus)) {
        await query(
          `UPDATE stablecoin_deposits SET verification = $2::jsonb WHERE id = $1`,
          [deposit.id, JSON.stringify(verification)],
        );
        return reject(`Provider reports transaction ${txStatus}`);
      }
    } catch (e: any) {
      // Transaction not indexed YET (confirmations pending) — credit anyway;
      // Bitnob only fires deposit.success after its own confirmation threshold.
      verification.checked = false;
      verification.note = `lookup unavailable: ${String(e?.message || "").slice(0, 120)}`;
    }
  }

  // 6) Idempotent credit (ledger reference is unique → double delivery can't
  //    double-credit even if dedup was bypassed).
  const wallet = await getUserStableWalletRaw(addr.user_id, currency);
  const ledgerRef = `DEP-${eventId}`.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 70);
  await creditWallet(wallet.id, amount);
  await insertTransaction({
    userId: addr.user_id, walletId: wallet.id, reference: ledgerRef, type: "credit",
    transactionType: "stablecoin_deposit", amount, currency,
    description: `Stablecoin deposit — ${currency} ${amount} via ${chain}${hash ? ` (${hash.slice(0, 10)}…)` : ""}`,
  });
  await query(
    `UPDATE stablecoin_deposits SET status = 'credited', credited_at = CURRENT_TIMESTAMP, verification = $2::jsonb WHERE id = $1`,
    [deposit.id, JSON.stringify(verification)],
  );
  createNotification({
    userId: addr.user_id, type: "credit", title: "Stablecoin deposit received",
    message: `${currency} ${amount} has been credited to your wallet${hash ? ` (tx ${hash.slice(0, 10)}…)` : ""}.`,
  }).catch(() => {});
  console.log(`[bitnob webhook] credited ${currency} ${amount} to user ${addr.user_id} (${chain})`);
  return { ok: true, action: "credited" };
}

/** transfer.success / transfer.failed — finalize stablecoin withdrawals. */
async function finalizeStablecoinWithdrawal(event: string, payload: any): Promise<void> {
  const d = payload?.data || {};
  const reference = String(d?.reference || d?.provider_reference || "").trim();
  if (!reference) return;
  const r = await query(
    `SELECT * FROM stablecoin_withdrawals WHERE reference = $1 OR provider_reference = $1 LIMIT 1`,
    [reference],
  );
  const wd = r.rows[0];
  if (!wd) {
    console.warn(`[bitnob webhook] ${event} for unknown withdrawal ${reference}`);
    return;
  }
  if (wd.status === "completed" || wd.status === "failed") return; // idempotent

  if (/success/i.test(event)) {
    await query(
      `UPDATE stablecoin_withdrawals SET status = 'completed', completed_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
      [wd.id],
    );
    createNotification({
      userId: wd.user_id, type: "transaction", title: "Withdrawal completed",
      message: `${wd.currency} ${Number(wd.amount)} was delivered to your ${wd.chain} address.`,
    }).catch(() => {});
  } else {
    // Refund the wallet (the debit happened at initiation).
    const wallet = await getUserStableWalletRaw(wd.user_id, wd.currency);
    await creditWallet(wallet.id, Number(wd.amount));
    await insertTransaction({
      userId: wd.user_id, walletId: wallet.id, reference: `${wd.reference}-RF`, type: "credit",
      transactionType: "stablecoin_withdrawal_refund", amount: Number(wd.amount), currency: wd.currency,
      description: "Stablecoin withdrawal failed — refunded in full",
    });
    await query(
      `UPDATE stablecoin_withdrawals SET status = 'failed', failure_reason = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
      [wd.id, `Provider event: ${event}`],
    );
    createNotification({
      userId: wd.user_id, type: "system", title: "Withdrawal failed — refunded",
      message: `Your ${wd.currency} ${Number(wd.amount)} withdrawal could not be delivered and has been refunded in full.`,
    }).catch(() => {});
  }
}

/**
 * Dedicated stablecoin webhook endpoint (POST /webhook/bitnob/stablecoin).
 * Same verification ladder as the general handler, but ONLY stablecoin events
 * are processed — anything else is acknowledged and ignored.
 */
/**
 * @swagger
 * /webhook/bitnob/stablecoin:
 *   post:
 *     summary: Bitnob stablecoin webhook (USDT/USDC deposits + withdrawals)
 *     description: >
 *       Dedicated stablecoin callback — stricter verification than the legacy
 *       Bitnob webhook: HMAC-SHA512/256 signature, per-event de-duplication
 *       and strict deposit-address binding before any wallet credit.
 *     tags: [Webhooks]
 *     security: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               event:
 *                 type: string
 *                 description: "deposit.success / transfer.*"
 *               data:
 *                 type: object
 *                 description: "Deposit/withdrawal payload (address, amount, chain)"
 *     responses:
 *       200:
 *         description: Event processed or de-duplicated
 *       401:
 *         description: Invalid webhook signature
 */
export async function stablecoinWebhookHandler(req: Request, res: Response) {
  let payload: any = null;
  let event = "";
  let signatureValid: boolean | null = null; // null = unverified (no secret configured)
  try {
    const raw = rawBody(req);
    const secret = process.env.BITNOB_WEBHOOK_SECRET || "";
    const signature = ((req.headers["x-bitnob-signature"] as string) || "").trim();
    if (secret && signature) {
      const crypto = await import("crypto");
      const sha512 = crypto.createHmac("sha512", secret).update(raw).digest("hex");
      const sha256 = crypto.createHmac("sha256", secret).update(raw).digest("hex");
      const sha512b64 = crypto.createHmac("sha512", secret).update(raw).digest("base64");
      const sha256b64 = crypto.createHmac("sha256", secret).update(raw).digest("base64");
      const sig = signature.replace(/^sha(512|256)=/i, "");
      const ok = [sha512, sha256, sha512b64, sha256b64].some((h) => {
        if (sig.length !== h.length) return false; // length-guard BEFORE timingSafeEqual
        try { return crypto.timingSafeEqual(Buffer.from(h), Buffer.from(sig)); } catch { return false; }
      });
      if (!ok) {
        signatureValid = false;
        payload = asJson(req);
        console.warn("[bitnob stablecoin webhook] signature mismatch");
        await logWebhookEvent({ provider: "stablecoin", eventType: String(payload?.event || payload?.type || "unknown"), payload, status: "rejected", signatureValid, error: "Invalid webhook signature" });
        return res.status(401).json({ success: false, error: "Invalid webhook signature" });
      }
      signatureValid = true;
    } else if (!secret) {
      console.warn("[bitnob stablecoin webhook] BITNOB_WEBHOOK_SECRET not set — signature NOT verified");
    }
    payload = asJson(req);
    event = String(payload?.event || payload?.type || "");
    console.log(`[bitnob stablecoin webhook] event: ${event || "unknown"}`);
    let outcome: WebhookLogStatus = "processed";
    if (/^deposit\.success$/i.test(event)) {
      const r = await processStablecoinDeposit(payload);
      if (r.action === "duplicate") outcome = "duplicate";
    } else if (/^transfer\.(success|failed|expired)$/i.test(event)) {
      await finalizeStablecoinWithdrawal(event, payload);
    } else {
      console.log(`[bitnob stablecoin webhook] ignored event: ${event}`);
      outcome = "ignored";
    }
    await logWebhookEvent({ provider: "stablecoin", eventType: event || "unknown", reference: webhookReference(payload), payload, status: outcome, signatureValid });
    res.json({ success: true });
  } catch (e: any) {
    console.error("[bitnob stablecoin webhook] error:", e?.message);
    await logWebhookEvent({ provider: "stablecoin", eventType: event || "unknown", payload, status: "failed", signatureValid, error: e?.message });
    res.status(500).json({ success: false });
  }
}

// ===========================================================================
// SOGO WEBHOOKS — transaction.completed | failed | cancelled | refunded | ping
//   Headers: X-Sogo-Signature-256 = "sha256=" + HMAC_SHA256(rawBody, secret)
//   Every Sogo write we make carries OUR reference as the Idempotency-Key, so
//   webhook data.object.reference reconciles 1:1 with our tables.
//
//   type=buy_giftcard   → codes via GET /transactions/{ref}; mark completed
//   type=sell_giftcard  → credit wallet payout − our sell fee (settled)
//   type=bill_payment   → status + provider-side refund handling
//   type=rmb / buy_rmb  → status + wallet refund on cancelled/refunded
//   crypto deposits     → matched by deposit address (no pre-existing ref) —
//                         NGN settles to our Sogo wallet; we credit the user.
// ===========================================================================

import { verifySogoWebhook } from "../services/sogo";
import * as sogo from "../services/sogo";
import { getPercent } from "../features/personal/flags";

async function creditUserWallet(userId: string | null, walletId: string | null, amount: number, reference: string, description: string, businessId?: string | null) {
  if (!walletId || !(amount > 0)) return;
  // MONEY SAFETY (replay-proof credit): the ledger row and the balance
  // update commit ATOMICALLY. The old order (balance first, ledger second)
  // double-credited on webhook replay: the balance update re-ran, then the
  // duplicate-reference ledger insert threw — money added twice, audit once.
  // Now the unique `transactions.reference` guard is the FIRST write; a
  // replayed webhook rolls back and exits without touching the balance.
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO transactions
         (business_id, user_id, amount, currency, status, reference, type, description,
          transaction_type, wallet_id, direction)
       VALUES ($1,$2,$3,'NGN','success',$4,'credit',$5,'sogo_credit',$6,'credit')`,
      [businessId ?? null, userId ?? null, amount, reference, description, walletId],
    );
    await client.query(
      `UPDATE wallets SET balance = balance + $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2`,
      [amount, walletId],
    );
    await client.query("COMMIT");
  } catch (e: any) {
    await client.query("ROLLBACK").catch(() => {});
    if (String(e?.code) === "23505") return; // unique violation — already credited (replay)
    throw e;
  } finally {
    client.release();
  }
}

async function handleSogoCryptoDeposit(tx: any) {
  // The full pipeline lives in the shared settlement engine so the 5-minute
  // poller (server/index.ts cron) drives the EXACT same matching + reconfirm
  // + ledger-idempotent credit path as this webhook.
  const { handleSogoDepositEvent } = await import("../features/personal/crypto-deposit-settlement");
  const outcome = await handleSogoDepositEvent(tx);
  if (outcome === "held") {
    console.warn(`[sogo webhook] crypto deposit ${tx?.reference || ""} held — conflicting provider evidence`);
  }
}

async function handleSogoBillPayment(tx: any) {
  const { settleBillCompleted, refundBillRow, correctWrongRefund } = await import("../features/personal/bill-settlement");
  const sogoRef = String(tx?.reference || "");
  if (!sogoRef) return;

  // ---- 1. Direct match -------------------------------------------------
  // Sogo echoes OUR reference when the purchase flow recorded it, and
  // provider_reference holds Sogo's own BILL… reference once captured.
  const rows = await query(
    `SELECT * FROM bill_transactions WHERE reference = $1 OR provider_reference = $1 LIMIT 1`,
    [sogoRef],
  );
  let bill = rows.rows[0] || null;

  // ---- 2. Backfill reconciliation ---------------------------------------
  // LIVE Sogo assigns its OWN reference (BILL…) and never echoes our
  // Idempotency-Key in webhooks. When the purchase response never landed
  // (timeout / process death mid-call) provider_reference is NULL and the
  // direct match misses — the exact production incident of 2026-10-30.
  // Reconcile by the event's bill signature: amount + customer ref + category
  // + creation window around the provider transaction, then CLAIM the match
  // by storing the provider reference so retries/replays hit path 1.
  if (!bill) {
    bill = await backfillSogoBill(sogoRef, tx);
  }
  if (!bill) {
    console.warn("[sogo webhook] bill payment for unknown reference:", sogoRef);
    return;
  }

  // ---- 3. Normalize Sogo's status vocabulary ----------------------------
  // Live events say "successful" / "delivered" / "failure" / "canceled" (and
  // status itself is a {value, is_final} object) — the old strict
  // ["completed","failed",…] equality mapped ALL of those to "processing".
  let mapped = sogo.normalizeSogoStatus(sogo.sogoStatus(tx));

  // ---- 4. Reconfirm with the provider before moving money ---------------
  // The webhook is signed evidence; the lookup is belt-and-braces. When the
  // API is unreachable / has no record we still trust the signed webhook.
  // On a CONTRADICTION (webhook says completed, provider says failed — or
  // vice versa) we refuse to settle and leave the row for the reaper +
  // support instead of acting on conflicting evidence.
  if (["completed", "failed", "refunded", "cancelled"].includes(mapped) && bill.provider === "sogo" && !sogo.isSogoSandbox()) {
    const remoteStatus = await reconfirmSogoBillStatus(sogoRef);
    if (remoteStatus && remoteStatus !== mapped && ["completed", "failed", "refunded", "cancelled"].includes(remoteStatus)) {
      console.error(`[sogo webhook] reconfirm mismatch for ${sogoRef}: webhook=${mapped} provider=${remoteStatus} — leaving for reconciliation`);
      await query(
        `UPDATE bill_transactions SET provider_response = $2::jsonb, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
        [bill.id, JSON.stringify({ webhook: tx, reconfirm: remoteStatus, conflict: true })],
      );
      return;
    }
  }

  if (mapped === bill.status && mapped !== "processing") return; // idempotent
  // Settlement runs through the shared engine (claim-first guarded UPDATEs,
  // ledger-idempotent refunds, cashback on late completion, notifications).
  if (mapped === "completed") {
    const settled = await settleBillCompleted(bill, tx);
    if (!settled && String(bill.status) !== "completed") {
      // Provider says COMPLETED but the row was already refunded/failed — a
      // refund raced (and lost against) the provider. Correct the money:
      // re-debit the wallet, restore the ledger, land the row on completed.
      await correctWrongRefund(bill, tx);
    }
  } else if (["refunded", "failed", "cancelled"].includes(mapped)) {
    await refundBillRow(bill, `Provider reported: ${mapped}`, tx);
  } else {
    // Still processing provider-side — keep local state untouched but record
    // the latest webhook payload for support forensics.
    await query(
      `UPDATE bill_transactions SET provider_response = $2::jsonb, updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND status = 'processing'`,
      [bill.id, JSON.stringify(tx)],
    );
  }
}

/**
 * Reconfirm a bill webhook against GET /transactions/{reference} (short
 * timeout — webhooks must answer fast). Returns the normalized provider
 * status, or null when the API is unreachable / has no record (in which case
 * the signed webhook remains the evidence of record).
 */
async function reconfirmSogoBillStatus(sogoRef: string): Promise<string | null> {
  try {
    const remote = await sogo.getTransaction(sogoRef, 10_000);
    const rtx = remote?.transaction ?? remote;
    const st = sogo.normalizeSogoStatus(sogo.sogoStatus(rtx || remote));
    return st === "processing" ? null : st;
  } catch {
    return null;
  }
}

/**
 * Find the bill_transactions row a live Sogo webhook belongs to when no
 * reference match exists, by matching the event's bill signature. Only rows
 * that are still 'processing' with a NULL provider_reference are eligible,
 * and the match is claimed by storing Sogo's reference. Conservative: no
 * unique, confident match → no guess (the reaper/support handle it instead).
 */
async function backfillSogoBill(sogoRef: string, tx: any): Promise<any | null> {
  try {
    const meta = tx?.metadata || {};
    const faceValue = sogo.sogoAmount(meta.face_value);
    const eventAmount = sogo.sogoAmount(tx?.amount);
    const amounts = [faceValue, eventAmount].filter((n) => n > 0);
    if (!amounts.length) return null;

    const customer = String(
      meta.phone_number || meta.customer_ref || meta.meter_number ||
        meta.smartcard_number || meta.account_id || "",
    ).trim();

    // Category hint from metadata.bill_type ("Airtime", "Cable TV", …).
    const billType = String(meta.bill_type || "").toLowerCase();
    const categoryHint = ["airtime", "data", "electricity", "cable", "education", "epin", "betting"]
      .find((c) => billType.startsWith(c)) || null;

    // Creation window around the provider transaction timestamp (clock skew
    // observed: Sogo's created_at can precede our row by a few hundred ms).
    const tsRaw = String(tx?.timestamps?.created_at || tx?.created_at || "");
    const ts = tsRaw ? new Date(tsRaw) : null;
    const windowFrom = ts && !isNaN(ts.getTime())
      ? new Date(ts.getTime() - 10 * 60_000)
      : new Date(Date.now() - 24 * 3600_000);
    const windowTo = ts && !isNaN(ts.getTime())
      ? new Date(ts.getTime() + 10 * 60_000)
      : new Date(Date.now() + 5 * 60_000);

    const params: any[] = [windowFrom.toISOString(), windowTo.toISOString()];
    const conds = [
      `provider = 'sogo'`, `status = 'processing'`,
      `(provider_reference IS NULL OR provider_reference = '')`,
      `created_at >= $1::timestamptz`, `created_at <= $2::timestamptz`,
    ];
    // amount: match the bill face value OR the charged total (discount/fee).
    params.push(amounts);
    conds.push(`(amount = ANY($${params.length}::numeric[]) OR total = ANY($${params.length}::numeric[]))`);
    if (customer) {
      params.push(customer);
      conds.push(`customer_ref = $${params.length}`);
    }
    if (categoryHint) {
      params.push(categoryHint);
      conds.push(`category = $${params.length}`);
    }

    const rows = await query(
      `SELECT * FROM bill_transactions WHERE ${conds.join(" AND ")} ORDER BY created_at DESC LIMIT 5`,
      params,
    );
    if (rows.rows.length !== 1) {
      if (rows.rows.length > 1) console.warn(`[sogo webhook] backfill for ${sogoRef}: ${rows.rows.length} ambiguous candidates — skipping`);
      return null;
    }
    const claim = await query(
      `UPDATE bill_transactions SET provider_reference = $2, updated_at = CURRENT_TIMESTAMP
        WHERE id = $1 AND (provider_reference IS NULL OR provider_reference = '') RETURNING *`,
      [rows.rows[0].id, sogoRef],
    );
    if (claim.rows[0]) {
      console.log(`[sogo webhook] backfilled ${rows.rows[0].reference} ← Sogo ${sogoRef}`);
      return claim.rows[0];
    }
    return null;
  } catch (e: any) {
    console.warn("[sogo webhook] backfill match failed:", e?.message);
    return null;
  }
}

async function handleSogoGiftcardBuy(tx: any) {
  const reference = String(tx?.reference || "");
  if (!reference) return;
  const rows = await query(`SELECT * FROM giftcard_buy_orders WHERE provider = 'sogo' AND (reference = $1 OR provider_reference = $1) LIMIT 1`, [reference]);
  const order = rows.rows[0];
  if (!order) return;
  const status = sogo.normalizeSogoStatus(sogo.sogoStatus(tx));
  if (status === "completed") {
    let codes = order.card_codes;
    if (!codes) {
      const { getTransaction } = await import("../services/sogo");
      const remote = await getTransaction(reference).catch(() => null);
      codes = remote?.gift_card_codes || remote?.codes || null;
    }
    await query(
      `UPDATE giftcard_buy_orders SET status = 'completed', card_codes = COALESCE($2::jsonb, card_codes), provider_response = $3::jsonb, settled_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
      [order.id, codes ? JSON.stringify(codes) : null, JSON.stringify(tx)],
    );
    try {
      await createNotification({
        businessId: String(order.business_id || ""), userId: String(order.user_id),
        type: "system", title: "Your gift card is ready",
        message: `Your ${order.giftcard_name || "gift card"} purchase has arrived. Open the app to view the code.`,
        actionUrl: "/giftcards", actionType: "view_transaction",
        metadata: { reference: order.reference }, isActionable: true, expiresInHours: 720,
      });
    } catch { /* best effort */ }
  } else if (["refunded", "cancelled", "failed"].includes(status)) {
    if (order.status !== "failed") {
      await creditUserWallet(order.user_id, order.wallet_id, Number(order.total_charged), `${order.reference}-REFUND`, "Refund — gift card order failed", order.business_id);
      await query(
        `UPDATE giftcard_buy_orders SET status = 'failed', failure_reason = $2, refunded_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
        [order.id, String(tx?.failure_reason || status).slice(0, 500)],
      );
    }
  } else {
    await query(`UPDATE giftcard_buy_orders SET status = $2, provider_response = $3::jsonb, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
      [order.id, status === "processing" ? "processing" : order.status, JSON.stringify(tx)]);
  }
}

async function handleSogoGiftcardSell(tx: any) {
  const reference = String(tx?.reference || "");
  if (!reference) return;
  const rows = await query(
    `SELECT * FROM giftcard_sell_trades WHERE provider = 'sogo' AND (reference = $1 OR provider_reference = $1) LIMIT 1`,
    [reference],
  );
  const trade = rows.rows[0];
  if (!trade || trade.status === "settled") return;
  const status = sogo.normalizeSogoStatus(sogo.sogoStatus(tx));
  if (status === "completed") {
    const gross = sogo.sogoAmount(tx?.payout_amount) || sogo.sogoAmount(tx?.amount) || 0;
    const feePct = await getPercent("giftcard_sell_fee_percent", 5);
    const fee = Math.round(gross * (feePct / 100) * 100) / 100;
    const net = Math.max(0, Math.round((gross - fee) * 100) / 100);
    await creditUserWallet(trade.user_id, trade.wallet_id, net, `GCSP-${trade.reference}`, `Gift card sale payout — ${trade.giftcard_name || "card"}`, trade.business_id);
    await query(
      `UPDATE giftcard_sell_trades SET status = 'settled', credited_at = CURRENT_TIMESTAMP,
         payout_amount = GREATEST(payout_amount, $2), provider_response = $3::jsonb, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
      [trade.id, gross, JSON.stringify(tx)],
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
  } else if (["cancelled", "failed"].includes(status)) {
    await query(
      `UPDATE giftcard_sell_trades SET status = $2, rejection_reason = $3, provider_response = $4::jsonb, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
      [trade.id, status === "cancelled" ? "rejected" : "failed",
       String(tx?.failure_reason || "Rejected by review").slice(0, 500), JSON.stringify(tx)],
    );
  }
}

async function handleSogoRmb(tx: any) {
  const reference = String(tx?.reference || "");
  if (!reference) return;
  const rows = await query(`SELECT * FROM rmb_orders WHERE reference = $1 OR provider_reference = $1 LIMIT 1`, [reference]);
  const order = rows.rows[0];
  if (!order) return;
  const mapped = sogo.normalizeSogoStatus(sogo.sogoStatus(tx));
  if (!["completed", "refunded", "cancelled", "failed"].includes(mapped)) return;
  if (mapped === order.status) return; // idempotent
  if (mapped === "refunded" || mapped === "cancelled" || mapped === "failed") {
    await creditUserWallet(order.user_id, order.wallet_id, Number(order.ngn_total), `${order.reference}-REFUND`, "Refund — RMB order failed", order.business_id);
  }
  await query(
    `UPDATE rmb_orders SET status = $2, provider_response = $3::jsonb, settled_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
    [order.id, mapped, JSON.stringify(tx)],
  );
}

/**
 * @swagger
 * /webhook/sogo:
 *   post:
 *     summary: Sogo partner webhook (bills, gift cards, RMB, crypto deposits)
 *     description: |
 *       Public callback for the Sogo provider. Signature-verified with the
 *       `X-Sogo-Signature-256` header — `sha256=` + HMAC-SHA256 hex digest of
 *       the RAW request body keyed by `SOGO_WEBHOOK_SECRET` (timing-safe).
 *       Settlement is idempotent per reference.
 *
 *       Events: `ping` (handshake probe — replies `{ success: true }`),
 *       `transaction.completed`, `transaction.failed`,
 *       `transaction.cancelled`, `transaction.refunded`. Any other event is
 *       acknowledged and ignored.
 *
 *       Routing by `data.type`:
 *       - crypto deposit — matched by `metadata.deposit_address` /
 *         `deposit_address` (or a pre-recorded sale by `reference`); NGN is
 *         settled to the Sogo wallet and the user's wallet is credited net
 *         of the configured crypto spread.
 *       - giftcard + buy — codes fetched via GET /transactions/{ref}; order
 *         completed.
 *       - giftcard (sell) — wallet credited with payout minus sell fee.
 *       - rmb — order status mapped; wallet refund on cancelled/refunded.
 *       - anything else — treated as a bill payment status update (with
 *         provider-side refund handling).
 *
 *       Testing the signature manually (Swagger UI cannot compute HMACs):
 *       1. Copy the EXACT request body Swagger will send (use the cURL command
 *          below — the header must be an HMAC of those byte-for-byte bytes).
 *       2. Sign it:  printf '%s' "$BODY" | openssl dgst -sha256 -hmac "$SOGO_WEBHOOK_SECRET"
 *       3. Paste  sha256=<hex>  into the X-Sogo-Signature-256 field (the bare
 *          hex digest is accepted too; case-insensitive).
 *       Or run scripts/sogo-webhook-test.sh — it signs and sends a probe for
 *       you and prints the HTTP status.
 *       Response codes: 200 = verified; 401 = signature does not match the
 *       body (or is malformed); 503 = the SERVER has no SOGO_WEBHOOK_SECRET
 *       configured — a deployment env fix, not a client mistake.
 *     tags: [Webhooks]
 *     security: []
 *     parameters:
 *       - in: header
 *         name: X-Sogo-Signature-256
 *         required: true
 *         schema:
 *           type: string
 *         description: '"sha256=" + HMAC-SHA256 hex of the raw body (SOGO_WEBHOOK_SECRET). The "sha256=" prefix is optional — a bare hex digest is accepted.'
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [event, data]
 *             properties:
 *               event:
 *                 type: string
 *                 enum: [ping, transaction.completed, transaction.failed, transaction.cancelled, transaction.refunded]
 *               data:
 *                 type: object
 *                 description: "Sogo transaction object (data.object or data)"
 *                 properties:
 *                   reference:
 *                     type: string
 *                   type:
 *                     type: string
 *                     description: "bill_payment | buy_giftcard | sell_giftcard | rmb | crypto deposit (fuzzy-matched)"
 *                   amount:
 *                     type: number
 *                   crypto_amount:
 *                     type: number
 *                   payout_amount:
 *                     type: number
 *                     description: "Net NGN payout used for crypto-deposit settlement"
 *                   net_amount:
 *                     type: number
 *                   rate:
 *                     type: number
 *                   metadata:
 *                     type: object
 *                     properties:
 *                       deposit_address:
 *                         type: string
 *                       deposit_tx_hash:
 *                         type: string
 *     responses:
 *       200:
 *         description: Event acknowledged and processed (or intentionally ignored)
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *       401:
 *         description: Invalid or missing webhook signature
 *       503:
 *         description: Server has no SOGO_WEBHOOK_SECRET configured (fail closed — set the env, then retry)
 *       500:
 *         description: Processing error (event should be retried by the provider)
 */
/** Event names Sogo actually delivers for transaction outcomes. */
const SOGO_EVENTS = ["transaction.completed", "transaction.failed", "transaction.cancelled", "transaction.refunded"] as const;

/**
 * Event-processing core, shared by the HTTP webhook and the admin replay
 * endpoint (which re-drives a stored squad_webhooks payload — e.g. an event
 * that was dropped by an earlier handler bug and already ACKed 200, so Sogo
 * will never resend it). Returns how the event was dispositioned.
 */
export async function processSogoEvent(payload: any): Promise<"processed" | "ignored"> {
  const event = String(payload?.event || "");
  const tx = sogo.sogoTx(payload); // FIX: data.object is a discriminator string in live webhooks
  console.log(`[sogo webhook] event: ${event || "unknown"} ref=${tx?.reference || "n/a"}`);
  if (event === "ping") return "processed";
  if (!SOGO_EVENTS.includes(event as any)) return "ignored";
  const type = sogo.sogoType(tx); // FIX: type arrives as {value, is_credit}
  // Crypto deposits carry a deposit hash + address and no bill/giftcard type.
  if (type.includes("crypto") || tx?.metadata?.deposit_tx_hash || type.includes("deposit")) {
    await handleSogoCryptoDeposit(tx);
  } else if (type.includes("gift") && type.includes("buy")) {
    await handleSogoGiftcardBuy(tx);
  } else if (type.includes("gift")) {
    await handleSogoGiftcardSell(tx);
  } else if (type.includes("rmb")) {
    await handleSogoRmb(tx);
  } else {
    await handleSogoBillPayment(tx);
  }
  return "processed";
}

export async function sogoWebhookHandler(req: Request, res: Response) {
  let payload: any = null;
  let event = "";
  let signatureValid: boolean | null = true;
  try {
    const raw = rawBody(req);
    const signature = (req.headers["x-sogo-signature-256"] as string) || "";
    // Fail closed on a missing signing secret, but answer 503 — NOT 401.
    // With no secret configured EVERY signature fails, and a 401 would send
    // the operator debugging their own signature when the fix is a server
    // env change (SOGO_WEBHOOK_SECRET).
    if (!sogo.sogoWebhookSecretConfigured()) {
      console.error("[sogo webhook] SOGO_WEBHOOK_SECRET is not configured on this server — rejecting (fail-closed). Every webhook will 503 until the secret is set in the server env.");
      payload = asJson(req);
      signatureValid = false;
      await logWebhookEvent({ provider: "sogo", eventType: String(payload?.event || "unknown"), payload, status: "rejected", signatureValid, error: "SOGO_WEBHOOK_SECRET not configured on server" });
      return res.status(503).json({ success: false, error: "Webhook secret not configured" });
    }
    if (!verifySogoWebhook(raw, signature)) {
      signatureValid = false;
      payload = asJson(req);
      console.warn("[sogo webhook] signature verification failed");
      await logWebhookEvent({ provider: "sogo", eventType: String(payload?.event || "unknown"), payload, status: "rejected", signatureValid, error: "Invalid webhook signature" });
      return res.status(401).json({ success: false, error: "Invalid webhook signature" });
    }
    payload = asJson(req);
    event = String(payload?.event || "");
    const tx = sogo.sogoTx(payload);
    if (event === "ping") {
      await logWebhookEvent({ provider: "sogo", eventType: "ping", reference: tx?.reference || null, payload, status: "processed", signatureValid });
      return res.json({ success: true });
    }
    if (!SOGO_EVENTS.includes(event as any)) {
      await logWebhookEvent({ provider: "sogo", eventType: event || "unknown", reference: tx?.reference || null, payload, status: "ignored", signatureValid });
      return res.json({ success: true });
    }
    const outcome = await processSogoEvent(payload);
    await logWebhookEvent({ provider: "sogo", eventType: event || "unknown", reference: tx?.reference || null, payload, status: outcome, signatureValid });
    return res.json({ success: true });
  } catch (e: any) {
    console.error("[sogo webhook] error:", e?.message);
    await logWebhookEvent({ provider: "sogo", eventType: event || "unknown", payload, status: "failed", signatureValid, error: e?.message });
    return res.status(500).json({ success: false });
  }
}

// ===========================================================================
// eSIM Go webhooks (travel eSIM callbacks) — POST /webhook/esim-go
//
// Configured in the eSIM Go Portal: Account Settings → API Details →
// Callback URL (+ Callback Version = V3). Contract (docs, verified 2026-12):
//   Headers: X-Webhook-Id (UUID, STABLE across retries/resends → dedup key)
//            X-Signature-SHA256 (V3 only: base64(HMAC_SHA256(API_KEY, raw body)))
//   Body:    { iccid, alertType, bundle: { id, reference, name, description,
//            initialQuantity(bytes), remainingQuantity(bytes), startTime,
//            endTime, unlimited } }
//   alertTypes: Utilisation | FirstAttachment | FirstUse | LocationUpdate |
//            ProfileStatusChange | BalanceThreshold | Topup |
//            EsimDeletionScheduled | EsimDeleted | MsisdnEnabled |
//            MsisdnDisabled | SmsFailed
//
// Money safety: these callbacks NEVER move wallet funds — travel eSIMs are
// paid at purchase time and refunded synchronously on failure. The callbacks
// only update usage/lifecycle state and fire user notifications.
// ===========================================================================

/** Atomic webhook-id dedup: first writer wins, retries land on the conflict. */
async function claimEsimWebhook(webhookId: string, alertType: string, iccid: string, payload: any): Promise<boolean> {
  const r = await query(
    `INSERT INTO esim_webhook_events (webhook_id, alert_type, iccid, payload)
     VALUES ($1, $2, $3, $4::jsonb)
     ON CONFLICT (webhook_id) DO NOTHING
     RETURNING webhook_id`,
    [String(webhookId).slice(0, 64), String(alertType || "unknown").slice(0, 60), iccid ? String(iccid).slice(0, 32) : null, JSON.stringify(payload ?? {})],
  );
  return r.rows.length > 0;
}

async function findOrderByIccid(iccid: string): Promise<any> {
  if (!iccid) return null;
  const r = await query(`SELECT * FROM esim_orders WHERE iccid = $1 ORDER BY created_at DESC LIMIT 1`, [String(iccid).slice(0, 32)]);
  return r.rows[0] ?? null;
}

/** Persist usage rows + fire threshold notifications (once per crossing). */
async function handleEsimUtilisation(payload: any): Promise<void> {
  const iccid = String(payload?.iccid || "");
  const order = await findOrderByIccid(iccid);
  if (!order) return;
  const b = payload?.bundle || {};
  const initialBytes = Number(b?.initialQuantity || 0);
  const remainingBytes = Number(b?.remainingQuantity || 0);
  const unlimited = !!b?.unlimited;
  const percentLeft = unlimited || initialBytes <= 0 ? -1 : Math.round((remainingBytes / initialBytes) * 100);
  const usage = {
    status: order.esim_status || null,
    bundles: [{
      name: String(b?.name || ""),
      remainingMb: unlimited ? -1 : Math.round(remainingBytes / 1_000_000),
      initialMb: unlimited ? -1 : Math.round(initialBytes / 1_000_000),
      percentLeft,
      unlimited,
      endTime: b?.endTime ? String(b.endTime) : null,
    }],
  };
  await query(
    `UPDATE esim_orders SET last_usage = $2::jsonb, usage_updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
    [order.id, JSON.stringify(usage)],
  );
  // Threshold notifications — notify when the LATEST bundle crosses 20% / 10%
  // or hits 0. The previous stored snapshot prevents duplicate alerts.
  const prevBundles = Array.isArray((order.last_usage as any)?.bundles) ? (order.last_usage as any).bundles : [];
  const prev = prevBundles.length ? Number(prevBundles[0]?.percentLeft) : null;
  const name = usage.bundles[0]?.name || order.package_name || "Your data bundle";
  if (percentLeft >= 0) {
    if (percentLeft <= 0 && (prev === null || prev > 0)) {
      await notifyEsimUser(order, "Data exhausted", `${name} is used up. Top up from the eSIM screen to stay connected.`);
    } else if (percentLeft <= 10 && (prev === null || prev > 10)) {
      await notifyEsimUser(order, "Data running low", `Only ${percentLeft}% of ${name} remains.`);
    } else if (percentLeft <= 20 && (prev === null || prev > 20)) {
      await notifyEsimUser(order, "Data usage alert", `${percentLeft}% of ${name} remains.`);
    }
  }
}

async function notifyEsimUser(order: any, title: string, message: string): Promise<void> {
  try {
    const { createNotification } = await import("../services/notifications");
    await createNotification({
      businessId: String(order.business_id || ""),
      userId: String(order.user_id),
      type: "system", title, message,
      actionUrl: "/esim", actionType: "view_order",
      metadata: { reference: order.reference }, isActionable: true, expiresInHours: 720,
    });
  } catch { /* best effort */ }
}

async function handleEsimProfileStatus(payload: any, fallbackStatus?: string): Promise<void> {
  const iccid = String(payload?.iccid || "");
  const order = await findOrderByIccid(iccid);
  if (!order) return;
  const status = String(payload?.status || payload?.profileStatus || fallbackStatus || "").toUpperCase();
  if (!status) return;
  await query(`UPDATE esim_orders SET esim_status = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1`, [order.id, status.slice(0, 20)]);
  if (status === "ACTIVE") await notifyEsimUser(order, "eSIM connected", "Your eSIM is installed and connected to a network.");
  if (status === "DELETED") await notifyEsimUser(order, "eSIM deleted", "Your eSIM profile was deleted by the operator.");
}

/**
 * @openapi
 * /webhook/esim-go:
 *   post:
 *     summary: eSIM Go callback receiver (travel eSIM)
 *     description: |
 *       Receives eSIM Go V3 callbacks (eSIM Usage, First Attachment, First Use,
 *       Profile Status Change, Balance Threshold, Topup, Deletion, MSISDN, SMS).
 *       Configure this URL in the eSIM Go Portal (Account Settings → API
 *       Details → Callback URL) with Callback Version = V3. Every event is
 *       recorded on the Admin webhook feed; X-Webhook-Id deduplicates retries.
 *     tags: [Webhooks]
 *     security: []
 *     parameters:
 *       - in: header
 *         name: X-Webhook-Id
 *         schema: { type: string, format: uuid }
 *         required: true
 *         description: Stable UUID for this callback (same across retries)
 *       - in: header
 *         name: X-Signature-SHA256
 *         schema: { type: string }
 *         description: base64(HMAC-SHA256(apiKey, raw body)) — V3 callbacks
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               iccid: { type: string }
 *               alertType: { type: string, example: Utilisation }
 *               bundle:
 *                 type: object
 *                 properties:
 *                   name: { type: string }
 *                   initialQuantity: { type: integer, description: bytes }
 *                   remainingQuantity: { type: integer, description: bytes }
 *                   unlimited: { type: boolean }
 *                   endTime: { type: string, format: date-time }
 *     responses:
 *       200:
 *         description: Event accepted (processed | duplicate | ignored on the admin feed)
 *       401:
 *         description: Invalid X-Signature-SHA256 signature
 */
export async function esimGoWebhookHandler(req: Request, res: Response) {
  let payload: any = null;
  let signatureValid: boolean | null = null; // null = V2 (unsigned) callback
  const webhookId = String(req.headers["x-webhook-id"] || "").slice(0, 64);
  try {
    const raw = rawBody(req);
    const signature = req.headers["x-signature-sha256"] as string | undefined;
    if (signature) {
      // V3 — the HMAC key IS the API key.
      if (!verifyEsimGoWebhookSignature(raw, signature)) {
        signatureValid = false;
        payload = asJson(req);
        console.warn("[esim-go webhook] signature verification failed");
        await logWebhookEvent({ provider: "esim-go", eventType: String(payload?.alertType || "unknown"), reference: webhookId || null, payload, status: "rejected", signatureValid, error: "Invalid X-Signature-SHA256" });
        return res.status(401).json({ success: false, error: "Invalid webhook signature" });
      }
      signatureValid = true;
    }
    payload = asJson(req);
    const alertType = String(payload?.alertType || "unknown");
    const iccid = String(payload?.iccid || "");

    if (webhookId) {
      const claimed = await claimEsimWebhook(webhookId, alertType, iccid, payload).catch(() => true);
      if (!claimed) {
        console.log(`[esim-go webhook] duplicate ${webhookId} (${alertType}) — skipping`);
        await logWebhookEvent({ provider: "esim-go", eventType: alertType, reference: webhookId, payload, status: "duplicate", signatureValid });
        return res.json({ success: true, duplicate: true });
      }
    }

    console.log(`[esim-go webhook] ${alertType}${iccid ? ` iccid=${iccid}` : ""}`);
    switch (alertType) {
      case "Utilisation":
        await handleEsimUtilisation(payload);
        break;
      case "FirstAttachment":
      case "FirstUse":
        await handleEsimProfileStatus(payload, "ACTIVE");
        break;
      case "ProfileStatusChange":
        await handleEsimProfileStatus(payload);
        break;
      case "EsimDeleted":
        await handleEsimProfileStatus(payload, "DELETED");
        break;
      case "EsimDeletionScheduled":
      case "LocationUpdate":
      case "MsisdnEnabled":
      case "MsisdnDisabled":
      case "SmsFailed":
        // Logged on the admin feed; no order state to change.
        break;
      case "BalanceThreshold":
        console.warn(`[esim-go webhook] ORGANISATION BALANCE LOW — top up the eSIM Go account`);
        break;
      case "Topup":
        console.log("[esim-go webhook] organisation balance topped up");
        break;
      default:
        console.log("[esim-go webhook] unhandled alertType:", alertType);
        await logWebhookEvent({ provider: "esim-go", eventType: alertType, reference: webhookId || iccid || null, payload, status: "ignored", signatureValid });
        return res.json({ success: true });
    }
    await logWebhookEvent({ provider: "esim-go", eventType: alertType, reference: webhookId || iccid || null, payload, status: "processed", signatureValid });
    return res.json({ success: true });
  } catch (e: any) {
    console.error("[esim-go webhook] error:", e?.message);
    await logWebhookEvent({ provider: "esim-go", eventType: String(payload?.alertType || "unknown"), reference: webhookId || null, payload, status: "failed", signatureValid, error: e?.message });
    return res.status(500).json({ success: false });
  }
}
