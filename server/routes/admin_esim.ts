import express from "express";
import { query } from "../db";
import { logAuditEvent } from "../services/audit";
import { authenticateAdmin, requirePermission } from "../middleware/adminAuth";
import * as esimGo from "../services/esim-go";
import { useProvider } from "../features/personal/flags";
import { creditWallet, insertTransaction } from "../features/personal/personal-utils";
import { getSetting, setSetting } from "../services/app-config";

/**
 * ADMIN — eSIM Go travel eSIM management (mounted at /admin/esim).
 *
 * The eSIM Go balance is PLATFORM money (prepaid USD). This surface exposes:
 *
 *   GET  /overview          order stats + revenue + provider health
 *   GET  /provider          live org status: balance, min/max spend, groups
 *   GET  /orders            all eSIM orders (filters + pagination)
 *   GET  /orders/:reference order detail
 *   POST /orders/:reference/resync    pull latest order + eSIM state from eSIM Go
 *   POST /orders/:reference/refund    refund an UNUSED bundle via inventory and
 *                                     credit the user's wallet (audited, guarded)
 *   GET  /esims/:iccid       live provider eSIM detail (bundles + usage)
 *   GET  /config            esim_price_markup_pct knob
 *   PUT  /config            write the markup knob
 *
 * Read endpoints follow the Prestmit admin contract: NEVER 4xx/5xx on
 * provider problems — 200 with `configured:false` / `degraded:true` flags and
 * stable array fields so the console renders banners instead of crashing.
 */

const router = express.Router();

router.use(authenticateAdmin);
router.use(requirePermission("manage_settings"));

function esimErr(e: any): string {
  return esimGo.esimGoErr(e);
}

// ---------------------------------------------------------------------------
// Overview
// ---------------------------------------------------------------------------
/**
 * @openapi
 * /admin/esim/overview:
 *   get:
 *     summary: eSIM ops overview (stats + revenue + provider health)
 *     tags: [Admin eSIM]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200:
 *         description: Aggregated eSIM order statistics and provider state
 */
router.get("/overview", async (_req, res) => {
  try {
    const stats = await query(`
      SELECT
        COUNT(*)::int AS total_orders,
        COUNT(*) FILTER (WHERE status = 'success')::int AS success_orders,
        COUNT(*) FILTER (WHERE status = 'pending' OR status = 'processing')::int AS pending_orders,
        COUNT(*) FILTER (WHERE status = 'failed' OR status = 'refunded')::int AS failed_orders,
        COUNT(*) FILTER (WHERE fulfilment_mode = 'simulated')::int AS simulated_orders,
        COUNT(*) FILTER (WHERE kind = 'topup')::int AS topup_orders,
        COALESCE(SUM(total) FILTER (WHERE status = 'success' AND currency = 'NGN'), 0) AS revenue_ngn,
        COALESCE(SUM(fee) FILTER (WHERE status = 'success' AND currency = 'NGN'), 0) AS fees_ngn,
        COALESCE(SUM(price_usd) FILTER (WHERE status = 'success'), 0) AS spend_usd,
        COUNT(DISTINCT user_id)::int AS unique_users
      FROM esim_orders
    `);
    const recent = await query(
      `SELECT reference, user_id, package_name, country_name, kind, total, status, fulfilment_mode, created_at
         FROM esim_orders ORDER BY created_at DESC LIMIT 10`,
    );
    const live = await useProvider("esim", esimGo.isEsimGoConfigured());
    res.json({
      success: true,
      data: {
        stats: stats.rows[0] || {},
        recent_orders: recent.rows,
        provider: {
          configured: esimGo.isEsimGoConfigured(),
          routing_live: live,
          host: esimGo.esimGoBaseUrl(),
        },
      },
    });
  } catch (e: any) {
    res.status(500).json({ success: false, error: e?.message || "Overview failed" });
  }
});

// ---------------------------------------------------------------------------
// Provider status (live org state — balance is platform money)
// ---------------------------------------------------------------------------
/**
 * @openapi
 * /admin/esim/provider:
 *   get:
 *     summary: Live eSIM Go organisation status (balance, spend caps, groups)
 *     tags: [Admin eSIM]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200:
 *         description: Organisation state; degraded:true when the API call fails
 */
router.get("/provider", async (_req, res) => {
  const configured = esimGo.isEsimGoConfigured();
  if (!configured) {
    return res.json({
      success: true,
      data: {
        configured: false,
        degraded: false,
        org: null,
        groups: [],
        catalogue_size: 0,
        hint: "Set ESIM_GO_API_KEY in the backend environment to enable live travel eSIMs.",
      },
    });
  }
  let degraded = false;
  let error: string | null = null;
  let org: any = null;
  let groups: any[] = [];
  let catalogueSize = 0;
  try {
    org = await esimGo.getOrganisation();
  } catch (e: any) { degraded = true; error = esimErr(e); }
  try { groups = await esimGo.getOrganisationGroups(); } catch { /* non-fatal */ }
  try { catalogueSize = (await esimGo.catalogue()).length; } catch { /* non-fatal */ }
  res.json({
    success: true,
    data: {
      configured: true,
      degraded,
      error,
      host: esimGo.esimGoBaseUrl(),
      org,
      groups,
      catalogue_size: catalogueSize,
      routing_live: await useProvider("esim", configured),
      low_balance: org ? Number(org.balance || 0) <= Math.max(Number(org.minimumSpend || 0) / 2, 20) : false,
    },
  });
});

// ---------------------------------------------------------------------------
// Orders
// ---------------------------------------------------------------------------
/**
 * @openapi
 * /admin/esim/orders:
 *   get:
 *     summary: All eSIM orders (filters + pagination)
 *     tags: [Admin eSIM]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: query
 *         name: status
 *         schema: { type: string }
 *       - in: query
 *         name: mode
 *         schema: { type: string, description: esimgo|simulated|flutterwave }
 *       - in: query
 *         name: q
 *         schema: { type: string, description: reference / package / iccid search }
 *       - in: query
 *         name: page
 *         schema: { type: integer, default: 1 }
 *       - in: query
 *         name: perPage
 *         schema: { type: integer, default: 25, maximum: 100 }
 *     responses:
 *       200:
 *         description: Paginated order list with total count
 */
router.get("/orders", async (req, res) => {
  try {
    const page = Math.max(1, Number(req.query.page || 1));
    const perPage = Math.min(100, Math.max(1, Number(req.query.perPage || 25)));
    const status = String(req.query.status || "").trim();
    const mode = String(req.query.mode || "").trim();
    const q = String(req.query.q || "").trim();
    const where: string[] = [];
    const params: any[] = [];
    if (status) { params.push(status); where.push(`status = $${params.length}`); }
    if (mode) { params.push(mode); where.push(`fulfilment_mode = $${params.length}`); }
    if (q) {
      params.push(`%${q.toLowerCase()}%`);
      const n = params.length;
      where.push(`(LOWER(reference) LIKE $${n} OR LOWER(package_name) LIKE $${n} OR LOWER(COALESCE(iccid,'')) LIKE $${n} OR LOWER(COALESCE(esim_go_reference,'')) LIKE $${n})`);
    }
    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const countRes = await query(`SELECT COUNT(*)::int AS c FROM esim_orders ${whereSql}`, params);
    const rows = await query(
      `SELECT * FROM esim_orders ${whereSql} ORDER BY created_at DESC LIMIT ${perPage} OFFSET ${(page - 1) * perPage}`,
      params,
    );
    res.json({ success: true, data: { orders: rows.rows, total: countRes.rows[0]?.c || 0, page, perPage } });
  } catch (e: any) {
    res.status(500).json({ success: false, error: e?.message || "Orders query failed" });
  }
});

/**
 * @openapi
 * /admin/esim/orders/{reference}:
 *   get:
 *     summary: eSIM order detail
 *     tags: [Admin eSIM]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: reference
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Full order row (incl. activation + provider response)
 *       404:
 *         description: Unknown reference
 */
router.get("/orders/:reference", async (req, res) => {
  try {
    const r = await query(
      `SELECT * FROM esim_orders WHERE reference = $1 OR esim_go_reference = $1 LIMIT 1`,
      [String(req.params.reference)],
    );
    if (!r.rows[0]) return res.status(404).json({ success: false, error: "Order not found" });
    res.json({ success: true, data: { order: r.rows[0] } });
  } catch (e: any) {
    res.status(500).json({ success: false, error: e?.message || "Order query failed" });
  }
});

/**
 * @openapi
 * /admin/esim/orders/{reference}/resync:
 *   post:
 *     summary: Pull latest order + eSIM state from eSIM Go into the local row
 *     description: |
 *      Re-fetches the provider order (and eSIM detail when an ICCID exists)
 *      and updates status, assignment, usage and lifecycle fields. Use this
 *      when a webhook was missed or an order is stuck in processing.
 *     tags: [Admin eSIM]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: reference
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Order resynced (returns the updated row)
 *       400:
 *         description: Provider not configured / order has no provider reference
 */
router.post("/orders/:reference/resync", async (req, res) => {
  try {
    if (!esimGo.isEsimGoConfigured()) return res.status(400).json({ success: false, error: "eSIM Go is not configured" });
    const r = await query(
      `SELECT * FROM esim_orders WHERE reference = $1 OR esim_go_reference = $1 LIMIT 1`,
      [String(req.params.reference)],
    );
    const order = r.rows[0];
    if (!order) return res.status(404).json({ success: false, error: "Order not found" });
    if (order.fulfilment_mode !== "esimgo") return res.status(400).json({ success: false, error: "Only live eSIM Go orders can be resynced" });

    let providerOrder: any = null;
    if (order.esim_go_reference) providerOrder = await esimGo.getOrder(String(order.esim_go_reference)).catch(() => null);
    let esimDetail: any = null;
    if (order.iccid) esimDetail = await esimGo.getEsim(String(order.iccid)).catch(() => null);

    // Derive assignment + completion from the provider order when the local
    // row is still pending/processing.
    const rows = Array.isArray(providerOrder?.order) ? providerOrder.order : [];
    let iccid = order.iccid, matchingId = order.matching_id, smdp = order.smdp_address;
    for (const row of rows) {
      const esims = Array.isArray(row?.esims) ? row.esims : [];
      if (esims.length && esims[0]?.iccid) {
        iccid = String(esims[0].iccid);
        matchingId = String(esims[0].matchingId || "");
        smdp = String(esims[0].smdpAddress || "");
      }
    }
    const orderStatus = String(providerOrder?.status || "").toLowerCase();
    const usage = esimDetail
      ? {
          status: esimDetail?.status ? String(esimDetail.status) : null,
          bundles: (Array.isArray(esimDetail?.bundles) ? esimDetail.bundles : []).map((b: any) => ({
            name: String(b?.name || ""),
            remainingMb: b?.unlimited ? -1 : Math.round(Number(b?.remainingQuantity || 0) / 1_000_000),
            initialMb: b?.unlimited ? -1 : Math.round(Number(b?.initialQuantity || 0) / 1_000_000),
            percentLeft: b?.unlimited || !Number(b?.initialQuantity) ? -1 : Math.round((Number(b?.remainingQuantity || 0) / Number(b?.initialQuantity)) * 100),
            unlimited: !!b?.unlimited,
            endTime: b?.endTime ? String(b.endTime) : null,
          })),
        }
      : null;
    const activation = iccid && smdp && matchingId ? esimGo.activationCode(smdp, matchingId) : order.activation_code;
    await query(
      `UPDATE esim_orders SET
         iccid = COALESCE($2, iccid), matching_id = COALESCE($3, matching_id), smdp_address = COALESCE($4, smdp_address),
         activation_code = COALESCE($5, activation_code),
         esim_go_reference = COALESCE($6, esim_go_reference),
         status = CASE WHEN $2::varchar IS NOT NULL AND status IN ('pending','processing') THEN 'success' ELSE status END,
         esim_status = COALESCE($7, esim_status),
         last_usage = COALESCE($8::jsonb, last_usage),
         usage_updated_at = CASE WHEN $8::jsonb IS NOT NULL THEN CURRENT_TIMESTAMP ELSE usage_updated_at END,
         provider_response = COALESCE($9::jsonb, provider_response),
         updated_at = CURRENT_TIMESTAMP
       WHERE id = $1`,
      [order.id, iccid, matchingId, smdp, activation,
       providerOrder?.orderReference ? String(providerOrder.orderReference) : null,
       usage?.status || null, usage ? JSON.stringify(usage) : null,
       providerOrder ? JSON.stringify(providerOrder) : null],
    );
    await logAuditEvent({
      userId: (req as any).admin?.id || null,
      action: "esim.order.resync",
      entityType: "esim_order",
      entityId: String(order.reference),
      newValues: { provider_status: orderStatus || null, iccid: iccid || null },
    }).catch(() => {});
    const fresh = await query(`SELECT * FROM esim_orders WHERE id = $1`, [order.id]);
    res.json({ success: true, data: { order: fresh.rows[0], provider_order_status: orderStatus || null } });
  } catch (e: any) {
    res.status(502).json({ success: false, error: esimErr(e) || e?.message || "Resync failed" });
  }
});

/**
 * @openapi
 * /admin/esim/orders/{reference}/refund:
 *   post:
 *     summary: Refund an unused bundle to the eSIM Go balance and the user wallet
 *     description: |
 *       Finds the order's unused inventory row on eSIM Go (GET /inventory by
 *       bundle name + ICCID), refunds it to the organisation balance
 *       (POST /inventory/refund), then credits the buyer's wallet in full and
 *       records the refund transaction. Guarded: only 'success' live orders
 *       that were never refunded; idempotent via the refunded_at flag.
 *     tags: [Admin eSIM]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: reference
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Refund completed (provider + wallet)
 *       400:
 *         description: Order not refundable (not success / already refunded / no unused inventory)
 */
router.post("/orders/:reference/refund", async (req, res) => {
  try {
    if (!esimGo.isEsimGoConfigured()) return res.status(400).json({ success: false, error: "eSIM Go is not configured" });
    const r = await query(`SELECT * FROM esim_orders WHERE reference = $1 LIMIT 1`, [String(req.params.reference)]);
    const order = r.rows[0];
    if (!order) return res.status(404).json({ success: false, error: "Order not found" });
    if (order.status !== "success") return res.status(400).json({ success: false, error: `Only successful orders can be refunded (current: ${order.status})` });
    if (order.refunded_at) return res.status(400).json({ success: false, error: "Order was already refunded" });
    if (order.fulfilment_mode === "simulated") {
      // Simulated orders: nothing to return to the provider — refund the wallet only.
      await creditWallet(order.wallet_id, Number(order.total));
      await insertTransaction({
        userId: order.user_id, businessId: order.business_id ?? null, walletId: order.wallet_id,
        reference: `${order.reference}-REFUND`, type: "credit", transactionType: "esim_refund",
        amount: Number(order.total), currency: order.currency || "NGN",
        description: "Refund — simulated eSIM order (admin)",
      });
      await query(`UPDATE esim_orders SET status = 'refunded', refunded_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = $1`, [order.id]);
      return res.json({ success: true, data: { refunded: "wallet-only (simulated order)" } });
    }
    if (!order.iccid) return res.status(400).json({ success: false, error: "Order has no ICCID — resync it first" });

    // Locate the unused inventory row for this bundle + eSIM.
    const inventory = await esimGo.getInventory();
    const item = inventory.find((inv: any) =>
      (!order.iccid || String(inv?.iccid || "") === String(order.iccid)) &&
      String(inv?.bundleName || inv?.bundle?.name || inv?.name || "") === String(order.package_code));
    if (!item || item?.quantity === 0) {
      return res.status(400).json({ success: false, error: "No unused inventory found on eSIM Go for this eSIM (the bundle may already be in use — partial refunds are not supported)" });
    }
    await esimGo.refundInventory(Number(item.usageId || item?.usage_id), 1);
    await creditWallet(order.wallet_id, Number(order.total));
    await insertTransaction({
      userId: order.user_id, businessId: order.business_id ?? null, walletId: order.wallet_id,
      reference: `${order.reference}-REFUND`, type: "credit", transactionType: "esim_refund",
      amount: Number(order.total), currency: order.currency || "NGN",
      description: "Refund — travel eSIM order (admin, unused bundle)",
    });
    await query(
      `UPDATE esim_orders SET status = 'refunded', refunded_at = CURRENT_TIMESTAMP, refunded_usd = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
      [order.id, Number(item?.price ?? order.price_usd ?? null)],
    );
    await logAuditEvent({
      userId: (req as any).admin?.id || null,
      action: "esim.order.refund",
      entityType: "esim_order",
      entityId: String(order.reference),
      newValues: { usageId: item?.usageId ?? null, amount: Number(order.total) },
    }).catch(() => {});
    res.json({ success: true, data: { refunded: "provider + wallet", usage_id: item?.usageId ?? null } });
  } catch (e: any) {
    res.status(502).json({ success: false, error: esimErr(e) || e?.message || "Refund failed" });
  }
});

// ---------------------------------------------------------------------------
// Live eSIM inspection
// ---------------------------------------------------------------------------
/**
 * @openapi
 * /admin/esim/esims/{iccid}:
 *   get:
 *     summary: Live eSIM detail from eSIM Go (bundles, usage, status)
 *     tags: [Admin eSIM]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: iccid
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Provider eSIM object (degraded:true on failure)
 */
router.get("/esims/:iccid", async (req, res) => {
  if (!esimGo.isEsimGoConfigured()) return res.json({ success: true, data: { configured: false, esim: null } });
  try {
    const esim = await esimGo.getEsim(String(req.params.iccid));
    res.json({ success: true, data: { configured: true, degraded: false, esim } });
  } catch (e: any) {
    res.json({ success: true, data: { configured: true, degraded: true, error: esimErr(e), esim: null } });
  }
});

// ---------------------------------------------------------------------------
// Pricing knob
// ---------------------------------------------------------------------------
/**
 * @openapi
 * /admin/esim/config:
 *   get:
 *     summary: eSIM pricing configuration (markup over USD catalogue price)
 *     tags: [Admin eSIM]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200:
 *         description: Current markup percentage
 */
router.get("/config", async (_req, res) => {
  const pct = Number(await getSetting("esim_price_markup_pct", "10"));
  res.json({ success: true, data: { markup_pct: Number.isFinite(pct) ? pct : 10 } });
});

/**
 * @openapi
 * /admin/esim/config:
 *   put:
 *     summary: Set the eSIM price markup percentage (0-100)
 *     tags: [Admin eSIM]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               markup_pct: { type: number, example: 10 }
 *     responses:
 *       200:
 *         description: Markup saved
 */
router.put("/config", async (req, res) => {
  const pct = Number(req.body?.markup_pct);
  if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
    return res.status(400).json({ success: false, error: "markup_pct must be a number between 0 and 100" });
  }
  await setSetting("esim_price_markup_pct", String(pct));
  await logAuditEvent({
    userId: (req as any).admin?.id || null,
    action: "esim.config.markup",
    entityType: "system_settings",
    entityId: "esim_price_markup_pct",
    newValues: { markup_pct: pct },
  }).catch(() => {});
  res.json({ success: true, data: { markup_pct: pct } });
});

// ---------------------------------------------------------------------------
// Catalogue browser (NGN-priced, same mapping users see)
// ---------------------------------------------------------------------------
/**
 * @openapi
 * /admin/esim/catalogue:
 *   get:
 *     summary: Live eSIM Go catalogue with NGN pricing (admin view)
 *     tags: [Admin eSIM]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: query
 *         name: country
 *         schema: { type: string }
 *         description: ISO-2 destination filter
 *     responses:
 *       200:
 *         description: Bundle list with USD + NGN prices (degraded-safe)
 */
router.get("/catalogue", async (req, res) => {
  const configured = esimGo.isEsimGoConfigured();
  if (!configured) {
    return res.json({ success: true, data: { configured: false, degraded: false, bundles: [], markup_pct: null, fx_rate: null } });
  }
  try {
    const bundles = await esimGo.catalogue();
    const { getUsdNgnRate } = await import("../services/fx");
    const pct = Number(await getSetting("esim_price_markup_pct", "10"));
    const { rate } = await getUsdNgnRate();
    const country = String(req.query.country || "").toUpperCase();
    const rows = bundles
      .filter((b) => !country || (b.countries || []).some((c) => String(c.iso || "").toUpperCase() === country))
      .map((b) => {
        const c0 = b.countries?.[0] || { iso: "GL", name: "Global", region: "Global" };
        const priceNgn = Math.round(b.price * rate * (1 + (Number.isFinite(pct) ? pct : 10) / 100) * 100) / 100;
        const unit = String(b.durationUnit || "day").toLowerCase();
        const days = unit.startsWith("week") ? Number(b.duration) * 7 : unit.startsWith("month") ? Number(b.duration) * 30 : Number(b.duration || 0);
        return {
          name: b.name,
          description: b.description,
          countries: b.countries || [],
          data_amount_mb: b.unlimited ? -1 : Number(b.dataAmount || 0),
          validity_days: days,
          unlimited: !!b.unlimited,
          price_usd: b.price,
          price_ngn: priceNgn,
          currency: "NGN",
          group: (b.groups || [])[0] || "",
          country_code: String(c0.iso || "GL").toUpperCase(),
          country_name: c0.name || "Global",
          region: c0.region || "Global",
        };
      });
    res.json({ success: true, data: { configured: true, degraded: false, bundles: rows, markup_pct: Number.isFinite(pct) ? pct : 10, fx_rate: rate, catalogue_size: bundles.length } });
  } catch (e: any) {
    res.json({ success: true, data: { configured: true, degraded: true, error: esimErr(e), bundles: [], markup_pct: null, fx_rate: null } });
  }
});

export default router;
