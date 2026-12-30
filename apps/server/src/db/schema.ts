import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  type AnyPgColumn,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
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
    /** The user's encrypted space list (opaque to the server) and its optimistic-concurrency revision. */
    spaceListEnc: text("space_list_enc"),
    spaceListRevision: bigint("space_list_revision", { mode: "number" }).notNull().default(0),
    /** The session that wrote it (its id, also after that is gone); null from before this was kept. */
    spaceListBy: uuid("space_list_by"),
    /** Which account key everything personal is under: one more for each re-encryption (account/key-rotation.ts). */
    accountKeyVersion: integer("account_key_version").notNull().default(1),
    createdAt: ts("created_at").notNull().defaultNow(),
    deletedAt: ts("deleted_at"),
    /** Set only from the operator CLI (never by an API route); gates the feedback inbox. */
    isOperator: boolean("is_operator").notNull().default(false),
    /** Signed in at least once: the activity log, which said so before, is only kept for a year. */
    signedInBefore: boolean("signed_in_before").notNull().default(false),
    /** The last mail about a right master password that came without a 2FA code (at most one a day). */
    totpPromptMailedAt: ts("totp_prompt_mailed_at"),
    /** Set by the account's first signed team change; from then on unsigned ones are refused. */
    signsTeamChanges: boolean("signs_team_changes").notNull().default(false),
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
  /** Ed25519 signing key, uploaded after registration; the server stores these and never verifies them. */
  signPublicKey: text("sign_public_key"),
  signPrivateKeyEnc: text("sign_private_key_enc"),
  /** Signature by the signing key over (userId, X25519 public key). */
  keySig: text("key_sig"),
  createdAt: ts("created_at").notNull().defaultNow(),
});

/**
 * Earlier space lists of an account (users.space_list_enc holds the newest), for a device that can't open the newest:
 * a stolen session can overwrite it with anything. Opaque to the server.
 */
export const spaceListHistory = pgTable(
  "space_list_history",
  {
    userId: userRef(),
    revision: bigint("revision", { mode: "number" }).notNull(),
    enc: text("enc").notNull(),
    accountKeyVersion: integer("account_key_version").notNull(),
    /** The session that wrote it, as in `users.space_list_by`. */
    writtenBy: uuid("written_by"),
    /** When a newer list took its place. */
    replacedAt: ts("replaced_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.revision] })],
);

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
    /** Raised by a change of the account's credentials: only access tokens of this generation are accepted. */
    tokenGen: integer("token_gen").notNull().default(0),
    createdAt: ts("created_at").notNull().defaultNow(),
    lastSeenAt: ts("last_seen_at").notNull().defaultNow(),
    revokedAt: ts("revoked_at"),
    /** The login_known_networks row of the network it signed in from; null for sessions from before this column. */
    networkHash: text("network_hash"),
  },
  (t) => [
    index("sessions_refresh_token_hash_idx").on(t.refreshTokenHash),
    index("sessions_prev_refresh_token_hash_idx").on(t.prevRefreshTokenHash),
    index("sessions_user_idx").on(t.userId),
  ],
);

/** Team (shared space). The server only ever holds sealed key copies and encrypted names. */
export const teams = pgTable("teams", {
  id: uuid("id").primaryKey(),
  nameEnc: text("name_enc"),
  keyVersion: integer("key_version").notNull().default(1),
  rotationPending: boolean("rotation_pending").notNull().default(false),
  pendingRemovals: jsonb("pending_removals").notNull().default(sql`'[]'::jsonb`),
  revision: bigint("revision", { mode: "number" }).notNull().default(0),
  purgedRevision: bigint("purged_revision", { mode: "number" }).notNull().default(0),
  syncEpoch: text("sync_epoch").notNull().default(sql`gen_random_uuid()::text`),
  notesEnc: text("notes_enc"),
  /**
   * The verified members (user id and the public key the team key was sealed to), encrypted with
   * the team key (AAD team-roster:<teamId>:<keyVersion>). Written by clients only: on create, on
   * confirm and on rotation. Null for teams made before rosters existed.
   */
  rosterEnc: text("roster_enc"),
  /** The `seq` of the current signed roster (see team_rosters); null while the team has no signed list. */
  rosterSeq: integer("roster_seq"),
  /** Until when only session `writesHeldSession` of `writesHeldBy` may write, so that saves can't keep a key change from landing. */
  writesHeldUntil: ts("writes_held_until"),
  writesHeldBy: uuid("writes_held_by"),
  writesHeldSession: uuid("writes_held_session"),
  /**
   * Networks the team may be used from (normalized CIDRs or host names, each with an optional
   * `# comment`; see teams/ip-allowlist.ts); empty means any. Confirmed
   * members, admins included, outside it get 403 ip_restricted on every team action.
   */
  ipAllowlist: text("ip_allowlist").array().notNull().default(sql`'{}'::text[]`),
  createdAt: ts("created_at").notNull().defaultNow(),
});

/**
 * The chain of signed member lists, one row per `seq`, kept across rotations. The server checks
 * `seq` order only; the content is ciphertext under the team key at `key_version`.
 */
export const teamRosters = pgTable(
  "team_rosters",
  {
    teamId: uuid("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    seq: integer("seq").notNull(),
    keyVersion: integer("key_version").notNull(),
    rosterEnc: text("roster_enc").notNull(),
    /** Who stored it (no foreign key: it outlives their account). A rotation that removes them may replace it. */
    appendedBy: uuid("appended_by"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.teamId, t.seq] })],
);

/**
 * The team key chain, pointing backwards: key `key_version - 1` wrapped by key `key_version` (AAD
 * team-key-back:<teamId>:<keyVersion>), written by each rotation. A member holding an older key
 * checks a newly sealed key against it.
 */
export const teamKeyLinks = pgTable(
  "team_key_links",
  {
    teamId: uuid("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    keyVersion: integer("key_version").notNull(),
    linkEnc: text("link_enc").notNull(),
  },
  (t) => [primaryKey({ columns: [t.teamId, t.keyVersion] })],
);

export const teamMembers = pgTable(
  "team_members",
  {
    teamId: uuid("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    userId: userRef(),
    role: text("role").notNull(),
    status: text("status").notNull(),
    wrappedTeamKey: text("wrapped_team_key"),
    keyVersion: integer("key_version"),
    confirmedAt: ts("confirmed_at"),
    /** The admin who last fetched this accepted member's public key to confirm them. */
    confirmingAdminId: uuid("confirming_admin_id").references(() => users.id, { onDelete: "set null" }),
    /** The newest member list that admin's device held then, which their code in the check is tied to (null: an older app). */
    confirmingListSeq: integer("confirming_list_seq"),
    /**
     * Set while an admin is removing this confirmed member: they can read and write nothing of the team any more, so
     * they can't get in the way of the key change that removes them. Until then they are still in the signed list.
     */
    suspendedAt: ts("suspended_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.teamId, t.userId] }),
    index("team_members_user_idx").on(t.userId),
    check("team_members_role_check", sql`${t.role} in ('admin', 'member')`),
    check("team_members_status_check", sql`${t.status} in ('accepted', 'confirmed')`),
  ],
);

export const teamInvites = pgTable(
  "team_invites",
  {
    id: id(),
    teamId: uuid("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    email: text("email").notNull(),
    invitedBy: uuid("invited_by").references(() => users.id, { onDelete: "set null" }),
    expiresAt: ts("expires_at").notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("team_invites_team_email_idx").on(t.teamId, t.email)],
);

/**
 * Invite mails of the last day, by recipient (HMAC of the address). Kept apart from team_invites, so revoking an
 * invite and sending it again, or inviting from several teams, can't flood an address.
 */
export const teamInviteMails = pgTable(
  "team_invite_mails",
  {
    id: id(),
    recipientHash: text("recipient_hash").notNull(),
    /** No foreign key: deleting the team must not reset the limit. */
    teamId: uuid("team_id").notNull(),
    /** Who sent it: one sender can't use up all the mails an address gets in a day. */
    sentBy: uuid("sent_by"),
    sentAt: ts("sent_at").notNull(),
  },
  (t) => [index("team_invite_mails_recipient_idx").on(t.recipientHash, t.sentAt)],
);

/**
 * Sign-up mails of the last day, by recipient and by the network that asked (both HMACs): nobody can flood an
 * address by signing it up over and over, and one network can't use up all the mails that address gets in a day.
 */
export const signupMails = pgTable(
  "signup_mails",
  {
    id: id(),
    recipientHash: text("recipient_hash").notNull(),
    netHash: text("net_hash").notNull(),
    sentAt: ts("sent_at").notNull(),
  },
  (t) => [index("signup_mails_recipient_idx").on(t.recipientHash, t.sentAt)],
);

const spaceCols = () => ({
  userId: uuid("user_id").references(() => users.id, { onDelete: "cascade" }),
  teamId: uuid("team_id").references(() => teams.id, { onDelete: "cascade" }),
  keyVersion: integer("key_version"),
  createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
});

export const folders = pgTable(
  "folders",
  {
    id: uuid("id").primaryKey(),
    ...spaceCols(),
    parentId: uuid("parent_id"),
    nameEnc: text("name_enc").notNull(),
    revision: bigint("revision", { mode: "number" }).notNull(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    deletedAt: ts("deleted_at"),
  },
  (t) => [
    index("folders_user_revision_idx").on(t.userId, t.revision),
    index("folders_team_revision_idx").on(t.teamId, t.revision),
    // For the foreign key below: without it every folder that goes made Postgres read the whole vault.
    index("folders_parent_idx").on(t.parentId),
    check("folders_space_check", sql`(${t.userId} IS NULL) <> (${t.teamId} IS NULL)`),
    check("folders_not_own_parent_check", sql`${t.parentId} <> ${t.id}`),
    // Targets of the same-space foreign keys below and on items.
    uniqueIndex("folders_id_team_idx").on(t.id, t.teamId),
    uniqueIndex("folders_id_user_idx").on(t.id, t.userId),
    // A folder's parent is in its own space. MATCH SIMPLE: a NULL parent_id, or the other space's
    // NULL owner column, skips the check, so each key covers exactly one kind of space.
    foreignKey({ name: "folders_parent_team_fk", columns: [t.parentId, t.teamId], foreignColumns: [t.id, t.teamId] }),
    foreignKey({ name: "folders_parent_user_fk", columns: [t.parentId, t.userId], foreignColumns: [t.id, t.userId] }),
  ],
);

export const items = pgTable(
  "items",
  {
    id: uuid("id").primaryKey(),
    ...spaceCols(),
    folderId: uuid("folder_id"),
    /**
     * Team items: the size this item had before a smaller save, whose room it keeps for TRASH_DAYS (vault/size.ts); null
     * when it was never bigger than it is.
     */
    reservedSize: integer("reserved_size"),
    /** When it got smaller: only that starts the TRASH_DAYS, no later save or key change. */
    reservedAt: ts("reserved_at"),
    /** A smaller size it had after that, whose room it keeps from `next_at` on: it takes the place of the first when that runs out. */
    nextSize: integer("next_size"),
    nextAt: ts("next_at"),
    /**
     * Team items: the size it counted for before `created_by` made it bigger, or the biggest someone else saved since: what
     * keeps its room when they leave the team. Null when nobody else saved it (or that isn't known, from before this column).
     */
    othersSize: integer("others_size"),
    /**
     * When its content was last saved. Not `updated_at`, which the trash, a restore, a move of its folder and every key change
     * set too: that made content of long ago look new (security audit 2026-12-29, fifteenth round).
     */
    contentAt: ts("content_at").notNull().defaultNow(),
    wrappedItemKey: text("wrapped_item_key").notNull(),
    payloadEnc: text("payload_enc").notNull(),
    revision: bigint("revision", { mode: "number" }).notNull(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    deletedAt: ts("deleted_at"),
  },
  (t) => [
    index("items_user_revision_idx").on(t.userId, t.revision),
    index("items_team_revision_idx").on(t.teamId, t.revision),
    index("items_created_by_idx").on(t.createdBy),
    // As folders_parent_idx.
    index("items_folder_idx").on(t.folderId),
    check("items_space_check", sql`(${t.userId} IS NULL) <> (${t.teamId} IS NULL)`),
    // An item's folder is in its own space (see folders).
    foreignKey({ name: "items_folder_team_fk", columns: [t.folderId, t.teamId], foreignColumns: [folders.id, folders.teamId] }),
    foreignKey({ name: "items_folder_user_fk", columns: [t.folderId, t.userId], foreignColumns: [folders.id, folders.userId] }),
  ],
);

/** Tombstones for items that moved between spaces, so a client's delta sync drops the stale copy. */
export const spaceMoves = pgTable(
  "space_moves",
  {
    itemId: uuid("item_id").notNull(),
    userId: userRef(),
    revision: bigint("revision", { mode: "number" }).notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.itemId, t.userId, t.revision] }),
    // Every delta sync asks for one user's.
    index("space_moves_user_revision_idx").on(t.userId, t.revision),
  ],
);

/**
 * Ids of items deleted for good, for PURGED_ID_DAYS (vault/purge.ts). Used again, a device that hadn't synced took the row for
 * a damaged one and sent its old copy back (security audit 2026-12-28, thirteenth round).
 */
export const purgedItems = pgTable(
  "purged_items",
  {
    itemId: uuid("item_id").notNull(),
    userId: uuid("user_id").references(() => users.id, { onDelete: "cascade" }),
    teamId: uuid("team_id").references(() => teams.id, { onDelete: "cascade" }),
    purgedAt: ts("purged_at").notNull(),
  },
  (t) => [
    uniqueIndex("purged_items_user_idx").on(t.userId, t.itemId),
    uniqueIndex("purged_items_team_idx").on(t.teamId, t.itemId),
    index("purged_items_at_idx").on(t.purgedAt),
    check("purged_items_space_check", sql`(${t.userId} IS NULL) <> (${t.teamId} IS NULL)`),
  ],
);

export const auditLog = pgTable(
  "audit_log",
  {
    id: id(),
    /** Set null when the actor's account is deleted: team rows outlive the actor, personal rows are deleted with them. */
    userId: uuid("user_id").references(() => users.id, { onDelete: "set null" }),
    /** No foreign key: the id must survive the team (team_deleted rows). */
    teamId: uuid("team_id"),
    event: text("event").notNull(),
    /** The member a team event is about (confirmed, role changed, removed); set null when their account goes. */
    targetUserId: uuid("target_user_id").references(() => users.id, { onDelete: "set null" }),
    /** A short detail of the event: the new role, or the email of a sent or revoked invite. */
    detail: text("detail"),
    /**
     * Team rows: the actor's and the target's email when the row was written (eighth review), so a deleted account
     * still shows who did what in the team's log. Null on personal rows.
     */
    actorEmail: text("actor_email"),
    targetEmail: text("target_email"),
    ipHash: text("ip_hash"),
    userAgent: text("user_agent"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    index("audit_log_team_idx").on(t.teamId, t.createdAt, t.id),
    index("audit_log_user_idx").on(t.userId, t.createdAt),
    index("audit_log_target_idx").on(t.targetUserId),
  ],
);

export const emailTokens = pgTable(
  "email_tokens",
  {
    id: id(),
    userId: userRef(),
    tokenHash: text("token_hash").notNull(),
    purpose: text("purpose").notNull(),
    expiresAt: ts("expires_at").notNull(),
    usedAt: ts("used_at"),
    /**
     * A verify token from a later sign-up of a still unverified email: that sign-up's credentials (PendingSignup),
     * taken over only when its own link is confirmed with its own login key. Null for the first sign-up (its
     * credentials are on the user row). Nobody can void anyone else's link by signing up again.
     */
    pending: jsonb("pending"),
  },
  (t) => [index("email_tokens_token_hash_idx").on(t.tokenHash), index("email_tokens_user_idx").on(t.userId)],
);

/** Failed-login counter per email (HMAC), kept for unknown emails too so lockout reveals nothing. */
export const loginAttempts = pgTable("login_attempts", {
  emailHash: text("email_hash").primaryKey(),
  failed: integer("failed").notNull().default(0),
  lockedUntil: ts("locked_until"),
  /** Last counted attempt; the counter restarts when this is over 24 h old. */
  lastFailedAt: ts("last_failed_at"),
});

/**
 * Networks (the HMAC of email + network, as the per-pair lockout counter) where this email signed in within
 * KNOWN_NETWORK_DAYS: the email-wide lock never refuses them, so someone who only knows the address can't lock its
 * owner out of the places they sign in from.
 */
export const loginKnownNetworks = pgTable("login_known_networks", {
  pairHash: text("pair_hash").primaryKey(),
  lastOkAt: ts("last_ok_at").notNull(),
  /** Whose it is: with the account's sessions gone this still tells which networks were theirs. Null: from before this was kept. */
  userId: uuid("user_id").references(() => users.id, { onDelete: "cascade" }),
  /** The owner ended a session from here, or changed the password since: the next sign-in is mailed again. */
  mailAgain: boolean("mail_again").notNull().default(false),
}, (t) => [index("login_known_networks_user_idx").on(t.userId)]);

/**
 * What a network (the HMAC of email + network) already added to the email-wide lockout counter in the week it counts for
 * (EMAIL_WEEK_MS): kept for the whole week, also when its own counter starts over.
 */
export const loginEmailShares = pgTable("login_email_shares", {
  shareHash: text("share_hash").primaryKey(),
  counted: integer("counted").notNull(),
  /** The end of that week; the maintenance job drops the row after it. */
  expiresAt: ts("expires_at").notNull(),
});

/**
 * An unfinished account-key rotation: at most one per account (starting another drops it). Its re-encrypted rows
 * wait in key_rotation_rows until the commit swaps them in; the maintenance job drops rotations left over a day.
 */
export const keyRotations = pgTable("key_rotations", {
  id: id(),
  userId: uuid("user_id")
    .notNull()
    .unique()
    .references(() => users.id, { onDelete: "cascade" }),
  /** The session that started it: another one can't drop it while it is fresh (KEY_ROTATION_HOLD_MS). */
  sessionId: uuid("session_id"),
  createdAt: ts("created_at").notNull().defaultNow(),
});

/** A personal item (`wrappedItemKey` set) or folder (null) re-encrypted under the new account key, by row id. */
export const keyRotationRows = pgTable(
  "key_rotation_rows",
  {
    rotationId: uuid("rotation_id")
      .notNull()
      .references(() => keyRotations.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: ["item", "folder"] }).notNull(),
    rowId: uuid("row_id").notNull(),
    wrappedItemKey: text("wrapped_item_key"),
    enc: text("enc").notNull(),
  },
  (t) => [primaryKey({ columns: [t.rotationId, t.kind, t.rowId] })],
);

/** A bug report or feature request; the conversation is in feedback_messages and feedback_events. */
export const feedbackThreads = pgTable(
  "feedback_threads",
  {
    id: id(),
    userId: userRef(),
    type: text("type").notNull(),
    title: text("title").notNull(),
    status: text("status").notNull().default("new"),
    /** { client, appVersion, userAgent } for bugs; null otherwise. */
    context: jsonb("context"),
    /** Only with status 'duplicate'. */
    duplicateOf: uuid("duplicate_of").references((): AnyPgColumn => feedbackThreads.id, { onDelete: "set null" }),
    createdAt: ts("created_at").notNull().defaultNow(),
    lastMessageAt: ts("last_message_at").notNull().defaultNow(),
    /** Last time the user opened the thread (= created_at on insert). */
    userReadAt: ts("user_read_at").notNull().defaultNow(),
    /** Last time any operator opened it; null: never. */
    operatorReadAt: ts("operator_read_at"),
    /** Last feedback mail about this thread, per side (throttle). */
    userNotifiedAt: ts("user_notified_at"),
    operatorNotifiedAt: ts("operator_notified_at"),
  },
  (t) => [
    index("feedback_threads_user_idx").on(t.userId, t.lastMessageAt.desc()),
    index("feedback_threads_status_idx").on(t.status, t.lastMessageAt.desc()),
    check("feedback_threads_type_check", sql`${t.type} in ('bug', 'feature')`),
    check(
      "feedback_threads_status_check",
      sql`${t.status} in ('new', 'under_review', 'planned', 'in_progress', 'done', 'wont_do', 'duplicate')`,
    ),
  ],
);

export const feedbackMessages = pgTable(
  "feedback_messages",
  {
    id: id(),
    threadId: uuid("thread_id")
      .notNull()
      .references(() => feedbackThreads.id, { onDelete: "cascade" }),
    author: text("author").notNull(),
    /** Which operator wrote it, for the record. */
    authorUserId: uuid("author_user_id").references(() => users.id, { onDelete: "set null" }),
    body: text("body").notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    index("feedback_messages_thread_idx").on(t.threadId, t.createdAt),
    check("feedback_messages_author_check", sql`${t.author} in ('user', 'operator')`),
  ],
);

/** Status changes, shown inline in the thread. */
export const feedbackEvents = pgTable("feedback_events", {
  id: id(),
  threadId: uuid("thread_id")
    .notNull()
    .references(() => feedbackThreads.id, { onDelete: "cascade" }),
  fromStatus: text("from_status").notNull(),
  toStatus: text("to_status").notNull(),
  byUserId: uuid("by_user_id").references(() => users.id, { onDelete: "set null" }),
  createdAt: ts("created_at").notNull().defaultNow(),
});
