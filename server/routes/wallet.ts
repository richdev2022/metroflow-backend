import express from "express";
import { authenticateToken, checkSubscriptionStatus, AuthenticatedRequest, checkKycStatus } from "../middleware/auth";
import { requireTeamPermission } from "../middleware/teamAuth";
import { query, pool } from "../db";
import { getProvider, resolveProvider, getActiveProviderName, getAvailableProviders } from "../services/providers/factory";
import { toMinorUnit } from "../services/transfer";
import { calculateFee, getFeeConfiguration, creditPlatformWallet, debitPlatformWallet, creditRevenueWallet } from "../services/fees";
import { generateToken } from "../services/auth";
import { getBankNameByCode } from "../utils/bank-codes";
import { kycIdentity } from "../features/personal/kyc-identity";
import { checkFundingLimit, rejectOverLimitFunding, fundingRejectedHtml } from "../services/funding-limits";
import { getBusinessLimitInfo } from "../services/transaction-limits";

const router = express.Router();

// PENDING CARD-FUNDING EXPIRY — a checkout that was opened but never paid
// must not haunt the wallet UI forever as a phantom "pending" transaction.
// Any wallet_funding row still 'pending' after 24h is flipped to 'failed'
// (reason recorded in gateway_response) by this cheap sweep-on-read, run
// from GET /wallet and GET /wallet/history. Idempotent: rows already
// terminal (success/failed/cancelled) are never touched, and the wallet is
// only ever credited through the verified paths which re-check status.
const FUNDING_PENDING_EXPIRY_HOURS = 24;
async function expireStalePendingFundings(walletIds: string[]) {
    if (!walletIds || walletIds.length === 0) return;
    try {
        await query(
            `UPDATE transactions
             SET status = 'failed',
                 updated_at = CURRENT_TIMESTAMP,
                 gateway_response = COALESCE(gateway_response, jsonb_build_object(
                     'code', 'FUNDING_EXPIRED',
                     'message', 'Payment was not completed within 24 hours. No money was deducted — if you were debited, contact support with this reference.'
                 ))
             WHERE transaction_type = 'wallet_funding'
               AND status = 'pending'
               AND wallet_id = ANY($1::uuid[])
               AND created_at < CURRENT_TIMESTAMP - ($2 || ' hours')::interval`,
            [walletIds, String(FUNDING_PENDING_EXPIRY_HOURS)],
        );
    } catch (err: any) {
        // Never fail the read because the sweep hiccuped.
        console.error("Stale pending-funding sweep failed:", err?.message || err);
    }
}

/**
 * @swagger
 * tags:
 *   name: Wallet
 *   description: Wallet management endpoints
 */

/**
 * @swagger
 * /wallet/create-virtual-account:
 *   post:
 *     summary: Create Personal or Business Virtual Account (will create new account if provider is different)
 *     tags: [Wallet]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - accountType
 *             properties:
 *               accountType:
 *                 type: string
 *                 enum: [Personal, Business]
 *                 description: Type of virtual account to create
 *     responses:
 *       200:
 *         description: Virtual Account created successfully
 */
router.post("/create-virtual-account", authenticateToken, checkKycStatus, requireTeamPermission("manage_finance"), async (req: AuthenticatedRequest, res) => {
    try {
        const userId = req.user!.userId;
        const businessId = req.user!.businessId;
        const { accountType } = req.body;

        if (!accountType || !['Personal', 'Business'].includes(accountType)) {
            return res.status(400).json({ success: false, error: "Invalid accountType. Must be 'Personal' or 'Business'." });
        }

        let walletRes;
        let wallet;
        let customerIdentifier;
        let vaResponse;
        let isSuccess = false;
        let vaNumber = null;
        let bankCode = '058';
        let accountName;

        const provider = await resolveProvider();

        if (accountType === 'Personal') {
            // Check if user wallet exists
            walletRes = await query(`SELECT * FROM wallets WHERE user_id = $1`, [userId]);
            if (walletRes.rows.length === 0) {
                return res.status(404).json({ success: false, error: "Personal wallet not found. Complete KYC first." });
            }
            wallet = walletRes.rows[0];
            
            // Check if VA already exists for this provider
            const existingVaRes = await query(
                `SELECT * FROM virtual_accounts WHERE wallet_id = $1 AND payment_provider = $2`,
                [wallet.id, provider.name]
            );
            if (existingVaRes.rows.length > 0 && existingVaRes.rows[0].virtual_account_number) {
                return res.status(400).json({ success: false, error: "Personal virtual account already exists for this provider" });
            }
            
            customerIdentifier = userId;

            // Fetch User Data
            const userRes = await query(
                `SELECT id, name, email, bvn, nin, kyc_data, phone_number FROM users WHERE id = $1`, 
                [userId]
            );
            const user = userRes.rows[0];
            if (!user) {
                 return res.status(404).json({ success: false, error: "User not found" });
            }

            // KYC identity — the raw Prembly envelope (BVN camelCase vs NIN
            // lowercase keys) is mapped in one place (kyc-identity.ts) so the
            // VA customer carries the REAL record names / DOB / address, not
            // the account display name and "01/01/1990" placeholders.
            const identity = kycIdentity(user);
            // VA providers expect DD/MM/YYYY.
            const vaDob = identity.dob ? identity.dob.split("-").reverse().join("/") : "01/01/1990";
            const vaGender = String(identity.gender || "").toLowerCase();

            const vaData = {
                 firstName: identity.firstName,
                 lastName: identity.lastName,
                 // VA providers want the local trunk format ("0803…").
                 phoneNumber: identity.phoneLocal ? `0${identity.phoneLocal}` : (user.phone_number || "08000000000"),
                 dob: vaDob,
                 email: user.email,
                 bvn: user.bvn || "12345678901",
                 nin: user.nin || "12345678901",
                 gender: vaGender.startsWith("m") ? "1" : "2",
                 address: identity.address || "Lagos, Nigeria",
                 customerIdentifier,
                 beneficiaryAccount: "0000000000"
            };
            vaResponse = await provider.createVirtualAccount(vaData);

            if (provider.name === 'squad') {
                isSuccess = vaResponse.success;
                vaNumber = vaResponse.data.virtual_account_number;
                accountName = `${vaData.firstName} ${vaData.lastName}`;
            } else if (provider.name === 'flutterwave') {
                isSuccess = vaResponse.status === 'success' && !!vaResponse.data;
                if (isSuccess) {
                    vaNumber = vaResponse.data.account_number;
                    accountName = `${vaData.firstName} ${vaData.lastName}`.trim();
                }
            } else if (provider.name === 'monnify') {
                isSuccess = vaResponse.requestSuccessful;
                const accounts = vaResponse.responseBody?.accounts;
                if (accounts && accounts.length > 0) {
                    vaNumber = accounts[0].accountNumber;
                    bankCode = accounts[0].bankCode;
                    accountName = vaResponse.responseBody.accountName;
                }
            }
        } else if (accountType === 'Business') {
            if (!businessId) {
                return res.status(400).json({ success: false, error: "No business associated with this account." });
            }

            // Check permission
            const roleCheck = await query(`SELECT role FROM users WHERE id = $1`, [userId]);
            if (!['owner', 'admin'].includes(roleCheck.rows[0]?.role)) {
                return res.status(403).json({ success: false, error: "Only owner or admin can create business virtual account." });
            }

            // Check if business wallet exists
            walletRes = await query(`SELECT * FROM wallets WHERE business_id = $1`, [businessId]);
            if (walletRes.rows.length === 0) {
                // Create business wallet if not exists
                const newWallet = await query(
                    `INSERT INTO wallets (business_id, status) VALUES ($1, 'active') RETURNING *`,
                    [businessId]
                );
                wallet = newWallet.rows[0];
            } else {
                wallet = walletRes.rows[0];
            }
            
            // Check if VA already exists for this provider
            const existingVaRes = await query(
                `SELECT * FROM virtual_accounts WHERE wallet_id = $1 AND payment_provider = $2`,
                [wallet.id, provider.name]
            );
            if (existingVaRes.rows.length > 0 && existingVaRes.rows[0].virtual_account_number) {
                return res.status(400).json({ success: false, error: "Business virtual account already exists for this provider" });
            }

            customerIdentifier = `BIZ-${businessId.substring(0, 8)}`;

            // Fetch business data
            const businessRes = await query(
                `SELECT name FROM businesses WHERE id = $1`,
                [businessId]
            );
            const business = businessRes.rows[0];
            if (!business) {
                return res.status(404).json({ success: false, error: "Business not found" });
            }

            // Fetch user data for BVN/NIN
            const userRes = await query(
                `SELECT id, bvn, nin, phone_number FROM users WHERE id = $1`, 
                [userId]
            );
            const user = userRes.rows[0];
            const kycData = user.kyc_data?.data || user.kyc_data;

            const vaData = {
                 bvn: kycData?.bvn || user.bvn || "12345678901",
                 nin: kycData?.nin || user.nin || "12345678901",
                 businessName: business.name,
                 customerIdentifier,
                 phoneNumber: kycData?.phoneNumber || user.phone_number || "08000000000",
                 beneficiaryAccount: "0000000000"
            };
            vaResponse = await provider.createBusinessVirtualAccount(vaData);

            if (provider.name === 'squad') {
                isSuccess = vaResponse.success && vaResponse.data;
                if (isSuccess) {
                    vaNumber = vaResponse.data.virtual_account_number;
                    bankCode = vaResponse.data.bank_code;
                    accountName = vaResponse.data.first_name 
                        ? `${vaResponse.data.first_name} ${vaResponse.data.last_name}` 
                        : business.name;
                }
            } else if (provider.name === 'flutterwave') {
                isSuccess = vaResponse.status === 'success' && !!vaResponse.data;
                if (isSuccess) {
                    vaNumber = vaResponse.data.account_number;
                    accountName = business.name;
                }
            } else if (provider.name === 'monnify') {
                isSuccess = vaResponse.requestSuccessful;
                if (isSuccess) {
                    const accounts = vaResponse.responseBody?.accounts;
                    if (accounts && accounts.length > 0) {
                        vaNumber = accounts[0].accountNumber;
                        bankCode = accounts[0].bankCode;
                        accountName = vaResponse.responseBody.accountName || business.name;
                    }
                }
            }
        }

        if (isSuccess && vaNumber) {
            // Capture the provider-reported bank name/code when available so the
            // wallet endpoint can surface an accurate bank name to clients.
            let resolvedBankCode = bankCode;
            if (provider.name === 'flutterwave' && vaResponse.data?.bank_code) {
                resolvedBankCode = vaResponse.data.bank_code;
            }

            // Check if VA record exists for this provider, update or insert
            const existingVaRes = await query(
                `SELECT * FROM virtual_accounts WHERE wallet_id = $1 AND payment_provider = $2`,
                [wallet.id, provider.name]
            );
            
            if (existingVaRes.rows.length > 0) {
                // Update existing VA
                await query(`
                    UPDATE virtual_accounts 
                    SET virtual_account_number = $1, 
                        bank_code = $2, 
                        account_name = $3, 
                        customer_identifier = $4, 
                        beneficiary_account = $5,
                        provider_metadata = $6,
                        updated_at = CURRENT_TIMESTAMP
                    WHERE id = $7
                `, [vaNumber, resolvedBankCode, accountName, customerIdentifier, "0000000000", JSON.stringify(vaResponse), existingVaRes.rows[0].id]);
            } else {
                // Insert new VA
                await query(`
                    INSERT INTO virtual_accounts 
                    (wallet_id, payment_provider, virtual_account_number, bank_code, account_name, customer_identifier, beneficiary_account, provider_metadata)
                    VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
                `, [wallet.id, provider.name, vaNumber, resolvedBankCode, accountName, customerIdentifier, "0000000000", JSON.stringify(vaResponse)]);
            }

            return res.json({ 
                success: true, 
                message: `${accountType} Virtual Account created successfully`, 
                virtual_account_number: vaNumber 
            });
        } else {
            const errorMessage = provider.name === 'squad' 
                ? vaResponse.message 
                : vaResponse.responseMessage || "Failed to create Virtual Account via provider";
            return res.status(400).json({ 
                success: false, 
                error: errorMessage, 
                details: vaResponse 
            });
        }
    } catch (error: any) {
        console.error("Create Virtual Account Error:", error);
        res.status(500).json({ success: false, error: error.message || "Failed to process request" });
    }
});

/**
 * @swagger
 * /wallet:
 *   get:
 *     summary: Get wallet details (Balance, Virtual Account)
 *     tags: [Wallet]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Wallet details
 */
router.get("/", authenticateToken, async (req: AuthenticatedRequest, res) => {
    try {
        const userId = req.user!.userId;
        const businessId = req.user!.businessId;
        // KYC gate: business wallets keep the KYC requirement; PERSONAL wallet
        // reads are open (money movement elsewhere still enforces KYC).
        if (businessId) {
            const u = await query(`SELECT bvn_status, nin_status FROM users WHERE id = $1`, [userId]);
            const verified = u.rows[0]?.bvn_status === 'verified' || u.rows[0]?.nin_status === 'verified';
            if (!verified) {
                return res.status(403).json({
                    success: false, code: "KYC_REQUIRED",
                    error: "KYC verification is required to access this feature. Please complete your KYC verification.",
                });
            }
        }
        const activeProviderName = await getActiveProviderName();
        
        // Function to fetch wallet with virtual accounts
        const getWalletWithVAs = async (walletId: string) => {
            const vas = await query(`SELECT * FROM virtual_accounts WHERE wallet_id = $1`, [walletId]);
            return vas.rows.map(va => {
                // Resolve a human-readable bank name for display. Provider metadata
                // carries the bank name from the provisioning response:
                //  - Flutterwave: data.bank_name
                //  - Monnify:     responseBody.accounts[0].bankName
                //  - Squad:       only bank_code (NIBSS) -> resolved via lookup
                const meta = (va.provider_metadata || {}) as Record<string, any>;
                let bankName: string | null = null;
                if (meta?.data?.bank_name) bankName = meta.data.bank_name;
                else if (meta?.responseBody?.accounts?.[0]?.bankName) bankName = meta.responseBody.accounts[0].bankName;
                else if (meta?.bank_name) bankName = meta.bank_name;
                else if (meta?.bankName) bankName = meta.bankName;
                if (!bankName) bankName = getBankNameByCode(va.bank_code);
                return {
                    ...va,
                    is_active: va.payment_provider === activeProviderName,
                    bank_name: bankName
                };
            });
        };
        
        // Return User Wallet AND Business Wallet (if user is admin/owner)
        // Or just the context wallet.
        // Usually, users see their personal wallet. Business admins see business wallet.
        
        // Function to clean wallet object by removing VA-specific fields
        const cleanWallet = (wallet: any) => {
            const {
                virtual_account_number,
                bank_code,
                account_name,
                customer_identifier,
                beneficiary_account,
                payment_provider,
                provider_metadata,
                ...cleanedWallet
            } = wallet;
            return cleanedWallet;
        };
        
        // Personal wallets are per-currency now (NGN + USDT + USDC). user_wallet
        // is the NGN primary for compatibility; user_wallets carries every currency.
        let userWallet = null;
        const userWalletRes = await query(`SELECT * FROM wallets WHERE user_id = $1 AND status = 'active' ORDER BY CASE WHEN UPPER(currency) = 'NGN' THEN 0 ELSE 1 END, created_at`, [userId]);

        // STABLECOIN LAZY PROVISIONING: personal features (stablecoin <-> NGN
        // conversion, receive-international, virtual cards) expect the caller
        // to own NGN + USDT + USDC wallets. Older accounts may be missing the
        // stablecoin rows — create them on the fly so everything works for
        // everyone. The legacy USD wallet is NOT recreated: it was migrated
        // into USDT by the schema ladder.
        const currencies = new Set(userWalletRes.rows.map((w: any) => String(w.currency || "NGN").toUpperCase()));
        for (const cur of ["NGN", "USDT", "USDC"] as const) {
            if (!currencies.has(cur)) {
                try {
                    const created = await query(
                        `INSERT INTO wallets (user_id, balance, currency, status) VALUES ($1, 0, $2, 'active') RETURNING *`,
                        [userId, cur],
                    );
                    userWalletRes.rows.push(created.rows[0]);
                } catch (e: any) {
                    console.warn(`Lazy ${cur} wallet provisioning skipped:`, e?.message);
                }
            }
        }
        // Every active personal wallet (NGN + stablecoins) — this is the list
        // data.wallets renders. (Fix: this used to reference an undefined
        // userWalletsRaw and 500'd the whole endpoint.)
        const userWalletsRaw = userWalletRes.rows;

        if (userWalletRes.rows.length > 0) {
            const primary = userWalletRes.rows.find((w: any) => String(w.currency || "NGN").toUpperCase() === "NGN") || userWalletRes.rows[0];
            userWallet = {
                ...cleanWallet(primary),
                virtual_accounts: await getWalletWithVAs(primary.id)
            };
        }
        const userWallets = [];
        for (const w of userWalletsRaw) {
            userWallets.push({
                ...cleanWallet(w),
                wallet_type: "user",
                virtual_accounts: await getWalletWithVAs(w.id)
            });
        }

        // Cheap sweep-on-read: pending card fundings older than 24h expire so
        // abandoned checkouts never show as eternally "pending" in the UI.
        await expireStalePendingFundings(userWalletsRaw.map((w: any) => String(w.id)));
        
        let businessWallet = null;
        // Invited members must NEVER see the business wallet — only the
        // business owner and admins do. The flag also lets the web/mobile
        // clients decide whether to render the business wallet card (and the
        // "Create VA" affordance for owners before the wallet exists).
        let canManageBusinessWallet = false;
        if (businessId) {
             const roleCheck = await query(`SELECT role FROM users WHERE id = $1`, [userId]);
             canManageBusinessWallet = ['owner', 'admin'].includes(roleCheck.rows[0]?.role);
             if (canManageBusinessWallet) {
                 const bwRes = await query(`SELECT * FROM wallets WHERE business_id = $1`, [businessId]);
                 if (bwRes.rows.length > 0) {
                     businessWallet = {
                         ...cleanWallet(bwRes.rows[0]),
                         wallet_type: "business",
                         virtual_accounts: await getWalletWithVAs(bwRes.rows[0].id)
                     };
                 }
             }
        }

        // data.wallets: every wallet the caller may use — personal wallets for
        // everyone, + the business wallet ONLY for owners/admins. This array
        // is what the Personal app (swap / bills / gift cards / eSIM pickers)
        // renders: personal-only users see ONLY their personal wallets.
        const allWallets = [
            ...userWallets,
            ...(businessWallet ? [businessWallet] : []),
        ];

        res.json({
            success: true,
            user_wallet: userWallet,
            user_wallets: userWallets,
            business_wallet: businessWallet,
            canManageBusinessWallet,
            // Standard data envelope with every wallet the caller owns —
            data: {
                wallets: allWallets,
                user_wallet: userWallet,
                business_wallet: businessWallet,
                canManageBusinessWallet,
            },
            wallets: allWallets,
        });

    } catch (error) {
        console.error("Get Wallet Error:", error);
        res.status(500).json({ success: false, error: "Failed to fetch wallet" });
    }
});

/**
 * @swagger
 * /wallet/history:
 *   get:
 *     summary: Paginated wallet transaction history with filters and CSV export
 *     tags: [Wallet]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: wallet_id
 *         schema: { type: string }
 *         description: Filter by specific wallet
 *       - in: query
 *         name: direction
 *         schema: { type: string, enum: [credit, debit] }
 *       - in: query
 *         name: type
 *         schema: { type: string }
 *         description: Transaction type filter (wallet_funding, transfer, fee, adjustment, platform)
 *       - in: query
 *         name: search
 *         schema: { type: string }
 *         description: Search reference / description / transaction ID
 *       - in: query
 *         name: min_amount / max_amount / start_date / end_date
 *         schema: { type: string }
 *       - in: query
 *         name: format
 *         schema: { type: string, enum: [json, csv] }
 *     responses:
 *       200:
 *         description: Transaction history
 */
router.get("/history", authenticateToken, async (req: AuthenticatedRequest, res) => {
    try {
        const userId = req.user!.userId;
        const businessId = req.user!.businessId;
        const {
            wallet_id, direction, type, search,
            min_amount, max_amount, start_date, end_date,
            page = "1", limit = "20", format = "json",
        } = req.query as Record<string, string>;
        // The web client has always sent `walletId`; honour both spellings so
        // the wallet filter actually filters (it was silently ignored before).
        const q = req.query as Record<string, string>;
        const walletIdParam = wallet_id || q.walletId || "";
        // Same story for the camelCase amount/date filters sent by the web UI.
        const minAmountParam = min_amount || q.minAmount || "";
        const maxAmountParam = max_amount || q.maxAmount || "";
        const startDateParam = start_date || q.startDate || "";
        const endDateParam = end_date || q.endDate || "";

        // PRODUCT RULE — history is private: "every user's, wallet's, and
        // transaction history is separate for themselves". The business wallet
        // and business-level ledger rows are visible to the ACTUAL BUSINESS
        // OWNER only — an invited 'admin'-role team member must NOT see the
        // business wallet ledger (or its subscription/fee rows) in their own
        // history. Ownership is resolved from businesses.owner_id (the source
        // of truth), NOT from users.role (where 'admin' merely means invited
        // staff). Personal users (no businessId) keep the current behavior —
        // the business branch below simply never matches for them.
        let isBusinessOwner = false;
        if (businessId) {
            const ownerRes = await query(`SELECT owner_id FROM businesses WHERE id = $1`, [businessId]).catch(() => ({ rows: [] as any[] }));
            isBusinessOwner = !!ownerRes.rows[0]?.owner_id && String(ownerRes.rows[0].owner_id) === String(userId);
        }

        // Resolve the wallets visible to this user: their own personal
        // wallets, plus the business wallet for the OWNER only.
        const walletParams: any[] = [userId];
        let walletSql = `SELECT id, currency, balance FROM wallets WHERE user_id = $1`;
        if (isBusinessOwner && businessId) {
            walletSql += ` OR business_id = $2`;
            walletParams.push(businessId);
        }
        const walletsRes = await query(walletSql, walletParams);
        const walletIds = walletsRes.rows.map((w: any) => w.id);
        if (walletIds.length === 0) {
            return res.json({ success: true, data: [], wallets: [], pagination: { total: 0, page: 1, limit: Number(limit), totalPages: 0 } });
        }

        // Cheap sweep-on-read: pending card fundings older than 24h expire so
        // abandoned checkouts never show as eternally "pending" in the UI.
        await expireStalePendingFundings(walletIds);

        const params: any[] = [];
        let sql = `SELECT t.*, w.currency AS wallet_currency, w.balance AS wallet_balance
                   FROM transactions t
                   LEFT JOIN wallets w ON w.id = t.wallet_id
                   WHERE (t.wallet_id = ANY($1)`;
        params.push(walletIds);
        if (isBusinessOwner) {
            sql += ` OR (t.business_id = $2 AND t.transaction_type IN ('subscription','fee') AND t.wallet_id IS NULL)`;
            params.push(businessId);
        }
        sql += `)
                     -- Fee mirror rows (ref-FEE, wallet-scoped) are NOT
                     -- standalone history entries: the fee displays on its
                     -- parent transaction's detail row (owner directive).
                     -- Revenue-ledger fee rows (wallet_id IS NULL, business
                     -- admin view above) are unaffected.
                     AND NOT (t.transaction_type = 'fee' AND t.wallet_id IS NOT NULL)`;
        let idx = params.length + 1;

        if (walletIdParam && walletIds.includes(walletIdParam)) {
            sql += ` AND t.wallet_id = $${idx}`;
            params.push(walletIdParam);
            idx++;
        }
        // Wallet-GROUP filters (Transactions page wallet picker): NGN, USDT,
        // USDC, or the aggregated "stablecoin" (USDT + USDC together).
        const walletGroup = String((req.query as Record<string, string>).wallet_group || "").toLowerCase();
        if (!walletIdParam && walletGroup) {
            if (walletGroup === "stablecoin") {
                sql += ` AND UPPER(w.currency) IN ('USDT','USDC')`;
            } else if (["ngn", "usdt", "usdc", "usd"].includes(walletGroup)) {
                sql += ` AND UPPER(w.currency) = $${idx}`;
                params.push(walletGroup.toUpperCase());
                idx++;
            }
        }
        if (direction === 'credit' || direction === 'debit') {
            sql += ` AND t.direction = $${idx}`;
            params.push(direction);
            idx++;
        }
        if (type) {
            sql += ` AND t.transaction_type = $${idx}`;
            params.push(type);
            idx++;
        }
        if (search) {
            sql += ` AND (t.reference ILIKE $${idx} OR t.description ILIKE $${idx} OR t.id::text ILIKE $${idx})`;
            params.push(`%${search}%`);
            idx++;
        }
        if (minAmountParam) {
            sql += ` AND t.amount >= $${idx}`;
            params.push(Number(minAmountParam));
            idx++;
        }
        if (maxAmountParam) {
            sql += ` AND t.amount <= $${idx}`;
            params.push(Number(maxAmountParam));
            idx++;
        }
        if (startDateParam) {
            sql += ` AND t.created_at >= $${idx}`;
            params.push(startDateParam);
            idx++;
        }
        if (endDateParam) {
            // inclusive of the whole end day
            sql += ` AND t.created_at < ($${idx}::timestamp + interval '1 day')`;
            params.push(endDateParam);
            idx++;
        }

        sql += ` ORDER BY t.created_at DESC`;

        // CSV export (respects the same filters, no pagination)
        if (format === 'csv') {
            const csvRes = await query(sql, params);
            const rows = csvRes.rows;
            const esc = (v: any) => {
                const s = v === null || v === undefined ? '' : String(v);
                return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
            };
            const header = ['Transaction ID', 'Reference', 'Date', 'Direction', 'Type', 'Amount', 'Currency', 'Status', 'Fee', 'Description'];
            const lines = [header.join(',')];
            for (const r of rows) {
                lines.push([
                    esc(r.id), esc(r.reference), esc(r.created_at), esc(r.direction), esc(r.transaction_type),
                    esc(r.amount), esc(r.currency || r.wallet_currency || 'NGN'), esc(r.status), esc(r.fee ?? 0), esc(r.description),
                ].join(','));
            }
            res.setHeader('Content-Type', 'text/csv; charset=utf-8');
            res.setHeader('Content-Disposition', `attachment; filename="wallet-transactions-${new Date().toISOString().slice(0, 10)}.csv"`);
            return res.send(lines.join('\n'));
        }

        const countRes = await query(`SELECT COUNT(*)::int AS total FROM (${sql}) sub`, params);
        const total = countRes.rows[0]?.total || 0;
        const pageNum = Math.max(1, parseInt(page) || 1);
        const lim = Math.min(Math.max(1, parseInt(limit) || 20), 200);
        sql += ` LIMIT $${idx} OFFSET $${idx + 1}`;
        params.push(lim, (pageNum - 1) * lim);

        const dataRes = await query(sql, params);

        res.json({
            success: true,
            data: dataRes.rows,
            wallets: walletsRes.rows,
            pagination: { total, page: pageNum, limit: lim, totalPages: Math.ceil(total / lim) },
        });
    } catch (error: any) {
        console.error("Wallet history error:", error);
        res.status(500).json({ success: false, error: "Failed to fetch wallet history" });
    }
});

/**
 * GET /wallet/limits — transaction limits for the CURRENT user (inflow +
 * outflow) with live usage. Powers the funding UIs (checkout + virtual
 * account) and the transfer UIs: they display the per-transaction, daily and
 * monthly tier limits before the user commits an amount.
 */
router.get("/limits", authenticateToken, async (req: AuthenticatedRequest, res) => {
    try {
        const businessId = req.user!.businessId || req.user!.userId;
        const info = await getBusinessLimitInfo(businessId);
        res.json({
            success: true,
            data: {
                ...info,
                // Explicit direction mapping so clients can label both rails.
                inflowLimits: info.limits,
                outflowLimits: info.limits,
            },
        });
    } catch (error: any) {
        console.error("Wallet limits error:", error);
        res.status(500).json({ success: false, error: error.message || "Failed to load transaction limits" });
    }
});

/**
 * @swagger
 * /wallet/fund/card:
 *   post:
 *     summary: Initiate wallet funding via Card
 *     tags: [Wallet]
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
 *               - wallet_id
 *             properties:
 *               amount:
 *                 type: number
 *               wallet_id:
 *                 type: string
 *               redirect_url:
 *                 type: string
 *     responses:
 *       200:
 *         description: Payment link generated
 */
router.post("/fund/card", authenticateToken, checkKycStatus, requireTeamPermission("manage_finance"), async (req: AuthenticatedRequest, res) => {
    try {
        const userId = req.user!.userId;
        const businessId = req.user!.businessId;
        const email = req.user!.email; // Note: AuthenticatedRequest interface needs to include email if we use it here.
        // Assuming user token payload includes email. Let's check verifyToken in services/auth.ts later. 
        // If not, we might need to fetch it.
        // But for now, let's stick to what was there, just fixing userId/businessId.
        
        const { amount, wallet_id, redirect_url, provider: requestedProvider } = req.body;

        if (!amount || amount <= 0) {
            return res.status(400).json({ success: false, error: "Invalid amount" });
        }
        if (!wallet_id) {
            return res.status(400).json({ success: false, error: "wallet_id is required" });
        }

        // Validate requested provider (allows the client to toggle e.g. to Flutterwave)
        if (requestedProvider && !getAvailableProviders().includes(requestedProvider)) {
            return res.status(400).json({ success: false, error: `Unsupported payment provider: ${requestedProvider}` });
        }

        // Check wallet exists and user has access
        const walletRes = await query(`SELECT * FROM wallets WHERE id = $1`, [wallet_id]);
        if (walletRes.rows.length === 0) {
            return res.status(404).json({ success: false, error: "Wallet not found" });
        }
        const wallet = walletRes.rows[0];
        
        // Verify access to the wallet
        if (wallet.user_id && wallet.user_id !== userId) {
            return res.status(403).json({ success: false, error: "You do not have access to this wallet" });
        }
        if (wallet.business_id && wallet.business_id !== businessId) {
            return res.status(403).json({ success: false, error: "You do not have access to this business wallet" });
        }

        // INFLOW TRANSACTION LIMIT (both directions are governed by the same
        // registration-category tier): reject BEFORE the payment session is
        // created so the user can never pay more than their tier allows.
        const walletCurrency0 = String(wallet.currency || 'NGN').toUpperCase();
        // STABLECOIN CARD FUNDING: Flutterwave checkout supports NGN/USD/GBP/EUR
        // but NOT USDT/USDC — a USDT checkout can never be paid (production
        // incident FUND-d2c76dad-1794012978796: 'couldn't be processed').
        // Stablecoin wallets are therefore charged in USD and credited 1:1
        // (1 USD = 1 coin unit) on confirmation. The client may send an NGN
        // amount (body.currency === 'NGN') — it is converted with the live
        // Flutterwave rate first.
        const bodyCurrency = String((req.body as any)?.currency || '').toUpperCase();
        const isStablecoinWallet = ['USDT', 'USDC'].includes(walletCurrency0);
        const fundingLimit = await checkFundingLimit(
            { businessId: wallet.business_id, userId: wallet.user_id || userId, ownerKey: businessId || userId },
            Number(amount),
            { currency: bodyCurrency === 'NGN' ? 'NGN' : walletCurrency0 },
        );
        if (!fundingLimit.ok) {
            return res.status(403).json({
                success: false,
                error: fundingLimit.error,
                code: fundingLimit.code,
                data: { limits: fundingLimit.data },
            });
        }

        // Amount + currency the checkout is denominated in. NGN wallets keep
        // the exact pre-stablecoin behaviour (amount as sent, provider default
        // NGN). Stablecoin wallets charge USD: the request amount is already
        // the coin-unit target (1 USD = 1 coin), unless the client explicitly
        // sent NGN — then it is converted to its USD value.
        let chargeAmount = Number(amount);
        const chargeCurrency = isStablecoinWallet ? 'USD' : walletCurrency0;
        let conversionInfo: Record<string, any> | null = null;
        if (isStablecoinWallet) {
            if (bodyCurrency === 'NGN') {
                const { getRate: flwGetRate } = await import('../services/flutterwave');
                const usdValue = await flwGetRate('NGN', 'USD', chargeAmount);
                chargeAmount = Math.round(Number(usdValue) * 100) / 100;
                conversionInfo = { source_currency: 'NGN', source_amount: Number(amount) };
            }
            conversionInfo = {
                ...(conversionInfo || {}),
                target_currency: walletCurrency0,
                target_amount: chargeAmount, // 1 USD = 1 coin unit (bookkeeping)
                usd_to_coin_rate: 1,
                checkout_currency: 'USD',
            };
        }

        // Calculate Fee for Funding via Card
        const fee = await calculateFee(chargeAmount, 'funding_card');
        // CURRENCY-SAFE FEE: fee_configurations rows carry their own currency
        // (prod 'funding_card' is NGN) but calculateFee() returns the raw
        // config number. On a USD stablecoin checkout that would turn a flat
        // ₦50 config into a $50 charge. Convert NGN-denominated fee results
        // to USD here: flat/conditional/range values convert wholesale; for
        // percentage_cap the percentage part is currency-neutral, only the
        // NGN cap converts (and only when it actually capped the fee).
        let feeAmount = Number(fee);
        if (chargeCurrency === 'USD' && feeAmount > 0) {
            const feeCfg = await getFeeConfiguration('funding_card');
            if (feeCfg && String(feeCfg.currency || 'NGN').toUpperCase() === 'NGN') {
                const { getRate: flwGetRate } = await import('../services/flutterwave');
                if (feeCfg.config_type === 'percentage_cap') {
                    const pct = Number(feeCfg.config?.percentage || 0);
                    const cap = Number(feeCfg.config?.cap || 0);
                    const pctFee = Number(chargeAmount) * (pct / 100);
                    feeAmount = cap > 0 && pctFee >= cap
                        ? Math.round((await flwGetRate('NGN', 'USD', cap)) * 100) / 100
                        : Math.round(pctFee * 100) / 100;
                } else {
                    feeAmount = Math.round((await flwGetRate('NGN', 'USD', feeAmount)) * 100) / 100;
                }
            }
        }
        const totalAmount = Number(chargeAmount) + feeAmount;

        // Generate Reference
        const reference = `FUND-${wallet_id.substring(0, 8)}-${Date.now()}-${userId.substring(0, 8)}`;
        
        // Convert total amount to minor unit (kobo)
        const amountMinor = toMinorUnit(totalAmount);

        // Initiate Payment
        // Callback URL should point to backend verification endpoint
        // Use dynamic host detection to support any port
        const baseUrl = process.env.API_URL || process.env.APP_URL || `${req.protocol}://${req.get('host')}`;
        let callbackUrl = `${baseUrl}/api/wallet/verify`;

        // Determine client redirect URL: explicitly provided > Origin header
        const clientRedirectUrl = redirect_url || req.get('origin');

        if (clientRedirectUrl) {
             callbackUrl += `?redirect_url=${encodeURIComponent(clientRedirectUrl)}`;
        }
        
        const provider = await resolveProvider(requestedProvider);
        
        // Resolve the real user email (token payload does not carry it)
        let userEmail = email || null;
        if (!userEmail) {
            const userRes = await query(`SELECT email FROM users WHERE id = $1`, [userId]);
            userEmail = userRes.rows[0]?.email || null;
        }
        
        // Use object parameter for initiatePayment.
        // NOTE: currency is ONLY passed for the stablecoin→USD checkout; every
        // other provider/wallet keeps the exact payload it has always sent
        // (provider defaults to NGN) so existing rails are untouched.
        const paymentResponse = await provider.initiatePayment({
            email: userEmail || "customer@metroflow.app",
            amount: amountMinor,
            ...(isStablecoinWallet ? { currency: chargeCurrency } : {}),
            reference,
            callbackUrl
        });

        let isSuccess = false;
        let paymentUrl = null;
        
        if (provider.name === 'squad') {
            isSuccess = paymentResponse.status === 200 && paymentResponse.success;
            paymentUrl = paymentResponse.data.checkout_url;
        } else if (provider.name === 'flutterwave') {
            isSuccess = !!paymentResponse.success && !!(paymentResponse.data?.checkout_url || paymentResponse.data?.link);
            paymentUrl = paymentResponse.data?.checkout_url || paymentResponse.data?.link;
        } else if (provider.name === 'monnify') {
            isSuccess = paymentResponse.success;
            paymentUrl = paymentResponse.data?.checkout_url;
        }

        if (isSuccess && paymentUrl) {
            // Transaction row currency = the currency the CHECKOUT is
            // denominated in (NOT necessarily the wallet currency):
            //  - NGN wallet  → 'NGN', amount as sent (behaviour unchanged).
            //  - USDT/USDC   → 'USD', amount = USD value charged; the target
            //    wallet currency + conversion info ride in provider_metadata
            //    so the webhook/verify credit path routes the 1:1 coin credit.
            const rowCurrency = isStablecoinWallet ? 'USD' : walletCurrency0;
            await query(
                `INSERT INTO transactions 
                 (business_id, user_id, amount, currency, status, reference, type, description, transaction_type, wallet_id, direction, fee, payment_provider, provider_metadata)
                 VALUES ($1, $2, $3, $4, 'pending', $5, 'credit', 'Wallet Funding via Card', 'wallet_funding', $6, 'credit', $7, $8, $9)`,
                [wallet.business_id, wallet.user_id, chargeAmount, rowCurrency, reference, wallet.id, fee, provider.name, conversionInfo ? JSON.stringify(conversionInfo) : null]
            );

            // Attach the user's live limits so the funding UI can display the
            // inflow/outflow tiers alongside the payment sheet.
            const limitInfo = await getBusinessLimitInfo(wallet.business_id || businessId || userId).catch(() => null);

            res.json({ success: true, payment_url: paymentUrl, reference, fee, total_amount: totalAmount, limits: limitInfo });
        } else {
            const errorMessage = provider.name === 'squad' 
                ? paymentResponse.message 
                : paymentResponse.message || "Failed to initiate payment";
            res.status(400).json({ success: false, error: errorMessage });
        }

    } catch (error: any) {
        console.error("Fund Wallet Error:", error);
        res.status(500).json({ success: false, error: error.message || "Failed to initiate funding" });
    }
});

/**
 * @swagger
 * /wallet/business/create:
 *   post:
 *     summary: Create Business Virtual Account (Wallet)
 *     tags: [Wallet]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               gtb_account_number:
 *                 type: string
 *               business_name:
 *                 type: string
 *     responses:
 *       200:
 *         description: Business Wallet created
 */

/**
 * @swagger
 * /wallet/swap:
 *   post:
 *     summary: Swap between own wallets (USD <-> NGN) at the live Flutterwave rate
 *     tags: [Wallet]
 *     security:
 *       - bearerAuth: []
 */
router.post("/swap", authenticateToken, checkSubscriptionStatus, async (req: AuthenticatedRequest, res) => {
    try {
        const userId = req.user!.userId;
        const businessId = req.user!.businessId || null;
        const { from_wallet_id, to_wallet_id, amount, pin } = req.body || {};
        const amt = Math.round(Number(amount) * 100) / 100;
        if (!from_wallet_id || !to_wallet_id) {
            return res.status(400).json({ success: false, error: "Both wallets are required" });
        }
        if (from_wallet_id === to_wallet_id) {
            return res.status(400).json({ success: false, error: "Pick two different wallets" });
        }
        if (!Number.isFinite(amt) || amt <= 0) {
            return res.status(400).json({ success: false, error: "Enter a valid amount" });
        }
        const wRes = await query(
            `SELECT id, user_id, business_id, currency, balance, status FROM wallets
             WHERE id IN ($1, $2)`,
            [from_wallet_id, to_wallet_id]
        );
        const from = wRes.rows.find(w => w.id === from_wallet_id);
        const to = wRes.rows.find(w => w.id === to_wallet_id);
        if (!from || !to) return res.status(404).json({ success: false, error: "Wallet not found" });
        const owns = (w: any) =>
            w.user_id === userId ||
            (businessId && w.business_id === businessId);
        if (!owns(from) || !owns(to)) {
            return res.status(403).json({ success: false, error: "You can only swap between your own wallets" });
        }
        // BUSINESS-WALLET GATE: only the business OWNER may move business
        // funds via swap. Invited members previously passed owns() for any
        // wallet of their business and could swap business NGN straight into
        // their own personal wallet — bypassing the transfer pipeline's fraud
        // gate (member self-enrichment side door). Members move business
        // money through /transfers/* (permission + fraud gate + PIN) instead.
        if (from.business_id || to.business_id) {
            const ownerRes = await query(`SELECT owner_id FROM businesses WHERE id = $1`, [businessId]).catch(() => ({ rows: [] as any[] }));
            const ownerId = ownerRes.rows[0]?.owner_id;
            if (!businessId || !ownerId || String(ownerId) !== String(userId)) {
                return res.status(403).json({ success: false, error: "Only the business owner can swap business wallet funds" });
            }
        }
        if (String(from.currency).toUpperCase() === String(to.currency).toUpperCase()) {
            return res.status(400).json({ success: false, error: "Choose wallets in different currencies" });
        }
        if (from.status !== 'active' || to.status !== 'active') {
            return res.status(400).json({ success: false, error: "Both wallets must be active" });
        }

        // PIN gate (wallet decides personal vs business hash)
        const { verifyTransactionPin } = await import("../features/personal/personal-utils");
        const pinCheck = await verifyTransactionPin(
            typeof pin === "string" ? pin : undefined,
            { userId, businessId, wallet: from as any }
        );
        if (!pinCheck.ok) {
            return res.status(400).json({ success: false, error: pinCheck.error, code: pinCheck.code });
        }

        // Live rate via the platform FX desk (admin-toggleable: Flutterwave
        // default, Sogo fallback — see services/fx.ts).
        const fx = await import("../services/fx");
        const fromCur = String(from.currency).toUpperCase();
        const toCur = String(to.currency).toUpperCase();
        let rate: number;
        try {
            // NOTE: unit rate — the caller multiplies by the swap amount.
            rate = await fx.getRate(fromCur, toCur, 1);
        } catch (e: any) {
            return res.status(503).json({ success: false, error: "Live exchange rate unavailable — try again shortly." });
        }
        const fee = await calculateFee(amt, "swap");
        const converted = Math.round(amt * rate * 100) / 100;
        const debitTotal = Math.round((amt + fee) * 100) / 100;
        if (Number(from.balance) < debitTotal) {
            return res.status(400).json({
                success: false, code: "INSUFFICIENT_BALANCE",
                error: `This swap needs ${(fee > 0 ? `${amt.toLocaleString()} + ${fee.toLocaleString()} fee` : amt.toLocaleString())} ${fromCur}.`,
            });
        }
        const reference = `SWAP-${Date.now()}-${Math.floor(Math.random() * 100000)}`;
        const debit = await query(
            `UPDATE wallets SET balance = balance - $1, updated_at = CURRENT_TIMESTAMP
             WHERE id = $2 AND balance >= $1 AND status = 'active' RETURNING balance`,
            [debitTotal, from.id]
        );
        if (debit.rows.length === 0) {
            return res.status(400).json({ success: false, code: "INSUFFICIENT_BALANCE", error: "Insufficient balance" });
        }
        await query(
            `UPDATE wallets SET balance = balance + $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2`,
            [converted, to.id]
        );
        await query(
            `INSERT INTO transactions
               (business_id, user_id, amount, currency, status, reference, type, description,
                transaction_type, wallet_id, direction, fee)
             VALUES ($1,$2,$3,$4,'success',$5,'debit',$6,'swap',$7,'debit',$8)`,
            [from.business_id || businessId, userId, debitTotal, fromCur, reference,
             `Swap ${amt.toLocaleString()} ${fromCur} → ${converted.toLocaleString()} ${toCur} @ ${rate}`, from.id, fee]
        );
        await query(
            `INSERT INTO transactions
               (business_id, user_id, amount, currency, status, reference, type, description,
                transaction_type, wallet_id, direction, fee)
             VALUES ($1,$2,$3,$4,'success',$5,'credit',$6,'swap',$7,'credit',0)`,
            [to.business_id || businessId, userId, converted, toCur, `${reference}-IN`,
             `Swap received ${converted.toLocaleString()} ${toCur}`, to.id]
        );

        res.json({
            success: true,
            message: `Swapped ${amt.toLocaleString()} ${fromCur} to ${converted.toLocaleString()} ${toCur}`,
            data: {
                from: { debited: debitTotal, currency: fromCur },
                to: { credited: converted, currency: toCur },
                rate,
                fee,
                reference,
            },
        });
    } catch (error: any) {
        console.error("Wallet swap error:", error?.message);
        res.status(500).json({ success: false, error: "Swap failed — please try again" });
    }
});

router.post("/business/create", authenticateToken, checkKycStatus, async (req: AuthenticatedRequest, res) => {
    try {
        const userId = req.user!.userId;
        const businessId = req.user!.businessId;
        const { gtb_account_number } = req.body;

        // Verify Permission
        const roleCheck = await query(`SELECT role, bvn, nin, phone_number FROM users WHERE id = $1`, [userId]);
        if (roleCheck.rows[0]?.role !== 'owner') {
            return res.status(403).json({ success: false, error: "Only business owner can create business wallet" });
        }

        const user = roleCheck.rows[0];

        if (!user.bvn) {
            return res.status(400).json({ success: false, error: "Owner must complete KYC (BVN) first" });
        }

        // Always resolve the authoritative business name from the DB (falls
        // back to the request body, never to the BVN personal name).
        const bizRes = await query(`SELECT name FROM businesses WHERE id = $1`, [businessId]);
        const businessName = (bizRes.rows[0]?.name || req.body.business_name || '').trim();
        if (!businessName) {
            return res.status(400).json({ success: false, error: "Business name is required to create a business virtual account" });
        }

        // Check if wallet already exists
        const walletCheck = await query(`SELECT * FROM wallets WHERE business_id = $1`, [businessId]);
        let walletId;

        if (walletCheck.rows.length === 0) {
            // Create wallet row if not exists
            const w = await query(
                `INSERT INTO wallets (business_id, status) VALUES ($1, 'active') RETURNING id`,
                [businessId]
            );
            walletId = w.rows[0].id;
        } else {
            walletId = walletCheck.rows[0].id;
            if (walletCheck.rows[0].virtual_account_number) {
                return res.status(400).json({ success: false, error: "Business Virtual Account already exists" });
            }
        }

        // Admin-managed ACTIVE provider (system_settings) — the old no-arg
        // getProvider() ignored the admin dashboard toggle and fell back to
        // DEFAULT_PAYMENT_PROVIDER (Monnify), which is exactly why freshly
        // generated business VAs landed on Monnify while Flutterwave was set
        // active. resolveProvider() is async (DB read) on purpose.
        const provider = await resolveProvider();
        
        // Prepare provider payload
        const vaData = {
            bvn: user.bvn,
            nin: user.nin || "12345678901", // Monnify requires NIN
            businessName,
            customerIdentifier: `BIZ-${businessId.substring(0, 8)}`,
            phoneNumber: user.phone_number || "08000000000",
            beneficiaryAccount: gtb_account_number || "0000000000" // GTB Account provided by user (Squad only)
        };

        const vaResponse = await provider.createBusinessVirtualAccount(vaData);

        let isSuccess = false;
        let vaNumber: string | null = null;
        let bankCode = '058';
        // The account display name must always be the BUSINESS name (never the
        // personal name pulled from the BVN by the provider).
        let accountName = businessName;
        
        if (provider.name === 'squad') {
            isSuccess = vaResponse.success && vaResponse.data;
            if (isSuccess) {
                vaNumber = vaResponse.data.virtual_account_number;
                bankCode = vaResponse.data.bank_code;
            }
        } else if (provider.name === 'monnify') {
            isSuccess = vaResponse.requestSuccessful;
            if (isSuccess) {
                const accounts = vaResponse.responseBody?.accounts;
                if (accounts && accounts.length > 0) {
                    vaNumber = accounts[0].accountNumber;
                    bankCode = accounts[0].bankCode;
                }
            }
        } else if (provider.name === 'flutterwave') {
            // Flutterwave envelope: { status: 'success', data: { account_number, bank_name, ... } }
            isSuccess = vaResponse?.status === 'success' && !!vaResponse?.data?.account_number;
            if (isSuccess) {
                vaNumber = String(vaResponse.data.account_number);
                bankCode = vaResponse.data.bank_code || vaResponse.data.bank_name || '058';
                if (vaResponse.data.bank_code && /^[A-Z0-9]{3,10}$/i.test(vaResponse.data.bank_code)) {
                    bankCode = vaResponse.data.bank_code;
                }
            }
        } else {
            // Generic provider fallback: { success, data: { account_number } }
            isSuccess = (vaResponse?.success || vaResponse?.status === 'success') && !!vaResponse?.data?.account_number;
            if (isSuccess) {
                vaNumber = String(vaResponse.data.account_number);
            }
        }

        if (isSuccess && vaNumber) {
             await query(
                `UPDATE wallets SET 
                    virtual_account_number = $1, 
                    bank_code = $2, 
                    account_name = $3, 
                    customer_identifier = $4,
                    beneficiary_account = $5,
                    payment_provider = $6
                 WHERE id = $7`,
                [
                    vaNumber, 
                    bankCode, 
                    accountName,
                    `BIZ-${businessId.substring(0, 8)}`,
                    gtb_account_number,
                    provider.name,
                    walletId
                ]
            );
            
            res.json({ success: true, message: "Business Wallet created successfully", data: { ...(vaResponse.responseBody || vaResponse.data || {}), account_name: accountName } });
        } else {
            const errorMessage = provider.name === 'squad' 
                ? vaResponse.message 
                : vaResponse.responseMessage || vaResponse.message || "Failed to create Virtual Account";
            res.status(400).json({ success: false, error: errorMessage });
        }

    } catch (error: any) {
        console.error("Create Business Wallet Error:", error);
        res.status(500).json({ success: false, error: error.message || "Failed to create business wallet" });
    }
});

/**
 * Regenerate the business virtual account. For existing users whose VA was
 * created with their personal (BVN) name, this recreates it so the account
 * name reflects the business name. Owner-only, best-effort provider call.
 */
router.post("/business/regenerate-va", authenticateToken, checkKycStatus, requireTeamPermission("manage_finance"), async (req: AuthenticatedRequest, res) => {
    try {
        const userId = req.user!.userId;
        const businessId = req.user!.businessId;

        const roleCheck = await query(`SELECT role, bvn, nin, phone_number FROM users WHERE id = $1`, [userId]);
        if (roleCheck.rows[0]?.role !== 'owner') {
            return res.status(403).json({ success: false, error: "Only business owner can regenerate the business virtual account" });
        }
        const user = roleCheck.rows[0];
        if (!user.bvn) {
            return res.status(400).json({ success: false, error: "Owner must complete KYC (BVN) first" });
        }

        const bizRes = await query(`SELECT name FROM businesses WHERE id = $1`, [businessId]);
        const businessName = (bizRes.rows[0]?.name || '').trim();
        if (!businessName) {
            return res.status(400).json({ success: false, error: "Business name not found" });
        }

        const walletRes = await query(`SELECT * FROM wallets WHERE business_id = $1 LIMIT 1`, [businessId]);
        if (walletRes.rows.length === 0) {
            return res.status(404).json({ success: false, error: "No wallet found for this business" });
        }
        const wallet = walletRes.rows[0];

        // Same fix as /business/create: regenerate MUST honour the
        // admin-managed active provider, not the env default.
        const provider = await resolveProvider();
        const vaData = {
            bvn: user.bvn,
            nin: user.nin || "12345678901",
            businessName,
            customerIdentifier: `BIZ-${businessId.substring(0, 8)}`,
            phoneNumber: user.phone_number || "08000000000",
            beneficiaryAccount: wallet.beneficiary_account || "0000000000",
        };

        const vaResponse = await provider.createBusinessVirtualAccount(vaData);

        let isSuccess = false;
        let vaNumber: string | null = null;
        let bankCode = '058';

        if (provider.name === 'squad') {
            isSuccess = vaResponse.success && vaResponse.data;
            if (isSuccess) {
                vaNumber = vaResponse.data.virtual_account_number;
                bankCode = vaResponse.data.bank_code;
            }
        } else if (provider.name === 'monnify') {
            isSuccess = vaResponse.requestSuccessful;
            if (isSuccess) {
                const accounts = vaResponse.responseBody?.accounts;
                if (accounts && accounts.length > 0) {
                    vaNumber = accounts[0].accountNumber;
                    bankCode = accounts[0].bankCode;
                }
            }
        } else if (provider.name === 'flutterwave') {
            isSuccess = vaResponse?.status === 'success' && !!vaResponse?.data?.account_number;
            if (isSuccess) {
                vaNumber = String(vaResponse.data.account_number);
                if (vaResponse.data.bank_code && /^[A-Z0-9]{3,10}$/i.test(vaResponse.data.bank_code)) {
                    bankCode = vaResponse.data.bank_code;
                }
            }
        }

        if (isSuccess && vaNumber) {
            await query(
                `UPDATE wallets SET virtual_account_number = $1, bank_code = $2, account_name = $3, payment_provider = $4, updated_at = CURRENT_TIMESTAMP WHERE id = $5`,
                [vaNumber, bankCode, businessName, provider.name, wallet.id],
            );
            res.json({
                success: true,
                message: "Business virtual account regenerated with the business name",
                data: { account_number: vaNumber, bank_code: bankCode, account_name: businessName, provider: provider.name },
            });
        } else {
            const errorMessage = vaResponse?.responseMessage || vaResponse?.message || "Failed to regenerate virtual account";
            res.status(400).json({ success: false, error: errorMessage });
        }
    } catch (error: any) {
        console.error("Regenerate Business VA Error:", error);
        res.status(500).json({ success: false, error: error.message || "Failed to regenerate business virtual account" });
    }
});

/**
 * @swagger
 * /wallet/verify:
 *   get:
 *     summary: Verify payment transaction
 *     tags: [Wallet]
 *     parameters:
 *       - in: query
 *         name: reference
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Payment verified successfully
 */
router.get("/verify", async (req, res) => {
    try {
        // Flutterwave's standard redirect appends `tx_ref` (NOT `reference`)
        // to the callback URL — accept both so the browser-facing callback
        // never dead-ends on a missing-reference error page.
        const queryReference = req.query.reference || req.query.tx_ref;
        const reference = typeof queryReference === 'string' ? queryReference : undefined;
        const redirect_url = req.query.redirect_url;
        
        if (!reference) {
            return res.status(400).send(`
                <html>
                    <body style="font-family: sans-serif; text-align: center; padding: 50px;">
                        <h1 style="color: red;">Error</h1>
                        <p>Transaction reference is required</p>
                        <p style="color:#888;">This page does not require a login token.</p>
                    </body>
                </html>
            `);
        }

        const clientAppUrl = (redirect_url as string) || process.env.CLIENT_URL || process.env.CLIENT_APP_URL || process.env.APP_BASE_URL || process.env.APP_URL;
        if (!clientAppUrl) {
            return res.status(500).send(`
                <html>
                    <body style="font-family: sans-serif; text-align: center; padding: 50px;">
                        <h1 style="color: red;">Error</h1>
                        <p>CLIENT_URL environment variable is not set</p>
                    </body>
                </html>
            `);
        }

        // Build the client-facing redirect URL. The client may pass either:
        //  - a bare origin (https://app.example.com)  -> we append /wallet + params
        //  - a specific landing path (https://app.example.com/payment/callback) -> we only append params
        const buildClientRedirect = (status: string, withToken: boolean, token?: string) => {
            let base = clientAppUrl.replace(/\/+$/, "");
            let hasLandingPath = false;
            try {
                const parsed = new URL(clientAppUrl);
                hasLandingPath = parsed.pathname && parsed.pathname !== "/";
            } catch {
                // Not an absolute URL (e.g. relative base) - treat as origin
                hasLandingPath = false;
            }
            // Bare origins land on the dedicated client callback route,
            // which knows how to re-verify and display the outcome.
            if (!hasLandingPath) base += `/payment/callback`;
            const params = new URLSearchParams({ status, reference });
            if (withToken && token) params.set("token", token);
            return `${base}?${params.toString()}`;
        };

        // 1. Check local transaction status first
        const txRes = await query(`SELECT * FROM transactions WHERE reference = $1`, [reference]);
        
        if (txRes.rows.length === 0) {
            return res.status(404).send(`
                <html>
                    <body style="font-family: sans-serif; text-align: center; padding: 50px;">
                        <h1 style="color: orange;">Transaction Not Found</h1>
                        <p>We could not find a transaction with this reference.</p>
                        <p style="color:#888;">No token is required on this page.</p>
                        <a href="${clientAppUrl}" style="display: inline-block; padding: 10px 20px; background: #007bff; color: white; text-decoration: none; border-radius: 5px; margin-top: 20px;">Return to App</a>
                    </body>
                </html>
            `);
        }

        const transaction = txRes.rows[0];

        // Check if settlement exists
        let settlementRes = await query(`SELECT * FROM settlements WHERE transaction_id = $1`, [transaction.id]);
        let settlement = settlementRes.rows[0];

        if (transaction.status === 'success') {
             // If settlement is also settled (or missing and we assume success), redirect
             if (!settlement || settlement.status === 'settled') {
                 const token = await generateToken(transaction.user_id, transaction.business_id);
                 const redirectTarget = buildClientRedirect('success', true, token);
                 return res.send(`
                    <html>
                        <head>
                            <meta http-equiv="refresh" content="3;url=${redirectTarget}" />
                        </head>
                        <body style="font-family: sans-serif; text-align: center; padding: 50px;">
                            <div style="margin-bottom: 20px;">
                                <div style="border: 4px solid #f3f3f3; border-top: 4px solid #28a745; border-radius: 50%; width: 40px; height: 40px; animation: spin 1s linear infinite; margin: 0 auto;"></div>
                            </div>
                            <h1 style="color: green;">Payment Successful</h1>
                            <p>Your wallet has been funded.</p>
                            <p>Redirecting you back to the app...</p>
                            <a href="${redirectTarget}" style="display: inline-block; padding: 10px 20px; background: #28a745; color: white; text-decoration: none; border-radius: 5px; margin-top: 20px;">Return to App</a>
                            <style>
                                @keyframes spin { 0% { transform: rotate(0deg); } 100% { transform: rotate(360deg); } }
                            </style>
                        </body>
                    </html>
                `);
             }
        }

        // 2. Get provider from transaction or use default
        const provider = await resolveProvider(transaction.payment_provider);
        
        // 3. Verify with provider (verification MUST succeed before crediting)
        let verifyResponse;
        let verifyNotFound = false;
        try {
            verifyResponse = await provider.verifyPayment(reference);
        } catch (err: any) {
            console.error(`${provider.name} Verification Failed:`, err);
            // A cancelled/abandoned checkout has no completed provider transaction.
            const notFound = /no transaction|not found|could not be found|does not exist/i.test(err?.message || '')
                || err?.response?.status === 404;
            if (notFound && transaction.status !== 'success') {
                // Mark cancelled locally (idempotent) and show a friendly page
                await query(
                    `UPDATE transactions SET status = 'cancelled', updated_at = NOW() WHERE id = $1 AND status NOT IN ('success','cancelled')`,
                    [transaction.id],
                ).catch(() => {});
                const cancelledTarget = buildClientRedirect('cancelled', false);
                return res.send(`
                    <html>
                        <body style="font-family: sans-serif; text-align: center; padding: 50px;">
                            <div style="margin-bottom: 20px; font-size: 48px;">🚫</div>
                            <h1 style="color: #f59e0b;">Payment Cancelled</h1>
                            <p>You cancelled the payment before it was completed. No money was deducted from your account.</p>
                            <p>You can safely start the payment again at any time.</p>
                            <a href="${cancelledTarget}" style="display: inline-block; padding: 10px 20px; background: #f59e0b; color: white; text-decoration: none; border-radius: 5px; margin-top: 20px;">Return to App</a>
                        </body>
                    </html>
                `);
            }
        }
        
        // 4. Update Status based on provider response
        let isSuccess = false;
        if (provider.name === 'squad') {
            isSuccess = verifyResponse && verifyResponse.success && verifyResponse.data.transaction_status === 'success';
        } else if (provider.name === 'flutterwave') {
            // Flutterwave returns data.status === 'successful' for completed charges
            isSuccess = verifyResponse && verifyResponse.success &&
                ['successful', 'success'].includes(verifyResponse.data?.status);
            // Additional sanity check: amount/currency must match the recorded transaction
            if (isSuccess && verifyResponse.data) {
                const verifiedAmount = parseFloat(verifyResponse.data.amount);
                const expectedAmount = parseFloat(transaction.amount) + parseFloat(transaction.fee || 0);
                const verifiedCurrency = verifyResponse.data.currency || 'NGN';
                if (!Number.isNaN(verifiedAmount) && verifiedAmount + 0.01 < expectedAmount) {
                    console.error(`Flutterwave verify amount mismatch for ${reference}: expected >= ${expectedAmount}, got ${verifiedAmount}`);
                    isSuccess = false;
                }
                if (transaction.currency && verifiedCurrency !== transaction.currency) {
                    console.error(`Flutterwave verify currency mismatch for ${reference}: expected ${transaction.currency}, got ${verifiedCurrency}`);
                    isSuccess = false;
                }
            }
        } else if (provider.name === 'monnify') {
            isSuccess = verifyResponse && verifyResponse.success && verifyResponse.data?.paymentStatus === 'PAID';
        }
        
        if (isSuccess) {
            // INFLOW TRANSACTION LIMIT — second gate (the first runs at
            // /fund/card initiation). Limits can change or be consumed while
            // the checkout is open, so re-check at credit time. If the
            // collected amount now exceeds the tier, the wallet is NOT
            // credited: the transaction is failed and the money is refunded
            // to the payer (automatic where the provider supports it).
            {
                const ownerKey = transaction.business_id || transaction.user_id;
                const limitCheck = await checkFundingLimit(
                    {
                        businessId: transaction.business_id,
                        userId: transaction.user_id,
                        ownerKey,
                    },
                    Number(transaction.amount),
                    { currency: String(transaction.currency || 'NGN').toUpperCase() },
                );
                if (!limitCheck.ok) {
                    const providerTxId = provider.name === 'flutterwave'
                        ? (verifyResponse?.data?.id ?? null)
                        : (verifyResponse?.data?.id ?? verifyResponse?.data?.transactionReference ?? null);
                    const rejectRes = await rejectOverLimitFunding({
                        walletId: String(transaction.wallet_id),
                        businessId: transaction.business_id,
                        userId: transaction.user_id,
                        amount: Number(transaction.amount),
                        currency: String(transaction.currency || 'NGN').toUpperCase(),
                        reference,
                        provider: transaction.payment_provider || provider.name,
                        source: 'checkout',
                        providerTransactionId: providerTxId,
                        gatewayEvent: verifyResponse,
                        existingTransactionId: transaction.id,
                        limitResult: limitCheck,
                    });
                    const clientUrl = clientAppUrl;
                    return res.send(fundingRejectedHtml(limitCheck.error || 'Transaction limit exceeded', rejectRes.refund.success, clientUrl));
                }
            }

            // Create Settlement record if missing (Pending)
            if (!settlement) {
                 const sRes = await query(`
                    INSERT INTO settlements (transaction_id, business_id, user_id, amount, status)
                    VALUES ($1, $2, $3, $4, 'pending')
                    RETURNING *
                 `, [transaction.id, transaction.business_id, transaction.user_id, transaction.amount]);
                 settlement = sRes.rows[0];
            }

            // Perform Settlement
            const client = await pool.connect();
            try {
                await client.query('BEGIN');

                // 1. Credit User Wallet
                await client.query(
                    `UPDATE wallets SET balance = balance + $1, updated_at = NOW() WHERE id = $2`,
                    [transaction.amount, transaction.wallet_id]
                );

                // 2. Update Transaction to Success
                await client.query(
                    `UPDATE transactions SET status = 'success', updated_at = NOW() WHERE id = $1`,
                    [transaction.id]
                );

                // 3. Update Settlement to Settled
                await client.query(
                    `UPDATE settlements SET status = 'settled', updated_at = NOW() WHERE id = $1`,
                    [settlement.id]
                );

                await client.query('COMMIT');

                // 4. Platform ledger (owner invariant) — a funding event
                // produces exactly ONE platform-ledger row: a DEBIT of the
                // amount that lands in the user's wallet (platform ledger is
                // debited, user credited). The fee goes to the REVENUE ledger
                // only. Runs AFTER COMMIT: the ledger helpers use the
                // connection pool while `client` still held row locks on the
                // wallets row inside the settlement transaction. Every helper
                // is idempotent by reference, so a replayed verify callback
                // cannot duplicate rows (and the status guard above means
                // settlement only happens once).
                try {
                    const ledgerProvider = transaction.payment_provider || null;
                    const netAmount = Number(transaction.amount) || 0;
                    const feeAmount = Number(transaction.fee) || 0;

                    await debitPlatformWallet(
                        netAmount,
                        transaction.currency || 'NGN',
                        `${reference}-PLATFORM`,
                        'User Wallet Funding (Card)',
                        ledgerProvider,
                    );
                    // The fee lands in the revenue wallet —
                    // this writes the wallet_id-NULL revenue row that the
                    // admin Revenue Ledger history aggregates on.
                    if (feeAmount > 0) {
                        await creditRevenueWallet(
                            feeAmount,
                            transaction.currency || 'NGN',
                            reference,
                            'Wallet Funding Fee',
                            ledgerProvider,
                        );
                    }
                } catch (ledgerErr) {
                    // Never fail the user's funding because of a ledger write;
                    // the startup backfill reconciles any missing rows.
                    console.error('Card funding ledger entries failed:', ledgerErr);
                }
                
                // Send Success Email (Async)
                // sendEmail(...)
                
                const token = await generateToken(transaction.user_id, transaction.business_id);
                const redirectTarget = buildClientRedirect('success', true, token);
                return res.send(`
                    <html>
                        <head>
                            <meta http-equiv="refresh" content="3;url=${redirectTarget}" />
                        </head>
                        <body style="font-family: sans-serif; text-align: center; padding: 50px;">
                            <div style="margin-bottom: 20px;">
                                <div style="border: 4px solid #f3f3f3; border-top: 4px solid #28a745; border-radius: 50%; width: 40px; height: 40px; animation: spin 1s linear infinite; margin: 0 auto;"></div>
                            </div>
                            <h1 style="color: green;">Payment Successful</h1>
                            <p>Your wallet has been funded.</p>
                            <p>Redirecting you back to the app...</p>
                            <a href="${redirectTarget}" style="display: inline-block; padding: 10px 20px; background: #28a745; color: white; text-decoration: none; border-radius: 5px; margin-top: 20px;">Return to App</a>
                            <style>
                                @keyframes spin { 0% { transform: rotate(0deg); } 100% { transform: rotate(360deg); } }
                            </style>
                        </body>
                    </html>
                `);

            } catch (err) {
                await client.query('ROLLBACK');
                console.error("Settlement Transaction Failed:", err);
                
                const pendingTarget = buildClientRedirect('pending_settlement', false);
                return res.send(`
                    <html>
                        <body style="font-family: sans-serif; text-align: center; padding: 50px;">
                            <h1 style="color: orange;">Payment Successful, Settlement Pending</h1>
                            <p>We received your payment, but there was a delay in crediting your wallet.</p>
                            <p>The system will retry automatically, or an admin will process it shortly.</p>
                            <a href="${pendingTarget}" style="display: inline-block; padding: 10px 20px; background: #ffc107; color: black; text-decoration: none; border-radius: 5px; margin-top: 20px;">Return to App</a>
                        </body>
                    </html>
                `);
            } finally {
                client.release();
            }

        } else {
             // Verification failed or status is not success
             const failedTarget = buildClientRedirect('failed', false);
             return res.send(`
                <html>
                    <body style="font-family: sans-serif; text-align: center; padding: 50px;">
                        <h1 style="color: red;">Verification Failed</h1>
                        <p>We could not verify your payment. Please contact support if you have been debited.</p>
                        <a href="${failedTarget}" style="display: inline-block; padding: 10px 20px; background: #dc3545; color: white; text-decoration: none; border-radius: 5px; margin-top: 20px;">Return to App</a>
                    </body>
                </html>
            `);
        }

    } catch (error: any) {
        console.error("Verify Payment Error:", error);
        // Fallback to HTML if redirect fails or severe error
        res.status(500).send(`
            <html>
                <body style="font-family: sans-serif; text-align: center; padding: 50px;">
                    <h1 style="color: red;">System Error</h1>
                    <p>An unexpected error occurred during verification.</p>
                    <p>Please contact support.</p>
                </body>
            </html>
        `);
    }
});
export default router;