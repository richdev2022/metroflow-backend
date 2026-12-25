// env-override MUST be first: re-applies .env over stale pm2-injected env vars
// (dotenv alone does not override, so an edited .env silently lost to old pm2 snapshots).
import "./env-override";
import "dotenv/config";
import * as Sentry from "@sentry/node";
import express from "express";
import path from "path";
// import { fileURLToPath } from 'url';
import cors from "cors";
import swaggerUi from "swagger-ui-express";
import { specs } from "./swagger";
import { isOverdue } from "./utils/date";
import logger from "./lib/logger";
import { clientRequestErrorHandler } from "./lib/clientRequestErrors";
import { corsOptions } from "./cors";

// Sentry is initialized in instrument.ts which is imported first in the entry file
let sentryInitialized = !!process.env.SENTRY_DSN;

// const __filename = fileURLToPath(import.meta.url);
// const __dirname = path.dirname(__filename);


  // PERSONAL APP — routes + routers (mounted below)
  import personalAuthRouter, { registerPersonal, mintSsoTicket, redeemSsoTicket } from "./features/personal/routes/auth";
  import personalSocialRouter from "./features/personal/routes/social";
  import personalSocialGroupsRouter from "./features/personal/routes/social-groups";
  import personalSocialGraphRouter from "./features/personal/routes/social-graph";
  import personalLiveRouter from "./features/personal/routes/live";
  import personalMarketplaceRouter from "./features/personal/routes/marketplace";
  import personalGiftcardsRouter from "./features/personal/routes/giftcards";
  import personalCryptoRouter from "./features/personal/routes/crypto";
  import personalVirtualcardsRouter from "./features/personal/routes/virtualcards";
  import personalEsimRouter from "./features/personal/routes/esim";
  import billsUnifiedRouter from "./features/personal/routes/bills";
  import personalRmbRouter from "./features/personal/routes/rmb";
  import { sogoWebhookHandler } from "./routes/personal-webhooks";
  import { esimGoWebhookHandler } from "./routes/personal-webhooks";
  import savingsPersonalRouter from "./features/personal/savings";
  import personalDonationsRouter from "./features/personal/routes/donations";
  import personalRoundupRouter from "./features/personal/routes/roundup";
  import personalSplitsRouter from "./features/personal/routes/splits";
  import personalPotsRouter from "./features/personal/routes/pots";
  import personalWithdrawalsRouter from "./features/personal/routes/withdrawals";
  import personalCirclesRouter from "./features/personal/routes/circles";
  import personalInsightsRouter from "./features/personal/routes/insights";
  import personalLiveShopRouter from "./features/personal/routes/live-shop";
  import { prestmitWebhookHandler, bitnobWebhookHandler, stablecoinWebhookHandler } from "./routes/personal-webhooks";
  import stablecoinRouter from "./features/personal/stablecoin";
  import adminPersonalRouter from "./routes/admin_personal";
  import adminGiftcardsAccountRouter from "./routes/admin_giftcards_account";
  import adminRevenueRouter from "./routes/admin_revenue";
  import adminEsimRouter from "./routes/admin_esim";
  import adminProvidersRouter from "./routes/admin_providers";
  import adminGiftcardRoutingRouter from "./routes/admin_giftcard_routing";
  import adminLiquidityRouter from "./routes/admin_liquidity";
  import adminVirtualcardsRouter from "./routes/admin_virtualcards";
  import personalProductsAdminRouter from "./features/personal/admin";
import {
  registerBusiness,
  verifyOTP,
  login,
  resendOTP,
  forgotPassword,
  verifyResetOTP,
  resetPassword,
  googleAuth,
  appleAuth,
  setPassword,
  changePassword,
  getMe,
  listWorkspaces,
  switchWorkspace,
} from "./routes/auth";
import { biometricEnroll, biometricLogin, biometricRevoke, biometricStatus } from "./routes/auth";
import {
  getTasks,
  createTask,
  bulkCreateTasks,
  updateTask,
  bulkUpdateTasks,
  deleteTask,
  bulkDeleteTasks,
  getBoard,
  uploadTaskAttachments,
  getTaskAttachments,
  deleteTaskAttachment,
} from "./routes/tasks";
import {
  getTeamMembers,
  getTeamRanking,
  getTopTeamRanking,
  inviteTeamMember,
  acceptInvite,
  verifyInviteToken,
  getTeamMemberById,
  updateTeamMemberStatus,
  updateTeamMemberRole,
  deleteTeamMember,
} from "./routes/team";
import { getComments, createComment, deleteComment, toggleReaction } from "./routes/comments";
import { getEpics, createEpic, linkTasksToEpic, backfillEpics } from "./routes/epics";
import {
  assignTasks,
  getAssignments,
  removeAssignment,
} from "./routes/assignments";
import { getActivityLogs } from "./routes/activity";
import { getIdeas, createIdea, updateIdeaStatus, updateIdea, deleteIdea } from "./routes/ideas";
import productDocsRouter from "./routes/product_docs";
import adminRouter from "./routes/admin";
import subscriptionRouter from "./routes/subscription";
import webhookRouter from "./routes/webhook";
import dashboardRouter from "./routes/dashboard";
import rolesRouter from "./routes/roles";
import { requireTeamPermission } from "./middleware/teamAuth";
import transferRouter from "./routes/transfers";
import disputesRouter from "./routes/disputes";
import fraudRouter from "./routes/fraud";
import payrollRouter from "./routes/payroll";
import settingsRouter from "./routes/settings";
import { rtcRouter } from "./lib/calling/routes";
import { livekitWebhookRouter } from "./lib/calling/webhook";
import kycRouter from "./routes/kyc";
import businessKycRouter from "./routes/business-kyc";
import walletRouter from "./routes/wallet";
import adminFeesRouter from "./routes/admin_fees";
import feesRouter from "./routes/fees";
import paymentLinksRouter from "./routes/payment_links";
import aiCreditsRouter from "./routes/ai_credits";
import invoicesRouter from "./routes/invoices";
import storeRouter from "./routes/store";
import friendsRouter from "./routes/friends";
import recurringRouter from "./routes/recurring";
import providersRouter from "./routes/providers";
import geoRouter from "./routes/geo";
import { getStatuses, createStatus, deleteStatus, viewStatus, likeStatus, getStatusLikes, repostStatus } from "./routes/statuses";
import testCommunicationsRouter from "./routes/test-communications";
import taskStatusesRouter from "./routes/task-statuses";
import { getMeetings, createMeeting, updateMeeting, deleteMeeting, getMeetingByCode, getMeetingById, addMeetingParticipants, joinMeeting, leaveMeeting, validateMeetingAccess, guestValidateMeeting, generateMeetingInvite, guestJoinMeeting, getMeetingTranscript, getMeetingNotes, generateMeetingNotesEndpoint, getMeetingReport } from "./routes/meetings";
import { getConversations, getConversationMessages, createConversation, sendMessage, markConversationAsRead, deleteConversation, uploadChatMedia, searchChatGifs, editMessage, deleteMessage, getParticipants, leaveConversation, updateParticipantRole, removeParticipant, aiTranslateMessage, aiSmartReplies, aiSummarizeConversation, lookupChatContact, inviteChatContact, getChatGuestContacts, deleteChatGuestContact, addChatParticipants, getChatInvite, rotateChatInvite, joinChatByInvite } from "./routes/chat";
import { blockUser, unblockUser, listBlocked } from "./routes/blocks";
import { getAiStatus, postAiChat, postAiChatStream, getAiHistory, deleteAiHistory, getAiVideoJob, getAiUsage, postAiAttachment, aiAttachmentUpload, requireMetricAiAccess } from "./routes/ai";
import { getCalls, createCall, updateCall, joinCall, leaveCall, getCallByCode, getCallDetail, getCallTranscript, deleteCall, addCallParticipants, generateCallInvite, validateCallAccess, guestJoinCall, guestValidateCall, pushAckCall, rejectCallRest, reapStaleCalls } from "./routes/calls";
import { getRecordings, createRecording, updateRecording, deleteRecording, uploadRecording, getRecordingById } from "./routes/recordings";
import { getNotifications, getUnreadCount, markNotificationAsRead, markAllNotificationsAsRead, takeNotificationAction, registerDevice, unregisterDevice } from "./routes/notifications";
import { subscribePush, unsubscribePush, getVapidPublicKeyEndpoint } from "./routes/push";
import { isPushConfigured, pushDeliveryMode } from "./services/push";
import { isWebPushConfigured } from "./services/webPush";
import {
  initializeDatabase,
  query,
  resolvedDatabaseName,
  verifySchema,
} from "./db";
import { runPostInitializeMigrations } from "./migrations";
import { isGlmConfigured } from "./lib/glm";
import { isTenorConfigured } from "./lib/config-flags";
import { getMediasoupDiagnostics } from "./lib/mediasoup";
import { getCloudStorage, r2Storage } from "./lib/storage";
import publicRouter from "./routes/public";
import supportRouter from "./routes/support";
import referralRouter from "./routes/referral";
import { authenticateToken, checkTeamLimit, checkSubscriptionStatus, checkFeaturePermission } from "./middleware/auth";
import { rateLimiter, secureHeaders, sanitizeMiddleware } from "./middleware/security";
import { processSubscriptionRenewals } from "./services/subscription";
import { processPendingProductDocJobs } from "./services/productDocJobs";
import { startTransferMonitor } from "./services/transfer";
import * as cron from "node-cron";
import { getStore } from "@netlify/blobs";
import { initRedis, getRedisClient, isRedisDisabled } from "./lib/cache";
import { payloadEncryptionMiddleware } from "./middleware/payload-encryption";
import { requestLoggerMiddleware, startRequestLogRetention } from "./middleware/request-logger";
import { transferQueue, productDocQueue, scheduledQueue } from "./lib/queues";
// Import workers for non-serverless environments
if (!process.env.NETLIFY && !process.env.LAMBDA_TASK_ROOT) {
  import("./lib/workers");
}

async function updateOverdueTasks() {
  try {
    console.log("Updating overdue tasks...");
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    
    // Update tasks that are overdue
    await query(`
      UPDATE tasks
      SET is_overdue = TRUE, updated_at = CURRENT_TIMESTAMP
      WHERE is_overdue = FALSE
        AND status != 'completed'
        AND (
          (due_date IS NOT NULL AND due_date < $1)
          OR (due_date IS NULL AND end_date < $1)
        )
    `, [today.toISOString().split('T')[0]]);
    
    // Update tasks that are no longer overdue (if dates changed)
    await query(`
      UPDATE tasks
      SET is_overdue = FALSE, updated_at = CURRENT_TIMESTAMP
      WHERE is_overdue = TRUE
        AND status != 'completed'
        AND (
          (due_date IS NOT NULL AND due_date >= $1)
          OR (due_date IS NULL AND end_date >= $1)
        )
    `, [today.toISOString().split('T')[0]]);
    
    console.log("Overdue tasks updated successfully");
  } catch (error) {
    console.error("Error updating overdue tasks:", error);
  }
}

export async function createServer() {
  const app = express();

  // Sentry is initialized at the top, we'll keep our current setup is already initialized
  // No Handlers in Sentry v10, keep existing setup

  // Initialize Redis
  initRedis();
  logger.info("✅ Redis initialization attempted");

  // Initialize database with retries. initializeDatabase() is fully
  // idempotent (CREATE TABLE IF NOT EXISTS / ADD COLUMN IF NOT EXISTS), so
  // re-running it after a transient failure (cold-start, quota blip,
  // connection reset) is safe and completes the previously-partial schema.
  // Serverless keeps a single attempt: function timeouts are short.
  const isServerlessEnv = Boolean(process.env.NETLIFY || process.env.LAMBDA_TASK_ROOT);
  const DB_INIT_MAX_ATTEMPTS = isServerlessEnv ? 1 : 5;
  const DB_INIT_RETRY_DELAY_MS = 5_000;
  let isDbReady = false;
  let dbInitError: any = null;

  const dbInitPromise = (async () => {
    for (let attempt = 1; attempt <= DB_INIT_MAX_ATTEMPTS; attempt++) {
      try {
        await initializeDatabase();
        // Post-init migrations + one-off ledger backfills (idempotent)
        await runPostInitializeMigrations();
        // Authoritative schema check — AFTER every table-creating migration
        // has run (checking inside initializeDatabase always reported the
        // revenue/RBAC tables missing because their migrations run later).
        await verifySchema();
        logger.info("✅ Database initialized successfully");
        isDbReady = true;
        return;
      } catch (error: any) {
        dbInitError = error;
        if (attempt < DB_INIT_MAX_ATTEMPTS) {
          const delay = DB_INIT_RETRY_DELAY_MS * attempt;
          logger.error(`Database init attempt ${attempt}/${DB_INIT_MAX_ATTEMPTS} failed [${error?.code || "UNKNOWN"}]: ${error?.message}. Retrying in ${delay / 1000}s...`);
          await new Promise((resolve) => setTimeout(resolve, delay));
        }
      }
    }
    logger.error(`❌ Database initialization failed after ${DB_INIT_MAX_ATTEMPTS} attempt(s): ${dbInitError?.message || dbInitError}`);
    if (dbInitError?.code === "3D000") {
      logger.error(`   → PostgreSQL rejected the database name "${resolvedDatabaseName || "?"}".`);
      logger.error("     Almost always a typo in the DATABASE_URL line of .env (e.g. a stray '>' from a manual edit).");
      logger.error("     Check it with:  grep -n '^DATABASE_URL' .env");
      logger.error("     The name between the last '/' and '?' must EXACTLY match the database created at your provider (Neon console → project → Dashboard → database name).");
      logger.error("     After fixing:   pm2 restart metroflow --update-env");
    }
  })();

  // Post-init tasks that need the database. On a persistent server (PM2/VPS)
  // the HTTP listener must NOT wait for this: the deploy health check probes
  // /api/ping within 60s of the pm2 restart, and a cold Neon connection plus
  // first-run migrations must never delay the bind (this previously made every
  // deploy report "server did not answer .../api/ping within 60s" and put pm2
  // into a restart loop). Serverless still awaits — frozen background tasks
  // would never finish there.
  const dbReadyPromise = (async () => {
    await dbInitPromise;
    if (isDbReady) {
      try {
        await updateOverdueTasks();
      } catch (error) {
        logger.error("Post-init updateOverdueTasks failed:", error);
      }
    } else {
      // Stay up: /api/ping keeps answering (deploys stay green), the DB check
      // middleware returns 503 for data routes, and the next restart re-runs
      // the fully idempotent initialization.
      logger.error("Server is up, but the database is unavailable — data routes return 503 until initialization succeeds.");
    }
  })();

  if (isServerlessEnv) {
    console.log("Serverless environment detected, awaiting database initialization...");
    await dbReadyPromise;
    if (!isDbReady) {
      throw dbInitError ?? new Error("Database initialization failed");
    }
  }

  // Middleware
  cron.schedule("0 * * * *", async () => {
    if (!isDbReady) return; // DB still initializing — skip this tick
    try {
      logger.info("Running activity log cleanup...");
      const threeDaysAgo = new Date();
      threeDaysAgo.setDate(threeDaysAgo.getDate() - 3);

      const result = await query(
        "DELETE FROM activity_logs WHERE created_at < $1",
        [threeDaysAgo],
      );

      logger.info(`Cleaned up ${result.rowCount} old activity logs`);

      // Check for expired trials
      logger.info("Checking for expired trials...");
      const expiredResult = await query(`
        UPDATE businesses 
        SET subscription_status = 'inactive' 
        WHERE trial_ends_at < NOW() 
          AND subscription_status = 'active'
          AND plan_id IN (SELECT id FROM pricing_plans WHERE price = 0 OR trial_days > 0)
        RETURNING id, email
      `);
      
      logger.info(`Deactivated ${expiredResult.rowCount} expired trials`);
      
      // Send expiration warning emails (for trials expiring tomorrow)
      const warningResult = await query(`
        SELECT id, name, email 
        FROM businesses 
        WHERE trial_ends_at BETWEEN NOW() AND NOW() + INTERVAL '1 day'
          AND subscription_status = 'active'
      `);
      
      // Mock sending emails
      warningResult.rows.forEach(b => {
        logger.info(`Sending trial expiration warning to ${b.email}`);
        // await sendEmail(...)
      });

      // Process subscription renewals
      await processSubscriptionRenewals();
      
      // Update overdue tasks
      await updateOverdueTasks();
    } catch (error) {
      logger.error("Cron job error:", error);
    }
  });
  
  // Start transfer reconciliation poller (non-serverless only).
  // Webhook-first design: Flutterwave `transfer.completed` webhooks drive
  // status changes; the poller is a cheap safety net (probe-first query,
  // bounded batch, self-scheduling loop, exponential backoff on DB errors).
  // Started only after the DB is ready so its first probe never fails.
  if (!isServerlessEnv) {
    void dbReadyPromise.then(() => {
      if (isDbReady) startTransferMonitor();
    });
  }

  // api_request_logs retention purge (daily, keeps the audit trail bounded).
  if (!isServerlessEnv) {
    void dbReadyPromise.then(() => {
      startRequestLogRetention();
    });
  }

  // Stale-call reaper (VPS/PM2 only): finalize calls left 'ongoing' forever by
  // a dead socket / missed REST leave. Runs every 10 minutes; the query itself
  // is idempotent and guarded, so overlap with the lazy per-read reap is safe.
  if (!isServerlessEnv) {
    cron.schedule("*/10 * * * *", async () => {
      if (!isDbReady) return;
      try {
        const reaped = await reapStaleCalls();
        if (reaped > 0) logger.info(`[calls] reaper finalized ${reaped} stale call(s)`);
      } catch (error) {
        logger.error("Stale-call reaper error:", error);
      }
    });
  }

  // Bill-payment settlement reaper (VPS/PM2 only): bills left 'processing'
  // mean the customer's wallet was debited but the provider outcome was never
  // recorded (process died mid-provider-call, missed webhook, sandbox
  // provider that never confirms). Pass 1 asks the provider before refunding
  // and settles completions (with cashback); pass 2 recovers refund credits
  // that crashed after the status claim. Both passes are ledger-idempotent.
  if (!isServerlessEnv) {
    cron.schedule("*/5 * * * *", async () => {
      if (!isDbReady) return;
      try {
        const settlement = await import("./features/personal/bill-settlement");
        const settled = await settlement.reconcileProcessingBills(25);
        const recovered = await settlement.recoverMissedRefunds(25);
        if (settled > 0 || recovered > 0) {
          logger.info(`[bills] reaper settled ${settled} pending bill(s), recovered ${recovered} refund(s)`);
        }
      } catch (error) {
        logger.error("Bill settlement reaper error:", error);
      }
    });
  }

  // Meeting reminders (push + email at 60/15 minutes before start).
  // VPS/PM2 only — serverless cannot run per-minute crons. Each tick atomically
  // claims due meeting_reminders rows (sent=FALSE) so ticks never double-send.
  if (!isServerlessEnv) {
    cron.schedule("* * * * *", async () => {
      if (!isDbReady) return; // DB still initializing — skip this tick
      try {
        const { processDueMeetingReminders } = await import("./services/meetingReminders");
        const result = await processDueMeetingReminders();
        if (result.processed > 0) {
          logger.info(`[meetingReminders] delivered ${result.processed} reminder(s)`);
        }
      } catch (error) {
        logger.error("Meeting reminders cron error:", error);
      }
    });

    // Recurring Billing charge engine — runs every 5 minutes, charges each
    // due customer subscription (wallet path debits the subscriber's wallet
    // instantly; checkout path queues a hosted-checkout charge and emails the
    // pay link). Idempotent via the next_charge_date claim inside
    // processDueSubscriptionCharges.
    cron.schedule("*/5 * * * *", async () => {
      if (!isDbReady) return; // DB still initializing — skip this tick
      try {
        const { processDueSubscriptionCharges } = await import("./routes/recurring");
        const result = await processDueSubscriptionCharges();
        if (result.processed > 0) {
          logger.info(`[Recurring] charges processed ${result.processed}: ${result.succeeded} ok, ${result.failed} failed`);
        }
      } catch (error) {
        logger.error("Recurring billing cron error:", error);
      }
      // Sogo gift card reconciliation: settle completed sell trades (credit
      // wallets) + pull codes for fulfilled buy orders.
      try {
        const { processSogoGiftcardSync } = await import("./features/personal/routes/giftcards");
        await processSogoGiftcardSync();
      } catch (error: any) {
        logger.error("Sogo giftcard sync cron error:", error?.message);
      }
      // Prestmit gift card reconciliation: the webhook alone cannot be trusted
      // to settle every trade — poll live status for pending sells/buys and
      // complete/refund them exactly like the webhook would.
      try {
        const { processPrestmitGiftcardSync } = await import("./features/personal/routes/giftcards");
        await processPrestmitGiftcardSync();
      } catch (error: any) {
        logger.error("Prestmit giftcard sync cron error:", error?.message);
      }
      // Provider health probes (every 15 min ≈ every 3rd tick): feed the
      // routing engine's failover decisions with fresh up/down state.
      try {
        if (!globalThis.__gcHealthProbeTick) globalThis.__gcHealthProbeTick = 0;
        globalThis.__gcHealthProbeTick = (globalThis.__gcHealthProbeTick + 1) % 3;
        if (globalThis.__gcHealthProbeTick === 1) {
          const { probeAllProviders } = await import("./features/personal/giftcard-routing");
          probeAllProviders().catch((e: any) => logger.warn("giftcard health probe failed:", e?.message));
        }
      } catch (error: any) {
        logger.warn("giftcard health probe cron error:", error?.message);
      }
      // Sogo crypto deposit reconciliation: a missed webhook can no longer
      // strand a funded deposit in 'processing' — the poller ASKS the provider
      // (by reference / on-chain tx hash), settles completions, and expires
      // never-confirmed claims after 24h. Same engine as the webhook.
      try {
        const { reconcilePendingCryptoDeposits } = await import("./features/personal/crypto-deposit-settlement");
        const settledDeposits = await reconcilePendingCryptoDeposits(25);
        if (settledDeposits > 0) {
          logger.info(`[crypto] deposit poller reconciled ${settledDeposits} pending deposit(s)`);
        }
      } catch (error: any) {
        logger.error("Crypto deposit poller error:", error?.message);
      }
    });

    // Provider Liquidity watch — every 15 minutes, forecast each provider
    // wallet's runway from live balances + transaction velocity and alert the
    // reconciliation officers (console bell + toasts + email + optional FCM)
    // BEFORE a dry float starts failing live transactions. Idempotent within
    // the configured alert cooldown; a dry-run when alerting is disabled.
    cron.schedule("*/15 * * * *", async () => {
      if (!isDbReady) return;
      try {
        const { runLiquidityAlertCheck } = await import("./services/liquidity");
        const result = await runLiquidityAlertCheck({ reason: "cron" });
        if (result.actions.length > 0) {
          logger.warn(
            `[Liquidity] ${result.actions.length} provider wallet(s) need pre-funding — ` +
              `${result.notifications_created} alert(s) raised, ${result.emails_sent} email(s), ${result.pushes_sent} push(es)`,
          );
        }
      } catch (error) {
        logger.error("Liquidity cron error:", error);
      }
    });
  }

  // Serverless fallback: in serverless environments there is no persistent
  // process, so a per-minute cron stands in for the poller. On a persistent
  // server (PM2/VPS) this MUST NOT run - the poller above already covers it,
  // and a second scheduler would double the database load.
  if (process.env.NETLIFY || process.env.LAMBDA_TASK_ROOT) {
    cron.schedule("* * * * *", async () => {
      try {
        const { checkProcessingTransfers } = await import("./services/transfer");
        await checkProcessingTransfers();
      } catch (error) {
        console.error("[Cron] Error checking processing transfers:", error);
      }
    });
  }

  // Logging Middleware
  app.use((req, res, next) => {
    const start = Date.now();
    const { method, url } = req;
    
    res.on("finish", () => {
      const duration = Date.now() - start;
      const status = res.statusCode;
      const log = `${method} ${url} ${status} - ${duration}ms`;

      // Only genuine SERVER faults (5xx) belong in stderr/pm2-error.
      // 4xx are client outcomes — internet scanners constantly probe public
      // APIs (/.git/config, /webui/, unknown admin paths...) and every one of
      // those correctly-rejected probes was flooding the error log and
      // masking real errors. They stay fully visible in the out log and in
      // the api_request_logs audit table.
      if (status >= 500) {
        console.error(log);
      } else {
        console.log(log);
      }
    });
    
    next();
  });

  app.use(cors(corsOptions));

  // Security middleware
  app.use(secureHeaders);
  app.use(rateLimiter);

  // VAPT MF-010 fix: stop advertising the framework version.
  app.disable("x-powered-by");

  app.use(express.json({
    // Capture the raw body for signature-validated webhooks (LiveKit egress events).
    verify: (req: any, _res, buf) => {
      req.rawBody = Buffer.from(buf);
    },
  }));
  app.use(express.urlencoded({ extended: true }));

  // Express 5 leaves `req.body` UNDEFINED when no JSON body was sent (v4 used
  // to default it to {}). Dozens of routes destructure req.body directly
  // (e.g. joinCall: `const { password } = req.body`) and crashed with a 500
  // whenever a client POSTed without a body — mobile's passwordless call
  // join is bodyless, so every mobile-to-mobile call failed with
  // "Failed to join call" AFTER the callee's phone already rang. Normalise
  // once here so every route can rely on req.body being an object.
  app.use((req: any, _res, next) => {
    if (req.body === undefined || req.body === null) req.body = {};
    next();
  });

  // Swagger Documentation
  // VAPT MF-007 fix: /api-docs previously exposed the FULL API surface
  // (every route, parameter shape and business rule) to anonymous internet
  // scanners. In production it now requires an explicit opt-in so real
  // deployments are dark by default:
  //   - SWAGGER_ENABLED=true  -> serve as before (explicit operator choice)
  //   - otherwise (prod)      -> 404
  // Non-production (local dev, previews) keeps docs open.
  const isProd = process.env.NODE_ENV === "production" || !!process.env.NETLIFY;
  const swaggerAllowed = !isProd || process.env.SWAGGER_ENABLED === "true";
  if (swaggerAllowed) {
    const CSS_URL = "https://cdnjs.cloudflare.com/ajax/libs/swagger-ui/5.0.0/swagger-ui.min.css";
    const JS_URL = "https://cdnjs.cloudflare.com/ajax/libs/swagger-ui/5.0.0/swagger-ui-bundle.min.js";
    const JS_PRESET_URL = "https://cdnjs.cloudflare.com/ajax/libs/swagger-ui/5.0.0/swagger-ui-standalone-preset.min.js";

    app.use("/api-docs", swaggerUi.serve, swaggerUi.setup(specs, {
      customCssUrl: CSS_URL,
      customJs: [JS_URL, JS_PRESET_URL]
    }));
  }


  // Serve static files
  // app.use(express.static(path.join(__dirname, "../public")));
  app.use(express.static(path.join(process.cwd(), "public")));
  
  // Serve cloud-stored media by key: GET /files/<key>. R2 uploads without a
  // configured public URL come back as bare object keys — without this route
  // (and the /files/<key> normalization in media-upload) those media render
  // as broken images on web and mobile. Public read is safe: keys embed a
  // random per-upload suffix, mirroring the /uploads fallback's exposure.
  // Express 5 (path-to-regexp v8): wildcards must be named ("/files/*splat" —
  // the old Express 4 "/files/*" throws PathError at startup) and capture an
  // ARRAY of segments in req.params.splat, so join with "/" to rebuild the key.
  app.get("/files/*splat", async (req, res) => {
    try {
      const splat = (req.params as any)["splat"];
      const rawKey = (Array.isArray(splat) ? splat.join("/") : String(splat ?? "")).replace(/^\/+/, "");
      const key = String(rawKey).replace(/^\/+/, "");
      if (!key || key.includes("..") || key.includes("\\") || !r2Storage.isAvailable()) {
        return res.status(404).send("Not found");
      }
      const ext = path.extname(key).toLowerCase();
      const contentType =
        ext === ".png" ? "image/png" :
        ext === ".jpg" || ext === ".jpeg" ? "image/jpeg" :
        ext === ".gif" ? "image/gif" :
        ext === ".webp" ? "image/webp" :
        ext === ".svg" ? "image/svg+xml" :
        ext === ".mp4" ? "video/mp4" :
        ext === ".webm" ? "video/webm" :
        ext === ".mp3" ? "audio/mpeg" :
        ext === ".wav" ? "audio/wav" :
        ext === ".ogg" || ext === ".oga" ? "audio/ogg" :
        ext === ".m4a" ? "audio/mp4" :
        ext === ".pdf" ? "application/pdf" :
        "application/octet-stream";
      res.setHeader("Content-Type", contentType);
      res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
      res.setHeader("Accept-Ranges", "bytes");
      // RANGE STREAMING — video players open "bytes=N-" requests to seek and
      // to start playback mid-file. Answering 200 with the WHOLE object (the
      // previous behavior) forced full-file downloads through Node RAM on
      // every view — the playback "buffering" users reported. Serve bounded
      // 206 windows instead; suffix/malformed ranges keep the legacy 200 path.
      const rangeHeader = req.headers.range;
      if (rangeHeader && /^bytes=\d+-\d*$/.test(String(rangeHeader).trim())) {
        const ranged = await r2Storage.getFileRange(key, String(rangeHeader));
        if (ranged) {
          res.setHeader("Content-Range", `bytes ${ranged.start}-${ranged.end}/${ranged.total}`);
          res.setHeader("Content-Length", String(ranged.buffer.length));
          return res.status(206).send(ranged.buffer);
        }
        return res.status(416).setHeader("Content-Range", "bytes */*").send("Range not satisfiable");
      }
      const buffer = await r2Storage.getFile(key);
      return res.send(buffer);
    } catch (err) {
      return res.status(404).send("Not found");
    }
  });

  // Serve uploaded files
  const isLambda = !!process.env.LAMBDA_TASK_ROOT || !!process.env.NETLIFY;
  const uploadDir = isLambda ? path.join("/tmp", "uploads") : path.join(process.cwd(), "uploads");
  app.use("/uploads", express.static(uploadDir));
  app.get("/uploads/:filename", async (req, res) => {
    try {
      const { filename } = req.params as any;
      if (!isLambda) {
        const localPath = path.join(uploadDir, filename);
        return res.sendFile(localPath);
      }
      const store = getStore("uploads");
      const blob: any = await store.get(filename, { type: "blob" } as any);
      if (!blob) {
        return res.status(404).send("Not found");
      }
      const ab = typeof blob.arrayBuffer === "function" ? await blob.arrayBuffer() : blob;
      const buffer = Buffer.from(ab as ArrayBuffer);
      const ext = path.extname(filename).toLowerCase();
      const contentType =
        ext === ".png" ? "image/png" :
        ext === ".jpg" || ext === ".jpeg" ? "image/jpeg" :
        ext === ".gif" ? "image/gif" :
        "application/octet-stream";
      res.setHeader("Content-Type", contentType);
      res.setHeader("Cache-Control", "public, max-age=31536000");
      return res.send(buffer);
    } catch (e) {
      console.error("Uploads route error:", e);
      return res.status(500).send("Error");
    }
  });

  let lastDocJobRun = 0;
  // Serverless-only: crons cannot run in serverless, so HTTP traffic drives
  // product doc job processing there (throttled to one tick per 15s).
  // On persistent servers the dedicated cron below handles it instead.
  if (process.env.NETLIFY || process.env.LAMBDA_TASK_ROOT) {
    app.use((req, res, next) => {
      const now = Date.now();
      if (now - lastDocJobRun > 15000) {
        lastDocJobRun = now;
        processPendingProductDocJobs(1).catch((e) => console.error("Doc job tick error:", e));
      }
      next();
    });
  }

  // Fix for potential body parsing issues in serverless environment
  app.use((req, res, next) => {
    // Handle Buffer body (common in some serverless environments)
    if (Buffer.isBuffer(req.body)) {
      try {
        const bodyString = req.body.toString('utf8');
        req.body = JSON.parse(bodyString);
        console.log("Parsed body from Buffer");
      } catch (e) {
        console.error("Failed to parse Buffer body:", e);
      }
    }

    // Attempt to recover body from Netlify event if express.json() failed or wasn't triggered
    if ((!req.body || Object.keys(req.body).length === 0) && (req as any).netlifyEvent) {
      const event = (req as any).netlifyEvent;
      if (event.body) {
        try {
          const bodyString = event.isBase64Encoded
            ? Buffer.from(event.body, 'base64').toString('utf8')
            : event.body;
          req.body = JSON.parse(bodyString);
          console.log("Manually parsed body from Netlify event");
        } catch (e) {
          console.error("Failed to parse Netlify event body:", e);
        }
      }
    }

    if (req.body && typeof req.body === "string") {
      try {
        req.body = JSON.parse(req.body);
      } catch (e) {
        console.error("Failed to parse string body:", e);
      }
    }
    
    next();
  });

  // E2E payload encryption (opt-in via `x-mfv-enc: 1`): decrypt request
  // envelopes, wrap res.json so every JSON response leaves as ciphertext.
  // Installed after body parsing/recovery so no stream surgery is needed.
  app.use(payloadEncryptionMiddleware);
  // VAPT MF-004 fix: 5xx response sanitizer. 100+ handlers answer
  // res.status(500).json({ error: error.message }) — when the underlying
  // failure is a database/parser/network error, RAW internals (SQL text,
  // column names, file paths, stack frames, provider payloads) reached
  // clients. This wrapper (mounted AFTER payload-encryption so it wraps
  // OUTERMOST and sees plaintext first) rewrites any leak-shaped string in
  // 5xx bodies to a generic message. Full detail stays in pm2 logs.
  const LEAK_PATTERNS: RegExp[] = [
    /relation\s+"?[a-z0-9_.]+"?\s+does not exist/i,
    /column\s+"?[a-z0-9_.]+"?\s+does not exist/i,
    /syntax error at or near/i,
    /invalid input syntax for type/i,
    /duplicate key value violates unique constraint/i,
    /violates (foreign key|unique|not-null|check) constraint/i,
    /insert or update on table .+ violates/i,
    /password authentication failed/i,
    /role\s+"?[a-z0-9_]+"?\s+does not exist/i,
    /permission denied for (table|relation|function|schema)/i,
    /connect ECONNREFUSED/i,
    /getaddrinfo ENOTFOUND/i,
    /ETIMEDOUT|ECONNRESET|EHOSTUNREACH/i,
    /aggregate function|pg_types| PreparedStmt/i,
    /\bat\s+[\w$.]+\s+\(?.*:\d+:\d+\)?/,
    /\/(home|root|var|srv|app|Users)\/[\w./-]+\.(ts|js|mjs|cjs)/,
    /node_modules[\\/][\w@./-]+/,
    /from\s+environment variable|expected\s+\w+,\s+got/i,
    /postgres(ql)?\s+error/i,
    /error:\s/i,
    /stack\s*trace|traceback/i,
    /\bPROCESSING|\bSSL(?:_)?SYSCALL|sslwr_|libpq/i,
  ];
  type SanitizableBody = Record<string, unknown> | null | undefined;
  function containsLeakDetail(value: unknown, depth = 0): boolean {
    if (depth > 4) return false;
    if (typeof value === "string") return LEAK_PATTERNS.some((re) => re.test(value));
    if (Array.isArray(value)) return value.some((v) => containsLeakDetail(v, depth + 1));
    if (value && typeof value === "object") {
      return Object.values(value as Record<string, unknown>).some((v) => containsLeakDetail(v, depth + 1));
    }
    return false;
  }
  app.use((req: express.Request, res: express.Response, next: express.NextFunction) => {
    const originalJson = res.json.bind(res);
    res.json = ((body: SanitizableBody) => {
      try {
        if (res.statusCode >= 500 && body && typeof body === "object") {
          const scrubbed: any = { ...(body as Record<string, unknown>) };
          if (typeof scrubbed.error === "string" && containsLeakDetail(scrubbed.error)) {
            scrubbed.error = "Internal Server Error";
          }
          if (typeof scrubbed.message === "string" && containsLeakDetail(scrubbed.message)) {
            scrubbed.message = "Internal Server Error";
          }
          // 5xx must never carry internals regardless of shape.
          delete scrubbed.stack;
          delete scrubbed.providerResponse;
          if (containsLeakDetail(scrubbed)) scrubbed.error = "Internal Server Error";
          return originalJson(scrubbed);
        }
      } catch {
        // Sanitizer must never break the response path.
      }
      return originalJson(body);
    }) as typeof res.json;
    next();
  });
  // Encrypted-at-rest audit trail of every API call (admin Activity Logs).
  app.use(requestLoggerMiddleware);

  // Single local cron for product documentation jobs (non-serverless only).
  if (!isServerlessEnv) {
    cron.schedule("* * * * *", async () => {
      if (!isDbReady) return; // DB still initializing — skip this tick
      try {
        await processPendingProductDocJobs(5);
      } catch (error) {
        console.error("Product doc cron error:", error);
      }
    });
  }

  // Check DB status for API routes (both / and /api paths)
  const dbCheckMiddleware = (req, res, next) => {
    // This middleware is mounted on the app BEFORE mainRouter, which is
    // attached at both "/" and "/api" — so a ping probe arrives here with
    // req.path === "/api/ping". The old exact-match exemption never fired:
    // /api/ping (and /api/health) returned 503 during the DB-init window,
    // deploy.sh burned its 60s retry loop on a server that was already up,
    // and /api/health got misreported as "very old build". Normalize the
    // /api prefix, then exempt the ops probes: /ping must ALWAYS answer so
    // deploys stay green, and /health reports its own degraded/db:"down"
    // state with HTTP 200 while initialization is still running.
    const p = req.path.replace(/^\/api(?=\/|$)/, "");
    if (p === '/' || p === '/ping' || p === '/health') return next();

    if (!isDbReady) {
      // Allow pre-flight requests to pass through
      if (req.method === 'OPTIONS') return next();

      return res.status(503).json({
        error: "Service Unavailable",
        message: "Server is still initializing database connection. Please try again in a few seconds.",
        details: dbInitError ? (dbInitError instanceof Error ? dbInitError.message : String(dbInitError)) : undefined
      });
    }
    next();
  };

  app.post("/internal/jobs/product-docs/process", async (req, res) => {
    try {
      const secretHeader = req.headers["x-job-secret"];
      const expected = process.env.JOBS_SECRET;
      if (expected && secretHeader !== expected) {
        return res.status(401).json({ success: false, error: "Unauthorized" });
      }
      const limit = Number((req.body as any)?.limit) || 3;
      const result = await processPendingProductDocJobs(limit);
      res.json({ success: true, data: result });
    } catch (error) {
      console.error("Internal job processing error:", error);
      res.status(500).json({ success: false, error: "Failed to process jobs" });
    }
  });

  // Create a main router for all API endpoints (will be mounted at both / and /api)
  const mainRouter = express.Router();

  // Example API routes
  mainRouter.get("/", (_req, res) => {
    res.json({ 
      message: "Metricorex Backend API is running", 
      docs: "/api-docs",
      status: "active" 
    });
  });

  mainRouter.get("/ping", (_req, res) => {
    const ping = process.env.PING_MESSAGE ?? "ping";
    res.json({ message: ping });
  });

  // Deployment/ops health probe (public, read-only, no secrets).
  // deploy.sh uses this to verify a fresh build is actually serving and to
  // surface which optional integrations (MetricAi, GIFs, storage) are live.
  mainRouter.get("/health", async (_req, res) => {
    const started = Date.now();
    let db: "up" | "down" = "down";
    try {
      await query("SELECT 1");
      db = "up";
    } catch {
      db = "down";
    }
    const storage = process.env.CLOUDINARY_URL || process.env.CLOUDINARY_CLOUD_NAME
      ? "cloudinary"
      : process.env.CLOUDFLARE_R2_ACCESS_KEY_ID || process.env.R2_ACCESS_KEY_ID
        ? "r2"
        : getCloudStorage()
          ? "configured"
          : "local-disk";
    const { getActiveProviderName, listProviderNames, getProviderByName } = await import("./lib/calling/factory");
    const activeCallingProvider = await getActiveProviderName().catch(() => "livekit");
    const callingProviders: Record<string, unknown> = {};
    for (const name of listProviderNames()) {
      const p = getProviderByName(name);
      callingProviders[name] = { configured: p.isConfigured(), active: name === activeCallingProvider };
    }
    res.json({
      success: true,
      data: {
        status: db === "up" ? "ok" : "degraded",
        db,
        metricAi: { configured: isGlmConfigured() },
        gifs: { configured: isTenorConfigured() },
        rtc: getMediasoupDiagnostics(),
        calling: { activeProvider: activeCallingProvider, providers: callingProviders },
        push: {
          configured: isPushConfigured(),
          mode: pushDeliveryMode(),
          webPush: { configured: isWebPushConfigured() },
        },
        redis: await (async () => {
          // Report REAL connectivity, not just env presence: production ran
          // with configured:false for weeks because REDIS_URL was simply not
          // set on the server (no code could have detected that).
          // NOTE: DISABLE_REDIS must be parsed as a boolean ("false" !== disabled);
          // the old `!process.env.DISABLE_REDIS` treated the STRING "false" as truthy.
          const url = process.env.REDIS_URL;
          const disabled = isRedisDisabled();
          const configured = !!url && !disabled;
          if (!configured) {
            return {
              configured: false,
              connected: false,
              reason: disabled
                ? "disabled by DISABLE_REDIS env"
                : "REDIS_URL env is not set on this server — set it (e.g. redis://127.0.0.1:6379 or a managed rediss:// URL) and restart",
            };
          }
          try {
            const client = getRedisClient();
            if (!client || client.status !== "ready") {
              return {
                configured: true,
                connected: false,
                reason: `client status: ${client?.status || "null"} (if this stays 'connecting'/'end', the URL may need the rediss:// TLS scheme)`,
              };
            }
            const pong = await Promise.race([
              client.ping(),
              new Promise<never>((_, rej) => setTimeout(() => rej(new Error("ping timeout")), 1500)),
            ]);
            return { configured: true, connected: pong === "PONG", url: String(url).replace(/:\/\/[^@]*@/, "://***@") };
          } catch (err: any) {
            return { configured: true, connected: false, reason: err?.message || "ping failed" };
          }
        })(),
        storage,
        uptimeSeconds: Math.round(process.uptime()),
        nodeVersion: process.version,
        env: process.env.NODE_ENV || "development",
        checkedInMs: Date.now() - started,
      },
    });
  });

  // Test route for Sentry verification
  mainRouter.get("/test-sentry", (_req, res) => {
    try {
      // Intentional error to test Sentry
      // @ts-ignore
      foo();
    } catch (e) {
      if (sentryInitialized) {
        Sentry.captureException(e);
        console.log("📨 Error captured and sent to Sentry");
      }
      res.status(500).json({ 
        message: "Test error generated", 
        sentry: sentryInitialized ? "Error sent to Sentry" : "Sentry not initialized" 
      });
    }
  });


  // Auth API routes
  mainRouter.post("/auth/register", registerBusiness);
  // PERSONAL: minimal signup (email + phone + password + optional referral code)
  mainRouter.post("/auth/register/personal", registerPersonal);
  // Cross-app SSO (Business <-> Personal)
  mainRouter.post("/auth/sso/ticket", authenticateToken, checkSubscriptionStatus, mintSsoTicket);
  mainRouter.post("/auth/sso/redeem", redeemSsoTicket);
  mainRouter.post("/auth/verify-otp", verifyOTP);
  mainRouter.post("/auth/login", login);
  mainRouter.post("/auth/resend-otp", resendOTP);
  mainRouter.post("/auth/forgot-password", forgotPassword);
  mainRouter.post("/auth/verify-reset-otp", verifyResetOTP);
  mainRouter.post("/auth/reset-password", resetPassword);
  mainRouter.post("/auth/google", googleAuth);
  mainRouter.post("/auth/apple", appleAuth);
  mainRouter.post("/auth/set-password", authenticateToken, setPassword);
  mainRouter.post("/auth/change-password", authenticateToken, changePassword);
  mainRouter.get("/auth/me", authenticateToken, getMe);
  // Multi-workspace switching — same verified email, multiple memberships.
  mainRouter.get("/auth/workspaces", authenticateToken, listWorkspaces);
  mainRouter.post("/auth/switch-workspace", authenticateToken, switchWorkspace);

  // Biometric unlock endpoints
  mainRouter.post("/auth/biometric/enroll", authenticateToken, biometricEnroll);
  mainRouter.post("/auth/biometric/login", biometricLogin);
  mainRouter.post("/auth/biometric/status", biometricStatus);
  mainRouter.delete("/auth/biometric/enroll", authenticateToken, biometricRevoke);

  // Tasks API routes
  mainRouter.get("/board", authenticateToken, checkSubscriptionStatus, getBoard);
  mainRouter.get("/tasks", authenticateToken, checkSubscriptionStatus, getTasks);
  mainRouter.post("/tasks", authenticateToken, checkSubscriptionStatus, checkFeaturePermission('manage_tasks'), requireTeamPermission('manage_tasks'), createTask);
  mainRouter.post("/tasks/bulk", authenticateToken, checkSubscriptionStatus, checkFeaturePermission('manage_tasks'), requireTeamPermission('manage_tasks'), bulkCreateTasks);
  mainRouter.put("/tasks/bulk-update", authenticateToken, checkSubscriptionStatus, checkFeaturePermission('manage_tasks'), requireTeamPermission('manage_tasks'), bulkUpdateTasks);
  mainRouter.put("/tasks/:id", authenticateToken, checkSubscriptionStatus, checkFeaturePermission('manage_tasks'), requireTeamPermission('manage_tasks'), updateTask);
  mainRouter.delete("/tasks/:id", authenticateToken, checkSubscriptionStatus, checkFeaturePermission('manage_tasks'), requireTeamPermission('manage_tasks'), deleteTask);
  mainRouter.delete("/tasks", authenticateToken, checkSubscriptionStatus, checkFeaturePermission('manage_tasks'), requireTeamPermission('manage_tasks'), bulkDeleteTasks);

  // Task file attachments (WhatsApp-style uploads)
  mainRouter.post("/tasks/:id/attachments", authenticateToken, checkSubscriptionStatus, checkFeaturePermission('manage_tasks'), requireTeamPermission('manage_tasks'), uploadTaskAttachments);
  mainRouter.get("/tasks/:id/attachments", authenticateToken, checkSubscriptionStatus, getTaskAttachments);
  mainRouter.delete("/tasks/attachments/:attachmentId", authenticateToken, checkSubscriptionStatus, checkFeaturePermission('manage_tasks'), requireTeamPermission('manage_tasks'), deleteTaskAttachment);

  // Team API routes
  mainRouter.get("/team/ranking", authenticateToken, checkSubscriptionStatus, checkFeaturePermission('view_ranking'), requireTeamPermission('view_ranking'), getTeamRanking);
  mainRouter.get("/team/ranking/top", authenticateToken, checkSubscriptionStatus, checkFeaturePermission('view_ranking'), requireTeamPermission('view_ranking'), getTopTeamRanking);
  mainRouter.get("/team", authenticateToken, checkSubscriptionStatus, getTeamMembers);
  mainRouter.get("/team/:id", authenticateToken, checkSubscriptionStatus, getTeamMemberById);
  mainRouter.post("/team/invite", authenticateToken, checkSubscriptionStatus, checkFeaturePermission('manage_team'), requireTeamPermission('manage_team'), checkTeamLimit, inviteTeamMember);
  mainRouter.get("/team/verify-invite-token/:token", verifyInviteToken);
  mainRouter.post("/team/accept-invite/:token", acceptInvite);
  mainRouter.patch(
    "/team/:id/status",
    authenticateToken,
    checkSubscriptionStatus,
    checkFeaturePermission('manage_team'), requireTeamPermission('manage_team'),
    updateTeamMemberStatus,
  );
  mainRouter.put(
    "/team/:id/status",
    authenticateToken,
    checkSubscriptionStatus,
    checkFeaturePermission('manage_team'), requireTeamPermission('manage_team'),
    updateTeamMemberStatus,
  );
  mainRouter.patch("/team/:id/role", authenticateToken, checkSubscriptionStatus, checkFeaturePermission('manage_team'), requireTeamPermission('manage_team'), updateTeamMemberRole);
  mainRouter.put("/team/:id/role", authenticateToken, checkSubscriptionStatus, checkFeaturePermission('manage_team'), requireTeamPermission('manage_team'), updateTeamMemberRole);
  mainRouter.delete("/team/:id", authenticateToken, checkSubscriptionStatus, checkFeaturePermission('manage_team'), requireTeamPermission('manage_team'), deleteTeamMember);

  // Comments API routes
  mainRouter.get("/comments/epic/:epicName", authenticateToken, checkSubscriptionStatus, getComments);
  mainRouter.get("/comments/:taskId", authenticateToken, checkSubscriptionStatus, getComments);
  mainRouter.post("/comments", authenticateToken, checkSubscriptionStatus, createComment);
  mainRouter.delete("/comments/:commentId", authenticateToken, checkSubscriptionStatus, deleteComment);
  mainRouter.post("/comments/:commentId/reaction", authenticateToken, checkSubscriptionStatus, toggleReaction);

  // Epics API routes
  mainRouter.get("/epics", authenticateToken, checkSubscriptionStatus, getEpics);
  mainRouter.post("/epics", authenticateToken, checkSubscriptionStatus, checkFeaturePermission('manage_epics'), requireTeamPermission('manage_epics'), createEpic);
  mainRouter.post("/epics/backfill", authenticateToken, checkSubscriptionStatus, checkFeaturePermission('manage_epics'), requireTeamPermission('manage_epics'), backfillEpics);
  mainRouter.post("/epics/:epicId/tasks", authenticateToken, checkSubscriptionStatus, checkFeaturePermission('manage_epics'), requireTeamPermission('manage_epics'), linkTasksToEpic);

  // Task assignments API routes
  mainRouter.post("/assignments", authenticateToken, checkSubscriptionStatus, assignTasks);
  mainRouter.get("/assignments/:taskId", authenticateToken, checkSubscriptionStatus, getAssignments);
  mainRouter.delete("/assignments/:assignmentId", authenticateToken, checkSubscriptionStatus, removeAssignment);

  // Activity logs API routes
  mainRouter.get("/activity-logs", authenticateToken, checkSubscriptionStatus, checkFeaturePermission('view_activity'), requireTeamPermission('view_activity'), getActivityLogs);

  // Ideas API routes
  mainRouter.get("/ideas", authenticateToken, checkSubscriptionStatus, checkFeaturePermission('manage_ideas'), requireTeamPermission('manage_ideas'), getIdeas);
  mainRouter.post("/ideas", authenticateToken, checkSubscriptionStatus, checkFeaturePermission('manage_ideas'), requireTeamPermission('manage_ideas'), createIdea);
  mainRouter.put("/ideas/:id/status", authenticateToken, checkSubscriptionStatus, checkFeaturePermission('manage_ideas'), requireTeamPermission('manage_ideas'), updateIdeaStatus);
  mainRouter.put("/ideas/:id", authenticateToken, checkSubscriptionStatus, checkFeaturePermission('manage_ideas'), requireTeamPermission('manage_ideas'), updateIdea);
  mainRouter.delete("/ideas/:id", authenticateToken, checkSubscriptionStatus, checkFeaturePermission('manage_ideas'), requireTeamPermission('manage_ideas'), deleteIdea);

  // Product Documentation API routes
  mainRouter.use("/product-docs", productDocsRouter);
  mainRouter.use("/", productDocsRouter); // Backward-compatible mount

  // Fee Management Routes
  mainRouter.use("/fees", feesRouter);
  mainRouter.use("/admin/fees", adminFeesRouter);

  // Revenue features: Payment Links ("Get Paid") + MetricAi Credit Packs + Smart Invoices
  mainRouter.use("/payment-links", paymentLinksRouter);
  mainRouter.use("/ai-credits", aiCreditsRouter);
  mainRouter.use("/invoices", invoicesRouter);
  // Business revenue features: Storefront + Recurring Billing (Customer Subscriptions).
  // (Bills Hub & Savings Vaults live in server/features/personal — dormant until
  // the Personal app ships; see server/features/personal/README.md.)
  // Personal marketplace MUST mount before the business store router —
  // storeRouter has a legacy GET /marketplace that would shadow the personal wall.
  mainRouter.use("/store/marketplace", personalMarketplaceRouter);
  mainRouter.use("/store", storeRouter);
  mainRouter.use("/recurring", recurringRouter);

  // Admin API routes
  mainRouter.use("/admin", adminRouter);
  // Personal app management — the Personal Products console (flags/routing/
  // pricing/monitoring, expected by the deployed admin UI) mounts FIRST; the
  // ops router (boosts, moderation, ledgers, boost pricing) coexists below
  // with distinct subpaths.
  // Gift card PROVIDER ACCOUNT — provider-scoped (Prestmit today; other
  // providers mount their own /giftcards/providers/<id> instance). Gift card
  // pricing itself is provider-agnostic and lives on the routing desk below.
  // Legacy alias /admin/personal/prestmit kept for one deploy cycle so the
  // currently-deployed console keeps working until it ships the new paths.
  mainRouter.use("/admin/personal/giftcards/providers/prestmit", adminGiftcardsAccountRouter);
  mainRouter.use("/admin/personal/prestmit", adminGiftcardsAccountRouter);
  // Revenue analytics for the admin Dashboard — overall platform revenue
  // breakdown + per-product performance (fees/margins/commissions per
  // product, 30d daily series), all per-product fault-isolated.
  mainRouter.use("/admin/revenue", adminRevenueRouter);
  // eSIM Go travel eSIM admin console (orders, provider balance, refunds).
  mainRouter.use("/admin/esim", adminEsimRouter);
  // Gift card provider routing desk — per-direction (buy/sell) auto/manual
  // switching, per-product provider pins, health probes, full product lists.
  mainRouter.use("/admin/personal/giftcards", adminGiftcardRoutingRouter);
  // "Provider's Balance" treasury desk — provider wallets, history, low-
  // balance thresholds and the per-app "Coming soon" feature toggles.
  mainRouter.use("/admin/personal/providers", adminProvidersRouter);
  // Provider Liquidity desk — pre-funding forecasts (burn rate, days of cover,
  // suggested top-up per provider wallet) + reconciliation-officer alerting.
  mainRouter.use("/admin/personal/liquidity", adminLiquidityRouter);
  // Virtual Card Management — all cards, KYC queue, fee knobs + rate override.
  mainRouter.use("/admin/personal/virtualcards", adminVirtualcardsRouter);
  mainRouter.use("/admin/personal", personalProductsAdminRouter);
  mainRouter.use("/admin/personal", adminPersonalRouter);

  // Dashboard API routes
  mainRouter.use("/dashboard", dashboardRouter);
  // Business-team Role & Permission management (mirror of the admin RBAC)
  mainRouter.use("/roles", rolesRouter);

  // Subscription API routes
  mainRouter.use("/subscription", subscriptionRouter);

  // Webhook API routes
  // LiveKit provider webhooks FIRST (exact path, signature-validated, no auth);
  // then the generic application webhooks.
  mainRouter.use("/webhook/livekit", livekitWebhookRouter);
  mainRouter.use("/webhook", webhookRouter);

  // Transfer API routes
  mainRouter.use("/transfers", transferRouter);
  // Transaction dispute lifecycle (customer side; admin side lives under /admin/disputes)
  mainRouter.use("/disputes", disputesRouter);
  // FRAUD ENGINE (user side) — held transactions banner + due-diligence form.
  // This router was previously never mounted, so every /fraud/* call from the
  // mobile/web clients 404'd ("Failed request" on every screen).
  mainRouter.use("/fraud", fraudRouter);

  // Payroll API routes
  mainRouter.use("/payroll", payrollRouter);

  // RTC session routes (media token refresh + host moderation) — provider-agnostic
  mainRouter.use("/rtc", authenticateToken, checkSubscriptionStatus, rtcRouter);

  // Settings API routes
  mainRouter.use("/settings", settingsRouter);

  // KYC API routes
    mainRouter.use("/kyc", kycRouter);

  // Business KYC upgrade (Registered vs Non-Registered business) + transaction limits
  mainRouter.use("/business-kyc", businessKycRouter);

    // Wallet API routes
    mainRouter.use("/wallet", walletRouter);

    // Task Statuses API routes
    mainRouter.use("/task-statuses", taskStatusesRouter);

  // Providers API routes
  mainRouter.use("/providers", providersRouter);

  // Address autocomplete (OpenStreetMap proxy — shared UA identity for web
  // and mobile; browser-direct Nominatim fetches get 503 on a browser UA).
  mainRouter.use("/geo", geoRouter);

  // Chat status (WhatsApp-style 24h stories) — same permission family as chat.
  mainRouter.get("/statuses", authenticateToken, checkSubscriptionStatus, checkFeaturePermission("use_chat"), requireTeamPermission("use_chat"), getStatuses);
  mainRouter.post("/statuses", authenticateToken, checkSubscriptionStatus, checkFeaturePermission("use_chat"), requireTeamPermission("use_chat"), createStatus);
  mainRouter.post("/statuses/:id/view", authenticateToken, checkSubscriptionStatus, checkFeaturePermission("use_chat"), requireTeamPermission("use_chat"), viewStatus);
  mainRouter.post("/statuses/:id/like", authenticateToken, checkSubscriptionStatus, checkFeaturePermission("use_chat"), requireTeamPermission("use_chat"), likeStatus);
  mainRouter.get("/statuses/:id/likes", authenticateToken, checkSubscriptionStatus, checkFeaturePermission("use_chat"), requireTeamPermission("use_chat"), getStatusLikes);
  mainRouter.post("/statuses/:id/repost", authenticateToken, checkSubscriptionStatus, checkFeaturePermission("use_chat"), requireTeamPermission("use_chat"), repostStatus);
  mainRouter.delete("/statuses/:id", authenticateToken, checkSubscriptionStatus, checkFeaturePermission("use_chat"), requireTeamPermission("use_chat"), deleteStatus);

  // Test Communications API routes
  mainRouter.use("/test-communications", testCommunicationsRouter);

  // Meetings API routes
  mainRouter.get("/meetings", authenticateToken, checkSubscriptionStatus, checkFeaturePermission("use_meetings"), requireTeamPermission("use_meetings"), getMeetings);
  mainRouter.get("/meetings/code/:code", authenticateToken, checkSubscriptionStatus, checkFeaturePermission("use_meetings"), requireTeamPermission("use_meetings"), getMeetingByCode);
  mainRouter.get("/meetings/validate/:code", authenticateToken, checkSubscriptionStatus, checkFeaturePermission("use_meetings"), requireTeamPermission("use_meetings"), validateMeetingAccess);
  // Get meeting by UUID or code (must be registered after the more specific GET routes above)
  mainRouter.get("/meetings/:id", authenticateToken, checkSubscriptionStatus, checkFeaturePermission("use_meetings"), requireTeamPermission("use_meetings"), getMeetingById);
  mainRouter.post("/meetings", authenticateToken, checkSubscriptionStatus, checkFeaturePermission("use_meetings"), requireTeamPermission("use_meetings"), createMeeting);
  mainRouter.put("/meetings/:id", authenticateToken, checkSubscriptionStatus, checkFeaturePermission("use_meetings"), requireTeamPermission("use_meetings"), updateMeeting);
  mainRouter.delete("/meetings/:id", authenticateToken, checkSubscriptionStatus, checkFeaturePermission("use_meetings"), requireTeamPermission("use_meetings"), deleteMeeting);
  mainRouter.post("/meetings/:id/join", authenticateToken, checkSubscriptionStatus, checkFeaturePermission("use_meetings"), requireTeamPermission("use_meetings"), joinMeeting);
  mainRouter.post("/meetings/:id/leave", authenticateToken, checkSubscriptionStatus, checkFeaturePermission("use_meetings"), requireTeamPermission("use_meetings"), leaveMeeting);
  mainRouter.post("/meetings/:meetingId/participants", authenticateToken, checkSubscriptionStatus, checkFeaturePermission("use_meetings"), requireTeamPermission("use_meetings"), addMeetingParticipants);
  mainRouter.post("/meetings/generate-invite", authenticateToken, checkSubscriptionStatus, checkFeaturePermission("use_meetings"), requireTeamPermission("use_meetings"), generateMeetingInvite);
  // Transcript + AI meeting notes (provider-agnostic — fed by caption segments)
  mainRouter.get("/meetings/:id/transcript", authenticateToken, checkSubscriptionStatus, checkFeaturePermission("use_meetings"), requireTeamPermission("use_meetings"), getMeetingTranscript);
  mainRouter.get("/meetings/:id/notes", authenticateToken, checkSubscriptionStatus, checkFeaturePermission("use_meetings"), requireTeamPermission("use_meetings"), getMeetingNotes);
  mainRouter.post("/meetings/:id/notes/generate", authenticateToken, checkSubscriptionStatus, checkFeaturePermission("use_meetings"), requireTeamPermission("use_meetings"), generateMeetingNotesEndpoint);
  // Post-meeting report (attendees, AI notes, transcript, recordings)
  mainRouter.get("/meetings/:id/report", authenticateToken, checkSubscriptionStatus, checkFeaturePermission("use_meetings"), requireTeamPermission("use_meetings"), getMeetingReport);
  // Public guest access (must be before any conflicting authenticated routes)
  mainRouter.get("/meetings/guest/validate/:code", guestValidateMeeting);
  // Guest join (public, no auth): guests join via meeting link + name (+password if set)
  mainRouter.post("/meetings/guest/:code/join", guestJoinMeeting);

  // Chat API routes
  mainRouter.get("/chat/conversations", authenticateToken, checkSubscriptionStatus, checkFeaturePermission("use_chat"), requireTeamPermission("use_chat"), getConversations);
  mainRouter.post("/chat/conversations", authenticateToken, checkSubscriptionStatus, checkFeaturePermission("use_chat"), requireTeamPermission("use_chat"), createConversation);
  mainRouter.get("/chat/conversations/:conversationId/messages", authenticateToken, checkSubscriptionStatus, checkFeaturePermission("use_chat"), requireTeamPermission("use_chat"), getConversationMessages);
  mainRouter.post("/chat/conversations/:conversationId/messages", authenticateToken, checkSubscriptionStatus, checkFeaturePermission("use_chat"), requireTeamPermission("use_chat"), sendMessage);
  mainRouter.put("/chat/conversations/:conversationId/read", authenticateToken, checkSubscriptionStatus, checkFeaturePermission("use_chat"), requireTeamPermission("use_chat"), markConversationAsRead);
  mainRouter.post("/chat/conversations/:conversationId/read", authenticateToken, checkSubscriptionStatus, checkFeaturePermission("use_chat"), requireTeamPermission("use_chat"), markConversationAsRead);
  // Voice-note / media upload for chat (WhatsApp-style audio messages)
  mainRouter.post("/chat/media", authenticateToken, checkSubscriptionStatus, checkFeaturePermission("use_chat"), requireTeamPermission("use_chat"), uploadChatMedia);

  // Chat guest contacts — "add anyone by email" (registered members resolve
  // to a normal DM; unknown emails get an invite + an Invited badge row).
  mainRouter.get("/chat/contacts", authenticateToken, checkSubscriptionStatus, checkFeaturePermission("use_chat"), requireTeamPermission("use_chat"), getChatGuestContacts);
  mainRouter.get("/chat/contacts/lookup", authenticateToken, checkSubscriptionStatus, checkFeaturePermission("use_chat"), requireTeamPermission("use_chat"), lookupChatContact);
  mainRouter.post("/chat/contacts/invite", authenticateToken, checkSubscriptionStatus, checkFeaturePermission("use_chat"), requireTeamPermission("use_chat"), inviteChatContact);
  mainRouter.delete("/chat/contacts/:id", authenticateToken, checkSubscriptionStatus, checkFeaturePermission("use_chat"), requireTeamPermission("use_chat"), deleteChatGuestContact);
  // GIF picker (Tenor proxy — key stays server-side)
  mainRouter.get("/chat/gifs", authenticateToken, checkSubscriptionStatus, checkFeaturePermission("use_chat"), requireTeamPermission("use_chat"), searchChatGifs);

  // MetricAi chat intelligence: translate a message / smart reply chips /
  // whole-conversation summary (all GLM-backed, graceful 503 when unset)
  mainRouter.post("/chat/ai/translate", authenticateToken, checkSubscriptionStatus, checkFeaturePermission("use_chat"), requireTeamPermission("use_chat"), aiTranslateMessage);
  mainRouter.post("/chat/ai/smart-replies", authenticateToken, checkSubscriptionStatus, checkFeaturePermission("use_chat"), requireTeamPermission("use_chat"), aiSmartReplies);
  mainRouter.post("/chat/conversations/:conversationId/ai/summarize", authenticateToken, checkSubscriptionStatus, checkFeaturePermission("use_chat"), requireTeamPermission("use_chat"), aiSummarizeConversation);

  // Chat message edit / delete (WhatsApp-style)
  mainRouter.patch("/chat/conversations/:conversationId/messages/:messageId", authenticateToken, checkSubscriptionStatus, checkFeaturePermission("use_chat"), requireTeamPermission("use_chat"), editMessage);
  mainRouter.delete("/chat/conversations/:conversationId/messages/:messageId", authenticateToken, checkSubscriptionStatus, checkFeaturePermission("use_chat"), requireTeamPermission("use_chat"), deleteMessage);

  // Chat participants: roster / leave / roles / remove (WhatsApp-style)
  mainRouter.get("/chat/conversations/:conversationId/participants", authenticateToken, checkSubscriptionStatus, checkFeaturePermission("use_chat"), requireTeamPermission("use_chat"), getParticipants);
  mainRouter.post("/chat/conversations/:conversationId/leave", authenticateToken, checkSubscriptionStatus, checkFeaturePermission("use_chat"), requireTeamPermission("use_chat"), leaveConversation);
  // WhatsApp-style "delete chat" — hides the direct conversation for the CALLER only
  mainRouter.delete("/chat/conversations/:conversationId", authenticateToken, checkSubscriptionStatus, checkFeaturePermission("use_chat"), requireTeamPermission("use_chat"), deleteConversation);
  mainRouter.patch("/chat/conversations/:conversationId/participants/:userId", authenticateToken, checkSubscriptionStatus, checkFeaturePermission("use_chat"), requireTeamPermission("use_chat"), updateParticipantRole);
  mainRouter.delete("/chat/conversations/:conversationId/participants/:userId", authenticateToken, checkSubscriptionStatus, checkFeaturePermission("use_chat"), requireTeamPermission("use_chat"), removeParticipant);

  // Chat groups: any member can add users + shareable invite links (WhatsApp-style)
  mainRouter.post("/chat/conversations/:conversationId/participants", authenticateToken, checkSubscriptionStatus, checkFeaturePermission("use_chat"), requireTeamPermission("use_chat"), addChatParticipants);
  mainRouter.get("/chat/conversations/:conversationId/invite", authenticateToken, checkSubscriptionStatus, checkFeaturePermission("use_chat"), requireTeamPermission("use_chat"), getChatInvite);
  mainRouter.post("/chat/conversations/:conversationId/invite/rotate", authenticateToken, checkSubscriptionStatus, checkFeaturePermission("use_chat"), requireTeamPermission("use_chat"), rotateChatInvite);
  mainRouter.post("/chat/join/:code", authenticateToken, checkSubscriptionStatus, checkFeaturePermission("use_chat"), requireTeamPermission("use_chat"), joinChatByInvite);

  // Contact blocking (direct chats; enforced in sendMessage/createConversation)
  mainRouter.get("/users/blocked", authenticateToken, checkSubscriptionStatus, listBlocked);
  mainRouter.post("/users/:userId/block", authenticateToken, checkSubscriptionStatus, blockUser);
  mainRouter.delete("/users/:userId/block", authenticateToken, checkSubscriptionStatus, unblockUser);

  // MetricAi — GLM-powered in-app assistant (plan-gated)
  mainRouter.get("/ai/status", authenticateToken, checkSubscriptionStatus, requireMetricAiAccess, getAiStatus);
  mainRouter.post("/ai/chat", authenticateToken, checkSubscriptionStatus, requireMetricAiAccess, postAiChat);
  // SSE streaming variant — same gating, tokens stream as they are generated.
  mainRouter.post("/ai/chat/stream", authenticateToken, checkSubscriptionStatus, requireMetricAiAccess, postAiChatStream);
  mainRouter.get("/ai/history", authenticateToken, checkSubscriptionStatus, requireMetricAiAccess, getAiHistory);
  mainRouter.delete("/ai/history", authenticateToken, checkSubscriptionStatus, requireMetricAiAccess, deleteAiHistory);
  mainRouter.get("/ai/video/:jobId", authenticateToken, checkSubscriptionStatus, requireMetricAiAccess, getAiVideoJob);
  mainRouter.get("/ai/usage", authenticateToken, checkSubscriptionStatus, requireMetricAiAccess, getAiUsage);
  mainRouter.post("/ai/attachments", authenticateToken, checkSubscriptionStatus, requireMetricAiAccess, (req, res, next) => {
    aiAttachmentUpload(req, res, (err: any) => {
      if (err) {
        const isLimit = err?.code === "LIMIT_FILE_SIZE";
        return res.status(isLimit ? 413 : 400).json({
          success: false,
          error: isLimit
            ? "Attachment exceeds the 100 MB upload limit."
            : err?.message || "Attachment upload failed.",
        });
      }
      next();
    });
  }, postAiAttachment);

  // Calls API routes
  // Push delivery-ack FIRST (public, no auth): the mobile background isolate
  // posts it fire-and-forget on rendering an incoming-call push.
  mainRouter.post("/calls/push-ack", pushAckCall);
  mainRouter.get("/calls", authenticateToken, checkSubscriptionStatus, checkFeaturePermission(["use_calls", "use_chat"]), requireTeamPermission("use_calls"), getCalls);
  mainRouter.get("/calls/code/:code", authenticateToken, checkSubscriptionStatus, checkFeaturePermission(["use_calls", "use_chat"]), requireTeamPermission("use_calls"), getCallByCode);
  mainRouter.get("/calls/validate/:code", authenticateToken, checkSubscriptionStatus, checkFeaturePermission(["use_calls", "use_chat"]), requireTeamPermission("use_calls"), validateCallAccess);
  // Rich call detail (GET /calls/:id returns a superset of the legacy payload:
  // legacy top-level call fields + { call, participants, hasTranscript,
  // transcriptsCount, recording, conversationId }). Transcript endpoint kept
  // separate so /calls/:id keeps matching codes and UUIDs alike.
  mainRouter.get("/calls/:id/transcript", authenticateToken, checkSubscriptionStatus, checkFeaturePermission(["use_calls", "use_chat"]), requireTeamPermission("use_calls"), getCallTranscript);
  // Get call by UUID or code (must be registered after the more specific GET routes above)
  mainRouter.get("/calls/:id", authenticateToken, checkSubscriptionStatus, checkFeaturePermission(["use_calls", "use_chat"]), requireTeamPermission("use_calls"), getCallDetail);
  mainRouter.post("/calls", authenticateToken, checkSubscriptionStatus, checkFeaturePermission(["use_calls", "use_chat"]), requireTeamPermission("use_calls"), createCall);
  mainRouter.put("/calls/:id", authenticateToken, checkSubscriptionStatus, checkFeaturePermission(["use_calls", "use_chat"]), requireTeamPermission("use_calls"), updateCall);
  mainRouter.post("/calls/:id/join", authenticateToken, checkSubscriptionStatus, checkFeaturePermission(["use_calls", "use_chat"]), requireTeamPermission("use_calls"), joinCall);
  mainRouter.post("/calls/:id/reject", authenticateToken, checkSubscriptionStatus, checkFeaturePermission(["use_calls", "use_chat"]), requireTeamPermission("use_calls"), rejectCallRest);
  mainRouter.post("/calls/:id/leave", authenticateToken, checkSubscriptionStatus, checkFeaturePermission(["use_calls", "use_chat"]), requireTeamPermission("use_calls"), leaveCall);
  mainRouter.delete("/calls/:id", authenticateToken, checkSubscriptionStatus, checkFeaturePermission(["use_calls", "use_chat"]), requireTeamPermission("use_calls"), deleteCall);
  mainRouter.post("/calls/:callId/participants", authenticateToken, checkSubscriptionStatus, checkFeaturePermission(["use_calls", "use_chat"]), requireTeamPermission("use_calls"), addCallParticipants);
  mainRouter.post("/calls/generate-invite", authenticateToken, checkSubscriptionStatus, checkFeaturePermission(["use_calls", "use_chat"]), requireTeamPermission("use_calls"), generateCallInvite);
  // Guest access (public, no auth): guests join via call link + name (+password if set)
  mainRouter.get("/calls/guest/validate/:code", guestValidateCall);
  mainRouter.post("/calls/guest/:code/join", guestJoinCall);

  // Recordings API routes
  mainRouter.get("/recordings", authenticateToken, checkSubscriptionStatus, checkFeaturePermission("rtc.recording"), getRecordings);
  mainRouter.get("/recordings/:id", authenticateToken, checkSubscriptionStatus, checkFeaturePermission("rtc.recording"), getRecordingById);
  mainRouter.post("/recordings", authenticateToken, checkSubscriptionStatus, checkFeaturePermission("rtc.recording"), createRecording);
  mainRouter.put("/recordings/:id", authenticateToken, checkSubscriptionStatus, checkFeaturePermission("rtc.recording"), updateRecording);
  // PATCH alias: the web client patches recording status on failure
  mainRouter.patch("/recordings/:id", authenticateToken, checkSubscriptionStatus, checkFeaturePermission("rtc.recording"), updateRecording);
  mainRouter.post("/recordings/:id/upload", authenticateToken, checkSubscriptionStatus, checkFeaturePermission("rtc.recording"), ...uploadRecording);
  mainRouter.delete("/recordings/:id", authenticateToken, checkSubscriptionStatus, checkFeaturePermission("rtc.recording"), deleteRecording);

  // Public app configuration (maintenance mode, announcements) - no auth
  mainRouter.use("/public", publicRouter);
  mainRouter.use("/referrals", referralRouter);

  // Customer Support desk (MetricAi handoff, guest widget chat, agent inbox)
  mainRouter.use("/support", supportRouter);

  // ===================== PERSONAL APP SURFACE =====================
  // Social feed + robust polls + post boost engine
  mainRouter.use("/social", personalSocialRouter);
  // Facebook-style Groups & Pages (communities end-to-end)
  mainRouter.use("/social", personalSocialGroupsRouter);
  // TikTok-style follow graph + shareable public profiles (/social/users/*)
  mainRouter.use("/social", personalSocialGraphRouter);
  // Friends: public/private accounts, friend requests (chat gate for private)
  mainRouter.use("/friends", friendsRouter);
  // TikTok-style live streaming (rides the call-room WebRTC stack)
  mainRouter.use("/live", personalLiveRouter);
  // Prestmit gift cards (REAL buy + sell)
  mainRouter.use("/giftcards", personalGiftcardsRouter);
  // Stablecoin hub (USDT/USDC wallets): receive-international addresses,
  // stablecoin <-> NGN conversion, on-chain send — mounted BEFORE /crypto so
  // /crypto/stablecoin/* resolves here instead of the legacy crypto router.
  mainRouter.use("/crypto/stablecoin", stablecoinRouter);
  // Bitnob crypto-to-cash (REAL rates + payouts)
  mainRouter.use("/crypto", personalCryptoRouter);
  // Bitnob USD virtual cards
  mainRouter.use("/virtualcards", personalVirtualcardsRouter);
  // eSIM / data bundles (Flutterwave live catalog)
  mainRouter.use("/esim", personalEsimRouter);
  // Bills Hub — UNIFIED multi-provider router (Sogo default, Flutterwave
  // bridge, simulator) with the provider-routing layer in front.
  mainRouter.use("/bills", billsUnifiedRouter);
  mainRouter.use("/savings", savingsPersonalRouter);
  // Round-Up Auto-Save — spare-change saving into goal vaults.
  mainRouter.use("/roundup", personalRoundupRouter);
  // Split Bills + Group Pots — shared expenses & money pots. Every split/pot
  // owns its OWN NGN wallet; withdrawals go through multi-approval requests.
  mainRouter.use("/splits", personalSplitsRouter);
  mainRouter.use("/pots", personalPotsRouter);
  // Shared approver surface for split/pot withdrawals (approve/decline/inbox).
  mainRouter.use("/withdrawals", personalWithdrawalsRouter);
  // Savings Circles — community rotating savings (ajo / esusu) with a
  // transparent payment calendar, grace + skip logic and trust scores.
  mainRouter.use("/circles", personalCirclesRouter);
  // Smart Spending Insights & Budgets — auto-categorised analytics over the
  // personal ledger + monthly budget envelopes.
  mainRouter.use("/insights", personalInsightsRouter);
  // Live Shopping — in-stream product rail + wallet checkout (same /live
  // mount as personalLiveRouter; subpaths /:id/shop/* don't collide).
  mainRouter.use("/live", personalLiveShopRouter);
  // Fundraising donations: create campaigns, contribute from NGN wallet,
  // donor lists, creator redemption to NGN wallet (admin manages economics).
  mainRouter.use("/donations", personalDonationsRouter);
  // RMB purchase — buy Chinese yuan with naira (Sogo rails).
  mainRouter.use("/rmb", personalRmbRouter);

  // Provider webhooks (public, signature-verified inside). These were
  // previously imported but never mounted — gift-card + Bitnob callbacks 404'd.
  // NOTE: keep the @swagger annotation blocks for these endpoints in
  // server/routes/personal-webhooks.ts (above each handler), NOT here —
  // the string literal "://***@" in this file (URL-scrubbing regex, ~L876)
  // contains "/**" and breaks swagger-jsdoc's comment pairing for every
  // annotation placed after it in this file.
  mainRouter.post("/webhook/prestmit", prestmitWebhookHandler);
  mainRouter.post("/webhook/bitnob", bitnobWebhookHandler);
  // Stablecoin deposits/withdrawals (deposit.success / transfer.*) — stricter
  // verification: HMAC-SHA512/256 + event de-duplication + address binding.
  mainRouter.post("/webhook/bitnob/stablecoin", stablecoinWebhookHandler);
  // Sogo partner webhooks — bills, gift cards, RMB, crypto deposits.
  mainRouter.post("/webhook/sogo", sogoWebhookHandler);
  // eSIM Go travel eSIM callbacks (usage, install, lifecycle) — V3 HMAC
  // verified inside; configure in the eSIM Go Portal (Callback URL + Version V3).
  mainRouter.post("/webhook/esim-go", esimGoWebhookHandler);

  // Notifications API routes
  mainRouter.get("/notifications", authenticateToken, checkSubscriptionStatus, getNotifications);
  // Lightweight badge count for app-icon/favicon badges (single COUNT, no rows).
  mainRouter.get("/notifications/unread-count", authenticateToken, getUnreadCount);
  mainRouter.patch("/notifications/:id/read", authenticateToken, checkSubscriptionStatus, markNotificationAsRead);
  mainRouter.patch("/notifications/read-all", authenticateToken, checkSubscriptionStatus, markAllNotificationsAsRead);
  mainRouter.post("/notifications/:id/action", authenticateToken, checkSubscriptionStatus, takeNotificationAction);

  // Push notification device registration (FCM)
  mainRouter.post("/notifications/register-device", authenticateToken, registerDevice);
  mainRouter.delete("/notifications/register-device", authenticateToken, unregisterDevice);

  // Web Push (VAPID) — browser push subscriptions
  mainRouter.get("/push/vapid-public-key", getVapidPublicKeyEndpoint);
  mainRouter.post("/push/subscribe", authenticateToken, subscribePush);
  mainRouter.post("/push/unsubscribe", authenticateToken, unsubscribePush);

  // Mount the main router at both / and /api for backward compatibility
  app.use(dbCheckMiddleware);
  app.use("/", mainRouter);
  app.use("/api", mainRouter);

  // Expired-notification cleanup: HOURLY background pass. This used to live
  // inside GET /notifications (a full-table DELETE on every request) which
  // added a pointless write per user poll — the interval does the same job
  // once an hour and is safe to run in every PM2 worker (idempotent DELETE).
  setInterval(() => {
    query(`DELETE FROM notifications WHERE expires_at IS NOT NULL AND expires_at < NOW()`, [])
      .then((r) => {
        if (r.rowCount && r.rowCount > 0) {
          console.log(`[cleanup] removed ${r.rowCount} expired notification(s)`);
        }
      })
      .catch((err) => console.error("[cleanup] expired notifications:", err?.message || err));
  }, 60 * 60 * 1000).unref();


  // Redirect /wallet/verify to /api/wallet/verify (for backward compatibility with old callback URLs)
  app.get("/wallet/verify", (req, res) => {
    const queryString = req.url.split('?')[1] || '';
    res.redirect(`/api/wallet/verify?${queryString}`);
  });

  // Redirect backend /accept-invite/:token to frontend
  app.get("/accept-invite/:token", (req, res) => {
    const frontendUrl = process.env.CLIENT_URL || process.env.APP_BASE_URL || process.env.APP_URL;
    if (!frontendUrl) {
      res.status(500).json({ error: "CLIENT_URL environment variable is not set" });
      return;
    }
    res.redirect(`${frontendUrl}/accept-invite/${req.params.token}`);
  });



  // Global Error Handler
  // VAPT MF-004 fix: the response no longer echoes err.message (raw
  // PostgreSQL/parser text leaked to clients here). Full detail is logged
  // and reported to Sentry; clients get a generic body.
  // Scanner noise (garbage bodies with Content-Encoding: br/gzip — see
  // Sentry issue "Error POST / — Decompression failed") is classified as a
  // CLIENT error by clientRequestErrorHandler: 4xx, warn log, NO Sentry.
  // Genuine app faults keep the error log + Sentry capture + 500 path.
  app.use(
    clientRequestErrorHandler({
      onUnhandled: (err) => {
        if (sentryInitialized) Sentry.captureException(err);
      },
    }),
  );

  return app;
}

const PORT = process.env.PORT || 8080;

// Only start server in development if executed directly (not imported)
// This check (import.meta.url === pathToFileURL(process.argv[1]).href) is ESM specific
// For simplicity in this hybrid setup, we'll disable auto-start since Vite handles it.
// If standalone dev server is needed, a separate entry file should be used.
/*
if (process.env.NODE_ENV !== "production") {
  createServer()
    .then((app) => {
      app.listen(PORT, () => {
        console.log(`Server is running on http://localhost:${PORT}`);
      });
    })
    .catch((error) => {
      console.error("Failed to create server:", error);
    });
}
*/
