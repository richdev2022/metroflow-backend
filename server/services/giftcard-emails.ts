/**
 * Gift card transactional emails — buy orders + sell trades.
 *
 * Every email carries the full trade detail the user needs to reconcile the
 * move against their wallet history: reference, card, amounts, provider,
 * status and (for delivered buys) the complete code set with redemption
 * links. Emails are fire-and-forget at the call sites — a mail outage must
 * never block or fail a money movement that already succeeded.
 */
import { query } from "../db";
import { sendEmail } from "./email-sender";

type BuyEvent = "received" | "completed" | "refunded" | "failed";
type SellEvent = "received" | "settled" | "rejected";

const esc = (v: any): string =>
  String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

const money = (v: any, cur?: string | null): string => {
  const n = Number(v);
  if (!Number.isFinite(n)) return "—";
  return `${cur || "NGN"} ${n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
};

const APP_URL = process.env.PUBLIC_APP_URL || process.env.APP_URL || "https://app.metricorex.com";

async function userDetails(userId: string): Promise<{ email: string; name: string } | null> {
  if (!userId) return null;
  const r = await query(`SELECT email, name FROM users WHERE id = $1 LIMIT 1`, [userId]);
  const u = r.rows[0];
  return u ? { email: String(u.email), name: String(u.name || "") } : null;
}

const shell = (title: string, intro: string, bodyHtml: string): string => `
  <div style="font-family:Arial,Helvetica,sans-serif;max-width:640px;margin:0 auto;color:#0f172a">
    <h2 style="margin:0 0 8px;font-size:20px;color:#0f172a">${esc(title)}</h2>
    <p style="margin:0 0 16px;font-size:14px;color:#475569">${intro}</p>
    ${bodyHtml}
    <p style="margin:20px 0 0;font-size:12px;color:#64748b">
      Need help? Reply to this email or open the app —
      <a href="${esc(APP_URL)}" style="color:#216bfa">${esc(APP_URL)}</a>
    </p>
  </div>`;

const detailTable = (rows: Array<[string, string]>): string => `
  <table style="width:100%;border-collapse:collapse;font-size:14px;border:1px solid #e2e8f0;border-radius:8px">
    ${rows
      .map(
        ([k, v], i) => `
      <tr style="${i % 2 ? "background:#f8fafc" : ""}">
        <td style="padding:8px 12px;color:#64748b;white-space:nowrap;border-bottom:1px solid #eef2f7">${esc(k)}</td>
        <td style="padding:8px 12px;font-weight:600;border-bottom:1px solid #eef2f7">${v}</td>
      </tr>`,
      )
      .join("")}
  </table>`;

const statusPill = (status: string): string => {
  const s = String(status || "").toLowerCase();
  const good = ["completed", "settled", "success"];
  const bad = ["failed", "rejected", "refunded", "cancelled"];
  const color = good.includes(s) ? "#0d9f6e" : bad.includes(s) ? "#e02424" : "#c27803";
  const bg = good.includes(s) ? "#def7ec" : bad.includes(s) ? "#fde8e8" : "#fdf6b2";
  return `<span style="display:inline-block;padding:2px 10px;border-radius:999px;background:${bg};color:${color};font-weight:700;font-size:12px;text-transform:uppercase">${esc(status || "pending")}</span>`;
};

/** Codes may arrive as strings or {code, pin, serial, ...} objects. */
const codesTable = (codes: any): string => {
  const list: any[] = Array.isArray(codes) ? codes : codes ? [codes] : [];
  if (!list.length) return "";
  const row = (c: any, i: number) => {
    if (c && typeof c === "object") {
      const parts = Object.entries(c)
        .filter(([, v]) => v !== null && v !== undefined && v !== "")
        .map(([k, v]) => {
          const sv = String(v);
          const isUrl = /^https?:\/\//i.test(sv);
          const value = isUrl
            ? `<a href="${esc(sv)}" style="color:#216bfa;word-break:break-all">${esc(sv)}</a>`
            : `<span style="font-family:monospace">${esc(sv)}</span>`;
          return `<div style="margin:2px 0"><span style="color:#64748b;font-size:12px;text-transform:uppercase">${esc(k)}:</span> ${value}</div>`;
        })
        .join("");
      return `<div style="border:1px solid #e2e8f0;border-radius:8px;padding:10px 12px;margin:8px 0;background:#f8fafc">
        <div style="font-size:12px;color:#64748b;margin-bottom:4px">Code ${i + 1}</div>${parts}</div>`;
    }
    return `<div style="border:1px solid #e2e8f0;border-radius:8px;padding:10px 12px;margin:8px 0;background:#f8fafc">
      <span style="font-family:monospace;font-weight:600">${esc(c)}</span></div>`;
  };
  return `
    <div style="margin-top:16px">
      <p style="margin:0 0 4px;font-size:14px;font-weight:700">Your card code${list.length === 1 ? "" : "s"}</p>
      <p style="margin:0 0 8px;font-size:12px;color:#64748b">Keep these safe — codes are redeemable once.</p>
      ${list.map(row).join("")}
    </div>`;
};

/** BUY — fired on order received, completion (with codes), recheck-pending failure and refund. */
export async function sendGiftcardBuyEmail(orderId: string, event: BuyEvent): Promise<boolean> {
  try {
    const r = await query(`SELECT * FROM giftcard_buy_orders WHERE id = $1 LIMIT 1`, [orderId]);
    const o = r.rows[0];
    if (!o) return false;
    const user = await userDetails(o.user_id);
    if (!user?.email) return false;

    const subject =
      event === "completed"
        ? `Gift card delivered — ${o.giftcard_name} (${o.reference})`
        : event === "refunded"
          ? `Gift card order refunded — ${o.giftcard_name} (${o.reference})`
          : event === "failed"
            ? `Gift card order under review — ${o.giftcard_name} (${o.reference})`
            : `Gift card order received — ${o.giftcard_name} (${o.reference})`;

    const intro =
      event === "completed"
        ? "Your purchase is complete. The code(s) below are ready to redeem."
        : event === "refunded"
          ? "The provider could not fulfil this order. The full amount has been refunded to your wallet."
          : event === "failed"
            ? "The provider could not complete your purchase instantly and is rechecking it. Your funds are safely on hold — we will deliver the card or refund your wallet as soon as the recheck concludes. No action is needed from you."
            : "We have received your order. Codes are delivered as soon as fulfilment completes — you can also refresh the status in the app.";

    const body = `
      ${detailTable([
        ["Reference", `<span style="font-family:monospace">${esc(o.reference)}</span>`],
        ["Status", statusPill(event === "completed" ? "completed" : event === "refunded" || event === "failed" ? "failed" : o.status)],
        ["Card", esc(o.giftcard_name)],
        ["SKU", esc(o.giftcard_sku)],
        ["Quantity", esc(o.quantity)],
        ["Card price", money(o.card_price, o.currency)],
        ["Service fee", money(o.fee, o.currency)],
        ["Total charged", money(o.total_charged, o.currency)],
        ["Provider", esc(o.provider || "—")],
        ["Ordered at", esc(o.created_at)],
        ...((event === "refunded" || event === "failed") && o.failure_reason ? [["Reason", esc(String(o.failure_reason).slice(0, 300))] as [string, string]] : []),
      ])}
      ${event === "completed" ? codesTable(o.card_codes) : ""}
    `;

    return sendEmail(user.email, user.name, subject, shell(
      event === "completed" ? "Your gift card is here 🎉" : event === "refunded" ? "Order refunded" : event === "failed" ? "Order under review" : "Order received",
      intro,
      body,
    ));
  } catch (e) {
    console.warn("[giftcard-emails] buy email failed:", e instanceof Error ? e.message : e);
    return false;
  }
}

/** SELL — fired on trade received, settlement (payout credited) and rejection. */
export async function sendGiftcardSellEmail(tradeId: string, event: SellEvent): Promise<boolean> {
  try {
    const r = await query(`SELECT * FROM giftcard_sell_trades WHERE id = $1 LIMIT 1`, [tradeId]);
    const t = r.rows[0];
    if (!t) return false;
    const user = await userDetails(t.user_id);
    if (!user?.email) return false;

    const subject =
      event === "settled"
        ? `Gift card sale paid — ${money(t.payout_amount, t.currency)} credited (${t.reference})`
        : event === "rejected"
          ? `Gift card trade rejected — ${t.giftcard_name} (${t.reference})`
          : `Gift card trade received — ${t.giftcard_name} (${t.reference})`;

    const intro =
      event === "settled"
        ? "The provider approved your card. The payout below has been credited to your wallet."
        : event === "rejected"
          ? "The provider could not accept this trade. Nothing was deducted from your wallet."
          : "Your trade is in review. The payout lands in your wallet as soon as the provider confirms the card.";

    const body = `
      ${detailTable([
        ["Reference", `<span style="font-family:monospace">${esc(t.reference)}</span>`],
        ["Status", statusPill(event === "settled" ? "settled" : event === "rejected" ? "rejected" : t.status)],
        ["Card", esc(t.giftcard_name)],
        ["Card amount", money(t.amount, t.currency)],
        ["Rate", t.rate != null ? esc(t.rate) : "—"],
        ["Expected payout", money(t.payout_amount, t.currency)],
        ["Payout method", esc(t.payout_method || "NAIRA")],
        ["Provider", esc(t.provider || "—")],
        ["Submitted at", esc(t.created_at)],
        ...(event === "settled" && t.credited_at ? [["Credited at", esc(t.credited_at)] as [string, string]] : []),
        ...(event === "rejected" && t.rejection_reason ? [["Reason", esc(String(t.rejection_reason).slice(0, 300))] as [string, string]] : []),
      ])}
    `;

    return sendEmail(user.email, user.name, subject, shell(
      event === "settled" ? "Sale approved — payout credited" : event === "rejected" ? "Trade rejected" : "Trade received",
      intro,
      body,
    ));
  } catch (e) {
    console.warn("[giftcard-emails] sell email failed:", e instanceof Error ? e.message : e);
    return false;
  }
}
