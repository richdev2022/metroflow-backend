import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * PERSONAL ADMIN OVERVIEW — the 500 that blanked two console tabs (2026-12-22).
 *
 * The operator reported: Personal Overview tab → "Internal Server Error",
 * Personal Products tab → error. BOTH tabs share GET /api/admin/personal/overview
 * (the products router's handler, mounted before adminPersonalRouter's).
 *
 * Root causes pinned here:
 *   1. The handler ran ~19 stat queries in ONE Promise.all — a single failing
 *      table 500'd the whole endpoint. Now each slot settles independently and
 *      failures are reported in `degraded` while the rest of the page serves.
 *   2. The gift card stats read the legacy `gift_card_trades` table, which the
 *      current Sogo/Prestmit rails never write (they use giftcard_sell_trades
 *      + giftcard_buy_orders). Pinned: the SQL must reference the real tables.
 */

vi.mock("../db", () => ({ query: vi.fn() }));
vi.mock("../services/app-config", () => ({ getSetting: vi.fn(async (_k: string, d: string) => d) }));
vi.mock("../services/fx", () => ({ getFxProvider: vi.fn(async () => "auto") }));
vi.mock("../services/audit", () => ({ logAuditEvent: vi.fn(async () => ({})) }));
vi.mock("../middleware/adminAuth", () => ({
    authenticateAdmin: (_a: any, _b: any, c: any) => c(),
    requirePermission: () => (_a: any, _b: any, c: any) => c(),
}));
vi.mock("../features/personal/flags", () => ({
    PERSONAL_SERVICES: ["bills", "giftcards", "esim", "virtualcards", "crypto", "savings", "swap", "social", "live"],
    ROUTED_SERVICES: ["bills", "giftcards", "esim", "virtualcards", "crypto"],
    getAllPercentSettings: vi.fn(async () => ({})),
    getPersonalServiceFlags: vi.fn(async () => ({ bills: true, giftcards: true })),
    getProviderModes: vi.fn(async () => ({ bills: "auto", giftcards: "auto" })),
    setPercent: vi.fn(async () => ({})),
}));

import { personalOverviewHandler } from "../features/personal/admin";
import { query } from "../db";

const { query: queryMock } = (await import("../db")) as any;

function makeRes() {
    return {
        statusCode: 0,
        body: null as any,
        status(c: number) { this.statusCode = c; return this; },
        json(b: any) { if (!this.statusCode) this.statusCode = 200; this.body = b; return this; },
    };
}

const statRow = { count: 2, volume: "1000", fees: "10", success: 1, failed: 1, pending: 0 };
const usersRow = { personal_users: 3, total_users: 10, unclassified_users: 0 };

beforeEach(() => {
    vi.clearAllMocks();
    // Default: every stat query answers one row; the recent-activity UNION and
    // the per-service LIMIT queries answer rows[].
    queryMock.mockImplementation(async (sql: string) => {
        if (String(sql).includes("ORDER BY created_at DESC")) return { rows: [] };
        return { rows: [{ ...statRow, ...(String(sql).includes("account_type='personal'") ? usersRow : {}), ...(String(sql).includes("total_cards") ? { total_cards: 1, active_cards: 1, card_balance: "50" } : {}), ...(String(sql).includes("total_vaults") ? { total_vaults: 1, active_vaults: 1, vault_balance: "0", autosave_vaults: 0 } : {}), ...(String(sql).includes("feed_posts") ? { posts: 1, posts_7d: 1, polls: 1, votes: 1, likes: 1, comments: 1 } : {}), ...(String(sql).includes("live_sessions") ? { sessions: 1, sessions_7d: 1, live_now: 0, total_views: 0 } : {}) }] };
    });
});

afterEach(() => {
    vi.restoreAllMocks();
});

describe("personalOverviewHandler — fault isolation", () => {
    it("200 with populated services on a healthy DB and no degraded entries", async () => {
        const res = makeRes();
        await personalOverviewHandler({}, res as any);
        expect(res.statusCode).toBe(200);
        expect(res.body.success).toBe(true);
        expect(res.body.data.services.giftcards["7d"].count).toBe(2);
        expect(res.body.data.users.personal_users).toBe(3);
        expect(res.body.data.degraded).toEqual([]);
    });

    it("gift card stats read the REAL trade tables, not the legacy gift_card_trades", async () => {
        const res = makeRes();
        await personalOverviewHandler({}, res as any);
        const sqls: string[] = queryMock.mock.calls.map((c: any[]) => String(c[0]));
        const gcSqls = sqls.filter((s) => s.includes("payout_amount") && s.includes("total_charged"));
        expect(gcSqls.length).toBeGreaterThanOrEqual(2); // 7d + 30d windows
        for (const s of gcSqls) {
            expect(s).toContain("giftcard_sell_trades");
            expect(s).toContain("giftcard_buy_orders");
            expect(s).not.toContain("gift_card_trades");
        }
        expect(res.statusCode).toBe(200);
    });

    it("does NOT 500 when a service table is missing — zeros the slot, names it in degraded", async () => {
        queryMock.mockImplementation(async (sql: string) => {
            if (String(sql).includes("esim_orders")) {
                const err: any = new Error('relation "esim_orders" does not exist');
                err.code = "42P01";
                throw err;
            }
            if (String(sql).includes("ORDER BY created_at DESC")) return { rows: [] };
            return { rows: [{ ...statRow, ...(String(sql).includes("account_type='personal'") ? usersRow : {}) }] };
        });
        const res = makeRes();
        await personalOverviewHandler({}, res as any);
        expect(res.statusCode).toBe(200);
        expect(res.body.success).toBe(true);
        // The recent-activity UNION also references esim_orders, so it degrades
        // alongside the two esim stat slots — the rest still serves.
        expect(res.body.data.degraded).toEqual(["esim7", "esim30", "recent_activity"]);
        expect(res.body.data.services.esim["7d"].count).toBe(0);
        expect(res.body.data.services.giftcards["7d"].count).toBe(2);
    });

    it("recent-activity failure degrades to an empty feed instead of a 500", async () => {
        queryMock.mockImplementation(async (sql: string) => {
            if (String(sql).includes("UNION ALL")) {
                const err: any = new Error('relation "gift_card_trades" does not exist');
                throw err;
            }
            if (String(sql).includes("ORDER BY created_at DESC")) return { rows: [] };
            return { rows: [{ ...statRow, ...(String(sql).includes("account_type='personal'") ? usersRow : {}) }] };
        });
        const res = makeRes();
        await personalOverviewHandler({}, res as any);
        expect(res.statusCode).toBe(200);
        expect(res.body.data.recent).toEqual([]);
        expect(res.body.data.degraded).toContain("recent_activity");
    });
});
