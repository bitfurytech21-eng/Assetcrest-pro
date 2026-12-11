import crypto from 'crypto';
import { and, desc, eq, ilike, or, sql } from 'drizzle-orm';
import { createPool, db, isDatabaseConfigured } from './index.ts';
import {
  cryptoWallets,
  emailVerifications,
  investments,
  locationLogs,
  passwordResets,
  platformSettings,
  tickets,
  transactions,
  transferRequests,
  users,
  type DbCryptoBalances,
  type DbJointOwnerDetails,
  type DbKycSubmission,
} from './schema.ts';
import { hashPassword, hashToken, verifyPassword } from '../lib/auth-session.ts';

export type WalletStatus = 'Active' | 'Inactive' | 'Maintenance';
export type KycStatus = 'Unverified' | 'Pending' | 'Approved' | 'Rejected';
export type CryptoAssetSymbol = 'USD' | 'USDC' | 'ETH' | 'BTC' | 'USDT' | 'BNB' | 'SOL' | 'XRP';

export interface PublicUserAccount {
  id: string;
  username?: string;
  name: string;
  email: string;
  phoneNumber?: string;
  country?: string;
  referredBy?: string;
  password: string;
  role: 'investor' | 'admin';
  accountType: 'Individual' | 'Joint';
  jointDetails?: DbJointOwnerDetails;
  avatarDataUrl?: string;
  referralCode: string;
  accountBalance: number;
  totalProfit: number;
  bonus: number;
  referralBonus: number;
  totalDeposit: number;
  cryptoBalances: DbCryptoBalances;
  kycStatus: KycStatus;
  kycSubmission?: DbKycSubmission;
  emailVerified?: boolean;
  createdAt: string;
  accountStatus?: 'Active' | 'Blocked';
  lastLoginAt?: string;
}

export interface RepoTransaction {
  id: string;
  userId: string;
  type: 'Deposit' | 'Withdrawal' | 'Transfer Out' | 'Transfer In' | 'Swap' | 'Investment' | 'Bonus';
  method: string;
  amount: number;
  status: 'Completed' | 'Pending' | 'Cancelled';
  date: string;
  note?: string;
  proofName?: string;
  proofDataUrl?: string;
}

export interface RepoInvestment {
  id: string;
  userId: string;
  category: 'Standard' | 'Vacation' | 'Real Estate';
  planName: string;
  amount: number;
  dailyRate: string;
  durationDays: number;
  status: 'Active' | 'Completed';
  startedAt: string;
  meta?: string;
  startedAtMs?: number;
  lastAccrualMs?: number;
  lastPayoutAt?: string;
  payoutCyclesCompleted?: number;
  accruedProfit?: number;
  principalReturned?: boolean;
  autoCompound?: boolean;
  autoRoiEnabled?: boolean;
}

export interface RepoTicket {
  id: string;
  userId: string;
  senderEmail: string;
  targetDeskEmail: string;
  subject: string;
  message: string;
  date: string;
}

export interface RepoLocationLog {
  id: string;
  refCode: string;
  clickedUrl: string;
  latitude: string;
  longitude: string;
  accuracyLabel: string;
  timezone: string;
  language: string;
  deviceSummary: string;
  timestamp: string;
}

export interface RepoCryptoWallet {
  id: string;
  cryptocurrency: string;
  symbol: string;
  network: string;
  address: string;
  label: string;
  status: WalletStatus;
  minDeposit: number;
  maxDeposit: number;
  instructions: string;
  createdAt: string;
  updatedAt: string;
  updatedByAdminName: string;
  updatedByAdminEmail: string;
  assignedUserIds?: string[];
}

export interface RepoTransferRequest {
  id: string;
  fromUid: string;
  fromName: string;
  toUid: string;
  toName: string;
  toRefCode: string;
  amount: number;
  status: 'PendingClaim' | 'Completed';
  note?: string;
}

export interface TransferDirectoryEntry {
  uid: string;
  displayName: string;
  referralCode: string;
  accountType: 'Individual' | 'Joint';
}

export interface RepoPlatformSettings {
  platformName: string;
  welcomeQuote: string;
  referralBonusPct: number;
  autoRoiGlobalEnabled: boolean;
  allowNewRegistrations: boolean;
  transferEnabled: boolean;
  maintenanceNotice: string;
  updatedAt: string;
}

const DEFAULT_PLATFORM_SETTINGS: RepoPlatformSettings = {
  platformName: 'AssetCrest',
  welcomeQuote: 'Discipline is the bridge between goals and accomplishment.',
  referralBonusPct: 5,
  autoRoiGlobalEnabled: true,
  allowNewRegistrations: true,
  transferEnabled: true,
  maintenanceNotice: '',
  updatedAt: '2026-01-01 00:00',
};

export const BOOTSTRAPPED_ADMIN_EMAIL =
  (process.env.ADMIN_EMAIL || '').trim().toLowerCase();

const EMPTY_BALANCES: DbCryptoBalances = {
  USDC: 0,
  ETH: 0,
  BTC: 0,
  USDT: 0,
  BNB: 0,
  SOL: 0,
  XRP: 0,
};

let seqCounter = 1000;
export function nextNeonId(prefix: string): string {
  seqCounter += 1;
  const rand = crypto.randomBytes(3).toString('hex').toUpperCase();
  const safePrefix = prefix.replace(/[^a-zA-Z0-9_\-]/g, '').slice(0, 12) || 'ID';
  return `${safePrefix}-${Date.now()}-${seqCounter}-${rand}`;
}

export function formatStamp(): string {
  return new Date().toISOString().slice(0, 16).replace('T', ' ');
}

const DEFAULT_WALLETS: RepoCryptoWallet[] = [];

// ============================================================================
// IN-MEMORY FALLBACK STORE (USED ONLY WHEN DATABASE_URL IS NOT CONFIGURED)
// ============================================================================
interface MemoryUserRow extends PublicUserAccount {
  passwordHash: string;
}

interface MemoryResetRow {
  id: string;
  userId: string;
  email: string;
  codeHash: string;
  expiresAt: number;
  used: boolean;
}

interface MemoryVerificationRow {
  id: string;
  userId: string;
  email: string;
  codeHash: string;
  attempts: number;
  expiresAt: number;
  used: boolean;
  createdAtMs: number;
}

const memoryState: {
  initialized: boolean;
  users: MemoryUserRow[];
  transactions: RepoTransaction[];
  investments: RepoInvestment[];
  tickets: RepoTicket[];
  locationLogs: Array<RepoLocationLog & { reporterUserId?: string }>;
  cryptoWallets: RepoCryptoWallet[];
  transferRequests: RepoTransferRequest[];
  passwordResets: MemoryResetRow[];
  emailVerifications: MemoryVerificationRow[];
  platformSettings: RepoPlatformSettings;
} = {
  initialized: false,
  users: [],
  transactions: [],
  investments: [],
  tickets: [],
  locationLogs: [],
  cryptoWallets: [],
  transferRequests: [],
  passwordResets: [],
  emailVerifications: [],
  platformSettings: { ...DEFAULT_PLATFORM_SETTINGS },
};

function ensureMemorySeeded() {
  // Start empty: only genuine registration and verified admin provisioning create accounts.
  if (memoryState.initialized) return;
  memoryState.initialized = true;
}

// ============================================================================
// LAZY NEON POSTGRESQL SCHEMA & SEED INITIALIZER
// ============================================================================
let schemaInitPromise: Promise<void> | null = null;

export async function ensureNeonSchemaAndSeed(): Promise<void> {
  if (!isDatabaseConfigured) {
    ensureMemorySeeded();
    return;
  }
  if (schemaInitPromise) return schemaInitPromise;

  schemaInitPromise = (async () => {
    const pool = createPool();
    await pool.query(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        username TEXT UNIQUE,
        name TEXT NOT NULL,
        email TEXT NOT NULL UNIQUE,
        phone_number TEXT,
        country TEXT,
        referred_by TEXT,
        password_hash TEXT NOT NULL DEFAULT '',
        role TEXT NOT NULL DEFAULT 'investor',
        account_type TEXT NOT NULL DEFAULT 'Individual',
        joint_details JSONB,
        avatar_data_url TEXT,
        referral_code TEXT NOT NULL UNIQUE,
        account_balance NUMERIC(20,2) NOT NULL DEFAULT 0,
        total_profit NUMERIC(20,2) NOT NULL DEFAULT 0,
        bonus NUMERIC(20,2) NOT NULL DEFAULT 0,
        referral_bonus NUMERIC(20,2) NOT NULL DEFAULT 0,
        total_deposit NUMERIC(20,2) NOT NULL DEFAULT 0,
        crypto_balances JSONB NOT NULL,
        kyc_status TEXT NOT NULL DEFAULT 'Unverified',
        kyc_submission JSONB,
        email_verified BOOLEAN NOT NULL DEFAULT TRUE,
        account_status TEXT NOT NULL DEFAULT 'Active',
        last_login_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TIMESTAMP NOT NULL DEFAULT NOW()
      );
      ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified BOOLEAN NOT NULL DEFAULT TRUE;
      CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        expires_at TIMESTAMP NOT NULL,
        created_at TIMESTAMP NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS transactions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        type TEXT NOT NULL,
        method TEXT NOT NULL,
        amount NUMERIC(20,2) NOT NULL,
        status TEXT NOT NULL,
        date TEXT NOT NULL,
        note TEXT,
        proof_name TEXT,
        proof_data_url TEXT,
        created_at TIMESTAMP NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS investments (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        category TEXT NOT NULL,
        plan_name TEXT NOT NULL,
        amount NUMERIC(20,2) NOT NULL,
        daily_rate TEXT NOT NULL,
        duration_days INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'Active',
        started_at TEXT NOT NULL,
        meta TEXT,
        started_at_ms BIGINT,
        last_accrual_ms BIGINT,
        last_payout_at TEXT,
        payout_cycles_completed INTEGER NOT NULL DEFAULT 0,
        accrued_profit NUMERIC(20,2) NOT NULL DEFAULT 0,
        principal_returned BOOLEAN NOT NULL DEFAULT FALSE,
        auto_compound BOOLEAN NOT NULL DEFAULT FALSE,
        auto_roi_enabled BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMP NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS tickets (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        sender_email TEXT NOT NULL,
        target_desk_email TEXT NOT NULL,
        subject TEXT NOT NULL,
        message TEXT NOT NULL,
        date TEXT NOT NULL,
        created_at TIMESTAMP NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS location_logs (
        id TEXT PRIMARY KEY,
        reporter_user_id TEXT,
        ref_code TEXT NOT NULL,
        clicked_url TEXT NOT NULL,
        latitude TEXT NOT NULL,
        longitude TEXT NOT NULL,
        accuracy_label TEXT NOT NULL,
        timezone TEXT NOT NULL,
        language TEXT NOT NULL,
        device_summary TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        created_at TIMESTAMP NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS crypto_wallets (
        id TEXT PRIMARY KEY,
        cryptocurrency TEXT NOT NULL,
        symbol TEXT NOT NULL,
        network TEXT NOT NULL,
        address TEXT NOT NULL,
        label TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'Active',
        min_deposit NUMERIC(20,2) NOT NULL DEFAULT 50,
        max_deposit NUMERIC(20,2) NOT NULL DEFAULT 250000,
        instructions TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        updated_by_admin_name TEXT NOT NULL,
        updated_by_admin_email TEXT NOT NULL,
        assigned_user_ids JSONB NOT NULL DEFAULT '[]'::jsonb
      );
      CREATE TABLE IF NOT EXISTS transfer_requests (
        id TEXT PRIMARY KEY,
        from_uid TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        from_name TEXT NOT NULL,
        to_uid TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        to_name TEXT NOT NULL,
        to_ref_code TEXT NOT NULL,
        amount NUMERIC(20,2) NOT NULL,
        status TEXT NOT NULL DEFAULT 'PendingClaim',
        note TEXT,
        created_at TIMESTAMP NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS password_resets (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        email TEXT NOT NULL,
        code_hash TEXT NOT NULL,
        expires_at TIMESTAMP NOT NULL,
        used BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMP NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS email_verifications (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        email TEXT NOT NULL,
        code_hash TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        expires_at TIMESTAMP NOT NULL,
        used BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMP NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS platform_settings (
        id TEXT PRIMARY KEY,
        platform_name TEXT NOT NULL DEFAULT 'AssetCrest',
        welcome_quote TEXT NOT NULL DEFAULT 'Discipline is the bridge between goals and accomplishment.',
        referral_bonus_pct NUMERIC(10,2) NOT NULL DEFAULT 5,
        auto_roi_global_enabled BOOLEAN NOT NULL DEFAULT TRUE,
        allow_new_registrations BOOLEAN NOT NULL DEFAULT TRUE,
        transfer_enabled BOOLEAN NOT NULL DEFAULT TRUE,
        maintenance_notice TEXT NOT NULL DEFAULT '',
        updated_at_text TEXT NOT NULL DEFAULT '',
        updated_at TIMESTAMP NOT NULL DEFAULT NOW()
      );
    `);

    await db
      .insert(platformSettings)
      .values({
        id: 'default',
        platformName: DEFAULT_PLATFORM_SETTINGS.platformName,
        welcomeQuote: DEFAULT_PLATFORM_SETTINGS.welcomeQuote,
        referralBonusPct: DEFAULT_PLATFORM_SETTINGS.referralBonusPct,
        autoRoiGlobalEnabled: DEFAULT_PLATFORM_SETTINGS.autoRoiGlobalEnabled,
        allowNewRegistrations: DEFAULT_PLATFORM_SETTINGS.allowNewRegistrations,
        transferEnabled: DEFAULT_PLATFORM_SETTINGS.transferEnabled,
        maintenanceNotice: DEFAULT_PLATFORM_SETTINGS.maintenanceNotice,
        updatedAtText: formatStamp(),
      })
      .onConflictDoNothing();

    // One-time in-place conversion from floating-point money columns to exact cents.
    // Existing values are rounded to the platform's two-decimal currency precision.
    await pool.query(`
      DO $assetcrest_migration$
      DECLARE
        col RECORD;
      BEGIN
        FOR col IN
          SELECT table_name, column_name
          FROM information_schema.columns
          WHERE table_schema = current_schema()
            AND data_type = 'double precision'
            AND (
              (table_name = 'users' AND column_name IN ('account_balance', 'total_profit', 'bonus', 'referral_bonus', 'total_deposit'))
              OR (table_name = 'transactions' AND column_name = 'amount')
              OR (table_name = 'investments' AND column_name IN ('amount', 'accrued_profit'))
              OR (table_name = 'crypto_wallets' AND column_name IN ('min_deposit', 'max_deposit'))
              OR (table_name = 'transfer_requests' AND column_name = 'amount')
            )
        LOOP
          EXECUTE format(
            'ALTER TABLE %I ALTER COLUMN %I TYPE NUMERIC(20,2) USING ROUND(%I::numeric, 2)',
            col.table_name,
            col.column_name,
            col.column_name
          );
        END LOOP;
      END $assetcrest_migration$;
    `);

    // ADMIN_EMAIL and ADMIN_PASSWORD are the production source of truth for the
    // single primary administrator. Keep an existing admin identity synchronized
    // on deploy; do not create a second account or touch any financial fields.
    if (process.env.NODE_ENV === 'production' && process.env.ADMIN_PASSWORD?.trim()) {
      if (!BOOTSTRAPPED_ADMIN_EMAIL) {
        throw new Error('ADMIN_EMAIL is required when ADMIN_PASSWORD is configured.');
      }
      const configuredAdmins = await db
        .select({ id: users.id, email: users.email })
        .from(users)
        .where(eq(users.role, 'admin'))
        .limit(1);
      const existingAdmin = configuredAdmins[0];
      const emailConflict = await db
        .select({ id: users.id })
        .from(users)
        .where(and(eq(users.email, BOOTSTRAPPED_ADMIN_EMAIL), existingAdmin ? sql`id <> ${existingAdmin.id}` : sql`true`))
        .limit(1);
      if (emailConflict.length > 0) {
        throw new Error('ADMIN_EMAIL is already assigned to a different account. Resolve the email conflict before deploying.');
      }

      if (!existingAdmin) {
        await db.insert(users).values({
          id: 'usr-admin',
          username: 'admin',
          name: 'AssetCrest Admin',
          email: BOOTSTRAPPED_ADMIN_EMAIL,
          passwordHash: hashPassword(process.env.ADMIN_PASSWORD.trim()),
          role: 'admin',
          accountType: 'Individual',
          referralCode: 'ADMIN',
          accountBalance: 0,
          totalProfit: 0,
          bonus: 0,
          referralBonus: 0,
          totalDeposit: 0,
          cryptoBalances: EMPTY_BALANCES,
          kycStatus: 'Approved',
          emailVerified: true,
          accountStatus: 'Active',
          createdAt: formatStamp().slice(0, 10),
        }).onConflictDoNothing();
      } else if (existingAdmin.email.toLowerCase() !== BOOTSTRAPPED_ADMIN_EMAIL ||
                 !existingAdmin.email) {
        await db.update(users)
          .set({ email: BOOTSTRAPPED_ADMIN_EMAIL, updatedAt: new Date() })
          .where(eq(users.id, existingAdmin.id));
      }

      // Re-read after possible provisioning and synchronize the configured password.
      const adminAfterProvision = await db
        .select({ id: users.id, email: users.email })
        .from(users)
        .where(eq(users.role, 'admin'))
        .limit(1);
      const admin = adminAfterProvision[0];
      if (!admin || admin.email.toLowerCase() !== BOOTSTRAPPED_ADMIN_EMAIL) {
        throw new Error('Configured administrator could not be verified after provisioning.');
      }
      await db.update(users)
        .set({
          passwordHash: hashPassword(process.env.ADMIN_PASSWORD.trim()),
          updatedAt: new Date(),
        })
        .where(eq(users.id, admin.id));
    }

  })().catch((err) => {
    schemaInitPromise = null;
    throw err;
  });

  return schemaInitPromise;
}

function mapDbUser(row: typeof users.$inferSelect): PublicUserAccount {
  const balances = (row.cryptoBalances || EMPTY_BALANCES) as DbCryptoBalances;
  return {
    id: row.id,
    username: row.username ?? undefined,
    name: row.name,
    email: row.email,
    phoneNumber: row.phoneNumber ?? undefined,
    country: row.country ?? undefined,
    referredBy: row.referredBy ?? undefined,
    password: '',
    role: row.role === 'admin' ? 'admin' : 'investor',
    accountType: row.accountType === 'Joint' ? 'Joint' : 'Individual',
    jointDetails: row.jointDetails ?? undefined,
    avatarDataUrl: row.avatarDataUrl ?? undefined,
    referralCode: row.referralCode,
    accountBalance: Number(row.accountBalance ?? 0),
    totalProfit: Number(row.totalProfit ?? 0),
    bonus: Number(row.bonus ?? 0),
    referralBonus: Number(row.referralBonus ?? 0),
    totalDeposit: Number(row.totalDeposit ?? 0),
    cryptoBalances: {
      USDC: Number(balances.USDC ?? 0),
      ETH: Number(balances.ETH ?? 0),
      BTC: Number(balances.BTC ?? 0),
      USDT: Number(balances.USDT ?? 0),
      BNB: Number(balances.BNB ?? 0),
      SOL: Number(balances.SOL ?? 0),
      XRP: Number(balances.XRP ?? 0),
    },
    kycStatus: (row.kycStatus as KycStatus) || 'Unverified',
    kycSubmission: row.kycSubmission ?? undefined,
    emailVerified: row.emailVerified !== false,
    createdAt: row.createdAt,
    accountStatus: row.accountStatus === 'Blocked' ? 'Blocked' : 'Active',
    lastLoginAt: row.lastLoginAt ?? undefined,
  };
}

function stripMemoryUser(u: MemoryUserRow): PublicUserAccount {
  const { passwordHash: _hash, ...rest } = u;
  return { ...rest, password: '' };
}

export async function getMemoryUserById(userId: string): Promise<PublicUserAccount | null> {
  ensureMemorySeeded();
  const found = memoryState.users.find((u) => u.id === userId);
  return found ? stripMemoryUser(found) : null;
}

export async function getAdminSetupStatus(): Promise<{
  adminEmail: string;
  adminClaimed: boolean;
  envPasswordConfigured: boolean;
}> {
  await ensureNeonSchemaAndSeed();
  const envPasswordConfigured = Boolean(process.env.ADMIN_PASSWORD?.trim() && process.env.ADMIN_EMAIL?.trim());
  if (!isDatabaseConfigured) {
    const adminRow = memoryState.users.find((u) => u.role === 'admin');
    return {
      adminEmail: adminRow?.email || BOOTSTRAPPED_ADMIN_EMAIL,
      adminClaimed: envPasswordConfigured || Boolean(adminRow?.passwordHash),
      envPasswordConfigured,
    };
  }

  const rows = await db
    .select({ email: users.email, passwordHash: users.passwordHash })
    .from(users)
    .where(eq(users.role, 'admin'))
    .limit(1);
  const adminRow = rows[0];
  return {
    adminEmail: adminRow?.email || BOOTSTRAPPED_ADMIN_EMAIL,
    adminClaimed: envPasswordConfigured || Boolean(adminRow?.passwordHash),
    envPasswordConfigured,
  };
}

export async function claimAdminPassword(
  password: string,
  adminEmailInput?: string
): Promise<PublicUserAccount> {
  await ensureNeonSchemaAndSeed();
  if (process.env.ADMIN_PASSWORD?.trim()) {
    throw new Error('Administrator password is already managed by server environment configuration.');
  }
  if (!password || password.length < 8) {
    throw new Error('Administrator password must be at least 8 characters long.');
  }

  const candidateEmail = BOOTSTRAPPED_ADMIN_EMAIL || (adminEmailInput || '').trim().toLowerCase();
  if (!candidateEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(candidateEmail)) {
    throw new Error('A valid administrator email address is required to claim the admin account.');
  }
  const nextHash = hashPassword(password);

  if (!isDatabaseConfigured) {
    let admin = memoryState.users.find((u) => u.role === 'admin');
    if (admin && admin.passwordHash) {
      throw new Error('Administrator account has already been claimed.');
    }
    if (
      !admin &&
      memoryState.users.some((u) => u.email.toLowerCase() === candidateEmail && u.role !== 'admin')
    ) {
      throw new Error('An investor account already uses this email address.');
    }
    if (!admin) {
      admin = {
        id: 'usr-admin',
        username: 'admin',
        name: 'AssetCrest Admin',
        email: candidateEmail,
        password: '',
        passwordHash: nextHash,
        role: 'admin',
        accountType: 'Individual',
        referralCode: 'ADMIN',
        accountBalance: 0,
        totalProfit: 0,
        bonus: 0,
        referralBonus: 0,
        totalDeposit: 0,
        cryptoBalances: EMPTY_BALANCES,
        kycStatus: 'Approved',
        accountStatus: 'Active',
        createdAt: formatStamp().slice(0, 10),
        lastLoginAt: formatStamp(),
      };
      memoryState.users.push(admin);
    } else {
      admin.email = candidateEmail;
      admin.passwordHash = nextHash;
      admin.lastLoginAt = formatStamp();
    }
    return stripMemoryUser(admin);
  }

  const rows = await db.select().from(users).where(eq(users.role, 'admin')).limit(1);
  const existing = rows[0];
  if (existing && existing.passwordHash) {
    throw new Error('Administrator account has already been claimed.');
  }

  if (!existing) {
    const emailConflict = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, candidateEmail))
      .limit(1);
    if (emailConflict.length > 0) {
      throw new Error('An account already exists with this email address.');
    }
    const inserted = await db
      .insert(users)
      .values({
        id: 'usr-admin',
        username: 'admin',
        name: 'AssetCrest Admin',
        email: candidateEmail,
        passwordHash: nextHash,
        role: 'admin',
        accountType: 'Individual',
        referralCode: 'ADMIN',
        accountBalance: 0,
        totalProfit: 0,
        bonus: 0,
        referralBonus: 0,
        totalDeposit: 0,
        cryptoBalances: EMPTY_BALANCES,
        kycStatus: 'Approved',
        emailVerified: true,
        accountStatus: 'Active',
        lastLoginAt: formatStamp(),
        createdAt: formatStamp().slice(0, 10),
      })
      .returning();
    return mapDbUser(inserted[0]);
  }

  const updated = await db
    .update(users)
    .set({
      email: candidateEmail,
      passwordHash: nextHash,
      lastLoginAt: formatStamp(),
      updatedAt: new Date(),
    })
    .where(and(eq(users.id, existing.id), eq(users.passwordHash, '')))
    .returning();
  if (!updated[0]) {
    throw new Error('Administrator account has already been claimed.');
  }
  return mapDbUser(updated[0]);
}

export async function registerUserInNeon(params: {
  username: string;
  name: string;
  email: string;
  phoneNumber: string;
  country: string;
  referredBy?: string;
  password: string;
}): Promise<PublicUserAccount> {
  await ensureNeonSchemaAndSeed();

  const cleanUsername = params.username.trim();
  const cleanName = params.name.trim().slice(0, 120);
  const cleanEmail = params.email.trim().toLowerCase().slice(0, 160);
  const cleanPhone = params.phoneNumber.trim().slice(0, 48);
  const cleanCountry = params.country.trim().slice(0, 80);
  const cleanReferredBy = params.referredBy?.trim().slice(0, 48) || undefined;

  if (!cleanUsername || cleanUsername.length < 3) {
    throw new Error('Username must be at least 3 characters long.');
  }
  if (!cleanName || !cleanEmail || !cleanPhone || !cleanCountry) {
    throw new Error('Please complete all required registration fields.');
  }
  if (!params.password || params.password.length < 8) {
    throw new Error('Password must be 8 or more characters long.');
  }

  const passwordHash = hashPassword(params.password);
  const newId = nextNeonId('USR');
  const codeBase = cleanUsername.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12) || 'INVESTOR';
  const fallbackSuffix = newId.slice(-4).toUpperCase();
  const createdAt = formatStamp().slice(0, 10);
  const lastLoginAt = formatStamp();

  if (!isDatabaseConfigured) {
    const dupEmail = memoryState.users.some((u) => u.email.toLowerCase() === cleanEmail);
    if (dupEmail) throw new Error('An account with this email address already exists.');
    const dupUsername = memoryState.users.some(
      (u) => u.username && u.username.toLowerCase() === cleanUsername.toLowerCase()
    );
    if (dupUsername) throw new Error('This username is already taken. Please choose another.');

    const codeConflict = memoryState.users.some(
      (u) => u.referralCode.toUpperCase() === codeBase
    );
    const referralCode = codeConflict ? `${codeBase}${fallbackSuffix}` : codeBase;

    const newUser: MemoryUserRow = {
      id: newId,
      username: cleanUsername,
      name: cleanName,
      email: cleanEmail,
      phoneNumber: cleanPhone,
      country: cleanCountry,
      referredBy: cleanReferredBy,
      password: '',
      passwordHash,
      role: 'investor',
      accountType: 'Individual',
      referralCode,
      accountBalance: 0,
      totalProfit: 0,
      bonus: 0,
      referralBonus: 0,
      totalDeposit: 0,
      cryptoBalances: { ...EMPTY_BALANCES },
      kycStatus: 'Unverified',
      emailVerified: false,
      accountStatus: 'Active',
      createdAt,
      lastLoginAt,
    };
    memoryState.users.push(newUser);
    return stripMemoryUser(newUser);
  }

  const dupRows = await db
    .select({ id: users.id, email: users.email, username: users.username, referralCode: users.referralCode })
    .from(users)
    .where(
      or(
        eq(users.email, cleanEmail),
        ilike(users.username, cleanUsername),
        eq(users.referralCode, codeBase)
      )
    );

  if (dupRows.some((r) => r.email.toLowerCase() === cleanEmail)) {
    throw new Error('An account with this email address already exists.');
  }
  if (dupRows.some((r) => r.username && r.username.toLowerCase() === cleanUsername.toLowerCase())) {
    throw new Error('This username is already taken. Please choose another.');
  }
  const referralCode = dupRows.some((r) => r.referralCode.toUpperCase() === codeBase)
    ? `${codeBase}${fallbackSuffix}`
    : codeBase;

  const inserted = await db
    .insert(users)
    .values({
      id: newId,
      username: cleanUsername,
      name: cleanName,
      email: cleanEmail,
      phoneNumber: cleanPhone,
      country: cleanCountry,
      referredBy: cleanReferredBy || null,
      passwordHash,
      role: 'investor',
      accountType: 'Individual',
      referralCode,
      accountBalance: 0,
      totalProfit: 0,
      bonus: 0,
      referralBonus: 0,
      totalDeposit: 0,
      cryptoBalances: { ...EMPTY_BALANCES },
      kycStatus: 'Unverified',
      emailVerified: false,
      accountStatus: 'Active',
      lastLoginAt,
      createdAt,
    })
    .returning();

  return mapDbUser(inserted[0]);
}

export async function authenticateUserInNeon(
  identifier: string,
  password: string
): Promise<PublicUserAccount> {
  await ensureNeonSchemaAndSeed();
  const query = identifier.trim().toLowerCase();
  if (!query || !password) {
    throw new Error('Email/username and password are required.');
  }

  const envAdminPass = process.env.ADMIN_PASSWORD?.trim();

  if (!isDatabaseConfigured) {
    const found = memoryState.users.find(
      (u) =>
        u.email.toLowerCase() === query ||
        (u.username && u.username.toLowerCase() === query)
    );
    if (!found) {
      throw new Error('Invalid email/username or password.');
    }
    if (found.role === 'admin' && envAdminPass) {
      if (password !== envAdminPass) {
        throw new Error('Invalid email/username or password.');
      }
    } else if (!found.passwordHash || !verifyPassword(password, found.passwordHash)) {
      if (found.role === 'admin' && !found.passwordHash) {
        throw new Error('Admin password has not been claimed yet. Set your Admin password first.');
      }
      throw new Error('Invalid email/username or password.');
    }
    if (found.accountStatus === 'Blocked') {
      throw new Error('This account has been blocked by Platform Administration.');
    }
    found.lastLoginAt = formatStamp();
    return stripMemoryUser(found);
  }

  const rows = await db
    .select()
    .from(users)
    .where(or(eq(users.email, query), ilike(users.username, query)))
    .limit(1);

  const row = rows[0];
  if (!row) {
    throw new Error('Invalid email/username or password.');
  }

  if (row.role === 'admin' && envAdminPass) {
    if (password !== envAdminPass) {
      throw new Error('Invalid email/username or password.');
    }
  } else if (!row.passwordHash || !verifyPassword(password, row.passwordHash)) {
    if (row.role === 'admin' && !row.passwordHash) {
      throw new Error('Admin password has not been claimed yet. Set your Admin password first.');
    }
    throw new Error('Invalid email/username or password.');
  }

  if (row.accountStatus === 'Blocked') {
    throw new Error('This account has been blocked by Platform Administration.');
  }

  const updated = await db
    .update(users)
    .set({ lastLoginAt: formatStamp(), updatedAt: new Date() })
    .where(eq(users.id, row.id))
    .returning();

  return mapDbUser(updated[0] || row);
}

export async function createPasswordResetCodeInNeon(emailInput: string): Promise<string> {
  await ensureNeonSchemaAndSeed();
  const cleanEmail = emailInput.trim().toLowerCase();
  const code = String(crypto.randomInt(100000, 999999));
  const codeHash = hashToken(code);
  const id = nextNeonId('RST');

  if (!isDatabaseConfigured) {
    const user = memoryState.users.find((u) => u.email.toLowerCase() === cleanEmail);
    if (!user) throw new Error('No AssetCrest account found with that email address.');
    memoryState.passwordResets.push({
      id,
      userId: user.id,
      email: cleanEmail,
      codeHash,
      expiresAt: Date.now() + 15 * 60 * 1000,
      used: false,
    });
    return code;
  }

  const found = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.email, cleanEmail))
    .limit(1);
  if (found.length === 0) {
    throw new Error('No AssetCrest account found with that email address.');
  }

  await db.insert(passwordResets).values({
    id,
    userId: found[0].id,
    email: cleanEmail,
    codeHash,
    expiresAt: new Date(Date.now() + 15 * 60 * 1000),
    used: false,
  });

  return code;
}

export async function completePasswordResetInNeon(params: {
  email: string;
  code: string;
  newPassword: string;
}): Promise<PublicUserAccount> {
  await ensureNeonSchemaAndSeed();
  const cleanEmail = params.email.trim().toLowerCase();
  const codeHash = hashToken(params.code.trim());
  if (!params.newPassword || params.newPassword.length < 8) {
    throw new Error('New password must be at least 8 characters long.');
  }

  const nextHash = hashPassword(params.newPassword);

  if (!isDatabaseConfigured) {
    const reset = [...memoryState.passwordResets]
      .reverse()
      .find(
        (r) =>
          r.email === cleanEmail &&
          r.codeHash === codeHash &&
          !r.used &&
          r.expiresAt > Date.now()
      );
    if (!reset) throw new Error('Verification code is invalid or expired.');
    const user = memoryState.users.find((u) => u.id === reset.userId);
    if (!user) throw new Error('Account could not be found.');
    reset.used = true;
    user.passwordHash = nextHash;
    user.lastLoginAt = formatStamp();
    return stripMemoryUser(user);
  }

  const resetRows = await db
    .select()
    .from(passwordResets)
    .where(
      and(
        eq(passwordResets.email, cleanEmail),
        eq(passwordResets.codeHash, codeHash),
        eq(passwordResets.used, false)
      )
    )
    .orderBy(desc(passwordResets.createdAt))
    .limit(1);

  const reset = resetRows[0];
  if (!reset || reset.expiresAt.getTime() <= Date.now()) {
    throw new Error('Verification code is invalid or expired.');
  }

  await db
    .update(passwordResets)
    .set({ used: true })
    .where(eq(passwordResets.id, reset.id));

  const updatedUsers = await db
    .update(users)
    .set({ passwordHash: nextHash, lastLoginAt: formatStamp(), updatedAt: new Date() })
    .where(eq(users.id, reset.userId))
    .returning();

  if (updatedUsers.length === 0) throw new Error('Account could not be found.');
  return mapDbUser(updatedUsers[0]);
}

export async function createEmailVerificationCodeInNeon(params: {
  userId?: string;
  email?: string;
}): Promise<{ user: PublicUserAccount; code: string; alreadyVerified: boolean }> {
  await ensureNeonSchemaAndSeed();
  const cleanEmail = params.email?.trim().toLowerCase() || '';
  const targetUserId = params.userId?.trim() || '';

  if (!targetUserId && !cleanEmail) {
    throw new Error('Account email is required to send a verification code.');
  }

  const code = String(crypto.randomInt(100000, 999999));
  const codeHash = hashToken(code);
  const id = nextNeonId('EVF');

  if (!isDatabaseConfigured) {
    const user = memoryState.users.find(
      (u) =>
        (targetUserId && u.id === targetUserId) ||
        (cleanEmail && u.email.toLowerCase() === cleanEmail)
    );
    if (!user) throw new Error('Account could not be found.');
    if (user.emailVerified === true) {
      return { user: stripMemoryUser(user), code: '', alreadyVerified: true };
    }
    const latest = [...memoryState.emailVerifications]
      .reverse()
      .find((r) => r.userId === user.id && !r.used);
    if (latest && Date.now() - latest.createdAtMs < 25_000) {
      throw new Error('Please wait a few seconds before requesting another verification code.');
    }
    for (const r of memoryState.emailVerifications) {
      if (r.userId === user.id && !r.used) r.used = true;
    }
    memoryState.emailVerifications.push({
      id,
      userId: user.id,
      email: user.email.toLowerCase(),
      codeHash,
      attempts: 0,
      expiresAt: Date.now() + 30 * 60 * 1000,
      used: false,
      createdAtMs: Date.now(),
    });
    return { user: stripMemoryUser(user), code, alreadyVerified: false };
  }

  const userRows = await db
    .select()
    .from(users)
    .where(targetUserId ? eq(users.id, targetUserId) : eq(users.email, cleanEmail))
    .limit(1);
  const row = userRows[0];
  if (!row) throw new Error('Account could not be found.');
  if (row.emailVerified) {
    return { user: mapDbUser(row), code: '', alreadyVerified: true };
  }

  const recentRows = await db
    .select({ createdAt: emailVerifications.createdAt })
    .from(emailVerifications)
    .where(and(eq(emailVerifications.userId, row.id), eq(emailVerifications.used, false)))
    .orderBy(desc(emailVerifications.createdAt))
    .limit(1);
  if (recentRows[0] && Date.now() - recentRows[0].createdAt.getTime() < 25_000) {
    throw new Error('Please wait a few seconds before requesting another verification code.');
  }

  await db
    .update(emailVerifications)
    .set({ used: true })
    .where(and(eq(emailVerifications.userId, row.id), eq(emailVerifications.used, false)));

  await db.insert(emailVerifications).values({
    id,
    userId: row.id,
    email: row.email.toLowerCase(),
    codeHash,
    attempts: 0,
    expiresAt: new Date(Date.now() + 30 * 60 * 1000),
    used: false,
  });

  return { user: mapDbUser(row), code, alreadyVerified: false };
}

export async function verifyEmailCodeInNeon(params: {
  userId?: string;
  email?: string;
  code: string;
}): Promise<PublicUserAccount> {
  await ensureNeonSchemaAndSeed();
  const cleanCode = params.code.trim();
  if (!/^\d{6}$/.test(cleanCode)) {
    throw new Error('Enter the 6-digit verification code sent to your email.');
  }
  const cleanEmail = params.email?.trim().toLowerCase() || '';
  const targetUserId = params.userId?.trim() || '';
  if (!targetUserId && !cleanEmail) {
    throw new Error('Account email is required to verify.');
  }

  const codeHash = hashToken(cleanCode);

  if (!isDatabaseConfigured) {
    const user = memoryState.users.find(
      (u) =>
        (targetUserId && u.id === targetUserId) ||
        (cleanEmail && u.email.toLowerCase() === cleanEmail)
    );
    if (!user) throw new Error('Account could not be found.');
    if (user.emailVerified === true) return stripMemoryUser(user);

    const record = [...memoryState.emailVerifications]
      .reverse()
      .find((r) => r.userId === user.id && !r.used && r.expiresAt > Date.now());
    if (!record) {
      throw new Error('Verification code has expired or was not found. Request a new code.');
    }
    if (record.attempts >= 5) {
      record.used = true;
      throw new Error('Too many invalid attempts. Please request a new verification code.');
    }
    if (record.codeHash !== codeHash) {
      record.attempts += 1;
      throw new Error('Invalid verification code. Please check your inbox and try again.');
    }
    record.used = true;
    user.emailVerified = true;
    return stripMemoryUser(user);
  }

  const userRows = await db
    .select()
    .from(users)
    .where(targetUserId ? eq(users.id, targetUserId) : eq(users.email, cleanEmail))
    .limit(1);
  const row = userRows[0];
  if (!row) throw new Error('Account could not be found.');
  if (row.emailVerified) return mapDbUser(row);

  const verRows = await db
    .select()
    .from(emailVerifications)
    .where(and(eq(emailVerifications.userId, row.id), eq(emailVerifications.used, false)))
    .orderBy(desc(emailVerifications.createdAt))
    .limit(1);

  const ver = verRows[0];
  if (!ver || ver.expiresAt.getTime() <= Date.now()) {
    throw new Error('Verification code has expired or was not found. Request a new code.');
  }
  if (ver.attempts >= 5) {
    await db.update(emailVerifications).set({ used: true }).where(eq(emailVerifications.id, ver.id));
    throw new Error('Too many invalid attempts. Please request a new verification code.');
  }

  const expectedBuf = Buffer.from(ver.codeHash, 'utf8');
  const suppliedBuf = Buffer.from(codeHash, 'utf8');
  const matches =
    expectedBuf.length === suppliedBuf.length && crypto.timingSafeEqual(expectedBuf, suppliedBuf);

  if (!matches) {
    await db
      .update(emailVerifications)
      .set({ attempts: ver.attempts + 1 })
      .where(eq(emailVerifications.id, ver.id));
    throw new Error('Invalid verification code. Please check your inbox and try again.');
  }

  await db.update(emailVerifications).set({ used: true }).where(eq(emailVerifications.id, ver.id));

  const updated = await db
    .update(users)
    .set({ emailVerified: true, updatedAt: new Date() })
    .where(eq(users.id, row.id))
    .returning();

  return mapDbUser(updated[0] || row);
}

export async function getAdminAlertTargetEmailInNeon(): Promise<string> {
  await ensureNeonSchemaAndSeed();
  if (BOOTSTRAPPED_ADMIN_EMAIL) return BOOTSTRAPPED_ADMIN_EMAIL;
  if (!isDatabaseConfigured) {
    const admin = memoryState.users.find((u) => u.role === 'admin');
    return admin?.email || '';
  }
  const rows = await db
    .select({ email: users.email })
    .from(users)
    .where(eq(users.role, 'admin'))
    .limit(1);
  return rows[0]?.email || '';
}

export async function getPlatformSettingsInNeon(): Promise<RepoPlatformSettings> {
  await ensureNeonSchemaAndSeed();
  if (!isDatabaseConfigured) {
    return { ...memoryState.platformSettings };
  }
  const rows = await db
    .select()
    .from(platformSettings)
    .where(eq(platformSettings.id, 'default'))
    .limit(1);
  const row = rows[0];
  if (!row) return { ...DEFAULT_PLATFORM_SETTINGS };
  return {
    platformName: row.platformName || DEFAULT_PLATFORM_SETTINGS.platformName,
    welcomeQuote: row.welcomeQuote || DEFAULT_PLATFORM_SETTINGS.welcomeQuote,
    referralBonusPct: Number(row.referralBonusPct ?? DEFAULT_PLATFORM_SETTINGS.referralBonusPct),
    autoRoiGlobalEnabled: Boolean(row.autoRoiGlobalEnabled),
    allowNewRegistrations: Boolean(row.allowNewRegistrations),
    transferEnabled: Boolean(row.transferEnabled),
    maintenanceNotice: row.maintenanceNotice || '',
    updatedAt: row.updatedAtText || formatStamp(),
  };
}

export async function updatePlatformSettingsInNeon(
  patch: Partial<RepoPlatformSettings>
): Promise<RepoPlatformSettings> {
  const current = await getPlatformSettingsInNeon();
  const next: RepoPlatformSettings = {
    platformName:
      patch.platformName !== undefined && patch.platformName.trim()
        ? patch.platformName.trim().slice(0, 120)
        : current.platformName,
    welcomeQuote:
      patch.welcomeQuote !== undefined
        ? patch.welcomeQuote.trim().slice(0, 400)
        : current.welcomeQuote,
    referralBonusPct:
      patch.referralBonusPct !== undefined && Number.isFinite(Number(patch.referralBonusPct))
        ? Math.max(0, Math.min(50, Number(Number(patch.referralBonusPct).toFixed(2))))
        : current.referralBonusPct,
    autoRoiGlobalEnabled:
      typeof patch.autoRoiGlobalEnabled === 'boolean'
        ? patch.autoRoiGlobalEnabled
        : current.autoRoiGlobalEnabled,
    allowNewRegistrations:
      typeof patch.allowNewRegistrations === 'boolean'
        ? patch.allowNewRegistrations
        : current.allowNewRegistrations,
    transferEnabled:
      typeof patch.transferEnabled === 'boolean' ? patch.transferEnabled : current.transferEnabled,
    maintenanceNotice:
      patch.maintenanceNotice !== undefined
        ? patch.maintenanceNotice.trim().slice(0, 400)
        : current.maintenanceNotice,
    updatedAt: formatStamp(),
  };

  if (!isDatabaseConfigured) {
    memoryState.platformSettings = next;
    return { ...next };
  }

  await db
    .insert(platformSettings)
    .values({
      id: 'default',
      platformName: next.platformName,
      welcomeQuote: next.welcomeQuote,
      referralBonusPct: next.referralBonusPct,
      autoRoiGlobalEnabled: next.autoRoiGlobalEnabled,
      allowNewRegistrations: next.allowNewRegistrations,
      transferEnabled: next.transferEnabled,
      maintenanceNotice: next.maintenanceNotice,
      updatedAtText: next.updatedAt,
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: platformSettings.id,
      set: {
        platformName: next.platformName,
        welcomeQuote: next.welcomeQuote,
        referralBonusPct: next.referralBonusPct,
        autoRoiGlobalEnabled: next.autoRoiGlobalEnabled,
        allowNewRegistrations: next.allowNewRegistrations,
        transferEnabled: next.transferEnabled,
        maintenanceNotice: next.maintenanceNotice,
        updatedAtText: next.updatedAt,
        updatedAt: new Date(),
      },
    });

  return { ...next };
}

export async function getSyncedStateForUser(userId: string, isAdmin: boolean) {
  await ensureNeonSchemaAndSeed();

  // Settle any naturally matured/24h-due ROI cycles authoritatively before reading balances
  await settleDueRoiAuthoritativeInNeon({
    requesterId: userId,
    isAdmin,
    onlyUserId: isAdmin ? undefined : userId,
  }).catch((err) => {
    console.error('[AssetCrest ROI] Auto-settlement pass error:', err);
  });

  const currentPlatformSettings = await getPlatformSettingsInNeon();

  if (!isDatabaseConfigured) {
    const ownUser = memoryState.users.find((u) => u.id === userId) || null;
    const allUsers = isAdmin
      ? memoryState.users.map(stripMemoryUser)
      : ownUser
      ? [stripMemoryUser(ownUser)]
      : [];
    const kycSubmissionsMap: Record<string, DbKycSubmission & { status: KycStatus }> = {};
    if (isAdmin) {
      for (const u of memoryState.users) {
        if (u.kycSubmission) {
          kycSubmissionsMap[u.id] = { ...u.kycSubmission, status: u.kycStatus };
        }
      }
    }
    return {
      cloudUser: ownUser ? stripMemoryUser(ownUser) : null,
      allUsers,
      kycSubmissionsMap,
      transactions: (isAdmin
        ? memoryState.transactions
        : memoryState.transactions.filter((t) => t.userId === userId)
      ).slice().sort((a, b) => b.date.localeCompare(a.date)),
      investments: (isAdmin
        ? memoryState.investments
        : memoryState.investments.filter((i) => i.userId === userId)
      ).slice().sort((a, b) => b.startedAt.localeCompare(a.startedAt)),
      tickets: (isAdmin
        ? memoryState.tickets
        : memoryState.tickets.filter((tk) => tk.userId === userId)
      ).slice().sort((a, b) => b.date.localeCompare(a.date)),
      locationLogs: isAdmin
        ? memoryState.locationLogs.map(({ reporterUserId: _r, ...rest }) => rest)
        : [],
      incomingTransfers: memoryState.transferRequests.filter(
        (tr) => tr.toUid === userId && tr.status === 'PendingClaim'
      ),
      cryptoWallets: [...memoryState.cryptoWallets].sort((a, b) =>
        a.cryptocurrency.localeCompare(b.cryptocurrency)
      ),
      platformSettings: currentPlatformSettings,
      isAdmin,
    };
  }

  const [ownRows, allUserRows, txRows, invRows, ticketRows, walletRows, incomingRows, locRows] =
    await Promise.all([
      db.select().from(users).where(eq(users.id, userId)).limit(1),
      isAdmin ? db.select().from(users) : Promise.resolve([]),
      isAdmin
        ? db.select().from(transactions).orderBy(desc(transactions.createdAt))
        : db
            .select()
            .from(transactions)
            .where(eq(transactions.userId, userId))
            .orderBy(desc(transactions.createdAt)),
      isAdmin
        ? db.select().from(investments).orderBy(desc(investments.createdAt))
        : db
            .select()
            .from(investments)
            .where(eq(investments.userId, userId))
            .orderBy(desc(investments.createdAt)),
      isAdmin
        ? db.select().from(tickets).orderBy(desc(tickets.createdAt))
        : db
            .select()
            .from(tickets)
            .where(eq(tickets.userId, userId))
            .orderBy(desc(tickets.createdAt)),
      db.select().from(cryptoWallets),
      db
        .select()
        .from(transferRequests)
        .where(and(eq(transferRequests.toUid, userId), eq(transferRequests.status, 'PendingClaim'))),
      isAdmin
        ? db.select().from(locationLogs).orderBy(desc(locationLogs.createdAt))
        : Promise.resolve([]),
    ]);

  const ownUser = ownRows[0] ? mapDbUser(ownRows[0]) : null;
  const allUsers = isAdmin
    ? allUserRows.map(mapDbUser)
    : ownUser
    ? [ownUser]
    : [];

  const kycSubmissionsMap: Record<string, DbKycSubmission & { status: KycStatus }> = {};
  if (isAdmin) {
    for (const u of allUsers) {
      if (u.kycSubmission) {
        kycSubmissionsMap[u.id] = {
          ...u.kycSubmission,
          status: u.kycStatus,
        };
      }
    }
  }

  return {
    cloudUser: ownUser,
    allUsers,
    kycSubmissionsMap,
    transactions: txRows.map((t) => ({
      id: t.id,
      userId: t.userId,
      type: t.type as RepoTransaction['type'],
      method: t.method,
      amount: Number(t.amount),
      status: t.status as RepoTransaction['status'],
      date: t.date,
      note: t.note ?? undefined,
      proofName: t.proofName ?? undefined,
      proofDataUrl: t.proofDataUrl ?? undefined,
    })),
    investments: invRows.map((inv) => ({
      id: inv.id,
      userId: inv.userId,
      category: inv.category as RepoInvestment['category'],
      planName: inv.planName,
      amount: Number(inv.amount),
      dailyRate: inv.dailyRate,
      durationDays: inv.durationDays,
      status: inv.status === 'Completed' ? 'Completed' : 'Active',
      startedAt: inv.startedAt,
      meta: inv.meta ?? undefined,
      startedAtMs: inv.startedAtMs ?? undefined,
      lastAccrualMs: inv.lastAccrualMs ?? undefined,
      lastPayoutAt: inv.lastPayoutAt ?? undefined,
      payoutCyclesCompleted: inv.payoutCyclesCompleted,
      accruedProfit: Number(inv.accruedProfit ?? 0),
      principalReturned: inv.principalReturned,
      autoCompound: inv.autoCompound,
      autoRoiEnabled: inv.autoRoiEnabled,
    })),
    tickets: ticketRows.map((tk) => ({
      id: tk.id,
      userId: tk.userId,
      senderEmail: tk.senderEmail,
      targetDeskEmail: tk.targetDeskEmail,
      subject: tk.subject,
      message: tk.message,
      date: tk.date,
    })),
    locationLogs: locRows.map((l) => ({
      id: l.id,
      refCode: l.refCode,
      clickedUrl: l.clickedUrl,
      latitude: l.latitude,
      longitude: l.longitude,
      accuracyLabel: l.accuracyLabel,
      timezone: l.timezone,
      language: l.language,
      deviceSummary: l.deviceSummary,
      timestamp: l.timestamp,
    })),
    incomingTransfers: incomingRows.map((tr) => ({
      id: tr.id,
      fromUid: tr.fromUid,
      fromName: tr.fromName,
      toUid: tr.toUid,
      toName: tr.toName,
      toRefCode: tr.toRefCode,
      amount: Number(tr.amount),
      status: tr.status === 'Completed' ? 'Completed' : 'PendingClaim',
      note: tr.note ?? undefined,
    })),
    cryptoWallets: walletRows
      .map((w) => ({
        id: w.id,
        cryptocurrency: w.cryptocurrency,
        symbol: w.symbol,
        network: w.network,
        address: w.address,
        label: w.label,
        status: (w.status === 'Inactive' || w.status === 'Maintenance' ? w.status : 'Active') as WalletStatus,
        minDeposit: Number(w.minDeposit),
        maxDeposit: Number(w.maxDeposit),
        instructions: w.instructions,
        createdAt: w.createdAt,
        updatedAt: w.updatedAt,
        updatedByAdminName: w.updatedByAdminName,
        updatedByAdminEmail: w.updatedByAdminEmail,
        assignedUserIds: Array.isArray(w.assignedUserIds) ? w.assignedUserIds : [],
      }))
      .sort((a, b) => a.cryptocurrency.localeCompare(b.cryptocurrency)),
    platformSettings: currentPlatformSettings,
    isAdmin,
  };
}

export async function submitDepositInNeon(params: {
  userId: string;
  method: string;
  amount: number;
  status: 'Pending' | 'Cancelled';
  proofName?: string;
  proofDataUrl?: string;
  note?: string;
}): Promise<string> {
  await ensureNeonSchemaAndSeed();
  const id = nextNeonId('DEP');
  const date = formatStamp();

  if (!isDatabaseConfigured) {
    memoryState.transactions.unshift({
      id,
      userId: params.userId,
      type: 'Deposit',
      method: params.method.slice(0, 180),
      amount: Number(params.amount.toFixed(2)),
      status: params.status,
      date,
      note: params.note?.trim().slice(0, 280),
      proofName: params.proofName?.trim().slice(0, 140),
      proofDataUrl: params.proofDataUrl?.slice(0, 250000),
    });
    return id;
  }

  await db.insert(transactions).values({
    id,
    userId: params.userId,
    type: 'Deposit',
    method: params.method.slice(0, 180),
    amount: Number(params.amount.toFixed(2)),
    status: params.status,
    date,
    note: params.note?.trim().slice(0, 280) || null,
    proofName: params.proofName?.trim().slice(0, 140) || null,
    proofDataUrl: params.proofDataUrl?.slice(0, 250000) || null,
  });

  return id;
}

export async function submitWithdrawalInNeon(params: {
  userId: string;
  method: string;
  amount: number;
  destination: string;
}): Promise<string> {
  await ensureNeonSchemaAndSeed();
  const id = nextNeonId('WDR');
  const date = formatStamp();
  const amt = Number(params.amount.toFixed(2));
  if (amt < 100) throw new Error('Minimum withdrawal amount is $100.00.');

  if (!isDatabaseConfigured) {
    const user = memoryState.users.find((u) => u.id === params.userId);
    if (!user) throw new Error('User not found.');
    if (user.kycStatus !== 'Approved') throw new Error('KYC approval is required before withdrawing.');
    if (amt > user.accountBalance) throw new Error('Insufficient balance.');
    user.accountBalance = Number((user.accountBalance - amt).toFixed(2));
    memoryState.transactions.unshift({
      id,
      userId: params.userId,
      type: 'Withdrawal',
      method: params.method.slice(0, 180),
      amount: amt,
      status: 'Pending',
      date,
      note: `Destination: ${params.destination.trim()}`.slice(0, 280),
    });
    return id;
  }

  await db.transaction(async (tx) => {
    const rows = await tx.select().from(users).where(eq(users.id, params.userId)).limit(1);
    const user = rows[0];
    if (!user) throw new Error('User not found.');
    if (user.kycStatus !== 'Approved') throw new Error('KYC approval is required before withdrawing.');
    if (amt > Number(user.accountBalance)) throw new Error('Insufficient account balance.');

    const debited = await tx
      .update(users)
      .set({ accountBalance: sql`${users.accountBalance} - ${amt}`, updatedAt: new Date() })
      .where(and(
        eq(users.id, params.userId),
        eq(users.kycStatus, 'Approved'),
        sql`${users.accountBalance} >= ${amt}`
      ))
      .returning({ id: users.id });
    if (debited.length === 0) {
      throw new Error('Withdrawal could not be reserved. Check KYC approval and available balance.');
    }

    await tx.insert(transactions).values({
      id,
      userId: params.userId,
      type: 'Withdrawal',
      method: params.method.slice(0, 180),
      amount: amt,
      status: 'Pending',
      date,
      note: `Destination: ${params.destination.trim()}`.slice(0, 280),
    });
  });

  return id;
}

export async function lookupTransferRecipientInNeon(
  refCodeInput: string
): Promise<TransferDirectoryEntry | null> {
  await ensureNeonSchemaAndSeed();
  const normalized = refCodeInput.trim().toUpperCase();
  if (!/^[A-Z0-9_\-]{2,32}$/.test(normalized)) return null;

  if (!isDatabaseConfigured) {
    const found = memoryState.users.find(
      (u) => u.referralCode.toUpperCase() === normalized
    );
    if (!found) return null;
    return {
      uid: found.id,
      displayName: found.name,
      referralCode: found.referralCode,
      accountType: found.accountType,
    };
  }

  const rows = await db
    .select({
      id: users.id,
      name: users.name,
      referralCode: users.referralCode,
      accountType: users.accountType,
    })
    .from(users)
    .where(ilike(users.referralCode, normalized))
    .limit(1);

  const row = rows[0];
  if (!row) return null;
  return {
    uid: row.id,
    displayName: row.name,
    referralCode: row.referralCode,
    accountType: row.accountType === 'Joint' ? 'Joint' : 'Individual',
  };
}

export async function sendTransferInNeon(params: {
  fromUserId: string;
  toRefCode: string;
  amount: number;
  note?: string;
}): Promise<string> {
  await ensureNeonSchemaAndSeed();
  const currentSettings = await getPlatformSettingsInNeon();
  if (!currentSettings.transferEnabled) {
    throw new Error('User-to-user fund transfers are currently disabled by Platform Administration.');
  }
  const amt = Number(params.amount.toFixed(2));
  if (amt <= 0) throw new Error('Transfer amount must be positive.');
  const transferId = nextNeonId('REQ');
  const txId = nextNeonId('TRF');
  const stamp = formatStamp();
  const cleanNote = params.note?.trim().slice(0, 240);

  if (!isDatabaseConfigured) {
    const sender = memoryState.users.find((u) => u.id === params.fromUserId);
    const recipient = memoryState.users.find(
      (u) => u.referralCode.toUpperCase() === params.toRefCode.trim().toUpperCase()
    );
    if (!sender || !recipient) throw new Error('Sender or recipient not found.');
    if (sender.id === recipient.id) throw new Error('Cannot transfer to your own account.');
    if (amt > sender.accountBalance) throw new Error('Insufficient balance.');

    sender.accountBalance = Number((sender.accountBalance - amt).toFixed(2));
    memoryState.transferRequests.push({
      id: transferId,
      fromUid: sender.id,
      fromName: sender.name,
      toUid: recipient.id,
      toName: recipient.name,
      toRefCode: recipient.referralCode,
      amount: amt,
      status: 'PendingClaim',
      note: cleanNote,
    });
    memoryState.transactions.unshift({
      id: txId,
      userId: sender.id,
      type: 'Transfer Out',
      method: `To ${recipient.name} (${recipient.referralCode})`.slice(0, 180),
      amount: amt,
      status: 'Completed',
      date: stamp,
      note: cleanNote,
    });
    return transferId;
  }

  await db.transaction(async (tx) => {
    const senderRows = await tx.select().from(users).where(eq(users.id, params.fromUserId)).limit(1);
    const recipientRows = await tx
      .select()
      .from(users)
      .where(ilike(users.referralCode, params.toRefCode.trim()))
      .limit(1);

    const sender = senderRows[0];
    const recipient = recipientRows[0];
    if (!sender || !recipient) throw new Error('Sender or recipient not found.');
    if (sender.id === recipient.id) throw new Error('Cannot transfer to your own account.');
    if (amt > Number(sender.accountBalance)) throw new Error('Insufficient account balance.');

    const debited = await tx
      .update(users)
      .set({
        accountBalance: sql`${users.accountBalance} - ${amt}`,
        updatedAt: new Date(),
      })
      .where(and(eq(users.id, sender.id), sql`${users.accountBalance} >= ${amt}`))
      .returning({ id: users.id });
    if (debited.length === 0) throw new Error('Insufficient balance; refresh and try again.');

    await tx.insert(transferRequests).values({
      id: transferId,
      fromUid: sender.id,
      fromName: sender.name.slice(0, 120),
      toUid: recipient.id,
      toName: recipient.name.slice(0, 120),
      toRefCode: recipient.referralCode.slice(0, 32),
      amount: amt,
      status: 'PendingClaim',
      note: cleanNote || null,
    });

    await tx.insert(transactions).values({
      id: txId,
      userId: sender.id,
      type: 'Transfer Out',
      method: `To ${recipient.name} (${recipient.referralCode})`.slice(0, 180),
      amount: amt,
      status: 'Completed',
      date: stamp,
      note: cleanNote || null,
    });
  });

  return transferId;
}

export async function claimTransferRequestInNeon(params: {
  transferId: string;
  claimingUserId: string;
}): Promise<void> {
  await ensureNeonSchemaAndSeed();
  const txId = nextNeonId('TRF');
  const stamp = formatStamp();

  if (!isDatabaseConfigured) {
    const req = memoryState.transferRequests.find((t) => t.id === params.transferId);
    if (!req || req.toUid !== params.claimingUserId || req.status !== 'PendingClaim') return;
    const recipient = memoryState.users.find((u) => u.id === req.toUid);
    if (!recipient) return;
    req.status = 'Completed';
    recipient.accountBalance = Number((recipient.accountBalance + req.amount).toFixed(2));
    memoryState.transactions.unshift({
      id: txId,
      userId: req.toUid,
      type: 'Transfer In',
      method: `From ${req.fromName}`.slice(0, 180),
      amount: req.amount,
      status: 'Completed',
      date: stamp,
      note: req.note,
    });
    return;
  }

  await db.transaction(async (tx) => {
    const claimedRows = await tx
      .update(transferRequests)
      .set({ status: 'Completed' })
      .where(and(
        eq(transferRequests.id, params.transferId),
        eq(transferRequests.toUid, params.claimingUserId),
        eq(transferRequests.status, 'PendingClaim')
      ))
      .returning({
        toUid: transferRequests.toUid,
        fromName: transferRequests.fromName,
        amount: transferRequests.amount,
        note: transferRequests.note,
      });
    const claimed = claimedRows[0];
    if (!claimed) return;

    await tx
      .update(users)
      .set({
        accountBalance: sql`${users.accountBalance} + ${Number(claimed.amount)}`,
        updatedAt: new Date(),
      })
      .where(eq(users.id, claimed.toUid));

    const req = claimed;

    await tx.insert(transactions).values({
      id: txId,
      userId: req.toUid,
      type: 'Transfer In',
      method: `From ${req.fromName}`.slice(0, 180),
      amount: Number(req.amount),
      status: 'Completed',
      date: stamp,
      note: req.note || null,
    });
  });
}

export async function executeSwapInNeon(params: {
  userId: string;
  fromSymbol: 'USD' | 'USDC' | 'USDT' | 'BTC' | 'ETH' | 'BNB' | 'SOL' | 'XRP' | 'DOGE';
  toSymbol: 'USD' | 'USDC' | 'USDT' | 'BTC' | 'ETH' | 'BNB' | 'SOL' | 'XRP' | 'DOGE';
  fromAmount: number;
  prices: Record<'USD' | 'USDC' | 'USDT' | 'BTC' | 'ETH' | 'BNB' | 'SOL' | 'XRP' | 'DOGE', number>;
}): Promise<{
  id: string;
  fromAmount: number;
  toAmount: number;
  usdAmount: number;
  note: string;
}> {
  await ensureNeonSchemaAndSeed();
  const { fromSymbol, toSymbol, prices } = params;
  if (fromSymbol === toSymbol) {
    throw new Error('Select two different assets to perform a swap.');
  }
  const fromAmount = Number(params.fromAmount);
  if (!Number.isFinite(fromAmount) || fromAmount <= 0) {
    throw new Error('Swap amount must be positive.');
  }

  const fromPrice = Number(prices[fromSymbol]);
  const toPrice = Number(prices[toSymbol]);
  if (!Number.isFinite(fromPrice) || fromPrice <= 0 || !Number.isFinite(toPrice) || toPrice <= 0) {
    throw new Error('Live exchange price quote is unavailable for selected pair.');
  }

  const grossUsdValue = fromAmount * fromPrice;
  const feeUsd = grossUsdValue * 0.0025;
  const netUsdValue = Math.max(0, grossUsdValue - feeUsd);
  const estimatedReceiveRaw = netUsdValue / toPrice;
  const estimatedReceive =
    toSymbol === 'USD'
      ? Number(estimatedReceiveRaw.toFixed(2))
      : Number(estimatedReceiveRaw.toFixed(8));
  if (estimatedReceive <= 0) {
    throw new Error('Swap amount is too small after conversion spread.');
  }

  const usdAmount = Number(grossUsdValue.toFixed(2));
  const method = `${fromAmount} ${fromSymbol} → ${estimatedReceive.toFixed(toSymbol === 'USD' ? 2 : 6)} ${toSymbol}`;
  const note = `Live Rate: 1 ${fromSymbol} = ${(fromPrice / toPrice).toFixed(6)} ${toSymbol}`;
  const swapTxId = nextNeonId('SWP');
  const stamp = formatStamp();

  if (!isDatabaseConfigured) {
    const user = memoryState.users.find((u) => u.id === params.userId);
    if (!user) throw new Error('User not found.');
    const nextCrypto: Record<string, number> = { ...user.cryptoBalances };
    const available =
      fromSymbol === 'USD' ? user.accountBalance : (nextCrypto[fromSymbol] ?? 0);
    if (fromAmount > available) {
      throw new Error(`Insufficient ${fromSymbol} balance available for swap.`);
    }

    let nextUsd = user.accountBalance;

    if (fromSymbol === 'USD') {
      nextUsd = Number((nextUsd - fromAmount).toFixed(2));
    } else {
      nextCrypto[fromSymbol] = Number(((nextCrypto[fromSymbol] ?? 0) - fromAmount).toFixed(8));
    }

    if (toSymbol === 'USD') {
      nextUsd = Number((nextUsd + estimatedReceive).toFixed(2));
    } else {
      nextCrypto[toSymbol] = Number(((nextCrypto[toSymbol] ?? 0) + estimatedReceive).toFixed(8));
    }

    user.accountBalance = nextUsd;
    user.cryptoBalances = nextCrypto as unknown as DbCryptoBalances;
    memoryState.transactions.unshift({
      id: swapTxId,
      userId: params.userId,
      type: 'Swap',
      method: method.slice(0, 180),
      amount: usdAmount,
      status: 'Completed',
      date: stamp,
      note: note.slice(0, 280),
    });
    return { id: swapTxId, fromAmount, toAmount: estimatedReceive, usdAmount, note };
  }

  await db.transaction(async (tx) => {
    const lockedRes = await tx.execute(
      sql`SELECT id, account_balance, crypto_balances FROM users WHERE id = ${params.userId} FOR UPDATE`
    );
    const lockedRow = lockedRes.rows[0] as
      | { id: string; account_balance: string | number; crypto_balances: DbCryptoBalances }
      | undefined;
    if (!lockedRow) {
      throw new Error('User not found.');
    }

    const currentUsd = Number(lockedRow.account_balance || 0);
    const currentCrypto: Record<string, number> = {
      ...EMPTY_BALANCES,
      ...(lockedRow.crypto_balances || {}),
    };

    const available = fromSymbol === 'USD' ? currentUsd : (currentCrypto[fromSymbol] ?? 0);
    if (fromAmount > available) {
      throw new Error(`Insufficient ${fromSymbol} balance available for swap.`);
    }

    let nextUsd = currentUsd;
    if (fromSymbol === 'USD') {
      nextUsd = Number((nextUsd - fromAmount).toFixed(2));
    } else {
      currentCrypto[fromSymbol] = Number(((currentCrypto[fromSymbol] ?? 0) - fromAmount).toFixed(8));
    }

    if (toSymbol === 'USD') {
      nextUsd = Number((nextUsd + estimatedReceive).toFixed(2));
    } else {
      currentCrypto[toSymbol] = Number(((currentCrypto[toSymbol] ?? 0) + estimatedReceive).toFixed(8));
    }

    await tx
      .update(users)
      .set({
        accountBalance: nextUsd,
        cryptoBalances: currentCrypto as unknown as DbCryptoBalances,
        updatedAt: new Date(),
      })
      .where(eq(users.id, params.userId));

    await tx.insert(transactions).values({
      id: swapTxId,
      userId: params.userId,
      type: 'Swap',
      method: method.slice(0, 180),
      amount: usdAmount,
      status: 'Completed',
      date: stamp,
      note: note.slice(0, 280),
    });
  });

  return { id: swapTxId, fromAmount, toAmount: estimatedReceive, usdAmount, note };
}

export async function investPlanInNeon(params: {
  userId: string;
  category: 'Standard' | 'Vacation' | 'Real Estate';
  planName: string;
  amount: number;
  dailyRate: string;
  durationDays: number;
  meta?: string;
  autoCompound?: boolean;
}): Promise<string> {
  await ensureNeonSchemaAndSeed();
  const prefix =
    params.category === 'Vacation' ? 'VAC' : params.category === 'Real Estate' ? 'RE' : 'INV';
  const invId = nextNeonId(prefix);
  const txId = nextNeonId('TX');
  const nowMs = Date.now();
  const stamp = formatStamp();
  const amt = Number(params.amount.toFixed(2));
  if (amt <= 0) throw new Error('Investment amount must be positive.');

  const methodLabel =
    params.category === 'Standard'
      ? params.planName.slice(0, 180)
      : `${params.category} — ${params.planName}`.slice(0, 180);

  if (!isDatabaseConfigured) {
    const user = memoryState.users.find((u) => u.id === params.userId);
    if (!user) throw new Error('User not found.');
    if (amt > user.accountBalance) throw new Error('Insufficient balance.');
    user.accountBalance = Number((user.accountBalance - amt).toFixed(2));
    memoryState.investments.unshift({
      id: invId,
      userId: params.userId,
      category: params.category,
      planName: params.planName.slice(0, 140),
      amount: amt,
      dailyRate: params.dailyRate.slice(0, 24),
      durationDays: params.durationDays,
      status: 'Active',
      startedAt: stamp,
      meta: params.meta?.trim().slice(0, 160),
      startedAtMs: nowMs,
      lastAccrualMs: nowMs,
      payoutCyclesCompleted: 0,
      accruedProfit: 0,
      principalReturned: false,
      autoCompound: Boolean(params.autoCompound),
      autoRoiEnabled: true,
    });
    memoryState.transactions.unshift({
      id: txId,
      userId: params.userId,
      type: 'Investment',
      method: methodLabel,
      amount: amt,
      status: 'Completed',
      date: stamp,
    });
    return invId;
  }

  await db.transaction(async (tx) => {
    const rows = await tx.select().from(users).where(eq(users.id, params.userId)).limit(1);
    const user = rows[0];
    if (!user) throw new Error('User not found.');
    if (amt > Number(user.accountBalance)) throw new Error('Insufficient account balance.');

    const debited = await tx
      .update(users)
      .set({
        accountBalance: sql`${users.accountBalance} - ${amt}`,
        updatedAt: new Date(),
      })
      .where(and(eq(users.id, params.userId), sql`${users.accountBalance} >= ${amt}`))
      .returning({ id: users.id });
    if (debited.length === 0) throw new Error('Insufficient balance; refresh and try again.');

    await tx.insert(investments).values({
      id: invId,
      userId: params.userId,
      category: params.category,
      planName: params.planName.slice(0, 140),
      amount: amt,
      dailyRate: params.dailyRate.slice(0, 24),
      durationDays: params.durationDays,
      status: 'Active',
      startedAt: stamp,
      meta: params.meta?.trim().slice(0, 160) || null,
      startedAtMs: nowMs,
      lastAccrualMs: nowMs,
      payoutCyclesCompleted: 0,
      accruedProfit: 0,
      principalReturned: false,
      autoCompound: Boolean(params.autoCompound),
      autoRoiEnabled: true,
    });

    await tx.insert(transactions).values({
      id: txId,
      userId: params.userId,
      type: 'Investment',
      method: methodLabel,
      amount: amt,
      status: 'Completed',
      date: stamp,
    });
  });

  return invId;
}

export async function updateAvatarInNeon(userId: string, avatarDataUrl?: string): Promise<void> {
  await ensureNeonSchemaAndSeed();
  const nextAvatar = avatarDataUrl ? avatarDataUrl.slice(0, 120000) : null;

  if (!isDatabaseConfigured) {
    const user = memoryState.users.find((u) => u.id === userId);
    if (user) user.avatarDataUrl = nextAvatar ?? undefined;
    return;
  }

  await db
    .update(users)
    .set({ avatarDataUrl: nextAvatar, updatedAt: new Date() })
    .where(eq(users.id, userId));
}

export async function updateProfileAndJointInNeon(params: {
  userId: string;
  email: string;
  displayName: string;
  accountType: 'Individual' | 'Joint';
  coOwnerName?: string;
  coOwnerEmail?: string;
  relationship?: string;
  authorizationMode?: 'Either Owner' | 'Dual Notice';
}): Promise<void> {
  await ensureNeonSchemaAndSeed();
  const cleanName = params.displayName.trim().slice(0, 120);
  const jointDetails: DbJointOwnerDetails | null =
    params.accountType === 'Joint'
      ? {
          coOwnerName: (params.coOwnerName || '').trim().slice(0, 120),
          coOwnerEmail: (params.coOwnerEmail || '').trim().toLowerCase().slice(0, 160),
          relationship: (params.relationship || 'Spouse').slice(0, 60),
          authorizationMode: params.authorizationMode === 'Dual Notice' ? 'Dual Notice' : 'Either Owner',
        }
      : null;

  if (!isDatabaseConfigured) {
    const user = memoryState.users.find((u) => u.id === params.userId);
    if (user) {
      user.name = cleanName;
      user.accountType = params.accountType;
      user.jointDetails = jointDetails ?? undefined;
    }
    return;
  }

  await db
    .update(users)
    .set({
      name: cleanName,
      accountType: params.accountType,
      jointDetails,
      updatedAt: new Date(),
    })
    .where(eq(users.id, params.userId));
}

export async function changePasswordInNeon(params: {
  userId: string;
  currentPassword: string;
  newPassword: string;
}): Promise<void> {
  await ensureNeonSchemaAndSeed();
  if (!params.newPassword || params.newPassword.length < 8) {
    throw new Error('New password must be at least 8 characters long.');
  }

  const nextHash = hashPassword(params.newPassword);
  const envAdminPass = process.env.ADMIN_PASSWORD?.trim();

  if (!isDatabaseConfigured) {
    const user = memoryState.users.find((u) => u.id === params.userId);
    if (!user) throw new Error('User not found.');
    if (user.role === 'admin' && envAdminPass) {
      throw new Error('Administrator password is managed by server environment settings.');
    }
    if (!user.passwordHash || !verifyPassword(params.currentPassword, user.passwordHash)) {
      throw new Error('Current password is incorrect.');
    }
    user.passwordHash = nextHash;
    return;
  }

  const rows = await db.select().from(users).where(eq(users.id, params.userId)).limit(1);
  const user = rows[0];
  if (!user) throw new Error('User not found.');
  if (user.role === 'admin' && envAdminPass) {
    throw new Error('Administrator password is managed by server environment settings.');
  }
  if (!user.passwordHash || !verifyPassword(params.currentPassword, user.passwordHash)) {
    throw new Error('Current password is incorrect.');
  }

  await db
    .update(users)
    .set({ passwordHash: nextHash, updatedAt: new Date() })
    .where(eq(users.id, params.userId));
}

export async function submitKycInNeon(params: {
  userId: string;
  submission: DbKycSubmission;
}): Promise<void> {
  await ensureNeonSchemaAndSeed();
  const cleanSub: DbKycSubmission = {
    legalName: params.submission.legalName.trim().slice(0, 120),
    country: params.submission.country.trim().slice(0, 80),
    documentType: params.submission.documentType,
    documentNumber: params.submission.documentNumber.trim().slice(0, 64),
    idFrontName: params.submission.idFrontName.slice(0, 120),
    idFrontDataUrl: (params.submission.idFrontDataUrl || '').slice(0, 250000),
    selfieName: params.submission.selfieName.slice(0, 120),
    selfieDataUrl: (params.submission.selfieDataUrl || '').slice(0, 250000),
    submittedAt: params.submission.submittedAt.slice(0, 40),
  };

  if (!isDatabaseConfigured) {
    const user = memoryState.users.find((u) => u.id === params.userId);
    if (user) {
      user.kycStatus = 'Pending';
      user.kycSubmission = cleanSub;
    }
    return;
  }

  await db
    .update(users)
    .set({
      kycStatus: 'Pending',
      kycSubmission: cleanSub,
      updatedAt: new Date(),
    })
    .where(eq(users.id, params.userId));
}

export async function decideKycInNeon(
  targetUserId: string,
  decision: 'Approved' | 'Rejected',
  adminNote: string
): Promise<void> {
  await ensureNeonSchemaAndSeed();

  if (!isDatabaseConfigured) {
    const user = memoryState.users.find((u) => u.id === targetUserId);
    if (user) {
      user.kycStatus = decision;
      if (user.kycSubmission) {
        user.kycSubmission = {
          ...user.kycSubmission,
          reviewedAt: formatStamp(),
          adminNote: adminNote.slice(0, 300),
        };
      }
    }
    return;
  }

  const rows = await db.select().from(users).where(eq(users.id, targetUserId)).limit(1);
  const existing = rows[0];
  if (!existing) throw new Error('User not found.');

  const nextSub = existing.kycSubmission
    ? {
        ...existing.kycSubmission,
        reviewedAt: formatStamp(),
        adminNote: adminNote.slice(0, 300),
      }
    : null;

  await db
    .update(users)
    .set({
      kycStatus: decision,
      kycSubmission: nextSub,
      updatedAt: new Date(),
    })
    .where(eq(users.id, targetUserId));
}

export async function approveDepositInNeon(txId: string): Promise<void> {
  await ensureNeonSchemaAndSeed();

  if (!isDatabaseConfigured) {
    const tx = memoryState.transactions.find((t) => t.id === txId);
    if (!tx || tx.type !== 'Deposit' || tx.status !== 'Pending') return;
    const owner = memoryState.users.find((u) => u.id === tx.userId);
    if (!owner) return;
    tx.status = 'Completed';
    owner.accountBalance = Number((owner.accountBalance + tx.amount).toFixed(2));
    owner.totalDeposit = Number((owner.totalDeposit + tx.amount).toFixed(2));
    return;
  }

  await db.transaction(async (trx) => {
    const approvedRows = await trx
      .update(transactions)
      .set({ status: 'Completed' })
      .where(and(
        eq(transactions.id, txId),
        eq(transactions.type, 'Deposit'),
        eq(transactions.status, 'Pending')
      ))
      .returning({ userId: transactions.userId, amount: transactions.amount });
    const approved = approvedRows[0];
    if (!approved) return;

    await trx
      .update(users)
      .set({
        accountBalance: sql`${users.accountBalance} + ${Number(approved.amount)}`,
        totalDeposit: sql`${users.totalDeposit} + ${Number(approved.amount)}`,
        updatedAt: new Date(),
      })
      .where(eq(users.id, approved.userId));
  });
}

function appendRejectionReasonToNote(existingNote: string | null | undefined, reason?: string): string | null {
  const cleanReason = reason?.trim().slice(0, 220) || '';
  const base = (existingNote || '').trim();
  if (!cleanReason) {
    return base || null;
  }
  const tag = `Rejection Reason: ${cleanReason}`;
  if (!base) return tag.slice(0, 280);
  if (base.includes('Rejection Reason:')) {
    return `${base.replace(/\|\s*Rejection Reason:.*$/i, '').trim()} | ${tag}`.slice(0, 280);
  }
  return `${base} | ${tag}`.slice(0, 280);
}

export async function declineDepositInNeon(txId: string, reason?: string): Promise<void> {
  await ensureNeonSchemaAndSeed();
  if (!isDatabaseConfigured) {
    const tx = memoryState.transactions.find((t) => t.id === txId);
    if (tx?.type === 'Deposit' && tx.status === 'Pending') {
      tx.status = 'Cancelled';
      const nextNote = appendRejectionReasonToNote(tx.note, reason);
      if (nextNote) tx.note = nextNote;
    }
    return;
  }
  await db.transaction(async (trx) => {
    const existingRows = await trx
      .select({ id: transactions.id, note: transactions.note })
      .from(transactions)
      .where(and(eq(transactions.id, txId), eq(transactions.type, 'Deposit'), eq(transactions.status, 'Pending')))
      .limit(1);
    const existing = existingRows[0];
    if (!existing) return;
    const nextNote = appendRejectionReasonToNote(existing.note, reason);
    await trx
      .update(transactions)
      .set({ status: 'Cancelled', note: nextNote })
      .where(and(eq(transactions.id, txId), eq(transactions.type, 'Deposit'), eq(transactions.status, 'Pending')));
  });
}

export async function approveWithdrawalInNeon(txId: string): Promise<void> {
  await ensureNeonSchemaAndSeed();
  if (!isDatabaseConfigured) {
    const tx = memoryState.transactions.find((t) => t.id === txId);
    if (tx?.type === 'Withdrawal' && tx.status === 'Pending') tx.status = 'Completed';
    return;
  }
  await db.update(transactions)
    .set({ status: 'Completed' })
    .where(and(eq(transactions.id, txId), eq(transactions.type, 'Withdrawal'), eq(transactions.status, 'Pending')));
}

export async function declineWithdrawalInNeon(txId: string, reason?: string): Promise<void> {
  await ensureNeonSchemaAndSeed();

  if (!isDatabaseConfigured) {
    const tx = memoryState.transactions.find((t) => t.id === txId);
    if (!tx || tx.type !== 'Withdrawal' || tx.status !== 'Pending') return;
    const owner = memoryState.users.find((u) => u.id === tx.userId);
    if (!owner) return;
    tx.status = 'Cancelled';
    const nextNote = appendRejectionReasonToNote(tx.note, reason);
    if (nextNote) tx.note = nextNote;
    owner.accountBalance = Number((owner.accountBalance + tx.amount).toFixed(2));
    return;
  }

  await db.transaction(async (trx) => {
    const existingRows = await trx
      .select({ id: transactions.id, note: transactions.note })
      .from(transactions)
      .where(and(eq(transactions.id, txId), eq(transactions.type, 'Withdrawal'), eq(transactions.status, 'Pending')))
      .limit(1);
    const existing = existingRows[0];
    if (!existing) return;
    const nextNote = appendRejectionReasonToNote(existing.note, reason);

    const cancelledRows = await trx
      .update(transactions)
      .set({ status: 'Cancelled', note: nextNote })
      .where(and(
        eq(transactions.id, txId),
        eq(transactions.type, 'Withdrawal'),
        eq(transactions.status, 'Pending')
      ))
      .returning({ userId: transactions.userId, amount: transactions.amount });
    const cancelled = cancelledRows[0];
    if (!cancelled) return;

    await trx
      .update(users)
      .set({
        accountBalance: sql`${users.accountBalance} + ${Number(cancelled.amount)}`,
        updatedAt: new Date(),
      })
      .where(eq(users.id, cancelled.userId));
  });
}

const ROI_CYCLE_MS = 24 * 60 * 60 * 1000;

function parseRoiDailyRatePct(dailyRate: string): number {
  const num = parseFloat(String(dailyRate || '0').replace(/[^0-9.-]/g, ''));
  return Number.isFinite(num) && num > 0 ? num : 0;
}

function parseRoiStampToMs(stamp: string): number {
  if (!stamp) return Date.now();
  const normalized = stamp.includes('T') ? stamp : stamp.replace(' ', 'T');
  const parsed = Date.parse(normalized.endsWith('Z') ? normalized : `${normalized}Z`);
  return Number.isFinite(parsed) ? parsed : Date.now();
}

export interface AuthoritativeRoiSettlementResult {
  settledCount: number;
  maturedCount: number;
  totalYieldCredited: number;
  totalPrincipalReturned: number;
  userSummary: Record<string, { balanceDelta: number; profitDelta: number; planCount: number }>;
}

export async function settleDueRoiAuthoritativeInNeon(params: {
  requesterId: string;
  isAdmin: boolean;
  onlyUserId?: string;
  forceOneCycleForIds?: string[];
  bypassGlobalPause?: boolean;
}): Promise<AuthoritativeRoiSettlementResult> {
  await ensureNeonSchemaAndSeed();
  const forceSet = new Set(
    params.isAdmin && Array.isArray(params.forceOneCycleForIds) ? params.forceOneCycleForIds : []
  );
  const currentSettings = await getPlatformSettingsInNeon();
  if (!params.bypassGlobalPause && !currentSettings.autoRoiGlobalEnabled && forceSet.size === 0) {
    return {
      settledCount: 0,
      maturedCount: 0,
      totalYieldCredited: 0,
      totalPrincipalReturned: 0,
      userSummary: {},
    };
  }

  const nowMs = Date.now();
  const stamp = formatStamp();
  const userSummary: Record<string, { balanceDelta: number; profitDelta: number; planCount: number }> = {};
  let settledCount = 0;
  let maturedCount = 0;
  let totalYieldCredited = 0;
  let totalPrincipalReturned = 0;

  const computePlanDelta = (inv: {
    id: string;
    userId: string;
    planName: string;
    amount: number;
    dailyRate: string;
    durationDays: number;
    startedAt: string;
    startedAtMs?: number | null;
    lastAccrualMs?: number | null;
    payoutCyclesCompleted?: number | null;
    accruedProfit?: number | null;
    principalReturned?: boolean | null;
    autoCompound?: boolean | null;
    autoRoiEnabled?: boolean | null;
  }) => {
    const isForced = params.isAdmin && forceSet.has(inv.id);
    if (!params.isAdmin && inv.userId !== params.requesterId) return null;
    if (params.onlyUserId && inv.userId !== params.onlyUserId) return null;
    if (!isForced && inv.autoRoiEnabled === false) return null;

    const ratePct = parseRoiDailyRatePct(inv.dailyRate);
    if (ratePct <= 0) return null;

    const duration = Math.max(1, Number(inv.durationDays || 30));
    const prevCycles = Math.max(0, Number(inv.payoutCyclesCompleted || 0));
    const remainingCycles = Math.max(0, duration - prevCycles);
    const baseStartMs =
      Number(inv.startedAtMs || 0) > 0 ? Number(inv.startedAtMs) : parseRoiStampToMs(inv.startedAt);
    const prevLastAccrualMs =
      Number(inv.lastAccrualMs || 0) > 0
        ? Number(inv.lastAccrualMs)
        : baseStartMs + prevCycles * ROI_CYCLE_MS;

    const naturalDue =
      remainingCycles > 0
        ? Math.min(remainingCycles, Math.floor(Math.max(0, nowMs - prevLastAccrualMs) / ROI_CYCLE_MS))
        : 0;
    const cyclesToSettle =
      remainingCycles > 0
        ? isForced
          ? Math.min(remainingCycles, Math.max(1, naturalDue))
          : naturalDue
        : 0;

    let workingPrincipal = Number(inv.amount || 0);
    let totalCycleProfit = 0;
    for (let i = 0; i < cyclesToSettle; i++) {
      const cycleYield = Number(((workingPrincipal * ratePct) / 100).toFixed(2));
      totalCycleProfit = Number((totalCycleProfit + cycleYield).toFixed(2));
      if (inv.autoCompound) {
        workingPrincipal = Number((workingPrincipal + cycleYield).toFixed(2));
      }
    }

    const nextCycles = prevCycles + cyclesToSettle;
    const maturedNow = nextCycles >= duration;
    const shouldReturnPrincipal = maturedNow && !inv.principalReturned;
    const principalReturnedAmount = shouldReturnPrincipal ? Number(workingPrincipal.toFixed(2)) : 0;

    if (cyclesToSettle === 0 && !shouldReturnPrincipal) return null;

    const roiCreditToBalance = inv.autoCompound ? 0 : totalCycleProfit;
    const nextAccrualMs = isForced
      ? Math.max(nowMs, prevLastAccrualMs + cyclesToSettle * ROI_CYCLE_MS)
      : prevLastAccrualMs + cyclesToSettle * ROI_CYCLE_MS;

    return {
      isForced,
      prevCycles,
      cyclesToSettle,
      nextCycles,
      maturedNow,
      shouldReturnPrincipal,
      totalCycleProfit,
      principalReturnedAmount,
      roiCreditToBalance,
      workingPrincipal,
      nextAccruedProfit: Number((Number(inv.accruedProfit || 0) + totalCycleProfit).toFixed(2)),
      nextAccrualMs,
      ratePct,
      duration,
    };
  };

  if (!isDatabaseConfigured) {
    for (const inv of memoryState.investments) {
      if (inv.status !== 'Active') continue;
      const calc = computePlanDelta(inv);
      if (!calc) continue;

      inv.amount = calc.workingPrincipal;
      inv.payoutCyclesCompleted = calc.nextCycles;
      inv.accruedProfit = calc.nextAccruedProfit;
      inv.lastAccrualMs = calc.nextAccrualMs;
      inv.lastPayoutAt = stamp;
      inv.status = calc.maturedNow ? 'Completed' : 'Active';
      inv.principalReturned = Boolean(inv.principalReturned || calc.shouldReturnPrincipal);

      const owner = memoryState.users.find((u) => u.id === inv.userId);
      if (!owner) continue;

      if (calc.totalCycleProfit > 0) {
        const roiTxId = `ROI-${inv.id}-C${calc.prevCycles + 1}-${calc.nextCycles}`;
        if (!memoryState.transactions.some((t) => t.id === roiTxId)) {
          memoryState.transactions.unshift({
            id: roiTxId,
            userId: inv.userId,
            type: 'Bonus',
            method: `Auto ROI — ${inv.planName}`.slice(0, 180),
            amount: calc.totalCycleProfit,
            status: 'Completed',
            date: stamp,
            note: `Cycle ${calc.nextCycles}/${calc.duration} (${calc.ratePct.toFixed(2)}%/d)${
              inv.autoCompound ? ' · Compounded' : ''
            }`.slice(0, 280),
          });
        }
      }

      if (calc.principalReturnedAmount > 0) {
        const matTxId = `ROI-MAT-${inv.id}`;
        if (!memoryState.transactions.some((t) => t.id === matTxId)) {
          memoryState.transactions.unshift({
            id: matTxId,
            userId: inv.userId,
            type: 'Bonus',
            method: `Plan Maturity Return — ${inv.planName}`.slice(0, 180),
            amount: calc.principalReturnedAmount,
            status: 'Completed',
            date: stamp,
            note: `Principal returned after ${calc.duration} completed cycles`.slice(0, 280),
          });
        }
      }

      const deltaBal = Number((calc.roiCreditToBalance + calc.principalReturnedAmount).toFixed(2));
      owner.totalProfit = Number((owner.totalProfit + calc.totalCycleProfit).toFixed(2));
      owner.accountBalance = Number((owner.accountBalance + deltaBal).toFixed(2));

      const entry = userSummary[inv.userId] || { balanceDelta: 0, profitDelta: 0, planCount: 0 };
      entry.profitDelta = Number((entry.profitDelta + calc.totalCycleProfit).toFixed(2));
      entry.balanceDelta = Number((entry.balanceDelta + deltaBal).toFixed(2));
      entry.planCount += 1;
      userSummary[inv.userId] = entry;

      settledCount += 1;
      if (calc.maturedNow) maturedCount += 1;
      totalYieldCredited = Number((totalYieldCredited + calc.totalCycleProfit).toFixed(2));
      totalPrincipalReturned = Number((totalPrincipalReturned + calc.principalReturnedAmount).toFixed(2));
    }

    return {
      settledCount,
      maturedCount,
      totalYieldCredited,
      totalPrincipalReturned,
      userSummary,
    };
  }

  await db.transaction(async (trx) => {
    const activeRows = params.onlyUserId
      ? await trx
          .select()
          .from(investments)
          .where(and(eq(investments.status, 'Active'), eq(investments.userId, params.onlyUserId)))
      : await trx.select().from(investments).where(eq(investments.status, 'Active'));

    for (const inv of activeRows) {
      const calc = computePlanDelta(inv);
      if (!calc) continue;

      const updated = await trx
        .update(investments)
        .set({
          status: calc.maturedNow ? 'Completed' : 'Active',
          amount: calc.workingPrincipal,
          lastAccrualMs: calc.nextAccrualMs,
          lastPayoutAt: stamp,
          payoutCyclesCompleted: calc.nextCycles,
          accruedProfit: calc.nextAccruedProfit,
          principalReturned: Boolean(inv.principalReturned || calc.shouldReturnPrincipal),
        })
        .where(
          and(
            eq(investments.id, inv.id),
            eq(investments.status, 'Active'),
            eq(investments.payoutCyclesCompleted, calc.prevCycles)
          )
        )
        .returning({ id: investments.id });

      if (updated.length === 0) continue;

      if (calc.totalCycleProfit > 0) {
        await trx
          .insert(transactions)
          .values({
            id: `ROI-${inv.id}-C${calc.prevCycles + 1}-${calc.nextCycles}`,
            userId: inv.userId,
            type: 'Bonus',
            method: `Auto ROI — ${inv.planName}`.slice(0, 180),
            amount: calc.totalCycleProfit,
            status: 'Completed',
            date: stamp,
            note: `Cycle ${calc.nextCycles}/${calc.duration} (${calc.ratePct.toFixed(2)}%/d)${
              inv.autoCompound ? ' · Compounded' : ''
            }`.slice(0, 280),
          })
          .onConflictDoNothing();
      }

      if (calc.principalReturnedAmount > 0) {
        await trx
          .insert(transactions)
          .values({
            id: `ROI-MAT-${inv.id}`,
            userId: inv.userId,
            type: 'Bonus',
            method: `Plan Maturity Return — ${inv.planName}`.slice(0, 180),
            amount: calc.principalReturnedAmount,
            status: 'Completed',
            date: stamp,
            note: `Principal returned after ${calc.duration} completed cycles`.slice(0, 280),
          })
          .onConflictDoNothing();
      }

      const deltaBal = Number((calc.roiCreditToBalance + calc.principalReturnedAmount).toFixed(2));
      const entry = userSummary[inv.userId] || { balanceDelta: 0, profitDelta: 0, planCount: 0 };
      entry.profitDelta = Number((entry.profitDelta + calc.totalCycleProfit).toFixed(2));
      entry.balanceDelta = Number((entry.balanceDelta + deltaBal).toFixed(2));
      entry.planCount += 1;
      userSummary[inv.userId] = entry;

      settledCount += 1;
      if (calc.maturedNow) maturedCount += 1;
      totalYieldCredited = Number((totalYieldCredited + calc.totalCycleProfit).toFixed(2));
      totalPrincipalReturned = Number((totalPrincipalReturned + calc.principalReturnedAmount).toFixed(2));
    }

    for (const [uid, delta] of Object.entries(userSummary)) {
      if (!delta.balanceDelta && !delta.profitDelta) continue;
      await trx
        .update(users)
        .set({
          totalProfit: sql`${users.totalProfit} + ${delta.profitDelta}`,
          accountBalance: sql`${users.accountBalance} + ${delta.balanceDelta}`,
          updatedAt: new Date(),
        })
        .where(eq(users.id, uid));
    }
  });

  return {
    settledCount,
    maturedCount,
    totalYieldCredited,
    totalPrincipalReturned,
    userSummary,
  };
}

export async function toggleInvestmentSettingsInNeon(params: {
  invId: string;
  requesterId: string;
  isAdmin: boolean;
  autoCompound?: boolean;
  autoRoiEnabled?: boolean;
}): Promise<boolean> {
  await ensureNeonSchemaAndSeed();

  if (!isDatabaseConfigured) {
    const inv = memoryState.investments.find((i) => i.id === params.invId);
    if (!inv) return false;
    if (!params.isAdmin && inv.userId !== params.requesterId) return false;
    if (typeof params.autoCompound === 'boolean') inv.autoCompound = params.autoCompound;
    if (typeof params.autoRoiEnabled === 'boolean') inv.autoRoiEnabled = params.autoRoiEnabled;
    return true;
  }

  const rows = await db
    .select({ id: investments.id, userId: investments.userId })
    .from(investments)
    .where(eq(investments.id, params.invId))
    .limit(1);
  const row = rows[0];
  if (!row) return false;
  if (!params.isAdmin && row.userId !== params.requesterId) return false;

  const updates: Partial<typeof investments.$inferInsert> = {};
  if (typeof params.autoCompound === 'boolean') updates.autoCompound = params.autoCompound;
  if (typeof params.autoRoiEnabled === 'boolean') updates.autoRoiEnabled = params.autoRoiEnabled;
  if (Object.keys(updates).length === 0) return true;

  await db.update(investments).set(updates).where(eq(investments.id, params.invId));
  return true;
}

export async function toggleUserStatusInNeon(
  targetUserId: string,
  accountStatus: 'Active' | 'Blocked'
): Promise<void> {
  await ensureNeonSchemaAndSeed();
  if (!isDatabaseConfigured) {
    const user = memoryState.users.find((u) => u.id === targetUserId);
    if (user) user.accountStatus = accountStatus;
    return;
  }
  await db
    .update(users)
    .set({ accountStatus, updatedAt: new Date() })
    .where(eq(users.id, targetUserId));
}

export async function adjustUserFundsInNeon(params: {
  targetUserId: string;
  accountBalance: number;
  totalProfit: number;
  bonus: number;
  note?: string;
}): Promise<void> {
  await ensureNeonSchemaAndSeed();
  const stamp = formatStamp();

  if (!isDatabaseConfigured) {
    const user = memoryState.users.find((u) => u.id === params.targetUserId);
    if (!user) throw new Error('User not found.');
    user.accountBalance = Number(params.accountBalance.toFixed(2));
    user.totalProfit = Number(params.totalProfit.toFixed(2));
    user.bonus = Number(params.bonus.toFixed(2));
    if (params.note) {
      memoryState.transactions.unshift({
        id: nextNeonId('ADJ'),
        userId: params.targetUserId,
        type: 'Bonus',
        method: 'Admin Balance Adjustment',
        amount: 0,
        status: 'Completed',
        date: stamp,
        note: params.note.slice(0, 280),
      });
    }
    return;
  }

  await db.transaction(async (trx) => {
    await trx
      .update(users)
      .set({
        accountBalance: Number(params.accountBalance.toFixed(2)),
        totalProfit: Number(params.totalProfit.toFixed(2)),
        bonus: Number(params.bonus.toFixed(2)),
        updatedAt: new Date(),
      })
      .where(eq(users.id, params.targetUserId));

    if (params.note) {
      await trx.insert(transactions).values({
        id: nextNeonId('ADJ'),
        userId: params.targetUserId,
        type: 'Bonus',
        method: 'Admin Balance Adjustment',
        amount: 0,
        status: 'Completed',
        date: stamp,
        note: params.note.slice(0, 280),
      });
    }
  });
}

export async function createTicketInNeon(params: {
  userId: string;
  senderEmail: string;
  targetDeskEmail: string;
  subject: string;
  message: string;
}): Promise<string> {
  await ensureNeonSchemaAndSeed();
  const id = nextNeonId('MSG');
  const date = formatStamp();

  if (!isDatabaseConfigured) {
    memoryState.tickets.unshift({
      id,
      userId: params.userId,
      senderEmail: params.senderEmail.slice(0, 160),
      targetDeskEmail: params.targetDeskEmail,
      subject: params.subject.trim().slice(0, 160),
      message: params.message.trim().slice(0, 2000),
      date,
    });
    return id;
  }

  await db.insert(tickets).values({
    id,
    userId: params.userId,
    senderEmail: params.senderEmail.slice(0, 160),
    targetDeskEmail: params.targetDeskEmail,
    subject: params.subject.trim().slice(0, 160),
    message: params.message.trim().slice(0, 2000),
    date,
  });

  return id;
}

export async function logVisitorLocationInNeon(
  reporterUserId: string | null,
  log: Omit<RepoLocationLog, 'id'>
): Promise<string> {
  await ensureNeonSchemaAndSeed();
  const id = nextNeonId('LOC');
  const clean = {
    id,
    reporterUserId: reporterUserId || null,
    refCode: (log.refCode || 'DIRECT').toUpperCase().slice(0, 40),
    clickedUrl: (log.clickedUrl || '/').slice(0, 400),
    latitude: (log.latitude || 'Unknown').slice(0, 64),
    longitude: (log.longitude || 'Unknown').slice(0, 64),
    accuracyLabel: (log.accuracyLabel || 'Browser telemetry').slice(0, 120),
    timezone: (log.timezone || 'UTC').slice(0, 80),
    language: (log.language || 'en-US').slice(0, 40),
    deviceSummary: (log.deviceSummary || 'Browser').slice(0, 160),
    timestamp: (log.timestamp || formatStamp()).slice(0, 40),
  };

  if (!isDatabaseConfigured) {
    memoryState.locationLogs.unshift({
      ...clean,
      reporterUserId: clean.reporterUserId ?? undefined,
    });
    return id;
  }

  await db.insert(locationLogs).values(clean);
  return id;
}

export async function saveCryptoWalletInNeon(wallet: RepoCryptoWallet): Promise<void> {
  await ensureNeonSchemaAndSeed();
  if (!isDatabaseConfigured) {
    const idx = memoryState.cryptoWallets.findIndex((w) => w.id === wallet.id);
    if (idx >= 0) {
      memoryState.cryptoWallets[idx] = wallet;
    } else {
      memoryState.cryptoWallets.push(wallet);
    }
    return;
  }

  await db
    .insert(cryptoWallets)
    .values({
      id: wallet.id,
      cryptocurrency: wallet.cryptocurrency,
      symbol: wallet.symbol,
      network: wallet.network,
      address: wallet.address,
      label: wallet.label,
      status: wallet.status,
      minDeposit: Number(wallet.minDeposit),
      maxDeposit: Number(wallet.maxDeposit),
      instructions: wallet.instructions,
      createdAt: wallet.createdAt,
      updatedAt: wallet.updatedAt,
      updatedByAdminName: wallet.updatedByAdminName,
      updatedByAdminEmail: wallet.updatedByAdminEmail,
      assignedUserIds: wallet.assignedUserIds || [],
    })
    .onConflictDoUpdate({
      target: cryptoWallets.id,
      set: {
        cryptocurrency: wallet.cryptocurrency,
        symbol: wallet.symbol,
        network: wallet.network,
        address: wallet.address,
        label: wallet.label,
        status: wallet.status,
        minDeposit: Number(wallet.minDeposit),
        maxDeposit: Number(wallet.maxDeposit),
        instructions: wallet.instructions,
        updatedAt: wallet.updatedAt,
        updatedByAdminName: wallet.updatedByAdminName,
        updatedByAdminEmail: wallet.updatedByAdminEmail,
        assignedUserIds: wallet.assignedUserIds || [],
      },
    });
}

export async function deleteCryptoWalletInNeon(walletId: string): Promise<void> {
  await ensureNeonSchemaAndSeed();
  if (!isDatabaseConfigured) {
    memoryState.cryptoWallets = memoryState.cryptoWallets.filter((w) => w.id !== walletId);
    return;
  }
  await db.delete(cryptoWallets).where(eq(cryptoWallets.id, walletId));
}

export async function getUserPublicByIdInNeon(userId: string): Promise<PublicUserAccount | null> {
  await ensureNeonSchemaAndSeed();
  if (!isDatabaseConfigured) {
    const found = memoryState.users.find((u) => u.id === userId);
    return found ? stripMemoryUser(found) : null;
  }
  const rows = await db.select().from(users).where(eq(users.id, userId)).limit(1);
  return rows[0] ? mapDbUser(rows[0]) : null;
}

export async function getTransactionByIdInNeon(txId: string): Promise<RepoTransaction | null> {
  await ensureNeonSchemaAndSeed();
  if (!isDatabaseConfigured) {
    const found = memoryState.transactions.find((t) => t.id === txId);
    return found ? { ...found } : null;
  }
  const rows = await db.select().from(transactions).where(eq(transactions.id, txId)).limit(1);
  const t = rows[0];
  if (!t) return null;
  return {
    id: t.id,
    userId: t.userId,
    type: t.type as RepoTransaction['type'],
    method: t.method,
    amount: Number(t.amount),
    status: t.status as RepoTransaction['status'],
    date: t.date,
    note: t.note ?? undefined,
    proofName: t.proofName ?? undefined,
    proofDataUrl: t.proofDataUrl ?? undefined,
  };
}

export async function getTransferRequestByIdInNeon(
  transferId: string
): Promise<RepoTransferRequest | null> {
  await ensureNeonSchemaAndSeed();
  if (!isDatabaseConfigured) {
    const found = memoryState.transferRequests.find((t) => t.id === transferId);
    return found ? { ...found } : null;
  }
  const rows = await db
    .select()
    .from(transferRequests)
    .where(eq(transferRequests.id, transferId))
    .limit(1);
  const tr = rows[0];
  if (!tr) return null;
  return {
    id: tr.id,
    fromUid: tr.fromUid,
    fromName: tr.fromName,
    toUid: tr.toUid,
    toName: tr.toName,
    toRefCode: tr.toRefCode,
    amount: Number(tr.amount),
    status: tr.status === 'Completed' ? 'Completed' : 'PendingClaim',
    note: tr.note ?? undefined,
  };
}

export async function getUserPublicByEmailInNeon(email: string): Promise<PublicUserAccount | null> {
  await ensureNeonSchemaAndSeed();
  const cleanEmail = email.trim().toLowerCase();
  if (!cleanEmail) return null;
  if (!isDatabaseConfigured) {
    const found = memoryState.users.find((u) => u.email.toLowerCase() === cleanEmail);
    return found ? stripMemoryUser(found) : null;
  }
  const rows = await db.select().from(users).where(eq(users.email, cleanEmail)).limit(1);
  return rows[0] ? mapDbUser(rows[0]) : null;
}
