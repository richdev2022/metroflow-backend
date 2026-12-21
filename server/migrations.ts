import { query } from "./db";
import { getSetting, setSetting } from "./services/app-config";
import { hashPassword, verifyPassword } from "./services/auth";
import { generateBusinessId } from "./utils/idGenerator";
import { ensureFraudSchema } from "./features/fraud/schema";
import { ensurePersonalSchema } from "./features/personal/schema";
import { ensureBillsSchema } from "./features/personal/bills-schema";
import { ensureBillTransactionsSchema } from "./features/personal/routes/bills";
import { ensureGiftcardRoutesSchema } from "./features/personal/routes/giftcards";
import { ensureRmbSchema } from "./features/personal/routes/rmb";
import { ensureCryptoDepositSchema } from "./features/personal/routes/crypto";
import { ensureGiftcardSchema } from "./features/personal/giftcards";
import { ensureEsimSchema } from "./features/personal/esim";
import { ensureVirtualCardSchema } from "./features/personal/virtualcards";
import { ensureCryptoSchema } from "./features/personal/crypto";
import { ensureStablecoinSchema } from "./features/personal/stablecoin";
import { ensureSocialSchema } from "./features/personal/social";
import { ensureLiveSchema } from "./features/personal/live";
import { ensureSsoSchema } from "./services/sso";

/**
 * Post-initialize migrations + one-off data repairs.
 * Called from initializeDatabase() after the base schema exists.
 * Everything here is idempotent - safe to run on every boot.
 */
export async function runPostInitializeMigrations(): Promise<void> {
  const failures: { step: string; error: string }[] = [];

  /**
   * FAULT-ISOLATED step runner — a failing migration step must never take the
   * whole API down. Before this guard, one bad step (e.g. an index referencing
   * a column missing on an older database) aborted the whole runner, isDbReady
   * never flipped true and EVERY route answered 503 "still initializing"
   * (production incident 2026-10-21: virtual_cards.bitnob_card_id). Now the
   * step logs loudly, records the failure for /health visibility and lets the
   * remaining steps run — a half-migrated feature beats a fully-dead platform.
   */
  async function step(name: string, fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (error: any) {
      const msg = error?.message || String(error);
      failures.push({ step: name, error: msg });
      console.error(`[migrations] ⚠ step "${name}" FAILED (non-fatal, continuing): ${msg}`);
    }
  }

  // ---- 1. Schema DDL (tables + columns) -------------------------------
  // EVERY schema-creating migration must run before any data ladder: the
  // pricing ladder below UPDATEs columns owned by the revenue schemas, and
  // running it first crashed every boot with SQLSTATE 42703
  // ("column invoices_enabled of relation pricing_plans does not exist"),
  // which also starved every later migration (invoices/store/recurring/
  // team_roles never got created).
  await step("ensureAppTables", ensureAppTables);
  await step("ensurePayrollVerificationColumns", ensurePayrollVerificationColumns);
  await step("ensureSystemSettingsDefaults", ensureSystemSettingsDefaults);
  await step("ensureChatAndAiSchema", ensureChatAndAiSchema);
  await step("ensureChatCallUxSchema", ensureChatCallUxSchema);
  await step("ensureAiLimitsSchema", ensureAiLimitsSchema);
  await step("ensureSupportSchema", ensureSupportSchema);
  await step("ensureCallingSchema", ensureCallingSchema);
  await step("ensureMeetingSchedulingSchema", ensureMeetingSchedulingSchema);
  await step("ensureVapidKeys", ensureVapidKeys);
  await step("ensureSiteGrowthSchema", ensureSiteGrowthSchema);
  await step("ensureRevenueFeaturesSchema", ensureRevenueFeaturesSchema); // + payment_links_enabled etc.
  await step("ensureInvoicesSchema", ensureInvoicesSchema); // + invoices_enabled etc.
  await step("ensureStoreSchema", ensureStoreSchema); // + store_enabled etc.
  await step("ensureRecurringBillingSchema", ensureRecurringBillingSchema); // + recurring_enabled etc.
  await step("ensureTeamRolesSchema", ensureTeamRolesSchema); // + users.role_id
  await step("ensureChatGuestContacts", ensureChatGuestContacts); // chat: invite non-registered contacts by email
  await step("ensureChatStatusesSchema", ensureChatStatusesSchema); // WhatsApp-style 24h status (stories)
  await step("ensureAppVersionsSchema", ensureAppVersionsSchema); // mobile app release tracking (update prompts)
  await step("ensureDisputesSchema", ensureDisputesSchema); // transaction dispute lifecycle (customer -> admin)
  await step("ensureBeneficiariesSchema", ensureBeneficiariesSchema); // transfer beneficiaries (recent recipients)
  await step("ensureBusinessRegistrationSchema", ensureBusinessRegistrationSchema); // business KYC upgrade + transaction limits
  await step("ensureChatInviteSchema", ensureChatInviteSchema); // group chat invite links (join by code)
  await step("ensureReferralUserBonusSchema", ensureReferralUserBonusSchema); // Refer & Earn per-user bonus overrides (+ re-ensure referral_bonuses)
  await step("ensureAccountDeletionSchema", ensureAccountDeletionSchema); // GDPR account deletion request queue
  await step("ensureUserEmailChangeSchema", ensureUserEmailChangeSchema); // users.temp_email — personal email change staging
  await step("ensureFreeForeverTrialSchema", ensureFreeForeverTrialSchema); // pricing_plans.trial_permissions (free-forever trial tier)
  await step("ensureVaptHardeningSchema", ensureVaptHardeningSchema); // VAPT fixes: admin lockout, hashed OTP columns
  await step("ensureFraudSchema", ensureFraudSchema); // fraud rules/evaluations/cases/blacklists + due diligence
  await step("repairFreeForeverStatuses", repairFreeForeverStatuses); // reactivate free-plan businesses wrongly deactivated by the old trial cron
  // ORDER MATTERS: ensurePersonalSchema ALTERs live_gifts (commission_amount,
  // host_amount) — a table ensureLiveSchema creates. With ensurePersonalSchema
  // first, every FRESH database failed the whole personal step ("relation
  // live_gifts does not exist") → live_sessions ended up without host_id and
  // personal live streaming 500'd ("Could not go live") / viewers never
  // connected. ensureLiveSchema is self-contained (live_sessions + viewers +
  // gifts off users/calls) so it safely runs first; ensurePersonalSchema then
  // upgrades both with its CREATE IF NOT EXISTS + ALTER IF NOT EXISTS.
  await step("ensureLiveSchema", ensureLiveSchema); // one-tap live streaming (call-room backed)
  await step("ensurePersonalSchema", ensurePersonalSchema); // dormant personal features: bills hub + savings vaults
  await step("ensureBillsSchema", ensureBillsSchema); // bills hub v2: recharge tokens + item codes
  await step("seedBillFeeConfiguration", seedBillFeeConfiguration); // fee_configurations 'bill' row (admin-editable flat convenience fee)
  await step("ensureGiftcardSchema", ensureGiftcardSchema); // gift card trading (Prestmit)
  await step("ensureEsimSchema", ensureEsimSchema); // eSIM top-ups (pluggable provider, simulator first)
  await step("ensureVirtualCardSchema", ensureVirtualCardSchema); // personal USD virtual cards (Bitnob)
  await step("ensureCryptoSchema", ensureCryptoSchema); // crypto -> NGN sales (Bitnob payouts)
  await step("ensureStablecoinSchema", ensureStablecoinSchema); // USDT/USDC wallets: addresses, deposits, conversions, withdrawals, webhook ledger
  await step("ensureSocialSchema", ensureSocialSchema); // personal social feed + polls
  await step("ensureSsoSchema", ensureSsoSchema); // cross-app SSO one-time tickets (Business <-> Personal)
  await step("ensureBillTransactionsSchema", ensureBillTransactionsSchema); // unified bills hub (Sogo/Flutterwave routing)
  await step("ensureGiftcardRoutesSchema", ensureGiftcardRoutesSchema); // giftcard trades + provider columns (Sogo/Prestmit)
  await step("ensureRmbSchema", ensureRmbSchema); // RMB purchase orders (Sogo)
  await step("ensureCryptoDepositSchema", ensureCryptoDepositSchema); // Sogo crypto deposit addresses + deposit sales
  // Admin webhook screen: extend the webhook notification log so EVERY
  // provider (squad, monnify, flutterwave, prestmit, bitnob, stablecoin,
  // sogo) records the business reference, the signature verdict and the
  // processing error — not just the raw payload. All additive/idempotent.
  await step("webhook-log-columns", async () => {
    await query(`ALTER TABLE squad_webhooks ADD COLUMN IF NOT EXISTS reference VARCHAR(160)`);
    await query(`ALTER TABLE squad_webhooks ADD COLUMN IF NOT EXISTS signature_valid BOOLEAN`);
    await query(`ALTER TABLE squad_webhooks ADD COLUMN IF NOT EXISTS error TEXT`);
    await query(`CREATE INDEX IF NOT EXISTS idx_squad_webhooks_created_at ON squad_webhooks(created_at DESC)`);
    await query(`CREATE INDEX IF NOT EXISTS idx_squad_webhooks_provider ON squad_webhooks(provider)`);
    // Legacy rows were verified squad/monnify/flutterwave calls (the router
    // rejects before inserting) — record that so the admin screen never
    // shows them as "unverified".
    await query(`UPDATE squad_webhooks SET signature_valid = TRUE WHERE signature_valid IS NULL`);
  });
  // Notifications for PERSONAL users: business_id must be NULLABLE. The gift
  // card / wallet webhook paths call createNotification with business_id NULL
  // for personal users — a NOT NULL constraint (older installs built from the
  // original db.ts definition) made every personal notification insert throw
  // 23503 and the swallowed error left the table empty. Idempotent.
  await step("notifications-personal-support", async () => {
    await query(`ALTER TABLE notifications ALTER COLUMN business_id DROP NOT NULL`);
  });
  // Chat for PERSONAL users: conversations + blocks are no longer business-
  // bound. business_id becomes optional — personal users (business_id NULL)
  // create platform-wide direct chats/groups, and in-app chat notifications
  // mirror without a business row. All idempotent.
  await step("chat-personal-support", async () => {    await query(`ALTER TABLE chat_conversations ALTER COLUMN business_id DROP NOT NULL`);
    await query(`ALTER TABLE user_blocks ALTER COLUMN business_id DROP NOT NULL`);
    await query(`ALTER TABLE notifications ALTER COLUMN business_id DROP NOT NULL`);
  });
  // eSIM purchase fee row (flat ₦50, mirrors the bill convenience fee) —
  // admin-editable via the Personal Products console.
  await step("seed-esim-fee", async () => {
    await query(`
      INSERT INTO fee_configurations (name, fee_type, config_type, config, currency)
      SELECT 'eSIM Purchase Fee', 'esim', 'flat', '{"amount": 50}'::jsonb, 'NGN'
      WHERE NOT EXISTS (SELECT 1 FROM fee_configurations WHERE fee_type = 'esim')
    `);
  });
  // Cross-app accounts: Personal <-> Business with one set of credentials.
  // account_type records the product the user SIGNED UP on (personal |
  // business); NULL = unset/legacy. Either app accepts any account.
  await step("users.account_type", async () => {
    await query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS account_type VARCHAR(20)`);
    await query(`CREATE INDEX IF NOT EXISTS idx_users_account_type ON users(account_type)`);
  });

  // TRANSACTION BIOMETRIC — the per-user switch the settings screen toggles
  // (OTP-confirmed via /settings/transaction-biometric). Server-side flag is
  // the source of truth so every device of the account agrees.
  await step("users.transaction_biometric_enabled", async () => {
    await query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS transaction_biometric_enabled BOOLEAN NOT NULL DEFAULT FALSE`);
    await query(`CREATE INDEX IF NOT EXISTS idx_users_txn_biometric ON users(transaction_biometric_enabled) WHERE transaction_biometric_enabled`);
  });

  // Personal app: live streams (and personal calls) create call rooms with NO
  // owning business. calls.business_id started NOT NULL in the business-era
  // schema, which made every "go live" insert fail with a not-null violation.
  // DROP NOT NULL is idempotent.
  await step("calls.business_id-nullable", async () => {
    await query(`ALTER TABLE calls ALTER COLUMN business_id DROP NOT NULL`);
  });

  // Apple Sign-In (Guideline 4.8) — users.apple_id mirrors users.google_id:
  // POST /auth/apple resolves accounts by the verified Apple subject. The
  // base CREATE TABLE + ALTER live in db.ts too; this keeps self-hosted
  // databases on every boot path covered. Idempotent.
  await step("users.apple_id", async () => {
    await query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS apple_id VARCHAR(255)`);
    await query(`CREATE INDEX IF NOT EXISTS idx_users_apple_id ON users(apple_id)`);
  });

  // SOCIAL MUSIC CLIP COLUMNS (web + mobile parity sweep) — the composers send
  //   music_start_ms / music_duration_ms  (the song segment the author picked)
  //   clip_start_ms  / clip_duration_ms   (alias spelling)
  // for posts, stories and chat statuses, plus the sound attribution fields
  // (sound_url / sound_title / music_volume / video_volume) for statuses.
  // social_post_media + social_stories already carry the sound columns
  // (features/personal/schema.ts); chat_statuses gains the full set here.
  // All additive + idempotent — safe on every boot.
  await step("social-music-clip-columns", async () => {
    const clipColumnDdl = [
      // Ordered post carousel (photo, video AND text-card rows).
      `ALTER TABLE social_post_media ADD COLUMN IF NOT EXISTS music_start_ms INT`,
      `ALTER TABLE social_post_media ADD COLUMN IF NOT EXISTS music_duration_ms INT`,
      `ALTER TABLE social_post_media ADD COLUMN IF NOT EXISTS clip_start_ms INT`,
      `ALTER TABLE social_post_media ADD COLUMN IF NOT EXISTS clip_duration_ms INT`,
      // Defensive re-ensures — same statements as schema.ts, so a schema.ts
      // regression can never make the INSERTs below 42703.
      `ALTER TABLE social_post_media ADD COLUMN IF NOT EXISTS sound_url TEXT`,
      `ALTER TABLE social_post_media ADD COLUMN IF NOT EXISTS sound_title VARCHAR(200)`,
      `ALTER TABLE social_post_media ADD COLUMN IF NOT EXISTS music_volume NUMERIC DEFAULT 0.8`,
      `ALTER TABLE social_post_media ADD COLUMN IF NOT EXISTS video_volume NUMERIC DEFAULT 1.0`,
      // TEXT-CARD posts attach music too: the composer sends sound fields with
      // no photo/video, so the sound rides ONE synthetic media row
      // (media_type='text', url NULL). social_post_media.url started NOT NULL
      // — relax it so the row can land. Photo/video rows always carry a url;
      // only the synthetic text rows are NULL, and every media renderer
      // filters empty urls out.
      `ALTER TABLE social_post_media ALTER COLUMN url DROP NOT NULL`,
      // 24h stories.
      `ALTER TABLE social_stories ADD COLUMN IF NOT EXISTS music_start_ms INT`,
      `ALTER TABLE social_stories ADD COLUMN IF NOT EXISTS music_duration_ms INT`,
      `ALTER TABLE social_stories ADD COLUMN IF NOT EXISTS clip_start_ms INT`,
      `ALTER TABLE social_stories ADD COLUMN IF NOT EXISTS clip_duration_ms INT`,
      // Chat statuses — sound attribution mirrors social_stories' column
      // types (TEXT / VARCHAR(200) / DOUBLE PRECISION DEFAULT 0.8 / 1.0).
      `ALTER TABLE chat_statuses ADD COLUMN IF NOT EXISTS sound_url TEXT`,
      `ALTER TABLE chat_statuses ADD COLUMN IF NOT EXISTS sound_title VARCHAR(200)`,
      `ALTER TABLE chat_statuses ADD COLUMN IF NOT EXISTS music_volume DOUBLE PRECISION DEFAULT 0.8`,
      `ALTER TABLE chat_statuses ADD COLUMN IF NOT EXISTS video_volume DOUBLE PRECISION DEFAULT 1.0`,
      `ALTER TABLE chat_statuses ADD COLUMN IF NOT EXISTS music_start_ms INT`,
      `ALTER TABLE chat_statuses ADD COLUMN IF NOT EXISTS music_duration_ms INT`,
      `ALTER TABLE chat_statuses ADD COLUMN IF NOT EXISTS clip_start_ms INT`,
      `ALTER TABLE chat_statuses ADD COLUMN IF NOT EXISTS clip_duration_ms INT`,
    ];
    for (const ddl of clipColumnDdl) await query(ddl);
  });

  // ---- 2. Ledger repairs (data, idempotent) ---------------------------
  await step("ensureLedgerAndVirtualAccountFixes", ensureLedgerAndVirtualAccountFixes);
  await step("reconcilePlatformLedger", reconcilePlatformLedger);
  await step("backfillLedgerHistory", backfillLedgerHistory);
  await step("purgeInternalLedgerNoiseRows", purgeInternalLedgerNoiseRows);
  await step("checkPlatformLedgerDrift", checkPlatformLedgerDrift);
  await step("sanitizePlaceholderPhoneNumbers", sanitizePlaceholderPhoneNumbers);
  await step("repairTransferReferenceCollisions", repairTransferReferenceCollisions);
  await step("ensureParticipantDedupe", ensureParticipantDedupe);
  await step("ensureRequestLogsSchema", ensureRequestLogsSchema);
  await step("ensureLoginSecurityColumns", ensureLoginSecurityColumns);

  // ---- 3. Data ladders (gated UPDATEs — always LAST) ------------------
  await step("seedDemoBusinessAccount", seedDemoBusinessAccount); // reviewer demo login (App Store Guideline 2.1) — runs before the ladders so the demo business is included
  await step("ensureBusinessRevenueLadder", ensureBusinessRevenueLadder);
  await step("ensureBusinessRevenueLadderV2", ensureBusinessRevenueLadderV2);
  await step("ensurePlanPricingLadder", ensurePlanPricingLadder);
  await step("migrateLegacyApkToPersonalSlot", migrateLegacyApkToPersonalSlot);

  if (failures.length > 0) {
    console.error(`[migrations] ⚠ ${failures.length} migration step(s) failed (non-fatal):`);
    for (const f of failures) console.error(`   - ${f.step}: ${f.error}`);
    (globalThis as any).__schemaMigrationIssues = failures;
  } else {
    (globalThis as any).__schemaMigrationIssues = [];
  }
}

/**
 * Personal email change — staging column on users. The new address sits in
 * temp_email while the OTP (hashed in otp_hash, otp_type='email_verify') is
 * pending; /settings/profile/email/verify-otp commits it into users.email.
 * Idempotent — safe on every boot.
 */
async function ensureUserEmailChangeSchema(): Promise<void> {
  await query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS temp_email TEXT`);
}

/**
 * Chat statuses — WhatsApp-style 24h stories for the workspace. Text card
 * (background colour) and/or an image; views + likes tracked per user; the
 * poster sees who liked. Rows past expires_at are purged lazily on read.
 */
async function ensureChatStatusesSchema(): Promise<void> {
  await query(`
    CREATE TABLE IF NOT EXISTS chat_statuses (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      business_id VARCHAR(255),
      content TEXT,
      media_url TEXT,
      media_type VARCHAR(10),
      background_color VARCHAR(9) DEFAULT '#1E3A8A',
      reposted_from UUID,
      repost_author VARCHAR(255),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      expires_at TIMESTAMPTZ NOT NULL
    )
  `);
  // Align business_id with businesses.id (VARCHAR code, e.g. "MW1THY7") —
  // the first release created it as UUID, which 500s EVERY /statuses read
  // and write with 22P02 (invalid input syntax for type uuid) because
  // req.user.businessId is the business CODE, not a UUID.
  const statusBizCol = await query(
    `SELECT data_type FROM information_schema.columns
     WHERE table_name = 'chat_statuses' AND column_name = 'business_id'`,
  );
  if (statusBizCol.rows[0]?.data_type === "uuid") {
    await query(
      `ALTER TABLE chat_statuses
       ALTER COLUMN business_id TYPE VARCHAR(255) USING business_id::text`,
    );
  }
  await query(
    `CREATE INDEX IF NOT EXISTS idx_chat_statuses_business_active ON chat_statuses(business_id, expires_at)`,
  );
  // Status music — the chat-status composer attaches a track (id/title/url
  // for catalog picks that have no social_sounds row) + the playback segment
  // (start/duration ms) and the music/video mix volumes. Column types follow
  // the story-music convention (social_stories: TEXT/INTEGER/DOUBLE PRECISION).
  // ADD COLUMN IF NOT EXISTS keeps every boot idempotent.
  await query(`ALTER TABLE chat_statuses ADD COLUMN IF NOT EXISTS sound_id TEXT`);
  await query(`ALTER TABLE chat_statuses ADD COLUMN IF NOT EXISTS sound_title TEXT`);
  await query(`ALTER TABLE chat_statuses ADD COLUMN IF NOT EXISTS sound_url TEXT`);
  await query(`ALTER TABLE chat_statuses ADD COLUMN IF NOT EXISTS music_start_ms INTEGER`);
  await query(`ALTER TABLE chat_statuses ADD COLUMN IF NOT EXISTS music_duration_ms INTEGER`);
  await query(`ALTER TABLE chat_statuses ADD COLUMN IF NOT EXISTS music_volume DOUBLE PRECISION`);
  await query(`ALTER TABLE chat_statuses ADD COLUMN IF NOT EXISTS video_volume DOUBLE PRECISION`);
  await query(`
    CREATE TABLE IF NOT EXISTS chat_status_views (
      status_id UUID NOT NULL REFERENCES chat_statuses(id) ON DELETE CASCADE,
      viewer_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      viewed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (status_id, viewer_id)
    )
  `);
  await query(`
    CREATE TABLE IF NOT EXISTS chat_status_likes (
      status_id UUID NOT NULL REFERENCES chat_statuses(id) ON DELETE CASCADE,
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      liked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (status_id, user_id)
    )
  `);
}

/**
 * Chat guest contacts — people invited to Metricorex BY EMAIL from the chat
 * "add contact" flow. They are NOT users yet: the row keeps the inviter's
 * chat list showing the contact with an "Invited" badge across devices, and
 * the invite email (generateChatInviteEmailHtml) points them at the register
 * page. When they register for real, normal user-to-user chats take over.
 */
async function ensureChatGuestContacts(): Promise<void> {
  await query(`
    CREATE TABLE IF NOT EXISTS chat_guest_contacts (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      owner_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      email VARCHAR(255) NOT NULL,
      invited_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (owner_user_id, email)
    )
  `);
  await query(
    `CREATE INDEX IF NOT EXISTS idx_chat_guest_contacts_owner ON chat_guest_contacts(owner_user_id)`,
  );
}

/**
 * Transfer beneficiaries — a per-user directory of recent transfer recipients.
 * Populated automatically whenever a user initiates a single transfer and
 * surfaced as one-tap chips inside the transfer form. Auto-save is upsert
 * keyed on (user, bank, account) so repeat transfers refresh last_used_at
 * instead of duplicating rows.
 */
async function ensureBeneficiariesSchema(): Promise<void> {
  await query(`
    CREATE TABLE IF NOT EXISTS transfer_beneficiaries (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL,
      business_id UUID,
      bank_code VARCHAR(20) NOT NULL,
      bank_name VARCHAR(120),
      account_number VARCHAR(20) NOT NULL,
      account_name VARCHAR(160),
      currency VARCHAR(10) DEFAULT 'NGN',
      use_count INTEGER DEFAULT 1,
      last_used_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (user_id, bank_code, account_number)
    )
  `);
  await query(
    `CREATE INDEX IF NOT EXISTS idx_beneficiaries_user ON transfer_beneficiaries(user_id, last_used_at DESC)`,
  );
  // Align business_id with businesses.id (VARCHAR(255)) — legacy installs
  // created it as UUID, which breaks the upsert for short business ids.
  const benefBizCol = await query(
    `SELECT data_type FROM information_schema.columns
     WHERE table_name = 'transfer_beneficiaries' AND column_name = 'business_id'`,
  );
  if (benefBizCol.rows[0]?.data_type === "uuid") {
    await query(
      `ALTER TABLE transfer_beneficiaries
       ALTER COLUMN business_id TYPE VARCHAR(255) USING business_id::text`,
    );
  }
  // International beneficiaries (USD/GBP/EUR): store the full corridor
  // details so the beneficiary page can prefill an international payout
  // end-to-end (bank, routing/SWIFT, address block) without retyping.
  await query(`
    ALTER TABLE transfer_beneficiaries
      ADD COLUMN IF NOT EXISTS recipient_country VARCHAR(5),
      ADD COLUMN IF NOT EXISTS routing_number VARCHAR(30),
      ADD COLUMN IF NOT EXISTS swift_code VARCHAR(20),
      ADD COLUMN IF NOT EXISTS account_type VARCHAR(20),
      ADD COLUMN IF NOT EXISTS address_line VARCHAR(255),
      ADD COLUMN IF NOT EXISTS city VARCHAR(120),
      ADD COLUMN IF NOT EXISTS state VARCHAR(120),
      ADD COLUMN IF NOT EXISTS postal_code VARCHAR(20),
      ADD COLUMN IF NOT EXISTS is_intl BOOLEAN DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS email VARCHAR(160)
  `);
  // IBANs run up to 34 characters — widen the legacy VARCHAR(20) column.
  await query(`ALTER TABLE transfer_beneficiaries ALTER COLUMN account_number TYPE VARCHAR(40)`);
  await query(
    `CREATE INDEX IF NOT EXISTS idx_beneficiaries_user_currency ON transfer_beneficiaries(user_id, currency, last_used_at DESC)`,
  );
  // Beneficiary verification status — persisted result of the last
  // verification pass: 'resolved' (NGN provider account-name match or an
  // intl rail that resolved), 'format' (corridor format-validation passed),
  // 'unverified' (never verified / edited since). The user-facing
  // beneficiary pages show a Verified/Unverified chip from this column and
  // offer a one-tap verify CTA that re-runs the check.
  await query(`
    ALTER TABLE transfer_beneficiaries
      ADD COLUMN IF NOT EXISTS verification_status VARCHAR(20) NOT NULL DEFAULT 'unverified'
  `);
  await query(`
    ALTER TABLE transfer_beneficiaries
      ADD COLUMN IF NOT EXISTS verified_at TIMESTAMP
  `);
}

/**
 * Revenue features:
 *  1. Payment Links ("Get Paid") — shareable checkout links for businesses;
 *     every successful customer payment credits the business wallet minus a
 *     configurable collection fee that lands in the platform revenue wallet.
 *  2. MetricAi Credit Packs — one-time credit top-ups for MetricAi usage,
 *     purchasable from the wallet when a plan's AI allowance runs out.
 * Both are plan-configurable (pricing_plans columns below, admin-editable).
 */
async function ensureRevenueFeaturesSchema(): Promise<void> {
  // ---------- Payment Links ----------
  await query(`
    CREATE TABLE IF NOT EXISTS payment_links (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      business_id VARCHAR(255) NOT NULL,
      created_by UUID,
      slug VARCHAR(80) UNIQUE NOT NULL,
      title VARCHAR(140) NOT NULL,
      description TEXT,
      amount DECIMAL(12,2),
      currency VARCHAR(3) DEFAULT 'NGN',
      allow_custom_amount BOOLEAN DEFAULT FALSE,
      is_active BOOLEAN DEFAULT TRUE,
      views INTEGER DEFAULT 0,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await query(`CREATE INDEX IF NOT EXISTS idx_payment_links_business ON payment_links(business_id)`);

  await query(`
    CREATE TABLE IF NOT EXISTS payment_link_payments (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      link_id UUID NOT NULL REFERENCES payment_links(id) ON DELETE CASCADE,
      business_id VARCHAR(255) NOT NULL,
      transaction_reference VARCHAR(255) UNIQUE NOT NULL,
      payer_name VARCHAR(255),
      payer_email VARCHAR(255),
      amount DECIMAL(12,2) NOT NULL,
      fee DECIMAL(12,2) DEFAULT 0,
      net_amount DECIMAL(12,2) NOT NULL,
      currency VARCHAR(3) DEFAULT 'NGN',
      status VARCHAR(20) DEFAULT 'pending',
      payment_provider VARCHAR(30),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await query(`CREATE INDEX IF NOT EXISTS idx_plp_link ON payment_link_payments(link_id)`);

  // Plan configuration knobs for Payment Links
  await query(`ALTER TABLE pricing_plans ADD COLUMN IF NOT EXISTS payment_links_enabled BOOLEAN DEFAULT TRUE`);
  await query(`ALTER TABLE pricing_plans ADD COLUMN IF NOT EXISTS max_payment_links INTEGER DEFAULT 3`);
  await query(`ALTER TABLE pricing_plans ADD COLUMN IF NOT EXISTS payment_link_fee_discount_percent DECIMAL(5,2) DEFAULT 0`);

  // Collection fee config (percentage with cap), mirroring funding_card.
  // Idempotent: only inserted when the fee type does not exist yet.
  await query(`
    INSERT INTO fee_configurations (name, fee_type, config_type, config, currency)
    SELECT 'Payment Link Collection Fee', 'payment_link', 'percentage_cap',
           '{"percentage": 1.5, "cap": 2000}'::jsonb, 'NGN'
    WHERE NOT EXISTS (SELECT 1 FROM fee_configurations WHERE fee_type = 'payment_link')
  `);

  // ---------- MetricAi Credit Packs ----------
  await query(`
    CREATE TABLE IF NOT EXISTS ai_credit_packs (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      name VARCHAR(100) NOT NULL,
      credits INTEGER NOT NULL,
      price DECIMAL(12,2) NOT NULL,
      currency VARCHAR(3) DEFAULT 'NGN',
      is_active BOOLEAN DEFAULT TRUE,
      sort_order INTEGER DEFAULT 0,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS ai_credit_balances (
      user_id UUID PRIMARY KEY,
      business_id VARCHAR(255),
      balance INTEGER NOT NULL DEFAULT 0,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS ai_credit_purchases (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL,
      business_id VARCHAR(255),
      pack_id UUID,
      pack_name VARCHAR(100),
      credits INTEGER NOT NULL,
      amount DECIMAL(12,2) NOT NULL,
      currency VARCHAR(3) DEFAULT 'NGN',
      status VARCHAR(20) DEFAULT 'success',
      reference VARCHAR(255) UNIQUE,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await query(`CREATE INDEX IF NOT EXISTS idx_ai_credit_purchases_user ON ai_credit_purchases(user_id, created_at)`);

  await query(`ALTER TABLE pricing_plans ADD COLUMN IF NOT EXISTS ai_credit_discount_percent DECIMAL(5,2) DEFAULT 0`);

  // Starter credit packs (skipped when the table already has rows)
  await query(`
    INSERT INTO ai_credit_packs (name, credits, price, currency, sort_order)
    SELECT * FROM (VALUES
      ('Starter Pack', 100, 2000, 'NGN', 1),
      ('Business Pack', 500, 8000, 'NGN', 2),
      ('Scale Pack', 1500, 20000, 'NGN', 3)
    ) AS v(name, credits, price, currency, sort_order)
    WHERE NOT EXISTS (SELECT 1 FROM ai_credit_packs)
  `);

  console.log("[migrations] Revenue features (payment links + AI credit packs) schema applied");
}

/**
 * Site growth tables: marketing-site wishlist entries, email subscribers
 * (per-category, e.g. monthly product updates) and the campaign send history.
 * Backs the public /public/wishlist + /public/subscribe endpoints and the
 * admin "Growth" pages (wishlist list, subscriber manager, campaign sender).
 */
async function ensureSiteGrowthSchema(): Promise<void> {
  await query(`
    CREATE TABLE IF NOT EXISTS site_wishlist_entries (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      name VARCHAR(255),
      email VARCHAR(320) NOT NULL,
      features JSONB DEFAULT '[]'::jsonb,
      note TEXT,
      source VARCHAR(60) DEFAULT 'website',
      welcome_email_sent_at TIMESTAMP,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_site_wishlist_email ON site_wishlist_entries (LOWER(email))`);
  await query(`CREATE INDEX IF NOT EXISTS idx_site_wishlist_created ON site_wishlist_entries (created_at DESC)`);

  await query(`
    CREATE TABLE IF NOT EXISTS site_subscribers (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      name VARCHAR(255),
      email VARCHAR(320) NOT NULL,
      categories TEXT[] DEFAULT '{}',
      source VARCHAR(60) DEFAULT 'website',
      is_active BOOLEAN DEFAULT TRUE,
      welcome_email_sent_at TIMESTAMP,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_site_subscribers_email ON site_subscribers (LOWER(email))`);
  await query(`CREATE INDEX IF NOT EXISTS idx_site_subscribers_active ON site_subscribers (is_active, created_at DESC)`);

  await query(`
    CREATE TABLE IF NOT EXISTS site_email_campaigns (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      category VARCHAR(60) NOT NULL,
      subject VARCHAR(255) NOT NULL,
      body_html TEXT NOT NULL,
      recipients_count INTEGER DEFAULT 0,
      sent_count INTEGER DEFAULT 0,
      failed_count INTEGER DEFAULT 0,
      created_by UUID,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      completed_at TIMESTAMP
    )
  `);
  await query(`CREATE INDEX IF NOT EXISTS idx_site_campaigns_created ON site_email_campaigns (created_at DESC)`);

  // Permission gating the admin Growth pages (wishlist + subscribers + campaigns)
  await query(`
    INSERT INTO admin_permissions (slug, name, description)
    VALUES ('manage_growth', 'Wishlist & Email Notifications', 'View wishlist entries, manage email subscribers and send email notifications per category')
    ON CONFLICT (slug) DO NOTHING
  `);
}

/**
 * Ledger + virtual account repairs:
 *  1. virtual_accounts.is_active — selected by the admin VA list endpoint but
 *     never added to pre-existing tables (admin list returned 500).
 *  2. transactions.payment_provider DEFAULT 'squad' — every platform ledger
 *     row inserted without an explicit provider silently became 'squad',
 *     mislabelling Flutterwave/Monnify movements. Drop the default and
 *     backfill the true provider from the reference prefix.
 */
async function ensureLedgerAndVirtualAccountFixes(): Promise<void> {
  // 1. Admin VA list requires va.is_active
  await query(`ALTER TABLE virtual_accounts ADD COLUMN IF NOT EXISTS is_active BOOLEAN DEFAULT TRUE`);
  await query(`UPDATE virtual_accounts SET is_active = TRUE WHERE is_active IS NULL`);

  // 2. No silent provider default: rows without an explicit provider must be
  //    NULL, never 'squad'.
  await query(`ALTER TABLE transactions ALTER COLUMN payment_provider DROP DEFAULT`);

  // 3. Backfill the real provider from the reference prefix on rows that were
  //    mislabelled by the old default (or never tagged).
  await query(
    `UPDATE transactions SET payment_provider = 'flutterwave'
     WHERE reference LIKE 'FLW-%' AND (payment_provider IS NULL OR payment_provider NOT IN ('flutterwave'))`,
  );
  await query(
    `UPDATE transactions SET payment_provider = 'monnify'
     WHERE (reference LIKE 'MNFY%' OR reference LIKE 'monnify-%')
       AND (payment_provider IS NULL OR payment_provider NOT IN ('monnify'))`,
  );
  await query(
    `UPDATE transactions SET payment_provider = 'squad'
     WHERE (reference LIKE 'SB-%' OR reference LIKE 'squad-%' OR reference LIKE 'SQUAD%')
       AND payment_provider IS NULL`,
  );
  console.log("[migrations] ledger + virtual account fixes applied");
}

/**
 * Chat attachments (WhatsApp-style), call logs in chat and MetricAi history.
 */
async function ensureChatAndAiSchema(): Promise<void> {
  // Rich attachments: original filename + size + explicit message kind
  await query(`ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS attachment_name VARCHAR(255)`);
  await query(`ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS attachment_size INTEGER`);
  await query(`ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS message_type VARCHAR(20) DEFAULT 'text'`);
  await query(`UPDATE chat_messages SET message_type = 'text' WHERE message_type IS NULL`);
  await query(`CREATE INDEX IF NOT EXISTS idx_chat_messages_conversation_created ON chat_messages(conversation_id, created_at DESC)`);

  // Calls created from a chat conversation link back to it so the ended/missed
  // call appears in that conversation's transcript.
  await query(`ALTER TABLE calls ADD COLUMN IF NOT EXISTS conversation_id UUID`);

  // MetricAi (GLM-powered assistant) per-user chat history
  await query(`
    CREATE TABLE IF NOT EXISTS ai_messages (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL,
      business_id VARCHAR(255),
      role VARCHAR(12) NOT NULL,             -- 'user' | 'assistant'
      content TEXT,                          -- text content (NULL for image-only replies)
      image_url TEXT,                        -- generated image (assistant)
      model VARCHAR(64),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await query(`CREATE INDEX IF NOT EXISTS idx_ai_messages_user_created ON ai_messages(user_id, created_at)`);
  // MetricAi generated videos land in the same history stream
  await query(`ALTER TABLE ai_messages ADD COLUMN IF NOT EXISTS video_url TEXT`);
  await query(`ALTER TABLE ai_messages ADD COLUMN IF NOT EXISTS video_cover_url TEXT`);

  // MetricAi text-to-video async jobs (CogVideoX is an upstream async API:
  // create -> poll minutes later). Jobs persist so a restart never orphans one.
  await query(`
    CREATE TABLE IF NOT EXISTS metric_ai_video_jobs (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL,
      business_id VARCHAR(255),
      prompt TEXT NOT NULL,
      status VARCHAR(16) NOT NULL DEFAULT 'processing',  -- processing|success|failed
      video_url TEXT,
      cover_url TEXT,
      model VARCHAR(64),
      upstream_base TEXT,
      upstream_job_id TEXT,
      error TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await query(`CREATE INDEX IF NOT EXISTS idx_video_jobs_user_created ON metric_ai_video_jobs(user_id, created_at)`);

  // Plan-gated access: admin enables MetricAi per pricing plan
  await query(`ALTER TABLE pricing_plans ADD COLUMN IF NOT EXISTS metric_ai_enabled BOOLEAN DEFAULT FALSE`);
  // MetricAi ships with every plan: it runs on a free GLM tier and is a core
  // product surface (site widget, webapp, unauthenticated pages). The gate
  // stays in the schema so paid-only AI features can be toggled later.
  await query(`UPDATE pricing_plans SET metric_ai_enabled = TRUE WHERE metric_ai_enabled IS DISTINCT FROM TRUE`);

  // task_statuses UNIQUE(business_id, name) is required by the board's
  // `INSERT ... ON CONFLICT (business_id, name)` — but tables created before
  // that constraint was added to the CREATE never gained it (CREATE TABLE IF
  // NOT EXISTS is a no-op on existing tables). Force it via a unique index.
  await query(
    `CREATE UNIQUE INDEX IF NOT EXISTS task_statuses_business_name_uq ON task_statuses (business_id, name)`,
  );

  // International payout beneficiary details (Flutterwave beneficiary_* params
  // are mandatory on USD/GBP/EUR rails: address, city, postal code, country).
  await query(`ALTER TABLE transfer_queue ADD COLUMN IF NOT EXISTS recipient_address TEXT`);
  await query(`ALTER TABLE transfer_queue ADD COLUMN IF NOT EXISTS recipient_city TEXT`);
  await query(`ALTER TABLE transfer_queue ADD COLUMN IF NOT EXISTS recipient_state TEXT`);
  await query(`ALTER TABLE transfer_queue ADD COLUMN IF NOT EXISTS recipient_postal_code TEXT`);
  await query(`ALTER TABLE transfer_queue ADD COLUMN IF NOT EXISTS recipient_country VARCHAR(2)`);
  await query(`ALTER TABLE transfer_queue ADD COLUMN IF NOT EXISTS recipient_bank_name TEXT`);
  await query(`ALTER TABLE transfer_queue ADD COLUMN IF NOT EXISTS recipient_swift_code TEXT`);
  await query(`ALTER TABLE transfer_queue ADD COLUMN IF NOT EXISTS recipient_routing_number TEXT`);
  // Account type on the intl rails (USD: checking|savings|depository,
  // GBP: personal|corporate) — persisted so beneficiary prefill + provider
  // meta[] survive the queue round-trip.
  await query(`ALTER TABLE transfer_queue ADD COLUMN IF NOT EXISTS recipient_account_type VARCHAR(20)`);
  await query(`ALTER TABLE transfer_queue ADD COLUMN IF NOT EXISTS recipient_email TEXT`);
  // Flutterwave EUR/GBP meta[0] carries street_number + street_name as SEPARATE
  // required fields — persist the explicit components so the provider mapping
  // doesn't depend on the address-split heuristic surviving the queue round-trip.
  await query(`ALTER TABLE transfer_queue ADD COLUMN IF NOT EXISTS recipient_street_number VARCHAR(20)`);
  await query(`ALTER TABLE transfer_queue ADD COLUMN IF NOT EXISTS recipient_street_name TEXT`);
  // Ledger backfill reads transfer_queue.description (see backfillLedgerHistory)
  // but the column was never part of the CREATE — boot-time backfill errored.
  await query(`ALTER TABLE transfer_queue ADD COLUMN IF NOT EXISTS description TEXT`);
}

/**
 * MetricAi per-plan usage limits (admin-configurable) + per-user counters +
 * user attachment columns (pasted/attached images & videos in MetricAi chat).
 */
async function ensureAiLimitsSchema(): Promise<void> {
  // Six limit columns on pricing_plans (NULL = unlimited). Admin edits them via
  // /admin/ai/limits; each plan row carries its own values.
  await query(`ALTER TABLE pricing_plans ADD COLUMN IF NOT EXISTS metric_ai_chat_daily INTEGER`);
  await query(`ALTER TABLE pricing_plans ADD COLUMN IF NOT EXISTS metric_ai_chat_monthly INTEGER`);
  await query(`ALTER TABLE pricing_plans ADD COLUMN IF NOT EXISTS metric_ai_image_daily INTEGER`);
  await query(`ALTER TABLE pricing_plans ADD COLUMN IF NOT EXISTS metric_ai_image_monthly INTEGER`);
  await query(`ALTER TABLE pricing_plans ADD COLUMN IF NOT EXISTS metric_ai_video_daily INTEGER`);
  await query(`ALTER TABLE pricing_plans ADD COLUMN IF NOT EXISTS metric_ai_video_monthly INTEGER`);

  // Sensible starter limits for every plan that has none yet (protects the free
  // GLM quota from runaway usage; admins tune per plan afterwards).
  await query(`UPDATE pricing_plans SET metric_ai_chat_daily = 200 WHERE metric_ai_chat_daily IS NULL`);
  await query(`UPDATE pricing_plans SET metric_ai_chat_monthly = 3000 WHERE metric_ai_chat_monthly IS NULL`);
  await query(`UPDATE pricing_plans SET metric_ai_image_daily = 15 WHERE metric_ai_image_daily IS NULL`);
  await query(`UPDATE pricing_plans SET metric_ai_image_monthly = 150 WHERE metric_ai_image_monthly IS NULL`);
  await query(`UPDATE pricing_plans SET metric_ai_video_daily = 5 WHERE metric_ai_video_daily IS NULL`);
  await query(`UPDATE pricing_plans SET metric_ai_video_monthly = 30 WHERE metric_ai_video_monthly IS NULL`);

  // Per-user per-feature daily counters (monthly usage = SUM over the month).
  await query(`
    CREATE TABLE IF NOT EXISTS metric_ai_usage (
      user_id UUID NOT NULL,
      business_id VARCHAR(255),
      feature VARCHAR(10) NOT NULL,          -- chat | image | video
      day DATE NOT NULL,                     -- UTC day bucket
      month CHAR(7) NOT NULL,                -- UTC month bucket (YYYY-MM)
      count INTEGER NOT NULL DEFAULT 0,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (user_id, feature, day)
    )
  `);
  await query(`CREATE INDEX IF NOT EXISTS idx_metric_ai_usage_month ON metric_ai_usage(user_id, feature, month)`);

  // MetricAi chat: user attachments (image paste / attach, video attach).
  // image_url stays reserved for GENERATED images (assistant messages).
  await query(`ALTER TABLE ai_messages ADD COLUMN IF NOT EXISTS attachment_url TEXT`);
  await query(`ALTER TABLE ai_messages ADD COLUMN IF NOT EXISTS attachment_type VARCHAR(20)`);

  console.log("[migrations] MetricAi limits + attachments schema applied");
}

/**
 * Customer Support desk: MetricAi -> human handoff conversations, agent chat
 * and admin in-app notifications (support alerts + MetricAi activity).
 */
async function ensureSupportSchema(): Promise<void> {
  await query(`
    CREATE TABLE IF NOT EXISTS support_conversations (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      business_id VARCHAR(255),
      user_id UUID,
      guest_name VARCHAR(255),
      guest_email VARCHAR(255),
      channel VARCHAR(30) DEFAULT 'metric_ai',   -- metric_ai | webapp_widget | website_widget | mobile
      subject VARCHAR(255),
      status VARCHAR(20) DEFAULT 'open',         -- open | pending | resolved | closed
      access_key VARCHAR(80),                    -- lets guests (website visitors) poll/reply safely
      assigned_agent_id UUID,
      last_message_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      last_message_preview TEXT,
      unread_for_agent INTEGER DEFAULT 0,
      unread_for_customer INTEGER DEFAULT 0,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await query(`CREATE INDEX IF NOT EXISTS idx_support_conv_status ON support_conversations(status, last_message_at DESC)`);
  await query(`CREATE INDEX IF NOT EXISTS idx_support_conv_user ON support_conversations(user_id)`);
  await query(`CREATE INDEX IF NOT EXISTS idx_support_conv_agent ON support_conversations(assigned_agent_id)`);
  await query(`ALTER TABLE support_conversations ADD COLUMN IF NOT EXISTS access_key VARCHAR(80)`);
  await query(`ALTER TABLE support_conversations ADD COLUMN IF NOT EXISTS assigned_agent_id UUID`);
  await query(`ALTER TABLE support_conversations ADD COLUMN IF NOT EXISTS unread_for_agent INTEGER DEFAULT 0`);
  await query(`ALTER TABLE support_conversations ADD COLUMN IF NOT EXISTS unread_for_customer INTEGER DEFAULT 0`);

  await query(`
    CREATE TABLE IF NOT EXISTS support_messages (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      conversation_id UUID NOT NULL REFERENCES support_conversations(id) ON DELETE CASCADE,
      sender_type VARCHAR(12) NOT NULL,          -- customer | agent | system | ai
      sender_id VARCHAR(255),
      sender_name VARCHAR(255),
      body TEXT NOT NULL,
      meta JSONB,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await query(`CREATE INDEX IF NOT EXISTS idx_support_msg_conv ON support_messages(conversation_id, created_at)`);

  // In-app notifications for the admin console (support inbox + MetricAi activity)
  await query(`
    CREATE TABLE IF NOT EXISTS admin_notifications (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      admin_id UUID,                             -- NULL = visible to every support agent / super admin
      type VARCHAR(40) NOT NULL,                 -- support_new_conversation | support_new_message | metric_ai_activity
      title VARCHAR(255) NOT NULL,
      body TEXT,
      conversation_id UUID,
      dedupe_key VARCHAR(120),
      is_read BOOLEAN DEFAULT FALSE,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await query(`CREATE INDEX IF NOT EXISTS idx_admin_notifications_unread ON admin_notifications(is_read, created_at DESC)`);
  await query(`ALTER TABLE admin_notifications ADD COLUMN IF NOT EXISTS dedupe_key VARCHAR(120)`);
  await query(`ALTER TABLE admin_notifications ADD COLUMN IF NOT EXISTS conversation_id UUID`);

  // Permission that gates the Support dashboard (assignable to any admin role)
  await query(`
    INSERT INTO admin_permissions (slug, name, description)
    VALUES ('support', 'Customer Support', 'Access the support inbox and chat with customers')
    ON CONFLICT (slug) DO NOTHING
  `);
}

/**
 * Announcements (admin broadcast ticker) + indexes.
 */
async function ensureAppTables(): Promise<void> {
  await query(`
    CREATE TABLE IF NOT EXISTS announcements (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      business_id VARCHAR(255) REFERENCES businesses(id) ON DELETE CASCADE,
      title VARCHAR(255),
      message TEXT NOT NULL,
      is_active BOOLEAN DEFAULT TRUE,
      created_by UUID,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await query(`ALTER TABLE announcements ADD COLUMN IF NOT EXISTS business_id VARCHAR(255) REFERENCES businesses(id) ON DELETE CASCADE`);
  await query(`ALTER TABLE announcements ADD COLUMN IF NOT EXISTS title VARCHAR(255)`);
  await query(`ALTER TABLE announcements ADD COLUMN IF NOT EXISTS is_active BOOLEAN DEFAULT TRUE`);
  await query(`ALTER TABLE announcements ADD COLUMN IF NOT EXISTS created_by UUID`);
  await query(`CREATE INDEX IF NOT EXISTS idx_announcements_active ON announcements(is_active, created_at DESC)`);

  // Device registry for push notifications (FCM tokens) + login-attempt emails
  await query(`
    CREATE TABLE IF NOT EXISTS user_devices (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL,
      business_id VARCHAR(255),
      fcm_token TEXT UNIQUE,
      platform VARCHAR(20),
      device_name VARCHAR(255),
      app_version VARCHAR(50),
      last_seen_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await query(`CREATE INDEX IF NOT EXISTS idx_user_devices_user ON user_devices(user_id)`);
  // iOS VoIP (PushKit) token — SEPARATE from fcm_token because iOS incoming
  // calls must arrive as native APNs VoIP pushes (`apns-push-type: voip`),
  // which FCM cannot carry. FULL unique index (Postgres NULLS DISTINCT default
  // keeps Android's NULL rows legal) so `ON CONFLICT (voip_token)` in
  // register-device resolves without a partial-index WHERE predicate.
  await query(`ALTER TABLE user_devices ADD COLUMN IF NOT EXISTS voip_token TEXT`);
  await query(`DROP INDEX IF EXISTS user_devices_voip_token_key`);
  await query(`CREATE UNIQUE INDEX IF NOT EXISTS user_devices_voip_token_key ON user_devices(voip_token)`);

  // Login attempt audit (feeds the always-on login attempt emails).
  // NOTE: this table also has an audit-style variant created by
  // initializeDatabase() (db.ts) with success/failure_reason instead of
  // status/device_info. Both writer shapes must always work, so include the
  // union of both variants here; db.ts additionally ALTERs the existing
  // table to the same union on every boot.
  await query(`
    CREATE TABLE IF NOT EXISTS login_attempts (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      email VARCHAR(255),
      user_id UUID,
      business_id VARCHAR(255),
      status VARCHAR(20), -- success | failed
      ip_address VARCHAR(64),
      user_agent TEXT,
      device_info JSONB,
      success BOOLEAN,
      failure_reason VARCHAR(100),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await query(`CREATE INDEX IF NOT EXISTS idx_login_attempts_email ON login_attempts(email, created_at DESC)`);
}

/**
 * Employee (user) recipient verification + international payout details.
 * NGN recipients: bank_code + account_number + account_name (existing columns).
 * USD recipients: bank_name + swift/routing + account_number + beneficiary address fields.
 */
async function ensurePayrollVerificationColumns(): Promise<void> {
  const cols: string[] = [
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS verification_status VARCHAR(20) DEFAULT 'unverified'`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS verified_account_name VARCHAR(255)`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS verified_at TIMESTAMP`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS verification_error TEXT`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS bank_name VARCHAR(255)`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS bank_country VARCHAR(5) DEFAULT 'NG'`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS swift_code VARCHAR(50)`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS routing_number VARCHAR(50)`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS beneficiary_address TEXT`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS beneficiary_city VARCHAR(120)`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS beneficiary_state VARCHAR(120)`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS beneficiary_postal_code VARCHAR(20)`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS beneficiary_country VARCHAR(5)`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS payroll_currency VARCHAR(3)`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS department VARCHAR(120)`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS job_title VARCHAR(120)`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS phone_number VARCHAR(30)`,
  ];
  for (const c of cols) {
    await query(c);
  }
  await query(`CREATE INDEX IF NOT EXISTS idx_users_verification_status ON users(verification_status)`);
  await query(`UPDATE users SET verification_status = 'unverified' WHERE verification_status IS NULL`);

  // International payouts: transfer_queue.amount holds the DESTINATION-currency
  // amount sent to the provider; debit_amount/debit_currency hold the
  // source-currency amount actually debited from the user's wallet.
  await query(`ALTER TABLE transfer_queue ADD COLUMN IF NOT EXISTS debit_amount DECIMAL(20, 2)`);
  await query(`ALTER TABLE transfer_queue ADD COLUMN IF NOT EXISTS debit_currency VARCHAR(3)`);

  // Per-business time format preference (12h / 24h) alongside timezone
  await query(`ALTER TABLE businesses ADD COLUMN IF NOT EXISTS time_format VARCHAR(5) DEFAULT '24h'`);

  // Biometric unlock credentials. The client unlocks the stored token with the
  // platform biometric API (fingerprint / Face ID); the server only ever sees
  // the long-lived biometric token (hashed at rest).
  await query(`
    CREATE TABLE IF NOT EXISTS biometric_credentials (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL,
      device_id VARCHAR(255) NOT NULL,
      token_hash VARCHAR(255) NOT NULL,
      platform VARCHAR(20),
      device_name VARCHAR(255),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      last_used_at TIMESTAMP,
      revoked_at TIMESTAMP
    )
  `);
  await query(`CREATE INDEX IF NOT EXISTS idx_biometric_user ON biometric_credentials(user_id)`);
  await query(`CREATE INDEX IF NOT EXISTS idx_biometric_token ON biometric_credentials(token_hash)`);

  // Per-user transaction history (owner directive: every user's history is
  // their own): transfer-ledger rows used to be written with business_id only
  // and user_id NULL, so any query filtering transactions by user_id silently
  // missed every transfer debit/fee/refund row. New writes carry
  // user_id = transfer_queue.initiated_by (services/transfer.ts); this
  // idempotent backfill repairs historical rows via the reference linkage
  // (<ref>, <ref>-FEE, <ref>-REFUND, <ref>-FEE-REFUND).
  await query(`
    UPDATE transactions t
    SET user_id = q.initiated_by
    FROM transfer_queue q
    WHERE t.user_id IS NULL
      AND q.initiated_by IS NOT NULL
      AND (
        t.reference = q.reference
        OR t.reference = q.reference || '-FEE'
        OR t.reference = q.reference || '-REFUND'
        OR t.reference = q.reference || '-FEE-REFUND'
      )
  `);

  // Crypto sell quotes: GET /crypto/quote persists a binding quote row and
  // POST /crypto/sell consumes it atomically (used_at claim), so the user is
  // debited EXACTLY the numbers the screen showed — never a re-computed live
  // rate that drifted between quote and sell.
  await query(`
    CREATE TABLE IF NOT EXISTS crypto_quotes (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL,
      from_asset VARCHAR(10) NOT NULL,
      settlement_amount DECIMAL(20, 2) NOT NULL,
      rate DECIMAL(20, 8) NOT NULL,
      usd_debit DECIMAL(20, 4) NOT NULL,
      fee_amount DECIMAL(20, 2) NOT NULL,
      net_amount DECIMAL(20, 2) NOT NULL,
      provider VARCHAR(30),
      expires_at TIMESTAMP NOT NULL,
      used_at TIMESTAMP,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await query(`CREATE INDEX IF NOT EXISTS idx_crypto_quotes_user ON crypto_quotes(user_id, created_at DESC)`);
}

async function ensureSystemSettingsDefaults(): Promise<void> {
  const defaults: Array<[string, string, string]> = [
    ["maintenance_mode", "off", "When 'on', user apps show a maintenance screen"],
    ["intl_transfer_markup_percent", "0", "Markup % added on top of the live FX rate for international payouts"],
    ["intl_transfer_fee_percent", "0", "Fee % charged on international payouts (goes to revenue ledger)"],
    ["intl_transfer_fee_flat", "0", "Flat fee charged on international payouts (source currency)"],
    ["active_transfer_provider", "", "Active payout provider override (empty = global payment provider)"],
  ];
  for (const [key, value, description] of defaults) {
    await query(
      `INSERT INTO system_settings (key, value, description)
       VALUES ($1, $2, $3)
       ON CONFLICT (key) DO NOTHING`,
      [key, value, description],
    );
  }
}

const PLATFORM_SUCCESS_STATES = ["successful", "success", "completed", "paid"];

/**
 * One-time (idempotent) platform-ledger reconciliation — repairs the two
 * deterministic classes of historical damage that made the startup drift
 * check report balance-vs-recorded mismatches (observed: NGN platform wallet
 * balance 4614.95 vs recorded -1568.50, diff 6183.45):
 *
 * 1. Mis-typed live rows: the Squad funding webhook and the admin settlement
 *    fix wrote the platform-side funding debit with transaction_type=
 *    'wallet_funding' instead of 'platform' (both writers now fixed). These
 *    rows sit on internal wallets and describe real pool movements — re-type.
 * 2. Backfill duplicates: the ledger backfill's exists-checks only matched
 *    bare references, so it wrote a second platform row ('*-USER-BACKFILL' /
 *    bare transfer refs) for every funding and transfer that already had a
 *    live '*-PLATFORM' row. Keep the live row, delete the backfill twin.
 *
 * Runs BEFORE the backfill so the per-row exists-checks then see clean data;
 * both statements are idempotent (second boot: 0 rows).
 */
async function reconcilePlatformLedger(): Promise<void> {
  try {
    // 1. Re-type mis-typed funding debits on internal wallets.
    const retyped = await query(
      `UPDATE transactions SET transaction_type = 'platform'
       WHERE transaction_type = 'wallet_funding'
         AND type = 'debit' AND direction = 'debit'
         AND status = 'success'
         AND wallet_id IN (SELECT id FROM wallets WHERE business_id IS NULL AND user_id IS NULL)`,
    );
    if ((retyped.rowCount || 0) > 0) {
      console.log(`[migrations] platform ledger: re-typed ${retyped.rowCount} mis-typed funding debit row(s) to 'platform'`);
    }

    // 2. Deduplicate backfill twins — prefer the live (non-backfill) row.
    const deduped = await query(
      `WITH ranked AS (
         SELECT id,
                ROW_NUMBER() OVER (
                  PARTITION BY wallet_id,
                    regexp_replace(reference, '(-PLATFORM|-USER-BACKFILL)$', '')
                  ORDER BY (description LIKE '%(backfill)%') ASC, created_at ASC, id ASC
                ) AS rn
         FROM transactions
         WHERE transaction_type = 'platform'
           AND wallet_id IN (SELECT id FROM wallets WHERE business_id IS NULL AND user_id IS NULL)
       )
       DELETE FROM transactions t USING ranked r WHERE t.id = r.id AND r.rn > 1`,
    );
    if ((deduped.rowCount || 0) > 0) {
      console.log(`[migrations] platform ledger: deleted ${deduped.rowCount} duplicate backfill row(s)`);
    }
  } catch (err: any) {
    console.error(`[migrations] platform ledger reconciliation failed [${err?.code || "UNKNOWN"}]: ${err?.message}`);
  }
}

/**
 * Backfill ledger history so the admin Platform Wallet / Revenue Wallet show
 * EVERY historical movement (previously balances moved silently).
 *
 * ALIGNED WITH THE OWNER-INVARIANT MODEL:
 *  1. Withdrawal (transfer) platform rows are written LIVE by the transfer
 *     service (initiation hold 'Platform Wallet Credit for Transfer
 *     <ref>-PLATFORM' + payout debit / failure reversal). Reconstructing hold
 *     credits for legacy transfers that never had one would create ledger
 *     rows that never touched the balance — that step is gone. Only the
 *     fee -> revenue-ledger rows are reconstructed here.
 *  2. Wallet funding -> platform ledger DEBIT (the user payout) + fee ->
 *     revenue ledger. The exists-check recognises every historical row shape
 *     (bare ref, '-PLATFORM', '-USER', '-USER-BACKFILL') so a prior backfill
 *     row is never duplicated on the next boot.
 *  3. NO balance-reconciliation rows: the previous version inserted a
 *     'Historical balance reconciliation' row with a Date.now() reference on
 *     EVERY boot while drift persisted — that spam was the top complaint in
 *     the admin ledger. Drift is checked in checkPlatformLedgerDrift(),
 *     logged, never written.
 */
async function backfillLedgerHistory(): Promise<void> {
  try {
    // ---- 1. Revenue-ledger fee rows for historical successful transfers ----
    // (Platform-side rows are written live by the transfer service: hold
    // credit at initiation + payout debit / failure reversal. Reconstructing
    // hold credits for legacy transfers without one would create rows that
    // never touched the balance, so only fees are backfilled.)
    const transfersRes = await query(
      `SELECT id, reference, amount, fee, currency, status, description, created_at
       FROM transfer_queue
       WHERE status = ANY($1)
         AND reference NOT LIKE 'BULK-%'
       ORDER BY created_at ASC`,
      [PLATFORM_SUCCESS_STATES],
    );

    // Resolve the platform (operational) wallet per currency lazily
    const platformWalletCache = new Map<string, string>();
    const getPlatformWallet = async (currency: string): Promise<string | null> => {
      const cur = currency || "NGN";
      if (platformWalletCache.has(cur)) return platformWalletCache.get(cur)!;
      const res = await query(
        `SELECT id FROM wallets WHERE business_id IS NULL AND user_id IS NULL AND currency = $1 LIMIT 1`,
        [cur],
      );
      if (res.rows.length === 0) return null;
      platformWalletCache.set(cur, res.rows[0].id);
      return res.rows[0].id;
    };

    for (const t of transfersRes.rows) {
      const fee = Number(t.fee) || 0;
      const cur = t.currency || "NGN";

      if (fee > 0) {
        const revRef = `${t.reference}-FEE`;
        const revExists = await query(
          `SELECT 1 FROM transactions WHERE reference = $1 AND transaction_type = 'fee' AND type = 'credit' AND wallet_id IS NULL LIMIT 1`,
          [revRef],
        );
        if (revExists.rows.length === 0) {
          await query(
            `INSERT INTO transactions
             (amount, currency, status, reference, type, description, transaction_type, direction, created_at)
             VALUES ($1, $2, 'success', $3, 'credit', $4, 'fee', 'credit', $5)
             ON CONFLICT (reference) DO NOTHING`,
            [fee, cur, revRef, "Transfer fee revenue (backfill)", t.created_at],
          );
        }
      }
    }

    // ---- 2. Successful wallet fundings missing their platform-side row ----
    // Owner invariant: a funding event's platform entry is ONE DEBIT of the
    // amount that landed in the user's wallet (fee -> revenue ledger). The
    // old gross-credit + user-debit reconstruction fought that model and was
    // part of the "unwanted transactions" noise.
    const fundingsRes = await query(
      `SELECT id, reference, amount, fee, currency, description, created_at, payment_provider
       FROM transactions
       WHERE transaction_type = 'wallet_funding' AND status = 'success'
       ORDER BY created_at ASC`,
    );
    for (const f of fundingsRes.rows) {
      const ref = f.reference;
      if (!ref) continue;
      const cur = f.currency || "NGN";
      const walletId = await getPlatformWallet(cur);
      const net = Number(f.amount) || 0;
      const fee = Number(f.fee) || 0;

      // Recognise EVERY historical platform-row shape for this funding so a
      // prior backfill ('-USER-BACKFILL') or live row (bare, '-PLATFORM'
      // Squad/Monnify, '-USER' virtual-account/Flutterwave) is never
      // duplicated. NOTE: without the explicit ::varchar casts Postgres
      // fails with 42P08 (inconsistent types deduced for parameter $1).
      const exists = await query(
        `SELECT 1 FROM transactions
         WHERE reference IN ($1::varchar, $1::varchar || '-PLATFORM', $1::varchar || '-USER', $1::varchar || '-USER-BACKFILL')
           AND transaction_type = 'platform'
         LIMIT 1`,
        [ref],
      );
      if (exists.rows.length > 0) continue; // live webhook path or prior backfill already recorded it

      if (walletId && net > 0) {
        await query(
          `INSERT INTO transactions
           (amount, currency, status, reference, type, description, transaction_type, wallet_id, direction, payment_provider, created_at)
           VALUES ($1, $2, 'success', $3, 'debit', $4, 'platform', $5, 'debit', $6, $7)
           ON CONFLICT (reference) DO NOTHING`,
          [net, cur, `${ref}-USER-BACKFILL`, "User Wallet Funding (backfill)", walletId, f.payment_provider || null, f.created_at],
        );
      }
      if (fee > 0) {
        await query(
          `INSERT INTO transactions
           (amount, currency, status, reference, type, description, transaction_type, direction, payment_provider, created_at)
           VALUES ($1, $2, 'success', $3, 'credit', $4, 'fee', 'credit', $5, $6)
           ON CONFLICT (reference) DO NOTHING`,
          [fee, cur, `${ref}-FEE-BACKFILL`, "Wallet funding fee revenue (backfill)", f.payment_provider || null, f.created_at],
        );
      }
    }

    console.log("[migrations] ledger backfill complete");
  } catch (err: any) {
    console.error(`[migrations] ledger backfill failed [${err?.code || "UNKNOWN"}]: ${err?.message}`);
  }
}

/**
 * Platform-ledger drift check — LOG ONLY, never write.
 * Compares every internal (operational) wallet's balance column against the
 * sum of its platform-typed successful ledger rows. All live writers
 * (creditPlatformWallet/debitPlatformWallet, webhook funding, admin
 * settlement) move balance AND ledger together, so any drift is historical
 * damage. Repairs are deliberate (scripts/repair-platform-ledger-trueup.mjs),
 * never automatic.
 * Runs unconditionally AFTER the purge so a backfill crash can never skip it.
 */
async function checkPlatformLedgerDrift(): Promise<void> {
  try {
    const internalWallets = await query(
      `SELECT id, currency, balance FROM wallets WHERE business_id IS NULL AND user_id IS NULL`,
    );
    for (const w of internalWallets.rows) {
      const sumRes = await query(
        `SELECT COALESCE(SUM(CASE WHEN type = 'credit' THEN amount ELSE -amount END), 0) AS recorded
         FROM transactions
         WHERE wallet_id = $1 AND transaction_type = 'platform' AND status = 'success'`,
        [w.id],
      );
      const recorded = Number(sumRes.rows[0]?.recorded) || 0;
      const balance = Number(w.balance) || 0;
      const diff = Math.round((balance - recorded) * 100) / 100;
      if (Math.abs(diff) >= 0.01) {
        console.warn(
          `[migrations] Platform wallet ${w.id} (${w.currency}) drift: balance=${balance} vs recorded=${recorded} (diff=${diff}) — logged only, no auto-reconciliation row written`,
        );
      }
    }
  } catch (err: any) {
    console.error(`[migrations] platform ledger drift check failed [${err?.code || "UNKNOWN"}]: ${err?.message}`);
  }
}

/**
 * PLATFORM LEDGER = mirror of the provider POOL account.
 *
 * Purges only rows from DEAD writers whose shapes no live writer produces:
 *   - fee->revenue mirror rows ("Platform Wallet Debit for Revenue" and its
 *     reversal — fees now go to the revenue ledger with wallet_id NULL),
 *   - savings-payout mirror rows,
 *   - wallet-internal inflow mirrors (bill payments, savings withdrawals,
 *     wallet-charged subscriptions),
 *   - 'Historical balance reconciliation' adjustment spam from the removed
 *     auto-reconcile that wrote a row on every boot while drift persisted.
 *
 * ⚠️ The earlier '-USER' / '-MERCHANT' / '-PLATFORM' reference patterns and
 * the 'Platform Wallet Credit for Transfer%' / 'Reversal of platform hold%'
 * description patterns were REMOVED: since the owner-invariant rework the
 * LIVE balance-coupled writers produce exactly those shapes (virtual-account
 * & Flutterwave funding debits '-USER', Squad/Monnify funding + admin
 * settlement debits '-PLATFORM', transfer hold credits and their reversals).
 * Purging them deleted real rows while their balance side-effect stayed —
 * silently re-creating drift after every funding/withdrawal.
 * Idempotent, safe on every boot.
 */
async function purgeInternalLedgerNoiseRows(): Promise<void> {
  try {
    const res = await query(
      `DELETE FROM transactions
       WHERE transaction_type = 'platform'
         AND (
              description LIKE 'Platform Wallet Debit for Revenue%'
           OR description LIKE 'Platform Wallet Credit (Revenue Reversal)%'
           OR description LIKE 'Platform Wallet Debit for Savings Payout%'
           OR description LIKE 'Historical balance reconciliation%'
           OR description IN (
                'Bill Payment Received',
                'Savings Withdrawal Received',
                'Subscription Charge Collected'
              )
         )`,
    );
    if (res.rowCount && res.rowCount > 0) {
      console.log(`[migrations] purged ${res.rowCount} internal platform-ledger noise rows (pool mirror cleanup)`);
    }
  } catch (err: any) {
    console.error(`[migrations] platform ledger purge failed [${err?.code || "UNKNOWN"}]: ${err?.message}`);
  }
}

/**
 * Calling provider architecture (LiveKit + MediaSoup):
 *  1. `provider` column on calls/meetings — the media provider a room was
 *     created with (a session never migrates providers mid-flight).
 *  2. `meeting_transcripts` — persisted caption segments (provider-agnostic;
 *     the backend relays captions over Socket.IO no matter which provider
 *     carries the audio).
 *  3. `meeting_notes` — AI summary / key points / decisions / action items.
 * Everything idempotent, safe on every boot.
 */
async function ensureCallingSchema(): Promise<void> {
  await query(`ALTER TABLE calls ADD COLUMN IF NOT EXISTS provider VARCHAR(20)`);
  await query(`ALTER TABLE meetings ADD COLUMN IF NOT EXISTS provider VARCHAR(20)`);

  await query(`
    CREATE TABLE IF NOT EXISTS meeting_transcripts (
      id UUID PRIMARY KEY,
      meeting_id UUID NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
      speaker_id VARCHAR(200),
      speaker_name VARCHAR(120),
      text TEXT NOT NULL,
      language VARCHAR(20),
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await query(`CREATE INDEX IF NOT EXISTS idx_meeting_transcripts_meeting ON meeting_transcripts(meeting_id, created_at)`);

  await query(`
    CREATE TABLE IF NOT EXISTS meeting_notes (
      id UUID PRIMARY KEY,
      meeting_id UUID NOT NULL UNIQUE REFERENCES meetings(id) ON DELETE CASCADE,
      summary TEXT,
      key_points JSONB DEFAULT '[]'::jsonb,
      decisions JSONB DEFAULT '[]'::jsonb,
      action_items JSONB DEFAULT '[]'::jsonb,
      important_timestamps JSONB DEFAULT '[]'::jsonb,
      model VARCHAR(100),
      generated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // Server-side (Egress) recording columns on the shared recordings table.
  await query(`ALTER TABLE recordings ADD COLUMN IF NOT EXISTS egress_id TEXT`);
  await query(`ALTER TABLE recordings ADD COLUMN IF NOT EXISTS provider VARCHAR(20)`);
  await query(`CREATE INDEX IF NOT EXISTS idx_recordings_egress ON recordings(egress_id) WHERE egress_id IS NOT NULL`);

  // Default for the admin-selected calling provider (LiveKit is the default;
  // the factory also falls back to it when the setting is absent).
  await query(`
    INSERT INTO system_settings (key, value, description)
    VALUES ('calling_provider', 'livekit', 'Globally active calling provider for calls & meetings (managed by platform admins)')
    ON CONFLICT (key) DO NOTHING
  `);

  console.log("[migrations] calling provider schema applied");
}

/**
 * Chat social features (WhatsApp-style UX):
 *  1. chat_messages — edits (edited_at), delete-for-me/everyone tombstones
 *     (deleted_for / deleted_for_everyone) and replies (reply_to_id).
 *  2. chat_participants.role — 'admin' | 'member'; group creators become admins.
 *  3. users.last_seen_at (+ presence_status) — online/offline + "last seen" chips.
 *  4. user_blocks — block contact enforcement for direct conversations.
 *  5. web_push_subscriptions — Web Push (VAPID) endpoints for browsers.
 * Everything idempotent, safe on every boot.
 */
async function ensureChatCallUxSchema(): Promise<void> {
  // --- chat_messages: edit / delete / reply ---
  await query(`ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS edited_at TIMESTAMPTZ`);
  await query(`ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS deleted_for_everyone BOOLEAN DEFAULT FALSE`);
  await query(`ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS deleted_for UUID[] NOT NULL DEFAULT '{}'`);
  await query(`ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS reply_to_id UUID REFERENCES chat_messages(id) ON DELETE SET NULL`);
  await query(`CREATE INDEX IF NOT EXISTS idx_chat_messages_reply_to ON chat_messages(reply_to_id)`);
  // Forwarding: WhatsApp-style "Forwarded" label on messages copied into
  // another conversation via the multi-select forward flow.
  await query(`ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS forwarded BOOLEAN DEFAULT FALSE`);

  // --- chat_participants: role ('admin' | 'member') ---
  await query(`ALTER TABLE chat_participants ADD COLUMN IF NOT EXISTS role VARCHAR(20) NOT NULL DEFAULT 'member'`);
  // "Delete chat" for direct conversations: a per-participant HIDE flag.
  // Hiding is per-viewer — the other participant keeps the chat; a new
  // incoming message un-hides it (WhatsApp behaviour).
  await query(`ALTER TABLE chat_participants ADD COLUMN IF NOT EXISTS hidden_at TIMESTAMPTZ`);
  // One-time backfill (idempotent by construction): the creator of a GROUP
  // conversation is its admin. Direct conversations keep everyone as 'member'.
  await query(
    `UPDATE chat_participants cp
     SET role = 'admin'
     FROM chat_conversations cc
     WHERE cp.conversation_id = cc.id
       AND cc.type <> 'direct'
       AND cc.created_by = cp.user_id
       AND cp.role <> 'admin'`,
  );

  // --- users: last seen + presence (chat list chips, WhatsApp-style) ---
  await query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMPTZ`);
  await query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS presence_status VARCHAR(20) DEFAULT 'offline'`);

  // --- user_blocks: contact blocking for direct conversations ---
  // NOTE: business_id intentionally mirrors the rest of the schema
  // (VARCHAR(255) referencing businesses.id) instead of UUID — every existing
  // table stores business ids that way.
  await query(`
    CREATE TABLE IF NOT EXISTS user_blocks (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      business_id VARCHAR(255) NOT NULL,
      blocker_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      blocked_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE(blocker_id, blocked_id)
    )
  `);
  await query(`CREATE INDEX IF NOT EXISTS idx_user_blocks_blocker ON user_blocks(blocker_id)`);
  await query(`CREATE INDEX IF NOT EXISTS idx_user_blocks_blocked ON user_blocks(blocked_id)`);

  // --- web_push_subscriptions: browser Web Push (VAPID) endpoints ---
  await query(`
    CREATE TABLE IF NOT EXISTS web_push_subscriptions (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      endpoint TEXT UNIQUE NOT NULL,
      p256dh_key TEXT NOT NULL,
      auth_key TEXT NOT NULL,
      user_agent TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);
  await query(`CREATE INDEX IF NOT EXISTS idx_web_push_subscriptions_user ON web_push_subscriptions(user_id)`);

  console.log("[migrations] chat social features schema applied");
}

/**
 * Web Push (VAPID) keys: prefer env (VAPID_PUBLIC_KEY/VAPID_PRIVATE_KEY),
 * fall back to system_settings, otherwise generate once and persist so
 * restarts keep the same keys (subscriptions are bound to the public key).
 * Non-fatal: Web Push is an enhancement, never a boot blocker.
 */
async function ensureVapidKeys(): Promise<void> {
  try {
    const { ensureVapidKeys: bootstrap } = await import("./services/webPush");
    await bootstrap();
  } catch (err: any) {
    console.error(`[migrations] VAPID key bootstrap skipped: ${err?.message || err}`);
  }
}

/**
 * Google-style meeting scheduling schema:
 *  1. meetings.recurrence_rule        — JSON string describing the series
 *                                        { frequency, interval, customDays?, endDate?, count? }
 *  2. meetings.recurrence_parent_id   — links each occurrence to the series head
 *  3. meetings.occurrence_index       — 0 for the series head
 *  4. meeting_guests                  — external (non-team) participants by email
 *  5. meeting_reminders.remind_at     — absolute timestamp the per-minute cron
 *                                       fires on (push + email reminder)
 */
async function ensureMeetingSchedulingSchema(): Promise<void> {
  await query(`ALTER TABLE meetings ADD COLUMN IF NOT EXISTS recurrence_rule TEXT`);
  await query(`ALTER TABLE meetings ADD COLUMN IF NOT EXISTS recurrence_parent_id UUID`);
  await query(`ALTER TABLE meetings ADD COLUMN IF NOT EXISTS occurrence_index INTEGER`);

  await query(`
    CREATE TABLE IF NOT EXISTS meeting_guests (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      meeting_id UUID NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
      email TEXT NOT NULL,
      name TEXT,
      status TEXT DEFAULT 'invited',
      created_at TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE(meeting_id, email)
    )
  `);
  await query(`CREATE INDEX IF NOT EXISTS idx_meeting_guests_meeting ON meeting_guests(meeting_id)`);

  // Absolute fire time for the reminder cron (the legacy `minutes` column is
  // kept for compatibility — remind_at is authoritative).
  await query(`ALTER TABLE meeting_reminders ADD COLUMN IF NOT EXISTS remind_at TIMESTAMPTZ`);
  await query(`CREATE INDEX IF NOT EXISTS idx_meeting_reminders_due ON meeting_reminders (remind_at) WHERE sent = FALSE`);

  console.log("[migrations] meeting scheduling schema applied");
}

/**
 * Plan pricing / limits ladder (admin-adjustable afterwards).
 *
 * The legacy seeds priced plans in USD (Free 0 / Starter 29 / Pro 99) while the
 * subscription charge flow defaults to NGN — meaning every NGN purchase went
 * through a fragile external FX lookup that silently charged the raw USD number
 * in kobo whenever it failed (a "₦29 Pro plan"). This migration moves the
 * seeded tiers to explicit NGN pricing with a coherent limits ladder across
 * every plan-gated surface (team, RTC, MetricAi, Payment Links, Invoices).
 *
 * Idempotent: each UPDATE only matches the legacy USD seed values, so rows an
 * admin has already re-priced are never clobbered on reboot.
 *
 * OPT-IN: this ladder rewrites price, currency, descriptions, feature lists,
 * meeting limits and MetricAi allowances in one sweep. An admin configuring
 * plans via /admin/pricing that keeps the seed price (e.g. USD 29/99) would
 * still match the guards and get overwritten — so the ladder only runs when
 * explicitly requested with APPLY_PLAN_PRICING_LADDER=true. It has never run
 * in production (it 42703-crashed every boot before the ordering fix), and
 * the live plans were configured via the admin panel afterwards.
 */
async function ensurePlanPricingLadder(): Promise<void> {
  if (process.env.APPLY_PLAN_PRICING_LADDER !== "true") {
    console.log("[migrations] plan pricing ladder skipped (opt-in: set APPLY_PLAN_PRICING_LADDER=true to apply)");
    return;
  }
  // ---------- Free Trial ----------
  await query(`
    UPDATE pricing_plans SET
      currency = 'NGN',
      discount = 0,
      description = 'Everything you need to try Metricorex — personal or business.',
      max_team_members = 5,
      max_meeting_duration = 40,
      max_participants = 8,
      max_recording_duration = 0,
      max_recording_storage = 100,
      recording_enabled = FALSE,
      waiting_room_enabled = FALSE,
      breakout_rooms_enabled = FALSE,
      virtual_backgrounds = FALSE,
      live_captions = FALSE,
      metric_ai_chat_daily = 20,
      metric_ai_chat_monthly = 200,
      metric_ai_image_daily = 3,
      metric_ai_image_monthly = 20,
      metric_ai_video_daily = 0,
      metric_ai_video_monthly = 0,
      payment_links_enabled = TRUE,
      max_payment_links = 1,
      payment_link_fee_discount_percent = 0,
      ai_credit_discount_percent = 0,
      invoices_enabled = TRUE,
      max_invoices_per_month = 3,
      invoice_fee_discount_percent = 0,
      features = '["Up to 5 team members", "Tasks, backlog & ideas", "40-min meetings, 8 participants", "MetricAi: 200 chats + 20 images / month", "1 payment link", "3 invoices per month", "Standard collection fees"]'::jsonb
    WHERE name = 'Free Trial' AND price = 0 AND (currency = 'USD' OR currency IS NULL)
  `);

  // ---------- Starter ----------
  await query(`
    UPDATE pricing_plans SET
      currency = 'NGN',
      price = 9900,
      discount = 0,
      description = 'For small teams getting paid and staying organised.',
      max_team_members = 15,
      max_meeting_duration = 120,
      max_participants = 25,
      max_recording_duration = 60,
      max_recording_storage = 2048,
      recording_enabled = TRUE,
      waiting_room_enabled = TRUE,
      breakout_rooms_enabled = FALSE,
      virtual_backgrounds = FALSE,
      live_captions = FALSE,
      metric_ai_chat_daily = 60,
      metric_ai_chat_monthly = 800,
      metric_ai_image_daily = 10,
      metric_ai_image_monthly = 80,
      metric_ai_video_daily = 1,
      metric_ai_video_monthly = 8,
      payment_links_enabled = TRUE,
      max_payment_links = 5,
      payment_link_fee_discount_percent = 0,
      ai_credit_discount_percent = 5,
      invoices_enabled = TRUE,
      max_invoices_per_month = 15,
      invoice_fee_discount_percent = 10,
      features = '["Up to 15 team members", "2-hour meetings, 25 participants, recording", "MetricAi: 800 chats + 80 images / month", "5 payment links", "15 invoices per month", "10% off invoice settlement fees", "5% off MetricAi credit packs", "Email support"]'::jsonb
    WHERE name = 'Starter' AND price = 29 AND (currency = 'USD' OR currency IS NULL)
  `);

  // ---------- Pro ----------
  await query(`
    UPDATE pricing_plans SET
      currency = 'NGN',
      price = 29900,
      discount = 0,
      description = 'Everything Metricorex offers — unlimited team, best fees.',
      max_team_members = 999999,
      max_meeting_duration = 999999,
      max_participants = 200,
      max_recording_duration = 240,
      max_recording_storage = 10240,
      recording_enabled = TRUE,
      waiting_room_enabled = TRUE,
      breakout_rooms_enabled = TRUE,
      virtual_backgrounds = TRUE,
      live_captions = TRUE,
      metric_ai_chat_daily = 200,
      metric_ai_chat_monthly = 3000,
      metric_ai_image_daily = 15,
      metric_ai_image_monthly = 150,
      metric_ai_video_daily = 5,
      metric_ai_video_monthly = 30,
      payment_links_enabled = TRUE,
      max_payment_links = 999999,
      payment_link_fee_discount_percent = 25,
      ai_credit_discount_percent = 10,
      invoices_enabled = TRUE,
      max_invoices_per_month = 999999,
      invoice_fee_discount_percent = 25,
      features = '["Unlimited team members", "Unlimited meeting duration, 200 participants", "Recording, breakout rooms, virtual backgrounds, live captions", "MetricAi: 3000 chats + 150 images + 30 videos / month", "Unlimited payment links", "Unlimited invoices", "25% off payment link & invoice settlement fees", "10% off MetricAi credit packs", "Priority support"]'::jsonb
    WHERE name = 'Pro' AND price = 99 AND (currency = 'USD' OR currency IS NULL)
  `);

  console.log("[migrations] plan pricing/limits ladder applied");
}

/**
 * Smart Invoices — the third revenue feature.
 *
 * Businesses create itemised invoices (line items, tax, due date) and share a
 * public checkout page with their clients. When a client pays through the
 * active payment provider the webhook settles the invoice: the business wallet
 * is credited net of an invoice settlement fee (fee_configurations 'invoice' —
 * 1% capped ₦2,500 by default, reduced by the plan-level
 * invoice_fee_discount_percent) which lands in the platform revenue wallet.
 *
 * Plan configuration (pricing_plans, admin-editable via /admin/pricing):
 *   - invoices_enabled             (feature toggle)
 *   - max_invoices_per_month       (NULL/999999+ = unlimited)
 *   - invoice_fee_discount_percent
 */
async function ensureInvoicesSchema(): Promise<void> {
  await query(`
    CREATE TABLE IF NOT EXISTS invoices (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      business_id VARCHAR(255) NOT NULL,
      created_by UUID,
      invoice_number VARCHAR(40) UNIQUE NOT NULL,
      client_name VARCHAR(255) NOT NULL,
      client_email VARCHAR(255) NOT NULL,
      client_phone VARCHAR(50),
      currency VARCHAR(3) DEFAULT 'NGN',
      status VARCHAR(20) DEFAULT 'pending', -- draft | pending | paid | cancelled (overdue computed on read)
      due_date DATE,
      notes TEXT,
      tax_percent DECIMAL(5,2) DEFAULT 0,
      subtotal DECIMAL(12,2) NOT NULL DEFAULT 0,
      tax_amount DECIMAL(12,2) NOT NULL DEFAULT 0,
      total DECIMAL(12,2) NOT NULL DEFAULT 0,
      amount_paid DECIMAL(12,2) NOT NULL DEFAULT 0,
      views INTEGER DEFAULT 0,
      paid_at TIMESTAMP,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await query(`CREATE INDEX IF NOT EXISTS idx_invoices_business ON invoices(business_id)`);
  await query(`CREATE INDEX IF NOT EXISTS idx_invoices_status ON invoices(status)`);

  await query(`
    CREATE TABLE IF NOT EXISTS invoice_items (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      invoice_id UUID NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
      description TEXT NOT NULL,
      quantity DECIMAL(12,2) NOT NULL DEFAULT 1,
      unit_price DECIMAL(12,2) NOT NULL DEFAULT 0,
      amount DECIMAL(12,2) NOT NULL DEFAULT 0,
      position INTEGER DEFAULT 0
    )
  `);
  await query(`CREATE INDEX IF NOT EXISTS idx_invoice_items_invoice ON invoice_items(invoice_id)`);

  await query(`
    CREATE TABLE IF NOT EXISTS invoice_payments (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      invoice_id UUID NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
      business_id VARCHAR(255) NOT NULL,
      transaction_reference VARCHAR(255) UNIQUE NOT NULL,
      payer_name VARCHAR(255),
      payer_email VARCHAR(255),
      amount DECIMAL(12,2) NOT NULL,
      fee DECIMAL(12,2) DEFAULT 0,
      net_amount DECIMAL(12,2) NOT NULL,
      currency VARCHAR(3) DEFAULT 'NGN',
      status VARCHAR(20) DEFAULT 'pending',
      payment_provider VARCHAR(30),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await query(`CREATE INDEX IF NOT EXISTS idx_invoice_payments_invoice ON invoice_payments(invoice_id)`);

  // Plan configuration knobs for Smart Invoices
  await query(`ALTER TABLE pricing_plans ADD COLUMN IF NOT EXISTS invoices_enabled BOOLEAN DEFAULT TRUE`);
  await query(`ALTER TABLE pricing_plans ADD COLUMN IF NOT EXISTS max_invoices_per_month INTEGER DEFAULT 10`);
  await query(`ALTER TABLE pricing_plans ADD COLUMN IF NOT EXISTS invoice_fee_discount_percent DECIMAL(5,2) DEFAULT 0`);

  // Invoice settlement fee (percentage with cap), mirroring payment_link.
  // Idempotent: only inserted when the fee type does not exist yet.
  await query(`
    INSERT INTO fee_configurations (name, fee_type, config_type, config, currency)
    SELECT 'Invoice Settlement Fee', 'invoice', 'percentage_cap',
           '{"percentage": 1.0, "cap": 2500}'::jsonb, 'NGN'
    WHERE NOT EXISTS (SELECT 1 FROM fee_configurations WHERE fee_type = 'invoice')
  `);

  console.log("[migrations] Smart Invoices schema applied");
}

/**
 * Storefront ("Metroflow Store") — a BUSINESS revenue feature.
 *
 * Businesses list products/services in a shareable storefront (public page
 * /store/:publicId). Customers place orders and pay through the active
 * payment provider's hosted checkout; the webhook credits the business
 * wallet minus an order fee (fee_configurations 'store_order' — 2.5% capped
 * ₦2,500 by default, reduced by the plan-level store_fee_discount_percent).
 * The fee lands in the platform revenue wallet via creditRevenueWallet and
 * every settlement is double-entered through the platform ledger.
 *
 * Plan configuration (pricing_plans, admin-editable via /admin/pricing):
 *   - store_enabled              (feature toggle)
 *   - max_store_products         (NULL/999999+ = unlimited)
 *   - store_fee_discount_percent
 */
async function ensureStoreSchema(): Promise<void> {
  await query(`
    CREATE TABLE IF NOT EXISTS store_products (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      business_id VARCHAR(255) NOT NULL,
      created_by UUID,
      name VARCHAR(160) NOT NULL,
      description TEXT,
      price DECIMAL(15,2) NOT NULL,
      currency VARCHAR(3) DEFAULT 'NGN',
      stock INTEGER,
      image_url TEXT,
      status VARCHAR(20) DEFAULT 'active', -- active | paused | draft
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await query(`CREATE INDEX IF NOT EXISTS idx_store_products_business ON store_products(business_id)`);
  await query(`CREATE INDEX IF NOT EXISTS idx_store_products_status ON store_products(business_id, status)`);

  await query(`
    CREATE TABLE IF NOT EXISTS store_orders (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      business_id VARCHAR(255) NOT NULL,
      order_number VARCHAR(40) UNIQUE NOT NULL,
      checkout_reference VARCHAR(255) UNIQUE NOT NULL,
      customer_name VARCHAR(160) NOT NULL,
      customer_email VARCHAR(200),
      customer_phone VARCHAR(50),
      subtotal DECIMAL(15,2) NOT NULL DEFAULT 0,
      fee DECIMAL(15,2) NOT NULL DEFAULT 0,
      net_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
      total DECIMAL(15,2) NOT NULL DEFAULT 0,
      currency VARCHAR(3) DEFAULT 'NGN',
      status VARCHAR(20) DEFAULT 'pending', -- pending | paid | fulfilled | cancelled | failed
      payment_provider VARCHAR(40),
      note TEXT,
      paid_at TIMESTAMP,
      fulfilled_at TIMESTAMP,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await query(`CREATE INDEX IF NOT EXISTS idx_store_orders_business ON store_orders(business_id)`);
  await query(`CREATE INDEX IF NOT EXISTS idx_store_orders_status ON store_orders(status)`);

  await query(`
    CREATE TABLE IF NOT EXISTS store_order_items (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      order_id UUID NOT NULL REFERENCES store_orders(id) ON DELETE CASCADE,
      product_id UUID,
      product_name VARCHAR(160) NOT NULL,
      quantity INTEGER NOT NULL DEFAULT 1,
      unit_price DECIMAL(15,2) NOT NULL,
      amount DECIMAL(15,2) NOT NULL
    )
  `);
  await query(`CREATE INDEX IF NOT EXISTS idx_store_order_items_order ON store_order_items(order_id)`);

  // Plan configuration knobs for the Storefront
  await query(`ALTER TABLE pricing_plans ADD COLUMN IF NOT EXISTS store_enabled BOOLEAN DEFAULT TRUE`);
  await query(`ALTER TABLE pricing_plans ADD COLUMN IF NOT EXISTS max_store_products INTEGER DEFAULT 5`);
  await query(`ALTER TABLE pricing_plans ADD COLUMN IF NOT EXISTS store_fee_discount_percent DECIMAL(5,2) DEFAULT 0`);

  // Storefront order fee: 2.5% capped ₦2,500 (idempotent seed).
  await query(`
    INSERT INTO fee_configurations (name, fee_type, config_type, config, currency)
    SELECT 'Storefront Order Fee', 'store_order', 'percentage_cap',
           '{"percentage": 2.5, "cap": 2500}'::jsonb, 'NGN'
    WHERE NOT EXISTS (SELECT 1 FROM fee_configurations WHERE fee_type = 'store_order')
  `);

  console.log("[Migrations] Storefront schema applied");
}

/**
 * Recurring Billing (Customer Subscriptions) — a BUSINESS revenue feature.
 *
 * Businesses create subscription plans (daily / weekly / monthly) and share
 * a public subscribe link. Subscribers either auto-pay from their Metroflow
 * wallet (when the subscriber email maps to a platform user, mandate style —
 * charged by the 5-minute cron engine) or pay each cycle through the hosted
 * checkout link emailed to them. Every successful charge credits the
 * merchant wallet minus a platform fee (fee_configurations 'subscription' —
 * 2% capped ₦2,000 by default, reduced by the plan-level
 * subscription_fee_discount_percent) which lands in the platform revenue
 * wallet via creditRevenueWallet.
 *
 * Plan configuration (pricing_plans, admin-editable via /admin/pricing):
 *   - recurring_enabled                   (feature toggle)
 *   - max_subscription_plans              (NULL/999999+ = unlimited)
 *   - subscription_fee_discount_percent
 */
async function ensureRecurringBillingSchema(): Promise<void> {
  await query(`
    CREATE TABLE IF NOT EXISTS customer_subscription_plans (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      business_id VARCHAR(255) NOT NULL,
      created_by UUID,
      name VARCHAR(160) NOT NULL,
      description TEXT,
      amount DECIMAL(15,2) NOT NULL,
      currency VARCHAR(3) DEFAULT 'NGN',
      interval VARCHAR(20) NOT NULL DEFAULT 'monthly', -- daily | weekly | monthly
      status VARCHAR(20) DEFAULT 'active',             -- active | paused
      public_id UUID UNIQUE NOT NULL DEFAULT gen_random_uuid(),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await query(`CREATE INDEX IF NOT EXISTS idx_csub_plans_business ON customer_subscription_plans(business_id)`);

  await query(`
    CREATE TABLE IF NOT EXISTS customer_subscribers (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      business_id VARCHAR(255) NOT NULL,
      plan_id UUID NOT NULL REFERENCES customer_subscription_plans(id) ON DELETE CASCADE,
      customer_user_id UUID,
      wallet_id UUID,
      customer_name VARCHAR(160) NOT NULL,
      customer_email VARCHAR(200) NOT NULL,
      customer_phone VARCHAR(50),
      status VARCHAR(20) DEFAULT 'active', -- active | past_due | cancelled
      consecutive_failures INTEGER NOT NULL DEFAULT 0,
      next_charge_date DATE,
      last_charged_at TIMESTAMP,
      last_charge_reference VARCHAR(255),
      unsubscribe_token UUID UNIQUE NOT NULL DEFAULT gen_random_uuid(),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await query(`CREATE INDEX IF NOT EXISTS idx_csub_subscribers_business ON customer_subscribers(business_id)`);
  await query(`CREATE INDEX IF NOT EXISTS idx_csub_subscribers_plan ON customer_subscribers(plan_id)`);
  await query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_csub_subscribers_plan_email ON customer_subscribers(plan_id, customer_email)`);
  await query(`CREATE INDEX IF NOT EXISTS idx_csub_subscribers_due ON customer_subscribers(next_charge_date) WHERE status = 'active'`);

  await query(`
    CREATE TABLE IF NOT EXISTS subscription_charges (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      business_id VARCHAR(255) NOT NULL,
      subscriber_id UUID NOT NULL REFERENCES customer_subscribers(id) ON DELETE CASCADE,
      plan_id UUID NOT NULL,
      reference VARCHAR(255) UNIQUE NOT NULL,
      amount DECIMAL(15,2) NOT NULL,
      fee DECIMAL(15,2) NOT NULL DEFAULT 0,
      net_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
      currency VARCHAR(3) DEFAULT 'NGN',
      charge_path VARCHAR(20) NOT NULL DEFAULT 'checkout', -- wallet | checkout
      status VARCHAR(20) DEFAULT 'pending',                -- pending | awaiting_payment | success | failed
      period_start DATE,
      period_end DATE,
      failure_reason TEXT,
      paid_at TIMESTAMP,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await query(`CREATE INDEX IF NOT EXISTS idx_sub_charges_subscriber ON subscription_charges(subscriber_id)`);
  await query(`CREATE INDEX IF NOT EXISTS idx_sub_charges_business ON subscription_charges(business_id)`);

  // Plan configuration knobs for Recurring Billing
  await query(`ALTER TABLE pricing_plans ADD COLUMN IF NOT EXISTS recurring_enabled BOOLEAN DEFAULT TRUE`);
  await query(`ALTER TABLE pricing_plans ADD COLUMN IF NOT EXISTS max_subscription_plans INTEGER DEFAULT 2`);
  await query(`ALTER TABLE pricing_plans ADD COLUMN IF NOT EXISTS subscription_fee_discount_percent DECIMAL(5,2) DEFAULT 0`);

  // Subscription charge fee: 2% capped ₦2,000 (idempotent seed).
  await query(`
    INSERT INTO fee_configurations (name, fee_type, config_type, config, currency)
    SELECT 'Subscription Charge Fee', 'subscription', 'percentage_cap',
           '{"percentage": 2.0, "cap": 2000}'::jsonb, 'NGN'
    WHERE NOT EXISTS (SELECT 1 FROM fee_configurations WHERE fee_type = 'subscription')
  `);

  console.log("[Migrations] Recurring Billing schema applied");
}

/**
 * Business revenue knob ladder — seeds the Storefront / Recurring Billing
 * knobs per plan and refreshes each plan's feature list:
 *   1. strips the Personal-app bullets (bill payments / savings vaults) —
 *      those features moved out of the business app into the dormant
 *      personal feature folder (server/features/personal);
 *   2. appends the Storefront + Recurring Billing bullets exactly once.
 * Knob UPDATEs are gated on the columns still being at their freshly-added
 * defaults so an admin's later re-pricing is never clobbered.
 */
async function ensureBusinessRevenueLadder(): Promise<void> {
  // ---------- Knobs (gated on untouched defaults) ----------
  await query(`
    UPDATE pricing_plans SET
      store_enabled = TRUE,
      max_store_products = 3,
      store_fee_discount_percent = 0,
      recurring_enabled = TRUE,
      max_subscription_plans = 1,
      subscription_fee_discount_percent = 0
    WHERE name = 'Free Trial' AND (max_store_products IS NULL OR max_store_products = 5)
      AND (max_subscription_plans IS NULL OR max_subscription_plans = 2)
  `);
  await query(`
    UPDATE pricing_plans SET
      store_enabled = TRUE,
      max_store_products = 15,
      store_fee_discount_percent = 10,
      recurring_enabled = TRUE,
      max_subscription_plans = 10,
      subscription_fee_discount_percent = 10
    WHERE name = 'Starter' AND (max_store_products IS NULL OR max_store_products = 5)
      AND (max_subscription_plans IS NULL OR max_subscription_plans = 10)
  `);
  await query(`
    UPDATE pricing_plans SET
      store_enabled = TRUE,
      max_store_products = 999999,
      store_fee_discount_percent = 25,
      recurring_enabled = TRUE,
      max_subscription_plans = 999999,
      subscription_fee_discount_percent = 25
    WHERE name = 'Pro' AND (max_store_products IS NULL OR max_store_products = 5)
      AND (max_subscription_plans IS NULL OR max_subscription_plans = 999999)
  `);

  // ---------- Feature bullets (strip personal, append business once) ----------
  try {
    const plans = await query(`SELECT id, name, max_store_products, max_subscription_plans, features FROM pricing_plans`);
    for (const plan of plans.rows) {
      const features: string[] = Array.isArray(plan.features) ? plan.features : [];
      const next = features.filter(
        (f: string) => !/bill payment/i.test(f) && !/savings vault/i.test(f)
      );
      const hasStore = next.some((f: string) => /storefront/i.test(f));
      const hasRecurring = next.some((f: string) => /recurring billing/i.test(f));
      if (hasStore && hasRecurring) {
        if (next.length !== features.length) {
          await query(`UPDATE pricing_plans SET features = $2::jsonb WHERE id = $1`, [plan.id, JSON.stringify(next)]);
        }
        continue;
      }

      const fmt = (n: any, noun: string) =>
        n == null || Number(n) >= 999999 ? `Unlimited ${noun}` : `${Number(n)} ${noun}${Number(n) === 1 ? "" : "s"}`;
      if (!hasStore) next.push(`${fmt(plan.max_store_products, "storefront product")} with hosted checkout`);
      if (!hasRecurring) next.push(`${fmt(plan.max_subscription_plans, "recurring billing plan")} on any interval`);
      await query(`UPDATE pricing_plans SET features = $2::jsonb WHERE id = $1`, [plan.id, JSON.stringify(next)]);
    }
  } catch (err) {
    console.error("[Migrations] business revenue feature-bullet refresh failed:", err);
  }

  console.log("[Migrations] business revenue knob ladder applied");
}

/**
 * Business revenue knob ladder V2 — a rebalanced, revenue-driven ladder for
 * the Storefront / Recurring Billing knobs plus softer fee caps.
 *
 * Why: the V1 ladder was written defensively small (Free Trial 3 products /
 * 1 subscription plan, Starter 15/10 at 10% fee discounts). The approved
 * monetisation ladder widens the funnel and makes the paid step-ups
 * unmistakable:
 *
 *   Plan         max_store_products  max_subscription_plans  fee discounts
 *   Free Trial    3  -> 5             1  -> 2                 0%
 *   Starter      15  -> 25           10 -> 25                10% -> 15%
 *   Pro          unlimited           unlimited               25% -> 35%
 *
 * Fee caps (fee_configurations, platform-wide):
 *   store_order  2.5% cap ₦2,500 -> 2.5% cap ₦2,000  (competitive with the
 *                ₦2,000 local cap tier used by NGN PSPs for large baskets)
 *   subscription 2.0% cap ₦2,000 -> 2.0% cap ₦1,500  (recurring volume play —
 *                keeps per-charge fees predictable for merchants)
 *
 * Every UPDATE is gated on the exact V1 value so an admin's later re-pricing
 * (via /admin/pricing) is never clobbered on reboot. The plan feature
 * bullets for both surfaces are regenerated to match the new numbers.
 */
async function ensureBusinessRevenueLadderV2(): Promise<void> {
  // ---------- Fee caps (gated on the V1 configs) ----------
  await query(`
    UPDATE fee_configurations
    SET config = '{"percentage": 2.5, "cap": 2000}'::jsonb, updated_at = CURRENT_TIMESTAMP
    WHERE fee_type = 'store_order'
      AND config_type = 'percentage_cap'
      AND config->>'percentage' = '2.5'
      AND config->>'cap' = '2500'
  `);
  await query(`
    UPDATE fee_configurations
    SET config = '{"percentage": 2.0, "cap": 1500}'::jsonb, updated_at = CURRENT_TIMESTAMP
    WHERE fee_type = 'subscription'
      AND config_type = 'percentage_cap'
      AND (config->>'percentage' = '2' OR config->>'percentage' = '2.0')
      AND config->>'cap' = '2000'
  `);

  // ---------- Knobs (gated on the V1 ladder) ----------
  await query(`
    UPDATE pricing_plans SET
      max_store_products = 5,
      store_fee_discount_percent = 0,
      max_subscription_plans = 2,
      subscription_fee_discount_percent = 0
    WHERE name = 'Free Trial'
      AND max_store_products = 3 AND max_subscription_plans = 1
      AND store_fee_discount_percent = 0 AND subscription_fee_discount_percent = 0
  `);
  await query(`
    UPDATE pricing_plans SET
      max_store_products = 25,
      store_fee_discount_percent = 15,
      max_subscription_plans = 25,
      subscription_fee_discount_percent = 15
    WHERE name = 'Starter'
      AND max_store_products = 15 AND max_subscription_plans = 10
      AND store_fee_discount_percent = 10 AND subscription_fee_discount_percent = 10
  `);
  await query(`
    UPDATE pricing_plans SET
      max_store_products = 999999,
      store_fee_discount_percent = 35,
      max_subscription_plans = 999999,
      subscription_fee_discount_percent = 35
    WHERE name = 'Pro'
      AND max_store_products = 999999 AND max_subscription_plans = 999999
      AND store_fee_discount_percent = 25 AND subscription_fee_discount_percent = 25
  `);

  // ---------- Feature bullets (regenerate store/recurring once) ----------
  try {
    const plans = await query(`SELECT id, name, max_store_products, max_subscription_plans, store_fee_discount_percent, subscription_fee_discount_percent, features FROM pricing_plans`);
    for (const plan of plans.rows) {
      const features: string[] = Array.isArray(plan.features) ? plan.features : [];
      const others = features.filter(
        (f: string) => !/storefront/i.test(f) && !/recurring billing/i.test(f)
      );
      const fmt = (n: any, noun: string) =>
        n == null || Number(n) >= 999999 ? `Unlimited ${noun}` : `${Number(n)} ${noun}${Number(n) === 1 ? "" : "s"}`;
      const storeDiscount = Number(plan.store_fee_discount_percent) || 0;
      const subDiscount = Number(plan.subscription_fee_discount_percent) || 0;
      const next = [
        ...others,
        `${fmt(plan.max_store_products, "storefront product")} with hosted checkout` +
          (storeDiscount > 0 ? ` · ${storeDiscount}% off order fees` : ""),
        `${fmt(plan.max_subscription_plans, "recurring billing plan")} on any interval` +
          (subDiscount > 0 ? ` · ${subDiscount}% off subscription fees` : ""),
      ];
      if (JSON.stringify(next) !== JSON.stringify(features)) {
        await query(`UPDATE pricing_plans SET features = $2::jsonb WHERE id = $1`, [plan.id, JSON.stringify(next)]);
      }
    }
  } catch (err) {
    console.error("[Migrations] business revenue V2 feature-bullet refresh failed:", err);
  }

  console.log("[Migrations] business revenue knob ladder V2 applied");
}

/**
 * Business-team Roles & Permissions ("Role Management"):
 *   - team_roles: per-business roles carrying a permissions array (slugs from
 *     config/permissions.ts). Mirrors the platform-admin RBAC.
 *   - users.role_id: the member's assigned custom role (NULL = legacy role
 *     string semantics — owner/admin/manager/member defaults still apply).
 * Idempotent; safe on every boot.
 */
async function ensureTeamRolesSchema(): Promise<void> {
  await query(`
    CREATE TABLE IF NOT EXISTS team_roles (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      business_id VARCHAR(255) NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      name VARCHAR(100) NOT NULL,
      description TEXT,
      is_system BOOLEAN NOT NULL DEFAULT FALSE,
      permissions TEXT[] NOT NULL DEFAULT '{}',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(business_id, name)
    )
  `);
  await query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS role_id UUID REFERENCES team_roles(id) ON DELETE SET NULL`);
  await query(`CREATE INDEX IF NOT EXISTS idx_team_roles_business ON team_roles(business_id)`);
  await query(`CREATE INDEX IF NOT EXISTS idx_users_role_id ON users(role_id)`);
  // Complete employee information on team members (invite form).
  await query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS job_title VARCHAR(120)`);
  await query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS department VARCHAR(120)`);
  await query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS employment_type VARCHAR(40)`);
  // Pre-existing tables (created before is_system existed) must still get the
  // column — the default-role seeding relies on it.
  await query(`ALTER TABLE team_roles ADD COLUMN IF NOT EXISTS is_system BOOLEAN NOT NULL DEFAULT FALSE`);
  await query(`ALTER TABLE team_roles ADD COLUMN IF NOT EXISTS permissions TEXT[] NOT NULL DEFAULT '{}'`);
  await query(`ALTER TABLE team_roles ADD COLUMN IF NOT EXISTS description TEXT`);
  // The UNIQUE(business_id, name) is only guaranteed on tables created by the
  // CREATE above; add it defensively for legacy tables (no-op when present).
  await query(`
    DO $$
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname LIKE 'team_roles_business_id_name_key'
          AND conrelid = 'team_roles'::regclass
      ) THEN
        BEGIN
          ALTER TABLE team_roles ADD CONSTRAINT team_roles_business_id_name_key UNIQUE (business_id, name);
        EXCEPTION WHEN others THEN NULL; -- duplicate rows already present
        END;
      END IF;
    END $$;
  `);
}

/**
 * Mobile app releases (drives the in-app "update available" prompt).
 *
 * The mobile app calls GET /api/public/app-updates/check on login / app start
 * with its current version code (build number). The endpoint compares it with
 * the newest ACTIVE row for the platform:
 *   - update_available: latest.version_code > current
 *   - update_required:  latest.force_update OR current < min_supported_version_code
 *     (min_supported is the MAX floor across ALL active rows, so any active
 *     release can raise the floor for older installs)
 *
 * `version_code` is the monotonic build number (flutter --build-number=N →
 * Android versionCode / iOS CFBundleVersion), which is the robust comparison
 * key; version_name (semver string) is display-only.
 *
 * Seeded with the current production baseline (build 13) so the admin panel
 * has a starting row; inserts are ON CONFLICT idempotent.
 */
async function ensureAppVersionsSchema(): Promise<void> {
  await query(`
    CREATE TABLE IF NOT EXISTS app_versions (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      platform VARCHAR(10) NOT NULL CHECK (platform IN ('ios', 'android')),
      version_name VARCHAR(32) NOT NULL,
      version_code INTEGER NOT NULL,
      force_update BOOLEAN NOT NULL DEFAULT FALSE,
      min_supported_version_code INTEGER,
      release_notes TEXT,
      store_url TEXT,
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      created_by UUID,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT app_versions_platform_code_unique UNIQUE (platform, version_code)
    )
  `);
  await query(
    `CREATE INDEX IF NOT EXISTS idx_app_versions_platform_active
     ON app_versions (platform, is_active, version_code DESC)`,
  );
  // Baseline rows for the currently shipping build (idempotent).
  await query(`
    INSERT INTO app_versions (platform, version_name, version_code, release_notes, is_active)
    VALUES
      ('android', '1.0.0', 13, 'Initial tracked release.', TRUE),
      ('ios', '1.0.0', 13, 'Initial tracked release.', TRUE)
    ON CONFLICT (platform, version_code) DO NOTHING
  `);
  // Direct APK distribution (site "Download APK" fallback when the Play
  // Store is unavailable for a user). Binary lives in object storage.
  await query(`ALTER TABLE app_versions ADD COLUMN IF NOT EXISTS apk_url TEXT`);
  await query(`ALTER TABLE app_versions ADD COLUMN IF NOT EXISTS apk_size_bytes BIGINT`);
  await query(`ALTER TABLE app_versions ADD COLUMN IF NOT EXISTS apk_sha256 VARCHAR(64)`);

  // Simplified release flow (2026-11): one row per app (personal/business) +
  // platform, no admin-facing version numbers.
  //   app_type          — which app the release belongs to (the mobile pop
  //                       and the matching site section key off this).
  //   url_type          — 'store' (site may render the store CTA) or 'custom'
  //                       (mobile-only download link, NEVER shown on the site).
  //   update_available  — the admin "new release available" toggle. ON = every
  //                       user of that app/platform gets the in-app update
  //                       modal instantly (forced when force_update is ON).
  //                       Version numbers no longer drive the prompt; legacy
  //                       builds still get the old comparison behaviour.
  await query(`ALTER TABLE app_versions ADD COLUMN IF NOT EXISTS app_type VARCHAR(16) NOT NULL DEFAULT 'business'`);
  await query(`ALTER TABLE app_versions ADD COLUMN IF NOT EXISTS url_type VARCHAR(16) NOT NULL DEFAULT 'store'`);
  await query(`ALTER TABLE app_versions ADD COLUMN IF NOT EXISTS update_available BOOLEAN NOT NULL DEFAULT FALSE`);
  await query(
    `CREATE INDEX IF NOT EXISTS idx_app_versions_app_platform_active
     ON app_versions (app_type, platform, is_active, version_code DESC)`,
  );
  // The seeded baseline rows were tracking placeholders, not announcements —
  // under the new toggle semantics they must not prompt anyone on deploy.
  await query(
    `UPDATE app_versions SET update_available = FALSE
     WHERE release_notes = 'Initial tracked release.'`,
  );
}

/**
 * fee_configurations 'bill' — the flat bill-payment convenience fee the
 * unified bills pay flow charges (billFee() → calculateFee(0, 'bill')).
 * Without a seeded row the fee silently computes to 0 and the admin console's
 * Personal Products fee editor has nothing to edit. Default ₦0 — the admin
 * sets the real amount (PUT /admin/personal/config { pricing.bills_fee_flat }).
 */
async function seedBillFeeConfiguration(): Promise<void> {
  await query(`
    INSERT INTO fee_configurations (name, fee_type, config_type, config, currency)
    SELECT 'Bill Payment Convenience Fee', 'bill', 'flat', '{"amount": 0}'::jsonb, 'NGN'
    WHERE NOT EXISTS (SELECT 1 FROM fee_configurations WHERE fee_type = 'bill')
  `);
}

/**
 * Transaction disputes: a customer opens a dispute against a debit
 * (transfer / payment), attaches evidence, and a platform admin investigates
 * and resolves it (reversal with credit-guard, provider recheck, or close).
 * One OPEN dispute per transaction reference is enforced by a partial unique
 * index; resolved/closed disputes free the reference for a new dispute.
 */
async function ensureDisputesSchema(): Promise<void> {
  await query(`
    CREATE TABLE IF NOT EXISTS transaction_disputes (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      business_id VARCHAR(255),                 -- NULL = personal-app dispute
      user_id UUID,
      transaction_reference VARCHAR(255) NOT NULL,
      transaction_source VARCHAR(20),            -- 'transfer_queue' | 'transactions' | 'bill_transactions'
      category VARCHAR(50) DEFAULT 'other',      -- failed_transfer|unauthorized|double_debit|not_received|amount_mismatch|other
      message TEXT NOT NULL,
      attachment_url TEXT,
      attachment_name VARCHAR(255),
      status VARCHAR(30) DEFAULT 'open',         -- open|under_review|resolved|closed|rejected
      resolution_action VARCHAR(40),             -- reversal|recheck|closed|none
      resolution_note TEXT,
      resolved_by UUID,                          -- platform admin id
      resolved_at TIMESTAMP,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  // PERSONAL disputes (commit 1f95753) file with business_id NULL — a NOT NULL
  // constraint from earlier installs would 500 every personal filing (23502).
  await query(`ALTER TABLE transaction_disputes ALTER COLUMN business_id DROP NOT NULL`);
  // businesses.id was migrated to VARCHAR(255) — earlier installs created
  // business_id as UUID, which breaks both the admin list JOIN
  // (varchar = uuid -> 42883) and filing disputes for any business whose id
  // is a short generateBusinessId() string (22P02). Align the column type.
  const disputesBizCol = await query(
    `SELECT data_type FROM information_schema.columns
     WHERE table_name = 'transaction_disputes' AND column_name = 'business_id'`,
  );
  if (disputesBizCol.rows[0]?.data_type === "uuid") {
    await query(
      `ALTER TABLE transaction_disputes
       ALTER COLUMN business_id TYPE VARCHAR(255) USING business_id::text`,
    );
  }
  await query(`CREATE INDEX IF NOT EXISTS idx_disputes_business ON transaction_disputes(business_id)`);
  await query(`CREATE INDEX IF NOT EXISTS idx_disputes_status ON transaction_disputes(status)`);
  await query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_disputes_open_txn
    ON transaction_disputes (transaction_reference)
    WHERE status IN ('open', 'under_review')
  `);
}

/**
 * Some older clients wrote the literal strings 'null' / 'undefined' into
 * users.phone_number (e.g. a form controller that stringified a null value).
 * Those rows poison OTP delivery and profile prefill ("phoneNumber": "null").
 * Idempotent: the UPDATE only matches the placeholder values.
 */
async function sanitizePlaceholderPhoneNumbers(): Promise<void> {
  try {
    const res = await query(
      `UPDATE users SET phone_number = NULL
       WHERE phone_number IS NOT NULL
         AND LOWER(TRIM(phone_number)) IN ('null', 'undefined', 'none', 'n/a')`
    );
    if (res.rowCount && res.rowCount > 0) {
      console.log(`[migrations] sanitized ${res.rowCount} placeholder phone_number value(s) on users`);
    }
  } catch (err: any) {
    console.warn('[migrations] sanitizePlaceholderPhoneNumbers skipped:', err?.message);
  }
}

/**
 * REPAIR for the "debited but no transaction row / never refunded" prod bug.
 *
 * Root cause: the platform-ledger HOLD row was written with the RAW transfer
 * reference BEFORE the user's debit row. transactions.reference is GLOBALLY
 * unique, so the debit-row INSERT (ON CONFLICT (reference) DO NOTHING) was
 * silently swallowed — the wallet was debited with NO debit row, and every
 * reversal path (webhook, monitor sweep, user "reverse now", admin reverse)
 * requires that debit row and silently no-op'd.
 *
 * Repair (idempotent, bounded):
 *   1. platform hold rows that stole a raw transfer reference are renamed to
 *      '<ref>-PLATFORM' (the reference the pipeline now writes),
 *   2. the missing user debit rows are reconstructed for every transfer whose
 *      wallet was debited (evidenced by the hold row),
 *   3. FAILED transfers then carry a debit row, so the existing reconciliation
 *      sweep auto-reverses them (wallet credit + -REFUND rows + push) on its
 *      next pass — the user's stuck money returns without manual action.
 */
async function repairTransferReferenceCollisions(): Promise<void> {
  // 1. Rename colliding platform hold rows.
  try {
    const collisions = await query(
      `SELECT t.id, t.reference
       FROM transactions t
       JOIN transfer_queue q ON q.reference = t.reference
       WHERE t.transaction_type = 'platform'
         AND NOT EXISTS (
           SELECT 1 FROM transactions d
           WHERE d.reference = q.reference AND d.type = 'debit' AND d.transaction_type = 'transfer'
         )
       LIMIT 500`
    );
    for (const row of collisions.rows) {
      try {
        await query(`UPDATE transactions SET reference = $1 WHERE id = $2`, [`${row.reference}-PLATFORM`, row.id]);
      } catch (e: any) {
        // A '-PLATFORM' row already exists for this ref — drop the duplicate hold quietly.
        if (e?.code === '23505') {
          await query(`DELETE FROM transactions WHERE id = $1`, [row.id]).catch(() => {});
        } else {
          console.warn(`[migrations] hold rename failed for ${row.reference}:`, e?.message);
        }
      }
    }
    if (collisions.rows.length > 0) {
      console.log(`[migrations] renamed ${collisions.rows.length} colliding platform hold row(s)`);
    }
  } catch (err: any) {
    console.warn('[migrations] repairTransferReferenceCollisions (rename) skipped:', err?.message);
    return;
  }

  // 2. Reconstruct the missing user debit rows.
  try {
    const res = await query(
      `INSERT INTO transactions
       (business_id, amount, currency, status, reference, type, description, transaction_type, wallet_id, direction)
       SELECT q.business_id,
              COALESCE(q.debit_amount, q.amount),
              COALESCE(q.debit_currency, q.currency, 'NGN'),
              'success',
              q.reference,
              'debit',
              'Transfer to ' || COALESCE(q.recipient_name, 'Account') || ' (reconstructed)',
              'transfer',
              q.wallet_id,
              'debit'
       FROM transfer_queue q
       WHERE q.wallet_id IS NOT NULL
         AND EXISTS (
           SELECT 1 FROM transactions p
           WHERE p.reference IN (q.reference, q.reference || '-PLATFORM') AND p.transaction_type = 'platform'
         )
         AND NOT EXISTS (
           SELECT 1 FROM transactions d
           WHERE d.reference = q.reference AND d.type = 'debit' AND d.transaction_type = 'transfer'
         )
       ON CONFLICT (reference) DO NOTHING
       RETURNING reference`
    );
    if (res.rows.length > 0) {
      console.log(`[migrations] reconstructed ${res.rows.length} missing transfer debit row(s):`, res.rows.map((r: any) => r.reference).slice(0, 10));
    }
  } catch (err: any) {
    console.warn('[migrations] repairTransferReferenceCollisions (debit rebuild) skipped:', err?.message);
  }
}

/**
 * Call/meeting participant dedupe — the same human joining a call room
 * multiple times (double-tap, double fire, re-join after refresh) used to
 * insert duplicate call_participants / meeting_attendees rows on legacy
 * databases whose tables predate the UNIQUE(call_id, user_id) constraint.
 * This migration (1) collapses existing duplicates keeping the most recent
 * row, and (2) enforces the unique constraint so every future upsert is
 * atomic. Idempotent by construction.
 */
async function ensureParticipantDedupe(): Promise<void> {
  for (const spec of [
    { table: 'call_participants', keyA: 'call_id', keyB: 'user_id', constraint: 'uq_call_participants_call_user' },
    { table: 'meeting_attendees', keyA: 'meeting_id', keyB: 'user_id', constraint: 'uq_meeting_attendees_meeting_user' },
  ] as const) {
    try {
      // 1. Collapse duplicates: keep the newest row per (keyA, keyB).
      await query(
        `DELETE FROM ${spec.table} a
         USING ${spec.table} b
         WHERE a.${spec.keyA} = b.${spec.keyA}
           AND a.${spec.keyB} = b.${spec.keyB}
           AND a.id < b.id`,
      );
      // 2. Enforce the constraint if it (or an equivalent index) is missing.
      const existing = await query(
        `SELECT 1 FROM pg_constraint WHERE conname = $1 AND conrelid = $2::regclass`,
        [spec.constraint, `public.${spec.table}`],
      );
      if (existing.rows.length === 0) {
        await query(
          `ALTER TABLE ${spec.table} ADD CONSTRAINT ${spec.constraint} UNIQUE (${spec.keyA}, ${spec.keyB})`,
        );
        console.log(`[migrations] ${spec.constraint} added`);
      }
    } catch (err: any) {
      // A pre-existing equivalent index under a different name, or a
      // concurrent deploy — never block startup on this repair.
      console.warn(`[migrations] participant dedupe skipped for ${spec.table}:`, err?.message);
    }
  }
}

/**
 * api_request_logs — encrypted at-rest audit trail of EVERY API call (user
 * app AND admin panel). Powers the admin Activity Logs screen: filter by
 * email/phone/name, inspect a single call, decrypt payload/response with
 * the decrypt_request_logs permission. Payloads are stored as AES-256-GCM
 * blobs when PAYLOAD_ENCRYPTION_KEY is set (encrypted=true).
 */
async function ensureRequestLogsSchema(): Promise<void> {
  await query(`
    CREATE TABLE IF NOT EXISTS api_request_logs (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_type VARCHAR(10) NOT NULL DEFAULT 'anon',
      user_id UUID NULL,
      business_id VARCHAR(255) NULL,
      method VARCHAR(10) NOT NULL,
      path TEXT NOT NULL,
      status_code INTEGER NOT NULL DEFAULT 0,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      ip VARCHAR(80) NULL,
      user_agent TEXT NULL,
      request_payload TEXT NULL,
      response_payload TEXT NULL,
      encrypted BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await query(`CREATE INDEX IF NOT EXISTS idx_request_logs_created ON api_request_logs (created_at DESC)`);
  await query(`CREATE INDEX IF NOT EXISTS idx_request_logs_user ON api_request_logs (user_id)`);
  await query(`CREATE INDEX IF NOT EXISTS idx_request_logs_type ON api_request_logs (user_type)`);
}


/**
 * Login lockout escalation columns: failed attempts already live on users
 * (failed_login_attempts / locked_until). This adds the ESCALATION state —
 * lock_count (completed 30-minute lock cycles) and account_blocked (permanent
 * until platform support resolves it).
 */
async function ensureLoginSecurityColumns(): Promise<void> {
  await query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS lock_count INTEGER NOT NULL DEFAULT 0`);
  await query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS account_blocked BOOLEAN NOT NULL DEFAULT FALSE`);
  await query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS blocked_at TIMESTAMPTZ`);
  await query(`CREATE INDEX IF NOT EXISTS idx_users_blocked ON users (account_blocked) WHERE account_blocked = TRUE`);
  await query(`CREATE INDEX IF NOT EXISTS idx_users_locked ON users (locked_until) WHERE locked_until IS NOT NULL`);
}

/**
 * Business registration categories + Business KYC upgrade flow.
 *
 * Every business starts in the 'non_registered' transaction-limit category
 * (regardless of the signup choice, which is stored as a preference).
 * Completing Business KYC and admin approval moves it to 'registered'.
 */
async function ensureBusinessRegistrationSchema(): Promise<void> {
  await query(`ALTER TABLE businesses ADD COLUMN IF NOT EXISTS registration_category VARCHAR(20) NOT NULL DEFAULT 'non_registered'`);
  await query(`ALTER TABLE businesses ADD COLUMN IF NOT EXISTS requested_registration_category VARCHAR(20)`);
  await query(`ALTER TABLE businesses ADD COLUMN IF NOT EXISTS business_registration_type VARCHAR(100)`);
  await query(`ALTER TABLE businesses ADD COLUMN IF NOT EXISTS registration_category_updated_at TIMESTAMPTZ`);
  // Heal legacy rows that pre-date the default.
  await query(`UPDATE businesses SET registration_category = 'non_registered' WHERE registration_category IS NULL`);

  await query(`CREATE TABLE IF NOT EXISTS business_kyc_submissions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id VARCHAR(255) NOT NULL,
    user_id UUID,
    registration_type VARCHAR(100) NOT NULL,
    registration_type_label VARCHAR(150),
    business_description TEXT,
    documents JSONB NOT NULL DEFAULT '[]'::jsonb,
    status VARCHAR(20) NOT NULL DEFAULT 'pending',
    admin_notes TEXT,
    reviewed_by UUID,
    reviewed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
  )`);
  await query(`CREATE INDEX IF NOT EXISTS idx_bkyc_business ON business_kyc_submissions(business_id)`);
  await query(`CREATE INDEX IF NOT EXISTS idx_bkyc_status ON business_kyc_submissions(status, created_at DESC)`);

  await query(`CREATE TABLE IF NOT EXISTS transaction_limits (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    category VARCHAR(20) NOT NULL UNIQUE,
    single_transaction_limit NUMERIC(20,2) NOT NULL,
    daily_limit NUMERIC(20,2) NOT NULL,
    monthly_limit NUMERIC(20,2) NOT NULL,
    currency VARCHAR(3) NOT NULL DEFAULT 'NGN',
    updated_by UUID,
    updated_at TIMESTAMPTZ DEFAULT NOW()
  )`);
  await query(`
    INSERT INTO transaction_limits (category, single_transaction_limit, daily_limit, monthly_limit)
    VALUES ('non_registered', 50000, 100000, 500000), ('registered', 5000000, 10000000, 50000000)
    ON CONFLICT (category) DO NOTHING
  `);

  console.log("[migrations] business registration + KYC upgrade schema applied");
}

/**
 * Group chat invite links: a shareable invite code per conversation so any
 * member can copy "https://app.metricorex.com/chat/join/<code>" and other
 * users can self-join the group. Codes are 10 chars (unambiguous alphabet)
 * and regenerate-able (POST .../invite/rotate resets them).
 */
async function ensureChatInviteSchema(): Promise<void> {
  await query(`ALTER TABLE chat_conversations ADD COLUMN IF NOT EXISTS invite_code VARCHAR(16)`);
  await query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_conversations_invite_code ON chat_conversations (invite_code) WHERE invite_code IS NOT NULL`);
}

/**
 * Refer & Earn — per-user bonus overrides.
 *
 * - referral_bonuses: DDL kept here (idempotent) because the original
 *   ensureReferralSchema() was lost in a refactor while production already
 *   had the table — a fresh database would otherwise never create it.
 * - referral_user_bonuses: admin-configured PER-USER bonus override. When a
 *   referrer has a row here, they earn THIS amount/currency instead of the
 *   global referral_bonus_amount. Master switch (referral_bonus_enabled)
 *   still governs whether any bonus pays at all.
 */
async function ensureReferralUserBonusSchema(): Promise<void> {
  // users.referral_code / referred_by (originally ensureReferralSchema)
  await query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS referral_code VARCHAR(20)`);
  await query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS referred_by UUID REFERENCES users(id) ON DELETE SET NULL`);
  await query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_users_referral_code ON users(referral_code) WHERE referral_code IS NOT NULL`);
  await query(`CREATE INDEX IF NOT EXISTS idx_users_referred_by ON users(referred_by)`);

  await query(`
    CREATE TABLE IF NOT EXISTS referral_bonuses (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      referrer_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      referred_user_id UUID NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
      referred_business_id VARCHAR(255) REFERENCES businesses(id) ON DELETE SET NULL,
      plan_id UUID,
      amount DECIMAL(15, 2) NOT NULL,
      currency VARCHAR(3) NOT NULL DEFAULT 'NGN',
      status VARCHAR(20) NOT NULL DEFAULT 'paid',
      reference VARCHAR(255) UNIQUE,
      transaction_id UUID,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await query(`CREATE INDEX IF NOT EXISTS idx_referral_bonuses_referrer ON referral_bonuses(referrer_user_id, created_at DESC)`);

  // Admin-configurable bonus defaults (seeded once — admin edits win).
  await query(`
    INSERT INTO system_settings (key, value, description) VALUES
      ('referral_bonus_enabled', 'true', 'Refer & Earn master switch (true/false)'),
      ('referral_bonus_amount', '5000', 'Referral bonus credited to the referrer wallet when a referred business subscribes'),
      ('referral_bonus_currency', 'NGN', 'Currency of the referral bonus')
    ON CONFLICT (key) DO NOTHING
  `);

  // Per-user bonus overrides (the new bit).
  await query(`
    CREATE TABLE IF NOT EXISTS referral_user_bonuses (
      user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      amount DECIMAL(15, 2) NOT NULL CHECK (amount > 0),
      currency VARCHAR(3) NOT NULL DEFAULT 'NGN',
      updated_by UUID,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await query(`CREATE INDEX IF NOT EXISTS idx_referral_user_bonuses_updated ON referral_user_bonuses(updated_at DESC)`);
}

async function ensureAccountDeletionSchema(): Promise<void> {
  await query(`CREATE TABLE IF NOT EXISTS account_delete_requests (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    email VARCHAR(255) NOT NULL,
    reason TEXT,
    token_hash VARCHAR(64),
    status VARCHAR(20) NOT NULL DEFAULT 'pending',
    requested_ip VARCHAR(64),
    confirm_expires_at TIMESTAMP,
    confirmed_at TIMESTAMP,
    processed_at TIMESTAMP,
    processed_by UUID,
    note TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`);
  await query(`CREATE INDEX IF NOT EXISTS idx_account_delete_requests_email ON account_delete_requests (email)`);
  await query(`CREATE INDEX IF NOT EXISTS idx_account_delete_requests_status ON account_delete_requests (status)`);
  await query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_account_delete_requests_token ON account_delete_requests (token_hash) WHERE token_hash IS NOT NULL`);
}

/**
 * FREE-FOREVER self-heal: the OLD hourly trial cron treated price=0 plans as
 * trials ("price = 0 OR trial_days > 0") and flipped every Free Forever
 * business to 'inactive' once trial_ends_at passed, hard-blocking them behind
 * the "Subscription Required" wall. The cron is fixed (paid trials only) but
 * any business it already flipped must be healed ON BOOT so a deploy alone
 * restores service — no manual SQL required. Guards:
 *   - only status 'inactive' -> 'active' (explicit 'cancelled' stays)
 *   - only businesses whose CURRENT plan is price = 0 (downgrades to a paid
 *     plan, admin-set inactive rows, etc. are never touched)
 * Idempotent — safe on every boot (no-ops once healed).
 */
async function repairFreeForeverStatuses(): Promise<void> {
  const healed = await query(`
    UPDATE businesses b
    SET subscription_status = 'active', updated_at = CURRENT_TIMESTAMP
    FROM pricing_plans p
    WHERE b.plan_id = p.id
      AND p.price = 0
      AND b.subscription_status = 'inactive'
    RETURNING b.id, b.name
  `);
  if (healed.rowCount > 0) {
    console.log(`[migration] Re-activated ${healed.rowCount} Free Forever business(es) wrongly deactivated by the expired-trial cron:`, healed.rows.map((r: any) => r.id).join(", "));
  }
}

/**
 * Free-forever trial tier: pricing_plans.trial_permissions holds the EXTRA
 * permission slugs granted while a business is inside its initial trial
 * window (trial_ends_at > now). Semantics consumed by
 * checkFeaturePermission (server/middleware/auth.ts):
 *   - NULL / empty / ["*"]  -> trial grants ALL plan-gated features
 *     (premium preview — "enjoy all premium features free for 7 days")
 *   - explicit array        -> trial grants base permissions + these slugs
 * After the trial expires, free-plan businesses fall back to the plan's
 * base `permissions` set (free forever) — never a hard block.
 */
async function ensureFreeForeverTrialSchema(): Promise<void> {
  await query(`ALTER TABLE pricing_plans ADD COLUMN IF NOT EXISTS trial_permissions JSONB`);
}

/**
 * VAPT remediation schema (findings MF-002 + MF-012):
 *  1. platform_admins gains the SAME login-governance columns users already
 *     has (failed_login_attempts / locked_until / lock_count) so admin
 *     logins can be locked out after repeated failures.
 *  2. platform_admins gains reset_token / reset_expires — the admin
 *     forgot-password flow (POST /admin/auth/forgot-password, called by the
 *     admin UI) has always written these columns but they never existed, so
 *     the endpoint 500ed. The columns make the flow real; reset tokens are
 *     stored HASHED (sha256, 64 hex chars).
 *  3. users.otp_code / businesses.otp_code widen varchar(6) -> varchar(255)
 *     so OTP flows can store SHA-256 digests instead of plaintext codes.
 * All idempotent — safe on every boot.
 */
async function ensureVaptHardeningSchema(): Promise<void> {
  await query(`ALTER TABLE platform_admins ADD COLUMN IF NOT EXISTS failed_login_attempts INTEGER NOT NULL DEFAULT 0`);
  await query(`ALTER TABLE platform_admins ADD COLUMN IF NOT EXISTS locked_until TIMESTAMPTZ`);
  await query(`ALTER TABLE platform_admins ADD COLUMN IF NOT EXISTS lock_count INTEGER NOT NULL DEFAULT 0`);
  await query(`ALTER TABLE platform_admins ADD COLUMN IF NOT EXISTS reset_token VARCHAR(255)`);
  await query(`ALTER TABLE platform_admins ADD COLUMN IF NOT EXISTS reset_expires TIMESTAMPTZ`);
  await query(`CREATE INDEX IF NOT EXISTS idx_platform_admins_locked ON platform_admins (locked_until) WHERE locked_until IS NOT NULL`);

  await query(`ALTER TABLE users ALTER COLUMN otp_code TYPE VARCHAR(255)`);
  await query(`ALTER TABLE businesses ALTER COLUMN otp_code TYPE VARCHAR(255)`);
}

/**
 * LEGACY SINGLE-APK SLOT -> PER-APP SLOTS (one-time boot migration, idempotent).
 *
 * History: the admin App Releases page originally had a single direct-APK
 * upload flow (POST /admin/app-versions/:id/apk) which stored the binary URL +
 * sha256 + size on the app_versions row (apk_url / apk_sha256 /
 * apk_size_bytes columns) and fed the site's single legacy "Download APK"
 * alias (GET /public/app-links -> apk_url). The owner uploaded the PERSONAL
 * mobile APK through that legacy slot. Commit 7044650 introduced per-app
 * slots (system_settings keys personal_apk_url/personal_apk_version and
 * business_apk_url/business_apk_version) rendered as two separate download
 * buttons; the site shows the legacy apk_url alias only while BOTH new slots
 * are unset.
 *
 * This migration moves that legacy upload into its real home:
 *   IF a legacy APK value exists on app_versions (android, newest active)
 *   AND personal_apk_url is not configured yet
 *   -> copy url + version label into the personal slot,
 *   THEN clear the legacy apk_url/apk_size_bytes/apk_sha256 keys so the old
 *   card can never conflict with the per-app slots again.
 * If the personal slot was already configured (owner re-uploaded after a
 * previous copy), the slot wins and the legacy keys are still cleared.
 * Fail-safe: wrapped in try/catch (plus the fault-isolated step() runner), so
 * a failure logs loudly and NEVER blocks boot.
 */
async function migrateLegacyApkToPersonalSlot(): Promise<void> {
  try {
    // Newest active android release carrying a legacy APK — same ordering the
    // public app-links endpoint uses for the legacy alias.
    const legacy = await query(
      `SELECT id, apk_url, version_name FROM app_versions
        WHERE platform = 'android' AND is_active = TRUE AND apk_url IS NOT NULL
        ORDER BY version_code DESC LIMIT 1`,
    );
    if (legacy.rows.length === 0) {
      return; // nothing to migrate (fresh install or already migrated)
    }

    const legacyUrl = String(legacy.rows[0].apk_url || "").trim();
    if (!legacyUrl) return;
    const legacyVersionName = String(legacy.rows[0].version_name || "").trim();

    const personalUrl = (await getSetting("personal_apk_url")).trim();
    if (!personalUrl) {
      // Copy the legacy APK into the personal slot (url + version label).
      await setSetting(
        "personal_apk_url",
        legacyUrl,
        "Direct APK download URL for the personal mobile app (marketing site)",
      );
      await setSetting(
        "personal_apk_version",
        legacyVersionName,
        "Version label for the personal mobile app APK",
      );
      console.log(
        `[migration] Legacy single-slot APK migrated into the Personal Mobile slot: url=${legacyUrl} version=${legacyVersionName || "(none)"}`,
      );
    } else {
      console.log(
        "[migration] Legacy APK found but the Personal Mobile slot is already configured — leaving the slot untouched",
      );
    }

    // Remove the legacy keys either way so the old single-slot card can never
    // conflict with the per-app slots (GET /public/app-links apk_url becomes
    // NULL and the site relies purely on the per-slot settings).
    const cleared = await query(
      `UPDATE app_versions
         SET apk_url = NULL, apk_size_bytes = NULL, apk_sha256 = NULL, updated_at = CURRENT_TIMESTAMP
       WHERE apk_url IS NOT NULL
       RETURNING id`,
    );
    console.log(
      `[migration] Cleared legacy single-slot APK keys from ${cleared.rowCount} app_versions row(s)`,
    );
  } catch (error: any) {
    // Never block boot — the step() runner also isolates this, but keep an
    // explicit guard so a partial failure can never propagate upward.
    console.error(
      `[migrations] ⚠ migrateLegacyApkToPersonalSlot failed (non-fatal, continuing): ${error?.message || error}`,
    );
  }
}

/**
 * DEMO BUSINESS ACCOUNT (App Store Guideline 2.1) — the reviewer credentials
 * sunday@metricorex.com / Password@123 used to exist ONLY as a
 * platform_admins row, so POST /auth/login answered 400 "Invalid email or
 * password" and every business-app review flow was blocked at sign-in.
 *
 * This seed (idempotent, runs on EVERY boot in dev + production) guarantees a
 * full BUSINESS account exists for the credentials above:
 *   · businesses row "Metricorex Demo Business" (email = the reviewer email,
 *     owned by the demo user)
 *   · users row — role 'admin' (isBusinessAdmin), email_verified TRUE so the
 *     login OTP gate is skipped, bcrypt-12 password hash matching
 *     Password@123 (the same lib/rounds as hashPassword in services/auth)
 *   · lockout counters cleared (failed_login_attempts / locked_until /
 *     lock_count / account_blocked) so a reviewer typo can't lock the demo
 * If the users row already exists, its password hash is re-synced to
 * Password@123 (only when it no longer verifies) and email_verified is forced
 * TRUE — reviewers can always log in.
 */
async function seedDemoBusinessAccount(): Promise<void> {
  const DEMO_EMAIL = "sunday@metricorex.com";
  const DEMO_PASSWORD = "Password@123";
  const DEMO_BUSINESS_NAME = "Metricorex Demo Business";
  // Profile-completion gates: /auth/login reports profileCompleted for admins
  // via computeBusinessProfileCompleted(), which requires a REAL business
  // name (not the "'s Workspace" SSO placeholder), industry, phone_number and
  // logo_url. Seed them so the reviewer lands in the app, not on the
  // completion screen. Logo = the official brand asset used by email
  // templates (APP_LOGO_URL fallback).
  const DEMO_BUSINESS_PHONE = "+2348012345678";
  const DEMO_BUSINESS_LOGO = "https://metricorex.com/Assets/logo.png";

  // 1) Business row (exists-check by the UNIQUE email — never duplicates).
  let businessId: string | null = null;
  const bizRes = await query(
    `SELECT id FROM businesses WHERE email = $1 LIMIT 1`,
    [DEMO_EMAIL],
  );
  if (bizRes.rows.length > 0) {
    businessId = bizRes.rows[0].id;
  } else {
    // id is generated the same way registerBusiness does; the PK is only at
    // collision risk from another concurrent boot — retry once with a fresh id.
    for (let attempt = 0; attempt < 2 && !businessId; attempt++) {
      try {
        const candidate = generateBusinessId(DEMO_BUSINESS_NAME);
        const planRes = await query(
          `SELECT id FROM pricing_plans WHERE price = 0 LIMIT 1`,
        );
        await query(
          `INSERT INTO businesses (id, name, email, industry, plan_id, subscription_status, phone_number, logo_url)
           VALUES ($1, $2, $3, $4, $5, 'active', $6, $7)
           ON CONFLICT (email) DO NOTHING`,
          [
            candidate,
            DEMO_BUSINESS_NAME,
            DEMO_EMAIL,
            "Technology",
            planRes.rows[0]?.id ?? null,
            DEMO_BUSINESS_PHONE,
            DEMO_BUSINESS_LOGO,
          ],
        );
        const created = await query(
          `SELECT id FROM businesses WHERE email = $1 LIMIT 1`,
          [DEMO_EMAIL],
        );
        if (created.rows.length > 0) businessId = created.rows[0].id;
      } catch (e: any) {
        if (attempt === 1) throw e; // let the step runner log it
      }
    }
  }

  // Default task statuses for the demo workspace (parity with registration).
  if (businessId) {
    const defaultStatuses = [
      { name: "pending", color: "#6b7280", is_default: true, sort_order: 0 },
      { name: "in_progress", color: "#3b82f6", is_default: true, sort_order: 1 },
      { name: "completed", color: "#10b981", is_default: true, sort_order: 2 },
    ];
    for (const status of defaultStatuses) {
      await query(
        `INSERT INTO task_statuses (business_id, name, color, is_default, sort_order)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (business_id, name) DO NOTHING`,
        [businessId, status.name, status.color, status.is_default, status.sort_order],
      ).catch(() => {}); // unique constraint may not exist on very old tables — cosmetic
    }
  }

  // 2) User row.
  let userId: string;
  const userRes = await query(
    `SELECT id, business_id as "businessId", password_hash as "passwordHash", email_verified as "emailVerified"
     FROM users WHERE email = $1 LIMIT 1`,
    [DEMO_EMAIL],
  );
  // The demo workspace must ALWAYS pass the profile gates — heal an existing
  // business row too (older boots seeded it before the phone/logo fields).
  if (businessId) {
    await query(
      `UPDATE businesses
       SET phone_number = COALESCE(phone_number, $2),
           logo_url = COALESCE(logo_url, $3),
           industry = COALESCE(industry, 'Technology')
       WHERE id = $1`,
      [businessId, DEMO_BUSINESS_PHONE, DEMO_BUSINESS_LOGO],
    );
  }
  if (userRes.rows.length > 0) {
    const u = userRes.rows[0];
    userId = u.id;
    // Keep the hash in sync with Password@123 — but only rewrite it when the
    // stored hash no longer verifies (avoids a bcrypt burn on every boot).
    const hashOk = u.passwordHash
      ? await verifyPassword(DEMO_PASSWORD, u.passwordHash).catch(() => false)
      : false;
    if (!hashOk) {
      await query(
        `UPDATE users SET password_hash = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
        [u.id, await hashPassword(DEMO_PASSWORD)],
      );
    }
    // Verified email + clear lockout state + completed profile flag so
    // reviewers are never gated (profile_completed covers the member-path
    // completion prompt; admins pass via the business fields above).
    await query(
      `UPDATE users
       SET email_verified = TRUE,
           verified_at = COALESCE(verified_at, CURRENT_TIMESTAMP),
           otp_code = NULL,
           otp_expires_at = NULL,
           failed_login_attempts = 0,
           locked_until = NULL,
           lock_count = 0,
           account_blocked = FALSE,
           profile_completed = TRUE,
           profile_prompt_dismissed = TRUE,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $1`,
      [u.id],
    );
    // Attach the demo workspace when the account isn't a live member of
    // another (existing) workspace — never hijack a real member's business.
    const belongsToDemo = u.businessId === businessId;
    if (!belongsToDemo) {
      let workspaceMissing = true;
      if (u.businessId) {
        const ws = await query(`SELECT 1 FROM businesses WHERE id = $1 LIMIT 1`, [u.businessId]);
        workspaceMissing = ws.rows.length === 0;
      }
      if (workspaceMissing && businessId) {
        await query(
          `UPDATE users SET business_id = $2, role = 'admin', updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
          [u.id, businessId],
        );
      }
    }
  } else {
    const inserted = await query(
      `INSERT INTO users
        (business_id, email, password_hash, name, role, email_verified, verified_at, auth_provider,
         profile_completed, profile_prompt_dismissed)
       VALUES ($1, $2, $3, $4, 'admin', TRUE, CURRENT_TIMESTAMP, 'local', TRUE, TRUE)
       RETURNING id`,
      [businessId, DEMO_EMAIL, await hashPassword(DEMO_PASSWORD), "Demo Admin"],
    );
    userId = inserted.rows[0].id;
  }

  // 3) Ownership link — the demo business is owned by the demo user.
  if (businessId) {
    await query(
      `UPDATE businesses SET owner_id = $2, updated_at = CURRENT_TIMESTAMP
       WHERE id = $1 AND (owner_id IS NULL OR owner_id <> $2)`,
      [businessId, userId],
    );
    console.log(`Seeded demo business account (reviewer login: ${DEMO_EMAIL})`);
  }
}
