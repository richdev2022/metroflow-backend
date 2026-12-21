import express from "express";
import crypto from "crypto";
import multer from "multer";
import { uploadMediaBuffer } from "../services/media-upload";
import { logAuditEvent } from "../services/audit";
import { loginAdmin, AdminAccountLockedError } from "../services/admin-auth";
import { authenticateAdmin, requirePermission, AuthenticatedAdminRequest } from "../middleware/adminAuth";
import { query, pool } from "../db";
import { generateOTP, getOTPExpiry, hashPassword, hashOtp, otpMatches, validatePasswordPolicy } from "../services/auth";
import { sendEmail, generateAdminInviteEmailHtml, generateMaintenanceModeEmailHtml, generateBroadcastEmailHtml, sendDisputeAdminAlert, emailLogoHeader, getEmailConfigWithMeta, saveEmailConfig, EMAIL_CONFIG_KEYS } from "../services/email";
import { createWallet } from "../services/wallet";
import {
  getDisputeAdminEmails,
  setDisputeAdminEmails,
  parseEmailList,
  disputeAdminEmails,
} from "./disputes";
import { getSetting, setSetting, getIntlTransferConfig, getIntlPayoutLimits, getIntlPayoutSourceCurrency, DEFAULT_PAYOUT_LIMITS } from "../services/app-config";
import { sendPushToAll } from "../services/push";
import { sendWebPushToUsers } from "../services/webPush";
import adminDisputesRouter from "./admin_disputes";
import adminFraudRouter from "./admin_fraud";
import personalAdminRouter from "../features/personal/admin";
import { invalidateActiveProviderCache, getActiveTransferProviderName } from "../services/providers/factory";
import { reverseFailedTransfer } from "../services/transfer";
import { invalidatePlanLimitsCache } from "../lib/ai-usage";
import { verifyPayment } from "../services/squad";
import { processSogoEvent } from "./personal-webhooks";
import { AVAILABLE_PERMISSIONS } from "../config/permissions";
import {
  creditPlatformWallet,
  debitPlatformWallet,
  creditRevenueWallet,
  debitRevenueWallet,
} from "../services/fees";
import { maybePayReferralBonus, getReferralConfig } from "../services/referral";

// VAPT MF-008: `xlsx` (SheetJS) package removed — abandoned upstream with
// unfixable advisories; only CSV export was ever used, now served by
// server/utils/csv.ts (toCsv).
import { toCsv } from "../utils/csv";
import { generateBusinessId } from "../utils/idGenerator";

const router = express.Router();

const authRouter = express.Router();
const protectedRouter = express.Router();

protectedRouter.use(authenticateAdmin);

const toJsonbParam = (value: unknown, fallback: unknown = []) => {
  const normalized = value === undefined || value === null || value === "" ? fallback : value;

  if (typeof normalized === "string") {
    try {
      JSON.parse(normalized);
      return normalized;
    } catch {
      return JSON.stringify(normalized);
    }
  }

  return JSON.stringify(normalized);
};

// Backward-compatible public aliases (no token required)
// VAPT MF-002 fix: BOTH public admin login endpoints share ONE hardened
// handler — per-IP throttle, 423 mapping for locked accounts, and a GENERIC
// error body (the old handlers echoed error.message, which leaked the
// "Account is inactive" state and would have leaked raw DB errors).
const ADMIN_LOGIN_IP_WINDOW_MS = 15 * 60 * 1000;
const ADMIN_LOGIN_IP_MAX = 20; // throttle is per-IP; the per-ACCOUNT lockout is the real control
const adminLoginIpHits = new Map<string, { count: number; resetTime: number }>();

function adminLoginIpThrottled(ip: string): boolean {
  const now = Date.now();
  const entry = adminLoginIpHits.get(ip);
  if (!entry || entry.resetTime < now) {
    adminLoginIpHits.set(ip, { count: 1, resetTime: now + ADMIN_LOGIN_IP_WINDOW_MS });
    // Opportunistic cleanup so the map cannot grow unbounded.
    if (adminLoginIpHits.size > 5000) {
      for (const [k, v] of adminLoginIpHits) if (v.resetTime < now) adminLoginIpHits.delete(k);
    }
    return false;
  }
  entry.count++;
  return entry.count > ADMIN_LOGIN_IP_MAX;
}

async function adminLoginHandler(req: express.Request, res: express.Response) {
  const ip = req.ip || req.socket?.remoteAddress || "unknown";
  if (adminLoginIpThrottled(ip)) {
    return res.status(429).json({ success: false, error: "Too many login attempts. Please try again later." });
  }
  try {
    const { email, password } = req.body || {};
    const result = await loginAdmin(email, password, {
      ipAddress: ip,
      userAgent: req.headers["user-agent"] as string | undefined,
    });
    res.json({ success: true, ...result });
  } catch (error: any) {
    if (error instanceof AdminAccountLockedError) {
      return res.status(423).json({
        success: false,
        code: "ACCOUNT_LOCKED",
        error: "Account temporarily locked due to repeated failed sign-in attempts",
        retryAfterSeconds: error.retryAfterSeconds,
      });
    }
    // Generic ONLY — never echo error.message (DB internals, state oracles).
    res.status(401).json({ success: false, error: "Invalid email or password" });
  }
}

router.post("/login", adminLoginHandler);

// VAPT MF-002 fix: the legacy /verify-login two-step flow was DEAD CODE — it
// queried the reset_token column that did not exist in platform_admins
// (every call 500ed) and no client ever called it. Removed. The real
// self-service reset flow is /auth/forgot-password ->
// /auth/reset-password below.

/**
 * @swagger
 * /admin/auth/login:
 *   post:
 *     summary: Admin login
 *     tags: [Admin]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - email
 *               - password
 *             properties:
 *               email:
 *                 type: string
 *                 format: email
 *               password:
 *                 type: string
 *                 format: password
 *     responses:
 *       200:
 *         description: Login successful
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 token:
 *                   type: string
 *                 admin:
 *                   type: object
 *       401:
 *         description: Invalid credentials
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 error:
 *                   type: string
 */
// Admin Login
authRouter.post("/login", adminLoginHandler);

/**
 * @swagger
 * /admin/auth/verify-forgot-password-otp:
 *   post:
 *     summary: Verify forgot password OTP
 *     tags: [Admin]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - email
 *               - otp
 *             properties:
 *               email:
 *                 type: string
 *                 format: email
 *               otp:
 *                 type: string
 *     responses:
 *       200:
 *         description: OTP verified successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 message:
 *                   type: string
 *       401:
 *         description: Invalid OTP
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 error:
 *                   type: string
 */
// Admin Verify Forgot Password OTP — functional now that reset_token /
// reset_expires exist (migration ensureVaptHardeningSchema). The OTP is
// stored HASHED by forgot-password, so compare via otpMatches (VAPT MF-012).
authRouter.post("/verify-forgot-password-otp", async (req, res) => {
  try {
    const { email, otp } = req.body;
    if (typeof email !== "string" || !email.trim() || typeof otp !== "string" || !otp) {
      return res.status(400).json({ success: false, error: "Email and OTP are required" });
    }
    const adminCheck = await query(
      `SELECT id, reset_token, reset_expires FROM platform_admins WHERE email = $1`,
      [email.trim()],
    );
    const admin = adminCheck.rows[0];
    const valid =
      admin &&
      admin.reset_expires &&
      new Date(admin.reset_expires) > new Date() &&
      otpMatches(otp, admin.reset_token);

    if (valid) {
      await query(`UPDATE platform_admins SET reset_token = NULL, reset_expires = NULL WHERE id = $1`, [admin.id]);
      res.json({ success: true, message: "OTP verified successfully" });
    } else {
      res.status(401).json({ success: false, error: "Invalid or expired OTP" });
    }
  } catch (error: any) {
    console.error("admin verify-forgot-password-otp error:", error?.message || error);
    res.status(500).json({ success: false, error: "Failed to verify OTP" });
  }
});

/**
 * @swagger
 * /admin/auth/reset-password:
 *   post:
 *     summary: Reset admin password
 *     tags: [Admin]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - email
 *               - otp
 *               - newPassword
 *             properties:
 *               email:
 *                 type: string
 *                 format: email
 *               otp:
 *                 type: string
 *               newPassword:
 *                 type: string
 *     responses:
 *       200:
 *         description: Password reset successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 message:
 *                   type: string
 *       401:
 *         description: Invalid OTP
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 error:
 *                   type: string
 */
// Admin Reset Password — real flow now: hashed OTP compare + admin-grade
// password policy (12 chars). Old version stored plaintext OTP comparison
// against a non-existent column and allowed 6-character passwords.
authRouter.post("/reset-password", async (req, res) => {
  try {
    const { email, otp, newPassword } = req.body;

    if (typeof email !== "string" || !email.trim() || typeof otp !== "string" || !otp) {
      return res.status(400).json({ success: false, error: "Email and OTP are required" });
    }
    const policy = validatePasswordPolicy(newPassword, { minLength: 12 });
    if (!policy.ok) {
      return res.status(400).json({ success: false, error: policy.error });
    }

    const adminCheck = await query(
      `SELECT id, reset_token, reset_expires FROM platform_admins WHERE email = $1`,
      [email.trim()],
    );
    const admin = adminCheck.rows[0];
    const valid =
      admin &&
      admin.reset_expires &&
      new Date(admin.reset_expires) > new Date() &&
      otpMatches(otp, admin.reset_token);

    if (valid) {
      const passwordHash = await hashPassword(newPassword);
      await query(
        `UPDATE platform_admins SET password_hash = $1, reset_token = NULL, reset_expires = NULL, failed_login_attempts = 0, locked_until = NULL WHERE id = $2`,
        [passwordHash, admin.id],
      );
      res.json({ success: true, message: "Password reset successfully" });
    } else {
      res.status(401).json({ success: false, error: "Invalid or expired OTP" });
    }
  } catch (error: any) {
    console.error("admin reset-password error:", error?.message || error);
    res.status(500).json({ success: false, error: "Failed to reset password" });
  }
});

/**
 * @swagger
 * /admin/auth/forgot-password:
 *   post:
 *     summary: Request password reset
 *     tags: [Admin]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - email
 *             properties:
 *               email:
 *                 type: string
 *                 format: email
 *     responses:
 *       200:
 *         description: Reset instructions sent (if account exists)
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 message:
 *                   type: string
 *       500:
 *         description: Failed to process request
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 error:
 *                   type: string
 */
// Admin Forgot Password — stores a HASHED reset OTP (VAPT MF-012) in the
// reset_token column (which now exists — see ensureVaptHardeningSchema) and
// always answers generically (no account-existence oracle).
authRouter.post("/forgot-password", async (req, res) => {
  try {
    const { email } = req.body;
    if (typeof email === "string" && email.trim()) {
      const adminCheck = await query(`SELECT id, name FROM platform_admins WHERE email = $1`, [email.trim()]);

      if (adminCheck.rows.length > 0) {
        const otp = generateOTP();
        await query(`UPDATE platform_admins SET reset_token = $1, reset_expires = $2 WHERE email = $3`, 
          [hashOtp(otp), getOTPExpiry(), email.trim()]);
        await sendEmail(email.trim(), adminCheck.rows[0].name || "Platform Admin", "Reset Your Metricorex Admin Password", `
        <html>
          <body style="font-family: Arial, sans-serif; background-color: #f5f5f5; padding: 20px;">
            <div style="max-width: 600px; margin: 0 auto; background-color: white; padding: 30px; border-radius: 8px;">
              ${emailLogoHeader(150)}
              <h2 style="color: #1d4ed8; margin-bottom: 20px;">Reset Your Password</h2>
              <p style="color: #333;">Hi,</p>
              <p style="color: #666; line-height: 1.6;">We received a request to reset your admin password. Use the code below to proceed:</p>
              <div style="background-color: #f0f0f0; padding: 20px; border-radius: 4px; margin: 20px 0; text-align: center;">
                <p style="font-size: 32px; font-weight: bold; color: #1d4ed8; margin: 0; letter-spacing: 5px;">${otp}</p>
              </div>
              <p style="color: #999; font-size: 12px;">This code expires in 10 minutes. If you didn't request this reset, please ignore this email.</p>
            </div>
          </body>
        </html>
      `);
      }
    }
    
    // Always return success to prevent email enumeration
    res.json({ success: true, message: "If account exists, reset instructions sent." });
  } catch (error) {
    console.error("admin forgot-password error:", (error as any)?.message || error);
    res.status(500).json({ success: false, error: "Failed to process request" });
  }
});

router.use('/auth', authRouter);
// Dispute lifecycle — own router (brings authenticateAdmin + manage_finance per route)
router.use('/disputes', adminDisputesRouter);
router.use('/', adminFraudRouter); // fraud + compliance endpoints (auth inside)
// Personal Products console (service flags, provider routing, pricing,
// monitoring) — brings its own authenticateAdmin, so it must mount BEFORE
// the catch-all protectedRouter.
router.use('/personal', personalAdminRouter);
router.use('/', protectedRouter);

// Dashboard Stats
protectedRouter.get("/dashboard/stats", requirePermission('view_dashboard'), async (req, res) => {
  try {
    const businessesCount = await query(`SELECT COUNT(*) FROM businesses`);
    const usersCount = await query(`SELECT COUNT(*) FROM users`);

    // ACTIVE SUBSCRIPTIONS — OWNER DEFINITION (fixed 2026-11): a subscriber is
    // a USER (business owner) who has ACTIVATED A PLAN. The old query counted
    // every business with subscription_status='active', but that column
    // DEFAULTS to 'active' (db.ts), so brand-new accounts that never picked a
    // plan inflated the metric. The real activation contract is:
    //   plan_id IS NOT NULL              -> a plan was actually chosen/set
    //   subscription_status = 'active'   -> not cancelled / past_due / inactive
    //   trial_ends_at IS NULL OR past    -> an in-flight unpaid trial is NOT an
    //                                       activation (activation NULLs it)
    // Counted as DISTINCT owners (COALESCE falls back to the business id for
    // legacy rows whose owner was deleted) so one owner running two subscribed
    // accounts still counts the paid subscriptions they activated.
    const activeSubscribers = await query(`
      SELECT COUNT(DISTINCT COALESCE(b.owner_id::text, b.id)) AS count
      FROM businesses b
      WHERE b.plan_id IS NOT NULL
        AND b.subscription_status = 'active'
        AND (b.trial_ends_at IS NULL OR b.trial_ends_at <= NOW())
    `);

    // Real revenue: ONLY platform earnings — the wallet_id-NULL fee/subscription
    // credit rows written by creditRevenueWallet()/subscription settlement (the
    // same aggregation the /revenue endpoint uses). Previously this summed
    // EVERY successful transaction (fundings, transfers, refunds, ledger
    // mirrors), massively overstating revenue.
    const revenue = await query(`
      SELECT COALESCE(SUM(amount), 0) as sum
      FROM transactions
      WHERE status = 'success'
        AND transaction_type IN ('fee', 'subscription', 'referral_bonus')
        AND wallet_id IS NULL
        AND type = 'credit'
    `);

    res.json({
      success: true,
      stats: {
        totalBusinesses: parseInt(businessesCount.rows[0].count),
        totalUsers: parseInt(usersCount.rows[0].count),
        // "activeBusinesses" kept as the response key for backward compat with
        // the dashboard card — the VALUE now means activated-plan subscribers.
        activeBusinesses: parseInt(activeSubscribers.rows[0].count),
        totalRevenue: parseInt(revenue.rows[0].sum || '0')
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, error: "Failed to fetch stats" });
  }
});

// Dashboard Charts
/**
 * @swagger
 * /admin/dashboard/charts:
 *   get:
 *     summary: Get dashboard charts data
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Chart data
 */
protectedRouter.get("/dashboard/charts", requirePermission('view_dashboard'), async (req, res) => {
  try {
    // 1. Revenue Over Time (Last 6 months) — platform earnings ONLY
    //    (fee/subscription credit rows), not every successful transaction.
    const revenueRes = await query(`
      SELECT 
        to_char(d, 'Mon') as name, 
        COALESCE(SUM(t.amount), 0) as revenue 
      FROM generate_series(
        date_trunc('month', NOW() - INTERVAL '5 months'), 
        date_trunc('month', NOW()), 
        '1 month'::interval
      ) d
      LEFT JOIN transactions t 
        ON date_trunc('month', t.created_at) = d 
        AND t.status = 'success'
        AND t.transaction_type IN ('fee', 'subscription', 'referral_bonus')
        AND t.wallet_id IS NULL
        AND t.type = 'credit'
      GROUP BY d
      ORDER BY d ASC
    `);

    // 2. Business Growth (Last 6 months)
    const growthRes = await query(`
      SELECT 
        to_char(d, 'Mon') as name, 
        COUNT(b.id) as businesses 
      FROM generate_series(
        date_trunc('month', NOW() - INTERVAL '5 months'), 
        date_trunc('month', NOW()), 
        '1 month'::interval
      ) d
      LEFT JOIN businesses b ON date_trunc('month', b.created_at) = d
      GROUP BY d
      ORDER BY d ASC
    `);

    // Format data to ensure integer values for chart
    const revenueData = revenueRes.rows.map(row => ({
      name: row.name,
      revenue: parseInt(row.revenue)
    }));

    const businessGrowthData = growthRes.rows.map(row => ({
      name: row.name,
      businesses: parseInt(row.businesses)
    }));

    res.json({
      success: true,
      charts: {
        revenueData,
        businessGrowthData
      }
    });
  } catch (error) {
    console.error("Failed to fetch charts data:", error);
    res.status(500).json({ success: false, error: "Failed to fetch charts data" });
  }
});

// ---------------------------------------------------------------------------
// GET /admin/overview — ONE aggregate cross-product analytics endpoint for the
// admin Dashboard (KPI row + product grid). Neighboring deep-dive endpoints
// (/transfers, /bills, /crypto/..., /dashboard/stats, ...) stay untouched.
//
// Contract:
//  - Gated exactly like the neighboring dashboard routes (view_dashboard).
//  - Every section is computed by a small isolated query; ALL sections run in
//    ONE Promise.allSettled so a missing table / bad row on one product can
//    never fail the whole payload (fail-open per section — the section comes
//    back { available: false, error } and the UI renders "—").
//  - Raw parameterized SQL, COUNT(...)/SUM(...) with WHERE created_at >
//    NOW() - INTERVAL — never SELECT *.
//
// ACTIVE-SUBSCRIPTION DEFINITION (owner-fixed): a subscriber is a user who
// ACTIVATED A PLAN — businesses (the subscription holder) with
// plan_id IS NOT NULL AND subscription_status='active', excluding in-flight
// unpaid trials (trial_ends_at in the future — activation NULLs it). Counted
// as DISTINCT owners (COALESCE falls back to the business id for legacy rows
// without an owner). Same definition as /admin/dashboard/stats.
// ---------------------------------------------------------------------------
protectedRouter.get("/overview", requirePermission('view_dashboard'), async (req: AuthenticatedAdminRequest, res) => {
  // pg returns COUNT/SUM(NUMERIC) as strings — coerce once here.
  const num = (v: unknown): number => {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
  };

  const usersSection = async () => {
    // users: email_verified / last_login / created_at all exist on the base
    // table (db.ts ensureBaseSchemaTables + ALTERs). "active7d" = seen in the
    // last 7 days via users.last_login (the session/last-seen field).
    const r = await query(`
      SELECT
        COUNT(*)::int AS total,
        COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '7 days')::int AS new_7d,
        COUNT(*) FILTER (WHERE last_login > NOW() - INTERVAL '7 days')::int AS active_7d,
        COUNT(*) FILTER (WHERE email_verified = TRUE)::int AS verified,
        COUNT(*) FILTER (WHERE email_verified IS DISTINCT FROM TRUE)::int AS unverified
      FROM users
    `);
    const row = r.rows[0];
    return {
      available: true,
      total: num(row.total),
      new7d: num(row.new_7d),
      active7d: num(row.active_7d),
      verified: num(row.verified),
      unverified: num(row.unverified),
    };
  };

  const kycSection = async () => {
    // users.kyc_status values in the wild: 'none' | 'pending' | 'pending_otp' |
    // 'pending_review' | 'verified' | 'rejected' (db.ts + routes/kyc.ts).
    const r = await query(`
      SELECT
        COUNT(*) FILTER (WHERE kyc_status IN ('pending', 'pending_otp', 'pending_review'))::int AS pending,
        COUNT(*) FILTER (WHERE kyc_status = 'verified')::int AS approved,
        COUNT(*) FILTER (WHERE kyc_status = 'rejected')::int AS rejected
      FROM users
    `);
    // Business KYC upgrade submissions (business_kyc_submissions.status:
    // pending -> approved | rejected, routes/admin.ts business-kyc section).
    let businessSubmissions = { pending: 0, approved: 0, rejected: 0 };
    try {
      const b = await query(`
        SELECT
          COUNT(*) FILTER (WHERE status = 'pending')::int AS pending,
          COUNT(*) FILTER (WHERE status = 'approved')::int AS approved,
          COUNT(*) FILTER (WHERE status = 'rejected')::int AS rejected
        FROM business_kyc_submissions
      `);
      businessSubmissions = {
        pending: num(b.rows[0].pending),
        approved: num(b.rows[0].approved),
        rejected: num(b.rows[0].rejected),
      };
    } catch { /* business KYC table may not exist on old installs */ }
    const row = r.rows[0];
    return {
      available: true,
      pending: num(row.pending),
      approved: num(row.approved),
      rejected: num(row.rejected),
      businessSubmissions,
    };
  };

  const subscriptionsSection = async () => {
    const active = await query(`
      SELECT COUNT(DISTINCT COALESCE(b.owner_id::text, b.id))::int AS count
      FROM businesses b
      WHERE b.plan_id IS NOT NULL
        AND b.subscription_status = 'active'
        AND (b.trial_ends_at IS NULL OR b.trial_ends_at <= NOW())
    `);
    // Revenue THIS MONTH — platform earnings only (wallet_id-NULL fee /
    // subscription / referral_bonus credit rows), grouped by currency.
    const revenue = await query(`
      SELECT currency, COALESCE(SUM(amount), 0) AS amount
      FROM transactions
      WHERE status = 'success'
        AND transaction_type IN ('fee', 'subscription', 'referral_bonus')
        AND wallet_id IS NULL
        AND type = 'credit'
        AND created_at >= date_trunc('month', NOW())
      GROUP BY currency
      ORDER BY amount DESC
    `);
    return {
      available: true,
      // Definition documented for the UI tooltip.
      definition: "users who activated a plan (plan_id set, subscription active, not an in-flight trial)",
      active: num(active.rows[0].count),
      revenueThisMonth: revenue.rows.map((row: any) => ({
        currency: row.currency || "NGN",
        amount: num(row.amount),
      })),
    };
  };

  const transfersSection = async () => {
    // transfer_queue: amount / currency / status / created_at (db.ts).
    const byCurrency = await query(`
      SELECT currency, COUNT(*)::int AS count, COALESCE(SUM(amount), 0) AS volume
      FROM transfer_queue
      WHERE created_at > NOW() - INTERVAL '30 days'
        AND status = 'success'
      GROUP BY currency
      ORDER BY volume DESC
    `);
    const counts = await query(`
      SELECT
        COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '30 days')::int AS total_30d,
        COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '30 days' AND status = 'failed')::int AS failed_30d
      FROM transfer_queue
    `);
    // 30-day daily SUCCESS volume series (KPI chart) — generate_series keeps
    // zero-volume days so the chart has a continuous axis.
    const series = await query(`
      SELECT to_char(d, 'YYYY-MM-DD') AS date,
             COALESCE(SUM(t.amount), 0) AS volume,
             COUNT(t.id)::int AS count
      FROM generate_series(
        (CURRENT_DATE - INTERVAL '29 days')::date,
        CURRENT_DATE,
        '1 day'::interval
      ) d
      LEFT JOIN transfer_queue t
        ON t.created_at >= d
       AND t.created_at < d + INTERVAL '1 day'
       AND t.status = 'success'
      GROUP BY d
      ORDER BY d ASC
    `);
    return {
      available: true,
      count30d: num(counts.rows[0].total_30d),
      failed30d: num(counts.rows[0].failed_30d),
      volume30d: byCurrency.rows.map((row: any) => ({
        currency: row.currency || "NGN",
        count: num(row.count),
        volume: num(row.volume),
      })),
      series30d: series.rows.map((row: any) => ({
        date: row.date,
        volume: num(row.volume),
        count: num(row.count),
      })),
    };
  };

  const cryptoSection = async () => {
    // crypto_sales: settlement_amount / settlement_currency / status
    // (features/personal/schema.ts). Volume = completed sales only.
    const sales = await query(`
      SELECT COUNT(*)::int AS count, COALESCE(SUM(settlement_amount), 0) AS volume
      FROM crypto_sales
      WHERE created_at > NOW() - INTERVAL '30 days'
        AND status = 'completed'
    `);
    // crypto_deposit_sales: ngn_net (Sogo deposits, routes/crypto.ts).
    const deposits = await query(`
      SELECT COUNT(*)::int AS count, COALESCE(SUM(ngn_net), 0) AS volume
      FROM crypto_deposit_sales
      WHERE created_at > NOW() - INTERVAL '30 days'
        AND status = 'completed'
    `);
    // Pending claims = sales/deposits still awaiting settlement.
    const pending = await query(`
      SELECT
        (SELECT COUNT(*)::int FROM crypto_sales WHERE status IN ('pending', 'processing')) AS sales,
        (SELECT COUNT(*)::int FROM crypto_deposit_sales WHERE status IN ('pending', 'processing')) AS deposits
    `);
    return {
      available: true,
      sales30d: { count: num(sales.rows[0].count), volume: num(sales.rows[0].volume) },
      deposits30d: { count: num(deposits.rows[0].count), volume: num(deposits.rows[0].volume) },
      pending: { sales: num(pending.rows[0].sales), deposits: num(pending.rows[0].deposits) },
    };
  };

  const giftCardsSection = async () => {
    // giftcard_sell_trades.status: pending|processing|approved|rejected|settled|failed
    // volume = payout_amount on approved/settled sells (schema.ts).
    const sells = await query(`
      SELECT COUNT(*)::int AS count, COALESCE(SUM(payout_amount), 0) AS volume
      FROM giftcard_sell_trades
      WHERE created_at > NOW() - INTERVAL '30 days'
        AND status IN ('approved', 'settled')
    `);
    // giftcard_buy_orders.status: pending|completed|failed|refunded
    const buys = await query(`
      SELECT COUNT(*)::int AS count, COALESCE(SUM(total_charged), 0) AS volume
      FROM giftcard_buy_orders
      WHERE created_at > NOW() - INTERVAL '30 days'
        AND status = 'completed'
    `);
    const pending = await query(`
      SELECT
        (SELECT COUNT(*)::int FROM giftcard_sell_trades WHERE status IN ('pending', 'processing')) AS sells,
        (SELECT COUNT(*)::int FROM giftcard_buy_orders WHERE status = 'pending') AS buys
    `);
    return {
      available: true,
      sells30d: { count: num(sells.rows[0].count), volume: num(sells.rows[0].volume) },
      buys30d: { count: num(buys.rows[0].count), volume: num(buys.rows[0].volume) },
      pending: { sells: num(pending.rows[0].sells), buys: num(pending.rows[0].buys) },
    };
  };

  const billsSection = async () => {
    // Unified bills hub (bill_transactions): total / category / status
    // ('completed' = successful, features/personal/routes/bills.ts).
    const totals = await query(`
      SELECT COUNT(*)::int AS count, COALESCE(SUM(total), 0) AS volume
      FROM bill_transactions
      WHERE created_at > NOW() - INTERVAL '30 days'
        AND status = 'completed'
    `);
    const byCategory = await query(`
      SELECT category, COUNT(*)::int AS count, COALESCE(SUM(total), 0) AS volume
      FROM bill_transactions
      WHERE created_at > NOW() - INTERVAL '30 days'
        AND status = 'completed'
      GROUP BY category
      ORDER BY volume DESC
    `);
    const pending = await query(
      `SELECT COUNT(*)::int AS count FROM bill_transactions WHERE status = 'processing'`,
    );
    return {
      available: true,
      count30d: num(totals.rows[0].count),
      volume30d: num(totals.rows[0].volume),
      byCategory: byCategory.rows.map((row: any) => ({
        category: row.category,
        count: num(row.count),
        volume: num(row.volume),
      })),
      pending: num(pending.rows[0].count),
    };
  };

  const virtualCardsSection = async () => {
    // virtual_cards.status: pending|active|frozen|terminated|failed;
    // balance is the funded USD balance (features/personal/virtualcards.ts).
    const r = await query(`
      SELECT
        COUNT(*) FILTER (WHERE status = 'active')::int AS active,
        COALESCE(SUM(balance) FILTER (WHERE status = 'active'), 0) AS funded_volume
      FROM virtual_cards
    `);
    return {
      available: true,
      active: num(r.rows[0].active),
      fundedVolume: num(r.rows[0].funded_volume),
    };
  };

  const circlesSection = async () => {
    // savings_circles.status: forming|active|completed|cancelled;
    // savings_circle_members.status: invited|active|left|removed (schema.ts).
    const circles = await query(
      `SELECT COUNT(*)::int AS count FROM savings_circles WHERE status = 'active'`,
    );
    const members = await query(
      `SELECT COUNT(*)::int AS count FROM savings_circle_members WHERE status = 'active'`,
    );
    return {
      available: true,
      activeCircles: num(circles.rows[0].count),
      activeMembers: num(members.rows[0].count),
    };
  };

  const potsSection = async () => {
    // Splits: status pending|settled|cancelled; Pots: status open|closed.
    // "Total contributed" for pots = SUM(balance) of open pots (the net of
    // contributions) + pending splits' full split amount.
    const splits = await query(`
      SELECT COUNT(*)::int AS count, COALESCE(SUM(total_amount), 0) AS amount
      FROM splits
      WHERE status = 'pending'
    `);
    const pots = await query(`
      SELECT COUNT(*)::int AS count, COALESCE(SUM(balance), 0) AS balance
      FROM pots
      WHERE status = 'open'
    `);
    const contributed = await query(
      `SELECT COALESCE(SUM(amount), 0) AS total FROM pot_contributions`,
    );
    return {
      available: true,
      openSplits: num(splits.rows[0].count),
      openSplitsAmount: num(splits.rows[0].amount),
      openPots: num(pots.rows[0].count),
      openPotsBalance: num(pots.rows[0].balance),
      totalContributed: num(contributed.rows[0].total),
    };
  };

  const liveSection = async () => {
    // live_sessions.created_at / live_gifts.total_amount (schema.ts + live.ts).
    const sessions = await query(`
      SELECT COUNT(*)::int AS count
      FROM live_sessions
      WHERE created_at > NOW() - INTERVAL '30 days'
    `);
    const gifts = await query(`
      SELECT COUNT(*)::int AS count, COALESCE(SUM(total_amount), 0) AS value
      FROM live_gifts
      WHERE created_at > NOW() - INTERVAL '30 days'
        AND status = 'completed'
    `);
    return {
      available: true,
      sessions30d: num(sessions.rows[0].count),
      gifts30d: { count: num(gifts.rows[0].count), value: num(gifts.rows[0].value) },
    };
  };

  const referralsSection = async () => {
    // referral_bonuses (migrations.ts): one row per converted referral.
    const bonuses = await query(`
      SELECT
        COUNT(DISTINCT referrer_user_id)::int AS referrers,
        COUNT(*) FILTER (WHERE status = 'paid')::int AS completed,
        COALESCE(SUM(amount) FILTER (WHERE status = 'paid'), 0) AS total
      FROM referral_bonuses
    `);
    // Users who signed up through a referral link (users.referred_by).
    const invited = await query(
      `SELECT COUNT(*)::int AS count FROM users WHERE referred_by IS NOT NULL`,
    );
    return {
      available: true,
      referrers: num(bonuses.rows[0].referrers),
      completedBonuses: num(bonuses.rows[0].completed),
      bonusTotal: num(bonuses.rows[0].total),
      referredUsers: num(invited.rows[0].count),
    };
  };

  const disputesSection = async () => {
    // transaction_disputes.status: open|under_review|resolved|closed|rejected.
    const r = await query(`
      SELECT COUNT(*)::int AS count
      FROM transaction_disputes
      WHERE status IN ('open', 'under_review')
    `);
    return { available: true, open: num(r.rows[0].count) };
  };

  try {
    const settled = await Promise.allSettled([
      usersSection(),
      kycSection(),
      subscriptionsSection(),
      transfersSection(),
      cryptoSection(),
      giftCardsSection(),
      billsSection(),
      virtualCardsSection(),
      circlesSection(),
      potsSection(),
      liveSection(),
      referralsSection(),
      disputesSection(),
    ]);
    const keys = [
      "users",
      "kyc",
      "subscriptions",
      "transfers",
      "crypto",
      "giftCards",
      "bills",
      "virtualCards",
      "savingsCircles",
      "pots",
      "live",
      "referrals",
      "disputes",
    ] as const;
    const sections: Record<string, unknown> = {};
    settled.forEach((outcome, i) => {
      const key = keys[i];
      if (outcome.status === "fulfilled") {
        sections[key] = outcome.value;
      } else {
        // Fail-open: log loudly, expose an explicit unavailable marker so the
        // dashboard renders "—" for this section instead of lying with zeros.
        const reason: string =
          (outcome.reason as any)?.message || String(outcome.reason || "unknown error");
        console.error(`[admin/overview] section "${key}" failed (fail-open): ${reason}`);
        sections[key] = { available: false, error: reason };
      }
    });

    res.json({
      success: true,
      generatedAt: new Date().toISOString(),
      sections,
    });
  } catch (error: any) {
    console.error("Admin overview error:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to build overview" });
  }
});

// Admin Wallet
protectedRouter.get("/wallet", requirePermission('view_dashboard'), async (req, res) => {
  try {
    // Find or Create Platform Wallet
    // We assume Platform Wallet has business_id = NULL and user_id = NULL
    
    let wallet = await query(`SELECT * FROM wallets WHERE business_id IS NULL AND user_id IS NULL`);
    
    if (wallet.rows.length === 0) {
      // Create it
      const newWallet = await query(
        `INSERT INTO wallets (status, currency, balance) VALUES ('active', 'NGN', 0) RETURNING *`
      );
      wallet = newWallet;
    }

    res.json({ success: true, wallet: wallet.rows[0] });

  } catch (error) {
    console.error("Get Admin Wallet Error:", error);
    res.status(500).json({ success: false, error: "Failed to fetch admin wallet" });
  }
});

protectedRouter.get("/revenue", requirePermission('view_dashboard'), async (req, res) => {
  try {
    const walletsRes = await query(`SELECT * FROM platform_wallet`);
    let wallets = walletsRes.rows;
    // Revenue-side ledger rows are the ones written by creditRevenueWallet()
    // (transaction_type fee/subscription with NO wallet_id - user-side fee
    // debits carry a wallet_id and must NOT be double-counted here).
    // Sign-aware: revenue DEBIT rows (reversals/refunds) reduce the balance.
    const revenueBalancesRes = await query(`
      SELECT currency, COALESCE(SUM(
        CASE WHEN type = 'debit' OR direction = 'debit' THEN -amount ELSE amount END
      ), 0) as balance
      FROM transactions
      WHERE status = 'success'
      AND transaction_type IN ('subscription', 'fee', 'referral_bonus')
      AND wallet_id IS NULL
      GROUP BY currency
    `);
    const revenueBalanceByCurrency = new Map(
      revenueBalancesRes.rows.map(row => [row.currency || 'NGN', row.balance])
    );
    
    // Ensure NGN wallet exists (Default)
    let ngnWallet = wallets.find(w => w.currency === 'NGN');
    if (!ngnWallet) {
       const newWallet = await query(
         `INSERT INTO platform_wallet (balance, currency) VALUES (0, 'NGN') RETURNING *`
       );
       ngnWallet = newWallet.rows[0];
       wallets.push(ngnWallet);
    }

    wallets = wallets.map(wallet => ({
      ...wallet,
      balance: revenueBalanceByCurrency.get(wallet.currency || 'NGN') || wallet.balance,
      stored_balance: wallet.balance
    }));
    ngnWallet = wallets.find(w => w.currency === 'NGN') || ngnWallet;

    // Return NGN wallet as primary 'wallet' for backward compatibility, and full list in 'wallets'
    res.json({ success: true, wallet: ngnWallet, wallets: wallets });

  } catch (error) {
    console.error("Get Revenue Wallet Error:", error);
    res.status(500).json({ success: false, error: "Failed to fetch revenue wallet" });
  }
});

protectedRouter.get("/wallet/history", requirePermission('view_dashboard'), async (req, res) => {
  try {
    // PLATFORM LEDGER — aggregates ALL internal (owner-less) wallets. Older
    // deployments accumulate several internal wallets (one per currency plus
    // legacy duplicates); the previous implementation picked rows[0] with no
    // ORDER BY, which silently returned an arbitrary — and often EMPTY —
    // wallet. That is why this page "stopped returning history". All internal
    // wallets are now aggregated, paginated and filterable, and the real pool
    // movements (including <ref>-PLATFORM manual-settlement mirrors, which DO
    // hit the pool balance) are visible for audit.
    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const perPage = Math.min(Math.max(parseInt((req.query.perPage || req.query.limit) as string) || 100, 1), 200);
    const offset = (page - 1) * perPage;
    const direction = String(req.query.direction || "").toLowerCase();
    const search = String(req.query.search || "").trim();
    const startDate = req.query.startDate as string;
    const endDate = req.query.endDate as string;

    const walletsRes = await query(
      `SELECT id, balance, currency, created_at FROM wallets WHERE business_id IS NULL AND user_id IS NULL ORDER BY created_at ASC`
    );
    if (walletsRes.rows.length === 0) {
      return res.json({ success: true, transactions: [], wallets: [], totals: { inflow: 0, outflow: 0 }, pagination: { page, perPage, total: 0, totalPages: 0 } });
    }
    const walletIds: string[] = walletsRes.rows.map((w: any) => w.id);

    const params: any[] = [walletIds];
    const where: string[] = [
      `t.wallet_id = ANY($1::uuid[])`,
      `t.transaction_type NOT IN ('fee', 'subscription')`,
      `t.reference NOT LIKE '%-USER'`,
      `t.reference NOT LIKE '%-MERCHANT'`,
      `t.description NOT LIKE 'Platform Wallet Debit for Revenue%'`,
      `t.description NOT LIKE 'Platform Wallet Credit (Revenue Reversal)%'`,
      `t.description NOT LIKE 'Platform Wallet Credit for Transfer%'`,
      `t.description NOT LIKE 'Reversal of platform hold%'`,
      `t.description NOT IN ('Bill Payment Received', 'Savings Withdrawal Received', 'Subscription Charge Collected')`,
    ];
    if (direction === "credit" || direction === "debit") {
      params.push(direction);
      where.push(`t.direction = $${params.length}`);
    }
    if (search) {
      params.push(`%${search}%`);
      where.push(`(t.reference ILIKE $${params.length} OR t.description ILIKE $${params.length})`);
    }
    if (startDate) {
      params.push(startDate);
      where.push(`t.created_at >= $${params.length}`);
    }
    if (endDate) {
      const endDateTime = new Date(endDate);
      endDateTime.setHours(23, 59, 59, 999);
      params.push(endDateTime.toISOString());
      where.push(`t.created_at <= $${params.length}`);
    }
    const whereSql = `WHERE ${where.join(" AND ")}`;

    const totalsRes = await query(
      `SELECT
         COALESCE(SUM(CASE WHEN t.direction = 'credit' THEN t.amount END), 0) AS inflow,
         COALESCE(SUM(CASE WHEN t.direction = 'debit' THEN t.amount END), 0) AS outflow,
         COUNT(*)::int AS total
       FROM transactions t ${whereSql}`,
      params,
    );
    const total = totalsRes.rows[0]?.total || 0;

    const transactions = await query(
        `SELECT t.*, w.currency AS wallet_currency
         FROM transactions t
         JOIN wallets w ON w.id = t.wallet_id
         ${whereSql}
         ORDER BY t.created_at DESC
         LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, perPage, offset],
    );

    res.json({
      success: true,
      transactions: transactions.rows,
      wallets: walletsRes.rows.map((w: any) => ({ id: w.id, balance: Number(w.balance), currency: w.currency })),
      totals: { inflow: Number(totalsRes.rows[0]?.inflow || 0), outflow: Number(totalsRes.rows[0]?.outflow || 0) },
      pagination: { page, perPage, total, totalPages: Math.ceil(total / perPage) },
    });

  } catch (error) {
    console.error("Get Admin Wallet History Error:", error);
    res.status(500).json({ success: false, error: "Failed to fetch history" });
  }
});

protectedRouter.get("/revenue/history", requirePermission('view_dashboard'), async (req, res) => {
  try {
    const page = parseInt(req.query.page as string) || 1;
    const limit = Math.min(parseInt(req.query.limit as string) || 50, 200);
    const offset = (page - 1) * limit;

    // Revenue-side movements ONLY. Two row generations exist in the ledger:
    //  - current: transaction_type IN ('fee','subscription') written by
    //    creditRevenueWallet() with wallet_id NULL, and
    //  - legacy: transaction_type = 'revenue' rows attached to the platform
    //    wallet by the pre-refactor writer (reference *-REVENUE).
    // Excluding the legacy generation is why this endpoint returned an empty
    // list on production databases that predate the current writer.
    const where = `status = 'success'
         AND (
           (transaction_type IN ('subscription', 'fee', 'referral_bonus') AND wallet_id IS NULL)
           OR transaction_type = 'revenue'
         )`;
    const countRes = await query(
        `SELECT COUNT(*)::int AS total FROM transactions WHERE ${where}`
    );
    const transactions = await query(
        `SELECT * FROM transactions
         WHERE ${where}
         ORDER BY created_at DESC
         LIMIT $1 OFFSET $2`,
        [limit, offset]
    );

    const history = transactions.rows.map(txn => {
        const isLegacyRevenue = txn.transaction_type === 'revenue';
        return {
            ...txn,
            // Legacy rows are platform-wallet mirrors of a fee inflow: show
            // them as credits (revenue direction) with a clean description.
            type: isLegacyRevenue ? 'credit' : (txn.type === 'debit' ? 'debit' : 'credit'),
            description: isLegacyRevenue && /debit for revenue/i.test(txn.description || '')
                ? 'Revenue Credit (fee)'
                : txn.description,
        };
    });

    res.json({ success: true, transactions: history, pagination: { page, limit, total: countRes.rows[0]?.total || 0 } });

  } catch (error) {
    console.error("Get Admin Revenue History Error:", error);
    res.status(500).json({ success: false, error: "Failed to fetch revenue history" });
  }
});

// KYC Management
protectedRouter.get("/kyc", requirePermission('manage_businesses'), async (req, res) => {
  try {
    // Fetch Users with KYC
    const users = await query(`
        SELECT id, name, email, bvn, nin, kyc_status, kyc_data, created_at, 'user' as type 
        FROM users 
        WHERE kyc_status IS NOT NULL AND kyc_status != 'none'
    `);

    // Fetch Businesses with KYC
    const businesses = await query(`
        SELECT id, name, email, cac_number, proof_of_address_url, kyc_status, kyc_rejection_reason,
               address_country, address_state, address_city, address_street, address_house_number,
               created_at, 'business' as type 
        FROM businesses 
        WHERE kyc_status IS NOT NULL AND kyc_status != 'none'
    `);

    res.json({ 
        success: true, 
        kyc_records: [...users.rows, ...businesses.rows].sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime()) 
    });

  } catch (error) {
    console.error("Get Admin KYC Error:", error);
    res.status(500).json({ success: false, error: "Failed to fetch KYC records" });
  }
});

protectedRouter.post("/kyc/business/:id/approve", requirePermission('manage_businesses'), async (req, res) => {
    try {
        const { id } = req.params;
        
        // Update Status
        await query(
            `UPDATE businesses SET kyc_status = 'verified', kyc_rejection_reason = NULL WHERE id = $1`,
            [id]
        );

        // Fetch Email
        const busRes = await query(`SELECT email, name FROM businesses WHERE id = $1`, [id]);
        if (busRes.rows.length > 0) {
            const { email, name } = busRes.rows[0];
            
            // Send Email
            await sendEmail(email, name, "KYC Approved", `
                <html>
                  <body style="font-family: Arial, sans-serif; background-color: #f5f5f5; padding: 20px;">
                    <div style="max-width: 600px; margin: 0 auto; background-color: white; padding: 30px; border-radius: 8px;">
                      ${emailLogoHeader(150)}
                      <h3 style="color: #10b981;">KYC Approved</h3>
                      <p style="color: #333;">Congratulations, your business verification for <strong>${name}</strong> has been approved.</p>
                      <p style="color: #666;">You can now proceed to create your Business Wallet.</p>
                    </div>
                  </body>
                </html>
            `);
        }

        res.json({ success: true, message: "Business KYC Approved" });

    } catch (error) {
        console.error("Approve KYC Error:", error);
        res.status(500).json({ success: false, error: "Failed to approve KYC" });
    }
});

protectedRouter.post("/kyc/business/:id/reject", requirePermission('manage_businesses'), async (req, res) => {
    try {
        const { id } = req.params;
        const { reason } = req.body;

        if (!reason) {
            return res.status(400).json({ success: false, error: "Rejection reason is required" });
        }
        
        // Update Status
        await query(
            `UPDATE businesses SET kyc_status = 'rejected', kyc_rejection_reason = $1 WHERE id = $2`,
            [reason, id]
        );

        // Fetch Email
        const busRes = await query(`SELECT email, name FROM businesses WHERE id = $1`, [id]);
        if (busRes.rows.length > 0) {
            const { email, name } = busRes.rows[0];
            
            // Send Email
            await sendEmail(email, name, "KYC Rejected", `
                <html>
                  <body style="font-family: Arial, sans-serif; background-color: #f5f5f5; padding: 20px;">
                    <div style="max-width: 600px; margin: 0 auto; background-color: white; padding: 30px; border-radius: 8px;">
                      ${emailLogoHeader(150)}
                      <h3 style="color: #ef4444;">KYC Update</h3>
                      <p style="color: #333;">Your business verification for <strong>${name}</strong> has been rejected.</p>
                      <p style="color: #333;"><strong>Reason:</strong> ${reason}</p>
                      <p style="color: #666;">Please update your information and resubmit.</p>
                    </div>
                  </body>
                </html>
            `);
        }

        res.json({ success: true, message: "Business KYC Rejected" });

    } catch (error) {
        console.error("Reject KYC Error:", error);
        res.status(500).json({ success: false, error: "Failed to reject KYC" });
    }
});

// ============================================================================
// KYC MANAGEMENT v2 — searchable / filterable / date-ranged / paginated record
// list (users + businesses in one timeline) with per-level controls:
//   users     → email · phone · BVN · NIN        (approve / reject / reset)
//   businesses→ proof-of-address                 (approve / reject / reset)
// RESET always returns the level to its pre-submission state so the user has
// to redo that step (BVN/NIN numbers and their Prembly record are wiped,
// OTP state cleared, and the overall kyc_status is recomputed).
// ============================================================================

/** Whitelist of per-level states accepted by the ?level&level_status filter. */
const KYC_LEVEL_FILTER_STATES: Record<string, string[]> = {
    bvn: ["pending", "pending_otp", "pending_review", "verified", "failed"],
    nin: ["pending", "pending_otp", "pending_review", "verified", "failed"],
    email: ["verified", "unverified"],
    phone: ["verified", "unverified"],
    poa: ["pending", "pending_review", "verified", "rejected"],
};

/** Unified KYC record source — users and businesses with aligned columns. */
const KYC_RECORDS_SOURCE = `
  FROM (
    SELECT u.id::text AS id, 'user'::text AS type, u.name, u.email,
           COALESCE(u.kyc_status, 'none') AS kyc_status,
           u.rejection_reason,
           u.email_verified, u.phone_verified, u.phone_number,
           COALESCE(u.bvn_status, 'pending') AS bvn_status,
           COALESCE(u.nin_status, 'pending') AS nin_status,
           u.bvn, u.nin, u.kyc_data, u.verified_at,
           CASE WHEN u.email_verified THEN 'verified' ELSE 'unverified' END AS email_level,
           CASE WHEN u.phone_verified THEN 'verified' ELSE 'unverified' END AS phone_level,
           NULL::varchar AS poa_level,
           NULL::text AS proof_of_address_url, NULL::text AS cac_number,
           NULL::text AS address_country, NULL::text AS address_state,
           NULL::text AS address_city, NULL::text AS address_street, NULL::text AS address_house_number,
           u.created_at
    FROM users u
    UNION ALL
    SELECT b.id::text, 'business'::text, b.name, b.email,
           COALESCE(b.kyc_status, 'pending'),
           b.kyc_rejection_reason,
           NULL::boolean, NULL::boolean, b.phone_number,
           NULL::varchar, NULL::varchar,
           NULL::varchar, NULL::varchar, NULL::jsonb, NULL::timestamp,
           NULL::varchar, NULL::varchar,
           COALESCE(b.kyc_status, 'pending') AS poa_level,
           b.proof_of_address_url, b.cac_number,
           b.address_country, b.address_state,
           b.address_city, b.address_street, b.address_house_number,
           b.created_at
    FROM businesses b
  ) k
`;

/**
 * Build the shared WHERE clause for the KYC record list / export / stats.
 * Supported filters: q (name/email/id search), type, overall status,
 * level + level_state, date_from / date_to (inclusive, YYYY-MM-DD).
 */
function buildKycRecordFilters(q: any, opts?: { includeStatus?: boolean }) {
    const params: any[] = [];
    const push = (v: unknown) => { params.push(v); return `$${params.length}`; };
    const clauses: string[] = [];

    const type = String(q?.type || "").toLowerCase();
    if (type === "user" || type === "business") clauses.push(`k.type = ${push(type)}`);

    const search = String(q?.q || q?.search || "").trim();
    if (search) {
        const p = push(`%${search}%`);
        clauses.push(`(k.name ILIKE ${p} OR k.email ILIKE ${p} OR k.id ILIKE ${p})`);
    }

    const status = String(q?.status || "").toLowerCase();
    if (opts?.includeStatus !== false && ["none", "pending", "pending_otp", "pending_review", "verified", "rejected", "failed"].includes(status)) {
        clauses.push(`k.kyc_status = ${push(status)}`);
    }

    const level = String(q?.level || "").toLowerCase();
    if (level && KYC_LEVEL_FILTER_STATES[level]) {
        // A level only exists on one record kind — constrain the type so a
        // "BVN pending" filter never drags businesses into the result.
        if (level === "poa") clauses.push(`k.type = 'business'`);
        else clauses.push(`k.type = 'user'`);

        const state = String(q?.level_status || "").toLowerCase();
        if (state && KYC_LEVEL_FILTER_STATES[level].includes(state)) {
            if (level === "email") clauses.push(`k.email_verified = ${state === "verified"}`);
            else if (level === "phone") clauses.push(`k.phone_verified = ${state === "verified"}`);
            else if (level === "poa") clauses.push(`k.kyc_status = ${push(state)}`);
            else clauses.push(`k.${level}_status = ${push(state)}`);
        }
    }

    const dateRe = /^\d{4}-\d{2}-\d{2}$/;
    const dateFrom = String(q?.date_from || "").trim();
    if (dateRe.test(dateFrom)) clauses.push(`k.created_at >= ${push(dateFrom)}::date`);
    const dateTo = String(q?.date_to || "").trim();
    if (dateRe.test(dateTo)) clauses.push(`k.created_at < (${push(dateTo)}::date + INTERVAL '1 day')`);

    return { where: clauses.length ? `WHERE ${clauses.join(" AND ")}` : "", params };
}

/** SELECT list for the record table (numbers masked, address flattened). */
const KYC_RECORD_LIST_SELECT = `
  SELECT k.id, k.type, k.name, k.email, k.kyc_status, k.rejection_reason,
         k.email_verified, k.phone_verified, k.phone_number,
         k.bvn_status, k.nin_status,
         CASE WHEN k.bvn IS NULL THEN NULL ELSE concat(left(k.bvn, 3), '****', right(k.bvn, 3)) END AS bvn_masked,
         CASE WHEN k.nin IS NULL THEN NULL ELSE concat(left(k.nin, 3), '****', right(k.nin, 3)) END AS nin_masked,
         k.poa_level, k.proof_of_address_url, k.cac_number,
         concat_ws(', ', NULLIF(k.address_house_number, ''), NULLIF(k.address_street, ''),
                   NULLIF(k.address_city, ''), NULLIF(k.address_state, ''), NULLIF(k.address_country, '')) AS address,
         (k.kyc_data IS NOT NULL) AS has_id_data,
         k.created_at
`;

protectedRouter.get("/kyc/records/export", requirePermission('manage_businesses'), async (req: AuthenticatedAdminRequest, res) => {
    try {
        const { where, params } = buildKycRecordFilters(req.query);
        const rowsRes = await query(
            `${KYC_RECORD_LIST_SELECT} ${KYC_RECORDS_SOURCE} ${where} ORDER BY k.created_at DESC LIMIT 5000`,
            params,
        );
        const csvRows = rowsRes.rows.map((r: any) => ({
            Type: r.type,
            Name: r.name,
            Email: r.email,
            "KYC status": r.kyc_status,
            "Email verified": r.type === "user" ? (r.email_verified ? "yes" : "no") : "",
            "Phone verified": r.type === "user" ? (r.phone_verified ? "yes" : "no") : "",
            "Phone number": r.phone_number || "",
            "BVN status": r.bvn_status || "",
            BVN: r.bvn_masked || "",
            "NIN status": r.nin_status || "",
            NIN: r.nin_masked || "",
            "Proof of address status": r.poa_level || "",
            "CAC number": r.cac_number || "",
            Address: r.address || "",
            "Rejection reason": r.rejection_reason || "",
            "Created at": r.created_at,
            "Record ID": r.id,
        }));
        // toCsv returns "" for empty input — keep the header row at minimum.
        const body = csvRows.length
            ? toCsv(csvRows)
            : "Type,Name,Email,KYC status,Email verified,Phone verified,Phone number,BVN status,BVN,NIN status,NIN,Proof of address status,CAC number,Address,Rejection reason,Created at,Record ID";
        const stamp = new Date().toISOString().slice(0, 10);
        res.setHeader("Content-Type", "text/csv; charset=utf-8");
        res.setHeader("Content-Disposition", `attachment; filename="kyc-records-${stamp}.csv"`);
        res.status(200).send(body);
    } catch (error: any) {
        console.error("Admin KYC export error:", error);
        res.status(500).json({ success: false, error: "Failed to export KYC records" });
    }
});

/**
 * @swagger
 * /admin/kyc/records:
 *   get:
 *     summary: Search, filter and paginate every KYC record (users + businesses)
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - { in: query, name: q,           schema: { type: string }, description: "Search name, email or record id" }
 *       - { in: query, name: type,        schema: { type: string, enum: [user, business] } }
 *       - { in: query, name: status,      schema: { type: string, enum: [none, pending, pending_otp, pending_review, verified, rejected, failed] } }
 *       - { in: query, name: level,       schema: { type: string, enum: [bvn, nin, email, phone, poa] } }
 *       - { in: query, name: level_status, schema: { type: string } }
 *       - { in: query, name: date_from,   schema: { type: string, format: date } }
 *       - { in: query, name: date_to,     schema: { type: string, format: date } }
 *       - { in: query, name: page,        schema: { type: integer, default: 1 } }
 *       - { in: query, name: limit,       schema: { type: integer, default: 20, maximum: 100 } }
 *     responses:
 *       200:
 *         description: Paginated KYC records + counters
 */
protectedRouter.get("/kyc/records", requirePermission('manage_businesses'), async (req: AuthenticatedAdminRequest, res) => {
    try {
        const listFilters = buildKycRecordFilters(req.query);
        const statFilters = buildKycRecordFilters(req.query, { includeStatus: false });

        const pageRaw = parseInt(String(req.query.page || "1"), 10);
        const page = Number.isFinite(pageRaw) && pageRaw > 0 ? pageRaw : 1;
        const limitRaw = parseInt(String(req.query.limit || "20"), 10);
        const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(limitRaw, 1), 100) : 20;
        const offset = (page - 1) * limit;

        const [rowsRes, countRes] = await Promise.all([
            query(
                `${KYC_RECORD_LIST_SELECT} ${KYC_RECORDS_SOURCE} ${listFilters.where} ORDER BY k.created_at DESC LIMIT ${limit} OFFSET ${offset}`,
                listFilters.params,
            ),
            query(
                `SELECT COUNT(*)::int AS total,
                        COUNT(*) FILTER (WHERE k.kyc_status IN ('pending', 'pending_otp', 'pending_review'))::int AS pending,
                        COUNT(*) FILTER (WHERE k.kyc_status = 'verified')::int AS verified,
                        COUNT(*) FILTER (WHERE k.kyc_status IN ('rejected', 'failed'))::int AS rejected
                 ${KYC_RECORDS_SOURCE} ${statFilters.where}`,
                statFilters.params,
            ),
        ]);

        const total = countRes.rows[0]?.total || 0;
        res.json({
            success: true,
            records: rowsRes.rows,
            pagination: { page, limit, total, totalPages: Math.max(Math.ceil(total / limit), 1) },
            stats: {
                total,
                pending: countRes.rows[0]?.pending || 0,
                verified: countRes.rows[0]?.verified || 0,
                rejected: countRes.rows[0]?.rejected || 0,
            },
        });
    } catch (error: any) {
        console.error("Admin KYC records error:", error);
        res.status(500).json({ success: false, error: "Failed to fetch KYC records" });
    }
});

/**
 * @swagger
 * /admin/kyc/records/{type}/{id}:
 *   get:
 *     summary: Full KYC detail for one user or business record
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - { in: path, name: type, required: true, schema: { type: string, enum: [user, business] } }
 *       - { in: path, name: id,   required: true, schema: { type: string } }
 *     responses:
 *       200:
 *         description: Full record incl. unmasked ID numbers and the Prembly envelope
 */
protectedRouter.get("/kyc/records/:type/:id", requirePermission('manage_businesses'), async (req: AuthenticatedAdminRequest, res) => {
    try {
        const type = String(req.params.type || "");
        const id = String(req.params.id || "");
        if (!["user", "business"].includes(type)) {
            return res.status(400).json({ success: false, error: "Invalid record type" });
        }
        if (type === "user") {
            const r = await query(
                `SELECT id::text AS id, 'user' AS type, name, email, phone_number, email_verified, phone_verified,
                        kyc_status, bvn_status, nin_status, bvn, nin, kyc_data, rejection_reason,
                        verified_at, created_at
                 FROM users WHERE id = $1 LIMIT 1`,
                [id],
            );
            if (!r.rows.length) return res.status(404).json({ success: false, error: "User not found" });
            return res.json({ success: true, record: r.rows[0] });
        }
        const r = await query(
            `SELECT id::text AS id, 'business' AS type, name, email, phone_number, kyc_status,
                    kyc_rejection_reason AS rejection_reason, cac_number, proof_of_address_url,
                    address_country, address_state, address_city, address_street, address_house_number,
                    created_at
             FROM businesses WHERE id = $1 LIMIT 1`,
            [id],
        );
        if (!r.rows.length) return res.status(404).json({ success: false, error: "Business not found" });
        return res.json({ success: true, record: r.rows[0] });
    } catch (error: any) {
        console.error("Admin KYC record detail error:", error);
        res.status(500).json({ success: false, error: "Failed to fetch KYC record" });
    }
});

/**
 * @swagger
 * /admin/kyc/user/{id}/level/{level}/{action}:
 *   post:
 *     summary: Approve, reject or reset ONE KYC level of a user (email, phone, BVN, NIN)
 *     description: |
 *       approve — marks the level verified (BVN/NIN also flip the overall
 *         kyc_status to verified and ensure the wallet exists).
 *       reject  — marks the level failed (BVN/NIN also flip kyc_status to
 *         rejected); a reason is required.
 *       reset   — wipes the level back to its pre-submission state so the user
 *         has to redo that step (BVN/NIN number + record + OTP are cleared and
 *         the overall kyc_status is recomputed).
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - { in: path, name: id,    required: true, schema: { type: string } }
 *       - { in: path, name: level, required: true, schema: { type: string, enum: [email, phone, bvn, nin] } }
 *       - { in: path, name: action, required: true, schema: { type: string, enum: [approve, reject, reset] } }
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               reason: { type: string, description: "Required for reject" }
 *     responses:
 *       200:
 *         description: Updated level summary
 */
protectedRouter.post("/kyc/user/:id/level/:level/:action", requirePermission('manage_businesses'), async (req: AuthenticatedAdminRequest, res) => {
    try {
        const id = String(req.params.id || "");
        const level = String(req.params.level || "");
        const action = String(req.params.action || "");
        const LEVELS = ["email", "phone", "bvn", "nin"];
        const ACTIONS = ["approve", "reject", "reset"];
        if (!LEVELS.includes(level) || !ACTIONS.includes(action)) {
            return res.status(400).json({ success: false, error: "Invalid KYC level or action" });
        }
        const reason = String(req.body?.reason || "").trim();
        if (action === "reject" && !reason) {
            return res.status(400).json({ success: false, error: "A rejection reason is required" });
        }

        const beforeRes = await query(
            `SELECT id::text AS id, name, email, kyc_status, email_verified, phone_verified,
                    bvn_status, nin_status, bvn, nin
             FROM users WHERE id = $1 LIMIT 1`,
            [id],
        );
        const before = beforeRes.rows[0];
        if (!before) return res.status(404).json({ success: false, error: "User not found" });

        let message = "";
        const isIdLevel = level === "bvn" || level === "nin";
        const otherIdVerified = isIdLevel
            ? (level === "bvn" ? before.nin_status === "verified" : before.bvn_status === "verified")
            : false;

        if (action === "approve") {
            if (level === "email") {
                await query(
                    `UPDATE users SET email_verified = TRUE, verified_at = COALESCE(verified_at, CURRENT_TIMESTAMP), rejection_reason = NULL WHERE id = $1`,
                    [id],
                );
                message = "Email approved — marked verified";
            } else if (level === "phone") {
                await query(
                    `UPDATE users SET phone_verified = TRUE, rejection_reason = NULL WHERE id = $1`,
                    [id],
                );
                message = "Phone number approved — marked verified";
            } else {
                await query(
                    `UPDATE users SET ${level}_status = 'verified', rejection_reason = NULL, kyc_status = 'verified'
                     WHERE id = $1`,
                    [id],
                );
                // Keep parity with the self-service flow — verified users get a wallet.
                try { await createWallet(id, "user"); } catch (walletErr) {
                    console.error("Admin KYC approve wallet error:", walletErr);
                }
                message = `${level.toUpperCase()} approved — marked verified`;
            }
        } else if (action === "reject") {
            if (level === "email") {
                await query(
                    `UPDATE users SET email_verified = FALSE, rejection_reason = $1 WHERE id = $2`,
                    [reason, id],
                );
                message = "Email verification rejected";
            } else if (level === "phone") {
                await query(
                    `UPDATE users SET phone_verified = FALSE, rejection_reason = $1 WHERE id = $2`,
                    [reason, id],
                );
                message = "Phone verification rejected";
            } else {
                await query(
                    `UPDATE users SET ${level}_status = 'failed', kyc_status = 'rejected', rejection_reason = $1 WHERE id = $2`,
                    [reason, id],
                );
                message = `${level.toUpperCase()} rejected`;
                // Best-effort notification so the user knows what to fix.
                try {
                    await sendEmail(before.email, before.name, "Verification declined", `
                        <html>
                          <body style="font-family: Arial, sans-serif; background-color: #f5f5f5; padding: 20px;">
                            <div style="max-width: 600px; margin: 0 auto; background-color: white; padding: 30px; border-radius: 8px;">
                              ${emailLogoHeader(150)}
                              <h3 style="color: #ef4444;">Verification declined</h3>
                              <p style="color: #333;">Your ${level.toUpperCase()} verification could not be approved.</p>
                              <p style="color: #333;"><strong>Reason:</strong> ${reason}</p>
                              <p style="color: #666;">Please sign in and complete the verification again.</p>
                            </div>
                          </body>
                        </html>
                    `);
                } catch (mailErr) {
                    console.error("Admin KYC reject email error:", mailErr);
                }
            }
        } else {
            // reset — back to the pre-submission state; the user redoes it.
            if (level === "email") {
                await query(
                    `UPDATE users SET email_verified = FALSE, rejection_reason = NULL WHERE id = $1`,
                    [id],
                );
                message = "Email verification reset — the user must verify again";
            } else if (level === "phone") {
                await query(
                    `UPDATE users SET phone_verified = FALSE, rejection_reason = NULL WHERE id = $1`,
                    [id],
                );
                message = "Phone verification reset — the user must verify again";
            } else {
                // Wipe the ID number, its stored Prembly record and any dangling
                // OTP for that level. The kyc_data envelope is only cleared when
                // the OTHER id is not verified (it may still hold that record).
                await query(
                    `UPDATE users SET
                        ${level} = NULL,
                        ${level}_status = 'pending',
                        rejection_reason = NULL,
                        otp_hash = CASE WHEN (otp_type IS NULL OR otp_type = $1) THEN NULL ELSE otp_hash END,
                        otp_expires_at = CASE WHEN (otp_type IS NULL OR otp_type = $1) THEN NULL ELSE otp_expires_at END,
                        otp_type = CASE WHEN (otp_type IS NULL OR otp_type = $1) THEN NULL ELSE otp_type END,
                        kyc_data = CASE WHEN $2 THEN NULL ELSE kyc_data END,
                        kyc_status = $3
                     WHERE id = $4`,
                    [level, !otherIdVerified, otherIdVerified ? "verified" : "none", id],
                );
                message = `${level.toUpperCase()} reset — the user must complete the process again`;
            }
        }

        const afterRes = await query(
            `SELECT id::text AS id, name, email, kyc_status, email_verified, phone_verified, bvn_status, nin_status
             FROM users WHERE id = $1 LIMIT 1`,
            [id],
        );

        try {
            await logAuditEvent({
                businessId: null,
                userId: (req as any).admin?.id || null,
                action: `admin.kyc.user.${level}.${action}`,
                entityType: "user",
                entityId: id,
                oldValues: {
                    kyc_status: before.kyc_status, email_verified: before.email_verified,
                    phone_verified: before.phone_verified, bvn_status: before.bvn_status,
                    nin_status: before.nin_status,
                },
                newValues: afterRes.rows[0] ? {
                    kyc_status: afterRes.rows[0].kyc_status, email_verified: afterRes.rows[0].email_verified,
                    phone_verified: afterRes.rows[0].phone_verified, bvn_status: afterRes.rows[0].bvn_status,
                    nin_status: afterRes.rows[0].nin_status,
                } : undefined,
                reason,
                ipAddress: req.ip,
                userAgent: req.get("user-agent"),
            } as any);
        } catch (auditErr) {
            console.error("Admin KYC audit error:", auditErr);
        }

        res.json({
            success: true,
            message,
            record: afterRes.rows[0] || null,
        });
    } catch (error: any) {
        console.error("Admin KYC level action error:", error);
        res.status(500).json({ success: false, error: "Failed to update KYC level" });
    }
});

/**
 * @swagger
 * /admin/kyc/business/{id}/level/poa/reset:
 *   post:
 *     summary: Reset a business's proof-of-address — the business must resubmit
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200:
 *         description: POA cleared, business kyc_status back to pending
 */
protectedRouter.post("/kyc/business/:id/level/poa/reset", requirePermission('manage_businesses'), async (req: AuthenticatedAdminRequest, res) => {
    try {
        const { id } = req.params;
        const beforeRes = await query(`SELECT id, name, email, kyc_status, kyc_rejection_reason FROM businesses WHERE id = $1 LIMIT 1`, [id]);
        const before = beforeRes.rows[0];
        if (!before) return res.status(404).json({ success: false, error: "Business not found" });

        await query(
            `UPDATE businesses SET
                proof_of_address_url = NULL,
                address_country = NULL, address_state = NULL, address_city = NULL,
                address_street = NULL, address_house_number = NULL,
                kyc_status = 'pending', kyc_rejection_reason = NULL
             WHERE id = $1`,
            [id],
        );

        try {
            await logAuditEvent({
                businessId: id,
                userId: (req as any).admin?.id || null,
                action: "admin.kyc.business.poa.reset",
                entityType: "business",
                entityId: id,
                oldValues: { kyc_status: before.kyc_status, rejection_reason: before.kyc_rejection_reason },
                newValues: { kyc_status: "pending", rejection_reason: null },
                ipAddress: req.ip,
                userAgent: req.get("user-agent"),
            } as any);
        } catch (auditErr) {
            console.error("Admin KYC audit error:", auditErr);
        }

        res.json({ success: true, message: "Proof of address reset — the business must resubmit" });
    } catch (error: any) {
        console.error("Admin business POA reset error:", error);
        res.status(500).json({ success: false, error: "Failed to reset proof of address" });
    }
});

// Businesses Management
protectedRouter.get("/pricing", requirePermission('manage_plans', 'manage_businesses'), async (req, res) => {
    try {

        const result = await query(`SELECT * FROM pricing_plans ORDER BY price ASC`);
        res.json({ success: true, plans: result.rows });
    } catch (error) {
        res.status(500).json({ success: false, error: "Failed to fetch plans" });
    }
});

/**
 * @swagger
 * /admin/pricing:
 *   post:
 *     summary: Create a new pricing plan
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - name
 *               - price
 *               - currency
 *               - duration
 *             properties:
 *               name:
 *                 type: string
 *               price:
 *                 type: number
 *               currency:
 *                 type: string
 *               duration:
 *                 type: string
 *                 enum: [monthly, yearly]
 *               discount:
 *                 type: number
 *               features:
 *                 type: array
 *                 items:
 *                   type: string
 *     responses:
 *       200:
 *         description: Plan created
 */
protectedRouter.post("/pricing", requirePermission('manage_plans', 'manage_businesses'), async (req, res) => {
    try {
        const { 
            name, description, price, currency, duration, discount, features, permissions,
            trialDays, trialPermissions,
            maxMeetingDuration, maxParticipants, maxRecordingDuration, maxRecordingStorage,
            waitingRoomEnabled, recordingEnabled, screenSharingEnabled,
            breakoutRoomsEnabled, virtualBackgrounds, liveCaptions,
            paymentLinksEnabled, maxPaymentLinks, paymentLinkFeeDiscountPercent,
            aiCreditDiscountPercent,
            pricesByCurrency
        } = req.body;
        
        if (!name || !price || !currency || !duration) {
            return res.status(400).json({ success: false, error: "Missing required fields" });
        }

        // PER-CURRENCY PRICING: optional map { USD: 29, NGN: 49000, ... }.
        // Only whitelisted currencies with positive numbers are stored.
        const SUPPORTED = ["USD", "NGN", "GBP", "EUR"];
        let pricesJsonb: string | null = null;
        if (pricesByCurrency && typeof pricesByCurrency === "object") {
            const clean: Record<string, number> = {};
            for (const c of SUPPORTED) {
                const v = Number((pricesByCurrency as Record<string, unknown>)[c]);
                if (Number.isFinite(v) && v > 0) clean[c] = v;
            }
            if (Object.keys(clean).length > 0) pricesJsonb = JSON.stringify(clean);
        }

        const result = await query(
            `INSERT INTO pricing_plans 
            (name, description, price, currency, duration, discount, features, permissions, is_active,
            trial_days, trial_permissions,
            max_meeting_duration, max_participants, max_recording_duration, max_recording_storage,
            waiting_room_enabled, recording_enabled, screen_sharing_enabled,
            breakout_rooms_enabled, virtual_backgrounds, live_captions,
            payment_links_enabled, max_payment_links, payment_link_fee_discount_percent,
            ai_credit_discount_percent, prices_by_currency)
             VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, true, $9, $10::jsonb, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25::jsonb)
             RETURNING *`,
            [
                name, description ?? null, price, currency, duration, discount || 0, toJsonbParam(features), toJsonbParam(permissions),
                (() => { const d = parseInt(trialDays, 10); return Number.isFinite(d) && d >= 0 ? d : 7; })(),
                trialPermissions === undefined || trialPermissions === null ? null : toJsonbParam(trialPermissions),
                maxMeetingDuration, maxParticipants, maxRecordingDuration, maxRecordingStorage,
                waitingRoomEnabled, recordingEnabled, screenSharingEnabled,
                breakoutRoomsEnabled, virtualBackgrounds, liveCaptions,
                paymentLinksEnabled ?? true, maxPaymentLinks ?? 3, paymentLinkFeeDiscountPercent ?? 0,
                aiCreditDiscountPercent ?? 0, pricesJsonb
            ]
        );

        res.json({ success: true, plan: result.rows[0] });
    } catch (error) {
        console.error("Create Plan Error:", error);
        res.status(500).json({ success: false, error: "Failed to create plan" });
    }
});

/**
 * @swagger
 * /admin/pricing/{id}:
 *   put:
 *     summary: Update a pricing plan
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               name:
 *                 type: string
 *               price:
 *                 type: number
 *               discount:
 *                 type: number
 *               features:
 *                 type: array
 *                 items:
 *                   type: string
 *               is_active:
 *                 type: boolean
 *     responses:
 *       200:
 *         description: Plan updated
 */
protectedRouter.put("/pricing/:id", requirePermission('manage_plans', 'manage_businesses'), async (req, res) => {
    try {
        const { id } = req.params;
        const { 
            name, description, price, discount, features, permissions, is_active,
            trialDays, trialPermissions,
            maxMeetingDuration, maxParticipants, maxRecordingDuration, maxRecordingStorage,
            waitingRoomEnabled, recordingEnabled, screenSharingEnabled,
            breakoutRoomsEnabled, virtualBackgrounds, liveCaptions,
            metricAiEnabled,
            paymentLinksEnabled, maxPaymentLinks, paymentLinkFeeDiscountPercent,
            aiCreditDiscountPercent,
            invoicesEnabled, maxInvoicesPerMonth, invoiceFeeDiscountPercent,
            storeEnabled, maxStoreProducts, storeFeeDiscountPercent,
            recurringEnabled, maxSubscriptionPlans, subscriptionFeeDiscountPercent,
            pricesByCurrency
        } = req.body;

        // Dynamic update
        let queryStr = "UPDATE pricing_plans SET updated_at = NOW()";
        const params: any[] = [id];
        let paramCount = 2;

        if (name !== undefined) {
            queryStr += `, name = $${paramCount}`;
            params.push(name);
            paramCount++;
        }
        if (price !== undefined) {
            queryStr += `, price = $${paramCount}`;
            params.push(price);
            paramCount++;
        }
        if (discount !== undefined) {
            queryStr += `, discount = $${paramCount}`;
            params.push(discount);
            paramCount++;
        }
        if (description !== undefined) {
            queryStr += `, description = $${paramCount}`;
            params.push(description);
            paramCount++;
        }
        if (features !== undefined) {
            queryStr += `, features = $${paramCount}::jsonb`;
            params.push(toJsonbParam(features));
            paramCount++;
        }
        if (permissions !== undefined) {
            queryStr += `, permissions = $${paramCount}::jsonb`;
            params.push(toJsonbParam(permissions));
            paramCount++;
        }
        if (is_active !== undefined) {
            queryStr += `, is_active = $${paramCount}`;
            params.push(is_active);
            paramCount++;
        }
        if (trialDays !== undefined) {
            // Trial window length for the free-forever tier (days, 0 disables)
            const days = parseInt(trialDays, 10);
            queryStr += `, trial_days = $${paramCount}`;
            params.push(Number.isFinite(days) && days >= 0 ? days : 7);
            paramCount++;
        }
        if (trialPermissions !== undefined) {
            // FREE-FOREVER TRIAL: null (or []) = ALL plan-gated features during
            // the trial window; an array = explicit extra permission slugs.
            queryStr += `, trial_permissions = $${paramCount}::jsonb`;
            params.push(trialPermissions === null ? null : toJsonbParam(trialPermissions));
            paramCount++;
        }
        if (pricesByCurrency !== undefined) {
            // PER-CURRENCY PRICING: null clears, object stores whitelisted
            // positive numbers only ({ USD: 29, NGN: 49000, GBP: 25, EUR: 27 }).
            if (pricesByCurrency === null) {
                queryStr += `, prices_by_currency = NULL`;
            } else if (typeof pricesByCurrency === "object") {
                const SUPPORTED = ["USD", "NGN", "GBP", "EUR"];
                const clean: Record<string, number> = {};
                for (const c of SUPPORTED) {
                    const v = Number((pricesByCurrency as Record<string, unknown>)[c]);
                    if (Number.isFinite(v) && v > 0) clean[c] = v;
                }
                if (Object.keys(clean).length > 0) {
                    queryStr += `, prices_by_currency = $${paramCount}::jsonb`;
                    params.push(JSON.stringify(clean));
                    paramCount++;
                }
            }
        }
        if (maxMeetingDuration !== undefined) {
            queryStr += `, max_meeting_duration = $${paramCount}`;
            params.push(maxMeetingDuration);
            paramCount++;
        }
        if (maxParticipants !== undefined) {
            queryStr += `, max_participants = $${paramCount}`;
            params.push(maxParticipants);
            paramCount++;
        }
        if (maxRecordingDuration !== undefined) {
            queryStr += `, max_recording_duration = $${paramCount}`;
            params.push(maxRecordingDuration);
            paramCount++;
        }
        if (maxRecordingStorage !== undefined) {
            queryStr += `, max_recording_storage = $${paramCount}`;
            params.push(maxRecordingStorage);
            paramCount++;
        }
        if (waitingRoomEnabled !== undefined) {
            queryStr += `, waiting_room_enabled = $${paramCount}`;
            params.push(waitingRoomEnabled);
            paramCount++;
        }
        if (recordingEnabled !== undefined) {
            queryStr += `, recording_enabled = $${paramCount}`;
            params.push(recordingEnabled);
            paramCount++;
        }
        if (screenSharingEnabled !== undefined) {
            queryStr += `, screen_sharing_enabled = $${paramCount}`;
            params.push(screenSharingEnabled);
            paramCount++;
        }
        if (breakoutRoomsEnabled !== undefined) {
            queryStr += `, breakout_rooms_enabled = $${paramCount}`;
            params.push(breakoutRoomsEnabled);
            paramCount++;
        }
        if (virtualBackgrounds !== undefined) {
            queryStr += `, virtual_backgrounds = $${paramCount}`;
            params.push(virtualBackgrounds);
            paramCount++;
        }
        if (liveCaptions !== undefined) {
            queryStr += `, live_captions = $${paramCount}`;
            params.push(liveCaptions);
            paramCount++;
        }
        if (metricAiEnabled !== undefined) {
            queryStr += `, metric_ai_enabled = $${paramCount}`;
            params.push(String(metricAiEnabled === true));
            paramCount++;
        }
        if (paymentLinksEnabled !== undefined) {
            queryStr += `, payment_links_enabled = $${paramCount}`;
            params.push(paymentLinksEnabled === true);
            paramCount++;
        }
        if (maxPaymentLinks !== undefined) {
            queryStr += `, max_payment_links = $${paramCount}`;
            params.push(Number(maxPaymentLinks) || 0);
            paramCount++;
        }
        if (paymentLinkFeeDiscountPercent !== undefined) {
            queryStr += `, payment_link_fee_discount_percent = $${paramCount}`;
            params.push(Number(paymentLinkFeeDiscountPercent) || 0);
            paramCount++;
        }
        if (aiCreditDiscountPercent !== undefined) {
            queryStr += `, ai_credit_discount_percent = $${paramCount}`;
            params.push(Number(aiCreditDiscountPercent) || 0);
            paramCount++;
        }
        if (invoicesEnabled !== undefined) {
            queryStr += `, invoices_enabled = $${paramCount}`;
            params.push(invoicesEnabled === true);
            paramCount++;
        }
        if (maxInvoicesPerMonth !== undefined) {
            queryStr += `, max_invoices_per_month = $${paramCount}`;
            params.push(Number(maxInvoicesPerMonth) || 0);
            paramCount++;
        }
        if (invoiceFeeDiscountPercent !== undefined) {
            queryStr += `, invoice_fee_discount_percent = $${paramCount}`;
            params.push(Number(invoiceFeeDiscountPercent) || 0);
            paramCount++;
        }
        if (storeEnabled !== undefined) {
            queryStr += `, store_enabled = $${paramCount}`;
            params.push(storeEnabled === true);
            paramCount++;
        }
        if (maxStoreProducts !== undefined) {
            queryStr += `, max_store_products = $${paramCount}`;
            params.push(Number(maxStoreProducts) || 0);
            paramCount++;
        }
        if (storeFeeDiscountPercent !== undefined) {
            queryStr += `, store_fee_discount_percent = $${paramCount}`;
            params.push(Number(storeFeeDiscountPercent) || 0);
            paramCount++;
        }
        if (recurringEnabled !== undefined) {
            queryStr += `, recurring_enabled = $${paramCount}`;
            params.push(recurringEnabled === true);
            paramCount++;
        }
        if (maxSubscriptionPlans !== undefined) {
            queryStr += `, max_subscription_plans = $${paramCount}`;
            params.push(Number(maxSubscriptionPlans) || 0);
            paramCount++;
        }
        if (subscriptionFeeDiscountPercent !== undefined) {
            queryStr += `, subscription_fee_discount_percent = $${paramCount}`;
            params.push(Number(subscriptionFeeDiscountPercent) || 0);
            paramCount++;
        }

        queryStr += ` WHERE id = $1 RETURNING *`;

        const result = await query(queryStr, params);

        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, error: "Plan not found" });
        }

        res.json({ success: true, plan: result.rows[0] });
    } catch (error) {
        console.error("Update Plan Error:", error);
        res.status(500).json({ success: false, error: "Failed to update plan" });
    }
});

/**
 * @swagger
 * /admin/businesses:
 *   get:
 *     summary: Get all businesses
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: page
 *         schema:
 *           type: integer
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *       - in: query
 *         name: search
 *         schema:
 *           type: string
 *       - in: query
 *         name: status
 *         schema:
 *           type: string
 *       - in: query
 *         name: planId
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: List of businesses
 */
protectedRouter.get("/businesses", requirePermission('manage_businesses'), async (req, res) => {
  try {
    const { page = 1, limit = 10, search, status, planId } = req.query;
    const offset = (Number(page) - 1) * Number(limit);

    let queryStr = `
      SELECT b.*, p.name as plan_name 
      FROM businesses b
      LEFT JOIN pricing_plans p ON b.plan_id = p.id
      WHERE 1=1
    `;
    const params: any[] = [];
    let paramCount = 1;

    if (search) {
      queryStr += ` AND (b.name ILIKE $${paramCount} OR b.email ILIKE $${paramCount})`;
      params.push(`%${search}%`);
      paramCount++;
    }

    if (status) {
      queryStr += ` AND b.subscription_status = $${paramCount}`;
      params.push(status);
      paramCount++;
    }

    if (planId) {
      queryStr += ` AND b.plan_id = $${paramCount}`;
      params.push(planId);
      paramCount++;
    }

    // Count query
    const countQuery = `SELECT COUNT(*) FROM (${queryStr}) as count_table`;
    const countRes = await query(countQuery, params);
    const total = parseInt(countRes.rows[0].count);

    queryStr += ` ORDER BY b.created_at DESC LIMIT $${paramCount} OFFSET $${paramCount + 1}`;
    params.push(limit, offset);

    const result = await query(queryStr, params);

    res.json({
      success: true,
      businesses: result.rows,
      pagination: {
        total,
        page: Number(page),
        limit: Number(limit),
        pages: Math.ceil(total / Number(limit)),
        totalPages: Math.ceil(total / Number(limit))
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, error: "Failed to fetch businesses" });
  }
});

/**
 * @swagger
 * /admin/businesses/{id}/team:
 *   get:
 *     summary: Get business team members
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *     responses:
 *       200:
 *         description: List of team members
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 team:
 *                   type: array
 *                   items:
 *                     type: object
 *       401:
 *         description: Unauthorized
 *       500:
 *         description: Server error
 */
protectedRouter.get("/businesses/:id/team", requirePermission('manage_businesses'), async (req, res) => {
  try {
    const { id } = req.params;
    const result = await query(`
      SELECT id, name, email, role, status, last_login, created_at
      FROM users
      WHERE business_id = $1
      ORDER BY created_at DESC
    `, [id]);
    res.json({ success: true, team: result.rows });
  } catch (error) {
    res.status(500).json({ success: false, error: "Failed to fetch team members" });
  }
});

// Admin Transactions View
/**
 * @swagger
 * /admin/transactions:
 *   get:
 *     summary: Get all transactions
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: page
 *         schema:
 *           type: integer
 *         description: Page number
 *       - in: query
 *         name: perPage
 *         schema:
 *           type: integer
 *         description: Items per page
 *       - in: query
 *         name: status
 *         schema:
 *           type: string
 *         description: Filter by transaction status
 *       - in: query
 *         name: businessId
 *         schema:
 *           type: string
 *         description: Filter by business ID
 *       - in: query
 *         name: startDate
 *         schema:
 *           type: string
 *           format: date
 *         description: Filter by start date (YYYY-MM-DD)
 *       - in: query
 *         name: endDate
 *         schema:
 *           type: string
 *           format: date
 *         description: Filter by end date (YYYY-MM-DD)
 *       - in: query
 *         name: reference
 *         schema:
 *           type: string
 *         description: Search by transaction reference
 *     responses:
 *       200:
 *         description: List of transactions with pagination
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 transactions:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       id:
 *                         type: string
 *                         format: uuid
 *                       amount:
 *                         type: number
 *                       currency:
 *                         type: string
 *                       status:
 *                         type: string
 *                       reference:
 *                         type: string
 *                       created_at:
 *                         type: string
 *                         format: date-time
 *                       business_name:
 *                         type: string
 *                       plan_name:
 *                         type: string
 *                 pagination:
 *                   type: object
 *                   properties:
 *                     total:
 *                       type: integer
 *                     page:
 *                       type: integer
 *                     perPage:
 *                       type: integer
 *                     totalPages:
 *                       type: integer
 */
protectedRouter.get("/transactions", requirePermission('view_dashboard'), async (req, res) => {
    try {
        const page = parseInt(req.query.page as string) || 1;
        const perPage = parseInt((req.query.perPage || req.query.limit) as string) || 50;
        const offset = (page - 1) * perPage;

        const startDate = req.query.startDate as string;
        const endDate = req.query.endDate as string;
        const reference = req.query.reference as string;
        const status = req.query.status as string;
        const businessId = req.query.businessId as string;
        // Additional filters the admin UI sends — silently ignored before,
        // which made the ledger look broken whenever a filter was used.
        const userId = req.query.userId as string;
        const direction = String(req.query.direction || req.query.type || "").toLowerCase();
        const transactionType = String(req.query.transactionType || req.query.transaction_type || "").trim();
        const currency = String(req.query.currency || "").trim().toUpperCase();
        const walletId = req.query.walletId as string;

        const params: any[] = [];
        const transactionFilters: string[] = [];
        const transferFilters: string[] = [];

        const addSharedFilter = (transactionCondition: string, transferCondition: string, value: any) => {
            params.push(value);
            const placeholder = `$${params.length}`;
            transactionFilters.push(transactionCondition.replace("?", placeholder));
            transferFilters.push(transferCondition.replace("?", placeholder));
        };

        if (businessId) {
            addSharedFilter("t.business_id = ?", "tq.business_id = ?", businessId);
        }

        if (startDate) {
            addSharedFilter("t.created_at >= ?", "tq.created_at >= ?", startDate);
        }

        if (endDate) {
            const endDateTime = new Date(endDate);
            endDateTime.setHours(23, 59, 59, 999);
            addSharedFilter("t.created_at <= ?", "tq.created_at <= ?", endDateTime.toISOString());
        }

        if (reference) {
            addSharedFilter("t.reference ILIKE ?", "tq.reference ILIKE ?", `%${reference}%`);
        }

        if (status && status !== 'all') {
            addSharedFilter("t.status = ?", "tq.status = ?", status);
        }

        if (userId) {
            addSharedFilter("t.user_id = ?", "tq.initiated_by = ?", userId);
        }

        if (direction === 'credit' || direction === 'debit') {
            addSharedFilter("t.direction = ?", "false", direction);
        }

        if (currency) {
            addSharedFilter("UPPER(t.currency) = ?", "UPPER(tq.currency) = ?", currency);
        }

        if (walletId) {
            addSharedFilter("t.wallet_id = ?", "tq.wallet_id = ?", walletId);
        }

        if (transactionType) {
            if (transactionType === 'transfer') {
                // Transfers live on the transfer_queue side only — exclude the
                // transactions side entirely (it mirrors them, already deduped).
                // NOTE: literal conditions (no bind placeholders).
                transactionFilters.push("false");
                transferFilters.push("true");
            } else {
                addSharedFilter("t.transaction_type = ?", "false", transactionType);
            }
        }

        const transactionWhere = transactionFilters.length
            ? `WHERE ${transactionFilters.join(" AND ")}`
            : "";

        // Base exclusions for the transactions side of the UNION:
        //  - transaction_type='platform' rows are the internal pool ledger —
        //    never user-facing transactions.
        //  - transaction_type='transfer' rows duplicate the transfer_queue
        //    side of this UNION (every transfer is queued; the txn row only
        //    mirrors its wallet debit), which made every transfer appear TWICE
        //    in the admin history.
        // Platform ledger rows can still be inspected on the Platform Wallet
        // page (/admin/wallet/history).
        const transactionBase =
            "t.transaction_type IS DISTINCT FROM 'platform' AND t.transaction_type IS DISTINCT FROM 'transfer'";
        const transactionsWhereFinal = transactionWhere
            ? `${transactionWhere} AND ${transactionBase}`
            : `WHERE ${transactionBase}`;
        const transferWhere = transferFilters.length ? `WHERE ${transferFilters.join(" AND ")}` : "";

        const transactionsQuery = `
            SELECT
                t.id,
                t.business_id,
                t.user_id,
                t.amount,
                t.currency,
                t.status,
                t.reference,
                t.type,
                t.description,
                t.transaction_type,
                t.wallet_id,
                t.direction,
                t.fee,
                t.payment_provider,
                t.created_at,
                t.updated_at,
                b.name as business_name,
                b.email as business_email,
                p.name as plan_name,
                'transaction' as source,
                NULL::varchar as recipient_account,
                NULL::varchar as recipient_bank,
                NULL::varchar as recipient_name,
                NULL::text as failure_reason
            FROM transactions t
            LEFT JOIN businesses b ON t.business_id = b.id
            LEFT JOIN pricing_plans p ON t.plan_id = p.id
            ${transactionsWhereFinal}
        `;

        const transfersQuery = `
            SELECT
                tq.id,
                tq.business_id,
                tq.initiated_by as user_id,
                tq.amount,
                tq.currency,
                tq.status,
                tq.reference,
                'debit' as type,
                tq.remark as description,
                'transfer' as transaction_type,
                tq.wallet_id,
                'debit' as direction,
                0::numeric as fee,
                tq.payment_provider,
                tq.created_at,
                tq.updated_at,
                b.name as business_name,
                b.email as business_email,
                NULL::varchar as plan_name,
                'transfer_queue' as source,
                tq.recipient_account,
                tq.recipient_bank,
                tq.recipient_name,
                tq.failure_reason
            FROM transfer_queue tq
            LEFT JOIN businesses b ON tq.business_id = b.id
            ${transferWhere}
        `;

        // Combine both queries with UNION ALL, sort, then paginate
        const limitParam = params.length + 1;
        const offsetParam = params.length + 2;
        const combinedQuery = `
            WITH combined AS (
                ${transactionsQuery}
                UNION ALL
                ${transfersQuery}
            )
            SELECT * FROM combined
            ORDER BY created_at DESC
            LIMIT $${limitParam} OFFSET $${offsetParam}
        `;
        const combinedParams = [...params, perPage, offset];

        // Single round trip: the window function counts the FULL filtered set
        // without re-running the UNION a second time.
        const result = await query(
            `WITH combined AS (
                ${transactionsQuery}
                UNION ALL
                ${transfersQuery}
            )
            SELECT *, COUNT(*) OVER() AS _total FROM combined
            ORDER BY created_at DESC
            LIMIT $${limitParam} OFFSET $${offsetParam}`,
            combinedParams,
        );
        let total = result.rows.length ? parseInt(result.rows[0]._total) : 0;
        if (!result.rows.length && offset === 0) {
            const countResult = await query(
                `WITH combined AS (${transactionsQuery} UNION ALL ${transfersQuery})
                 SELECT COUNT(*) as total FROM combined`,
                params,
            );
            total = parseInt(countResult.rows[0].total);
        }

        res.json({ 
            success: true, 
            transactions: result.rows,
            pagination: {
                total,
                page,
                perPage,
                totalPages: Math.ceil(total / perPage),
                pages: Math.ceil(total / perPage)
            }
        });

    } catch (error) {
        console.error("Admin transactions error:", error);
        res.status(500).json({ success: false, error: "Failed to fetch transactions" });
    }
});

// Pending Settlements
/**
 * @swagger
 * /admin/transactions/pending-settlement:
 *   get:
 *     summary: Get transactions requiring settlement
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: page
 *         schema:
 *           type: integer
 *           default: 1
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           default: 10
 *       - in: query
 *         name: search
 *         schema:
 *           type: string
 *       - in: query
 *         name: status
 *         schema:
 *           type: string
 *           enum: [all, pending, settled]
 *           default: pending
 *         description: Filter by settlement status
 *       - in: query
 *         name: startDate
 *         schema:
 *           type: string
 *           format: date
 *       - in: query
 *         name: endDate
 *         schema:
 *           type: string
 *           format: date
 *     responses:
 *       200:
 *         description: List of transactions with settlement info
 */
protectedRouter.get("/transactions/pending-settlement", requirePermission('view_dashboard'), async (req, res) => {
    try {
        const page = parseInt(req.query.page as string) || 1;
        const limit = parseInt(req.query.limit as string) || 50;
        const offset = (page - 1) * limit;

        const search = req.query.search as string;
        const status = (req.query.status as string)?.toLowerCase() || 'pending';
        const startDate = req.query.startDate as string;
        const endDate = req.query.endDate as string;

        const params: any[] = []; 
        let paramIndex = 1; 

        let whereClause = `WHERE 1=1`;

        // Status Filter
        if (status === 'pending') {
            whereClause += ` AND s.status = 'pending'`;
        } else if (status === 'settled') {
            whereClause += ` AND s.status = 'settled'`;
        }
        // If status === 'all', we don't add a status filter

        // Search Filter
        if (search) {
            whereClause += ` AND (t.reference ILIKE $${paramIndex} OR u.email ILIKE $${paramIndex} OR b.name ILIKE $${paramIndex})`;
            params.push(`%${search}%`);
            paramIndex++;
        }

        // Date Range Filter
        if (startDate) {
            whereClause += ` AND s.created_at >= $${paramIndex}`;
            params.push(startDate);
            paramIndex++;
        }

        if (endDate) {
            const endDateTime = new Date(endDate);
            endDateTime.setHours(23, 59, 59, 999);
            whereClause += ` AND s.created_at <= $${paramIndex}`;
            params.push(endDateTime.toISOString());
            paramIndex++;
        }

        // Count Query
        const countQueryText = `
            SELECT COUNT(*) 
            FROM settlements s
            JOIN transactions t ON s.transaction_id = t.id
            LEFT JOIN users u ON t.user_id = u.id 
            LEFT JOIN businesses b ON t.business_id = b.id 
            ${whereClause}
        `;
        
        const countRes = await query(countQueryText, params);
        const total = parseInt(countRes.rows[0].count);

        // Data Query
        const queryText = `
            SELECT 
                t.*, 
                s.status as settlement_status,
                s.id as settlement_id,
                s.created_at as settlement_date,
                u.email as user_email, 
                u.name as user_name,
                b.name as business_name 
            FROM settlements s
            JOIN transactions t ON s.transaction_id = t.id
            LEFT JOIN users u ON t.user_id = u.id 
            LEFT JOIN businesses b ON t.business_id = b.id 
            ${whereClause}
            ORDER BY s.created_at DESC
            LIMIT $${paramIndex} OFFSET $${paramIndex + 1}
        `;

        params.push(limit, offset);

        const result = await query(queryText, params);

        res.json({
            success: true,
            transactions: result.rows,
            pagination: {
                total,
                page,
                limit,
                totalPages: Math.ceil(total / limit),
                pages: Math.ceil(total / limit)
            }
        });

    } catch (error) {
        console.error("Get Pending Settlements Error:", error);
        res.status(500).json({ success: false, error: "Failed to fetch pending settlements" });
    }
});

// Manual Settlement
/**
 * @swagger
 * /admin/transactions/settle:
 *   post:
 *     summary: Manually settle a transaction
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - reference
 *             properties:
 *               reference:
 *                 type: string
 *     responses:
 *       200:
 *         description: Transaction settled
 */
protectedRouter.post("/transactions/settle", requirePermission('manage_businesses'), async (req, res) => {
    const client = await pool.connect();
    try {
        const { reference, force, reason, confirm_real_payment } = req.body;

        if (!reference) {
            client.release();
            return res.status(400).json({ success: false, error: "Reference is required" });
        }
        if (!reason || String(reason).trim().length < 4) {
            client.release();
            // Required so the ledger history reflects WHY a settlement happened
            // (the ₦50M phantom balance on a QA account had no such trail).
            return res.status(400).json({ success: false, error: "A settlement reason (min 4 chars) is required — it is written to the ledger for audit" });
        }

        // 1. Fetch Transaction
        const txRes = await query(`SELECT * FROM transactions WHERE reference = $1`, [reference]);
        if (txRes.rows.length === 0) {
            client.release();
            return res.status(404).json({ success: false, error: "Transaction not found" });
        }
        const transaction = txRes.rows[0];

        // 1b. PHANTOM-CREDIT GUARD — pending 'invoice' rows are written BEFORE
        // any real payment arrives (the payer may never complete checkout).
        // Settling one without a real payment created ₦50M out of thin air on
        // production. Require the admin to explicitly confirm a real payment
        // (or use force) before such a row may be settled.
        if (transaction.transaction_type === 'invoice' && transaction.status === 'pending' && !force && !confirm_real_payment) {
            client.release();
            return res.status(409).json({
                success: false,
                error: "This is a PENDING invoice credit — no webhook has confirmed a real payment. Pass confirm_real_payment: true only after verifying the money actually arrived, or use force.",
            });
        }

        // 2. Check/Create Settlement Record
        let settlementRes = await query(`SELECT * FROM settlements WHERE transaction_id = $1`, [transaction.id]);
        let settlement = settlementRes.rows[0];

        if (!settlement) {
             // Create default pending settlement
             const sRes = await query(`
                INSERT INTO settlements (transaction_id, business_id, user_id, amount, status)
                VALUES ($1, $2, $3, $4, 'pending')
                RETURNING *
             `, [transaction.id, transaction.business_id, transaction.user_id, transaction.amount]);
             settlement = sRes.rows[0];
        }

        if (settlement.status === 'settled' && !force) {
             client.release();
             return res.status(400).json({ success: false, error: "Transaction already settled. Use force to override." });
        }

        // 3. Resolve Wallet ID if missing
        let userWalletId = transaction.wallet_id;
        if (!userWalletId && transaction.user_id) {
             const wRes = await query(`SELECT id FROM wallets WHERE user_id = $1`, [transaction.user_id]);
             if (wRes.rows.length > 0) {
                  userWalletId = wRes.rows[0].id;
             }
        }

        if (!userWalletId) {
             client.release();
             return res.status(400).json({ success: false, error: "User wallet not found for this transaction" });
        }

        // 4. Atomic Settlement Execution
        await client.query('BEGIN');

        // Platform wallet — resolve deterministically for the transaction's
        // currency (multiple internal wallets exist; rows[0] used to pick an
        // arbitrary one and could debit a wallet unrelated to this currency).
        const txCurrency = (transaction.currency || 'NGN').toUpperCase();
        const platformWalletRes = await client.query(
            `SELECT id, balance FROM wallets
              WHERE business_id IS NULL AND user_id IS NULL
              ORDER BY (UPPER(currency) = $1) DESC, created_at ASC
              LIMIT 1`,
            [txCurrency]
        );
        let platformWalletId;
        let platformBalance = 0;
        if (platformWalletRes.rows.length === 0) {
             const newWallet = await client.query(`INSERT INTO wallets (status, currency) VALUES ('active', $1) RETURNING id, balance`, [txCurrency]);
             platformWalletId = newWallet.rows[0].id;
        } else {
             platformWalletId = platformWalletRes.rows[0].id;
             platformBalance = Number(platformWalletRes.rows[0].balance || 0);
        }

        // 4b. PLATFORM FUNDS GUARD — the platform wallet is the pool that
        // funds manual settlements. Crediting a user more than the pool holds
        // creates unbacked money (the pool went to −₦50.5M this way). Block
        // unless the admin explicitly forces it with a recorded reason.
        if (Number(transaction.amount) > platformBalance && !force) {
            await client.query('ROLLBACK');
            client.release();
            return res.status(409).json({
                success: false,
                error: `Platform pool has insufficient funds: balance ${txCurrency} ${platformBalance.toLocaleString()} < amount ${txCurrency} ${Number(transaction.amount).toLocaleString()}. Settling would create unbacked money. Verify a real payment, fund the pool, or pass force: true (recorded in the audit log).`,
            });
        }

        // Check if Platform was already debited for this specific transaction
        const platTxCheck = await client.query(
            `SELECT id FROM transactions WHERE reference = $1 AND wallet_id = $2 AND type = 'debit'`,
            [`${reference}-PLATFORM`, platformWalletId]
        );
        const platformDebited = platTxCheck.rows.length > 0;

        let creditUser = false;
        let debitPlatform = false;
        let settlementNote = `Manual Settlement — ${String(reason).trim().slice(0, 200)}`;

        if (platformDebited) {
             // Platform already debited. Likely partial failure where User wasn't credited.
             // We MUST credit user to fix the state.
             creditUser = true;
             settlementNote += " (Fix: User Credit Only)";

             // Safety check: If transaction was success, maybe user WAS credited?
             // But if admin is running this, we assume they verified user wasn't credited.
             // If 'force' is not used, we warn if it looks suspicious.
             if (transaction.status === 'success' && !force) {
                  await client.query('ROLLBACK');
                  client.release();
                  return res.status(400).json({ success: false, error: "Transaction marked success & Platform debited. Potentially already settled. Use 'force' to credit user anyway." });
             }
        } else {
             // Platform NOT debited.
             debitPlatform = true;

             if (transaction.status === 'success') {
                  // Transaction is success, but Platform not debited.
                  // This implies User was credited (normal flow) but Platform debit failed or wasn't done.
                  // So we only debit platform.
                  creditUser = false;
                  settlementNote += " (Fix: Platform Debit Only)";

                  if (force) {
                       creditUser = true; // Force credit user too
                       settlementNote += " + Force Credit";
                  }
             } else {
                  // Transaction is pending/failed. Full settlement needed.
                  creditUser = true;
                  settlementNote += " (Full)";
                  if (force) settlementNote += " + Force (platform funds guard bypassed)";
             }
        }

        // Execute Actions
        if (creditUser) {
             const creditRes = await client.query(
                `UPDATE wallets SET balance = balance + $1, updated_at = NOW() WHERE id = $2`,
                [transaction.amount, userWalletId]
             );
             if (creditRes.rowCount === 0) {
                  throw new Error(`User wallet ${userWalletId} update failed (row count 0)`);
             }
        }

        if (debitPlatform) {
             await client.query(
                `UPDATE wallets SET balance = balance - $1, updated_at = NOW() WHERE id = $2`,
                [transaction.amount, platformWalletId]
             );
             
             await client.query(
                `INSERT INTO transactions
                (amount, currency, status, reference, type, description, transaction_type, wallet_id, direction)
                VALUES ($1, $2, 'success', $3, 'debit', $4, 'platform', $5, 'debit')`,
                [transaction.amount, transaction.currency || 'NGN', `${reference}-PLATFORM`, `Platform Wallet Debit for ${reference}`, platformWalletId]
            );
        }

        // Update Transaction Status
        await client.query(
            `UPDATE transactions SET status = 'success', description = description || $1, updated_at = NOW() WHERE id = $2`,
            [` - ${settlementNote}`, transaction.id]
        );

        // Update Settlement Status
        await client.query(
            `UPDATE settlements SET status = 'settled', updated_at = NOW() WHERE id = $1`,
            [settlement.id]
        );

        await client.query('COMMIT');
        client.release();

        // AUDIT — every manual settlement is written to the audit trail with
        // the admin identity, the reason and whether the funds guard was
        // bypassed, so the ledger history always explains why money moved.
        logAuditEvent({
            userId: (req as any).admin?.id || null,
            action: "transaction.manual_settle",
            entityType: "transaction",
            entityId: transaction.id,
            oldValues: { status: transaction.status, platform_balance_before: platformBalance },
            newValues: { reference, amount: transaction.amount, currency: txCurrency, note: settlementNote, forced: !!force },
        }).catch(() => {});

        res.json({
            success: true,
            message: "Transaction settled successfully",
            details: settlementNote
        });

    } catch (error: any) {
        if (client) {
            await client.query('ROLLBACK');
            client.release();
        }
        console.error("Manual Settlement Error:", error);
        res.status(500).json({ success: false, error: error.message || "Failed to settle transaction" });
    }
});

/**
 * @swagger
 * /admin/businesses/{id}/status:
 *   put:
 *     summary: Update business status
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - status
 *             properties:
 *               status:
 *                 type: string
 *     responses:
 *       200:
 *         description: Status updated
 */
protectedRouter.put("/businesses/:id/status", requirePermission('manage_businesses'), async (req, res) => {
  try {
    const { id } = req.params;
    const { status } = req.body; // 'active', 'inactive'
    await query(`UPDATE businesses SET subscription_status = $1 WHERE id = $2`, [status, id]);
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ success: false, error: "Failed to update business status" });
  }
});

// Plan Features (Permissions)
/**
 * @swagger
 * /admin/features:
 *   get:
 *     summary: Get all available plan features/permissions
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: List of available features
 */
protectedRouter.get("/features", requirePermission('manage_plans'), async (req, res) => {
  res.json({ success: true, features: AVAILABLE_PERMISSIONS });
});

// RBAC: Permissions Management
/**
 * @swagger
 * /admin/permissions:
 *   get:
 *     summary: Get all available permissions
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: List of permissions
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 permissions:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       id:
 *                         type: string
 *                         format: uuid
 *                       slug:
 *                         type: string
 *                       name:
 *                         type: string
 *                       description:
 *                         type: string
 */
protectedRouter.get("/permissions", requirePermission('manage_roles'), async (req, res) => {
  try {
    const result = await query(`SELECT * FROM admin_permissions ORDER BY name ASC`);
    res.json({ success: true, permissions: result.rows });
  } catch (error) {
    res.status(500).json({ success: false, error: "Failed to fetch permissions" });
  }
});

// RBAC: Roles Management
/**
 * @swagger
 * /admin/roles:
 *   get:
 *     summary: Get all admin roles
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: List of roles with permissions
 */
protectedRouter.get("/roles", requirePermission('manage_roles'), async (req, res) => {
  try {
    // Get roles with their permission slugs
    const result = await query(`
      SELECT r.*, 
             COALESCE(array_agg(p.slug) FILTER (WHERE p.slug IS NOT NULL), '{}') as permissions
      FROM admin_roles r
      LEFT JOIN admin_role_permissions arp ON r.id = arp.role_id
      LEFT JOIN admin_permissions p ON arp.permission_id = p.id
      GROUP BY r.id
      ORDER BY r.name ASC
    `);
    res.json({ success: true, roles: result.rows });
  } catch (error) {
    res.status(500).json({ success: false, error: "Failed to fetch roles" });
  }
});

/**
 * @swagger
 * /admin/roles:
 *   post:
 *     summary: Create a new admin role
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - name
 *             properties:
 *               name:
 *                 type: string
 *               description:
 *                 type: string
 *               permissions:
 *                 type: array
 *                 items:
 *                   type: string
 *                 description: Array of permission slugs
 *     responses:
 *       200:
 *         description: Role created
 */
protectedRouter.post("/roles", requirePermission('manage_roles'), async (req, res) => {
  try {
    const { name, description, permissions } = req.body; // permissions is array of slugs

    // Start transaction (simple version without explicit BEGIN/COMMIT for now, but careful order)
    // 1. Create Role
    const roleRes = await query(
      `INSERT INTO admin_roles (name, description) VALUES ($1, $2) RETURNING id`,
      [name, description]
    );
    const roleId = roleRes.rows[0].id;

    // 2. Map Permissions
    if (permissions && Array.isArray(permissions) && permissions.length > 0) {
      // Get IDs for these slugs
      // This assumes frontend sends slugs. Alternatively frontend can send IDs.
      // Let's assume slugs as they are more readable in API.
      const permIdsRes = await query(`SELECT id FROM admin_permissions WHERE slug = ANY($1)`, [permissions]);
      
      for (const row of permIdsRes.rows) {
        await query(
          `INSERT INTO admin_role_permissions (role_id, permission_id) VALUES ($1, $2)`,
          [roleId, row.id]
        );
      }
    }

    res.json({ success: true, roleId });
  } catch (error) {
    console.error("Create role error:", error);
    res.status(500).json({ success: false, error: "Failed to create role" });
  }
});

/**
 * @swagger
 * /admin/roles/{id}:
 *   put:
 *     summary: Update an admin role
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               name:
 *                 type: string
 *               description:
 *                 type: string
 *               permissions:
 *                 type: array
 *                 items:
 *                   type: string
 *     responses:
 *       200:
 *         description: Role updated
 */
protectedRouter.put("/roles/:id", requirePermission('manage_roles'), async (req, res) => {
  try {
    const { id } = req.params;
    const { name, description, permissions } = req.body;

    // Check if super admin
    const check = await query(`SELECT is_super_admin FROM admin_roles WHERE id = $1`, [id]);
    if (check.rows.length > 0 && check.rows[0].is_super_admin) {
       return res.status(403).json({ success: false, error: "Cannot modify Super Admin role" });
    }

    await query(
      `UPDATE admin_roles SET name = $1, description = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $3`,
      [name, description, id]
    );

    // Update permissions: Delete old, Insert new
    await query(`DELETE FROM admin_role_permissions WHERE role_id = $1`, [id]);

    if (permissions && Array.isArray(permissions) && permissions.length > 0) {
      const permIdsRes = await query(`SELECT id FROM admin_permissions WHERE slug = ANY($1)`, [permissions]);
      for (const row of permIdsRes.rows) {
        await query(
          `INSERT INTO admin_role_permissions (role_id, permission_id) VALUES ($1, $2)`,
          [id, row.id]
        );
      }
    }

    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ success: false, error: "Failed to update role" });
  }
});

/**
 * @swagger
 * /admin/roles/{id}:
 *   delete:
 *     summary: Delete an admin role
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *     responses:
 *       200:
 *         description: Role deleted
 */
protectedRouter.delete("/roles/:id", requirePermission('manage_roles'), async (req, res) => {
  try {
    const { id } = req.params;
    
    // Check if super admin
    const check = await query(`SELECT is_super_admin FROM admin_roles WHERE id = $1`, [id]);
    if (check.rows.length > 0 && check.rows[0].is_super_admin) {
       return res.status(403).json({ success: false, error: "Cannot delete Super Admin role" });
    }

    // Check if assigned to any user
    const userCheck = await query(`SELECT COUNT(*) FROM platform_admins WHERE role_id = $1`, [id]);
    if (parseInt(userCheck.rows[0].count) > 0) {
      return res.status(400).json({ success: false, error: "Cannot delete role assigned to users" });
    }

    await query(`DELETE FROM admin_roles WHERE id = $1`, [id]);
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ success: false, error: "Failed to delete role" });
  }
});

// RBAC: Admin Users Management
/**
 * @swagger
 * /admin/users:
 *   get:
 *     summary: Get all admin users
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: List of admin users
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 admins:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       id:
 *                         type: string
 *                         format: uuid
 *                       name:
 *                         type: string
 *                       email:
 *                         type: string
 *                       status:
 *                         type: string
 *                       role_name:
 *                         type: string
 *                       role_id:
 *                         type: string
 *                         format: uuid
 *                       created_at:
 *                         type: string
 *                         format: date-time
 */
protectedRouter.get("/users", requirePermission('manage_admins'), async (req, res) => {
  try {
    const result = await query(`
      SELECT a.id, a.name, a.email, a.status, a.created_at, r.name as role_name, r.id as role_id
      FROM platform_admins a
      LEFT JOIN admin_roles r ON a.role_id = r.id
      ORDER BY a.created_at DESC
    `);
    res.json({ success: true, admins: result.rows });
  } catch (error) {
    res.status(500).json({ success: false, error: "Failed to fetch admins" });
  }
});

/**
 * @swagger
 * /admin/users/invite:
 *   post:
 *     summary: Invite a new admin user
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - name
 *               - email
 *               - roleId
 *             properties:
 *               name:
 *                 type: string
 *               email:
 *                 type: string
 *                 format: email
 *               roleId:
 *                 type: string
 *                 format: uuid
 *     responses:
 *       200:
 *         description: Admin invited successfully
 */
protectedRouter.post("/users/invite", requirePermission('manage_admins'), async (req, res) => {
  try {
    const { name, email, roleId } = req.body;

    // Check if exists
    const check = await query(`SELECT id FROM platform_admins WHERE email = $1`, [email]);
    if (check.rows.length > 0) {
      return res.status(400).json({ success: false, error: "Admin with this email already exists" });
    }

    // Create temp password — CSPRNG, 12 chars (VAPT MF-011/006: the old
    // Math.random 8-char password was both predictable and weak).
    const tempPassword = crypto.randomBytes(16).toString("base64url").slice(0, 12) + "7A";
    // hashPassword is async — the missing `await` previously persisted "{}"
    // as password_hash, making the generated temp password unusable.
    const hashed = await hashPassword(tempPassword);

    await query(
      `INSERT INTO platform_admins (name, email, password_hash, role_id, status) VALUES ($1, $2, $3, $4, 'pending_invite')`,
      [name, email, hashed, roleId]
    );

    // Send email
    let baseUrl = process.env.ADMIN_URL || process.env.CLIENT_URL || process.env.APP_BASE_URL || process.env.APP_URL;

    // If no env var, try to infer from request origin (useful for dev/ngrok)
    if (!baseUrl && req.get('origin')) {
      baseUrl = req.get('origin');
    }

    if (!baseUrl) {
      throw new Error('ADMIN_URL or CLIENT_URL environment variable is not set and no origin header available');
    }

    const loginLink = baseUrl.includes('/login') ? baseUrl : `${baseUrl}/login`;
    const emailHtml = generateAdminInviteEmailHtml(name, email, tempPassword, loginLink);

    // Email is best-effort: the admin record is already created, so an
    // SMTP/Brevo outage must NOT fail the invitation. The caller can resend
    // or share the temp password through a secure channel.
    let emailSent = false;
    try {
      emailSent = await sendEmail(
        email,
        name,
        "Admin Access Invitation",
        emailHtml
      );
    } catch (emailError) {
      console.error("Admin invite email threw an error:", emailError);
    }
    if (!emailSent) {
      console.error(`Failed to send admin invite email to ${email}`);
    }

    res.json({
      success: true,
      emailSent,
      message: emailSent
        ? "Admin invited"
        : "Admin created, but the invitation email could not be delivered. Share the credentials manually or resend later.",
    });
  } catch (error) {
    console.error("Invite admin error:", error);
    res.status(500).json({ success: false, error: "Failed to invite admin" });
  }
});

/**
 * @swagger
 * /admin/users/{id}:
 *   put:
 *     summary: Update an admin user's role
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - roleId
 *             properties:
 *               roleId:
 *                 type: string
 *                 format: uuid
 *     responses:
 *       200:
 *         description: Admin updated
 */
protectedRouter.put("/users/:id", requirePermission('manage_admins'), async (req, res) => {
  try {
    const { id } = req.params;
    const { roleId } = req.body;

    // Prevent modifying Super Admin user if not Super Admin? 
    // Generally, only Super Admins have 'manage_admins' permission usually, or we can enforce that.
    
    // Check target user
    const targetUser = await query(`SELECT email FROM platform_admins WHERE id = $1`, [id]);
    if (targetUser.rows.length > 0 && targetUser.rows[0].email === 'admin@quantigrate.com') {
        // Protect the main super admin
        return res.status(403).json({ success: false, error: "Cannot modify root Super Admin" });
    }

    await query(`UPDATE platform_admins SET role_id = $1 WHERE id = $2`, [roleId, id]);
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ success: false, error: "Failed to update admin" });
  }
});

/**
 * @swagger
 * /admin/users/{id}/status:
 *   put:
 *     summary: Update an admin user's status
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - status
 *             properties:
 *               status:
 *                 type: string
 *                 enum: [active, inactive, pending_invite]
 *     responses:
 *       200:
 *         description: Admin status updated
 */
protectedRouter.put("/users/:id/status", requirePermission('manage_admins'), async (req, res) => {
  try {
    const { id } = req.params;
    const { status } = req.body;

    // Validate status
    if (!['active', 'inactive', 'pending_invite'].includes(status)) {
        return res.status(400).json({ success: false, error: "Invalid status" });
    }

    // Protect root super admin
    const targetUser = await query(`SELECT email FROM platform_admins WHERE id = $1`, [id]);
    if (targetUser.rows.length > 0 && targetUser.rows[0].email === 'admin@quantigrate.com') {
        return res.status(403).json({ success: false, error: "Cannot modify root Super Admin status" });
    }

    await query(`UPDATE platform_admins SET status = $1 WHERE id = $2`, [status, id]);
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ success: false, error: "Failed to update admin status" });
  }
});

/**
 * @swagger
 * /admin/users/{id}:
 *   delete:
 *     summary: Delete an admin user
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *     responses:
 *       200:
 *         description: Admin deleted
 */
protectedRouter.delete("/users/:id", requirePermission('manage_admins'), async (req, res) => {
  try {
    const { id } = req.params;
    const adminReq = req as AuthenticatedAdminRequest;
    
    // Protect root super admin
    const targetUser = await query(`SELECT email FROM platform_admins WHERE id = $1`, [id]);
    if (targetUser.rows.length > 0 && targetUser.rows[0].email === 'admin@quantigrate.com') {
        return res.status(403).json({ success: false, error: "Cannot delete root Super Admin" });
    }

    // Prevent deleting self
    if (adminReq.admin?.adminId === id) {
        return res.status(400).json({ success: false, error: "Cannot delete yourself" });
    }

    await query(`DELETE FROM platform_admins WHERE id = $1`, [id]);
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ success: false, error: "Failed to delete admin" });
  }
});

// System Settings
/**
 * @swagger
 * /admin/settings/card-verification-amount:
 *   get:
 *     summary: Get card verification amount
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Card verification amount
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 amount:
 *                   type: integer
 */
protectedRouter.get("/settings/card-verification-amount", async (req, res) => {
    try {
        const result = await query(`SELECT value FROM system_settings WHERE key = 'card_verification_amount'`);
        const amount = result.rows.length > 0 ? parseInt(result.rows[0].value) : 100;
        res.json({ success: true, amount });
    } catch (error) {
        console.error("Error fetching card verification amount:", error);
        res.status(500).json({ success: false, error: "Failed to fetch settings" });
    }
});

/**
 * @swagger
 * /admin/settings/card-verification-amount:
 *   put:
 *     summary: Update card verification amount
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - amount
 *             properties:
 *               amount:
 *                 type: integer
 *     responses:
 *       200:
 *         description: Settings updated
 */
protectedRouter.put("/settings/card-verification-amount", async (req, res) => {
    try {
        const { amount } = req.body;
        if (!amount || isNaN(amount) || amount < 50) {
            return res.status(400).json({ success: false, error: "Invalid amount. Minimum is 50." });
        }
        
        await query(
            `INSERT INTO system_settings (key, value, description) 
             VALUES ('card_verification_amount', $1, 'Amount charged for card verification in Naira')
             ON CONFLICT (key) DO UPDATE SET value = $1, updated_at = CURRENT_TIMESTAMP`,
            [amount.toString()]
        );
        
        res.json({ success: true, message: "Card verification amount updated" });
    } catch (error) {
        console.error("Error updating card verification amount:", error);
        res.status(500).json({ success: false, error: "Failed to update settings" });
    }
});

// ---------------------------------------------------------------------------
// Refer & Earn — admin configuration + referred users ledger
// ---------------------------------------------------------------------------

/**
 * @swagger
 * /admin/referral-config:
 *   get:
 *     summary: Get referral bonus configuration
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 */
protectedRouter.get("/referral-config", requirePermission('manage_settings'), async (req, res) => {
    try {
        const config = await getReferralConfig();
        const updated = await query(
            `SELECT key, value, updated_at FROM system_settings WHERE key LIKE 'referral_bonus_%'`
        );
        let userBonuses: any[] = [];
        try {
            const rows = await query(
                `SELECT rb.user_id as "userId", rb.amount, rb.currency, rb.updated_at as "updatedAt",
                        u.name, u.email, u.referral_code as "referralCode"
                 FROM referral_user_bonuses rb
                 JOIN users u ON u.id = rb.user_id
                 ORDER BY rb.updated_at DESC`
            );
            userBonuses = rows.rows.map((r: any) => ({
                userId: r.userId,
                name: r.name,
                email: r.email,
                referralCode: r.referralCode,
                amount: Number(r.amount),
                currency: r.currency,
                updatedAt: r.updatedAt,
            }));
        } catch (tblErr: any) {
            // Pre-migration DBs may not have the table yet — boot migration creates it.
            console.warn("referral_user_bonuses read skipped:", tblErr?.message);
        }
        res.json({ success: true, config, settings: updated.rows, userBonuses });
    } catch (error) {
        console.error("Error fetching referral config:", error);
        res.status(500).json({ success: false, error: "Failed to fetch referral configuration" });
    }
});

/**
 * @swagger
 * /admin/referral-config:
 *   put:
 *     summary: Update referral bonus configuration
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               enabled:
 *                 type: boolean
 *               amount:
 *                 type: number
 *               currency:
 *                 type: string
 */
protectedRouter.put("/referral-config", requirePermission('manage_settings'), async (req, res) => {
    try {
        const { enabled, amount, currency } = req.body || {};

        if (typeof enabled === "boolean") {
            await setSetting("referral_bonus_enabled", enabled ? "true" : "false", "Refer & Earn master switch (true/false)");
        }
        if (amount !== undefined) {
            const parsed = Number(amount);
            if (!Number.isFinite(parsed) || parsed < 0) {
                return res.status(400).json({ success: false, error: "Invalid referral bonus amount" });
            }
            await setSetting(
                "referral_bonus_amount",
                parsed.toString(),
                "Referral bonus credited to the referrer wallet when a referred business subscribes",
            );
        }
        if (currency !== undefined) {
            const cur = String(currency).toUpperCase().trim();
            if (!/^[A-Z]{3}$/.test(cur)) {
                return res.status(400).json({ success: false, error: "Currency must be a 3-letter ISO code (e.g. NGN, USD)" });
            }
            await setSetting("referral_bonus_currency", cur, "Currency of the referral bonus");
        }

        const config = await getReferralConfig();
        res.json({ success: true, message: "Referral configuration updated", config });
    } catch (error) {
        console.error("Error updating referral config:", error);
        res.status(500).json({ success: false, error: "Failed to update referral configuration" });
    }
});

/**
 * @swagger
 * /admin/referral-user-bonuses/search:
 *   get:
 *     summary: Search users (name/email/referral code) for the per-user bonus picker
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: q
 *         required: true
 *         schema:
 *           type: string
 */
protectedRouter.get("/referral-user-bonuses/search", requirePermission('manage_settings'), async (req, res) => {
    try {
        const q = String((req.query.q as string) || "").trim();
        if (q.length < 2) {
            return res.json({ success: true, users: [] });
        }
        const like = `%${q.replace(/[%_]/g, (m) => `\\${m}`)}%`;
        const rows = await query(
            `SELECT id, name, email, referral_code as "referralCode", status
             FROM users
             WHERE (name ILIKE $1 OR email ILIKE $1 OR UPPER(referral_code) = UPPER($2))
               AND status != 'banned'
             ORDER BY created_at DESC
             LIMIT 10`,
            [like, q.trim()],
        );
        res.json({ success: true, users: rows.rows });
    } catch (error) {
        console.error("Error searching users for referral bonus:", error);
        res.status(500).json({ success: false, error: "Failed to search users" });
    }
});

/**
 * @swagger
 * /admin/referral-user-bonuses:
 *   get:
 *     summary: List per-user referral bonus overrides
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 */
protectedRouter.get("/referral-user-bonuses", requirePermission('manage_settings'), async (req, res) => {
    try {
        const rows = await query(
            `SELECT rb.user_id as "userId", rb.amount, rb.currency, rb.updated_at as "updatedAt",
                    u.name, u.email, u.referral_code as "referralCode"
             FROM referral_user_bonuses rb
             JOIN users u ON u.id = rb.user_id
             ORDER BY rb.updated_at DESC`
        );
        const userBonuses = rows.rows.map((r: any) => ({
            userId: r.userId,
            name: r.name,
            email: r.email,
            referralCode: r.referralCode,
            amount: Number(r.amount),
            currency: r.currency,
            updatedAt: r.updatedAt,
        }));
        res.json({ success: true, userBonuses });
    } catch (error) {
        console.error("Error listing referral user bonuses:", error);
        res.status(500).json({ success: false, error: "Failed to load referral user bonuses" });
    }
});

/**
 * @swagger
 * /admin/referral-user-bonuses/{userId}:
 *   put:
 *     summary: Set (or update) a per-user referral bonus override
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: userId
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [amount]
 *             properties:
 *               amount:
 *                 type: number
 *               currency:
 *                 type: string
 */
protectedRouter.put("/referral-user-bonuses/:userId", requirePermission('manage_settings'), async (req, res) => {
    try {
        const userId = String(req.params.userId || "");
        const { amount, currency } = req.body || {};

        if (!userId || !/^[0-9a-fA-F-]{36}$/.test(userId)) {
            return res.status(400).json({ success: false, error: "Invalid user id" });
        }
        const parsed = Number(amount);
        if (!Number.isFinite(parsed) || parsed <= 0) {
            return res.status(400).json({ success: false, error: "Bonus amount must be a positive number" });
        }
        const userRes = await query(`SELECT id, name, email FROM users WHERE id = $1 LIMIT 1`, [userId]);
        if (userRes.rows.length === 0) {
            return res.status(404).json({ success: false, error: "User not found" });
        }

        let cur: string;
        if (currency !== undefined) {
            cur = String(currency).toUpperCase().trim();
            if (!/^[A-Z]{3}$/.test(cur)) {
                return res.status(400).json({ success: false, error: "Currency must be a 3-letter ISO code (e.g. NGN, USD)" });
            }
        } else {
            const globalCfg = await getReferralConfig();
            cur = globalCfg.currency;
        }

        await query(
            `INSERT INTO referral_user_bonuses (user_id, amount, currency, updated_by, updated_at)
             VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP)
             ON CONFLICT (user_id) DO UPDATE
               SET amount = EXCLUDED.amount,
                   currency = EXCLUDED.currency,
                   updated_by = EXCLUDED.updated_by,
                   updated_at = CURRENT_TIMESTAMP`,
            [userId, parsed.toFixed(2), cur, (req as any).user?.userId || null],
        );

        console.log(`Referral per-user bonus set: ${cur} ${parsed.toFixed(2)} for user ${userId} by admin ${(req as any).user?.userId}`);
        res.json({
            success: true,
            message: `Per-user referral bonus set to ${cur} ${parsed.toLocaleString()}`,
            user: { userId, name: userRes.rows[0].name, email: userRes.rows[0].email },
            bonus: { amount: parsed, currency: cur },
        });
    } catch (error) {
        console.error("Error setting referral user bonus:", error);
        res.status(500).json({ success: false, error: "Failed to set referral user bonus" });
    }
});

/**
 * @swagger
 * /admin/referral-user-bonuses/{userId}:
 *   delete:
 *     summary: Remove a per-user referral bonus override (falls back to the global bonus)
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: userId
 *         required: true
 *         schema:
 *           type: string
 */
protectedRouter.delete("/referral-user-bonuses/:userId", requirePermission('manage_settings'), async (req, res) => {
    try {
        const userId = String(req.params.userId || "");
        if (!userId || !/^[0-9a-fA-F-]{36}$/.test(userId)) {
            return res.status(400).json({ success: false, error: "Invalid user id" });
        }
        const del = await query(`DELETE FROM referral_user_bonuses WHERE user_id = $1`, [userId]);
        res.json({
            success: true,
            message: (del.rowCount || 0) > 0
                ? "Per-user bonus removed — global bonus applies again"
                : "No override existed for this user",
        });
    } catch (error) {
        console.error("Error removing referral user bonus:", error);
        res.status(500).json({ success: false, error: "Failed to remove referral user bonus" });
    }
});

/**
 * @swagger
 * /admin/referrals:
 *   get:
 *     summary: All referred users with referrer, plan and bonus disbursement status
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: page
 *         schema: { type: integer }
 *       - in: query
 *         name: limit
 *         schema: { type: integer }
 *       - in: query
 *         name: search
 *         schema: { type: string }
 *       - in: query
 *         name: status
 *         schema: { type: string, enum: [all, paid, subscribed, pending] }
 */
protectedRouter.get("/referrals", requirePermission('view_businesses'), async (req, res) => {
    try {
        const page = Math.max(1, parseInt(req.query.page as string) || 1);
        const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string) || 25));
        const offset = (page - 1) * limit;
        const search = ((req.query.search as string) || "").trim();
        const statusFilter = ((req.query.status as string) || "all").toLowerCase();

        // Base rows: every user that has a referrer, with referrer + business +
        // bonus + subscription context. Status computed in SQL so pagination
        // and filtering stay consistent.
        const conditions: string[] = [`ru.referred_by IS NOT NULL`];
        const params: any[] = [];
        if (search) {
            params.push(`%${search}%`);
            const idx = params.length;
            conditions.push(`(ru.name ILIKE $${idx} OR ru.email ILIKE $${idx} OR rr.name ILIKE $${idx} OR rr.email ILIKE $${idx} OR bz.name ILIKE $${idx})`);
        }
        if (statusFilter === "paid") {
            conditions.push(`rb.id IS NOT NULL`);
        } else if (statusFilter === "subscribed") {
            conditions.push(`rb.id IS NULL AND (SELECT COUNT(*) FROM transactions t WHERE t.business_id = bz.id AND t.transaction_type = 'subscription' AND t.status = 'success') > 0`);
        } else if (statusFilter === "pending") {
            conditions.push(`rb.id IS NULL AND (SELECT COUNT(*) FROM transactions t WHERE t.business_id = bz.id AND t.transaction_type = 'subscription' AND t.status = 'success') = 0`);
        }
        const where = conditions.join(" AND ");

        const countRes = await query(
            `SELECT COUNT(*)::int AS total
             FROM users ru
             JOIN users rr ON rr.id = ru.referred_by
             LEFT JOIN LATERAL (
               SELECT id, name FROM businesses WHERE owner_id = ru.id ORDER BY created_at LIMIT 1
             ) bz ON TRUE
             LEFT JOIN referral_bonuses rb ON rb.referred_user_id = ru.id
             WHERE ${where}`,
            params,
        );
        const total = countRes.rows[0]?.total ?? 0;

        params.push(limit, offset);
        const rows = await query(
            `SELECT ru.id as "referredUserId", ru.name as "referredUserName", ru.email as "referredUserEmail",
                    ru.created_at as "joinedAt",
                    rr.id as "referrerUserId", rr.name as "referrerUserName", rr.email as "referrerUserEmail",
                    rr.referral_code as "referrerCode",
                    bz.id as "businessId", bz.name as "businessName", bz.plan_id as "planId",
                    (SELECT COUNT(*)::int FROM transactions t
                      WHERE t.business_id = bz.id AND t.transaction_type = 'subscription' AND t.status = 'success'
                    ) as "subscriptionCount",
                    rb.id as "bonusId", rb.amount as "bonusAmount", rb.currency as "bonusCurrency",
                    rb.status as "bonusStatus", rb.created_at as "bonusPaidAt", rb.reference as "bonusReference"
             FROM users ru
             JOIN users rr ON rr.id = ru.referred_by
             LEFT JOIN LATERAL (
               SELECT id, name, plan_id FROM businesses WHERE owner_id = ru.id ORDER BY created_at LIMIT 1
             ) bz ON TRUE
             LEFT JOIN referral_bonuses rb ON rb.referred_user_id = ru.id
             WHERE ${where}
             ORDER BY ru.created_at DESC
             LIMIT $${params.length - 1} OFFSET $${params.length}`,
            params,
        );

        const referrals = rows.rows.map((r: any) => {
            const hasBonus = r.bonusId != null;
            const hasSub = Number(r.subscriptionCount || 0) > 0;
            return {
                ...r,
                subscriptionCount: Number(r.subscriptionCount || 0),
                bonusAmount: r.bonusAmount != null ? Number(r.bonusAmount) : null,
                status: hasBonus ? "paid" : hasSub ? "subscribed" : "pending",
            };
        });

        res.json({ success: true, referrals, pagination: { page, limit, total, pages: Math.ceil(total / limit) } });
    } catch (error) {
        console.error("Error listing referrals:", error);
        res.status(500).json({ success: false, error: "Failed to load referrals" });
    }
});

// Helper for CSV download
// VAPT MF-008: XLSX (SheetJS) replaced by the dependency-free CSV util —
// the package is abandoned on npm with unfixable advisories.
const sendCSV = (res: any, data: any[], filename: string) => {
    const csv = toCsv(data);
    res.header('Content-Type', 'text/csv');
    res.header('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(csv);
};

// Webhook Notifications
/**
 * @swagger
 * /admin/webhooks:
 *   get:
 *     summary: Get webhook notifications (all providers)
 *     description: |
 *       Unified webhook feed for the Admin Console "Webhooks" screen. Every
 *       provider callback is recorded here — squad, monnify, flutterwave
 *       (generic router) plus prestmit, bitnob, stablecoin and sogo
 *       (personal webhooks) — including signature-REJECTED attempts and
 *       failed processing runs.
 *
 *       `status` ∈ processed | duplicate | ignored | rejected | failed.
 *       `signature_valid` = true/false/null (null = unverified, e.g. the
 *       provider secret was not configured on the server).
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: page
 *         schema:
 *           type: integer
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *       - in: query
 *         name: provider
 *         schema:
 *           type: string
 *         description: "squad | monnify | flutterwave | prestmit | bitnob | stablecoin | sogo | unknown"
 *       - in: query
 *         name: status
 *         schema:
 *           type: string
 *         description: "processed | duplicate | ignored | rejected | failed"
 *       - in: query
 *         name: startDate
 *         schema:
 *           type: string
 *           format: date
 *       - in: query
 *         name: endDate
 *         schema:
 *           type: string
 *           format: date
 *       - in: query
 *         name: search
 *         schema:
 *           type: string
 *         description: Matches the business reference OR any payload text.
 *     responses:
 *       200:
 *         description: Webhook notifications with per-provider status report
 */
protectedRouter.get("/webhooks", async (req, res) => {
    try {
        // Number-cast + clamp BEFORE the SQL LIMIT/OFFSET: query params arrive
        // as strings, and some Postgres versions reject an untyped text
        // parameter for LIMIT — the endpoint must never 500 on pagination.
        const page = Math.max(1, Number(req.query.page) || 1);
        const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 10));
        const { provider, status, startDate, endDate, search } = req.query;
        const offset = (page - 1) * limit;
        
        let queryStr = `SELECT * FROM squad_webhooks WHERE 1=1`;
        const params: any[] = [];
        let paramCount = 1;

        if (provider) {
            queryStr += ` AND provider = $${paramCount}`;
            params.push(provider);
            paramCount++;
        }

        if (status) {
            queryStr += ` AND status = $${paramCount}`;
            params.push(status);
            paramCount++;
        }

        if (startDate) {
            queryStr += ` AND created_at >= $${paramCount}`;
            params.push(startDate);
            paramCount++;
        }

        if (endDate) {
            queryStr += ` AND created_at <= $${paramCount}`;
            params.push(endDate);
            paramCount++;
        }

        if (search) {
            queryStr += ` AND (payload::text ILIKE $${paramCount} OR COALESCE(reference, '') ILIKE $${paramCount})`;
            params.push(`%${search}%`);
            paramCount++;
        }

        const countQuery = `SELECT COUNT(*) FROM (${queryStr}) as count_table`;
        const countRes = await query(countQuery, params);
        const total = parseInt(countRes.rows[0].count);

        let reportQuery = `SELECT COALESCE(provider, 'squad') as provider, status, COUNT(*)::int as count FROM squad_webhooks WHERE 1=1`;
        const reportParams: any[] = [];
        let reportParamCount = 1;

        if (status) {
            reportQuery += ` AND status = $${reportParamCount}`;
            reportParams.push(status);
            reportParamCount++;
        }

        if (startDate) {
            reportQuery += ` AND created_at >= $${reportParamCount}`;
            reportParams.push(startDate);
            reportParamCount++;
        }

        if (endDate) {
            reportQuery += ` AND created_at <= $${reportParamCount}`;
            reportParams.push(endDate);
            reportParamCount++;
        }

        if (search) {
            reportQuery += ` AND (payload::text ILIKE $${reportParamCount} OR COALESCE(reference, '') ILIKE $${reportParamCount})`;
            reportParams.push(`%${search}%`);
            reportParamCount++;
        }

        reportQuery += ` GROUP BY COALESCE(provider, 'squad'), status ORDER BY provider ASC, status ASC`;
        const reportRes = await query(reportQuery, reportParams);

        queryStr += ` ORDER BY created_at DESC LIMIT $${paramCount} OFFSET $${paramCount + 1}`;
        params.push(limit, offset);

        const result = await query(queryStr, params);

        res.json({
            success: true,
            webhooks: result.rows,
            provider_reports: reportRes.rows,
            pagination: {
                total,
                page,
                limit,
                pages: Math.ceil(total / limit)
            }
        });
    } catch (error) {
        console.error("Get webhooks error:", error);
        res.status(500).json({ success: false, error: "Failed to fetch webhooks" });
    }
});

/**
 * @swagger
 * /admin/webhooks/live:
 *   get:
 *     summary: Live alarm feed for rejected & failed webhooks
 *     description: |
 *       Lightweight polling endpoint that powers the Admin Console's real-time
 *       webhook alarms. Every rejected (bad/missing signature, forgery attempt)
 *       or failed (processing error) provider callback — squad, monnify,
 *       flutterwave, prestmit, bitnob, stablecoin, sogo — is returned here the
 *       moment it is logged, so the console can toast it within seconds.
 *
 *       Usage: call once with no `after` to baseline (returns only the current
 *       watermark, never history), then re-call with `after=<watermark>` every
 *       ~10s. Deliver the returned `events` as toasts and advance the stored
 *       watermark to the response's `watermark`. Same-millisecond events are
 *       re-delivered with `>=` semantics — dedupe client-side by `id`.
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: after
 *         schema:
 *           type: string
 *           format: date-time
 *         description: ISO watermark from the previous poll. Omit to baseline.
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           default: 10
 *           maximum: 25
 *         description: Max events per poll (1-25).
 *     responses:
 *       200:
 *         description: |
 *           New rejected/failed events since the watermark plus the watermark to
 *           store. `events` is empty on a baseline call.
 */
protectedRouter.get("/webhooks/live", liveWebhookFeed);

/**
 * @swagger
 * /admin/webhooks/sogo/{id}/replay:
 *   post:
 *     summary: Replay a stored Sogo webhook event through the current handler
 *     description: |
 *       Re-drives a previously received Sogo event (stored in squad_webhooks)
 *       through the CURRENT processing logic. This is the recovery path for
 *       events that were ACKed 200 by an older, buggy handler — Sogo never
 *       resends acknowledged events, so the only way to settle the affected
 *       transaction is to replay the stored payload.
 *
 *       Example: the 2026-10-30 live `transaction.completed` bill event was
 *       logged "processed" but silently dropped (data.object extraction bug);
 *       replaying it reconciles the stranded 'processing' bill via the
 *       webhook backfill matcher and settles it through the bill settlement
 *       engine (idempotent — replaying twice is safe).
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *         description: squad_webhooks.id of the stored event.
 *     responses:
 *       200:
 *         description: Replay outcome (processed | ignored)
 *       404:
 *         description: Event not found or not a Sogo event
 *       500:
 *         description: Processing error — the stored event can be replayed again
 */
protectedRouter.post("/webhooks/sogo/:id/replay", async (req, res) => {
    try {
        const { id } = req.params;
        const row = await query(`SELECT * FROM squad_webhooks WHERE id = $1 LIMIT 1`, [id]);
        if (!row.rows.length || String(row.rows[0].provider || "").toLowerCase() !== "sogo") {
            return res.status(404).json({ success: false, error: "Sogo webhook event not found" });
        }
        const payload = row.rows[0].payload;
        if (!payload || typeof payload !== "object") {
            return res.status(400).json({ success: false, error: "Stored payload is not a Sogo event object" });
        }
        const outcome = await processSogoEvent(payload);
        // Audit the replay; the event core logs its own webhook trail.
        logAuditEvent({
            action: "admin.sogo_webhook.replay",
            entityType: "squad_webhooks",
            entityId: id,
            newValues: { event_type: row.rows[0].event_type, outcome },
        }).catch(() => {});
        return res.json({ success: true, id, event_type: row.rows[0].event_type, outcome });
    } catch (error: any) {
        console.error("Sogo webhook replay error:", error?.message);
        return res.status(500).json({ success: false, error: "Replay failed — the event can be retried" });
    }
});

export async function liveWebhookFeed(req: any, res: any) {
    try {
        const afterRaw = typeof req.query.after === "string" ? req.query.after.trim() : "";
        const limitRaw = parseInt(String(req.query.limit ?? "10"), 10);
        const limit = Math.min(Math.max(Number.isNaN(limitRaw) ? 10 : limitRaw, 1), 25);

        // An unparseable `after` is treated as a baseline rather than an error —
        // a stale console should never get stuck alarming on its own bad state.
        const afterDate = afterRaw ? new Date(afterRaw) : null;
        const after = afterDate && !isNaN(afterDate.getTime()) ? afterDate : null;

        // Baseline call (no valid `after`): answer with the newest alarm stamp so
        // the console starts from "now" instead of toasting the whole backlog —
        // and skip the events query entirely, there is nothing to deliver.
        if (!after) {
            const head = await query(
                `SELECT MAX(created_at) AS m FROM squad_webhooks WHERE status IN ('rejected', 'failed')`,
            );
            return res.json({
                success: true,
                watermark: head.rows[0]?.m ? new Date(head.rows[0].m).toISOString() : new Date(0).toISOString(),
                events: [],
            });
        }

        // Events are returned oldest-first so toasts appear in the order the
        // callbacks actually landed. Payload is deliberately excluded — the
        // toast needs provider/event/reference only, and the full payload stays
        // one click away on the Webhooks screen.
        const params: any[] = [after.toISOString(), limit];
        const result = await query(
            `SELECT id, event_type, provider, reference, status, signature_valid, error, created_at
             FROM squad_webhooks
             WHERE status IN ('rejected', 'failed') AND created_at >= $1
             ORDER BY created_at ASC
             LIMIT $2`,
            params,
        );

        // Watermark follows the LAST returned row — never the table max — so a
        // burst larger than `limit` is picked up in full on the next poll.
        let maxTs: Date | null = null;
        for (const row of result.rows) {
            const ts = row.created_at ? new Date(row.created_at) : null;
            if (ts && (!maxTs || ts > maxTs)) maxTs = ts;
        }

        res.json({
            success: true,
            watermark: maxTs ? maxTs.toISOString() : after.toISOString(),
            events: result.rows.map((r: any) => ({
                id: r.id,
                provider: r.provider || "unknown",
                event_type: r.event_type || "unknown",
                reference: r.reference || null,
                status: r.status,
                signature_valid: r.signature_valid,
                error: r.error || null,
                created_at: r.created_at,
            })),
        });
    } catch (error) {
        console.error("Live webhooks error:", error);
        res.status(500).json({ success: false, error: "Failed to fetch live webhooks" });
    }
}

// Export Transactions (Admin)
/**
 * @swagger
 * /admin/reports/transactions/export:
 *   get:
 *     summary: Export transactions to CSV
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: startDate
 *         schema:
 *           type: string
 *           format: date
 *         description: Start date (YYYY-MM-DD)
 *       - in: query
 *         name: endDate
 *         schema:
 *           type: string
 *           format: date
 *         description: End date (YYYY-MM-DD)
 *       - in: query
 *         name: status
 *         schema:
 *           type: string
 *         description: Transaction status
 */
protectedRouter.get("/reports/transactions/export", async (req, res) => {
    try {
        const { startDate, endDate, status } = req.query;
        let queryStr = `
            SELECT t.*, b.name as business_name, b.email as business_email, p.name as plan_name
            FROM transactions t
            LEFT JOIN businesses b ON t.business_id = b.id
            LEFT JOIN pricing_plans p ON t.plan_id = p.id
            WHERE 1=1
        `;
        const params: any[] = [];
        let paramCount = 1;

        if (startDate) {
            queryStr += ` AND t.created_at >= $${paramCount}`;
            params.push(startDate);
            paramCount++;
        }
        if (endDate) {
            queryStr += ` AND t.created_at <= $${paramCount}`;
            params.push(endDate);
            paramCount++;
        }
        if (status) {
            queryStr += ` AND t.status = $${paramCount}`;
            params.push(status);
            paramCount++;
        }

        queryStr += ` ORDER BY t.created_at DESC`;
        const result = await query(queryStr, params);

        sendCSV(res, result.rows, `transactions_admin_${Date.now()}.csv`);
    } catch (error) {
        res.status(500).json({ success: false, error: "Failed to export transactions" });
    }
});

// Export Business Users (Admin)
/**
 * @swagger
 * /admin/reports/businesses/export:
 *   get:
 *     summary: Export businesses to CSV
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: startDate
 *         schema:
 *           type: string
 *           format: date
 *         description: Start date (YYYY-MM-DD)
 *       - in: query
 *         name: endDate
 *         schema:
 *           type: string
 *           format: date
 *         description: End date (YYYY-MM-DD)
 *       - in: query
 *         name: status
 *         schema:
 *           type: string
 *         description: Subscription status
 */
protectedRouter.get("/reports/businesses/export", async (req, res) => {
    try {
        const { startDate, endDate, status } = req.query;
        let queryStr = `
            SELECT b.*, p.name as plan_name
            FROM businesses b
            LEFT JOIN pricing_plans p ON b.plan_id = p.id
            WHERE 1=1
        `;
        const params: any[] = [];
        let paramCount = 1;

        if (startDate) {
            queryStr += ` AND b.created_at >= $${paramCount}`;
            params.push(startDate);
            paramCount++;
        }
        if (endDate) {
            queryStr += ` AND b.created_at <= $${paramCount}`;
            params.push(endDate);
            paramCount++;
        }
        if (status) {
            queryStr += ` AND b.subscription_status = $${paramCount}`;
            params.push(status);
            paramCount++;
        }

        queryStr += ` ORDER BY b.created_at DESC`;
        const result = await query(queryStr, params);

        sendCSV(res, result.rows, `businesses_admin_${Date.now()}.csv`);
    } catch (error) {
        res.status(500).json({ success: false, error: "Failed to export businesses" });
    }
});

// Migration: Recreate Business IDs
/**
 * @swagger
 * /admin/migrate-business-ids:
 *   post:
 *     summary: Recreate all business IDs to updated format
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 */
protectedRouter.post("/migrate-business-ids", requirePermission('manage_businesses'), async (req, res) => {
    try {
        // 1. Fetch all businesses
        const businesses = await query(`SELECT id, name FROM businesses`);
        
        // 2. Prepare tables for Cascade Update
        const tables = ['users', 'tasks', 'transactions', 'epics', 'activity_logs', 'ideas', 'payment_cards'];
        
        for (const table of tables) {
            // Drop existing FK and Add with ON UPDATE CASCADE
            try {
                // Drop by standard name guess
                await query(`ALTER TABLE ${table} DROP CONSTRAINT IF EXISTS ${table}_business_id_fkey`);
                // Re-add
                await query(`ALTER TABLE ${table} ADD CONSTRAINT ${table}_business_id_fkey FOREIGN KEY (business_id) REFERENCES businesses(id) ON DELETE CASCADE ON UPDATE CASCADE`);
            } catch (err) {
                console.log(`Failed to update constraint for ${table}:`, err);
            }
        }

        let updatedCount = 0;
        const errors = [];

        // 3. Update IDs
        for (const business of businesses.rows) {
            const oldId = business.id;
            const newId = generateBusinessId(business.name);
            
            if (oldId !== newId) {
                try {
                    // Check if newId exists
                    const check = await query(`SELECT id FROM businesses WHERE id = $1`, [newId]);
                    if (check.rows.length > 0) {
                        console.log(`ID collision for ${business.name}: ${newId}`);
                        continue;
                    }

                    await query(`UPDATE businesses SET id = $1 WHERE id = $2`, [newId, oldId]);
                    updatedCount++;
                } catch (err: any) {
                    errors.push({ id: oldId, name: business.name, error: err.message });
                }
            }
        }

        res.json({ success: true, message: `Updated ${updatedCount} businesses`, errors });
    } catch (error) {
        console.error("Migration error:", error);
        res.status(500).json({ success: false, error: "Failed to migrate business IDs" });
    }
});

/**
 * @swagger
 * /admin/subscription/manual-upgrade:
 *   post:
 *     summary: Manually upgrade a business plan (No expiry)
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - businessId
 *               - planId
 *             properties:
 *               businessId:
 *                 type: string
 *               planId:
 *                 type: string
 */
protectedRouter.post("/subscription/manual-upgrade", requirePermission('manage_plans'), async (req, res) => {
    try {
        const { businessId, planId } = req.body;

        if (!businessId || !planId) {
            return res.status(400).json({ success: false, error: "Business ID and Plan ID are required" });
        }

        // Verify plan exists
        const planCheck = await query(`SELECT id, name FROM pricing_plans WHERE id = $1`, [planId]);
        if (planCheck.rows.length === 0) {
            return res.status(404).json({ success: false, error: "Plan not found" });
        }

        // Update business
        // Set next_billing_date to NULL (Never expires)
        // Set is_manual_subscription to TRUE
        await query(
            `UPDATE businesses 
             SET plan_id = $1, 
                 subscription_status = 'active', 
                 next_billing_date = NULL, 
                 is_manual_subscription = TRUE,
                 updated_at = NOW() 
             WHERE id = $2`,
            [planId, businessId]
        );

        // Refer & Earn: manual upgrades count as the referred business's
        // subscription activation (idempotent — first payment only).
        maybePayReferralBonus(businessId, planCheck.rows[0].id);

        res.json({ success: true, message: `Business upgraded to ${planCheck.rows[0].name} (Manual)` });
    } catch (error) {
        console.error("Manual upgrade error:", error);
        res.status(500).json({ success: false, error: "Failed to upgrade business" });
    }
});

/**
 * @swagger
 * /admin/subscription/manual-upgrade/revoke:
 *   post:
 *     summary: Revoke manual upgrade and revert to Free/Inactive
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - businessId
 *             properties:
 *               businessId:
 *                 type: string
 */
protectedRouter.post("/subscription/manual-upgrade/revoke", requirePermission('manage_plans'), async (req, res) => {
    try {
        const { businessId } = req.body;

        if (!businessId) {
            return res.status(400).json({ success: false, error: "Business ID is required" });
        }

        // Find Free Plan
        const freePlan = await query(`SELECT id FROM pricing_plans WHERE price = 0 LIMIT 1`);
        let targetPlanId = null;
        let status = 'inactive';

        if (freePlan.rows.length > 0) {
            targetPlanId = freePlan.rows[0].id;
            status = 'active';
        }

        // Revert business
        await query(
            `UPDATE businesses 
             SET plan_id = $1, 
                 subscription_status = $2, 
                 next_billing_date = NOW(), 
                 is_manual_subscription = FALSE,
                 updated_at = NOW() 
             WHERE id = $3`,
            [targetPlanId, status, businessId]
        );

        res.json({ success: true, message: "Manual upgrade revoked" });
    } catch (error) {
        console.error("Revoke upgrade error:", error);
        res.status(500).json({ success: false, error: "Failed to revoke upgrade" });
    }
});

/**
 * @swagger
 * /admin/transfers:
 *   get:
 *     summary: Get all transfers (queue)
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: page
 *         schema:
 *           type: integer
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *       - in: query
 *         name: status
 *         schema:
 *           type: string
 *       - in: query
 *         name: businessId
 *         schema:
 *           type: string
 *       - in: query
 *         name: search
 *         schema:
 *           type: string
 *         description: Search by reference, recipient name/account, business name/email
 *       - in: query
 *         name: startDate
 *         schema:
 *           type: string
 *           format: date
 *         description: Filter by start date (YYYY-MM-DD)
 *       - in: query
 *         name: endDate
 *         schema:
 *           type: string
 *           format: date
 *         description: Filter by end date (YYYY-MM-DD)
 *     responses:
 *       200:
 *         description: List of transfers
 */
protectedRouter.get("/transfers", requirePermission('view_dashboard'), async (req, res) => {
    try {
        const page = parseInt(req.query.page as string) || 1;
        const limit = parseInt(req.query.limit as string) || 50;
        const offset = (page - 1) * limit;

        const status = req.query.status as string;
        const businessId = req.query.businessId as string;
        const search = req.query.search as string;
        const startDate = req.query.startDate as string;
        const endDate = req.query.endDate as string;

        let queryText = `
            SELECT t.*, b.name as business_name, b.email as business_email
            FROM transfer_queue t
            LEFT JOIN businesses b ON t.business_id = b.id
            WHERE 1=1
        `;
        const queryParams: any[] = [];
        let paramIndex = 1;

        if (businessId) {
            queryText += ` AND t.business_id = $${paramIndex}`;
            queryParams.push(businessId);
            paramIndex++;
        }

        if (status) {
            queryText += ` AND t.status = $${paramIndex}`;
            queryParams.push(status);
            paramIndex++;
        }

        if (search) {
            queryText += ` AND (t.reference ILIKE $${paramIndex} OR t.recipient_account ILIKE $${paramIndex} OR t.recipient_name ILIKE $${paramIndex} OR b.name ILIKE $${paramIndex} OR b.email ILIKE $${paramIndex})`;
            queryParams.push(`%${search}%`);
            paramIndex++;
        }

        if (startDate) {
            queryText += ` AND t.created_at >= $${paramIndex}`;
            queryParams.push(startDate);
            paramIndex++;
        }

        if (endDate) {
            const endDateTime = new Date(endDate);
            endDateTime.setHours(23, 59, 59, 999);
            queryText += ` AND t.created_at <= $${paramIndex}`;
            queryParams.push(endDateTime.toISOString());
            paramIndex++;
        }

        // Count
        const whereClause = queryText.substring(queryText.indexOf("WHERE"));
        const countQuery = `SELECT COUNT(*) FROM transfer_queue t LEFT JOIN businesses b ON t.business_id = b.id ${whereClause}`;
        const countRes = await query(countQuery, queryParams);
        const total = parseInt(countRes.rows[0].count);

        queryText += ` ORDER BY t.created_at DESC LIMIT $${paramIndex} OFFSET $${paramIndex + 1}`;
        queryParams.push(limit, offset);

        const result = await query(queryText, queryParams);

        res.json({
            success: true,
            transfers: result.rows,
            pagination: {
                total,
                page,
                limit,
                totalPages: Math.ceil(total / limit),
                pages: Math.ceil(total / limit)
            }
        });

    } catch (error) {
        console.error("Admin transfers error:", error);
        res.status(500).json({ success: false, error: "Failed to fetch transfers" });
    }
});

/**
 * POST /admin/transfers/:id/reverse — platform-admin "click to reverse".
 *
 * Reverses a FAILED transfer from the admin console (Admin → Transfers).
 * Uses the same idempotent, claim-first reverseFailedTransfer() helper the
 * webhook/monitor paths use, so double-clicks and races are safe. The
 * provider's live status is re-checked first: a transfer Flutterwave reports
 * as SUCCESSFUL must NEVER be reversed (money was actually delivered).
 */
protectedRouter.post("/transfers/:id/reverse", requirePermission('manage_businesses'), async (req, res) => {
    try {
        const { id } = req.params;
        const { reason } = req.body || {};
        if (!id) {
            return res.status(400).json({ success: false, error: "Transfer id is required" });
        }

        const transferRes = await query(`SELECT * FROM transfer_queue WHERE id::text = $1 OR reference = $1 LIMIT 1`, [id]);
        if (transferRes.rows.length === 0) {
            return res.status(404).json({ success: false, error: "Transfer not found" });
        }
        const transfer = transferRes.rows[0];

        if (transfer.status === 'success') {
            return res.status(409).json({ success: false, error: "This transfer succeeded — it cannot be reversed" });
        }
        if (transfer.status !== 'failed') {
            return res.status(409).json({ success: false, error: `Only failed transfers can be reversed (this one is "${transfer.status}")` });
        }
        if (!transfer.wallet_id) {
            return res.status(409).json({ success: false, error: "This transfer is not linked to a wallet — nothing to reverse" });
        }

        // Double-check with the provider before touching money: if the live
        // status is SUCCESSFUL, refuse (the failure signal was stale).
        try {
            // getProvider comes from the factory — import it lazily (this file
            // only imports adminAuth statically; a static import of the
            // provider factory here previously crashed tsc AND the runtime).
            const { getProvider } = await import("../services/providers/factory");
            const provider = getProvider(transfer.payment_provider);
            if (provider && typeof provider.verifyTransfer === 'function') {
                const verifyRes = await provider.verifyTransfer(transfer.reference, transfer.provider_metadata);
                const verified = verifyRes?.data || verifyRes;
                const liveStatus = String(verified?.status || '').toUpperCase();
                if (liveStatus === 'SUCCESSFUL') {
                    await query(
                        `UPDATE transfer_queue SET status = 'success', failure_reason = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
                        [transfer.id]
                    );
                    return res.status(409).json({ success: false, error: "Provider reports this transfer as SUCCESSFUL — reversal refused and the transfer was re-marked successful" });
                }
            }
        } catch (verifyErr: any) {
            // Provider verify is best-effort — a network error must not block
            // the reversal of a transfer already known to be failed.
            console.warn(`[admin] provider verify before reversal failed for ${transfer.reference}:`, verifyErr?.message);
        }

        const reversed = await reverseFailedTransfer(
            transfer,
            reason ? `Admin reversal: ${String(reason).slice(0, 200)}` : 'Admin reversal from Admin Console'
        );
        if (!reversed) {
            // reverseFailedTransfer returns false when the refund row already
            // exists (already reversed) — surface that honestly.
            const refundCheck = await query(
                `SELECT reference FROM transactions WHERE reference = $1 LIMIT 1`,
                [`${transfer.reference}-REFUND`]
            );
            if (refundCheck.rows.length > 0) {
                return res.status(409).json({ success: false, error: "This transfer was already reversed" });
            }
            return res.status(500).json({ success: false, error: "Reversal could not be completed — check the server logs" });
        }

        res.json({
            success: true,
            message: `Transfer ${transfer.reference} reversed — the full amount (including the fee) is back in the customer's wallet.`,
            data: { reference: transfer.reference }
        });
    } catch (error) {
        console.error("Admin reverse transfer error:", error);
        res.status(500).json({ success: false, error: "Failed to reverse transfer" });
    }
});

// ---------------------------------------------------------------------------
// PROVIDER SANDBOX STATUS — powers the persistent admin-console warning
// banner. Production incident (Oct 2026): the bills provider ran with
// sandbox keys for days; sandbox can never fulfil real airtime and the
// operator had no surface telling them. This endpoint reports the mode of
// every ACTIVE money provider (collections / transfers / bills / giftcards
// / crypto) in one shot.
// ---------------------------------------------------------------------------
protectedRouter.get("/providers/sandbox-status", requirePermission('view_dashboard'), async (req, res) => {
    try {
        const { buildSandboxReport } = await import("../services/provider-sandbox");
        const report = await buildSandboxReport();
        res.json({ success: true, data: report });
    } catch (error) {
        console.error("Admin sandbox status error:", error);
        res.status(500).json({ success: false, error: "Failed to determine provider sandbox status" });
    }
});

// ---------------------------------------------------------------------------
// BILL PAYMENTS — admin visibility + click-to-reverse (parity with
// /admin/transfers/:id/reverse). bill_transactions is a PERSONAL-feature
// table the legacy Transactions page never surfaced, so stuck or unreversed
// bill payments were invisible to support.
// ---------------------------------------------------------------------------
protectedRouter.get("/bills", requirePermission('view_dashboard'), async (req, res) => {
    try {
        const page = Math.max(1, parseInt(String(req.query.page || "1"), 10) || 1);
        const limit = Math.min(100, Math.max(1, parseInt(String(req.query.limit || "25"), 10) || 25));
        const status = String(req.query.status || "").trim();
        const reference = String(req.query.reference || "").trim();
        const onlyUnreversed = String(req.query.unreversed || "").toLowerCase() === "true";

        const params: any[] = [];
        const where: string[] = [];
        if (status && status !== "all") { params.push(status); where.push(`b.status = $${params.length}`); }
        if (reference) {
            params.push(`%${reference}%`);
            where.push(`(b.reference ILIKE $${params.length} OR b.provider_reference ILIKE $${params.length} OR b.customer_ref ILIKE $${params.length})`);
        }
        if (onlyUnreversed) {
            where.push(`b.status IN ('failed','processing','pending','cancelled')
                        AND EXISTS (SELECT 1 FROM transactions d WHERE d.reference = b.reference AND d.type = 'debit')
                        AND NOT EXISTS (SELECT 1 FROM transactions r WHERE r.reference = b.reference || '-REFUND' AND r.type = 'credit')`);
        }
        const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";

        const countRes = await query(`SELECT COUNT(*)::int AS c FROM bill_transactions b ${whereSql}`, params);
        params.push(limit, (page - 1) * limit);
        const rows = await query(
            `SELECT b.*,
                    EXISTS (SELECT 1 FROM transactions d WHERE d.reference = b.reference AND d.type = 'debit') AS has_debit,
                    EXISTS (SELECT 1 FROM transactions r WHERE r.reference = b.reference || '-REFUND' AND r.type = 'credit') AS has_refund,
                    EXISTS (SELECT 1 FROM transactions c WHERE c.reference = b.reference || '-CB' AND c.type = 'credit') AS has_cashback,
                    u.email AS user_email, u.name AS user_name,
                    w.balance AS wallet_balance
               FROM bill_transactions b
               LEFT JOIN users u ON u.id = b.user_id
               LEFT JOIN wallets w ON w.id = b.wallet_id
               ${whereSql}
              ORDER BY b.created_at DESC
              LIMIT $${params.length - 1} OFFSET $${params.length}`,
            params,
        );

        await logAuditEvent({
            action: "admin.bills.list",
            entityType: "bill_transactions",
            entityId: `page:${page}`,
            newValues: { status, reference, onlyUnreversed },
        }).catch(() => {});

        res.json({
            success: true,
            bills: rows.rows,
            pagination: { page, totalPages: Math.max(1, Math.ceil((countRes.rows[0]?.c || 0) / limit)), total: countRes.rows[0]?.c || 0 },
        });
    } catch (error) {
        console.error("Admin list bills error:", error);
        res.status(500).json({ success: false, error: "Failed to load bill payments" });
    }
});

/**
 * POST /admin/bills/:reference/reverse — platform-admin "click to reverse"
 * for BILL PAYMENTS. Same guard rails as /admin/transfers/:id/reverse:
 *   - the provider is asked first (live Sogo): a bill it DELIVERED is never
 *     reversed (hard guard, non-overridable);
 *   - completed bills are only reversible when the provider could NOT have
 *     delivered (sandbox / simulator / no record / provider-reported failure)
 *     or with force=true after a failed lookup;
 *   - the engine (reverseBillPayment) is claim-first + ledger-idempotent, so
 *     double-clicks and webhook races can never double-credit a wallet.
 */
protectedRouter.post("/bills/:reference/reverse", requirePermission('manage_businesses'), async (req, res) => {
    try {
        const { reference } = req.params;
        const body = (req.body || {}) as any;
        const reason = body.reason;
        const force = String(body.force ?? "").toLowerCase() === "true" || req.query.force === "true";
        if (!reference) return res.status(400).json({ success: false, error: "Bill reference is required" });

        const billRes = await query(`SELECT * FROM bill_transactions WHERE reference = $1 OR id::text = $1 LIMIT 1`, [reference]);
        if (billRes.rows.length === 0) {
            return res.status(404).json({ success: false, error: "Bill payment not found" });
        }
        const bill = billRes.rows[0];

        if (!bill.wallet_id) {
            return res.status(409).json({ success: false, error: "This bill is not linked to a wallet — nothing to reverse" });
        }

        // Already-reversed short circuit (idempotent honesty, mirrors transfers).
        const refundCheck = await query(
            `SELECT 1 FROM transactions WHERE reference = $1 AND type = 'credit' LIMIT 1`,
            [`${bill.reference}-REFUND`],
        );
        if (refundCheck.rows.length > 0) {
            return res.status(409).json({ success: false, error: "This bill payment was already reversed" });
        }

        const { reverseBillPayment } = await import("../features/personal/bill-settlement");
        const result = await reverseBillPayment(
            bill,
            reason ? `Admin reversal: ${String(reason).slice(0, 200)}` : "Admin reversal from Admin Console",
            { force, skipProviderCheck: false },
        );

        if (!result.reversed && !result.alreadyReversed) {
            const msg = result.notes.length
                ? `Reversal refused — ${result.notes[0]}`
                : "Reversal could not be completed — check the server logs";
            return res.status(409).json({ success: false, error: msg, data: result });
        }

        await logAuditEvent({
            action: "admin.bill.reverse",
            entityType: "bill_transactions",
            entityId: bill.reference,
            oldValues: { status: bill.status, total: bill.total, wallet_id: bill.wallet_id },
            newValues: { status: "refunded", providerVerified: result.providerVerified, force, reason: String(reason || "").slice(0, 200) },
        }).catch(() => {});

        res.json({
            success: true,
            message: result.alreadyReversed
                ? `Bill ${bill.reference} was already reversed — no funds were moved again.`
                : `Bill ${bill.reference} reversed — ₦${Number(bill.total).toLocaleString()} is back in the customer's wallet.`,
            data: result,
        });
    } catch (error) {
        console.error("Admin reverse bill error:", error);
        res.status(500).json({ success: false, error: "Failed to reverse bill payment" });
    }
});

// KYC Management
/**
 * @swagger
 * /admin/kyc/pending:
 *   get:
 *     summary: Get pending KYC requests
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Pending KYC requests
 */
protectedRouter.get("/kyc/pending", requirePermission('manage_businesses'), async (req, res) => {
    try {
        const pendingUsers = await query(`
            SELECT id, name, email, business_id, kyc_status, kyc_data, bvn, nin, phone_number, created_at 
            FROM users 
            WHERE kyc_status IN ('pending_review', 'pending_otp') 
            ORDER BY created_at ASC
        `);

        const pendingBusinesses = await query(`
            SELECT id, name, email, kyc_status, proof_of_address_url, created_at 
            FROM businesses 
            WHERE kyc_status = 'pending_review' 
            ORDER BY created_at ASC
        `);

        res.json({
            success: true,
            users: pendingUsers.rows,
            businesses: pendingBusinesses.rows
        });
    } catch (error) {
        console.error("Admin KYC pending error:", error);
        res.status(500).json({ success: false, error: "Failed to fetch pending KYC" });
    }
});

/**
 * @swagger
 * /admin/kyc/user/{id}:
 *   put:
 *     summary: Update User KYC status
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - status
 *             properties:
 *               status:
 *                 type: string
 *                 enum: [verified, rejected]
 *               reason:
 *                 type: string
 *     responses:
 *       200:
 *         description: Status updated
 */
protectedRouter.put("/kyc/user/:id", requirePermission('manage_businesses'), async (req, res) => {
    try {
        const { id } = req.params;
        const { status, reason } = req.body;

        if (!['verified', 'rejected'].includes(status)) {
            return res.status(400).json({ success: false, error: "Invalid status" });
        }

        await query(
            `UPDATE users SET kyc_status = $1, otp_hash = NULL WHERE id = $2`,
            [status, id]
        );

        // If verified, ensure wallet exists
        if (status === 'verified') {
             // We can dynamically import or just replicate logic since this is admin route
             // Ideally we call a service. For now, lazy create on next login or just here.
             await query(
                `INSERT INTO wallets (user_id, balance, currency, status) 
                 VALUES ($1, 0.00, 'NGN', 'active') 
                 ON CONFLICT (user_id) DO NOTHING`,
                [id]
             );
        }

        // Send email notification (TODO)

        res.json({ success: true, message: `User KYC ${status}` });
    } catch (error) {
        console.error("Admin user KYC error:", error);
        res.status(500).json({ success: false, error: "Failed to update user KYC" });
    }
});

/**
 * @swagger
 * /admin/kyc/business/{id}:
 *   put:
 *     summary: Update Business KYC status
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - status
 *             properties:
 *               status:
 *                 type: string
 *                 enum: [verified, rejected]
 *               reason:
 *                 type: string
 *     responses:
 *       200:
 *         description: Status updated
 */
protectedRouter.put("/kyc/business/:id", requirePermission('manage_businesses'), async (req, res) => {
    try {
        const { id } = req.params;
        const { status, reason } = req.body;

        if (!['verified', 'rejected'].includes(status)) {
            return res.status(400).json({ success: false, error: "Invalid status" });
        }

        await query(
            `UPDATE businesses SET kyc_status = $1 WHERE id = $2`,
            [status, id]
        );
        
        // If verified, ensure wallet exists
        if (status === 'verified') {
             await query(
                `INSERT INTO wallets (business_id, balance, currency, status) 
                 VALUES ($1, 0.00, 'NGN', 'active') 
                 ON CONFLICT (business_id) DO NOTHING`,
                [id]
             );
        }

        res.json({ success: true, message: `Business KYC ${status}` });
    } catch (error) {
        console.error("Admin business KYC error:", error);
        res.status(500).json({ success: false, error: "Failed to update business KYC" });
    }
});

// ==================== PAYMENT PROVIDER MANAGEMENT ====================

// Get payment providers overview (active provider, config status, stats)
protectedRouter.get("/payment-providers", async (req, res) => {
    try {
        const { getActiveProviderName, getActiveTransferProviderName, getAvailableProviders, getProviderConfigStatus } = await import("../services/providers/factory");
        const activeProvider = await getActiveProviderName();
        const transferProvider = await getActiveTransferProviderName();
        const configStatus = getProviderConfigStatus();

        // Stats per provider: transaction counts + volume + webhook log counts
        const txStats = await query(
            `SELECT payment_provider, COUNT(*)::int AS transactions,
                    COALESCE(SUM(CASE WHEN status = 'success' THEN amount ELSE 0 END), 0) AS successful_volume
             FROM transactions
             WHERE payment_provider IS NOT NULL
             GROUP BY payment_provider`
        );
        const webhookStats = await query(
            `SELECT provider, COUNT(*)::int AS events FROM squad_webhooks GROUP BY provider`
        );
        const transferStats = await query(
            `SELECT payment_provider, COUNT(*)::int AS transfers FROM transfer_queue GROUP BY payment_provider`
        );

        const providers = getAvailableProviders().map((name) => {
            const tx = txStats.rows.find((r) => r.payment_provider === name) || {};
            const wh = webhookStats.rows.find((r) => r.provider === name) || {};
            const tr = transferStats.rows.find((r) => r.payment_provider === name) || {};
            return {
                name,
                isActive: name === activeProvider,
                configured: configStatus[name]?.configured ?? false,
                requiredEnv: configStatus[name]?.requiredEnv ?? [],
                transactionCount: tx.transactions || 0,
                successfulVolume: tx.successful_volume || 0,
                transferCount: tr.transfers || 0,
                webhookEventCount: wh.events || 0,
            };
        });

        res.json({ success: true, data: { activeProvider, transferProvider, providers } });
    } catch (error) {
        console.error("Admin get payment providers error:", error);
        res.status(500).json({ success: false, error: "Failed to load payment providers" });
    }
});

// Toggle the globally active payment provider
protectedRouter.put("/payment-providers/active", async (req, res) => {
    try {
        const { provider } = req.body || {};
        const { getAvailableProviders, invalidateActiveProviderCache } = await import("../services/providers/factory");

        if (!provider || !getAvailableProviders().includes(provider)) {
            return res.status(400).json({
                success: false,
                error: `Invalid provider. Must be one of: ${getAvailableProviders().join(", ")}`,
            });
        }

        await query(
            `INSERT INTO system_settings (key, value, description)
             VALUES ('active_payment_provider', $1, 'Globally active payment provider (managed by platform admins)')
             ON CONFLICT (key) DO UPDATE SET value = $1, updated_at = CURRENT_TIMESTAMP`,
            [provider]
        );

        invalidateActiveProviderCache();

        try {
            const { logAuditEvent } = await import("../services/audit");
            await logAuditEvent({
                action: 'payment_provider_changed',
                entityType: 'system_settings',
                entityId: 'active_payment_provider',
                newValues: { provider },
            });
        } catch (auditErr) {
            console.warn("Failed to audit log provider change:", auditErr);
        }

        res.json({ success: true, message: `Active payment provider set to ${provider}`, data: { provider } });
    } catch (error) {
        console.error("Admin set active payment provider error:", error);
        res.status(500).json({ success: false, error: "Failed to set active payment provider" });
    }
});

// Toggle the globally active TRANSFER provider (independent of collections)
protectedRouter.put("/payment-providers/transfer-active", async (req, res) => {
    try {
        const { provider } = req.body || {};
        const { getAvailableProviders, invalidateActiveProviderCache } = await import("../services/providers/factory");

        if (!provider || !getAvailableProviders().includes(provider)) {
            return res.status(400).json({
                success: false,
                error: `Invalid provider. Must be one of: ${getAvailableProviders().join(", ")}`,
            });
        }

        await query(
            `INSERT INTO system_settings (key, value, description)
             VALUES ('active_transfer_provider', $1, 'Globally active TRANSFER provider (payouts, bank lookups - managed by platform admins)')
             ON CONFLICT (key) DO UPDATE SET value = $1, updated_at = CURRENT_TIMESTAMP`,
            [provider]
        );

        invalidateActiveProviderCache();

        try {
            const { logAuditEvent } = await import("../services/audit");
            await logAuditEvent({
                action: 'transfer_provider_changed',
                entityType: 'system_settings',
                entityId: 'active_transfer_provider',
                newValues: { provider },
            });
        } catch (auditErr) {
            console.warn("Failed to audit log transfer provider change:", auditErr);
        }

        res.json({ success: true, message: `Active transfer provider set to ${provider}`, data: { provider } });
    } catch (error) {
        console.error("Admin set active transfer provider error:", error);
        res.status(500).json({ success: false, error: "Failed to set active transfer provider" });
    }
});

// ---------------------------------------------------------------------
// Calling / meeting provider (LiveKit vs MediaSoup) — platform setting.
// The backend is the source of truth: clients ask the API which media
// infrastructure a room uses; they never decide it themselves.
// ---------------------------------------------------------------------
protectedRouter.get("/calling/providers", async (req, res) => {
    try {
        const { getProvidersStatus } = await import("../lib/calling/factory");
        const status = await getProvidersStatus();
        res.json({ success: true, data: status });
    } catch (error) {
        console.error("Admin get calling providers error:", error);
        res.status(500).json({ success: false, error: "Failed to load calling providers" });
    }
});

// Health/status alias per API spec (same payload as GET /calling/providers).
protectedRouter.get("/calling/providers/status", async (req, res) => {
    try {
        const { getProvidersStatus } = await import("../lib/calling/factory");
        const status = await getProvidersStatus();
        res.json({ success: true, data: status });
    } catch (error) {
        console.error("Admin calling providers status error:", error);
        res.status(500).json({ success: false, error: "Failed to load calling provider status" });
    }
});

protectedRouter.put("/calling/provider", async (req, res) => {
    try {
        const { provider } = req.body || {};
        const { setActiveProviderName, listProviderNames, isProviderName } = await import("../lib/calling/factory");

        if (!isProviderName(provider)) {
            return res.status(400).json({
                success: false,
                error: `Invalid provider. Must be one of: ${listProviderNames().join(", ")}`,
            });
        }

        await setActiveProviderName(provider);

        try {
            const { logAuditEvent } = await import("../services/audit");
            await logAuditEvent({
                action: 'calling_provider_changed',
                entityType: 'system_settings',
                entityId: 'calling_provider',
                newValues: { provider },
            });
        } catch (auditErr) {
            console.warn("Failed to audit log calling provider change:", auditErr);
        }

        res.json({ success: true, message: `Active calling provider set to ${provider}`, data: { provider } });
    } catch (error) {
        console.error("Admin set active calling provider error:", error);
        res.status(500).json({ success: false, error: "Failed to set active calling provider" });
    }
});

// List all virtual accounts (per provider) with wallet ownership context.
// Paginated + searchable (account number / name / owner email / business) +
// filterable (provider, bank code, active flag, date range).
protectedRouter.get("/virtual-accounts", async (req, res) => {
    try {
        const page = parseInt(req.query.page as string) || 1;
        const limit = Math.min(parseInt(req.query.limit as string) || 20, 100);
        const provider = req.query.provider as string;
        const bank = req.query.bank as string;
        const active = req.query.active as string;
        const from = req.query.from as string;
        const to = req.query.to as string;
        const q = (req.query.q as string || "").trim();
        const offset = (page - 1) * limit;

        const params: any[] = [];
        let where = `WHERE 1=1`;
        if (provider) {
            params.push(provider);
            where += ` AND va.payment_provider = $${params.length}`;
        }
        if (bank) {
            params.push(bank);
            where += ` AND va.bank_code = $${params.length}`;
        }
        if (active === "true" || active === "false") {
            params.push(active === "true");
            where += ` AND va.is_active = $${params.length}`;
        }
        if (from) {
            params.push(new Date(from));
            where += ` AND va.created_at >= $${params.length}`;
        }
        if (to) {
            params.push(new Date(to));
            where += ` AND va.created_at <= $${params.length}`;
        }
        if (q) {
            const like = `%${q}%`;
            params.push(like);
            const qi = params.length;
            where += ` AND (va.virtual_account_number ILIKE $${qi} OR va.account_name ILIKE $${qi}
                        OR va.customer_identifier ILIKE $${qi}
                        OR u.email ILIKE $${qi} OR u.name ILIKE $${qi} OR u.phone_number ILIKE $${qi}
                        OR b.name ILIKE $${qi})`;
        }

        const countRes = await query(`SELECT COUNT(*)::int AS total FROM virtual_accounts va
             LEFT JOIN wallets w ON va.wallet_id = w.id
             LEFT JOIN users u ON w.user_id = u.id
             LEFT JOIN businesses b ON w.business_id = b.id
             ${where}`, params);
        const rows = await query(
            `SELECT va.id, va.virtual_account_number, va.bank_code, va.account_name,
                    va.payment_provider, va.customer_identifier, va.is_active, va.created_at,
                    w.id AS wallet_id, w.balance, w.currency,
                    u.name AS user_name, u.email AS user_email,
                    b.name AS business_name, b.id AS business_id
             FROM virtual_accounts va
             LEFT JOIN wallets w ON va.wallet_id = w.id
             LEFT JOIN users u ON w.user_id = u.id
             LEFT JOIN businesses b ON w.business_id = b.id
             ${where}
             ORDER BY va.created_at DESC
             LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
            [...params, limit, offset]
        );

        // Facet values for the filter dropdowns.
        const providersRes = await query(`SELECT DISTINCT payment_provider FROM virtual_accounts ORDER BY payment_provider`);
        const banksRes = await query(`SELECT DISTINCT bank_code FROM virtual_accounts ORDER BY bank_code`);

        res.json({
            success: true,
            data: rows.rows,
            pagination: { page, limit, total: countRes.rows[0]?.total || 0 },
            facets: {
                providers: providersRes.rows.map((r: any) => r.payment_provider).filter(Boolean),
                banks: banksRes.rows.map((r: any) => r.bank_code).filter(Boolean),
            },
        });
    } catch (error) {
        console.error("Admin list virtual accounts error:", error);
        res.status(500).json({ success: false, error: "Failed to list virtual accounts" });
    }
});

// Verify a pending transaction against its provider (manual re-verification tool)
protectedRouter.post("/transactions/verify", async (req, res) => {
    try {
        const { reference } = req.body || {};
        if (!reference) {
            return res.status(400).json({ success: false, error: "reference is required" });
        }

        const txRes = await query(`SELECT * FROM transactions WHERE reference = $1`, [reference]);
        if (txRes.rows.length === 0) {
            return res.status(404).json({ success: false, error: "Transaction not found" });
        }
        const transaction = txRes.rows[0];
        if (!transaction.payment_provider) {
            return res.status(400).json({ success: false, error: "Transaction has no payment provider recorded" });
        }

        const { getProvider } = await import("../services/providers/factory");
        const provider = getProvider(transaction.payment_provider);
        const verifyResponse = await provider.verifyPayment(reference);

        // Normalized success detection across providers
        let providerSuccess = false;
        if (provider.name === 'squad') {
            providerSuccess = verifyResponse?.success && verifyResponse?.data?.transaction_status === 'success';
        } else if (provider.name === 'flutterwave') {
            providerSuccess = verifyResponse?.success && ['successful', 'success'].includes(verifyResponse?.data?.status);
        } else if (provider.name === 'monnify') {
            providerSuccess = verifyResponse?.success && verifyResponse?.data?.paymentStatus === 'PAID';
        }

        res.json({
            success: true,
            data: {
                reference,
                localStatus: transaction.status,
                provider: provider.name,
                providerSuccess,
                providerResponse: verifyResponse,
            },
        });
    } catch (error: any) {
        console.error("Admin verify transaction error:", error);
        res.status(500).json({ success: false, error: error.message || "Failed to verify transaction" });
    }
});

// ============================================================================
// Maintenance mode
// ============================================================================

/**
 * GET /admin/maintenance-mode
 * Returns the current maintenance mode flag.
 */
protectedRouter.get("/maintenance-mode", requirePermission('manage_settings'), async (req: AuthenticatedAdminRequest, res) => {
    try {
        const value = await getSetting("maintenance_mode", "off");
        res.json({ success: true, data: { maintenance_mode: value === "on" } });
    } catch (error: any) {
        res.status(500).json({ success: false, error: error.message || "Failed to read maintenance mode" });
    }
});

/**
 * PUT /admin/maintenance-mode
 * Toggle maintenance mode. When toggled ON, every user is emailed (and pushed)
 * that the app is under maintenance; when toggled OFF, everyone is emailed that
 * the app is back up.
 */
protectedRouter.put("/maintenance-mode", requirePermission('manage_settings'), async (req: AuthenticatedAdminRequest, res) => {
    try {
        const enabled = Boolean(req.body?.enabled);
        const newValue = enabled ? "on" : "off";
        const current = await getSetting("maintenance_mode", "off");
        await setSetting("maintenance_mode", newValue, "When 'on', user apps show a maintenance screen");

        if (current !== newValue) {
            const now = new Date();
            const usersRes = await query(`SELECT id, business_id, email, name FROM users WHERE email_verified = TRUE AND status = 'active'`);

            // Fire-and-forget fan-out so the admin request returns quickly
            (async () => {
                let sent = 0;
                for (const user of usersRes.rows) {
                    try {
                        const personalized = generateMaintenanceModeEmailHtml(user.name || user.email, enabled, now);
                        await sendEmail(user.email, user.name || user.email,
                            enabled ? 'Metricorex maintenance in progress' : 'Metricorex is back up',
                            personalized);
                        sent++;
                    } catch { /* keep going */ }
                }
                try {
                    await sendPushToAll({
                        title: enabled ? 'Scheduled maintenance' : 'We are back up!',
                        body: enabled
                            ? 'Metricorex is undergoing maintenance. Some features may be unavailable.'
                            : 'Maintenance complete - Metricorex is fully back up. Thank you for your patience!',
                        androidChannelId: 'general-v3',
                    }, 'maintenance');
                } catch (pushErr: any) {
                    console.warn('Maintenance push fan-out failed:', pushErr?.message);
                }
                console.log(`[maintenance] mode=${newValue}; emailed ${sent}/${usersRes.rows.length} users`);
            })();
        }

        res.json({ success: true, data: { maintenance_mode: enabled } });
    } catch (error: any) {
        res.status(500).json({ success: false, error: error.message || "Failed to update maintenance mode" });
    }
});

// ============================================================================
// Dispute email recipients (ADMIN-MANAGED — stored in system_settings, NOT .env)
// ============================================================================

/**
 * GET /admin/settings/dispute-emails
 * Returns the inboxes that receive transaction dispute alerts.
 * `source` tells the console whether the list comes from the database
 * (admin-managed) or from the .env fallback chain (not yet overridden).
 */
protectedRouter.get("/settings/dispute-emails", requirePermission('manage_settings', 'manage_finance'), async (req: AuthenticatedAdminRequest, res) => {
    try {
        const { emails, source, envFallback } = await getDisputeAdminEmails();
        res.json({ success: true, data: { emails, source, envFallback } });
    } catch (error: any) {
        res.status(500).json({ success: false, error: error.message || "Failed to load dispute emails" });
    }
});

/**
 * PUT /admin/settings/dispute-emails
 * Body: { emails: string[] | string } — list of inboxes (or a comma/newline
 * separated string). Validated, deduped, lowercased and persisted to
 * system_settings so it survives deploys and needs no redeploy to change.
 */
protectedRouter.put("/settings/dispute-emails", requirePermission('manage_settings', 'manage_finance'), async (req: AuthenticatedAdminRequest, res) => {
    try {
        const raw = req.body?.emails;
        if (raw === undefined || raw === null) {
            res.status(400).json({ success: false, error: "emails is required" });
            return;
        }
        const rawList = Array.isArray(raw) ? raw.join(",") : String(raw);
        const emails = parseEmailList(rawList);
        if (emails.length === 0) {
            res.status(400).json({
                success: false,
                error: "Provide at least one valid email address",
            });
            return;
        }
        if (emails.length > 20) {
            res.status(400).json({ success: false, error: "A maximum of 20 email addresses is allowed" });
            return;
        }
        await setDisputeAdminEmails(emails);

        console.log(`[admin] dispute emails updated by admin ${req.admin?.adminId}: ${emails.join(", ")}`);
        res.json({ success: true, data: { emails, source: "database" } });
    } catch (error: any) {
        res.status(500).json({ success: false, error: error.message || "Failed to save dispute emails" });
    }
});

/**
 * GET /admin/settings/app-store-urls — mobile app download links shown by
 * the marketing site download sections, the web meeting interstitial and
 * push/link deep-links. Persisted in system_settings (setSetting upsert).
 */
protectedRouter.get("/settings/app-store-urls", requirePermission('manage_settings'), async (req: AuthenticatedAdminRequest, res) => {
    try {
        const [appStore, playStore] = await Promise.all([
            getSetting("app_store_url"),
            getSetting("play_store_url"),
        ]);
        res.json({ success: true, data: { app_store_url: appStore || "", play_store_url: playStore || "" } });
    } catch (error: any) {
        res.status(500).json({ success: false, error: error.message || "Failed to load app store URLs" });
    }
});

/**
 * PUT /admin/settings/app-store-urls
 * Body: { app_store_url?: string, play_store_url?: string } — either key may
 * be empty to clear it. Must be an https(s) or market:// URL.
 */
protectedRouter.put("/settings/app-store-urls", requirePermission('manage_settings'), async (req: AuthenticatedAdminRequest, res) => {
    try {
        const { app_store_url, play_store_url } = req.body || {};
        if (app_store_url === undefined && play_store_url === undefined) {
            return res.status(400).json({ success: false, error: "Provide app_store_url and/or play_store_url" });
        }
        const validUrl = (v: unknown) => {
            const s = String(v || "").trim();
            if (!s) return "";
            if (!/^(https:\/\/|http:\/\/|market:\/\/)/i.test(s) || s.length > 500) return null;
            return s;
        };
        if (app_store_url !== undefined) {
            const app = validUrl(app_store_url);
            if (app === null) return res.status(400).json({ success: false, error: "app_store_url must be a valid https:// (or market://) URL" });
            await setSetting("app_store_url", app, "Apple App Store download link for the Metricorex mobile app");
        }
        if (play_store_url !== undefined) {
            const play = validUrl(play_store_url);
            if (play === null) return res.status(400).json({ success: false, error: "play_store_url must be a valid https:// (or market://) URL" });
            await setSetting("play_store_url", play, "Google Play Store download link for the Metricorex mobile app");
        }
        const [appStore, playStore] = await Promise.all([getSetting("app_store_url"), getSetting("play_store_url")]);
        console.log(`[admin] app store URLs updated by admin ${req.admin?.adminId}`);
        res.json({ success: true, data: { app_store_url: appStore || "", play_store_url: playStore || "" } });
    } catch (error: any) {
        res.status(500).json({ success: false, error: error.message || "Failed to save app store URLs" });
    }
});

/**
 * GET /admin/app-flags — app availability toggles (Business / Personal).
 * The marketing site reads the public counterpart (/api/public/app-flags);
 * the apps themselves gate personal-only / business-only features on them.
 */
protectedRouter.get("/app-flags", requirePermission('manage_settings'), async (_req: AuthenticatedAdminRequest, res) => {
    try {
        const [businessEnabled, personalEnabled] = await Promise.all([
            getSetting("business_app_enabled", "true"),
            getSetting("personal_app_enabled", "false"),
        ]);
        res.json({
            success: true,
            data: {
                business_app_enabled: String(businessEnabled || "true").toLowerCase() !== "false",
                personal_app_enabled: String(personalEnabled || "false").toLowerCase() === "true",
            },
        });
    } catch (error: any) {
        res.status(500).json({ success: false, error: error.message || "Failed to load app flags" });
    }
});

/**
 * PUT /admin/app-flags
 * Body: { business_app_enabled?: boolean, personal_app_enabled?: boolean }.
 * Toggling Personal ON swaps the site wishlist section for real app CTAs and
 * switches the Personal apps' feature gates; OFF restores the wishlist.
 */
protectedRouter.put("/app-flags", requirePermission('manage_settings'), async (req: AuthenticatedAdminRequest, res) => {
    try {
        const { business_app_enabled, personal_app_enabled } = req.body || {};
        if (business_app_enabled === undefined && personal_app_enabled === undefined) {
            return res.status(400).json({ success: false, error: "Provide business_app_enabled and/or personal_app_enabled" });
        }
        if (business_app_enabled !== undefined) {
            const v = business_app_enabled === true || business_app_enabled === "true";
            await setSetting("business_app_enabled", v ? "true" : "false", "Business app availability switch (site CTAs + in-app gating)");
        }
        if (personal_app_enabled !== undefined) {
            const v = personal_app_enabled === true || personal_app_enabled === "true";
            await setSetting("personal_app_enabled", v ? "true" : "false", "Personal app availability switch (site wishlist vs real CTAs + in-app gating)");
        }
        try { logAuditEvent({ userId: (req.admin as any)?.adminId, action: 'app_flags_update', entityType: 'system_setting', newValues: { business_app_enabled, personal_app_enabled } }).catch(() => {}); } catch { /* */ }
        const [businessEnabled, personalEnabled] = await Promise.all([
            getSetting("business_app_enabled", "true"),
            getSetting("personal_app_enabled", "false"),
        ]);
        res.json({
            success: true,
            data: {
                business_app_enabled: String(businessEnabled || "true").toLowerCase() !== "false",
                personal_app_enabled: String(personalEnabled || "false").toLowerCase() === "true",
            },
        });
    } catch (error: any) {
        res.status(500).json({ success: false, error: error.message || "Failed to save app flags" });
    }
});

/**
 * GET /admin/email-config — the shared EMAIL footer configuration (app
 * download links + social links) that every outbound email renders. Returns
 * the effective values (stored override or sensible default) plus a
 * using_defaults map so the console can show which keys are unedited.
 */
protectedRouter.get("/email-config", requirePermission('manage_settings'), async (req: AuthenticatedAdminRequest, res) => {
    try {
        const { config, usingDefaults } = await getEmailConfigWithMeta();
        res.json({ success: true, data: { ...config, using_defaults: usingDefaults } });
    } catch (error: any) {
        res.status(500).json({ success: false, error: error.message || "Failed to load email config" });
    }
});

/**
 * PUT /admin/email-config
 * Body: any subset of { play_store_url, app_store_url, instagram_link,
 * twitter_link, linkedin_link, facebook_link }. Values must be http(s) URLs
 * (max 500 chars); an empty string clears the override so the default shows
 * again. Persists to system_settings and invalidates the 60s email cache.
 */
protectedRouter.put("/email-config", requirePermission('manage_settings'), async (req: AuthenticatedAdminRequest, res) => {
    try {
        const body = req.body || {};
        const provided = EMAIL_CONFIG_KEYS.filter((k) => body[k] !== undefined);
        if (provided.length === 0) {
            return res.status(400).json({
                success: false,
                error: `Provide at least one of: ${EMAIL_CONFIG_KEYS.join(", ")}`,
            });
        }

        const result = await saveEmailConfig(body);
        if (result.ok === false) {
            return res.status(400).json({ success: false, error: result.error });
        }

        try {
            const { logAuditEvent } = await import("../services/audit");
            await logAuditEvent({
                action: 'email_config_updated',
                entityType: 'system_settings',
                entityId: 'email_config',
                newValues: Object.fromEntries(provided.map((k) => [k, result.config[k]])),
            });
        } catch (auditErr) {
            console.warn("Failed to audit log email config change:", auditErr);
        }

        console.log(`[admin] email footer config updated by admin ${req.admin?.adminId}: ${provided.join(", ")}`);
        const { config, usingDefaults } = await getEmailConfigWithMeta();
        res.json({ success: true, message: "Email footer configuration saved", data: { ...config, using_defaults: usingDefaults } });
    } catch (error: any) {
        res.status(500).json({ success: false, error: error.message || "Failed to save email config" });
    }
});

/**
 * POST /admin/settings/dispute-emails/test
 * Sends a test dispute alert to every configured inbox and reports the
 * per-address delivery result, so admins can verify the wiring instantly.
 */
protectedRouter.post("/settings/dispute-emails/test", requirePermission('manage_settings', 'manage_finance'), async (req: AuthenticatedAdminRequest, res) => {
    try {
        const { emails } = await getDisputeAdminEmails();
        if (emails.length === 0) {
            res.status(400).json({
                success: false,
                error: "No dispute emails configured yet — add at least one address first",
            });
            return;
        }
        const results: Array<{ email: string; sent: boolean; error?: string }> = [];
        for (const email of emails) {
            try {
                await sendDisputeAdminAlert(email, "Dispute Desk", {
                    customerName: "Test customer",
                    reference: "TEST-" + Date.now().toString().slice(-8),
                    amount: "1,000.00",
                    currency: "NGN",
                    category: "failed_transfer",
                    status: "open",
                    message: "This is a TEST dispute alert triggered from the Admin Console to verify dispute email delivery.",
                });
                results.push({ email, sent: true });
            } catch (err: any) {
                results.push({ email, sent: false, error: err?.message || "send failed" });
            }
        }
        const allSent = results.every((r) => r.sent);
        res.status(allSent ? 200 : 502).json({ success: allSent, data: { results } });
    } catch (error: any) {
        res.status(500).json({ success: false, error: error.message || "Failed to send test emails" });
    }
});

// Legacy alias kept for older console builds: which inboxes WOULD the env use?
protectedRouter.get("/settings/dispute-emails/env", requirePermission('manage_settings', 'manage_finance'), async (_req: AuthenticatedAdminRequest, res) => {
    res.json({ success: true, data: { emails: disputeAdminEmails() } });
});

// ============================================================================
// Admin notification feed (dispute alerts, support, etc.)
// ============================================================================

/** GET /admin/notifications — latest 50 feed rows + unread count. */
protectedRouter.get("/notifications", async (req: AuthenticatedAdminRequest, res) => {
    try {
        const limit = Math.min(parseInt(String(req.query.limit || "50"), 10) || 50, 100);
        const rows = await query(
            `SELECT id, type, title, body, is_read, created_at
             FROM admin_notifications
             WHERE admin_id IS NULL
             ORDER BY created_at DESC
             LIMIT $1`,
            [limit],
        );
        const unread = await query(
            `SELECT COUNT(*)::int AS count FROM admin_notifications WHERE admin_id IS NULL AND is_read = FALSE`,
        );
        res.json({ success: true, data: rows.rows, unread: unread.rows[0]?.count || 0 });
    } catch (error: any) {
        res.status(500).json({ success: false, error: error.message || "Failed to load notifications" });
    }
});

/** POST /admin/notifications/read-all — mark the whole feed as read. */
protectedRouter.post("/notifications/read-all", async (req: AuthenticatedAdminRequest, res) => {
    try {
        await query(`UPDATE admin_notifications SET is_read = TRUE WHERE admin_id IS NULL AND is_read = FALSE`);
        res.json({ success: true });
    } catch (error: any) {
        res.status(500).json({ success: false, error: error.message || "Failed to mark notifications read" });
    }
});

// ============================================================================
// Announcements
// ============================================================================

/**
 * GET /admin/announcements
 */
protectedRouter.get("/announcements", requirePermission('manage_settings'), async (req: AuthenticatedAdminRequest, res) => {
    try {
        const result = await query(`SELECT * FROM announcements WHERE business_id IS NULL ORDER BY created_at DESC`);
        res.json({ success: true, data: result.rows });
    } catch (error: any) {
        res.status(500).json({ success: false, error: error.message || "Failed to fetch announcements" });
    }
});

/**
 * POST /admin/announcements
 * Create an announcement shown on the user-side sliding ticker.
 */
protectedRouter.post("/announcements", requirePermission('manage_settings'), async (req: AuthenticatedAdminRequest, res) => {
    try {
        const { message, title, is_active } = req.body || {};
        if (!message || !String(message).trim()) {
            return res.status(400).json({ success: false, error: "message is required" });
        }
        const result = await query(
            `INSERT INTO announcements (business_id, title, message, is_active, created_by)
             VALUES (NULL, $1, $2, COALESCE($3, TRUE), $4)
             RETURNING *`,
            [title || null, String(message).trim(), is_active !== false, req.admin?.adminId || null],
        );
        res.json({ success: true, data: result.rows[0] });
    } catch (error: any) {
        res.status(500).json({ success: false, error: error.message || "Failed to create announcement" });
    }
});

/**
 * PUT /admin/announcements/:id
 */
protectedRouter.put("/announcements/:id", requirePermission('manage_settings'), async (req: AuthenticatedAdminRequest, res) => {
    try {
        const { message, title, is_active } = req.body || {};
        const result = await query(
            `UPDATE announcements SET
                title = COALESCE($1, title),
                message = COALESCE($2, message),
                is_active = COALESCE($3, is_active),
                updated_at = CURRENT_TIMESTAMP
             WHERE id = $4 AND business_id IS NULL
             RETURNING *`,
            [title ?? null, message ? String(message).trim() : null, is_active ?? null, req.params.id],
        );
        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, error: "Announcement not found" });
        }
        res.json({ success: true, data: result.rows[0] });
    } catch (error: any) {
        res.status(500).json({ success: false, error: error.message || "Failed to update announcement" });
    }
});

/**
 * DELETE /admin/announcements/:id
 */
protectedRouter.delete("/announcements/:id", requirePermission('manage_settings'), async (req: AuthenticatedAdminRequest, res) => {
    try {
        const result = await query(`DELETE FROM announcements WHERE id = $1 AND business_id IS NULL RETURNING id`, [req.params.id]);
        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, error: "Announcement not found" });
        }
        res.json({ success: true, message: "Announcement deleted" });
    } catch (error: any) {
        res.status(500).json({ success: false, error: error.message || "Failed to delete announcement" });
    }
});

// ============================================================================
// Mobile app releases (drives the in-app update prompt)
// ============================================================================

const APP_VERSION_PLATFORMS = ["ios", "android"];
const APP_VERSION_APP_TYPES = ["personal", "business"];
const APP_VERSION_URL_TYPES = ["store", "custom"];

// APK uploads: memory storage, 500 MB ceiling (matches the global multer cap),
// .apk extension + APK mime (or generic octet-stream) only.
const uploadSingleApk = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 500 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const name = String(file.originalname || '').toLowerCase();
    const okExt = name.endsWith('.apk');
    const okMime = [
      'application/vnd.android.package-archive',
      'application/octet-stream',
      'application/x-zip-compressed',
      'application/zip',
    ].includes(String(file.mimetype || ''));
    if (okExt && okMime) cb(null, true);
    else cb(new Error('Only .apk files can be uploaded here'));
  },
}).single('apk');

/**
 * Simplified release payload (2026-11). The admin console no longer asks for
 * version numbers — it publishes: app (personal/business) + platform + a
 * download URL (store or custom) + force update + the "new release available"
 * toggle. Version columns are auto-assigned server-side for legacy clients.
 */
const parseAppVersionPayload = (body: any, { forCreate }: { forCreate: boolean }) => {
  const errors: string[] = [];
  const out: Record<string, any> = {};

  if (body.platform !== undefined || forCreate) {
    const platform = String(body.platform || "").toLowerCase().trim();
    if (!APP_VERSION_PLATFORMS.includes(platform)) {
      errors.push("platform must be 'ios' or 'android'");
    } else {
      out.platform = platform;
    }
  }

  // App the release belongs to — drives the in-app pop (Personal or Business)
  // and which marketing-site section may show its store CTA.
  if (body.app_type !== undefined) {
    const appType = String(body.app_type || "").toLowerCase().trim();
    if (!APP_VERSION_APP_TYPES.includes(appType)) {
      errors.push("app_type must be 'personal' or 'business'");
    } else {
      out.app_type = appType;
    }
  } else if (forCreate) {
    out.app_type = "business";
  }

  // Whether the passed URL is a store listing (site shows the CTA) or a
  // custom link (mobile-only — never rendered on the marketing site).
  if (body.url_type !== undefined) {
    const urlType = String(body.url_type || "").toLowerCase().trim();
    if (!APP_VERSION_URL_TYPES.includes(urlType)) {
      errors.push("url_type must be 'store' or 'custom'");
    } else {
      out.url_type = urlType;
    }
  } else if (forCreate) {
    out.url_type = "store";
  }

  // Version columns are now OPTIONAL — auto-assigned when omitted so legacy
  // app builds keep their comparison-based flow working.
  if (body.version_name !== undefined) {
    const versionName = String(body.version_name ?? "").trim();
    if (!versionName) {
      if (!forCreate) out.version_name = null; // COALESCE keeps the old value
      // On create an absent/blank name falls through to auto-assignment.
    } else if (versionName.length > 32) {
      errors.push("version_name must be 32 characters or fewer");
    } else {
      out.version_name = versionName;
    }
  }

  if (body.version_code !== undefined) {
    const raw = String(body.version_code ?? "").trim();
    if (raw === "") {
      if (!forCreate) out.version_code = null;
      // On create an absent code falls through to auto-assignment.
    } else {
      const code = parseInt(raw, 10);
      if (!Number.isFinite(code) || code <= 0) {
        errors.push("version_code must be a positive integer (the build number)");
      } else {
        out.version_code = code;
      }
    }
  }

  if (body.min_supported_version_code !== undefined) {
    if (body.min_supported_version_code === null || body.min_supported_version_code === "") {
      out.min_supported_version_code = null;
    } else {
      const minCode = parseInt(String(body.min_supported_version_code), 10);
      if (!Number.isFinite(minCode) || minCode <= 0) errors.push("min_supported_version_code must be a positive integer or null");
      else out.min_supported_version_code = minCode;
    }
  }

  if (body.force_update !== undefined) out.force_update = body.force_update === true || body.force_update === "true";

  // is_active marks the CURRENT release row for its app+platform (drives the
  // site store CTA + APK slot). update_available is the admin's "new release
  // available" switch — ON means every user gets the in-app update modal.
  if (body.is_active !== undefined) out.is_active = body.is_active === true || body.is_active === "true";
  if (body.update_available !== undefined) {
    out.update_available = body.update_available === true || body.update_available === "true";
  }

  if (body.release_notes !== undefined) {
    // Empty string means "clear" (COALESCE on the server keeps '' as the new value).
    const notes = body.release_notes === null ? null : String(body.release_notes).trim();
    out.release_notes = notes === null ? null : notes.slice(0, 5000);
  }

  if (body.store_url !== undefined) {
    const url = body.store_url === null ? null : String(body.store_url).trim();
    if (url && !/^https?:\/\//i.test(url) && !/^market:\/\//i.test(url)) {
      errors.push("store_url must start with https://, http:// or market://");
    } else {
      out.store_url = url === null ? null : url;
    }
  }

  return { out, errors };
};

/** One CURRENT release per app+platform: everything else stands down. */
async function demoteSiblingReleases(appType: string, platform: string, keepId: string) {
  await query(
    `UPDATE app_versions
     SET is_active = FALSE, update_available = FALSE, updated_at = CURRENT_TIMESTAMP
     WHERE app_type = $1 AND platform = $2 AND id <> $3 AND (is_active = TRUE OR update_available = TRUE)`,
    [appType, platform, keepId],
  );
}

/** Next free version_code for a platform (UNIQUE constraint is platform-wide). */
async function nextVersionCode(platform: string): Promise<number> {
  const res = await query(
    `SELECT COALESCE(MAX(version_code), 12) + 1 AS next_code FROM app_versions WHERE platform = $1`,
    [platform],
  );
  return Number(res.rows[0]?.next_code || 13);
}

/**
 * GET /admin/app-versions
 * List every tracked mobile release (both apps, both platforms), newest first.
 */
protectedRouter.get("/app-versions", requirePermission('manage_settings'), async (req: AuthenticatedAdminRequest, res) => {
    try {
        const result = await query(
            `SELECT * FROM app_versions ORDER BY app_type ASC, platform ASC, version_code DESC, created_at DESC`,
        );
        res.json({ success: true, data: result.rows });
    } catch (error: any) {
        res.status(500).json({ success: false, error: error.message || "Failed to fetch app releases" });
    }
});

/**
 * POST /admin/app-versions
 * Publish a release the SIMPLE way: { app_type, platform, url_type, store_url,
 * force_update, update_available }. Version columns are auto-assigned, the
 * previous release for the same app+platform is stood down automatically, and
 * once update_available is ON every user of that app gets the in-app update
 * modal instantly (forced when force_update is also ON).
 */
protectedRouter.post("/app-versions", requirePermission('manage_settings'), async (req: AuthenticatedAdminRequest, res) => {
    try {
        const { out, errors } = parseAppVersionPayload(req.body || {}, { forCreate: true });
        if (errors.length > 0) {
            return res.status(400).json({ success: false, error: errors.join("; ") });
        }

        const versionCode = out.version_code ?? (await nextVersionCode(out.platform));
        const versionName = out.version_name ?? `1.0.${versionCode}`;

        const result = await query(
            `INSERT INTO app_versions
                (platform, version_name, version_code, force_update, min_supported_version_code,
                 release_notes, store_url, is_active, app_type, url_type, update_available, created_by)
             VALUES ($1, $2, $3, COALESCE($4, FALSE), $5, $6, $7, COALESCE($8, TRUE), $9, $10, COALESCE($11, FALSE), $12)
             RETURNING *`,
            [
                out.platform,
                versionName,
                versionCode,
                out.force_update ?? false,
                out.min_supported_version_code ?? null,
                out.release_notes ?? null,
                out.store_url ?? null,
                out.is_active ?? true,
                out.app_type ?? "business",
                out.url_type ?? "store",
                out.update_available ?? false,
                req.admin?.adminId || null,
            ],
        );
        // Publishing a release makes it THE current one for its app+platform.
        await demoteSiblingReleases(out.app_type ?? "business", out.platform, result.rows[0].id);
        res.json({ success: true, data: result.rows[0] });
    } catch (error: any) {
        if (error?.code === "23505") {
            return res.status(409).json({
                success: false,
                error: "A release with this version code already exists for this platform",
            });
        }
        res.status(500).json({ success: false, error: error.message || "Failed to create app release" });
    }
});

/**
 * PUT /admin/app-versions/:id
 * Partial update — flip the "new release available" toggle, force update,
 * swap the URL (store/custom) or restyle the row.
 */
protectedRouter.put("/app-versions/:id", requirePermission('manage_settings'), async (req: AuthenticatedAdminRequest, res) => {
    try {
        const { out, errors } = parseAppVersionPayload(req.body || {}, { forCreate: false });
        if (errors.length > 0) {
            return res.status(400).json({ success: false, error: errors.join("; ") });
        }

        const result = await query(
            `UPDATE app_versions SET
                platform = COALESCE($1, platform),
                version_name = COALESCE($2, version_name),
                version_code = COALESCE($3, version_code),
                force_update = COALESCE($4, force_update),
                min_supported_version_code = COALESCE($5, min_supported_version_code),
                release_notes = COALESCE($6, release_notes),
                store_url = COALESCE($7, store_url),
                is_active = COALESCE($8, is_active),
                app_type = COALESCE($9, app_type),
                url_type = COALESCE($10, url_type),
                update_available = COALESCE($11, update_available),
                updated_at = CURRENT_TIMESTAMP
             WHERE id = $12
             RETURNING *`,
            [
                out.platform ?? null,
                out.version_name ?? null,
                out.version_code ?? null,
                out.force_update ?? null,
                out.min_supported_version_code ?? null,
                out.release_notes ?? null,
                out.store_url ?? null,
                out.is_active ?? null,
                out.app_type ?? null,
                out.url_type ?? null,
                out.update_available ?? null,
                req.params.id,
            ],
        );
        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, error: "App release not found" });
        }
        const row = result.rows[0];
        // Turning a release ON (current or "new release available") stands its
        // siblings down so only ONE release per app+platform ever prompts.
        if (row.is_active === true || row.update_available === true) {
            await demoteSiblingReleases(row.app_type, row.platform, row.id);
        }
        res.json({ success: true, data: row });
    } catch (error: any) {
        if (error?.code === "23505") {
            return res.status(409).json({
                success: false,
                error: "A release with this version code already exists for this platform",
            });
        }
        res.status(500).json({ success: false, error: error.message || "Failed to update app release" });
    }
});

/**
 * DELETE /admin/app-versions/:id
 */
protectedRouter.delete("/app-versions/:id", requirePermission('manage_settings'), async (req: AuthenticatedAdminRequest, res) => {
    try {
        const result = await query(`DELETE FROM app_versions WHERE id = $1 RETURNING id`, [req.params.id]);
        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, error: "App release not found" });
        }
        res.json({ success: true, message: "App release deleted" });
    } catch (error: any) {
        res.status(500).json({ success: false, error: error.message || "Failed to delete app release" });
    }
});

/**
 * POST /admin/app-versions/:id/apk  (multipart field: "apk")
 * Direct-APK distribution: upload the signed release APK for an android
 * release row. Stored via the media service (R2 first) with size + SHA-256
 * recorded; the public app-links endpoint exposes the download URL.
 * Re-uploading replaces the previous APK.
 */
protectedRouter.post("/app-versions/:id/apk", requirePermission('manage_settings'), uploadSingleApk, async (req: AuthenticatedAdminRequest, res) => {
    try {
        const relRes = await query(`SELECT id, platform FROM app_versions WHERE id = $1`, [req.params.id]);
        const release = relRes.rows[0];
        if (!release) return res.status(404).json({ success: false, error: "App release not found" });
        if (release.platform !== 'android') {
            return res.status(400).json({ success: false, error: "APK uploads apply to android releases only" });
        }
        const file = (req as any).file as any | undefined;
        if (!file) return res.status(400).json({ success: false, error: "apk file is required (multipart field 'apk')" });

        const up = await uploadMediaBuffer({
            buffer: file.buffer,
            originalname: file.originalname,
            mimeType: file.mimetype || 'application/vnd.android.package-archive',
            folder: 'app-releases',
        });
        const sha256 = crypto.createHash('sha256').update(file.buffer).digest('hex');
        await query(
            `UPDATE app_versions SET apk_url = $2, apk_size_bytes = $3, apk_sha256 = $4, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
            [release.id, up.url, file.size, sha256],
        );
        try { logAuditEvent({ userId: (req.admin as any)?.adminId, action: 'apk_upload', entityType: 'app_version', entityId: String(release.id), newValues: { size: file.size, sha256, url: up.url } }).catch(() => {}); } catch { /* */ }
        res.json({ success: true, message: "APK uploaded", data: { apk_url: up.url, apk_size_bytes: file.size, apk_sha256: sha256 } });
    } catch (error: any) {
        res.status(500).json({ success: false, error: error.message || "APK upload failed" });
    }
});

/**
 * DELETE /admin/app-versions/:id/apk — remove the direct APK download.
 */
protectedRouter.delete("/app-versions/:id/apk", requirePermission('manage_settings'), async (req: AuthenticatedAdminRequest, res) => {
    try {
        const r = await query(
            `UPDATE app_versions SET apk_url = NULL, apk_size_bytes = NULL, apk_sha256 = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = $1 RETURNING id`,
            [req.params.id],
        );
        if (r.rows.length === 0) return res.status(404).json({ success: false, error: "App release not found" });
        res.json({ success: true, message: "APK removed" });
    } catch (error: any) {
        res.status(500).json({ success: false, error: error.message || "APK removal failed" });
    }
});

// ============================================================================
// Direct APK slots — Personal / Business (system_settings-backed)
// ============================================================================
// The marketing site renders TWO separate Android APK downloads ("Personal
// app — Android APK" and "Business app — Android APK"), each driven by its
// own settings keys (personal_apk_url/personal_apk_version,
// business_apk_url/business_apk_version). This mirrors the single-slot
// /app-versions/:id/apk flow (memory multer → uploadMediaBuffer on R2 →
// sha256 recorded) but stores the resulting URL in system_settings per slot.
// The legacy single slot (app_versions.apk_url) is untouched and keeps
// feeding GET /public/app-links apk_url as a backward-compat alias.

const APK_SLOTS = ["personal", "business"] as const;
type ApkSlot = (typeof APK_SLOTS)[number];

const isValidApkSlot = (v: unknown): v is ApkSlot =>
    APK_SLOTS.includes(String(v || "").trim().toLowerCase() as ApkSlot);

/**
 * GET /admin/settings/apk-slots
 * Current per-slot APK state for the admin console cards (empty string =
 * slot not configured). Includes the legacy app_versions apk_url for context.
 */
protectedRouter.get("/settings/apk-slots", requirePermission('manage_settings'), async (req: AuthenticatedAdminRequest, res) => {
    try {
        const [personalUrl, personalVersion, businessUrl, businessVersion] = await Promise.all([
            getSetting("personal_apk_url"),
            getSetting("personal_apk_version"),
            getSetting("business_apk_url"),
            getSetting("business_apk_version"),
        ]);
        res.json({
            success: true,
            data: {
                personal_apk_url: personalUrl || "",
                personal_apk_version: personalVersion || "",
                business_apk_url: businessUrl || "",
                business_apk_version: businessVersion || "",
            },
        });
    } catch (error: any) {
        res.status(500).json({ success: false, error: error.message || "Failed to load APK slots" });
    }
});

/**
 * POST /admin/settings/apk-slot  (multipart field: "apk"; fields: slot, version?)
 * Upload the signed release APK for one slot (personal|business). Stored via
 * the media service (R2 first) with size + SHA-256 recorded; the URL and the
 * optional version label land in system_settings under {slot}_apk_url /
 * {slot}_apk_version. Re-uploading replaces the previous APK for that slot.
 */
protectedRouter.post("/settings/apk-slot", requirePermission('manage_settings'), uploadSingleApk, async (req: AuthenticatedAdminRequest, res) => {
    try {
        const slot = String(req.body?.slot || "").trim().toLowerCase();
        if (!isValidApkSlot(slot)) {
            return res.status(400).json({ success: false, error: "slot must be 'personal' or 'business'" });
        }
        const file = (req as any).file as any | undefined;
        if (!file) return res.status(400).json({ success: false, error: "apk file is required (multipart field 'apk')" });
        const version = String(req.body?.version || "").trim().slice(0, 32);

        const up = await uploadMediaBuffer({
            buffer: file.buffer,
            originalname: file.originalname,
            mimeType: file.mimetype || 'application/vnd.android.package-archive',
            folder: 'app-releases',
        });
        const sha256 = crypto.createHash('sha256').update(file.buffer).digest('hex');
        await setSetting(`${slot}_apk_url`, up.url, `Direct APK download URL for the ${slot} mobile app (marketing site)`);
        await setSetting(`${slot}_apk_version`, version, `Version label for the ${slot} mobile app APK`);
        try {
            logAuditEvent({
                userId: (req.admin as any)?.adminId,
                action: 'apk_upload',
                entityType: 'apk_slot',
                entityId: slot,
                newValues: { slot, size: file.size, sha256, url: up.url, version },
            }).catch(() => {});
        } catch { /* */ }
        res.json({
            success: true,
            message: "APK uploaded",
            data: { slot, apk_url: up.url, apk_version: version, apk_size_bytes: file.size, apk_sha256: sha256 },
        });
    } catch (error: any) {
        res.status(500).json({ success: false, error: error.message || "APK upload failed" });
    }
});

/**
 * PUT /admin/settings/apk-slot/:slot/version
 * Body: { version: string } — update the version label WITHOUT re-uploading
 * the binary (≤32 chars; empty string clears the label).
 */
protectedRouter.put("/settings/apk-slot/:slot/version", requirePermission('manage_settings'), async (req: AuthenticatedAdminRequest, res) => {
    try {
        const slot = String(req.params.slot || "").trim().toLowerCase();
        if (!isValidApkSlot(slot)) {
            return res.status(400).json({ success: false, error: "slot must be 'personal' or 'business'" });
        }
        const version = String(req.body?.version ?? "").trim().slice(0, 32);
        await setSetting(`${slot}_apk_version`, version, `Version label for the ${slot} mobile app APK`);
        res.json({ success: true, message: "APK version updated", data: { slot, apk_version: version } });
    } catch (error: any) {
        res.status(500).json({ success: false, error: error.message || "APK version update failed" });
    }
});

/**
 * DELETE /admin/settings/apk-slot/:slot — clear a slot (URL + version label);
 * the site hides that APK button when the URL is empty.
 */
protectedRouter.delete("/settings/apk-slot/:slot", requirePermission('manage_settings'), async (req: AuthenticatedAdminRequest, res) => {
    try {
        const slot = String(req.params.slot || "").trim().toLowerCase();
        if (!isValidApkSlot(slot)) {
            return res.status(400).json({ success: false, error: "slot must be 'personal' or 'business'" });
        }
        await setSetting(`${slot}_apk_url`, "", `Direct APK download URL for the ${slot} mobile app (marketing site)`);
        await setSetting(`${slot}_apk_version`, "", `Version label for the ${slot} mobile app APK`);
        try {
            logAuditEvent({
                userId: (req.admin as any)?.adminId,
                action: 'apk_slot_clear',
                entityType: 'apk_slot',
                entityId: slot,
                newValues: { slot },
            }).catch(() => {});
        } catch { /* */ }
        res.json({ success: true, message: "APK removed" });
    } catch (error: any) {
        res.status(500).json({ success: false, error: error.message || "APK removal failed" });
    }
});

// ============================================================================
// Broadcast push / email notifications
// ============================================================================

/**
 * POST /admin/broadcast
 * Send an email and/or push notification to all (verified) users.
 * Body: { channels: ['email','push'], subject, message }
 */
protectedRouter.post("/broadcast", requirePermission('manage_settings'), async (req: AuthenticatedAdminRequest, res) => {
    try {
        const channels: string[] = Array.isArray(req.body?.channels) ? req.body.channels : ['email'];
        const subject = String(req.body?.subject || '').trim() || 'Metricorex announcement';
        const message = String(req.body?.message || '').trim();
        if (!message) {
            return res.status(400).json({ success: false, error: "message is required" });
        }

        const usersRes = await query(`SELECT id, business_id, email, name FROM users WHERE email_verified = TRUE AND status = 'active'`);
        const users = usersRes.rows;
        const wantsEmail = channels.includes('email');
        const wantsPush = channels.includes('push');

        // Email fan-out (synchronous-ish but awaited in background)
        let emailsSent = 0;
        const emailPromise = (async () => {
            if (!wantsEmail) return 0;
            for (const user of users) {
                try {
                    await sendEmail(user.email, user.name || user.email, subject, generateBroadcastEmailHtml(user.name || user.email, subject, message));
                    emailsSent++;
                } catch { /* continue */ }
            }
            return emailsSent;
        })();

        let pushesSent = 0;
        let webPushesSent = 0;
        let pushError: string | null = null;
        if (wantsPush) {
            try {
                // general-v3 is the notification channel the app actually
                // registers; general-v2 was dropped from the app builds.
                const pushResult = await sendPushToAll({ title: subject, body: message, androidChannelId: 'general-v3' }, 'broadcast');
                pushesSent = pushResult.sent;
            } catch (pushErr: any) {
                pushError = pushErr?.message || String(pushErr);
                console.warn('Broadcast push failed:', pushErr?.message);
            }
            try {
                // WEB PUSH LEG (2026-11-11): web browsers register VAPID
                // subscriptions in web_push_subscriptions — a SEPARATE
                // registry from FCM device tokens. Broadcasts used to target
                // only FCM, so web users never received admin notifications
                // even when FCM was healthy.
                const webTargets = (await query(`SELECT DISTINCT user_id FROM web_push_subscriptions`)).rows
                    .map((r: any) => String(r.user_id));
                if (webTargets.length > 0) {
                    const webRes = await sendWebPushToUsers(
                        webTargets,
                        { type: 'broadcast', title: subject, body: message },
                        { TTL: 3600, urgency: 'high' },
                    );
                    webPushesSent = webRes?.sent ?? 0;
                }
            } catch (webErr: any) {
                console.warn('Broadcast web-push failed:', webErr?.message);
            }
        }

        await emailPromise;

        res.json({
            success: true,
            data: { recipients: users.length, emails_sent: emailsSent, pushes_sent: pushesSent, web_pushes_sent: webPushesSent, push_error: pushError, channels },
            message: `Broadcast queued to ${users.length} users`,
        });
    } catch (error: any) {
        res.status(500).json({ success: false, error: error.message || "Failed to send broadcast" });
    }
});

// ============================================================================
// International transfer fees / markup configuration
// ============================================================================

/**
 * GET /admin/intl-transfer-config
 */
protectedRouter.get("/intl-transfer-config", requirePermission('manage_finance'), async (req: AuthenticatedAdminRequest, res) => {
    try {
        const config = await getIntlTransferConfig();
        const transferProvider = await getActiveTransferProviderName();
        res.json({ success: true, data: { ...config, spread_percent: config.spreadPercent, quote_ttl_seconds: config.quoteTtlSeconds, transfer_provider: transferProvider } });
    } catch (error: any) {
        res.status(500).json({ success: false, error: error.message || "Failed to load international transfer config" });
    }
});

/**
 * PUT /admin/intl-transfer-config
 * Body: { markup_percent, fee_percent, fee_flat, spread_percent, transfer_provider? }
 * spread_percent is the admin-only margin layered on top of markup — customers
 * only ever see markup+spread merged as one number in their quote.
 */
protectedRouter.put("/intl-transfer-config", requirePermission('manage_finance'), async (req: AuthenticatedAdminRequest, res) => {
    try {
        const { markup_percent, fee_percent, fee_flat, spread_percent, quote_ttl_seconds, transfer_provider } = req.body || {};
        if (markup_percent !== undefined) {
            const v = Number(markup_percent);
            if (!Number.isFinite(v) || v < 0 || v > 100) return res.status(400).json({ success: false, error: "markup_percent must be between 0 and 100" });
            await setSetting("intl_transfer_markup_percent", String(v));
        }
        if (fee_percent !== undefined) {
            const v = Number(fee_percent);
            if (!Number.isFinite(v) || v < 0 || v > 100) return res.status(400).json({ success: false, error: "fee_percent must be between 0 and 100" });
            await setSetting("intl_transfer_fee_percent", String(v));
        }
        if (fee_flat !== undefined) {
            const v = Number(fee_flat);
            if (!Number.isFinite(v) || v < 0) return res.status(400).json({ success: false, error: "fee_flat must be a positive number" });
            await setSetting("intl_transfer_fee_flat", String(v));
        }
        if (spread_percent !== undefined) {
            const v = Number(spread_percent);
            if (!Number.isFinite(v) || v < 0 || v > 100) return res.status(400).json({ success: false, error: "spread_percent must be between 0 and 100" });
            await setSetting("intl_transfer_spread_percent", String(v));
        }
        if (quote_ttl_seconds !== undefined) {
            const v = Number(quote_ttl_seconds);
            if (!Number.isFinite(v) || v < 30 || v > 1800) return res.status(400).json({ success: false, error: "quote_ttl_seconds must be between 30 and 1800" });
            await setSetting("intl_quote_ttl_seconds", String(Math.round(v)), "Quote lock countdown window for international transfers");
        }
        if (transfer_provider !== undefined) {
            const allowed = ['flutterwave'];
            if (transfer_provider && !allowed.includes(transfer_provider)) {
                return res.status(400).json({ success: false, error: `International transfers support only: ${allowed.join(', ')}` });
            }
            await setSetting("active_transfer_provider", transfer_provider || '');
            invalidateActiveProviderCache();
        }
        const config = await getIntlTransferConfig();
        const transferProvider = await getActiveTransferProviderName();
        res.json({ success: true, data: { ...config, spread_percent: config.spreadPercent, quote_ttl_seconds: config.quoteTtlSeconds, transfer_provider: transferProvider } });
    } catch (error: any) {
        res.status(500).json({ success: false, error: error.message || "Failed to update international transfer config" });
    }
});

// ============================================================================
// International payout limits (min / max per currency) + platform float
// ============================================================================

/**
 * GET /admin/intl-payout-limits
 */
protectedRouter.get("/intl-payout-limits", requirePermission('manage_finance'), async (req: AuthenticatedAdminRequest, res) => {
    try {
        const limits = await getIntlPayoutLimits();
        const sourceCurrency = await getIntlPayoutSourceCurrency();
        res.json({ success: true, data: { limits, defaults: DEFAULT_PAYOUT_LIMITS, source_currency: sourceCurrency } });
    } catch (error: any) {
        res.status(500).json({ success: false, error: error.message || "Failed to load payout limits" });
    }
});

/**
 * PUT /admin/intl-payout-limits
 * Body: { limits: { USD: {min,max}, GBP: {...}, EUR: {...} }, source_currency? }
 * Flutterwave's published rails: min 10 / max 20,000 per transfer for
 * USD, GBP and EUR. Clients surface these as an amount-field hint.
 */
protectedRouter.put("/intl-payout-limits", requirePermission('manage_finance'), async (req: AuthenticatedAdminRequest, res) => {
    try {
        const { limits, source_currency } = req.body || {};
        if (limits !== undefined) {
            if (typeof limits !== 'object' || limits === null || Array.isArray(limits)) {
                return res.status(400).json({ success: false, error: "limits must be an object keyed by currency" });
            }
            const cleaned: Record<string, { min: number; max: number }> = {};
            for (const [cur, val] of Object.entries(limits)) {
                const currency = String(cur).toUpperCase();
                if (!['USD', 'GBP', 'EUR'].includes(currency)) {
                    return res.status(400).json({ success: false, error: `Unsupported payout currency: ${cur}` });
                }
                const min = Number((val as any)?.min);
                const max = Number((val as any)?.max);
                if (!Number.isFinite(min) || min <= 0) {
                    return res.status(400).json({ success: false, error: `${currency} min must be a positive number` });
                }
                if (!Number.isFinite(max) || max <= 0) {
                    return res.status(400).json({ success: false, error: `${currency} max must be a positive number` });
                }
                if (max < min) {
                    return res.status(400).json({ success: false, error: `${currency} max must be greater than or equal to min` });
                }
                cleaned[currency] = { min, max };
            }
            await setSetting("intl_payout_limits", JSON.stringify(cleaned), "International payout min/max per currency");
        }
        if (source_currency !== undefined) {
            const src = String(source_currency || 'NGN').toUpperCase();
            if (!['NGN', 'USD', 'GBP', 'EUR'].includes(src)) {
                return res.status(400).json({ success: false, error: "source_currency must be one of NGN, USD, GBP, EUR" });
            }
            await setSetting("intl_payout_source_currency", src, "Platform float currency funding international payouts");
        }
        const saved = await getIntlPayoutLimits();
        const savedSource = await getIntlPayoutSourceCurrency();
        res.json({ success: true, data: { limits: saved, source_currency: savedSource } });
    } catch (error: any) {
        res.status(500).json({ success: false, error: error.message || "Failed to update payout limits" });
    }
});

// ============================================================================
// Virtual account regeneration (business name fix for existing users)
// ============================================================================

/**
 * GET /admin/virtual-accounts/personal-name
 * Lists business wallets whose stored account_name looks like a personal name
 * (i.e. differs from the business name) - candidates for regeneration.
 */
protectedRouter.get("/virtual-accounts/personal-name", requirePermission('manage_finance'), async (req: AuthenticatedAdminRequest, res) => {
    try {
        const result = await query(`
            SELECT w.id AS wallet_id, w.business_id, w.account_name, w.virtual_account_number, w.bank_code, w.payment_provider,
                   b.name AS business_name
            FROM wallets w
            JOIN businesses b ON b.id = w.business_id
            WHERE w.virtual_account_number IS NOT NULL
              AND LOWER(w.account_name) IS DISTINCT FROM LOWER(b.name)
            ORDER BY w.updated_at DESC
        `);
        res.json({ success: true, data: result.rows });
    } catch (error: any) {
        res.status(500).json({ success: false, error: error.message || "Failed to list mismatched virtual accounts" });
    }
});

/**
 * POST /admin/virtual-accounts/:id/regenerate
 * Regenerates a single virtual account on the admin-managed ACTIVE provider.
 * Accepts EITHER the wallet id OR the virtual_accounts row id, and handles
 * BOTH personal wallets (regenerated from the owner's verified BVN/NIN
 * identity) and business wallets (regenerated with the business name).
 *
 * WHY THE REWRITE: the old handler inner-joined `businesses`, so every
 * PERSONAL virtual account — 10 of the 11 production VAs — failed with
 * 404 "Wallet not found" even though the wallet existed.
 */
protectedRouter.post("/virtual-accounts/:id/regenerate", requirePermission('manage_finance'), async (req: AuthenticatedAdminRequest, res) => {
    try {
        const id = req.params.id;
        // Resolve to the owning wallet: accept a wallet id first, then fall
        // back to a virtual_accounts row id (the admin list exposes both).
        let walletRes = await query(
            `SELECT w.*, b.name AS business_name FROM wallets w LEFT JOIN businesses b ON b.id = w.business_id WHERE w.id = $1`,
            [id],
        );
        if (walletRes.rows.length === 0) {
            walletRes = await query(
                `SELECT w.*, b.name AS business_name FROM wallets w
                 LEFT JOIN businesses b ON b.id = w.business_id
                 WHERE w.id = (SELECT wallet_id FROM virtual_accounts WHERE id = $1)`,
                [id],
            );
        }
        const wallet = walletRes.rows[0];
        if (!wallet?.id) {
            return res.status(404).json({ success: false, error: "Wallet not found" });
        }

        const { getProvider, getActiveProviderName } = await import("../services/providers/factory");
        // Regeneration MUST use the admin-managed ACTIVE provider (owner
        // requirement) — previously it re-pinned the wallet's OLD provider,
        // so a Flutterwave-active deployment kept regenerating on Monnify.
        const providerName = (await getActiveProviderName().catch(() => null)) || wallet.payment_provider || undefined;
        const provider = getProvider(providerName);

        const parsed = await regenWalletVaCore(wallet, provider);
        const vaId = await persistRegeneratedVa(wallet, parsed, provider.name);

        res.json({
            success: true,
            message: wallet.business_id
                ? "Business virtual account regenerated on the active provider"
                : "Personal virtual account regenerated on the active provider",
            data: {
                wallet_id: wallet.id,
                va_id: vaId,
                account_number: parsed.account_number,
                bank_code: parsed.bank_code,
                account_name: parsed.account_name,
                provider: provider.name,
            },
        });
    } catch (error: any) {
        if (error?.statusCode) {
            return res.status(error.statusCode).json({ success: false, error: error.message });
        }
        res.status(500).json({ success: false, error: error.message || "Failed to regenerate virtual account" });
    }
});


/**
 * POST /admin/virtual-accounts/regenerate-bulk   (MAKER-CHECKER gated)
 * Bulk-regenerate virtual accounts so the account NAME is the BUSINESS name
 * (not the owner's personal name). Implemented in the MAKER-CHECKER SECTION
 * at the bottom of this file: this route now only RECORDS an approval request
 * (with all/businessId/userId/walletIds[] scope); a different admin's approval
 * executes the regeneration on the then-active provider.
 */

/**
 * POST /admin/virtual-accounts/clear
 * Deletes virtual accounts, optionally scoped:
 *   { provider }                                  -> EVERY VA on that provider
 *   { all: true }                                 -> EVERY VA on every provider
 *   { business_id | wallet_id | user_id, provider? } -> one customer's VAs
 * Clears wallet VA fields and deletes the virtual_accounts rows.
 */
protectedRouter.post("/virtual-accounts/clear", requirePermission('manage_finance'), async (req: AuthenticatedAdminRequest, res) => {
    try {
        const { business_id, wallet_id, user_id, provider, all } = req.body || {};
        if (!business_id && !wallet_id && !user_id && !provider && !all) {
            return res.status(400).json({ success: false, error: "Provide provider, business_id, wallet_id, user_id, or all=true" });
        }

        // Maker-checker: GLOBAL clears (a whole provider, or every provider)
        // are catastrophic if wrong — they must be approved by a different
        // admin first. Owner-scoped clears (wallet_id/user_id/business_id)
        // stay direct because they repair one customer.
        if (provider || all) {
            const scopeLabel = all ? "every provider (ALL virtual accounts)" : `provider "${provider}"`;
            const request = await createApprovalRequest({
                requestType: "va_delete",
                summary: `Delete ALL virtual accounts on ${scopeLabel}`,
                payload: { provider: provider || null, all: !!all, __initiatedBy: req.admin!.adminId },
                req,
            });
            return res.json({
                success: true,
                message: "Virtual account clear submitted for approval — it will execute once a different admin approves it",
                data: { approvalRequest: request },
            });
        }

        const vaParams: any[] = [];
        let vaWhere = '1=1';
        if (provider) { vaParams.push(provider); vaWhere += ` AND va.payment_provider = $${vaParams.length}`; }
        if (wallet_id) { vaParams.push(wallet_id); vaWhere += ` AND va.wallet_id = $${vaParams.length}`; }
        if (business_id) { vaParams.push(business_id); vaWhere += ` AND va.wallet_id IN (SELECT id FROM wallets WHERE business_id = $${vaParams.length})`; }
        if (user_id) {
            vaParams.push(user_id); const ui = vaParams.length;
            vaWhere += ` AND va.wallet_id IN (SELECT id FROM wallets WHERE user_id = $${ui} OR business_id IN (SELECT business_id FROM users WHERE id = $${ui}))`;
        }

        // Wallets whose provider-side VA records will be removed
        const walletsRes = await query(
            `SELECT DISTINCT w.id, w.payment_provider
             FROM virtual_accounts va JOIN wallets w ON va.wallet_id = w.id
             WHERE ${vaWhere}`,
            vaParams,
        );

        // Delete the per-wallet virtual_accounts rows for the same scope
        const vaDel = await query(`DELETE FROM virtual_accounts va WHERE ${vaWhere} RETURNING va.id, va.payment_provider`, vaParams);

        // Clear the legacy single-VA mirror fields on the wallets themselves
        // (pre virtual_accounts-table deployments stored the VA on the wallet).
        const walletParams: any[] = [];
        let walletWhere = 'virtual_account_number IS NOT NULL';
        if (provider) { walletParams.push(provider); walletWhere += ` AND payment_provider = $${walletParams.length}`; }
        if (wallet_id) { walletParams.push(wallet_id); walletWhere += ` AND id = $${walletParams.length}`; }
        if (business_id) { walletParams.push(business_id); walletWhere += ` AND business_id = $${walletParams.length}`; }
        if (user_id) {
            walletParams.push(user_id); const wi = walletParams.length;
            walletWhere += ` AND (user_id = $${wi} OR business_id IN (SELECT business_id FROM users WHERE id = $${wi}))`;
        }
        const walletClear = await query(
            `UPDATE wallets SET virtual_account_number = NULL, bank_code = NULL, account_name = NULL,
             customer_identifier = NULL, provider_metadata = NULL, updated_at = CURRENT_TIMESTAMP
             WHERE ${walletWhere} RETURNING id`,
            walletParams,
        );

        // Deactivate the provider on affected wallets so a fresh VA can be issued
        for (const w of walletsRes.rows) {
            await query(
                `UPDATE wallets SET provider_metadata = NULL, updated_at = CURRENT_TIMESTAMP
                 WHERE id = $1 AND virtual_account_number IS NOT NULL`,
                [w.id],
            ).catch(() => {});
        }

        try {
            const { logAuditEvent } = await import("../services/audit");
            await logAuditEvent({
                action: 'virtual_accounts_cleared',
                entityType: 'virtual_accounts',
                entityId: provider || 'all',
                newValues: {
                    provider: provider || null,
                    deleted_va_records: vaDel.rows.length,
                    wallets_affected: walletsRes.rows.length,
                    legacy_wallet_fields_cleared: walletClear.rows.length,
                },
            });
        } catch (auditErr) {
            console.warn("Failed to audit log virtual account clear:", auditErr);
        }

        res.json({
            success: true,
            message: `Deleted ${vaDel.rows.length} virtual account record(s) across ${walletsRes.rows.length} wallet(s)${provider ? ` on ${provider}` : ''}`,
            data: {
                deleted_va_records: vaDel.rows.length,
                wallets_affected: walletsRes.rows.length,
                legacy_wallet_fields_cleared: walletClear.rows.length,
                providers: [...new Set(vaDel.rows.map((r: any) => r.payment_provider))],
            },
        });
    } catch (error: any) {
        console.error("Admin clear virtual accounts error:", error);
        res.status(500).json({ success: false, error: error.message || "Failed to clear virtual accounts" });
    }
});

// ---------------------------------------------------------------------------
// MetricAi usage limits — per plan, per feature, daily/monthly (admin-managed)
// ---------------------------------------------------------------------------
const AI_LIMIT_FIELDS = [
    "metric_ai_chat_daily",
    "metric_ai_chat_monthly",
    "metric_ai_image_daily",
    "metric_ai_image_monthly",
    "metric_ai_video_daily",
    "metric_ai_video_monthly",
] as const;

/** Normalize an incoming limit value: positive int, 0, or null (= unlimited). */
const normalizeAiLimit = (value: unknown): number | null => {
    if (value === null || value === undefined || value === "" || value === "null") return null;
    const num = Number(value);
    if (!Number.isFinite(num) || num < 0) return null;
    return Math.floor(num);
};

protectedRouter.get("/ai/limits", requirePermission('manage_plans'), async (req: AuthenticatedAdminRequest, res) => {
    try {
        const result = await query(
            `SELECT id, name, price, currency, duration, is_active,
                    metric_ai_enabled,
                    metric_ai_chat_daily, metric_ai_chat_monthly,
                    metric_ai_image_daily, metric_ai_image_monthly,
                    metric_ai_video_daily, metric_ai_video_monthly
             FROM pricing_plans
             ORDER BY price ASC, created_at ASC`
        );
        res.json({ success: true, data: { plans: result.rows } });
    } catch (error: any) {
        console.error("Admin list AI limits error:", error);
        res.status(500).json({ success: false, error: error.message || "Failed to load AI limits" });
    }
});

protectedRouter.put("/ai/limits/:planId", requirePermission('manage_plans'), async (req: AuthenticatedAdminRequest, res) => {
    try {
        const { planId } = req.params;
        const body = req.body || {};

        const planCheck = await query(`SELECT id, name FROM pricing_plans WHERE id = $1`, [planId]);
        if (planCheck.rows.length === 0) {
            return res.status(404).json({ success: false, error: "Plan not found" });
        }

        const values: Record<string, number | null> = {};
        for (const field of AI_LIMIT_FIELDS) {
            // Accept camelCase or snake_case keys from the admin UI
            const camel = field.replace(/_([a-z])/g, (_m, c) => c.toUpperCase());
            if (body[field] !== undefined || body[camel] !== undefined) {
                values[field] = normalizeAiLimit(body[field] ?? body[camel]);
            }
        }

        const sets: string[] = [];
        const params: unknown[] = [];
        let idx = 1;
        for (const [field, value] of Object.entries(values)) {
            sets.push(`${field} = $${idx}`);
            params.push(value);
            idx += 1;
        }
        if (typeof body.metric_ai_enabled === "boolean" || typeof body.metricAiEnabled === "boolean") {
            sets.push(`metric_ai_enabled = $${idx}`);
            params.push(Boolean(body.metric_ai_enabled ?? body.metricAiEnabled));
            idx += 1;
        }
        if (sets.length === 0) {
            return res.status(400).json({ success: false, error: "No limit fields provided" });
        }

        params.push(planId);
        await query(
            `UPDATE pricing_plans SET ${sets.join(", ")}, updated_at = CURRENT_TIMESTAMP WHERE id = $${idx}`,
            params,
        );
        invalidatePlanLimitsCache();

        const updated = await query(
            `SELECT id, name, metric_ai_enabled,
                    metric_ai_chat_daily, metric_ai_chat_monthly,
                    metric_ai_image_daily, metric_ai_image_monthly,
                    metric_ai_video_daily, metric_ai_video_monthly
             FROM pricing_plans WHERE id = $1`,
            [planId],
        );
        res.json({
            success: true,
            message: `MetricAi limits updated for ${planCheck.rows[0].name}`,
            data: updated.rows[0],
        });
    } catch (error: any) {
        console.error("Admin update AI limits error:", error);
        res.status(500).json({ success: false, error: error.message || "Failed to update AI limits" });
    }
});

// ============================================================================
// GROWTH — site wishlist, email subscribers, notification campaigns
// (gated by the 'manage_growth' permission)
// ============================================================================

import {
  SUBSCRIBER_CATEGORIES,
  sendCategoryCampaign,
  normalizeCategories,
} from "../services/siteGrowth";

protectedRouter.get("/growth/categories", requirePermission('manage_growth'), async (_req: AuthenticatedAdminRequest, res) => {
    res.json({ success: true, data: SUBSCRIBER_CATEGORIES });
});

protectedRouter.get("/growth/overview", requirePermission('manage_growth'), async (_req: AuthenticatedAdminRequest, res) => {
    try {
        const wishlistRes = await query(`SELECT COUNT(*)::int AS total FROM site_wishlist_entries`);
        const subscribersRes = await query(`SELECT COUNT(*)::int AS total FROM site_subscribers WHERE is_active = TRUE`);
        const perCategory = await query(
            `SELECT c AS category, COUNT(*)::int AS total
             FROM site_subscribers, unnest(categories) AS c
             WHERE is_active = TRUE
             GROUP BY c ORDER BY total DESC`
        );
        const campaignsRes = await query(
            `SELECT COUNT(*)::int AS total, COALESCE(SUM(sent_count), 0)::int AS emails_sent FROM site_email_campaigns`
        );
        const last7 = await query(
            `SELECT COUNT(*)::int AS total FROM site_wishlist_entries WHERE created_at > CURRENT_TIMESTAMP - INTERVAL '7 days'`
        );
        res.json({
            success: true,
            data: {
                wishlist_total: wishlistRes.rows[0].total,
                wishlist_last_7_days: last7.rows[0].total,
                subscribers_total: subscribersRes.rows[0].total,
                subscribers_per_category: perCategory.rows,
                campaigns_total: campaignsRes.rows[0].total,
                emails_sent_total: campaignsRes.rows[0].emails_sent,
            },
        });
    } catch (error: any) {
        console.error("Admin growth overview error:", error);
        res.status(500).json({ success: false, error: error.message || "Failed to load growth overview" });
    }
});

/**
 * @swagger
 * /admin/growth/wishlist:
 *   get:
 *     summary: List all Personal wishlist entries (searchable, paginated)
 *     tags: [Admin]
 */
protectedRouter.get("/growth/wishlist", requirePermission('manage_growth'), async (req: AuthenticatedAdminRequest, res) => {
    try {
        const search = String(req.query.search || "").trim();
        const page = Math.max(1, parseInt(String(req.query.page || "1"), 10) || 1);
        const limit = Math.min(200, Math.max(1, parseInt(String(req.query.limit || "50"), 10) || 50));
        const offset = (page - 1) * limit;

        const params: unknown[] = [];
        let where = "";
        if (search) {
            params.push(`%${search}%`);
            where = `WHERE name ILIKE $1 OR email ILIKE $1 OR note ILIKE $1`;
        }

        const totalRes = await query(`SELECT COUNT(*)::int AS total FROM site_wishlist_entries ${where}`, params);
        const rowsRes = await query(
            `SELECT id, name, email, features, note, source, welcome_email_sent_at as "welcomeEmailSentAt", created_at as "createdAt"
             FROM site_wishlist_entries ${where}
             ORDER BY created_at DESC
             LIMIT ${limit} OFFSET ${offset}`,
            params,
        );
        res.json({
            success: true,
            data: {
                items: rowsRes.rows,
                total: totalRes.rows[0].total,
                page,
                limit,
            },
        });
    } catch (error: any) {
        console.error("Admin wishlist list error:", error);
        res.status(500).json({ success: false, error: error.message || "Failed to load wishlist" });
    }
});

protectedRouter.delete("/growth/wishlist/:id", requirePermission('manage_growth'), async (req: AuthenticatedAdminRequest, res) => {
    try {
        const result = await query(`DELETE FROM site_wishlist_entries WHERE id = $1 RETURNING id`, [req.params.id]);
        if (result.rows.length === 0) return res.status(404).json({ success: false, error: "Wishlist entry not found" });
        res.json({ success: true, message: "Wishlist entry removed" });
    } catch (error: any) {
        res.status(500).json({ success: false, error: error.message || "Failed to delete wishlist entry" });
    }
});

/**
 * @swagger
 * /admin/growth/subscribers:
 *   get:
 *     summary: List email subscribers (filter by category, searchable)
 *     tags: [Admin]
 */
protectedRouter.get("/growth/subscribers", requirePermission('manage_growth'), async (req: AuthenticatedAdminRequest, res) => {
    try {
        const search = String(req.query.search || "").trim();
        const category = String(req.query.category || "").trim();
        const page = Math.max(1, parseInt(String(req.query.page || "1"), 10) || 1);
        const limit = Math.min(200, Math.max(1, parseInt(String(req.query.limit || "50"), 10) || 50));
        const offset = (page - 1) * limit;

        const params: unknown[] = [];
        const clauses: string[] = [];
        if (search) {
            params.push(`%${search}%`);
            clauses.push(`(name ILIKE $${params.length} OR email ILIKE $${params.length})`);
        }
        if (category) {
            params.push(category);
            clauses.push(`$${params.length} = ANY(categories)`);
        }
        const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";

        const totalRes = await query(`SELECT COUNT(*)::int AS total FROM site_subscribers ${where}`, params);
        const rowsRes = await query(
            `SELECT id, name, email, categories, source, is_active as "isActive",
                    welcome_email_sent_at as "welcomeEmailSentAt", created_at as "createdAt"
             FROM site_subscribers ${where}
             ORDER BY created_at DESC
             LIMIT ${limit} OFFSET ${offset}`,
            params,
        );
        res.json({
            success: true,
            data: { items: rowsRes.rows, total: totalRes.rows[0].total, page, limit },
        });
    } catch (error: any) {
        console.error("Admin subscribers list error:", error);
        res.status(500).json({ success: false, error: error.message || "Failed to load subscribers" });
    }
});

/** Admin manually adds a subscriber. */
protectedRouter.post("/growth/subscribers", requirePermission('manage_growth'), async (req: AuthenticatedAdminRequest, res) => {
    try {
        const { addSubscriber, isValidEmail } = await import("../services/siteGrowth");
        const email = String(req.body?.email || "").trim();
        if (!isValidEmail(email)) return res.status(400).json({ success: false, error: "A valid email address is required" });
        const result = await addSubscriber({
            name: req.body?.name,
            email,
            categories: normalizeCategories(req.body?.categories).length
                ? normalizeCategories(req.body?.categories)
                : ["product_updates"],
            source: "admin",
        });
        res.json({ success: true, data: result, message: "Subscriber added" });
    } catch (error: any) {
        res.status(400).json({ success: false, error: error.message || "Could not add subscriber" });
    }
});

/** Update a subscriber's categories / active flag. */
protectedRouter.put("/growth/subscribers/:id", requirePermission('manage_growth'), async (req: AuthenticatedAdminRequest, res) => {
    try {
        const sets: string[] = [];
        const params: unknown[] = [];
        if (Array.isArray(req.body?.categories)) {
            const cats = normalizeCategories(req.body.categories);
            params.push(cats);
            sets.push(`categories = $${params.length}`);
        }
        if (typeof req.body?.isActive === "boolean") {
            params.push(req.body.isActive);
            sets.push(`is_active = $${params.length}`);
        }
        if (sets.length === 0) return res.status(400).json({ success: false, error: "Nothing to update" });
        params.push(req.params.id);
        const result = await query(
            `UPDATE site_subscribers SET ${sets.join(", ")}, updated_at = CURRENT_TIMESTAMP WHERE id = $${params.length}
             RETURNING id, email, categories, is_active`,
            params,
        );
        if (result.rows.length === 0) return res.status(404).json({ success: false, error: "Subscriber not found" });
        res.json({ success: true, data: result.rows[0], message: "Subscriber updated" });
    } catch (error: any) {
        res.status(500).json({ success: false, error: error.message || "Failed to update subscriber" });
    }
});

protectedRouter.delete("/growth/subscribers/:id", requirePermission('manage_growth'), async (req: AuthenticatedAdminRequest, res) => {
    try {
        const result = await query(`DELETE FROM site_subscribers WHERE id = $1 RETURNING id`, [req.params.id]);
        if (result.rows.length === 0) return res.status(404).json({ success: false, error: "Subscriber not found" });
        res.json({ success: true, message: "Subscriber removed" });
    } catch (error: any) {
        res.status(500).json({ success: false, error: error.message || "Failed to delete subscriber" });
    }
});

/**
 * @swagger
 * /admin/growth/campaigns/send:
 *   post:
 *     summary: Send an email notification to every subscriber of a category
 *     tags: [Admin]
 */
protectedRouter.post("/growth/campaigns/send", requirePermission('manage_growth'), async (req: AuthenticatedAdminRequest, res) => {
    try {
        const result = await sendCategoryCampaign({
            category: req.body?.category,
            subject: req.body?.subject,
            bodyHtml: req.body?.bodyHtml,
            createdBy: req.admin!.adminId,
        });
        res.json({
            success: true,
            message: `Campaign sent — ${result.sent}/${result.recipients} delivered`,
            data: result,
        });
    } catch (error: any) {
        res.status(400).json({ success: false, error: error.message || "Campaign failed" });
    }
});

protectedRouter.get("/growth/campaigns", requirePermission('manage_growth'), async (req: AuthenticatedAdminRequest, res) => {
    try {
        const page = Math.max(1, parseInt(String(req.query.page || "1"), 10) || 1);
        const limit = Math.min(100, Math.max(1, parseInt(String(req.query.limit || "25"), 10) || 25));
        const offset = (page - 1) * limit;
        const totalRes = await query(`SELECT COUNT(*)::int AS total FROM site_email_campaigns`);
        const rowsRes = await query(
            `SELECT id, category, subject, recipients_count as "recipientsCount", sent_count as "sentCount",
                    failed_count as "failedCount", created_at as "createdAt", completed_at as "completedAt"
             FROM site_email_campaigns
             ORDER BY created_at DESC
             LIMIT ${limit} OFFSET ${offset}`,
        );
        res.json({ success: true, data: { items: rowsRes.rows, total: totalRes.rows[0].total, page, limit } });
    } catch (error: any) {
        res.status(500).json({ success: false, error: error.message || "Failed to load campaigns" });
    }
});

// ---------------------------------------------------------------------------
// Revenue features — admin management
// ---------------------------------------------------------------------------

/**
 * MetricAi Credit Packs CRUD. Pack prices are global; per-plan discounts are
 * configured on the plan itself (ai_credit_discount_percent via /admin/pricing).
 */
protectedRouter.get("/ai-credit-packs", requirePermission('manage_plans', 'manage_finance'), async (req: AuthenticatedAdminRequest, res) => {
    try {
        const rows = await query(`SELECT * FROM ai_credit_packs ORDER BY sort_order ASC, price ASC`);
        const stats = await query(
            `SELECT COALESCE(SUM(amount), 0) AS revenue, COUNT(*)::int AS purchases
             FROM ai_credit_purchases WHERE status = 'success'`
        );
        res.json({ success: true, packs: rows.rows, stats: stats.rows[0] });
    } catch (error: any) {
        res.status(500).json({ success: false, error: error.message || "Failed to load AI credit packs" });
    }
});

protectedRouter.post("/ai-credit-packs", requirePermission('manage_plans', 'manage_finance'), async (req: AuthenticatedAdminRequest, res) => {
    try {
        const { name, credits, price, currency, is_active, sort_order } = req.body || {};
        if (!name || !credits || !price) return res.status(400).json({ success: false, error: "name, credits and price are required" });
        const rows = await query(
            `INSERT INTO ai_credit_packs (name, credits, price, currency, is_active, sort_order)
             VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
            [name, Math.round(Number(credits)), Number(price), currency || 'NGN', is_active ?? true, sort_order ?? 0]
        );
        res.json({ success: true, pack: rows.rows[0] });
    } catch (error: any) {
        res.status(500).json({ success: false, error: error.message || "Failed to create AI credit pack" });
    }
});

protectedRouter.put("/ai-credit-packs/:id", requirePermission('manage_plans', 'manage_finance'), async (req: AuthenticatedAdminRequest, res) => {
    try {
        const { id } = req.params;
        const { name, credits, price, currency, is_active, sort_order } = req.body || {};
        const rows = await query(
            `UPDATE ai_credit_packs SET
                name = COALESCE($2, name),
                credits = COALESCE($3, credits),
                price = COALESCE($4, price),
                currency = COALESCE($5, currency),
                is_active = COALESCE($6, is_active),
                sort_order = COALESCE($7, sort_order),
                updated_at = CURRENT_TIMESTAMP
             WHERE id = $1 RETURNING *`,
            [id, name || null, credits != null ? Math.round(Number(credits)) : null, price != null ? Number(price) : null,
             currency || null, is_active ?? null, sort_order ?? null]
        );
        if (rows.rows.length === 0) return res.status(404).json({ success: false, error: "Pack not found" });
        res.json({ success: true, pack: rows.rows[0] });
    } catch (error: any) {
        res.status(500).json({ success: false, error: error.message || "Failed to update AI credit pack" });
    }
});

protectedRouter.delete("/ai-credit-packs/:id", requirePermission('manage_plans', 'manage_finance'), async (req: AuthenticatedAdminRequest, res) => {
    try {
        const { id } = req.params;
        const rows = await query(`DELETE FROM ai_credit_packs WHERE id = $1 RETURNING id`, [id]);
        if (rows.rows.length === 0) return res.status(404).json({ success: false, error: "Pack not found" });
        res.json({ success: true, message: "Pack deleted" });
    } catch (error: any) {
        res.status(500).json({ success: false, error: error.message || "Failed to delete AI credit pack" });
    }
});

/** Platform-wide Payment Links overview (admin). */
protectedRouter.get("/payment-links", requirePermission('manage_plans', 'manage_finance'), async (req: AuthenticatedAdminRequest, res) => {
    try {
        const summary = await query(
            `SELECT COUNT(*)::int AS total_links,
                    COALESCE(SUM(CASE WHEN is_active THEN 1 ELSE 0 END), 0)::int AS active_links
             FROM payment_links`
        );
        const payments = await query(
            `SELECT COALESCE(SUM(amount), 0) AS gross, COALESCE(SUM(fee), 0) AS fees, COALESCE(SUM(net_amount), 0) AS net,
                    COUNT(*)::int AS transactions
             FROM payment_link_payments WHERE status = 'success'`
        );
        const recent = await query(
            `SELECT q.transaction_reference, q.amount, q.fee, q.net_amount, q.currency, q.status,
                    q.payer_name, q.payer_email, q.payment_provider, q.created_at,
                    l.title AS link_title, b.name AS business_name
             FROM payment_link_payments q
             JOIN payment_links l ON l.id = q.link_id
             LEFT JOIN businesses b ON b.id = q.business_id
             ORDER BY q.created_at DESC LIMIT 50`
        );
        res.json({ success: true, summary: summary.rows[0], payments: payments.rows[0], recent: recent.rows });
    } catch (error: any) {
        res.status(500).json({ success: false, error: error.message || "Failed to load payment links overview" });
    }
});

/**
 * @openapi
 * /admin/invoices:
 *   get:
 *     summary: Platform-wide Smart Invoices overview (revenue, volumes, recent payments)
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Invoice summary + payments + recent activity
 */
protectedRouter.get("/invoices", requirePermission('manage_plans', 'manage_finance'), async (req: AuthenticatedAdminRequest, res) => {
    try {
        const summary = await query(
            `SELECT COUNT(*)::int AS total_invoices,
                    COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0)::int AS pending_invoices,
                    COALESCE(SUM(CASE WHEN status = 'paid' THEN 1 ELSE 0 END), 0)::int AS paid_invoices
             FROM invoices`
        );
        const payments = await query(
            `SELECT COALESCE(SUM(amount), 0) AS gross, COALESCE(SUM(fee), 0) AS fees, COALESCE(SUM(net_amount), 0) AS net,
                    COUNT(*)::int AS transactions
             FROM invoice_payments WHERE status = 'success'`
        );
        const recent = await query(
            `SELECT q.transaction_reference, q.amount, q.fee, q.net_amount, q.currency, q.status,
                    q.payer_name, q.payer_email, q.payment_provider, q.created_at,
                    i.invoice_number, i.client_name, b.name AS business_name
             FROM invoice_payments q
             JOIN invoices i ON i.id = q.invoice_id
             LEFT JOIN businesses b ON b.id = q.business_id
             ORDER BY q.created_at DESC LIMIT 50`
        );
        res.json({ success: true, summary: summary.rows[0], payments: payments.rows[0], recent: recent.rows });
    } catch (error: any) {
        res.status(500).json({ success: false, error: error.message || "Failed to load invoices overview" });
    }
});

/**
 * @openapi
 * /admin/store:
 *   get:
 *     summary: Platform-wide Storefront overview (products, orders, order-fee revenue, recent orders)
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Store summary + money stats + recent activity
 */
protectedRouter.get("/store", requirePermission('manage_plans', 'manage_finance'), async (req: AuthenticatedAdminRequest, res) => {
    try {
        const summary = await query(
            `SELECT COUNT(*)::int AS total_products,
                    COALESCE(SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END), 0)::int AS active_products
             FROM store_products`
        );
        const orders = await query(
            `SELECT COUNT(*)::int AS total_orders,
                    COALESCE(SUM(CASE WHEN status IN ('paid','fulfilled') THEN 1 ELSE 0 END), 0)::int AS paid_orders,
                    COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0)::int AS pending_orders,
                    COALESCE(SUM(CASE WHEN status IN ('paid','fulfilled') THEN total ELSE 0 END), 0) AS gross,
                    COALESCE(SUM(CASE WHEN status IN ('paid','fulfilled') THEN fee ELSE 0 END), 0) AS revenue
             FROM store_orders`
        );
        const recent = await query(
            `SELECT o.order_number, o.customer_name, o.total, o.fee, o.currency, o.status, o.payment_provider, o.created_at,
                    b.name AS business_name
             FROM store_orders o
             LEFT JOIN businesses b ON b.id = o.business_id
             ORDER BY o.created_at DESC LIMIT 50`
        );
        res.json({ success: true, summary: summary.rows[0], orders: orders.rows[0], recent: recent.rows });
    } catch (error: any) {
        res.status(500).json({ success: false, error: error.message || "Failed to load store overview" });
    }
});

/**
 * @openapi
 * /admin/subscriptions:
 *   get:
 *     summary: Platform-wide Recurring Billing overview (plans, subscribers, charge-fee revenue, recent charges)
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Subscription summary + money stats + recent activity
 */
protectedRouter.get("/subscriptions", requirePermission('manage_plans', 'manage_finance'), async (req: AuthenticatedAdminRequest, res) => {
    try {
        const summary = await query(
            `SELECT COUNT(*)::int AS total_plans,
                    COALESCE(SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END), 0)::int AS active_plans
             FROM customer_subscription_plans`
        );
        const subscribers = await query(
            `SELECT COUNT(*)::int AS total_subscribers,
                    COALESCE(SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END), 0)::int AS active_subscribers,
                    COALESCE(SUM(CASE WHEN status = 'past_due' THEN 1 ELSE 0 END), 0)::int AS past_due,
                    COALESCE(SUM(CASE WHEN status = 'cancelled' THEN 1 ELSE 0 END), 0)::int AS cancelled
             FROM customer_subscribers`
        );
        const money = await query(
            `SELECT COALESCE(SUM(CASE WHEN status = 'success' THEN amount ELSE 0 END), 0) AS gross,
                    COALESCE(SUM(CASE WHEN status = 'success' THEN fee ELSE 0 END), 0) AS revenue,
                    COALESCE(SUM(CASE WHEN status = 'success' THEN net_amount ELSE 0 END), 0) AS net,
                    COUNT(*)::int AS successful_charges
             FROM subscription_charges`
        );
        const recent = await query(
            `SELECT c.reference, c.amount, c.fee, c.net_amount, c.currency, c.status, c.charge_path, c.created_at,
                    s.customer_name, s.customer_email, p.name AS plan_name, p.interval,
                    b.name AS business_name
             FROM subscription_charges c
             JOIN customer_subscribers s ON s.id = c.subscriber_id
             JOIN customer_subscription_plans p ON p.id = c.plan_id
             LEFT JOIN businesses b ON b.id = c.business_id
             ORDER BY c.created_at DESC LIMIT 50`
        );
        res.json({ success: true, summary: summary.rows[0], subscribers: subscribers.rows[0], money: money.rows[0], recent: recent.rows });
    } catch (error: any) {
        res.status(500).json({ success: false, error: error.message || "Failed to load subscriptions overview" });
    }
});

// ============================================================================
// REQUEST LOGS (Activity Logs screen) — every API call from BOTH the user app
// and this admin panel, with encrypted-at-rest payloads. Filter by actor
// (email/phone/name), type (admin/user), method, status, date range.
// ============================================================================

/**
 * @swagger
 * /admin/request-logs:
 *   get:
 *     summary: Query the encrypted API request log trail
 *     tags: [Admin]
 *     security: [ { bearerAuth: [] } ]
 */
protectedRouter.get("/request-logs", requirePermission("view_request_logs"), async (req: AuthenticatedAdminRequest, res) => {
    try {
      const {
        type = "all", // all | admin | user
        search = "",
        method = "",
        path = "",
        status = "",
        startDate = "",
        endDate = "",
        page = "1",
        limit = "25",
      } = req.query as Record<string, string>;

      const pageNum = Math.max(1, parseInt(String(page), 10) || 1);
      const limitNum = Math.min(200, Math.max(1, parseInt(String(limit), 10) || 25));
      const offset = (pageNum - 1) * limitNum;

      const where: string[] = [];
      const params: any[] = [];
      const push = (val: any) => {
        params.push(val);
        return `$${params.length}`;
      };

      if (type === "admin" || type === "user") {
        where.push(`l.user_type = ${push(type)}`);
      }
      if (method) {
        where.push(`l.method = ${push(String(method).toUpperCase())}`);
      }
      if (path) {
        where.push(`l.path ILIKE ${push("%" + path + "%")}`);
      }
      if (status) {
        // Accept a class (2xx/4xx/5xx) or an exact code (401).
        const statusStr = String(status);
        const classMatch = statusStr.match(/^([2-5])xx$/i);
        if (classMatch) {
          const lo = Number(classMatch[1]) * 100;
          where.push(`l.status_code >= ${lo} AND l.status_code < ${lo + 100}`);
        } else if (/^\d{3}$/.test(statusStr)) {
          where.push(`l.status_code = ${push(Number(statusStr))}`);
        }
      }
      if (startDate) {
        where.push(`l.created_at >= ${push(`${startDate} 00:00:00`)}::timestamptz`);
      }
      if (endDate) {
        where.push(`l.created_at <= ${push(`${endDate} 23:59:59`)}::timestamptz`);
      }
      const s = String(search || "").trim();
      if (s) {
        const like = `%${s}%`;
        // Actor search spans business users (users table) and platform admins.
        where.push(
          `(
            u.email ILIKE ${push(like)} OR u.phone_number ILIKE ${push(like)} OR u.name ILIKE ${push(like)}
            OR pa.email ILIKE ${push(like)} OR pa.name ILIKE ${push(like)}
            OR l.path ILIKE ${push(like)}
          )`,
        );
      }

      const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";

      const totalRes = await query(
        `SELECT COUNT(*)::int AS total
         FROM api_request_logs l
         LEFT JOIN users u ON u.id = l.user_id
         LEFT JOIN platform_admins pa ON pa.id = l.user_id
         ${whereSql}`,
        params,
      );
      const total = totalRes.rows[0]?.total || 0;

      const logsRes = await query(
        `SELECT l.id, l.user_type AS "userType", l.user_id AS "userId", l.business_id AS "businessId",
                l.method, l.path, l.status_code AS "statusCode", l.duration_ms AS "durationMs",
                l.ip, l.user_agent AS "userAgent",
                (l.request_payload IS NOT NULL OR l.response_payload IS NOT NULL) AS "hasPayload",
                l.encrypted,
                l.created_at AS "createdAt",
                u.name AS "userName", u.email AS "userEmail", u.phone_number AS "userPhone",
                pa.email AS "adminEmail", pa.name AS "adminName"
         FROM api_request_logs l
         LEFT JOIN users u ON u.id = l.user_id
         LEFT JOIN platform_admins pa ON pa.id = l.user_id
         ${whereSql}
         ORDER BY l.created_at DESC
         LIMIT ${limitNum} OFFSET ${offset}`,
        params,
      );

      const logs = logsRes.rows.map((r: any) => ({
        ...r,
        userEmail: r.userEmail || r.adminEmail || null,
        userName: r.userName || r.adminName || null,
        adminEmail: undefined,
        adminName: undefined,
      }));

      res.json({
        success: true,
        data: { logs, total, page: pageNum, pages: Math.max(1, Math.ceil(total / limitNum)) },
      });
    } catch (error: any) {
      console.error("Admin request-logs list error:", error);
      res.status(500).json({ success: false, error: error.message || "Failed to load request logs" });
    }
  });

protectedRouter.get("/request-logs/stats", requirePermission("view_request_logs"), async (req: AuthenticatedAdminRequest, res) => {
    try {
      const result = await query(`
        SELECT
          COUNT(*) FILTER (WHERE created_at >= CURRENT_DATE)::int AS today,
          COUNT(*)::int AS total,
          COUNT(*) FILTER (WHERE user_type = 'admin')::int AS "adminActions",
          COUNT(*) FILTER (WHERE user_type = 'user')::int AS "userActions",
          COUNT(*) FILTER (WHERE status_code >= 400 AND created_at >= NOW() - INTERVAL '24 hours')::int AS "errors24h"
        FROM api_request_logs
      `);
      res.json({ success: true, data: result.rows[0] || { today: 0, total: 0, adminActions: 0, userActions: 0, errors24h: 0 } });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error.message || "Failed to load request log stats" });
    }
  });

protectedRouter.get("/request-logs/:id", requirePermission("view_request_logs"), async (req: AuthenticatedAdminRequest, res) => {
    try {
      const { id } = req.params;
      const logRes = await query(
        `SELECT l.*, u.name AS "userName", u.email AS "userEmail", u.phone_number AS "userPhone",
                pa.email AS "adminEmail", pa.name AS "adminName"
         FROM api_request_logs l
         LEFT JOIN users u ON u.id = l.user_id
         LEFT JOIN platform_admins pa ON pa.id = l.user_id
         WHERE l.id = $1`,
        [id],
      );
      if (logRes.rows.length === 0) {
        return res.status(404).json({ success: false, error: "Log entry not found" });
      }
      const row = logRes.rows[0];
      res.json({
        success: true,
        data: {
          ...row,
          userType: row.user_type,
          userId: row.user_id,
          businessId: row.business_id,
          statusCode: row.status_code,
          durationMs: row.duration_ms,
          userAgent: row.user_agent,
          // Payload bodies in their STORED form (ciphertext when encrypted).
          // The admin UI renders them in the payload sections and shows the
          // Decrypt action for encrypted rows; plaintext arrives only through
          // POST /request-logs/:id/decrypt.
          requestBody: row.request_payload ?? null,
          responseBody: row.response_payload ?? null,
          requestPayload: row.request_payload ?? null,
          responsePayload: row.response_payload ?? null,
          encrypted: !!row.encrypted,
          userEmail: row.userEmail || row.adminEmail || null,
          userName: row.userName || row.adminName || null,
          createdAt: row.created_at,
        },
      });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error.message || "Failed to load request log" });
    }
  });

/**
 * Clear the request-log trail. Permission-gated; supports three modes:
 *   scope=old   -> delete everything older than 24h (default)
 *   scope=all   -> wipe the whole table
 *   scope=range -> delete between startDate/endDate (inclusive)
 * Returns the number of deleted rows.
 */
protectedRouter.post("/request-logs/clear", requirePermission("decrypt_request_logs"), async (req: AuthenticatedAdminRequest, res) => {
    try {
      const scope = String((req.body as any)?.scope || "old").toLowerCase();
      let result: { rowCount?: number | null };
      if (scope === "all") {
        result = await query(`DELETE FROM api_request_logs`);
      } else if (scope === "range") {
        const startDate = String((req.body as any)?.startDate || "").slice(0, 10);
        const endDate = String((req.body as any)?.endDate || "").slice(0, 10);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
          return res.status(400).json({ success: false, error: "startDate and endDate (YYYY-MM-DD) are required for scope=range" });
        }
        result = await query(
          `DELETE FROM api_request_logs
           WHERE created_at >= $1::timestamptz AND created_at < ($2::date + INTERVAL '1 day')`,
          [`${startDate} 00:00:00`, endDate],
        );
      } else {
        result = await query(`DELETE FROM api_request_logs WHERE created_at < NOW() - INTERVAL '24 hours'`);
      }
      const deleted = result.rowCount || 0;
      console.log(`[admin] request-logs cleared by admin ${req.admin?.adminId}: scope=${scope} deleted=${deleted}`);
      res.json({ success: true, data: { deleted, scope } });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error.message || "Failed to clear request logs" });
    }
  });

/**
 * Decrypt a single log entry's request/response payloads. Requires the
 * `decrypt_request_logs` permission (super-admins bypass). The response
 * contains the PLAINTEXT bodies — this is the ONLY place the platform
 * exposes them.
 */
protectedRouter.post("/request-logs/:id/decrypt", requirePermission("decrypt_request_logs"), async (req: AuthenticatedAdminRequest, res) => {
    try {
      const { id } = req.params;
      const logRes = await query(`SELECT * FROM api_request_logs WHERE id = $1`, [id]);
      if (logRes.rows.length === 0) {
        return res.status(404).json({ success: false, error: "Log entry not found" });
      }
      const row = logRes.rows[0];
      if (!row.encrypted) {
        return res.json({
          success: true,
          data: { requestBody: row.request_payload, responseBody: row.response_payload },
        });
      }
      const { decryptString } = await import("../lib/payload-crypto");
      const requestBody = row.request_payload ? decryptString(row.request_payload) : null;
      const responseBody = row.response_payload ? decryptString(row.response_payload) : null;
      if (row.request_payload && requestBody === null) {
        return res.status(409).json({
          success: false,
          error: "Payload cannot be decrypted with the current PAYLOAD_ENCRYPTION_KEY (key may have been rotated)",
          code: "DECRYPT_KEY_MISMATCH",
        });
      }
      res.json({ success: true, data: { requestBody, responseBody } });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error.message || "Failed to decrypt request log" });
    }
  });


// ============================================================================
// LOCKED / BLOCKED ACCOUNTS — login lockout escalation. 5 failed passwords
// lock an account for 30 minutes; after 3 lock cycles the account is blocked
// until support (here) resolves it.
// ============================================================================

protectedRouter.get("/locked-accounts", requirePermission("view_dashboard"), async (req: AuthenticatedAdminRequest, res) => {
    try {
        const { search = "", status = "all" } = req.query as Record<string, string>;
        const params: any[] = [];
        const where: string[] = [];
        let having = "";
        if (status === "blocked") {
            where.push("u.account_blocked = TRUE");
        } else if (status === "locked") {
            where.push("u.account_blocked = FALSE AND u.locked_until > NOW()");
        } else if (status === "attempts") {
            where.push("u.account_blocked = FALSE AND (u.locked_until IS NULL OR u.locked_until <= NOW()) AND u.failed_login_attempts > 0");
        } else {
            where.push("(u.account_blocked = TRUE OR u.locked_until > NOW() OR u.failed_login_attempts > 0)");
        }
        if (search) {
            params.push(`%${search}%`);
            where.push(`(u.email ILIKE $${params.length} OR u.name ILIKE $${params.length})`);
        }
        having = where.length ? `WHERE ${where.join(" AND ")}` : "";
        const result = await query(
            `SELECT u.id, u.email, u.name, u.business_id as "businessId",
                    u.failed_login_attempts AS "failedAttempts",
                    u.lock_count AS "lockCount",
                    u.locked_until AS "lockedUntil",
                    u.account_blocked AS "blocked",
                    u.blocked_at AS "blockedAt",
                    (SELECT MAX(la.created_at) FROM login_attempts la WHERE la.email = u.email) AS "lastLoginAt",
                    CASE
                        WHEN u.account_blocked THEN 'blocked'
                        WHEN u.locked_until > NOW() THEN 'locked'
                        ELSE 'failed_attempts'
                    END AS status
             FROM users u
             ${having}
             ORDER BY u.account_blocked DESC, u.locked_until DESC NULLS LAST, u.failed_login_attempts DESC
             LIMIT 200`,
            params,
        );
        res.json({ success: true, data: { accounts: result.rows } });
    } catch (error: any) {
        res.status(500).json({ success: false, error: error.message || "Failed to load locked accounts" });
    }
});

/**
 * POST /admin/locked-accounts/:userId/resolve — unlock AND unblock: clears the
 * attempt counter, the lock window and the permanent block flag.
 */
protectedRouter.post("/locked-accounts/:userId/resolve", requirePermission("manage_team"), async (req: AuthenticatedAdminRequest, res) => {
    try {
        const { userId } = req.params;
        const result = await query(
            `UPDATE users
             SET failed_login_attempts = 0,
                 locked_until = NULL,
                 account_blocked = FALSE,
                 blocked_at = NULL,
                 lock_count = 0
             WHERE id = $1
             RETURNING id, email, name, account_blocked, locked_until, lock_count`,
            [userId],
        );
        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, error: "Account not found" });
        }
        const row = result.rows[0];
        // Notify the user their access was restored (best-effort).
        try {
            const { sendEmail } = await import("../services/email");
            const logoUrl = process.env.APP_LOGO_URL || "https://metricorex.com/Assets/logo.png";
            await sendEmail(
                row.email,
                row.name || "User",
                "Your Metricorex account has been reactivated",
                `<html><body style="font-family:'Segoe UI',Tahoma,sans-serif;background:#f3f4f6;padding:40px 0;">
                 <div style="max-width:600px;margin:0 auto;background:#fff;padding:40px;border-radius:12px;">
                 <div style="text-align:center;margin-bottom:24px;"><img src="${logoUrl}" alt="Metricorex" style="max-width:160px;"/></div>
                 <h1 style="color:#111827;font-size:22px;text-align:center;">Account Reactivated</h1>
                 <p style="color:#374151;font-size:15px;line-height:1.6;">Good news — our support team has reactivated your account after the recent sign-in issues. You can sign in again now.</p>
                 <p style="color:#6b7280;font-size:13px;">If you did not request this, please contact support immediately.</p>
                 </div></body></html>`,
            );
        } catch {}
        res.json({ success: true, message: "Account unlocked and reactivated", data: row });
    } catch (error: any) {
        res.status(500).json({ success: false, error: error.message || "Failed to resolve account" });
    }
});

/* ═══════════════════════════════════════════════════════════════════════════
 * ACCOUNT DELETION REQUESTS (GDPR erasure queue)
 * Requests are filed from the public site, CONFIRMED by the email owner,
 * then reviewed here. Completing a request runs the standard deletion:
 * PII anonymized in place, status='deleted' (login blocked), sessions and
 * push devices revoked, financial records retained (legal retention) with
 * referential integrity. See server/lib/account-deletion.ts for the contract.
 * ═══════════════════════════════════════════════════════════════════════════ */
import {
  executeAccountDeletion,
  rejectDeletionRequest,
} from "../lib/account-deletion";

protectedRouter.get("/account-deletion/requests", requirePermission("view_dashboard"), async (req: AuthenticatedAdminRequest, res) => {
    try {
        const status = typeof req.query.status === "string" ? req.query.status : "";
        const allowed = ["pending", "confirmed", "completed", "rejected", "cancelled"];
        const params: unknown[] = [];
        let where = "";
        if (allowed.includes(status)) {
            params.push(status);
            where = `WHERE r.status = $${params.length}`;
        }
        const result = await query(
            `SELECT r.id, r.email, r.reason, r.status, r.requested_ip,
                    r.confirmed_at, r.processed_at, r.note,
                    r.created_at AS requested_at,
                    u.id AS user_id, u.name AS user_name, u.role AS user_role,
                    u.status AS user_status,
                    b.name AS business_name, b.id AS business_id,
                    (SELECT COUNT(*)::int FROM users m
                      WHERE m.business_id = u.business_id AND m.id <> u.id AND m.status = 'active')
                      AS active_teammates
               FROM account_delete_requests r
          LEFT JOIN users u ON LOWER(u.email) = LOWER(r.email)
          LEFT JOIN businesses b ON b.id = u.business_id
               ${where}
           ORDER BY CASE r.status WHEN 'confirmed' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END,
                    r.created_at DESC
              LIMIT 200`,
            params,
        );
        res.json({ success: true, data: { requests: result.rows } });
    } catch (error: any) {
        res.status(500).json({ success: false, error: error.message || "Failed to load deletion requests" });
    }
});

protectedRouter.post("/account-deletion/requests/:id/complete", requirePermission("manage_admins"), async (req: AuthenticatedAdminRequest, res) => {
    try {
        const adminId = req.admin?.adminId;
        if (!adminId) return res.status(401).json({ success: false, error: "Unauthorized" });
        const result = await executeAccountDeletion(String(req.params.id || ""), adminId);
        if (!result.ok) {
            return res.status(409).json({ success: false, error: result.error || "Could not complete deletion" });
        }
        res.json({ success: true, message: result.message, data: result.summary });
    } catch (error: any) {
        res.status(500).json({ success: false, error: error.message || "Failed to delete account" });
    }
});

protectedRouter.post("/account-deletion/requests/:id/reject", requirePermission("manage_admins"), async (req: AuthenticatedAdminRequest, res) => {
    try {
        const adminId = req.admin?.adminId;
        if (!adminId) return res.status(401).json({ success: false, error: "Unauthorized" });
        const note = typeof req.body?.note === "string" ? req.body.note : null;
        const result = await rejectDeletionRequest(String(req.params.id || ""), adminId, note);
        if (!result.ok) {
            return res.status(404).json({ success: false, error: "Request not found or already processed" });
        }
        res.json({ success: true, message: "Request rejected and user notified" });
    } catch (error: any) {
        res.status(500).json({ success: false, error: error.message || "Failed to reject request" });
    }
});

/* ═══════════════════════════════════════════════════════════════════════════
 * BUSINESS KYC UPGRADE REVIEW (Registered vs Non-Registered businesses)
 * ═══════════════════════════════════════════════════════════════════════════ */

// List submissions (filter by status, paginated)
protectedRouter.get("/business-kyc/submissions", requirePermission("manage_businesses"), async (req: AuthenticatedAdminRequest, res) => {
    try {
        const status = String(req.query.status || "all");
        const page = Math.max(1, parseInt(String(req.query.page || "1"), 10) || 1);
        const limit = Math.min(100, Math.max(1, parseInt(String(req.query.limit || "20"), 10) || 20));
        const offset = (page - 1) * limit;
        const params: any[] = [];
        let where = "";
        if (status !== "all") {
            params.push(status);
            where = `WHERE s.status = $${params.length}`;
        }
        const rowsRes = await query(
            `SELECT s.id, s.business_id, s.user_id, s.registration_type, s.registration_type_label,
                    s.business_description, s.documents, s.status, s.admin_notes, s.reviewed_at, s.created_at,
                    b.name AS business_name, b.email AS business_email, b.industry AS business_industry,
                    COALESCE(b.registration_category, 'non_registered') AS registration_category,
                    b.business_registration_type,
                    u.name AS submitted_by_name, u.email AS submitted_by_email
               FROM business_kyc_submissions s
               JOIN businesses b ON b.id = s.business_id
               LEFT JOIN users u ON u.id = s.user_id
               ${where}
              ORDER BY s.created_at DESC
              LIMIT ${limit} OFFSET ${offset}`,
            params,
        );
        const countRes = await query(
            `SELECT COUNT(*)::int AS total FROM business_kyc_submissions s ${where}`,
            params,
        );
        res.json({
            success: true,
            data: {
                submissions: rowsRes.rows,
                pagination: { page, limit, total: countRes.rows[0]?.total || 0, totalPages: Math.max(1, Math.ceil((countRes.rows[0]?.total || 0) / limit)) },
            },
        });
    } catch (error: any) {
        res.status(500).json({ success: false, error: error.message || "Failed to load business KYC submissions" });
    }
});

// Submission detail
protectedRouter.get("/business-kyc/submissions/:id", requirePermission("manage_businesses"), async (req: AuthenticatedAdminRequest, res) => {
    try {
        const rowRes = await query(
            `SELECT s.*, b.name AS business_name, b.email AS business_email, b.industry AS business_industry,
                    COALESCE(b.registration_category, 'non_registered') AS registration_category,
                    b.created_at AS business_created_at,
                    u.name AS submitted_by_name, u.email AS submitted_by_email
               FROM business_kyc_submissions s
               JOIN businesses b ON b.id = s.business_id
               LEFT JOIN users u ON u.id = s.user_id
              WHERE s.id = $1 LIMIT 1`,
            [req.params.id],
        );
        if (!rowRes.rows.length) return res.status(404).json({ success: false, error: "Submission not found" });
        res.json({ success: true, data: { submission: rowRes.rows[0] } });
    } catch (error: any) {
        res.status(500).json({ success: false, error: error.message || "Failed to load submission" });
    }
});

// Approve → business becomes Registered (Verified)
protectedRouter.post("/business-kyc/submissions/:id/approve", requirePermission("manage_businesses"), async (req: AuthenticatedAdminRequest, res) => {
    try {
        const id = String(req.params.id || "");
        const adminId = (req as any).admin?.adminId || null;
        const rowRes = await query(`SELECT * FROM business_kyc_submissions WHERE id = $1 LIMIT 1`, [id]);
        const submission = rowRes.rows[0];
        if (!submission) return res.status(404).json({ success: false, error: "Submission not found" });
        if (submission.status !== "pending") {
            return res.status(409).json({ success: false, error: `Submission is already ${submission.status}` });
        }

        await query(
            `UPDATE business_kyc_submissions
                SET status = 'approved', reviewed_by = $2, reviewed_at = NOW(), updated_at = NOW(),
                    admin_notes = COALESCE(NULLIF($3, ''), admin_notes)
              WHERE id = $1`,
            [id, adminId, String((req.body as any)?.notes || "")],
        );
        await query(
            `UPDATE businesses
                SET registration_category = 'registered',
                    registration_category_updated_at = NOW()
              WHERE id = $1`,
            [submission.business_id],
        );

        // Notify owner: email + push (best effort).
        try {
            const ownerRes = await query(
                `SELECT u.email, u.name FROM users u WHERE u.id = $1 LIMIT 1`,
                [submission.user_id],
            );
            const owner = ownerRes.rows[0] || null;
            const bizRes = await query(`SELECT name FROM businesses WHERE id = $1 LIMIT 1`, [submission.business_id]);
            const bizName = bizRes.rows[0]?.name || "your business";
            if (owner?.email) {
                const { sendEmail } = await import("../services/email");
                const { buildEmailFooterHtml } = await import("../services/email-footer");
                const html = `
                  <h2>Your business is now Verified ✅</h2>
                  <p>Hi ${owner.name || "there"},</p>
                  <p>Your <b>${submission.registration_type_label || submission.registration_type}</b> registration for
                  <b>${bizName}</b> has been approved. Your transaction limits have been upgraded to the
                  <b>Registered Business</b> tier and your account now shows as a <b>Registered Business (Verified)</b>.</p>
                  ${buildEmailFooterHtml()}`;
                sendEmail(owner.email, owner.name || "Business owner", "Business KYC approved — Metricorex", html).catch(() => {});
            }
            const { sendPushToUsers } = await import("../services/push");
            if (submission.user_id) {
                sendPushToUsers(
                    [{ userId: String(submission.user_id || ""), businessId: String(submission.business_id || "") }],
                    {
                        title: "Business KYC approved 🎉",
                        body: `${bizName} is now a Registered Business (Verified). Higher transaction limits are active.`,
                        data: { type: "business-kyc", eventType: "approved", submissionId: id },
                    },
                    { inApp: true, type: "business_kyc", businessId: String(submission.business_id || "") },
                ).catch(() => {});
            }
        } catch {}

        res.json({ success: true, message: "Business KYC approved — business is now Registered (Verified)" });
    } catch (error: any) {
        res.status(500).json({ success: false, error: error.message || "Failed to approve submission" });
    }
});

// Reject with a mandatory reason → owner can resubmit
protectedRouter.post("/business-kyc/submissions/:id/reject", requirePermission("manage_businesses"), async (req: AuthenticatedAdminRequest, res) => {
    try {
        const id = String(req.params.id || "");
        const adminId = (req as any).admin?.adminId || null;
        const reason = String((req.body as any)?.reason || "").trim();
        if (!reason) return res.status(400).json({ success: false, error: "A rejection reason is required" });

        const rowRes = await query(`SELECT * FROM business_kyc_submissions WHERE id = $1 LIMIT 1`, [id]);
        const submission = rowRes.rows[0];
        if (!submission) return res.status(404).json({ success: false, error: "Submission not found" });
        if (submission.status !== "pending") {
            return res.status(409).json({ success: false, error: `Submission is already ${submission.status}` });
        }

        await query(
            `UPDATE business_kyc_submissions
                SET status = 'rejected', admin_notes = $2, reviewed_by = $3, reviewed_at = NOW(), updated_at = NOW()
              WHERE id = $1`,
            [id, reason, adminId],
        );

        try {
            const ownerRes = await query(`SELECT email, name FROM users WHERE id = $1 LIMIT 1`, [submission.user_id]);
            const owner = ownerRes.rows[0] || null;
            if (owner?.email) {
                const { sendEmail } = await import("../services/email");
                const { buildEmailFooterHtml } = await import("../services/email-footer");
                const html = `
                  <h2>Business KYC needs another look</h2>
                  <p>Hi ${owner.name || "there"},</p>
                  <p>Your business verification submission was not approved this time.</p>
                  <p><b>Reason:</b> ${reason}</p>
                  <p>You can update your documents and resubmit at any time from your dashboard.</p>
                  ${buildEmailFooterHtml()}`;
                sendEmail(owner.email, owner.name || "Business owner", "Business KYC update — Metricorex", html).catch(() => {});
            }
            const { sendPushToUsers } = await import("../services/push");
            if (submission.user_id) {
                sendPushToUsers(
                    [{ userId: String(submission.user_id || ""), businessId: String(submission.business_id || "") }],
                    {
                        title: "Business KYC rejected",
                        body: `Your business verification was rejected: ${reason.slice(0, 120)}`,
                        data: { type: "business-kyc", eventType: "rejected", submissionId: id },
                    },
                    { inApp: true, type: "business_kyc", businessId: String(submission.business_id || "") },
                ).catch(() => {});
            }
        } catch {}

        res.json({ success: true, message: "Business KYC rejected — the owner has been notified" });
    } catch (error: any) {
        res.status(500).json({ success: false, error: error.message || "Failed to reject submission" });
    }
});

/* ═══════════════════════════════════════════════════════════════════════════
 * TRANSACTION LIMITS per registration category (admin-editable)
 * ═══════════════════════════════════════════════════════════════════════════ */

protectedRouter.get("/transaction-limits", requirePermission("manage_businesses"), async (req: AuthenticatedAdminRequest, res) => {
    try {
        const rows = await query(
            `SELECT category, currency, single_transaction_limit, daily_limit, monthly_limit, updated_at
               FROM transaction_limits ORDER BY category`,
        );
        res.json({ success: true, data: { limits: rows.rows } });
    } catch (error: any) {
        res.status(500).json({ success: false, error: error.message || "Failed to load transaction limits" });
    }
});

protectedRouter.put("/transaction-limits", requirePermission("manage_businesses"), async (req: AuthenticatedAdminRequest, res) => {
    try {
        const body = (req.body || {}) as Record<string, { singleTransactionLimit?: number; dailyLimit?: number; monthlyLimit?: number; currency?: string }>;
        const adminId = (req as any).admin?.adminId || null;
        const validCategories = ["non_registered", "registered"];
        let updated = 0;
        for (const [category, vals] of Object.entries(body)) {
            if (!validCategories.includes(category)) continue;
            const single = Number((vals as any)?.singleTransactionLimit);
            const daily = Number((vals as any)?.dailyLimit);
            const monthly = Number((vals as any)?.monthlyLimit);
            const currency = String((vals as any)?.currency || "NGN").toUpperCase().slice(0, 3);
            if (!Number.isFinite(single) || single <= 0 || !Number.isFinite(daily) || daily <= 0 || !Number.isFinite(monthly) || monthly <= 0) {
                return res.status(400).json({ success: false, error: `Invalid limits for ${category} — all values must be positive numbers` });
            }
            if (daily < single || monthly < daily) {
                return res.status(400).json({ success: false, error: `Limits for ${category} must satisfy: monthly ≥ daily ≥ single` });
            }
            await query(
                `UPDATE transaction_limits
                    SET single_transaction_limit = $2, daily_limit = $3, monthly_limit = $4,
                        currency = $5, updated_by = $6, updated_at = NOW()
                  WHERE category = $1`,
                [category, single, daily, monthly, currency, adminId],
            );
            updated++;
        }
        if (!updated) return res.status(400).json({ success: false, error: "No valid categories in payload" });
        const rows = await query(`SELECT category, currency, single_transaction_limit, daily_limit, monthly_limit, updated_at FROM transaction_limits ORDER BY category`);
        res.json({ success: true, message: "Transaction limits updated", data: { limits: rows.rows } });
    } catch (error: any) {
        res.status(500).json({ success: false, error: error.message || "Failed to update transaction limits" });
    }
});

// ===========================================================================
// LEDGER ADJUSTMENTS — admin credit/debit corrections on the Platform
// (operational) and Revenue ledgers, for when a transaction doesn't balance.
//
// Every adjustment:
//   1. moves the balance through the SAME helpers the product code uses
//      (creditPlatformWallet / debitPlatformWallet / creditRevenueWallet /
//      debitRevenueWallet), so the ledger HISTORY rows are written exactly
//      like organic movements (balance + transactions row with the
//      adjustment reference), and
//   2. writes an immutable audit row into `ledger_adjustments` (who, when,
//      narration, before/after balances, reference) — surfaced on the admin
//      "Ledger Adjustments" page with filters + per-ledger summaries.
// Gated by `manage_finance`; overdraft debits are rejected unless
// `allowNegative` is explicitly true.
// ===========================================================================

type LedgerType = "platform" | "revenue";

/** Current balance of a ledger for one currency (0 + row created lazily). */
async function readLedgerBalance(ledgerType: LedgerType, currency: string): Promise<number> {
  if (ledgerType === "revenue") {
    const res = await query(`SELECT balance FROM platform_wallet WHERE currency = $1 LIMIT 1`, [currency]);
    return Number(res.rows[0]?.balance ?? 0);
  }
  // Platform operational wallet: the internal wallets row with no owner.
  const res = await query(
    `SELECT balance FROM wallets WHERE business_id IS NULL AND user_id IS NULL AND currency = $1 LIMIT 1`,
    [currency]
  );
  return Number(res.rows[0]?.balance ?? 0);
}

protectedRouter.get("/ledger-adjustments/balances", requirePermission("manage_finance"), async (req: AuthenticatedAdminRequest, res) => {
  try {
    const data: Record<string, any> = { platform: [], revenue: [] };
    const platform = await query(
      `SELECT currency, balance FROM wallets
        WHERE business_id IS NULL AND user_id IS NULL
        ORDER BY (currency = 'NGN') DESC, currency ASC`
    );
    data.platform = platform.rows.map((r: any) => ({ currency: r.currency, balance: Number(r.balance) }));
    const revenue = await query(`SELECT currency, balance FROM platform_wallet ORDER BY (currency = 'NGN') DESC, currency ASC`);
    data.revenue = revenue.rows.map((r: any) => ({ currency: r.currency, balance: Number(r.balance) }));
    res.json({ success: true, data });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message || "Failed to read ledger balances" });
  }
});

// ===========================================================================
// USER-WALLET RECONCILIATION — compare a user's (or business') wallet
// balances against the ledger sum of their transactions, and optionally
// true-up the balance (one documented 'ledger_adjustment' row + balance set
// to the ledger truth inside a locked transaction).
//
// This is the ops repair for the historical "missing ₦190"-class drift
// caused by the non-atomic virtual-account funding credit
// (webhook.ts `SET balance = $precomputed`, fixed to an atomic increment)
// and by the historical swallowed-transfer-debit bug in services/transfer.ts.
//
//   GET  /admin/wallets/reconcile?userId=<uuid>
//        → per-wallet {walletId, currency, balance, ledgerSum, drift}
//   POST /admin/wallets/reconcile { userId, walletId? }  (repair, gated by
//        manage_finance) → repairs every drifted wallet of that owner.
// ===========================================================================

const n2Round = (x: any): number => Math.round((parseFloat(x) || 0) * 100) / 100;

async function reconcileOwnerWallets(ownerUserId: string | null, ownerBusinessId: string | null) {
  const params: any[] = [];
  let cond = "";
  if (ownerUserId) { params.push(ownerUserId); cond = "w.user_id = $1"; }
  else { params.push(ownerBusinessId); cond = "w.business_id = $1"; }

  const wallets = await query(
    `SELECT w.id, w.user_id, w.business_id, w.currency, w.balance, w.wallet_type
     FROM wallets w WHERE ${cond} ORDER BY w.created_at`,
    params,
  );

  const out: any[] = [];
  for (const w of wallets.rows as any[]) {
    const sum = await query(
      `SELECT COALESCE(SUM(CASE WHEN direction='credit' THEN amount ELSE -amount END),0) AS ledger_sum,
              COUNT(*)::int AS txn_rows
       FROM transactions WHERE wallet_id = $1 AND status = 'success'`,
      [w.id],
    );
    const ledgerSum = n2Round(sum.rows[0].ledger_sum);
    const balance = n2Round(w.balance);
    out.push({
      walletId: w.id,
      currency: w.currency,
      walletType: w.wallet_type || null,
      balance,
      ledgerSum,
      drift: n2Round(balance - ledgerSum),
      txnRows: sum.rows[0].txn_rows,
      ok: n2Round(balance - ledgerSum) === 0,
    });
  }
  return out;
}

protectedRouter.get("/wallets/reconcile", requirePermission("manage_finance"), async (req: AuthenticatedAdminRequest, res) => {
  try {
    const userId = (req.query.userId as string) || null;
    const businessId = (req.query.businessId as string) || null;
    if (!userId && !businessId) {
      return res.status(400).json({ success: false, error: "userId or businessId required" });
    }
    const wallets = await reconcileOwnerWallets(userId, businessId);
    const drifted = wallets.filter((w) => !w.ok);
    res.json({ success: true, data: { wallets, driftedCount: drifted.length } });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message || "Reconciliation failed" });
  }
});

protectedRouter.post("/wallets/reconcile", requirePermission("manage_finance"), async (req: AuthenticatedAdminRequest, res) => {
  try {
    const userId = (req.body?.userId as string) || null;
    const businessId = (req.body?.businessId as string) || null;
    const walletId = (req.body?.walletId as string) || null;
    if (!userId && !businessId) {
      return res.status(400).json({ success: false, error: "userId or businessId required" });
    }

    const before = await reconcileOwnerWallets(userId, businessId);
    const targets = walletId ? before.filter((w) => w.walletId === walletId) : before.filter((w) => !w.ok);
    const repaired: any[] = [];

    for (const t of targets) {
      if (t.ok) continue;
      const ref = `LEDGER-TRUEUP-${t.walletId.slice(0, 8)}-${new Date().toISOString().slice(0, 10).replace(/-/g, "")}`;
      const ownerRes = await query(`SELECT user_id, business_id FROM wallets WHERE id = $1`, [t.walletId]);
      const owner = ownerRes.rows[0] || {};
      // Re-read live — the pre-scan may be stale.
      const liveSum = await query(
        `SELECT COALESCE(SUM(CASE WHEN direction='credit' THEN amount ELSE -amount END),0) AS ledger_sum
         FROM transactions WHERE wallet_id = $1 AND status = 'success'`,
        [t.walletId],
      );
      const ledgerSum = n2Round(liveSum.rows[0].ledger_sum);
      const liveBalanceRes = await query(`SELECT balance FROM wallets WHERE id = $1`, [t.walletId]);
      const balance = n2Round(liveBalanceRes.rows[0]?.balance ?? t.balance);
      const drift = n2Round(balance - ledgerSum);
      if (drift === 0) { repaired.push({ walletId: t.walletId, skipped: "no longer drifted" }); continue; }

      // THE LEDGER IS THE TRUTH; the invariant restored is
      //   wallets.balance == Σ(successful ledger rows).
      // Two drift directions, two DIFFERENT repairs (inserting an adjustment
      // row for the balance<ledger case double-counts a credit the ledger
      // already has and leaves the wallet drifted by −drift after the
      // balance set — the old behaviour).
      if (drift < 0) {
        // balance < ledger_sum: recorded-but-unapplied credits (the webhook
        // race — Samuel's ₦190). APPLY the recorded movement; no new row.
        await query(`UPDATE wallets SET balance = $1, updated_at = NOW() WHERE id = $2`, [ledgerSum, t.walletId]);
        try {
          await query(
            `INSERT INTO ledger_adjustments (admin_id, ledger_type, direction, currency, amount, narration, reference, metadata, created_at)
             VALUES ($1,'user_wallet','credit',$2,$3,$4,$5,$6,NOW())`,
            [
              req.admin?.adminId ?? null,
              t.currency || "NGN",
              Math.abs(drift),
              `User-wallet reconciliation: wallet ${t.walletId} balance ${balance} -> ${ledgerSum} (recorded-but-unapplied credits applied; no transactions row written — the credits already exist in the ledger)`,
              ref,
              JSON.stringify({ walletId: t.walletId, before: balance, ledgerSum, mode: "apply-recorded-credits" }),
            ],
          );
        } catch { /* ledger_adjustments schema may vary — the wallets update is the durable record */ }
        repaired.push({ walletId: t.walletId, before: balance, after: ledgerSum, mode: "apply-recorded-credits", reference: ref });
      } else {
        // balance > ledger_sum: movement with no ledger row. Document it with
        // ONE credit adjustment row; the balance is correct and unchanged.
        const dup = await query(`SELECT 1 FROM transactions WHERE reference = $1`, [ref]);
        if (dup.rows.length > 0) { repaired.push({ ...t, skipped: "already repaired today" }); continue; }
        await query(
          `INSERT INTO transactions
             (user_id, business_id, amount, currency, status, reference, type, description, transaction_type, wallet_id, direction)
           VALUES ($1,$2,$3,$4,'success',$5,'credit',
             'Balance true-up: balance movement with no ledger row, documented by ledger reconciliation (admin)','ledger_adjustment',$6,'credit')`,
          [owner.user_id ?? userId, owner.business_id ?? businessId, drift, t.currency || "NGN", ref, t.walletId],
        );
        try {
          await query(
            `INSERT INTO ledger_adjustments (admin_id, ledger_type, direction, currency, amount, narration, reference, metadata, created_at)
             VALUES ($1,'user_wallet','credit',$2,$3,$4,$5,$6,NOW())`,
            [
              req.admin?.adminId ?? null,
              t.currency || "NGN",
              drift,
              `User-wallet reconciliation: wallet ${t.walletId} documented unrecorded inflow of ${drift} (balance ${balance} unchanged; ledger now sums to it)`,
              ref,
              JSON.stringify({ walletId: t.walletId, before: balance, ledgerSumBefore: ledgerSum, mode: "document-unrecorded-inflow" }),
            ],
          );
        } catch { /* ledger_adjustments schema may vary — the transactions row is the durable record */ }
        repaired.push({ walletId: t.walletId, before: balance, after: balance, mode: "document-unrecorded-inflow", reference: ref });
      }
    }

    const after = await reconcileOwnerWallets(userId, businessId);
    res.json({ success: true, data: { repaired, wallets: after } });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message || "Reconciliation repair failed" });
  }
});


protectedRouter.get("/ledger-adjustments", requirePermission("manage_finance"), async (req: AuthenticatedAdminRequest, res) => {
  try {
    const page = Math.max(parseInt(req.query.page as string) || 1, 1);
    const limit = Math.min(parseInt(req.query.limit as string) || 50, 200);
    const offset = (page - 1) * limit;

    const filters: string[] = [];
    const params: any[] = [];
    const addFilter = (clause: string, ...values: any[]) => {
      for (const value of values) {
        params.push(value);
        clause = clause.replace("?", `$${params.length}`);
      }
      filters.push(clause);
    };

    const ledgerType = String(req.query.ledgerType ?? "").toLowerCase();
    if (ledgerType === "platform" || ledgerType === "revenue") addFilter(`ledger_type = ?`, ledgerType);
    const direction = String(req.query.direction ?? "").toLowerCase();
    if (direction === "credit" || direction === "debit") addFilter(`direction = ?`, direction);
    if (req.query.adminId) addFilter(`admin_id = ?`, String(req.query.adminId));
    if (req.query.currency) addFilter(`currency = ?`, String(req.query.currency).toUpperCase());
    if (req.query.from) addFilter(`created_at >= ?`, new Date(String(req.query.from)));
    if (req.query.to) addFilter(`created_at <= ?`, new Date(String(req.query.to)));
    if (req.query.q) {
      const q = `%${String(req.query.q).trim()}%`;
      addFilter(`(narration ILIKE ? OR reference ILIKE ? OR admin_email ILIKE ?)`, q, q, q);
    }

    const where = filters.length ? `WHERE ${filters.join(" AND ")}` : "";

    const countRes = await query(`SELECT COUNT(*)::int AS total FROM ledger_adjustments ${where}`, params);
    const total = countRes.rows[0]?.total ?? 0;

    const rows = await query(
      `SELECT * FROM ledger_adjustments ${where}
        ORDER BY created_at DESC
        LIMIT ${limit} OFFSET ${offset}`,
      params
    );

    // Per-ledger summary (unfiltered by ledgerType/direction so the page
    // header always shows the full correction volumes).
    const summary = await query(
      `SELECT ledger_type, direction, COUNT(*)::int AS count, COALESCE(SUM(amount), 0) AS total_amount
         FROM ledger_adjustments
        GROUP BY ledger_type, direction`
    );

    res.json({
      success: true,
      data: rows.rows,
      total,
      page,
      limit,
      summary: summary.rows.map((r: any) => ({
        ledgerType: r.ledger_type,
        direction: r.direction,
        count: Number(r.count),
        totalAmount: Number(r.total_amount),
      })),
    });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message || "Failed to fetch ledger adjustments" });
  }
});

// ---------------------------------------------------------------------------
// LIVESTREAM ECONOMICS — admin-configurable live settings (system_settings
// key 'live_settings'): gift price overrides, gift commission, withdrawal
// fees, battle defaults. Consumed by the Personal live router.
// ---------------------------------------------------------------------------
protectedRouter.get("/settings/live", requirePermission('manage_settings'), async (req, res) => {
    try {
        const r = await query(`SELECT key, value, updated_at FROM system_settings WHERE key = 'live_settings' LIMIT 1`);
        res.json({ success: true, data: r.rows[0] ? { ...r.rows[0], value: typeof r.rows[0].value === 'string' ? JSON.parse(r.rows[0].value) : r.rows[0].value } : null });
    } catch (error: any) {
        res.status(500).json({ success: false, error: error.message || "Failed to fetch live settings" });
    }
});

protectedRouter.put("/settings/live", requirePermission('manage_settings'), async (req, res) => {
    try {
        const current = await query(`SELECT value FROM system_settings WHERE key = 'live_settings' LIMIT 1`);
        const base = current.rows[0]
            ? (typeof current.rows[0].value === 'string' ? JSON.parse(current.rows[0].value) : current.rows[0].value)
            : {};
        const b = req.body || {};

        // Validated merge — only known keys, sane bounds.
        const num = (v: any, min: number, max: number) => {
            const n = Number(v);
            return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : undefined;
        };
        const next: Record<string, any> = { ...base };
        if (b.gift_prices !== undefined) {
            if (typeof b.gift_prices !== 'object' || b.gift_prices === null || Array.isArray(b.gift_prices)) {
                return res.status(400).json({ success: false, error: "gift_prices must be an object like { rose: 25 }" });
            }
            const cleaned: Record<string, number> = {};
            for (const [k, v] of Object.entries(b.gift_prices)) {
                const n = Number(v);
                if (Number.isFinite(n) && n >= 0) cleaned[String(k).toLowerCase()] = Math.round(n * 100) / 100;
            }
            next.gift_prices = cleaned;
        }
        const pct = num(b.gift_commission_percent, 0, 90); if (pct !== undefined) next.gift_commission_percent = pct;
        const wfp = num(b.withdrawal_fee_percent, 0, 90); if (wfp !== undefined) next.withdrawal_fee_percent = wfp;
        const wff = num(b.withdrawal_fee_flat, 0, 1000000); if (wff !== undefined) next.withdrawal_fee_flat = wff;
        const wmin = num(b.withdrawal_min, 0, 100000000); if (wmin !== undefined) next.withdrawal_min = wmin;
        const bds = num(b.battle_duration_seconds, 60, 3600); if (bds !== undefined) next.battle_duration_seconds = Math.round(bds);
        const bm = num(b.battle_multiplier, 1, 10); if (bm !== undefined) next.battle_multiplier = bm;
        if (b.currency !== undefined) next.currency = String(b.currency).slice(0, 8).toUpperCase() || 'NGN';

        await query(
            `INSERT INTO system_settings (key, value, description)
             VALUES ('live_settings', $1::jsonb, 'Livestream economics: gift prices, withdrawal fee, gift commission, battle defaults')
             ON CONFLICT (key) DO UPDATE SET value = $1::jsonb, updated_at = CURRENT_TIMESTAMP`,
            [JSON.stringify(next)],
        );
        res.json({ success: true, data: next, message: "Livestream settings saved" });
    } catch (error: any) {
        res.status(500).json({ success: false, error: error.message || "Failed to save live settings" });
    }
});

protectedRouter.get("/settings/poll", requirePermission('manage_settings'), async (req, res) => {
    try {
        const r = await query(`SELECT key, value, updated_at FROM system_settings WHERE key = 'poll_settings' LIMIT 1`);
        res.json({ success: true, data: r.rows[0] ? { ...r.rows[0], value: typeof r.rows[0].value === 'string' ? JSON.parse(r.rows[0].value) : r.rows[0].value } : null });
    } catch (error: any) {
        res.status(500).json({ success: false, error: error.message || "Failed to fetch poll settings" });
    }
});

protectedRouter.put("/settings/poll", requirePermission('manage_settings'), async (req, res) => {
    try {
        const current = await query(`SELECT value FROM system_settings WHERE key = 'poll_settings' LIMIT 1`);
        const base = current.rows[0]
            ? (typeof current.rows[0].value === 'string' ? JSON.parse(current.rows[0].value) : current.rows[0].value)
            : {};
        const b = req.body || {};

        // Validated merge — only known keys, sane bounds.
        const num = (v: any, min: number, max: number) => {
            const n = Number(v);
            return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : undefined;
        };
        const next: Record<string, any> = { ...base };
        const dvp = num(b.default_vote_price, 1, 1000000); if (dvp !== undefined) next.default_vote_price = Math.round(dvp * 100) / 100;
        const mvp = num(b.min_vote_price, 1, 1000000); if (mvp !== undefined) next.min_vote_price = Math.round(mvp * 100) / 100;
        const xvp = num(b.max_vote_price, 1, 1000000); if (xvp !== undefined) next.max_vote_price = Math.round(xvp * 100) / 100;
        const wfp = num(b.withdrawal_fee_percent, 0, 90); if (wfp !== undefined) next.withdrawal_fee_percent = wfp;
        const wff = num(b.withdrawal_fee_flat, 0, 1000000); if (wff !== undefined) next.withdrawal_fee_flat = wff;
        const wmin = num(b.withdrawal_min, 0, 100000000); if (wmin !== undefined) next.withdrawal_min = wmin;
        if (b.currency !== undefined) next.currency = String(b.currency).slice(0, 8).toUpperCase() || 'NGN';

        await query(
            `INSERT INTO system_settings (key, value, description)
             VALUES ('poll_settings', $1::jsonb, 'Poll economics: default/max vote price, withdrawal fee (percent + flat) and minimum')
             ON CONFLICT (key) DO UPDATE SET value = $1::jsonb, updated_at = CURRENT_TIMESTAMP`,
            [JSON.stringify(next)],
        );
        res.json({ success: true, data: next, message: "Poll settings saved" });
    } catch (error: any) {
        res.status(500).json({ success: false, error: error.message || "Failed to save poll settings" });
    }
});

// ===========================================================================
// MAKER-CHECKER APPROVAL WORKFLOW (MF-MC)
//
// Critical finance actions are no longer executed by the initiating admin
// straight away. Every critical action now becomes an `admin_approval_requests`
// row (status=pending). A DIFFERENT admin (same `manage_finance` permission —
// the initiator can never approve their own request) reviews and approves it,
// and only then is the action executed by the executor below.
//
// Gated actions (request_type):
//   ledger_adjustment   — platform / revenue ledger credit/debit
//   user_wallet_adjust  — credit/debit a customer wallet (the ops repair for
//                         "wallet balance is not accurate")
//   va_regenerate_bulk  — bulk virtual-account regeneration (all / multi-select)
//   va_delete           — delete a user's virtual account (incl. global clears)
//
// Every request stores the full payload snapshot so an approval always
// executes EXACTLY what was initiated, even if settings changed meanwhile.
// All lists are paginated with search + filters.
// ===========================================================================

type ApprovalType = "ledger_adjustment" | "user_wallet_adjust" | "va_regenerate_bulk" | "va_delete";

let approvalSchemaReady: Promise<void> | null = null;
async function ensureApprovalSchema(): Promise<void> {
  if (!approvalSchemaReady) {
    approvalSchemaReady = (async () => {
      await query(`CREATE TABLE IF NOT EXISTS admin_approval_requests (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        request_type VARCHAR(48) NOT NULL,
        status VARCHAR(24) NOT NULL DEFAULT 'pending',
        summary TEXT,
        payload JSONB NOT NULL DEFAULT '{}'::jsonb,
        result JSONB,
        initiated_by UUID,
        initiated_by_email TEXT,
        initiated_by_name TEXT,
        approver_id UUID,
        approver_email TEXT,
        approver_name TEXT,
        decision_note TEXT,
        executed_at TIMESTAMPTZ,
        ip TEXT,
        user_agent TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`);
      await query(`CREATE INDEX IF NOT EXISTS idx_approval_requests_status ON admin_approval_requests (status, created_at DESC)`);
      await query(`CREATE INDEX IF NOT EXISTS idx_approval_requests_type ON admin_approval_requests (request_type, created_at DESC)`);
    })().catch((e) => { approvalSchemaReady = null; throw e; });
  }
  return approvalSchemaReady;
}

async function adminIdentity(adminId: string): Promise<{ email: string | null; name: string | null }> {
  const r = await query(`SELECT email, name FROM platform_admins WHERE id = $1 LIMIT 1`, [adminId]);
  return { email: r.rows[0]?.email ?? null, name: r.rows[0]?.name ?? null };
}

async function createApprovalRequest(opts: {
  requestType: ApprovalType;
  summary: string;
  payload: Record<string, unknown>;
  req: AuthenticatedAdminRequest;
}): Promise<any> {
  await ensureApprovalSchema();
  const admin = opts.req.admin!;
  const identity = await adminIdentity(admin.adminId);
  const r = await query(
    `INSERT INTO admin_approval_requests
       (request_type, status, summary, payload, initiated_by, initiated_by_email, initiated_by_name, ip, user_agent)
     VALUES ($1, 'pending', $2, $3::jsonb, $4, $5, $6, $7, $8)
     RETURNING *`,
    [
      opts.requestType,
      opts.summary,
      JSON.stringify(opts.payload),
      admin.adminId,
      identity.email,
      identity.name,
      (opts.req.headers["x-forwarded-for"] as string)?.split(",")[0]?.trim() || opts.req.ip || null,
      (opts.req.headers["user-agent"] as string)?.slice(0, 500) || null,
    ],
  );
  try {
    await logAuditEvent({
      action: "approval_request_created",
      entityType: "admin_approval_requests",
      entityId: r.rows[0].id,
      newValues: { type: opts.requestType, summary: opts.summary, payload: opts.payload },
    });
  } catch { /* audit is best-effort */ }
  return r.rows[0];
}

// ---------------------------------------------------------------------------
// EXECUTORS — each runs ONLY on approval, under the approver's identity.
// ---------------------------------------------------------------------------

async function performLedgerAdjustment(actorAdminId: string, p: any) {
  const ledgerType = String(p.ledgerType ?? "").toLowerCase() as LedgerType;
  const direction = String(p.direction ?? "").toLowerCase();
  const currency = String(p.currency ?? "NGN").toUpperCase().trim();
  const amount = Number(p.amount);
  const narration = String(p.narration ?? "").trim();
  const allowNegative = p.allowNegative === true;
  if (ledgerType !== "platform" && ledgerType !== "revenue") throw new Error("ledgerType must be 'platform' or 'revenue'");
  if (direction !== "credit" && direction !== "debit") throw new Error("direction must be 'credit' or 'debit'");
  if (!/^[A-Z]{3}$/.test(currency)) throw new Error("currency must be a 3-letter code");
  if (!Number.isFinite(amount) || amount <= 0) throw new Error("amount must be a positive number");

  const balanceBefore = await readLedgerBalance(ledgerType, currency);
  if (direction === "debit" && !allowNegative && balanceBefore < amount) {
    throw new Error(`Insufficient ${ledgerType} ledger balance: ${balanceBefore.toFixed(2)} ${currency} available, ${amount.toFixed(2)} ${currency} requested.`);
  }

  const reference = `ADJ-${ledgerType.toUpperCase()}-${direction.toUpperCase()}-${Date.now()}-${Math.floor(Math.random() * 100000)}`;
  const description = `Ledger adjustment (${direction}) — ${narration} [approved; initiated by admin ${p.__initiatedBy ?? "n/a"}, executed by admin ${actorAdminId}]`;

  if (ledgerType === "platform") {
    if (direction === "credit") await creditPlatformWallet(amount, currency, reference, description);
    else await debitPlatformWallet(amount, currency, reference, description);
  } else {
    if (direction === "credit") await creditRevenueWallet(amount, currency, reference, description, null);
    else await debitRevenueWallet(amount, currency, reference, description);
  }
  const balanceAfter = await readLedgerBalance(ledgerType, currency);

  const identity = await adminIdentity(actorAdminId);
  await query(
    `INSERT INTO ledger_adjustments
      (ledger_type, direction, currency, amount, balance_before, balance_after,
       narration, reference, admin_id, admin_email, admin_name)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     RETURNING *`,
    [ledgerType, direction, currency, amount.toFixed(2), balanceBefore.toFixed(2), balanceAfter.toFixed(2),
     narration, reference, actorAdminId, identity.email, identity.name],
  );
  return { reference, ledgerType, direction, currency, amount, balanceBefore, balanceAfter };
}

async function performUserWalletAdjust(actorAdminId: string, p: any) {
  const walletId = String(p.walletId ?? "");
  const direction = String(p.direction ?? "").toLowerCase();
  const amount = Number(p.amount);
  const narration = String(p.narration ?? "").trim();
  const allowNegative = p.allowNegative === true;
  if (!walletId) throw new Error("walletId is required");
  if (direction !== "credit" && direction !== "debit") throw new Error("direction must be 'credit' or 'debit'");
  if (!Number.isFinite(amount) || amount <= 0) throw new Error("amount must be a positive number");
  if (narration.length < 3) throw new Error("narration is required (min 3 chars)");

  const walletRes = await query(`SELECT * FROM wallets WHERE id = $1 LIMIT 1`, [walletId]);
  const wallet = walletRes.rows[0];
  if (!wallet) throw new Error("Wallet not found");

  // Ownership re-verification at execution time (payload snapshot may be stale).
  if (p.userId && wallet.user_id && wallet.user_id !== p.userId) throw new Error("Wallet no longer belongs to the selected user");
  if (p.businessId && wallet.business_id && wallet.business_id !== p.businessId) throw new Error("Wallet no longer belongs to the selected business");

  const balanceBefore = Number(wallet.balance ?? 0);
  if (direction === "debit" && !allowNegative && balanceBefore < amount) {
    throw new Error(`Insufficient wallet balance: ${balanceBefore.toFixed(2)} ${wallet.currency} available, ${amount.toFixed(2)} requested.`);
  }

  const { creditWallet, debitWallet, insertTransaction } = await import("../features/personal/personal-utils");
  const reference = `ADJ-USER-${direction.toUpperCase()}-${Date.now()}-${Math.floor(Math.random() * 100000)}`;
  const description = `Admin balance ${direction} — ${narration} [initiated by admin ${p.__initiatedBy ?? "n/a"}, approved by admin ${actorAdminId}]`;

  if (direction === "credit") await creditWallet(walletId, amount);
  else await debitWallet(walletId, amount);

  await insertTransaction({
    userId: wallet.user_id ?? null,
    businessId: wallet.business_id ?? null,
    walletId,
    reference,
    type: direction as "credit" | "debit",
    transactionType: "adjustment",
    amount,
    currency: wallet.currency || "NGN",
    status: "success",
    description,
  });

  const afterRes = await query(`SELECT balance FROM wallets WHERE id = $1`, [walletId]);
  const balanceAfter = Number(afterRes.rows[0]?.balance ?? 0);

  // Mirror into the ledger_adjustments audit trail (same trail the
  // platform/revenue corrections write to — ledger_type 'user_wallet').
  const identity = await adminIdentity(actorAdminId);
  try {
    await query(
      `INSERT INTO ledger_adjustments
        (ledger_type, direction, currency, amount, balance_before, balance_after,
         narration, reference, admin_id, admin_email, admin_name)
       VALUES ('user_wallet', $1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [direction, wallet.currency || "NGN", amount.toFixed(2), balanceBefore.toFixed(2), balanceAfter.toFixed(2),
       narration, reference, actorAdminId, identity.email, identity.name],
    );
  } catch { /* schema may vary — the transactions row is the durable record */ }

  return { reference, walletId, direction, currency: wallet.currency || "NGN", amount, balanceBefore, balanceAfter };
}

/**
 * SHARED VA-REGENERATION CORE — used by the direct single-regenerate endpoint,
 * the maker-checker bulk executor and the personal/business flows alike.
 *
 * `regenWalletVaCore` calls the provider (business-name flow for business
 * wallets, verified-KYC identity flow for personal wallets) and returns the
 * parsed account details. `persistRegeneratedVa` writes the result onto the
 * wallet's virtual_accounts row (any old provider — the row is RE-PINNED to
 * the new provider) and mirrors it on the wallet row.
 */
type RegenVaResult = { account_number: string; bank_code: string; account_name: string; response: any };

async function regenWalletVaCore(wallet: any, provider: { name: string } & Record<string, any>): Promise<RegenVaResult> {
  if (wallet.business_id) {
    const ownerRes = await query(
      `SELECT id, bvn, nin, phone_number FROM users WHERE business_id = $1 AND role IN ('owner','admin') ORDER BY CASE WHEN role = 'owner' THEN 0 ELSE 1 END LIMIT 1`,
      [wallet.business_id],
    );
    const owner = ownerRes.rows[0];
    if (!owner?.bvn) {
      const err: any = new Error("Business owner has no BVN on file");
      err.statusCode = 400;
      throw err;
    }

    const vaResponse: any = await provider.createBusinessVirtualAccount({
      bvn: owner.bvn,
      nin: owner.nin || "12345678901",
      businessName: wallet.business_name,
      customerIdentifier: `BIZ-${String(wallet.business_id).substring(0, 8)}`,
      phoneNumber: owner.phone_number || "08000000000",
      beneficiaryAccount: wallet.beneficiary_account || "0000000000",
    } as any);

    let vaNumber: string | null = null;
    let bankCode = '058';
    if (provider.name === 'flutterwave') {
      if (vaResponse?.status === 'success' && vaResponse?.data?.account_number) {
        vaNumber = String(vaResponse.data.account_number);
        bankCode = vaResponse.data.bank_code || '058';
      }
    } else if (provider.name === 'monnify') {
      if (vaResponse?.requestSuccessful) {
        const accounts = vaResponse?.responseBody?.accounts;
        vaNumber = accounts?.[0]?.accountNumber || null;
        bankCode = accounts?.[0]?.bankCode || '058';
      }
    } else if (provider.name === 'squad') {
      if (vaResponse?.success && vaResponse?.data) {
        vaNumber = vaResponse.data.virtual_account_number;
        bankCode = vaResponse.data.bank_code || '058';
      }
    }
    if (!vaNumber) {
      const errMsg = vaResponse?.responseMessage || vaResponse?.message || "Provider failed to recreate the virtual account";
      const err: any = new Error(errMsg);
      err.statusCode = 400;
      err.providerResponse = vaResponse;
      throw err;
    }
    return { account_number: vaNumber, bank_code: bankCode, account_name: wallet.business_name, response: vaResponse };
  }

  // ---- PERSONAL wallet: rebuild the VA from the owner's verified KYC identity
  if (!wallet.user_id) {
    const err: any = new Error("Wallet has neither a user nor a business owner");
    err.statusCode = 400;
    throw err;
  }
  const userRes = await query(
    `SELECT id, name, email, bvn, nin, kyc_data, phone_number FROM users WHERE id = $1`,
    [wallet.user_id],
  );
  const user = userRes.rows[0];
  if (!user) {
    const err: any = new Error("Wallet owner not found");
    err.statusCode = 404;
    throw err;
  }
  if (!user.bvn && !user.nin) {
    const err: any = new Error("Wallet owner has no BVN/NIN on file (KYC required before a virtual account can be regenerated)");
    err.statusCode = 400;
    throw err;
  }

  // Mirror the personal VA builder in wallet.ts: the KYC identity mapping
  // carries the REAL BVN/NIN record names / DOB / address, not the display name.
  const { kycIdentity } = await import("../features/personal/kyc-identity");
  const identity = kycIdentity(user);
  const vaDob = identity.dob ? identity.dob.split("-").reverse().join("/") : "01/01/1990";
  const vaGender = String(identity.gender || "").toLowerCase();
  const displayName = String(user.name || "").trim();
  const firstName = identity.firstName || displayName.split(" ")[0] || "Metroflow";
  const lastName = identity.lastName || displayName.split(" ").slice(1).join(" ") || "Customer";

  const vaData = {
    firstName,
    lastName,
    // VA providers want the local trunk format ("0803…").
    phoneNumber: identity.phoneLocal ? `0${identity.phoneLocal}` : (user.phone_number || "08000000000"),
    dob: vaDob,
    email: user.email,
    bvn: user.bvn || "12345678901",
    nin: user.nin || "12345678901",
    gender: vaGender.startsWith("m") ? "1" : "2",
    address: identity.address || "Lagos, Nigeria",
    customerIdentifier: String(user.id),
    beneficiaryAccount: wallet.beneficiary_account || "0000000000",
  };
  const vaResponse: any = await provider.createVirtualAccount(vaData);

  let vaNumber: string | null = null;
  let bankCode = '058';
  let accountName = "";
  if (provider.name === 'squad') {
    if (vaResponse?.success && vaResponse?.data) {
      vaNumber = vaResponse.data.virtual_account_number;
      bankCode = vaResponse.data.bank_code || '058';
      accountName = `${firstName} ${lastName}`.trim();
    }
  } else if (provider.name === 'flutterwave') {
    if (vaResponse?.status === 'success' && vaResponse?.data?.account_number) {
      vaNumber = String(vaResponse.data.account_number);
      bankCode = vaResponse.data?.bank_code || '058';
      accountName = `${firstName} ${lastName}`.trim();
    }
  } else if (provider.name === 'monnify') {
    if (vaResponse?.requestSuccessful) {
      const accounts = vaResponse?.responseBody?.accounts;
      vaNumber = accounts?.[0]?.accountNumber || null;
      bankCode = accounts?.[0]?.bankCode || '058';
      accountName = vaResponse.responseBody?.accountName || `${firstName} ${lastName}`.trim();
    }
  }
  if (!vaNumber) {
    const errMsg = vaResponse?.responseMessage || vaResponse?.message || "Provider failed to recreate the virtual account";
    const err: any = new Error(errMsg);
    err.statusCode = 400;
    err.providerResponse = vaResponse;
    throw err;
  }
  return { account_number: vaNumber, bank_code: bankCode, account_name: accountName || displayName, response: vaResponse };
}

async function persistRegeneratedVa(wallet: any, parsed: RegenVaResult, providerName: string): Promise<string> {
  // The wallet keeps ONE current VA: re-pin its existing virtual_accounts row
  // (whatever the old provider was) to the new provider/number, or insert the
  // first row if none exists yet.
  const existingVa = await query(
    `SELECT id FROM virtual_accounts WHERE wallet_id = $1 ORDER BY created_at DESC LIMIT 1`,
    [wallet.id],
  );
  let vaId: string;
  if (existingVa.rows.length > 0) {
    vaId = existingVa.rows[0].id;
    await query(
      `UPDATE virtual_accounts
       SET virtual_account_number = $1, bank_code = $2, account_name = $3, payment_provider = $4,
           customer_identifier = COALESCE(NULLIF($5, ''), customer_identifier),
           provider_metadata = $6, is_active = true, updated_at = CURRENT_TIMESTAMP
       WHERE id = $7`,
      [parsed.account_number, parsed.bank_code, parsed.account_name, providerName,
       wallet.business_id ? `BIZ-${String(wallet.business_id).substring(0, 8)}` : String(wallet.user_id || ""),
       JSON.stringify(parsed.response), vaId],
    );
  } else {
    const inserted = await query(
      `INSERT INTO virtual_accounts (wallet_id, payment_provider, virtual_account_number, bank_code, account_name, customer_identifier, beneficiary_account, provider_metadata)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
      [wallet.id, providerName, parsed.account_number, parsed.bank_code, parsed.account_name,
       wallet.business_id ? `BIZ-${String(wallet.business_id).substring(0, 8)}` : String(wallet.user_id || ""),
       wallet.beneficiary_account || "0000000000", JSON.stringify(parsed.response)],
    );
    vaId = inserted.rows[0].id;
  }
  await query(
    `UPDATE wallets SET virtual_account_number = $1, bank_code = $2, account_name = $3, payment_provider = $4, updated_at = CURRENT_TIMESTAMP WHERE id = $5`,
    [parsed.account_number, parsed.bank_code, parsed.account_name, providerName, wallet.id],
  );
  return vaId;
}

async function resolveBulkRegenWallets(p: any): Promise<string[]> {
  if (Array.isArray(p.walletIds) && p.walletIds.length > 0) return p.walletIds.map(String);
  if (p.all) {
    // "All" means every wallet that actually HAS a virtual account — personal
    // AND business — so a bulk regeneration covers the whole customer base.
    const r = await query(
      `SELECT DISTINCT w.id FROM wallets w
       WHERE w.business_id IS NOT NULL OR EXISTS (SELECT 1 FROM virtual_accounts va WHERE va.wallet_id = w.id)
       ORDER BY w.id`,
    );
    return r.rows.map((row: any) => row.id);
  }
  if (p.businessId) {
    const r = await query(`SELECT id FROM wallets WHERE business_id = $1`, [p.businessId]);
    return r.rows.map((row: any) => row.id);
  }
  if (p.userId) {
    // Personal + business wallets of the user (a personal-only user has
    // business_id NULL on the wallet, so resolve through the user row).
    const r = await query(
      `SELECT id FROM wallets
       WHERE user_id = $1
          OR business_id IN (SELECT business_id FROM users WHERE id = $1 AND business_id IS NOT NULL)`,
      [p.userId],
    );
    return r.rows.map((row: any) => row.id);
  }
  return [];
}

/** Regenerate ONE wallet's VA on the given provider — PERSONAL and BUSINESS
 * wallets both. Shared by the maker-checker bulk executor. */
async function regenerateWalletVaOnProvider(walletId: string, providerName: string | undefined): Promise<{ success: boolean; wallet_id: string; business?: string; account_number?: string; bank_code?: string; provider?: string; error?: string }> {
  const walletRes = await query(
    `SELECT w.*, b.name AS business_name FROM wallets w LEFT JOIN businesses b ON b.id = w.business_id WHERE w.id = $1`,
    [walletId],
  );
  if (walletRes.rows.length === 0) return { success: false, wallet_id: walletId, error: "Wallet not found" };
  const wallet = walletRes.rows[0];

  const { getProvider } = await import("../services/providers/factory");
  const provider = getProvider(providerName || undefined);
  try {
    const parsed = await regenWalletVaCore(wallet, provider);
    await persistRegeneratedVa(wallet, parsed, provider.name);
    return { success: true, wallet_id: walletId, business: wallet.business_name || undefined, account_number: parsed.account_number, bank_code: parsed.bank_code, provider: provider.name };
  } catch (e: any) {
    return { success: false, wallet_id: walletId, business: wallet.business_name || undefined, error: e?.message || "Regeneration failed" };
  }
}

async function performVaRegenerateBulk(actorAdminId: string, p: any) {
  const { getActiveProviderName } = await import("../services/providers/factory");
  const activeProviderName = await getActiveProviderName().catch(() => null);
  if (!activeProviderName) throw new Error("No active payment provider configured");

  const walletIds = await resolveBulkRegenWallets(p);
  if (walletIds.length === 0) throw new Error("No wallets matched the requested scope (all/businessId/userId/walletIds)");

  const results: any[] = [];
  for (const walletId of walletIds) {
    try {
      results.push(await regenerateWalletVaOnProvider(walletId, activeProviderName));
    } catch (e: any) {
      results.push({ wallet_id: walletId, success: false, error: e?.message || "Regeneration failed" });
    }
  }
  const okCount = results.filter((r) => r.success).length;
  return { provider: activeProviderName, requested: walletIds.length, succeeded: okCount, failed: results.length - okCount, results };
}

async function performVaDelete(actorAdminId: string, p: any) {
  const vaParams: any[] = [];
  let vaWhere = '1=1';
  if (p.all) {
    // Global wipe — only reachable via the approval flow (the /clear endpoint
    // routes provider/all scopes through the approval queue).
    console.warn(`[admin] EXECUTING GLOBAL virtual account wipe by approval (admin ${actorAdminId})`);
  } else {
    if (p.vaId) { vaParams.push(p.vaId); vaWhere += ` AND va.id = $${vaParams.length}`; }
    if (p.walletId) { vaParams.push(p.walletId); vaWhere += ` AND va.wallet_id = $${vaParams.length}`; }
    if (p.businessId) { vaParams.push(p.businessId); vaWhere += ` AND va.wallet_id IN (SELECT id FROM wallets WHERE business_id = $${vaParams.length})`; }
    if (p.userId) {
      vaParams.push(p.userId); const ui = vaParams.length;
      vaWhere += ` AND va.wallet_id IN (SELECT id FROM wallets WHERE user_id = $${ui} OR business_id IN (SELECT business_id FROM users WHERE id = $${ui}))`;
    }
    if (p.provider && !p.all) { vaParams.push(p.provider); vaWhere += ` AND va.payment_provider = $${vaParams.length}`; }
    if (vaParams.length === 0) throw new Error("Provide vaId, walletId, userId or businessId to delete");
  }

  const toDelete = await query(
    `SELECT va.id, va.virtual_account_number, va.payment_provider, va.wallet_id
     FROM virtual_accounts va WHERE ${vaWhere}`,
    vaParams,
  );
  if (toDelete.rows.length === 0) throw new Error("No virtual accounts matched the requested scope");

  const vaDel = await query(`DELETE FROM virtual_accounts va WHERE ${vaWhere} RETURNING va.id, va.payment_provider`, vaParams);

  // Clear the legacy wallet mirror columns that pointed at the deleted VAs.
  let clearedWallets = 0;
  for (const row of toDelete.rows) {
    const u = await query(
      `UPDATE wallets SET virtual_account_number = NULL, bank_code = NULL, account_name = NULL,
        customer_identifier = NULL, beneficiary_account = NULL, payment_provider = NULL, updated_at = CURRENT_TIMESTAMP
       WHERE id = $1 AND virtual_account_number = $2`,
      [row.wallet_id, row.virtual_account_number],
    );
    clearedWallets += u.rowCount ?? 0;
  }

  try {
    await logAuditEvent({
      action: "virtual_accounts_deleted",
      entityType: "virtual_accounts",
      entityId: toDelete.rows.map((r: any) => r.id).join(","),
      newValues: { count: toDelete.rows.length, scope: p, approvedBy: actorAdminId },
    });
  } catch { /* audit is best-effort */ }

  return { deleted: vaDel.rowCount ?? toDelete.rows.length, clearedWalletMirrors: clearedWallets, deletedIds: toDelete.rows.map((r: any) => r.id) };
}

async function executeApprovalPayload(actorAdminId: string, requestType: ApprovalType, payload: any): Promise<Record<string, unknown>> {
  switch (requestType) {
    case "ledger_adjustment": return performLedgerAdjustment(actorAdminId, payload);
    case "user_wallet_adjust": return performUserWalletAdjust(actorAdminId, payload);
    case "va_regenerate_bulk": return performVaRegenerateBulk(actorAdminId, payload);
    case "va_delete": return performVaDelete(actorAdminId, payload);
    default: throw new Error(`Unknown approval request type: ${requestType}`);
  }
}

// ---------------------------------------------------------------------------
// ENDPOINTS — request creation (initiators), review (approvers), lists.
// ---------------------------------------------------------------------------

// Platform / revenue LEDGER ADJUSTMENT — now maker-checker gated. Validation
// still fails fast here so bad requests never reach the review queue.
protectedRouter.post("/ledger-adjustments", requirePermission("manage_finance"), async (req: AuthenticatedAdminRequest, res) => {
  try {
    const admin = req.admin;
    if (!admin?.adminId) {
      return res.status(401).json({ success: false, error: "Admin authentication required" });
    }

    const ledgerType = String(req.body?.ledgerType ?? "").toLowerCase() as LedgerType;
    const direction = String(req.body?.direction ?? "").toLowerCase();
    const currency = String(req.body?.currency ?? "NGN").toUpperCase().trim();
    const amount = Number(req.body?.amount);
    const narration = String(req.body?.narration ?? "").trim();
    const allowNegative = req.body?.allowNegative === true;

    if (ledgerType !== "platform" && ledgerType !== "revenue") {
      return res.status(400).json({ success: false, error: "ledgerType must be 'platform' or 'revenue'" });
    }
    if (direction !== "credit" && direction !== "debit") {
      return res.status(400).json({ success: false, error: "direction must be 'credit' or 'debit'" });
    }
    if (!/^[A-Z]{3}$/.test(currency)) {
      return res.status(400).json({ success: false, error: "currency must be a 3-letter code (e.g. NGN)" });
    }
    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ success: false, error: "amount must be a positive number" });
    }
    if (narration.length < 3) {
      return res.status(400).json({ success: false, error: "narration is required (min 3 chars) — explain WHY the ledger is being adjusted" });
    }
    const balanceBefore = await readLedgerBalance(ledgerType, currency);
    if (direction === "debit" && !allowNegative && balanceBefore < amount) {
      return res.status(400).json({
        success: false,
        error: `Insufficient ${ledgerType} ledger balance: ${balanceBefore.toFixed(2)} ${currency} available, ${amount.toFixed(2)} ${currency} requested. Credit the ledger first or pass allowNegative to force an overdraw.`,
      });
    }

    const request = await createApprovalRequest({
      requestType: "ledger_adjustment",
      summary: `${direction === "credit" ? "Credit" : "Debit"} ${amount.toFixed(2)} ${currency} on the ${ledgerType} ledger — ${narration}`,
      payload: { ledgerType, direction, currency, amount, narration, allowNegative, __initiatedBy: admin.adminId },
      req,
    });

    res.json({
      success: true,
      message: "Ledger adjustment submitted for approval — it will execute once a different admin approves it",
      data: { approvalRequest: request, balanceBefore },
    });
  } catch (error: any) {
    console.error("Ledger adjustment request error:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to submit ledger adjustment" });
  }
});

// ---------------------------------------------------------------------------
// USER (customer) WALLET ADJUST — debit or credit a user's wallet when their
// balance is inaccurate. Maker-checker gated like every other money movement.
// Body: { userId | businessId, walletId, direction, amount, narration, allowNegative? }
// ---------------------------------------------------------------------------
protectedRouter.post("/wallet/user-adjust", requirePermission("manage_finance"), async (req: AuthenticatedAdminRequest, res) => {
  try {
    const admin = req.admin;
    if (!admin?.adminId) {
      return res.status(401).json({ success: false, error: "Admin authentication required" });
    }

    const userId = (req.body?.userId as string) || null;
    const businessId = (req.body?.businessId as string) || null;
    const walletId = (req.body?.walletId as string) || null;
    const direction = String(req.body?.direction ?? "").toLowerCase();
    const amount = Number(req.body?.amount);
    const narration = String(req.body?.narration ?? "").trim();
    const allowNegative = req.body?.allowNegative === true;

    if (!userId && !businessId) {
      return res.status(400).json({ success: false, error: "Select the user (or business) whose wallet is being adjusted" });
    }
    if (!walletId) {
      return res.status(400).json({ success: false, error: "Select the wallet/ledger to adjust" });
    }
    if (direction !== "credit" && direction !== "debit") {
      return res.status(400).json({ success: false, error: "direction must be 'credit' or 'debit'" });
    }
    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ success: false, error: "amount must be a positive number" });
    }
    if (narration.length < 3) {
      return res.status(400).json({ success: false, error: "narration is required (min 3 chars) — explain WHY the balance is being corrected" });
    }

    // Fail fast: wallet must exist and belong to the selected owner.
    const walletRes = await query(`SELECT w.*, u.name AS user_name, u.email AS user_email, b.name AS business_name
                                    FROM wallets w
                                    LEFT JOIN users u ON u.id = w.user_id
                                    LEFT JOIN businesses b ON b.id = w.business_id
                                    WHERE w.id = $1 LIMIT 1`, [walletId]);
    const wallet = walletRes.rows[0];
    if (!wallet) {
      return res.status(404).json({ success: false, error: "Wallet not found" });
    }
    if (userId && wallet.user_id && wallet.user_id !== userId) {
      return res.status(400).json({ success: false, error: "The selected wallet does not belong to the selected user" });
    }
    if (businessId && wallet.business_id && wallet.business_id !== businessId) {
      return res.status(400).json({ success: false, error: "The selected wallet does not belong to the selected business" });
    }
    const balance = Number(wallet.balance ?? 0);
    if (direction === "debit" && !allowNegative && balance < amount) {
      return res.status(400).json({ success: false, error: `Insufficient wallet balance: ${balance.toFixed(2)} ${wallet.currency} available, ${amount.toFixed(2)} requested.` });
    }

    const ownerLabel = wallet.user_email || wallet.business_name || walletId;
    const request = await createApprovalRequest({
      requestType: "user_wallet_adjust",
      summary: `${direction === "credit" ? "Credit" : "Debit"} ${amount.toFixed(2)} ${wallet.currency || "NGN"} on ${ownerLabel}'s wallet (${balance.toFixed(2)} → ${(direction === "credit" ? balance + amount : balance - amount).toFixed(2)}) — ${narration}`,
      payload: { userId, businessId, walletId, direction, amount, currency: wallet.currency || "NGN", narration, allowNegative, __initiatedBy: admin.adminId },
      req,
    });

    res.json({
      success: true,
      message: "Balance adjustment submitted for approval — it will execute once a different admin approves it",
      data: { approvalRequest: request, wallet: { id: wallet.id, currency: wallet.currency, balance } },
    });
  } catch (error: any) {
    console.error("User wallet adjust request error:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to submit balance adjustment" });
  }
});

// ---------------------------------------------------------------------------
// USER SEARCH (for the debit/credit dropdown + VA ownership picks) —
// searches by email, phone or name; also returns the owner's wallets so the
// admin can pick the exact ledger to adjust.
// ---------------------------------------------------------------------------
protectedRouter.get("/platform-users/search", requirePermission("manage_finance"), async (req: AuthenticatedAdminRequest, res) => {
  try {
    const q = String(req.query.q ?? "").trim();
    if (q.length < 2) {
      return res.json({ success: true, data: [] });
    }
    const like = `%${q}%`;
    const rows = await query(
      `SELECT u.id, u.name, u.email, u.phone_number, u.kyc_status, u.status AS user_status,
              b.id AS business_id, b.name AS business_name,
              COALESCE((
                SELECT json_agg(json_build_object(
                         'id', w.id, 'currency', w.currency, 'balance', w.balance,
                         'status', w.status, 'user_id', w.user_id, 'business_id', w.business_id
                       ) ORDER BY w.created_at)
                FROM wallets w WHERE w.user_id = u.id OR w.business_id = b.id
              ), '[]'::json) AS wallets
       FROM users u
       LEFT JOIN businesses b ON b.id = u.business_id
       WHERE u.email ILIKE $1 OR u.name ILIKE $1 OR COALESCE(b.name, '') ILIKE $1
          OR u.username ILIKE $1
          OR REPLACE(COALESCE(u.phone_number, ''), ' ', '') ILIKE REPLACE($1, ' ', '')
       ORDER BY u.created_at DESC
       LIMIT 20`,
      [like],
    );
    res.json({ success: true, data: rows.rows });
  } catch (error: any) {
    console.error("Platform user search failed:", error?.message);
    res.status(500).json({ success: false, error: error.message || "User search failed" });
  }
});

// ---------------------------------------------------------------------------
// BULK VA REGENERATION — maker-checker gated. Regeneration always uses the
// ACTIVE provider at execution time.
// ---------------------------------------------------------------------------
protectedRouter.post("/virtual-accounts/regenerate-bulk", requirePermission('manage_finance'), async (req: AuthenticatedAdminRequest, res) => {
  try {
    const { all, businessId, userId, walletIds } = req.body || {};
    if (!all && !businessId && !userId && !(Array.isArray(walletIds) && walletIds.length > 0)) {
      return res.status(400).json({ success: false, error: "Provide all=true, businessId, userId or walletIds[]" });
    }

    // Scope preview so the summary line is human-readable in the review queue.
    const walletIdList = await resolveBulkRegenWallets({ all, businessId, userId, walletIds });
    const request = await createApprovalRequest({
      requestType: "va_regenerate_bulk",
      summary: `Regenerate ${walletIdList.length} virtual account${walletIdList.length === 1 ? "" : "s"} on the ACTIVE provider${all ? " (every business wallet)" : ""}`,
      payload: { all: !!all, businessId: businessId || null, userId: userId || null, walletIds: Array.isArray(walletIds) ? walletIds.map(String) : null, __initiatedBy: req.admin!.adminId },
      req,
    });

    res.json({
      success: true,
      message: "Bulk regeneration submitted for approval — it will execute on the active provider once a different admin approves it",
      data: { approvalRequest: request, walletCount: walletIdList.length },
    });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message || "Failed to submit bulk regeneration" });
  }
});

// DELETE a virtual account (single row by id) — maker-checker gated.
protectedRouter.post("/virtual-accounts/:vaId/delete", requirePermission('manage_finance'), async (req: AuthenticatedAdminRequest, res) => {
  try {
    const vaRes = await query(
      `SELECT va.id, va.virtual_account_number, va.payment_provider, va.bank_code, va.account_name,
              w.id AS wallet_id, w.user_id, w.business_id, u.email AS user_email, b.name AS business_name
       FROM virtual_accounts va
       LEFT JOIN wallets w ON w.id = va.wallet_id
       LEFT JOIN users u ON u.id = w.user_id
       LEFT JOIN businesses b ON b.id = w.business_id
       WHERE va.id = $1 LIMIT 1`,
      [req.params.vaId],
    );
    const va = vaRes.rows[0];
    if (!va) {
      return res.status(404).json({ success: false, error: "Virtual account not found" });
    }

    const request = await createApprovalRequest({
      requestType: "va_delete",
      summary: `Delete virtual account ${va.virtual_account_number} (${va.payment_provider}${va.user_email ? `, ${va.user_email}` : va.business_name ? `, ${va.business_name}` : ""})`,
      payload: { vaId: va.id, walletId: va.wallet_id, userId: va.user_id || null, businessId: va.business_id || null, provider: va.payment_provider, __initiatedBy: req.admin!.adminId },
      req,
    });

    res.json({
      success: true,
      message: "Virtual account deletion submitted for approval — it will execute once a different admin approves it",
      data: { approvalRequest: request },
    });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message || "Failed to submit virtual account deletion" });
  }
});

// ---------------------------------------------------------------------------
// VA DETAIL — full information for one virtual account: provider record,
// owning wallet/user/business, wallet balance and the funding transactions
// that landed on this account (where attributable via provider reference).
// ---------------------------------------------------------------------------
protectedRouter.get("/virtual-accounts/:vaId", requirePermission('manage_finance'), async (req: AuthenticatedAdminRequest, res) => {
    try {
        // Accept either the virtual_accounts row id or the owning wallet id —
        // the direct single-regenerate endpoint takes both, so detail should too.
        let vaRes = await query(
            `SELECT va.*, w.balance AS wallet_balance, w.currency AS wallet_currency, w.wallet_type,
                    w.user_id AS wallet_user_id, w.business_id AS wallet_business_id,
                    u.name AS user_name, u.email AS user_email, u.phone_number AS user_phone,
                    b.name AS business_name, b.id AS business_id
             FROM virtual_accounts va
             LEFT JOIN wallets w ON w.id = va.wallet_id
             LEFT JOIN users u ON u.id = w.user_id
             LEFT JOIN businesses b ON b.id = w.business_id
             WHERE va.id = $1 LIMIT 1`,
            [req.params.vaId],
        );
        if (vaRes.rows.length === 0) {
            vaRes = await query(
                `SELECT va.*, w.balance AS wallet_balance, w.currency AS wallet_currency, w.wallet_type,
                        w.user_id AS wallet_user_id, w.business_id AS wallet_business_id,
                        u.name AS user_name, u.email AS user_email, u.phone_number AS user_phone,
                        b.name AS business_name, b.id AS business_id
                 FROM virtual_accounts va
                 LEFT JOIN wallets w ON w.id = va.wallet_id
                 LEFT JOIN users u ON u.id = w.user_id
                 LEFT JOIN businesses b ON b.id = w.business_id
                 WHERE va.wallet_id = $1
                 ORDER BY va.created_at DESC LIMIT 1`,
                [req.params.vaId],
            );
        }
        const va = vaRes.rows[0];
        if (!va) {
            return res.status(404).json({ success: false, error: "Virtual account not found" });
        }

        // Funding history on this wallet (recent first) — the VA account number
        // rides in provider metadata on funding transactions where available.
        const txRes = await query(
            `SELECT id, reference, amount, currency, status, type, transaction_type, description,
                    payment_provider, created_at
             FROM transactions
             WHERE wallet_id = $1
             ORDER BY created_at DESC
             LIMIT 25`,
            [va.wallet_id],
        ).catch(() => ({ rows: [] as any[] }));

        // Live provider health/config snapshot for this VA's provider.
        const { getProviderConfigStatus } = await import("../services/providers/factory");
        const providerStatus = (getProviderConfigStatus() as any)[va.payment_provider] || null;

        res.json({
            success: true,
            data: {
                virtualAccount: va,
                providerStatus,
                recentTransactions: txRes.rows,
            },
        });
    } catch (error: any) {
        res.status(500).json({ success: false, error: error.message || "Failed to fetch virtual account" });
    }
});

// ---------------------------------------------------------------------------
// APPROVAL QUEUE — list / approve / reject / cancel.
// ---------------------------------------------------------------------------

protectedRouter.get("/approval-requests", requirePermission("manage_finance"), async (req: AuthenticatedAdminRequest, res) => {
  try {
    await ensureApprovalSchema();
    const page = Math.max(parseInt(req.query.page as string) || 1, 1);
    const limit = Math.min(parseInt(req.query.limit as string) || 20, 100);
    const offset = (page - 1) * limit;

    const filters: string[] = [];
    const params: any[] = [];
    const addFilter = (clause: string, ...values: any[]) => {
      for (const value of values) { params.push(value); clause = clause.replace("?", `$${params.length}`); }
      filters.push(clause);
    };

    const status = String(req.query.status ?? "").toLowerCase();
    if (["pending", "approved", "rejected", "executed", "failed", "cancelled"].includes(status)) addFilter(`status = ?`, status);
    const type = String(req.query.type ?? "").toLowerCase();
    if (["ledger_adjustment", "user_wallet_adjust", "va_regenerate_bulk", "va_delete"].includes(type)) addFilter(`request_type = ?`, type);
    if (req.query.initiatedBy) addFilter(`initiated_by = ?`, String(req.query.initiatedBy));
    if (req.query.from) addFilter(`created_at >= ?`, new Date(String(req.query.from)));
    if (req.query.to) addFilter(`created_at <= ?`, new Date(String(req.query.to)));
    if (req.query.q) {
      const q = `%${String(req.query.q).trim()}%`;
      addFilter(`(summary ILIKE ? OR initiated_by_email ILIKE ? OR approver_email ILIKE ?)`, q, q, q);
    }
    const where = filters.length ? `WHERE ${filters.join(" AND ")}` : "";

    const countRes = await query(`SELECT COUNT(*)::int AS total FROM admin_approval_requests ${where}`, params);
    const total = countRes.rows[0]?.total ?? 0;
    const rows = await query(
      `SELECT * FROM admin_approval_requests ${where}
        ORDER BY CASE WHEN status = 'pending' THEN 0 ELSE 1 END, created_at DESC
        LIMIT ${limit} OFFSET ${offset}`,
      params,
    );
    const counts = await query(`SELECT status, COUNT(*)::int AS count FROM admin_approval_requests GROUP BY status`);

    res.json({
      success: true,
      data: rows.rows,
      total,
      page,
      limit,
      counts: Object.fromEntries(counts.rows.map((r: any) => [r.status, r.count])),
    });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message || "Failed to fetch approval requests" });
  }
});

protectedRouter.post("/approval-requests/:id/approve", requirePermission("manage_finance"), async (req: AuthenticatedAdminRequest, res) => {
  try {
    await ensureApprovalSchema();
    const admin = req.admin!;
    const note = String(req.body?.note ?? "").trim();

    // Atomic claim: only a PENDING request can transition to approved, so a
    // double-click / parallel approver cannot execute twice.
    const claim = await query(
      `UPDATE admin_approval_requests
         SET status = 'approved', approver_id = $2, approver_email = $3, approver_name = $4,
             decision_note = $5, updated_at = CURRENT_TIMESTAMP
       WHERE id = $1 AND status = 'pending'
       RETURNING *`,
      [req.params.id, admin.adminId, (await adminIdentity(admin.adminId)).email, (await adminIdentity(admin.adminId)).name, note || null],
    );
    const request = claim.rows[0];
    if (!request) {
      const existing = await query(`SELECT * FROM admin_approval_requests WHERE id = $1`, [req.params.id]);
      if (existing.rows.length === 0) return res.status(404).json({ success: false, error: "Approval request not found" });
      if (existing.rows[0].initiated_by === admin.adminId) {
        return res.status(403).json({ success: false, error: "You initiated this request — a different admin must approve it" });
      }
      return res.status(409).json({ success: false, error: `Request is already ${existing.rows[0].status}` });
    }
    if (request.initiated_by === admin.adminId) {
      // Roll the claim back — the initiator must never be the approver.
      await query(
        `UPDATE admin_approval_requests SET status = 'pending', approver_id = NULL, approver_email = NULL, approver_name = NULL, decision_note = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
        [request.id],
      );
      return res.status(403).json({ success: false, error: "You initiated this request — a different admin must approve it" });
    }

    // EXECUTE the exact payload that was initiated.
    try {
      const result = await executeApprovalPayload(admin.adminId, request.request_type as ApprovalType, request.payload);
      const done = await query(
        `UPDATE admin_approval_requests SET status = 'executed', result = $2::jsonb, executed_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = $1 RETURNING *`,
        [request.id, JSON.stringify(result)],
      );
      try {
        await logAuditEvent({
          action: "approval_request_executed",
          entityType: "admin_approval_requests",
          entityId: request.id,
          newValues: { type: request.request_type, result },
        });
      } catch { /* best-effort */ }
      return res.json({ success: true, message: "Approved and executed", data: done.rows[0] });
    } catch (execError: any) {
      console.error("Approval execution failed:", execError);
      const failed = await query(
        `UPDATE admin_approval_requests SET status = 'failed', result = $2::jsonb, updated_at = CURRENT_TIMESTAMP WHERE id = $1 RETURNING *`,
        [request.id, JSON.stringify({ error: execError?.message || "Execution failed" })],
      );
      return res.status(500).json({ success: false, error: `Approval recorded but execution failed: ${execError?.message || "unknown error"}`, data: failed.rows[0] });
    }
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message || "Failed to approve request" });
  }
});

protectedRouter.post("/approval-requests/:id/reject", requirePermission("manage_finance"), async (req: AuthenticatedAdminRequest, res) => {
  try {
    await ensureApprovalSchema();
    const admin = req.admin!;
    const reason = String(req.body?.reason ?? "").trim();
    if (reason.length < 3) {
      return res.status(400).json({ success: false, error: "A rejection reason is required (min 3 chars)" });
    }
    const identity = await adminIdentity(admin.adminId);
    const claim = await query(
      `UPDATE admin_approval_requests
         SET status = 'rejected', approver_id = $2, approver_email = $3, approver_name = $4,
             decision_note = $5, updated_at = CURRENT_TIMESTAMP
       WHERE id = $1 AND status = 'pending'
       RETURNING *`,
      [req.params.id, admin.adminId, identity.email, identity.name, reason],
    );
    const request = claim.rows[0];
    if (!request) {
      const existing = await query(`SELECT * FROM admin_approval_requests WHERE id = $1`, [req.params.id]);
      if (existing.rows.length === 0) return res.status(404).json({ success: false, error: "Approval request not found" });
      if (existing.rows[0].initiated_by === admin.adminId) {
        return res.status(403).json({ success: false, error: "You initiated this request — a different admin must review it" });
      }
      return res.status(409).json({ success: false, error: `Request is already ${existing.rows[0].status}` });
    }
    if (request.initiated_by === admin.adminId) {
      await query(
        `UPDATE admin_approval_requests SET status = 'pending', approver_id = NULL, approver_email = NULL, approver_name = NULL, decision_note = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
        [request.id],
      );
      return res.status(403).json({ success: false, error: "You initiated this request — a different admin must review it" });
    }
    try {
      await logAuditEvent({ action: "approval_request_rejected", entityType: "admin_approval_requests", entityId: request.id, newValues: { type: request.request_type, reason } });
    } catch { /* best-effort */ }
    res.json({ success: true, message: "Request rejected", data: request });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message || "Failed to reject request" });
  }
});

protectedRouter.post("/approval-requests/:id/cancel", requirePermission("manage_finance"), async (req: AuthenticatedAdminRequest, res) => {
  try {
    await ensureApprovalSchema();
    const admin = req.admin!;
    const claim = await query(
      `UPDATE admin_approval_requests SET status = 'cancelled', updated_at = CURRENT_TIMESTAMP
       WHERE id = $1 AND status = 'pending' AND initiated_by = $2 RETURNING *`,
      [req.params.id, admin.adminId],
    );
    if (claim.rows.length === 0) {
      return res.status(409).json({ success: false, error: "Only your own pending requests can be cancelled" });
    }
    res.json({ success: true, message: "Request cancelled", data: claim.rows[0] });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message || "Failed to cancel request" });
  }
});

// ---------------------------------------------------------------------------
// PRESTMIT ACCOUNT PIN — dashboard-managed override for the historically
// stale/duplicated .env value (owner: the PIN is 1998). GET returns a masked
// view; PUT rotates it (immediately effective, cache invalidated).
// ---------------------------------------------------------------------------
protectedRouter.get("/settings/prestmit-pin", requirePermission("manage_finance"), async (req: AuthenticatedAdminRequest, res) => {
  try {
    const { getPrestmitAccountPin } = await import("../services/prestmit");
    const pin = await getPrestmitAccountPin();
    const dbRes = await query(`SELECT value, updated_at FROM system_settings WHERE key = 'prestmit_account_pin' LIMIT 1`);
    res.json({
      success: true,
      data: {
        configured: pin.length > 0,
        masked: pin ? `${"•".repeat(Math.max(pin.length - 2, 0))}${pin.slice(-2)}` : null,
        source: dbRes.rows.length > 0 ? "database (admin-managed)" : (process.env.PRESTMIT_ACCOUNT_PIN ? "environment" : "not set"),
        updatedAt: dbRes.rows[0]?.updated_at ?? null,
      },
    });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message || "Failed to read Prestmit PIN status" });
  }
});

protectedRouter.put("/settings/prestmit-pin", requirePermission("manage_finance"), async (req: AuthenticatedAdminRequest, res) => {
  try {
    const pin = String(req.body?.pin ?? "").trim();
    if (!/^\d{4}$/.test(pin)) {
      return res.status(400).json({ success: false, error: "PIN must be exactly 4 digits" });
    }
    await query(
      `INSERT INTO system_settings (key, value, description)
       VALUES ('prestmit_account_pin', $1, 'Prestmit partner account operations PIN (admin-managed override for the deploy .env)')
       ON CONFLICT (key) DO UPDATE SET value = $1, updated_at = CURRENT_TIMESTAMP`,
      [pin],
    );
    const { invalidateAccountPinCache } = await import("../services/prestmit");
    invalidateAccountPinCache();
    try {
      await logAuditEvent({ action: "prestmit_pin_rotated", entityType: "system_settings", entityId: "prestmit_account_pin", newValues: { masked: `••••${pin.slice(-2)}` } });
    } catch { /* best-effort */ }
    res.json({ success: true, message: "Prestmit account PIN updated — active immediately" });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message || "Failed to update Prestmit PIN" });
  }
});

// ===========================================================================
// END MAKER-CHECKER SECTION
// ===========================================================================

export default router;
