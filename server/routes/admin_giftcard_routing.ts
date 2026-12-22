import express from "express";
import { query } from "../db";
import { logAuditEvent } from "../services/audit";
import { authenticateAdmin, requirePermission } from "../middleware/adminAuth";
import * as prestmit from "../services/prestmit";
import * as sogo from "../services/sogo";
import {
  GiftcardDirection,
  getRoutingConfig,
  getRoutingStatusSnapshot,
  probeAllProviders,
  updateRoutingConfig,
  getSellRateTable,
} from "../features/personal/giftcard-routing";

/**
 * ADMIN — Gift card provider routing desk (mounted at /api/admin/personal/giftcards/routing-*, products).
 *
 * Lets the admin:
 *   - see the live routing config + provider health per DIRECTION (buy / sell),
 *   - switch the whole direction between AUTO (best-rate + downtime failover)
 *     and MANUAL (a pinned provider),
 *   - pin INDIVIDUAL gift card products to a provider for buy or sell,
 *   - browse the FULL product catalogue of BOTH providers for either direction
 *     (prestmit fetch-buyable-giftcards + sellableGiftcards, sogo products +
 *     sell catalog) with the current route assignment on every row,
 *   - trigger a health probe on demand.
 *
 *   GET   /api/admin/personal/giftcards/routing          → config + health snapshot
 *   PUT   /api/admin/personal/giftcards/routing          → { direction, mode?, provider? }
 *   POST  /api/admin/personal/giftcards/routing/probe    → run health probes now
 *   GET   /api/admin/personal/giftcards/products         → ?direction=buy|sell&search=&page=&perPage=
 *   PUT   /api/admin/personal/giftcards/products/route   → { direction, product_key, provider|null }
 *   GET   /api/admin/personal/giftcards/config           → gift card pricing (our margin)
 *   PUT   /api/admin/personal/giftcards/config           → write pricing knobs
 */

import { getGiftcardPricingHandler, putGiftcardPricingHandler } from "./admin_giftcards_account";

const router = express.Router();

router.use(authenticateAdmin);
router.use(requirePermission("manage_settings"));

const DIRECTIONS: GiftcardDirection[] = ["buy", "sell"];

// Gift card pricing (our margin) — PLATFORM-level, provider-agnostic: these
// percent knobs apply to whichever provider the routing table picks. Same
// handler implementations as the provider-account router's compat /config.
router.get("/config", getGiftcardPricingHandler);
router.put("/config", putGiftcardPricingHandler);

router.get("/routing", async (_req, res) => {
  try {
    res.json({ success: true, data: await getRoutingStatusSnapshot() });
  } catch (e: any) {
    res.status(500).json({ success: false, error: e?.message || "Failed to load routing status" });
  }
});

router.put("/routing", async (req, res) => {
  try {
    const { direction, mode, provider } = req.body || {};
    if (!DIRECTIONS.includes(direction)) {
      return res.status(400).json({ success: false, error: "direction must be 'buy' or 'sell'" });
    }
    if (mode && !["auto", "manual"].includes(mode)) {
      return res.status(400).json({ success: false, error: "mode must be 'auto' or 'manual'" });
    }
    if (provider && !["sogo", "prestmit"].includes(provider)) {
      return res.status(400).json({ success: false, error: "provider must be 'sogo' or 'prestmit'" });
    }
    const patch: any = { [direction]: {} };
    if (mode) patch[direction].mode = mode;
    if (provider) patch[direction].manual_provider = provider;
    const config = await updateRoutingConfig(patch);
    await logAuditEvent({
      userId: (req as any).admin?.id || null,
      action: "giftcard.routing.update",
      entityType: "system_settings",
      entityId: "giftcard_routing_config",
      newValues: { direction, mode, provider },
    }).catch(() => {});
    res.json({ success: true, data: config });
  } catch (e: any) {
    res.status(400).json({ success: false, error: e?.message || "Failed to update routing" });
  }
});

router.post("/routing/probe", async (_req, res) => {
  try {
    const health = await probeAllProviders();
    res.json({ success: true, data: health });
  } catch (e: any) {
    res.status(500).json({ success: false, error: e?.message || "Probe failed" });
  }
});

router.get("/products", async (req, res) => {
  try {
    const direction = (String(req.query.direction || "buy").toLowerCase() === "sell" ? "sell" : "buy") as GiftcardDirection;
    const search = String(req.query.search || "").trim().toLowerCase();
    const page = Math.max(1, Number(req.query.page) || 1);
    const perPage = Math.min(Math.max(Number(req.query.perPage) || 25, 1), 100);
    const cfg = await getRoutingConfig();
    const routes = cfg.product_routes[direction] || {};

    type Row = {
      provider: string;
      product_key: string;
      title: string;
      currency: string | null;
      min_price: number | null;
      max_price: number | null;
      image: string | null;
      regions: string[];
      rate_ngn: number | null;
      route_provider: string | null;
    };
    let rows: Row[] = [];

    if (direction === "buy") {
      // ---- PRESTMIT buyable catalogue (first 2 pages is plenty for the desk) ----
      if (prestmit.isPrestmitConfigured()) {
        for (let p = 1; p <= 2; p++) {
          const pageData = await prestmit.fetchBuyableGiftcards({ page: p, perPage: 25 }).catch(() => null);
          for (const c of pageData?.data || []) {
            rows.push({
              provider: "prestmit",
              product_key: String(c.sku),
              title: String(c.title || `SKU ${c.sku}`),
              currency: c.currency?.code || null,
              min_price: c.minPrice != null ? Number(c.minPrice) : null,
              max_price: c.maxPrice != null ? Number(c.maxPrice) : null,
              image: c.imageUrl || null,
              regions: (c.regions || []).map((r: any) => String(r?.code || r?.name || "")),
              rate_ngn: null,
              route_provider: routes[String(c.sku)] || null,
            });
          }
          const lastPage = Number(pageData?.meta?.last_page || 1);
          if (p >= lastPage) break;
        }
      }
      // ---- SOGO buyable products (first country page-set) ----
      if (sogo.isSogoConfigured()) {
        const products = await sogo.giftcardBuyProducts({ page: 1 }).catch(() => null);
        const list = Array.isArray(products) ? products : (products?.data || products?.products || []);
        for (const p of (list || []).slice(0, 100)) {
          rows.push({
            provider: "sogo",
            product_key: String(p.product_id),
            title: String(p.product_name || p.brand_name || `Product ${p.product_id}`),
            currency: p.currency_code || null,
            min_price: p.min_recipient_denomination != null ? Number(p.min_recipient_denomination) : (p.fixed_recipient_denominations?.[0] != null ? Number(p.fixed_recipient_denominations[0]) : null),
            max_price: p.max_recipient_denomination != null ? Number(p.max_recipient_denomination) : (p.fixed_recipient_denominations?.slice(-1)?.[0] != null ? Number(p.fixed_recipient_denominations.slice(-1)[0]) : null),
            image: (p.logo_urls || [])[0] || null,
            regions: p.country_code ? [String(p.country_code)] : [],
            rate_ngn: null,
            route_provider: routes[String(p.product_id)] || null,
          });
        }
      }
    } else {
      // ---- SELL: both providers' sellable cards + live NGN rates ----
      const table = await getSellRateTable();
      for (const r of table.prestmit) {
        rows.push({
          provider: "prestmit",
          product_key: r.id,
          title: r.name,
          currency: "USD",
          min_price: null,
          max_price: null,
          image: null,
          regions: r.country ? [r.country] : [],
          rate_ngn: r.rate,
          route_provider: routes[r.id] || null,
        });
      }
      for (const r of table.sogo) {
        rows.push({
          provider: "sogo",
          product_key: r.slug,
          title: r.name,
          currency: "USD",
          min_price: null,
          max_price: null,
          image: null,
          regions: r.countries,
          rate_ngn: r.rateNgn,
          route_provider: routes[r.slug] || null,
        });
      }
    }

    if (search) {
      rows = rows.filter((r) => r.title.toLowerCase().includes(search) || r.product_key.toLowerCase().includes(search));
    }
    rows.sort((a, b) => a.title.localeCompare(b.title));
    const total = rows.length;
    const start = (page - 1) * perPage;
    res.json({
      success: true,
      data: {
        direction,
        products: rows.slice(start, start + perPage),
        pagination: { page, perPage, total, totalPages: Math.ceil(total / perPage) },
      },
    });
  } catch (e: any) {
    res.status(500).json({ success: false, error: e?.message || "Failed to load products" });
  }
});

router.put("/products/route", async (req, res) => {
  try {
    const { direction, product_key, provider } = req.body || {};
    if (!DIRECTIONS.includes(direction)) {
      return res.status(400).json({ success: false, error: "direction must be 'buy' or 'sell'" });
    }
    const key = String(product_key || "").trim();
    if (!key) return res.status(400).json({ success: false, error: "product_key is required" });
    const cfg = await getRoutingConfig();
    if (provider === null || provider === "" || provider === "auto") {
      delete cfg.product_routes[direction][key];
    } else if (provider === "sogo" || provider === "prestmit") {
      cfg.product_routes[direction][key] = provider;
    } else {
      return res.status(400).json({ success: false, error: "provider must be 'sogo', 'prestmit', 'auto' or null" });
    }
    const next = await updateRoutingConfig({ product_routes: { [direction]: cfg.product_routes[direction] } });
    await logAuditEvent({
      userId: (req as any).admin?.id || null,
      action: "giftcard.product_route.update",
      entityType: "system_settings",
      entityId: "giftcard_routing_config",
      newValues: { direction, product_key: key, provider: provider ?? "auto" },
    }).catch(() => {});
    res.json({ success: true, data: next });
  } catch (e: any) {
    res.status(400).json({ success: false, error: e?.message || "Failed to set product route" });
  }
});

export default router;
