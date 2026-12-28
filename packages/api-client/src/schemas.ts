import { z } from "zod";
import {
  FEEDBACK_BODY_MAX,
  FEEDBACK_STATUSES,
  FEEDBACK_TITLE_MAX,
  FEEDBACK_TYPES,
} from "./feedback.js";

// ---- server limits (the server enforces them; clients check them up front) ----

/** Max length of an item's payloadEnc. */
export const MAX_PAYLOAD_CHARS = 65_536;
/** Max length of a folder's nameEnc. */
export const MAX_NAME_CHARS = 4_096;
/** Items per user, trash included (rows not purged yet). */
export const MAX_ITEMS_PER_USER = 10_000;
/** Folders per user, deleted ones included (rows not purged yet). */
export const MAX_FOLDERS_PER_USER = 2_000;

/** Members of a team, accepted and confirmed. */
export const MAX_TEAM_MEMBERS = 50;
/** Teams per user, memberships of any status. */
export const MAX_TEAMS_PER_USER = 20;
/** Max length of a team's encrypted "passwords to change" list: every item of a full team, once. */
export const MAX_NOTES_CHARS = 1_500_000;
/** Open (unaccepted) invites per team. */
export const MAX_OPEN_INVITES = 20;

// ---- shared pieces ----

export const API_ERROR_CODES = [
  "invalid_credentials",
  "email_unverified",
  "totp_required",
  "totp_invalid",
  "locked",
  "conflict",
  "not_found",
  "rate_limited",
  /** 429: the address got too many sign-up emails today. */
  "mail_limit",
  "validation",
  "unauthorized",
  /** 409 on refresh: the presented token was rotated moments ago by a concurrent request (another tab). */
  "refresh_superseded",
  "network",
  "internal",
  /** 409: the action would leave a team without an admin. */
  "last_admin",
  /**
   * 409: the user has no keypair yet (an account created before keypairs existed); on `confirming-admin`, the
   * confirming admin has no signing key yet.
   */
  "no_keys",
  /** 400: a count limit (teams per user, members per team, open invites, messages in a feedback thread) is reached. */
  "limit",
  /** 409: the feedback thread is closed and takes no more replies. */
  "thread_closed",
  /** 409: the user already has the maximum number of open feedback threads. */
  "too_many_open",
  /** 426: the team needs signed rosters and this client is too old to make them. */
  "upgrade_required",
  /** 409: the write was encrypted under an account key that has since been replaced (a re-encryption of the vault). */
  "account_key_changed",
  /** 403: the team only takes requests from the networks on its IP allowlist, and this one is not on it. */
  "ip_restricted",
  /** 400: saving this IP allowlist would leave out the caller's own address. */
  "would_lock_out",
  /** 409 on confirm: the member's keys changed after the admin fetched them; the check starts again. */
  "member_key_changed",
  /** 403: ending a session that started after the calling one takes the password (`RevokeNewerSessionRequest`). */
  "password_required",
  /** 403: a team change whose signature (TEAM_SIGNATURE_HEADER) isn't by the account's signing key. */
  "signature_invalid",
] as const;
export const ApiErrorCode = z.enum(API_ERROR_CODES);
export type ApiErrorCode = z.infer<typeof ApiErrorCode>;

/** Wire shape of every non-2xx body. */
export const ApiErrorBody = z.object({
  code: ApiErrorCode,
  message: z.string(),
  /** Seconds until retry, on `locked` (423). */
  retryAfter: z.number().optional(),
  /** On a `validation` error about one request field the client can fix (a folder that is gone). */
  field: z.enum(["folderId", "parentId"]).optional(),
});
export type ApiErrorBody = z.infer<typeof ApiErrorBody>;

export const KdfParamsDto = z.object({
  alg: z.literal("argon2id"),
  memoryKiB: z.number().int().positive().max(1_048_576),
  iterations: z.number().int().positive().max(20),
  parallelism: z.number().int().positive().max(16),
});
export type KdfParamsDto = z.infer<typeof KdfParamsDto>;

export const DeviceType = z.enum(["web", "extension", "ios", "android"]);
export type DeviceType = z.infer<typeof DeviceType>;

/** Request-side: strict v1 shape (12-byte IV = 16 b64url chars), bounded size. */
export const EncStringIn = z
  .string()
  .max(90_000)
  .regex(/^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+$/);
/** A team's "passwords to change" list, which may name every item of the team. */
export const NotesEncIn = z
  .string()
  .max(MAX_NOTES_CHARS)
  .regex(/^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+$/);
/** A wrapped item key: same strict v1 shape as EncStringIn but at most 512 chars. */
export const WrappedKeyIn = z
  .string()
  .max(512)
  .regex(/^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+$/);
/** A sealed-box string (s1.<ephemeral pub>.<iv>.<ct||tag>), such as a team key sealed to a member's public key. */
export const SealedIn = z
  .string()
  .max(512)
  .regex(/^s1\.[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+$/);
/** Response-side: any versioned EncString. */
const EncString = z.string().regex(/^v\d+\./);
const AuthKey = z.string().min(1).max(64);
/**
 * A key the server stores a hash of (sign-up, password change, recovery): exactly 32 bytes, base64url, as the clients
 * derive it. The server hashes it with a cheap Argon2 only, so a short or low-entropy one would be quick to guess from
 * a database dump; checking a key (login, re-auth) still takes any `AuthKey`.
 */
const NewAuthKey = z.string().regex(/^[A-Za-z0-9_-]{43}$/, "Expected a 32-byte base64url key");
const Salt = z.string().min(1).max(64);
/** Lowercase, as the server stores ids: compared as strings, so "A…" and "a…" must not be two ids. */
const Uuid = z.string().uuid().toLowerCase();
const Iso = z.string();

export const Empty = z.object({});
export type Empty = z.infer<typeof Empty>;

/** `signOutToken` can only end this session (`POST /api/auth/end-session`). Absent on older servers. */
export const TokenPair = z.object({ accessToken: z.string(), refreshToken: z.string(), signOutToken: z.string().optional() });
export type TokenPair = z.infer<typeof TokenPair>;

export const ItemDto = z.object({
  id: Uuid,
  folderId: Uuid.nullable(),
  wrappedItemKey: EncString,
  payloadEnc: EncString,
  revision: z.number().int(),
  updatedAt: Iso,
  deletedAt: Iso.nullable(),
});
export type ItemDto = z.infer<typeof ItemDto>;

export const FolderDto = z.object({
  id: Uuid,
  parentId: Uuid.nullable(),
  nameEnc: EncString,
  revision: z.number().int(),
  updatedAt: Iso,
  deletedAt: Iso.nullable(),
});
export type FolderDto = z.infer<typeof FolderDto>;

export const SessionDto = z.object({
  id: Uuid,
  deviceName: z.string(),
  deviceType: DeviceType,
  createdAt: Iso,
  lastSeenAt: Iso,
  current: z.boolean(),
});
export type SessionDto = z.infer<typeof SessionDto>;

// ---- auth ----

/** One deployment of the vault (data residency); accounts are separate per region. */
export const RegionDto = z.object({ id: z.string(), name: z.string(), origin: z.string() });
export const RegionsResponse = z.object({ current: z.string(), regions: z.array(RegionDto) });
export type RegionsInfo = z.infer<typeof RegionsResponse>;

export const PreloginRequest = z.object({ email: z.string().email() });
export const PreloginResponse = z.object({ kdf: KdfParamsDto, salt: Salt });

/** An X25519 public key: exactly 32 bytes as unpadded base64url (43 chars). */
const B64url32 = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
/** An Ed25519 signature: exactly 64 bytes as unpadded base64url (86 chars). */
const B64url64 = z.string().regex(/^[A-Za-z0-9_-]{86}$/);
/** A roster sequence number: a positive safe integer. */
const RosterSeq = z.number().int().positive().safe();
export const UserKeysDto = z.object({
  publicKey: B64url32,
  privateKeyEnc: EncStringIn,
  /** Ed25519 signing key, its encryption under the account key, and its signature over `publicKey`; absent until uploaded. */
  signPublicKey: B64url32.optional(),
  signPrivateKeyEnc: EncStringIn.optional(),
  keySig: B64url64.optional(),
});
export type UserKeysDto = z.infer<typeof UserKeysDto>;

/**
 * Counts the account's keys: 1 from registration, one more for each re-encryption of the vault. Every personal write
 * names the version its ciphertext is under; another one than the account's answers `409 account_key_changed`, and
 * leaving it out (an older app) is only accepted while the account is at version 1 (`426 upgrade_required` after).
 */
const AccountKeyVersion = z.number().int().positive();
export const PutUserKeysRequest = UserKeysDto;
export const PutUserKeysResponse = Empty;
/** `PUT /api/account/sign-key`: the signing key, and `keySig` binding the encryption key to it. */
export const PutSignKeyRequest = z.object({
  signPublicKey: B64url32,
  signPrivateKeyEnc: EncStringIn,
  keySig: B64url64,
  accountKeyVersion: AccountKeyVersion.optional(),
});
export const PutSignKeyResponse = Empty;
/**
 * `POST /api/account/sign-key`: puts the account's own signing key in place of `replaces`, one its owner can't open (stored
 * with a stolen session), after the password and the 2FA code when on.
 */
export const ReplaceSignKeyRequest = PutSignKeyRequest.extend({
  replaces: B64url32,
  currentAuthKey: AuthKey,
  totpCode: z.string().max(16).optional(),
});
export const ReplaceSignKeyResponse = Empty;

/** The encrypted space list (which spaces the user has joined): v1 EncString, at most 256 KiB. */
const SpaceListEnc = z
  .string()
  .max(256 * 1024)
  .regex(/^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+$/);
export const SpaceListDto = z.object({ enc: SpaceListEnc, revision: z.number().int().nonnegative() });
export type SpaceListDto = z.infer<typeof SpaceListDto>;
/** `PUT /api/account/space-list`: replaces the list if `baseRevision` is the stored revision, else 409 with `current`. */
export const PutSpaceListRequest = z.object({
  enc: SpaceListEnc,
  baseRevision: z.number().int().nonnegative(),
  accountKeyVersion: AccountKeyVersion.optional(),
});
export const PutSpaceListResponse = z.object({ revision: z.number() });
/** Body of a `409 conflict` on the space-list PUT: the server's current list (null if it has none). */
export const SpaceListConflictBody = z.object({
  code: z.literal("conflict"),
  message: z.string(),
  current: SpaceListDto.nullable(),
});

/**
 * `GET /api/account/space-lists?before=`: earlier space lists the server kept, newest first, for a device that can't open
 * the newest one and holds none itself. `more`: ask again with `before` the last revision. Not on older servers (404).
 */
export const SpaceListsResponse = z.object({ lists: z.array(SpaceListDto.extend({ replacedAt: Iso })), more: z.boolean() });
export type SpaceListsResponse = z.infer<typeof SpaceListsResponse>;

export const RegisterRequest = z.object({
  email: z.string().email(),
  kdf: KdfParamsDto,
  salt: Salt,
  authKey: NewAuthKey,
  wrappedAccountKey: EncStringIn,
  wrappedAccountKeyRecovery: EncStringIn,
  /** Recovery-path auth secret derived from the recovery key; the server stores only its Argon2id hash. */
  recoveryAuth: NewAuthKey,
  /** Optional while older web builds still register without a keypair. */
  keys: UserKeysDto.optional(),
});
export const RegisterResponse = Empty;

/**
 * The link alone is not enough: the login key of the sign-up must come with it, so whoever replaced a
 * pending sign-up can't have its owner confirm theirs by clicking the newest mail.
 */
export const VerifyEmailRequest = z.object({ token: z.string().min(1), authKey: AuthKey });
export const VerifyEmailResponse = Empty;
/** `POST /api/auth/verify-email/params`: the KDF settings and salt of the sign-up a link belongs to. */
export const VerifyEmailParamsRequest = z.object({ token: z.string().min(1).max(200) });
export const VerifyEmailParamsResponse = PreloginResponse;

export const LoginRequest = z.object({
  email: z.string().email(),
  authKey: AuthKey,
  totpCode: z.string().max(16).optional(),
  deviceName: z.string().min(1).max(100),
  deviceType: DeviceType,
});
export const LoginResponse = z.object({
  accessToken: z.string(),
  refreshToken: z.string(),
  /** See TokenPair. */
  signOutToken: z.string().optional(),
  kdf: KdfParamsDto,
  salt: Salt,
  wrappedAccountKey: EncString,
  userId: Uuid,
  keys: UserKeysDto.nullable(),
  /** The version of the account key in `wrappedAccountKey`. Absent on older servers: 1. */
  accountKeyVersion: AccountKeyVersion.optional(),
});

export const RefreshRequest = z.object({ refreshToken: z.string() });
export const RefreshResponse = TokenPair;

/** `POST /api/auth/end-session` (no sign-in): ends the session the token is for, also when it is over already. */
export const EndSessionRequest = z.object({ signOutToken: z.string().max(200) });
export const EndSessionResponse = Empty;

export const LogoutRequest = Empty;
export const LogoutResponse = Empty;

export const RecoverChallengeRequest = z.object({
  email: z.string().email(),
  recoveryAuth: AuthKey,
});
export const RecoverChallengeResponse = z.object({ wrappedAccountKeyRecovery: EncString });

export const RecoverRequest = z.object({
  email: z.string().email(),
  recoveryAuth: AuthKey,
  kdf: KdfParamsDto,
  salt: Salt,
  authKey: NewAuthKey,
  wrappedAccountKey: EncStringIn,
  totpCode: z.string().max(16).optional(),
  /** A new recovery key in the same step, always: the one just used (it may be why the account needed recovering) stops working. */
  newRecovery: z.object({ recoveryAuth: NewAuthKey, wrappedAccountKeyRecovery: EncStringIn }),
});
export const RecoverResponse = Empty;

// ---- account ----

export const ChangePasswordRequest = z.object({
  currentAuthKey: AuthKey,
  kdf: KdfParamsDto,
  salt: Salt,
  authKey: NewAuthKey,
  wrappedAccountKey: EncStringIn,
  /** Required when the account has two-step verification on. */
  totpCode: z.string().max(16).optional(),
});
export const ChangePasswordResponse = Empty;

/** A new recovery key: what the server stores for it (the old one stops working). */
const NewRecovery = z.object({ recoveryAuth: NewAuthKey, wrappedAccountKeyRecovery: EncStringIn });

/** `POST /api/account/recovery-key`: replaces the recovery key, after the password (and the 2FA code when on). */
export const ChangeRecoveryKeyRequest = NewRecovery.extend({
  currentAuthKey: AuthKey,
  /** Required when the account has two-step verification on. */
  totpCode: z.string().max(16).optional(),
});
export const ChangeRecoveryKeyResponse = Empty;

/**
 * Account-key rotation, in three steps (`/api/account/key-rotation`): start one (an earlier unfinished one of the
 * account is dropped), upload every personal item and folder re-encrypted under the new account key in batches,
 * then commit, which swaps it all in at once if nothing changed meanwhile.
 */
export const StartKeyRotationResponse = z.object({ rotationId: Uuid });
/** A batch of re-encrypted rows (at most 512 KiB as a whole); a row sent again replaces the earlier copy. */
export const KeyRotationRowsRequest = z.object({
  items: z
    .array(
      z.object({
        id: Uuid,
        wrappedItemKey: WrappedKeyIn,
        payloadEnc: EncStringIn.refine((s) => s.length <= MAX_PAYLOAD_CHARS),
      }),
    )
    .max(1000),
  folders: z.array(z.object({ id: Uuid, nameEnc: EncStringIn.refine((s) => s.length <= MAX_NAME_CHARS) })).max(1000),
});
export const KeyRotationRowsResponse = Empty;
/**
 * Swaps the new account key in. `revision` is the personal revision the uploaded rows were made from and
 * `spaceList.baseRevision` the space list's (null: the account has none); either one stale, or a row left out,
 * is a 409 and nothing changes. The password stays; new password material (a new salt) and a new recovery key
 * are part of it, and every other session is signed out.
 */
export const CommitKeyRotationRequest = z.object({
  currentAuthKey: AuthKey,
  /** The version of the key being replaced: the account is at the next one afterwards. */
  accountKeyVersion: AccountKeyVersion,
  /** Required when the account has two-step verification on. */
  totpCode: z.string().max(16).optional(),
  revision: z.number().int().nonnegative(),
  kdf: KdfParamsDto,
  salt: Salt,
  authKey: NewAuthKey,
  wrappedAccountKey: EncStringIn,
  newRecovery: NewRecovery,
  privateKeyEnc: EncStringIn,
  /** The signing key's private half under the new key; null for an account that has no signing key yet. */
  signPrivateKeyEnc: EncStringIn.nullable(),
  spaceList: z.object({ enc: SpaceListEnc, baseRevision: z.number().int().nonnegative() }).nullable(),
  /**
   * A new encryption keypair (account-key new keypair design §3.1), all three or none: `privateKeyEnc` is then the
   * new private key, `keySig` the unchanged signing key's signature over `publicKey`, and `teamKeys` every team key
   * of the account's confirmed memberships, at the team's current version, sealed to `publicKey`.
   */
  publicKey: B64url32.optional(),
  keySig: B64url64.optional(),
  teamKeys: z
    .array(z.object({ teamId: Uuid, keyVersion: z.number().int().positive(), wrappedTeamKey: SealedIn }))
    .max(MAX_TEAMS_PER_USER)
    .optional(),
  /**
   * A new signing key (signing key rotation): `signPrivateKeyEnc` is then the new key's and `keySig` (required, so the
   * keypair fields above too) vouches for `publicKey` under this key, not the stored one.
   */
  signPublicKey: B64url32.optional(),
  /**
   * With a new signing key: for each team the account alone administers, the two member lists (signed by the old and
   * the new key) appended at the team's next two `seq`s under its current key version.
   */
  handovers: z
    .array(
      z.object({
        teamId: Uuid,
        keyVersion: z.number().int().positive(),
        lists: z.array(z.object({ seq: RosterSeq, rosterEnc: EncStringIn })).length(2),
      }),
    )
    .max(MAX_TEAMS_PER_USER)
    .optional(),
});
export const CommitKeyRotationResponse = Empty;

export const TwoFactorSetupRequest = z.object({ authKey: AuthKey });
export const TwoFactorSetupResponse = z.object({ secret: z.string(), otpauthUri: z.string() });
export const TwoFactorEnableRequest = z.object({ code: z.string().min(1).max(16) });
export const TwoFactorEnableResponse = Empty;
export const TwoFactorDisableRequest = z.object({ authKey: AuthKey, code: z.string().min(1).max(16) });
export const TwoFactorDisableResponse = Empty;

export const DeleteAccountRequest = z.object({ authKey: AuthKey, totpCode: z.string().max(16).optional() });
export const DeleteAccountResponse = Empty;

/** Signed-in devices in one answer. */
export const SESSIONS_PER_PAGE = 100;
export const ListSessionsRequest = Empty;
/** This device first, then the newest sign-ins; `more`: there are older ones, from `?before=<id of the last one>`. */
export const ListSessionsResponse = z.object({ sessions: z.array(SessionDto), more: z.boolean().optional() });

export const RevokeSessionRequest = Empty;
export const RevokeSessionResponse = Empty;
/** `POST /api/account/sessions/:id/revoke`: ends any session of the account, also one that started later than this one. */
export const RevokeNewerSessionRequest = DeleteAccountRequest;

/**
 * `POST /api/account/empty-trash`: deletes the trash of My vault for good, and the items and folders named (ones no
 * device can open: the server can't tell them from any other).
 */
export const EmptyTrashRequest = DeleteAccountRequest.extend({
  itemIds: z.array(Uuid).max(MAX_ITEMS_PER_USER).optional(),
  folderIds: z.array(Uuid).max(MAX_FOLDERS_PER_USER).optional(),
  /** The account key the caller has, as in PutItemRequest: under another one it can't tell what opens. */
  accountKeyVersion: z.number().int().positive().optional(),
  /** The revision the caller last synced: rows changed after it stay, as the caller never saw them there. Absent in older apps. */
  revision: z.number().int().nonnegative().optional(),
});
/** `kept`: rows in the trash (or named) that stayed because they changed after `revision`; absent on older servers. */
export const EmptyTrashResponse = z.object({ removed: z.number().int().nonnegative(), kept: z.number().int().nonnegative().optional() });

// ---- sync / vault ----

/** Sync epoch: changes when the server's data is restored from a backup. Opaque to clients. */
const Epoch = z.string().min(1).max(64);

export const SyncRequest = z.object({
  since: z.number().int().nonnegative().optional(),
  /** The epoch of the client's last sync; a different current epoch forces a full sync with reset. */
  epoch: Epoch.optional(),
});
export const SyncResponse = z.object({
  revision: z.number().int(),
  /** The user's current sync epoch: send it back with the next `since`. */
  epoch: Epoch,
  /**
   * True when the client must replace its whole cache: a full sync after a purge, a server
   * rollback, or a restore from a backup (the epoch the client sent is not the current one).
   */
  reset: z.boolean(),
  /**
   * A team's sync: the key version its rows are under, read together with them. With it a device can tell junk someone saved
   * over an item from a row under a key it doesn't have yet. Absent for My vault, and from an older server.
   */
  keyVersion: z.number().int().positive().optional(),
  folders: z.array(FolderDto),
  items: z.array(ItemDto),
});

/**
 * A write into a team's space: the team and the key version the body was encrypted under (both or
 * neither; without them the write goes to the personal vault). A keyVersion that is not the team's
 * current one answers `409 conflict`.
 */
const TeamTarget = { teamId: Uuid.optional(), keyVersion: z.number().int().positive().optional() };
/** A personal write: the account-key version it is encrypted under (see AccountKeyVersion; ignored for a team). */
const PersonalKey = { accountKeyVersion: AccountKeyVersion.optional() };
const bothOrNeither = (b: { teamId?: string; keyVersion?: number }) => (b.teamId === undefined) === (b.keyVersion === undefined);
/** Delete and restore name only the space (no key material is written). */
const SpaceOnly = z.object({ teamId: Uuid.optional() });

export const PutFolderRequest = z
  .object({
    parentId: Uuid.nullable(),
    nameEnc: EncStringIn,
    baseRevision: z.number().int().nullable(),
    ...TeamTarget,
    ...PersonalKey,
  })
  .refine(bothOrNeither, { path: ["keyVersion"] });
export const PutFolderResponse = FolderDto;

export const DeleteFolderRequest = SpaceOnly;
export const DeleteFolderResponse = FolderDto;

export const RestoreFolderRequest = SpaceOnly;
export const RestoreFolderResponse = FolderDto;

export const PutItemRequest = z
  .object({
    folderId: Uuid.nullable(),
    wrappedItemKey: WrappedKeyIn,
    payloadEnc: EncStringIn,
    baseRevision: z.number().int().nullable(),
    ...TeamTarget,
    ...PersonalKey,
  })
  .refine(bothOrNeither, { path: ["keyVersion"] });
export const PutItemResponse = ItemDto;

export const DeleteItemRequest = SpaceOnly;
export const DeleteItemResponse = ItemDto;

export const RestoreItemRequest = SpaceOnly;
export const RestoreItemResponse = ItemDto;

/**
 * Moves a personal item into a team: the client decrypted it and re-encrypted it with a fresh item
 * key wrapped by the team key. The row keeps its id and leaves the personal space.
 */
export const MoveItemToTeamRequest = z.object({
  teamId: Uuid,
  keyVersion: z.number().int().positive(),
  folderId: Uuid.nullable(),
  wrappedItemKey: WrappedKeyIn,
  payloadEnc: EncStringIn,
  /** The personal row's revision; anything else answers 409 with the personal `current`. */
  baseRevision: z.number().int(),
});
export const MoveItemToTeamResponse = ItemDto;

/** A `409 conflict` on a team write names the team's current key version (servers from before 2026-12-24 don't). */
export const ConflictKeyVersion = z.object({ keyVersion: z.number().int().positive().optional() });

/** Body of a `409 conflict` on a PUT: the server's current copy. */
export const ItemConflictBody = z.object({
  code: z.literal("conflict"),
  message: z.string(),
  current: ItemDto.optional(),
});

/** Body of a `409 conflict` on a folder PUT: the server's current copy. */
export const FolderConflictBody = z.object({
  code: z.literal("conflict"),
  message: z.string(),
  current: FolderDto.optional(),
});

// ---- audit / health ----

/** With `teamId` it is a team export (admins only; anyone else gets 404), recorded on the team's log. */
export const RecordExportRequest = z.object({ kind: z.enum(["encrypted", "plain"]), teamId: Uuid.optional() });
export const RecordExportResponse = Empty;

export const AccountInfoRequest = Empty;
export const AccountInfoResponse = z.object({
  email: z.string(),
  twoFactorEnabled: z.boolean(),
  createdAt: Iso,
  isOperator: z.boolean(),
});

export const HealthRequest = Empty;
export const HealthResponse = z.object({ status: z.string(), db: z.string() });

// ---- teams ----

export const TeamRole = z.enum(["admin", "member"]);
export type TeamRole = z.infer<typeof TeamRole>;
export const TeamMemberStatus = z.enum(["accepted", "confirmed"]);
export type TeamMemberStatus = z.infer<typeof TeamMemberStatus>;

export const TeamDto = z.object({
  id: Uuid,
  /** Null until the member is confirmed. */
  nameEnc: EncString.nullable(),
  role: TeamRole,
  status: TeamMemberStatus,
  /** Null until confirmed (an accepted member learns nothing about the team). */
  keyVersion: z.number().int().nullable(),
  /** The team key sealed to me; null until confirmed. */
  wrappedTeamKey: z.string().nullable(),
  /** Null until confirmed. */
  rotationPending: z.boolean().nullable(),
  /** Accepted and confirmed members; null until confirmed. */
  memberCount: z.number().int().nullable(),
  /** Admin-only encrypted notes; null for everyone else. */
  notesEnc: EncString.nullable(),
  /**
   * True when this admin has notes that were not sent, because this team's notes used up their share of the sync limits:
   * `notesEnc` is then null and the ones held stay. Absent otherwise (and on older servers).
   */
  notesLeftOut: z.boolean().optional(),
  /**
   * The verified members (user id and public key), encrypted with the team key; null until
   * confirmed, and for a team made before rosters existed. A rotation seals only to these keys.
   * Absent in team lists cached before rosters existed.
   */
  rosterEnc: EncString.nullable().optional(),
  /** The `seq` of the current roster; null when the team has none. Absent on older servers. */
  rosterSeq: z.number().int().nullable().optional(),
  /**
   * True when this request came from outside the team's IP allowlist: `wrappedTeamKey` is then null and every team
   * action answers 403 ip_restricted. Absent otherwise (and on older servers).
   */
  ipRestricted: z.boolean().optional(),
  /** When the team was made: tells teams without a readable name apart. Absent until confirmed (and on older servers). */
  createdAt: Iso.optional(),
});
export type TeamDto = z.infer<typeof TeamDto>;

/** An open invite for me; inviterEmail is the inviter's current email, null if that account is gone. */
export const InviteForMeDto = z.object({ id: Uuid, teamId: Uuid, inviterEmail: z.string().nullable(), expiresAt: Iso });
export type InviteForMeDto = z.infer<typeof InviteForMeDto>;

export const CreateTeamRequest = z.object({
  id: Uuid,
  nameEnc: EncStringIn.refine((s) => s.length <= MAX_NAME_CHARS),
  wrappedTeamKey: SealedIn,
  /** The roster with the creator alone, under the new team key. */
  rosterEnc: EncStringIn,
  /** The `seq` of that roster. */
  rosterSeq: RosterSeq.optional(),
});
export const CreateTeamResponse = TeamDto;

export const ListTeamsRequest = Empty;
export const ListTeamsResponse = z.object({ teams: z.array(TeamDto), invites: z.array(InviteForMeDto) });

/**
 * `GET /api/sync`: the personal space, plus my teams (metadata only, as in ListTeamsResponse) and
 * `moved`, the ids of personal items that moved into a team since `since` (drop the personal copy;
 * always empty on a full sync). Optional for older servers.
 */
export const PersonalSyncResponse = SyncResponse.extend({
  teams: z.array(TeamDto).optional(),
  moved: z.array(Uuid).optional(),
  /** The encrypted space list; null = none yet, absent = older server. */
  spaceList: SpaceListDto.nullable().optional(),
  /** False while the server still takes unsigned team changes from this account (SignsTeamChangesResponse); else absent. */
  signsTeamChanges: z.boolean().optional(),
});
export type PersonalSyncResponse = z.infer<typeof PersonalSyncResponse>;

/** `GET /api/teams/:id/sync`: one team's space, with the team's revision, epoch and reset rules. */
export const TeamSyncResponse = SyncResponse;

export const RenameTeamRequest = z.object({
  nameEnc: EncStringIn.refine((s) => s.length <= MAX_NAME_CHARS),
  keyVersion: z.number().int().positive(),
});
export const RenameTeamResponse = TeamDto;

/** Most entries a team's IP allowlist may hold (the server checks this too). */
export const MAX_IP_ALLOWLIST_ENTRIES = 100;
/** Longest allowlist line: a host name (253) and its comment. */
export const MAX_IP_ALLOWLIST_ENTRY = 400;
/**
 * `GET`/`PUT /api/teams/:id/ip-allowlist` (admin): the networks the team may be used from, as normalized CIDRs (empty:
 * any), and the address the server sees this request come from (null when it can't tell).
 */
export const TeamIpAllowlistResponse = z.object({ entries: z.array(z.string()), yourIp: z.string().nullable() });
/**
 * Addresses (`203.0.113.7`), CIDR ranges (`10.0.0.0/8`, `2001:db8::/32`) or host names (`remote.example.com`), each with
 * an optional `# comment` (the server can read it); must include the caller's own address.
 */
export const SetTeamIpAllowlistRequest = z.object({
  entries: z.array(z.string().max(MAX_IP_ALLOWLIST_ENTRY)).max(MAX_IP_ALLOWLIST_ENTRIES),
  /** The list as the caller last read it: when the stored one differs (another admin saved meanwhile), 409 conflict. */
  previous: z.array(z.string().max(MAX_IP_ALLOWLIST_ENTRY)).max(MAX_IP_ALLOWLIST_ENTRIES),
});

/**
 * `POST /api/teams/:id/rotate` (admin): the team re-keyed at `keyVersion` (current + 1). It must
 * cover exactly the confirmed members and every item and folder of the team, trash included, as of
 * `baseRevision` (the team revision it was built from); anything else answers `409 conflict`.
 */
export const RotateTeamRequest = z.object({
  baseRevision: z.number().int().nonnegative(),
  keyVersion: z.number().int().positive(),
  nameEnc: EncStringIn.refine((s) => s.length <= MAX_NAME_CHARS),
  notesEnc: NotesEncIn,
  /** The new roster (exactly `members`), under the new key. */
  rosterEnc: EncStringIn,
  /** The `seq` of the new roster. */
  rosterSeq: RosterSeq.optional(),
  /** Members this rotation removes (a signed removal). */
  removeUserIds: z.array(Uuid).max(MAX_TEAM_MEMBERS).optional(),
  /**
   * The new roster may take the place of ones this admin's own account added, which nobody can open: made with a stolen
   * session. Only in a signed request.
   */
  replaceOwnRosters: z.boolean().optional(),
  /** The new key wrapped by the current one (the key chain). */
  keyLink: WrappedKeyIn,
  members: z.array(z.object({ userId: Uuid, wrappedTeamKey: SealedIn })).max(MAX_TEAM_MEMBERS),
  items: z
    .array(
      z.object({
        id: Uuid,
        wrappedItemKey: WrappedKeyIn,
        payloadEnc: EncStringIn.refine((s) => s.length <= MAX_PAYLOAD_CHARS),
      }),
    )
    .max(MAX_ITEMS_PER_USER),
  folders: z.array(z.object({ id: Uuid, nameEnc: EncStringIn.refine((s) => s.length <= MAX_NAME_CHARS) })).max(MAX_FOLDERS_PER_USER),
});
export const RotateTeamResponse = TeamDto;

/**
 * Header with the account's signature over a request that changes a team (core's signTeamChange): rotate, confirm,
 * reconfirm, role change, rename, notes, IP allowlist, hold-writes and an item's move out of My vault. Once an account has sent one, the server
 * refuses these from it without (`426 upgrade_required`).
 */
export const TEAM_SIGNATURE_HEADER = "X-Team-Signature";

/**
 * `POST /api/account/signs-team-changes`, signed: from now on this account's team changes are refused unsigned. The app
 * sends it when the sync says `signsTeamChanges: false`.
 */
export const SignsTeamChangesResponse = Empty;

/**
 * `POST /api/teams/:id/hold-writes` (admin, always signed): for a short while only the caller can change the team, so
 * that their key change can land. It ends by itself, or with that key change. `429` while another admin holds them, and
 * for a while after a hold.
 */
export const HoldTeamWritesResponse = z.object({ until: Iso });

/** `PUT /api/teams/:id/notes` (admin): the "passwords to change" list, encrypted under `keyVersion`. */
export const PutTeamNotesRequest = z.object({ notesEnc: NotesEncIn, keyVersion: z.number().int().positive() });
export const PutTeamNotesResponse = Empty;

export const DeleteTeamRequest = DeleteAccountRequest;
export const DeleteTeamResponse = Empty;

// ---- team members and invites ----

export const InviteMemberRequest = z.object({ email: z.string().email().max(254) });
export const InviteMemberResponse = Empty;

/** Admins get userId, status, invites and pendingRemovals; plain members only email and role. */
export const TeamMemberDto = z.object({
  userId: Uuid.optional(),
  email: z.string(),
  role: TeamRole,
  status: TeamMemberStatus.optional(),
  /** Admin view: an admin is removing this confirmed member; their access has stopped already. */
  suspended: z.boolean().optional(),
  /** Admin view: a confirmed member's public key (b64url), to seal a rotated team key to; null for accepted members. */
  publicKey: z.string().nullable().optional(),
  signPublicKey: B64url32.optional(),
  keySig: B64url64.optional(),
});
export type TeamMemberDto = z.infer<typeof TeamMemberDto>;
export const TeamInviteDto = z.object({ id: Uuid, email: z.string(), expiresAt: Iso });
export type TeamInviteDto = z.infer<typeof TeamInviteDto>;
/** `userId`: who left (absent in removals recorded before it was kept). */
export const PendingRemovalDto = z.object({ email: z.string(), userId: Uuid.optional(), at: Iso });
export type PendingRemovalDto = z.infer<typeof PendingRemovalDto>;

export const ListMembersRequest = Empty;
export const ListMembersResponse = z.object({
  members: z.array(TeamMemberDto),
  invites: z.array(TeamInviteDto).optional(),
  pendingRemovals: z.array(PendingRemovalDto).optional(),
});

export const RevokeInviteResponse = Empty;
export const AcceptInviteResponse = Empty;
export const DeclineInviteResponse = Empty;

/** The number of a member list as a query parameter names it (`GET .../public-key?listSeq=`); fits the database's integer. */
export const ListSeqQuery = z.string().regex(/^[1-9]\d{0,9}$/).transform(Number).refine((n) => n <= 2147483647);
/**
 * `GET /api/teams/:id/members/:userId/public-key?listSeq=<seq>` (admin). `listSeq` is the newest list this admin's device
 * trusts, which its code in the safety-number check is tied to; the server passes it on to the member and answers it here.
 */
export const MemberPublicKeyResponse = z.object({
  publicKey: z.string(),
  signPublicKey: B64url32.optional(),
  keySig: B64url64.optional(),
  listSeq: RosterSeq.optional(),
});

/** `GET /api/teams/:id/rosters?since=<seq>` (confirmed members): the rosters above `since`, oldest first. */
export const TeamRosterDto = z.object({
  seq: z.number().int().positive(),
  keyVersion: z.number().int().positive(),
  rosterEnc: EncString,
  /** The caller's own account added it (only there when so). */
  mine: z.boolean().optional(),
});
export type TeamRosterDto = z.infer<typeof TeamRosterDto>;
/** One page, oldest first. `more`: there are newer lists, ask again from the last `seq` (the api client does). */
export const TeamRostersResponse = z.object({ rosters: z.array(TeamRosterDto), more: z.boolean().optional() });

/** `GET /api/teams/:id/confirming-admin` (accepted member): the admin who will confirm me, to check safety numbers with.
 * `listSeq`: the member list that admin's code is tied to (none from an older app of theirs). `?list=1` says this app can use
 * it; without that, 426 `upgrade_required` when there is one. A wrong or missing number gives digits that don't match.
 */
export const ConfirmingAdminResponse = z.object({ userId: Uuid, email: z.string(), signPublicKey: B64url32, listSeq: RosterSeq.optional() });
export type ConfirmingAdminResponse = z.infer<typeof ConfirmingAdminResponse>;

/**
 * `GET /api/teams/:id/admins` (confirmed members): the team's confirmed admins, to name the one a member checks
 * with. The server only lists them: which admin's key a device trusts is decided on the device.
 */
export const TeamAdminsResponse = z.object({ admins: z.array(z.object({ userId: Uuid, email: z.string() })) });
export type TeamAdminsResponse = z.infer<typeof TeamAdminsResponse>;

export const ConfirmMemberRequest = z.object({
  wrappedTeamKey: SealedIn,
  keyVersion: z.number().int().positive(),
  /** The roster with this member's verified public key added, under the current key. */
  rosterEnc: EncStringIn,
  /** The roster it was built on (null: the team had none); another one answers 409 conflict. */
  baseRosterEnc: EncStringIn.nullable(),
  /** The `seq` of `rosterEnc`. */
  rosterSeq: RosterSeq.optional(),
  /**
   * The member's public key the team key is sealed to, as the admin checked it. Another current key answers 409
   * member_key_changed, so a key change between the check and the confirm never leaves the team key sealed to the
   * retired key. Optional for older clients.
   */
  publicKey: B64url32.optional(),
});
export const ConfirmMemberResponse = Empty;

/**
 * `POST /api/teams/:id/members/:userId/reconfirm` (admin): the admin has checked a confirmed member's new signing
 * key (after an account-key change) and signs a new list with it. Always a signed list; the member's key and role stay.
 */
export const ReconfirmMemberRequest = z.object({
  rosterSeq: RosterSeq,
  /** The key version the list is under: refused (409) unless it is still the team's. */
  keyVersion: z.number().int().positive(),
  rosterEnc: EncStringIn,
});
export type ReconfirmMemberRequest = z.infer<typeof ReconfirmMemberRequest>;
export const ReconfirmMemberResponse = Empty;

/**
 * `GET /api/teams/:id/key-links?since=<v>` (confirmed members): one page of the key links above version `since`, oldest
 * first. `more`: there are newer ones, ask again from the last `keyVersion` (the api client does).
 */
export const TeamKeyLinkDto = z.object({ keyVersion: z.number().int().positive(), linkEnc: EncString });
export type TeamKeyLinkDto = z.infer<typeof TeamKeyLinkDto>;
export const TeamKeyLinksResponse = z.object({ links: z.array(TeamKeyLinkDto), more: z.boolean().optional() });

export const SetMemberRoleRequest = z
  .object({
    role: TeamRole,
    /** A signed role change carries the new roster, its `seq` and the key version it is under (all or none). */
    rosterEnc: EncStringIn.optional(),
    rosterSeq: RosterSeq.optional(),
    /** The new roster's key version: the change is refused (409) unless it is still the team's. */
    keyVersion: z.number().int().positive().optional(),
  })
  .refine(
    (b) => [b.rosterEnc, b.rosterSeq, b.keyVersion].every((x) => x === undefined) || [b.rosterEnc, b.rosterSeq, b.keyVersion].every((x) => x !== undefined),
    { message: "rosterEnc, rosterSeq and keyVersion go together" },
  );
export const SetMemberRoleResponse = Empty;

export const RemoveMemberResponse = Empty;

/**
 * `POST|DELETE /api/teams/:id/members/:userId/suspend` (admin): stops a confirmed member's access at once, before
 * the key change that removes them, or gives it back. While anyone is suspended a rotation must remove them.
 */
export const SuspendMemberResponse = Empty;
/**
 * `POST /api/teams/:id/empty-trash` (admin): deletes the team's trashed items and folders for good, and the live ones
 * named (ones no device can open, as in EmptyTrashRequest). Naming any takes the password, the 2FA code when on, and the
 * team's current key version. Older servers delete the trash only.
 */
export const EmptyTeamTrashRequest = z.object({
  authKey: AuthKey.optional(),
  totpCode: z.string().max(16).optional(),
  itemIds: z.array(Uuid).max(MAX_ITEMS_PER_USER).optional(),
  folderIds: z.array(Uuid).max(MAX_FOLDERS_PER_USER).optional(),
  /** The team key the caller has: under another one it can't tell what opens. */
  keyVersion: z.number().int().positive().optional(),
  /** What the caller saw: rows changed after this revision stay. */
  revision: z.number().int().nonnegative().optional(),
});
export const EmptyTeamTrashResponse = z.object({ removed: z.number().int().nonnegative() });

export const TeamAuditEventDto = z.object({
  /** Where the next page starts (`before`). Absent on older servers. */
  id: Uuid.optional(),
  event: z.string(),
  actorEmail: z.string().nullable(),
  /** The member the event is about, when it names one (null after their account was deleted). */
  targetEmail: z.string().nullable().optional(),
  /** A short detail: the new role, or the email of a sent or revoked invite. */
  detail: z.string().nullable().optional(),
  createdAt: Iso,
});
/** One page, newest first. `more`: older events follow (`?before=<id of the last event>`). */
export const TeamAuditResponse = z.object({ events: z.array(TeamAuditEventDto), more: z.boolean().optional() });

// ---- feedback ----

export const FeedbackTypeEnum = z.enum(FEEDBACK_TYPES);
export const FeedbackStatusEnum = z.enum(FEEDBACK_STATUSES);

/** Trimmed first, so a whitespace-only text is empty and refused. */
const FeedbackTitle = z.string().trim().min(1).max(FEEDBACK_TITLE_MAX);
const FeedbackBody = z.string().trim().min(1).max(FEEDBACK_BODY_MAX);

export const FeedbackContext = z.object({
  client: z.enum(["web", "extension", "mobile"]),
  appVersion: z.string().max(50),
  userAgent: z.string().max(300),
});
export type FeedbackContext = z.infer<typeof FeedbackContext>;

export const CreateFeedbackRequest = z.object({
  type: FeedbackTypeEnum,
  title: FeedbackTitle,
  body: FeedbackBody,
  context: FeedbackContext.optional(),
});

export const FeedbackSummary = z.object({
  id: Uuid,
  type: FeedbackTypeEnum,
  title: z.string(),
  status: FeedbackStatusEnum,
  lastMessageAt: Iso,
  unread: z.boolean(),
});
export type FeedbackSummary = z.infer<typeof FeedbackSummary>;

export const ListFeedbackResponse = z.object({
  threads: z.array(FeedbackSummary),
  /** Closed threads the default filter left out. */
  hiddenClosed: z.number().int().nonnegative(),
});

export const FeedbackEntry = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("message"),
    id: Uuid,
    author: z.enum(["user", "operator"]),
    body: z.string(),
    createdAt: Iso,
  }),
  z.object({
    kind: z.literal("status"),
    id: Uuid,
    from: FeedbackStatusEnum,
    to: FeedbackStatusEnum,
    createdAt: Iso,
  }),
]);
export type FeedbackEntry = z.infer<typeof FeedbackEntry>;

export const FeedbackThread = FeedbackSummary.extend({
  context: FeedbackContext.nullable(),
  /** The original thread when this one is a duplicate and the original is also the caller's; else null. */
  duplicateOf: Uuid.nullable(),
  duplicateOfVisible: z.boolean(),
  createdAt: Iso,
  /** Messages and status changes, oldest first. */
  entries: z.array(FeedbackEntry),
});
export type FeedbackThread = z.infer<typeof FeedbackThread>;

export const FeedbackReplyRequest = z.object({ body: FeedbackBody });

export const UnreadCountResponse = z.object({ count: z.number().int().nonnegative() });

// ---- feedback: operator side ----

/** `unread` is the operator's unread. */
export const AdminFeedbackSummary = FeedbackSummary.extend({ userEmail: z.string() });
export type AdminFeedbackSummary = z.infer<typeof AdminFeedbackSummary>;

export const AdminListFeedbackResponse = z.object({
  threads: z.array(AdminFeedbackSummary),
  /** Opaque; pass back as `cursor` for the next page. */
  nextCursor: z.string().nullable(),
});

export const AdminFeedbackThread = FeedbackThread.extend({ userEmail: z.string() });
export type AdminFeedbackThread = z.infer<typeof AdminFeedbackThread>;

/** `duplicateOf` goes with status `duplicate` and only with it. */
export const SetFeedbackStatusRequest = z
  .object({
    status: FeedbackStatusEnum,
    duplicateOf: Uuid.optional(),
    body: FeedbackBody.optional(),
  })
  .refine((b) => (b.status === "duplicate") === (b.duplicateOf !== undefined), { path: ["duplicateOf"] });
