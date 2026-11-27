import { sql } from "drizzle-orm";
import {
  bigint,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { v7 } from "uuid";

const id = () =>
  uuid("id")
    .primaryKey()
    .$defaultFn(() => v7());
const ts = (name: string) => timestamp(name, { withTimezone: true });
const userRef = () =>
  uuid("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" });

export const users = pgTable(
  "users",
  {
    id: id(),
    email: text("email").notNull(),
    emailVerifiedAt: ts("email_verified_at"),
    kdfParams: jsonb("kdf_params").notNull(),
    kdfSalt: text("kdf_salt").notNull(),
    authHash: text("auth_hash").notNull(),
    wrappedAccountKey: text("wrapped_account_key").notNull(),
    wrappedAccountKeyRecovery: text("wrapped_account_key_recovery").notNull(),
    recoveryAuthHash: text("recovery_auth_hash").notNull(),
    totpLoginSecretEnc: text("totp_login_secret_enc"),
    /** Secret from 2fa/setup, not yet confirmed with a code. */
    totpLoginPendingEnc: text("totp_login_pending_enc"),
    totpLoginLastStep: bigint("totp_login_last_step", { mode: "number" }),
    revision: bigint("revision", { mode: "number" }).notNull().default(0),
    /** Highest revision among rows hard-deleted by the purge; clients synced before it must reset. */
    purgedRevision: bigint("purged_revision", { mode: "number" }).notNull().default(0),
    /**
     * Changes whenever the vault data is restored from a backup (deploy.md: UPDATE after pg_restore).
     * A client that synced under another epoch gets a full sync with reset: its revision may be
     * meaningless against the restored data.
     */
    syncEpoch: text("sync_epoch").notNull().default(sql`gen_random_uuid()::text`),
    createdAt: ts("created_at").notNull().defaultNow(),
    deletedAt: ts("deleted_at"),
  },
  (t) => [uniqueIndex("users_email_lower_idx").on(sql`lower(${t.email})`)],
);

/** Account X25519 keypair: the public key in the clear, the private key wrapped under the account key. */
export const userKeys = pgTable("user_keys", {
  userId: uuid("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  publicKey: text("public_key").notNull(),
  privateKeyEnc: text("private_key_enc").notNull(),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const sessions = pgTable(
  "sessions",
  {
    id: id(),
    userId: userRef(),
    deviceName: text("device_name").notNull(),
    deviceType: text("device_type").notNull(),
    refreshTokenHash: text("refresh_token_hash").notNull(),
    /** Hash of the token before the last rotation; presenting it again means the token leaked. */
    prevRefreshTokenHash: text("prev_refresh_token_hash"),
    /** When the refresh token was last rotated; bounds the grace window for the previous token. */
    rotatedAt: ts("rotated_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
    lastSeenAt: ts("last_seen_at").notNull().defaultNow(),
    revokedAt: ts("revoked_at"),
  },
  (t) => [
    index("sessions_refresh_token_hash_idx").on(t.refreshTokenHash),
    index("sessions_prev_refresh_token_hash_idx").on(t.prevRefreshTokenHash),
  ],
);

export const folders = pgTable(
  "folders",
  {
    id: uuid("id").primaryKey(),
    userId: userRef(),
    parentId: uuid("parent_id"),
    nameEnc: text("name_enc").notNull(),
    revision: bigint("revision", { mode: "number" }).notNull(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    deletedAt: ts("deleted_at"),
  },
  (t) => [index("folders_user_revision_idx").on(t.userId, t.revision)],
);

export const items = pgTable(
  "items",
  {
    id: uuid("id").primaryKey(),
    userId: userRef(),
    folderId: uuid("folder_id"),
    wrappedItemKey: text("wrapped_item_key").notNull(),
    payloadEnc: text("payload_enc").notNull(),
    revision: bigint("revision", { mode: "number" }).notNull(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    deletedAt: ts("deleted_at"),
  },
  (t) => [index("items_user_revision_idx").on(t.userId, t.revision)],
);

export const auditLog = pgTable("audit_log", {
  id: id(),
  userId: userRef(),
  event: text("event").notNull(),
  ipHash: text("ip_hash"),
  userAgent: text("user_agent"),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const emailTokens = pgTable(
  "email_tokens",
  {
    id: id(),
    userId: userRef(),
    tokenHash: text("token_hash").notNull(),
    purpose: text("purpose").notNull(),
    expiresAt: ts("expires_at").notNull(),
    usedAt: ts("used_at"),
  },
  (t) => [index("email_tokens_token_hash_idx").on(t.tokenHash)],
);

/** Failed-login counter per email (HMAC), kept for unknown emails too so lockout reveals nothing. */
export const loginAttempts = pgTable("login_attempts", {
  emailHash: text("email_hash").primaryKey(),
  failed: integer("failed").notNull().default(0),
  lockedUntil: ts("locked_until"),
  /** Last counted attempt; the counter restarts when this is over 24 h old. */
  lastFailedAt: ts("last_failed_at"),
});
