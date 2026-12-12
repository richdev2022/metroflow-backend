import express from "express";
import { logAuditEvent } from "../services/audit";
import { authenticateAdmin, requirePermission } from "../middleware/adminAuth";
import {
  getLiquidityOverview,
  getLiquidityConfig,
  saveLiquidityConfig,
  getLiquidityOfficerEmails,
  saveLiquidityOfficerEmails,
  getLiquidityOfficerUserIds,
  runLiquidityAlertCheck,
} from "../services/liquidity";
import { query } from "../db";

/**
 * ADMIN — Provider Liquidity desk (mounted at /api/admin/personal/liquidity).
 *
 * The pre-funding brain behind the "Provider's Balance → Liquidity" tab:
 * forecasts each provider wallet's runway from live provider balances +
 * observed transaction velocity, SUGGESTS the amount to top up, and raises
 * alerts (admin console bell + live toasts + officer email + optional FCM)
 * whenever the float needs pre-funding to keep transactions flowing.
 *
 *   GET  /overview   full forecast: per-provider wallets, burn rates, days of
 *                    cover, suggested top-ups, ordered action list
 *   GET  /config     pre-funding policy (window, cover days, buffer, cooldown)
 *   PUT  /config     update the policy                    [manage_settings]
 *   GET  /officers   reconciliation officer alert channels
 *   PUT  /officers   update officer emails + push user ids [manage_settings]
 *   POST /alert/check force a liquidity check now          [manage_settings]
 *   GET  /history    recent liquidity alerts (admin_notifications feed)
 */
const router = express.Router();

router.use(authenticateAdmin);

/** GET /overview — the full pre-funding forecast (live balances + velocity). */
router.get("/overview", async (_req, res) => {
  try {
    const overview = await getLiquidityOverview();
    res.json({ success: true, data: overview });
  } catch (e: any) {
    res.status(502).json({ success: false, error: e?.message || "Liquidity overview unavailable" });
  }
});

router.get("/config", async (_req, res) => {
  try {
    const config = await getLiquidityConfig();
    const [emails, userIds] = await Promise.all([getLiquidityOfficerEmails(), getLiquidityOfficerUserIds()]);
    res.json({ success: true, data: { config, officers: { emails, push_user_ids: userIds } } });
  } catch (e: any) {
    res.status(500).json({ success: false, error: e?.message });
  }
});

router.put("/config", requirePermission("manage_settings"), async (req, res) => {
  try {
    const body = req.body || {};
    const config = await saveLiquidityConfig({
      window_days: body.window_days != null ? Number(body.window_days) : undefined,
      target_cover_days: body.target_cover_days != null ? Number(body.target_cover_days) : undefined,
      buffer_pct: body.buffer_pct != null ? Number(body.buffer_pct) : undefined,
      alert_cooldown_hours: body.alert_cooldown_hours != null ? Number(body.alert_cooldown_hours) : undefined,
      enabled: body.enabled,
    });
    await logAuditEvent({ action: "liquidity.config.updated", newValues: config }).catch(() => {});
    res.json({ success: true, data: { config } });
  } catch (e: any) {
    res.status(400).json({ success: false, error: e?.message });
  }
});

router.get("/officers", async (_req, res) => {
  try {
    const [emails, userIds] = await Promise.all([getLiquidityOfficerEmails(), getLiquidityOfficerUserIds()]);
    res.json({ success: true, data: { emails, push_user_ids: userIds } });
  } catch (e: any) {
    res.status(500).json({ success: false, error: e?.message });
  }
});

router.put("/officers", requirePermission("manage_settings"), async (req, res) => {
  try {
    const body = req.body || {};
    const emails = Array.isArray(body.emails)
      ? await saveLiquidityOfficerEmails(body.emails.map((e: unknown) => String(e)))
      : await getLiquidityOfficerEmails();
    let userIds: string[] = await getLiquidityOfficerUserIds();
    if (Array.isArray(body.push_user_ids)) {
      const clean: string[] = Array.from(
        new Set(body.push_user_ids.map((x: unknown) => String(x).trim()).filter(Boolean)),
      );
      const { setSetting } = await import("../services/app-config");
      await setSetting("liquidity_officer_user_ids", JSON.stringify(clean), "App-user ids receiving liquidity FCM pushes");
      userIds = clean;
    }
    await logAuditEvent({ action: "liquidity.officers.updated", newValues: { emails, push_user_ids: userIds } }).catch(() => {});
    res.json({ success: true, data: { emails, push_user_ids: userIds } });
  } catch (e: any) {
    res.status(400).json({ success: false, error: e?.message });
  }
});

/** POST /alert/check — force the liquidity check + alerting now (manual button). */
router.post("/alert/check", requirePermission("manage_settings"), async (req, res) => {
  try {
    const reason = String(req.body?.reason || "manual admin check").slice(0, 120);
    const result = await runLiquidityAlertCheck({ force: true, reason });
    res.json({ success: true, data: result });
  } catch (e: any) {
    res.status(502).json({ success: false, error: e?.message || "Liquidity check failed" });
  }
});

/** GET /history — recent liquidity alerts from the admin notification feed. */
router.get("/history", async (req, res) => {
  try {
    const limit = Math.min(parseInt(String(req.query.limit || "50"), 10) || 50, 100);
    const rows = await query(
      `SELECT id, type, title, body, is_read, created_at
         FROM admin_notifications
        WHERE type = 'liquidity_topup'
        ORDER BY created_at DESC
        LIMIT $1`,
      [limit],
    );
    res.json({ success: true, data: rows.rows });
  } catch (e: any) {
    res.status(500).json({ success: false, error: e?.message });
  }
});

export default router;
