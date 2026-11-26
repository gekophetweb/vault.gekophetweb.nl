import { z } from "zod";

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
  "validation",
  "unauthorized",
] as const;
export const ApiErrorCode = z.enum(API_ERROR_CODES);
export type ApiErrorCode = z.infer<typeof ApiErrorCode>;

/** Wire shape of every non-2xx body. */
export const ApiErrorBody = z.object({ code: ApiErrorCode, message: z.string() });
export type ApiErrorBody = z.infer<typeof ApiErrorBody>;

export const KdfParamsDto = z.object({
  alg: z.literal("argon2id"),
  memoryKiB: z.number().int().positive(),
  iterations: z.number().int().positive(),
  parallelism: z.number().int().positive(),
});
export type KdfParamsDto = z.infer<typeof KdfParamsDto>;

export const DeviceType = z.enum(["web", "extension", "ios", "android"]);
export type DeviceType = z.infer<typeof DeviceType>;

const EncString = z.string().min(1);
const Uuid = z.string().uuid();
const Iso = z.string();

export const Empty = z.object({});
export type Empty = z.infer<typeof Empty>;

export const TokenPair = z.object({ accessToken: z.string(), refreshToken: z.string() });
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

export const PreloginRequest = z.object({ email: z.string().email() });
export const PreloginResponse = z.object({ kdf: KdfParamsDto, salt: z.string() });

export const RegisterRequest = z.object({
  email: z.string().email(),
  kdf: KdfParamsDto,
  salt: z.string(),
  authKey: z.string(),
  wrappedAccountKey: EncString,
  wrappedAccountKeyRecovery: EncString,
  /** Recovery-path auth secret derived from the recovery key; the server stores only its Argon2id hash. */
  recoveryAuthKey: z.string().optional(),
});
export const RegisterResponse = Empty;

export const VerifyEmailRequest = z.object({ token: z.string().min(1) });
export const VerifyEmailResponse = Empty;

export const LoginRequest = z.object({
  email: z.string().email(),
  authKey: z.string(),
  totpCode: z.string().optional(),
  deviceName: z.string().min(1),
  deviceType: DeviceType,
});
export const LoginResponse = z.object({
  accessToken: z.string(),
  refreshToken: z.string(),
  kdf: KdfParamsDto,
  salt: z.string(),
  wrappedAccountKey: EncString,
  userId: Uuid,
});

export const RefreshRequest = z.object({ refreshToken: z.string() });
export const RefreshResponse = TokenPair;

export const LogoutRequest = Empty;
export const LogoutResponse = Empty;

export const RecoverRequest = z.object({
  email: z.string().email(),
  recoveryAuthKey: z.string(),
  kdf: KdfParamsDto,
  salt: z.string(),
  authKey: z.string(),
  wrappedAccountKey: EncString,
});
export const RecoverResponse = Empty;

// ---- account ----

export const ChangePasswordRequest = z.object({
  currentAuthKey: z.string(),
  kdf: KdfParamsDto,
  salt: z.string(),
  authKey: z.string(),
  wrappedAccountKey: EncString,
});
export const ChangePasswordResponse = Empty;

export const TwoFactorRequest = z.discriminatedUnion("action", [
  z.object({ action: z.literal("begin") }),
  z.object({ action: z.literal("enable"), code: z.string() }),
  z.object({ action: z.literal("disable"), code: z.string() }),
]);
export const TwoFactorResponse = z.object({
  enabled: z.boolean(),
  /** Present only after `begin`. */
  secret: z.string().optional(),
  otpauthUri: z.string().optional(),
});

export const DeleteAccountRequest = z.object({ authKey: z.string() });
export const DeleteAccountResponse = Empty;

export const ListSessionsRequest = Empty;
export const ListSessionsResponse = z.object({ sessions: z.array(SessionDto) });

export const RevokeSessionRequest = Empty;
export const RevokeSessionResponse = Empty;

// ---- sync / vault ----

export const SyncRequest = z.object({ since: z.number().int().nonnegative().optional() });
export const SyncResponse = z.object({
  revision: z.number().int(),
  folders: z.array(FolderDto),
  items: z.array(ItemDto),
});

export const PutFolderRequest = z.object({
  parentId: Uuid.nullable(),
  nameEnc: EncString,
  baseRevision: z.number().int().nullable(),
});
export const PutFolderResponse = FolderDto;

export const DeleteFolderRequest = Empty;
export const DeleteFolderResponse = FolderDto;

export const PutItemRequest = z.object({
  folderId: Uuid.nullable(),
  wrappedItemKey: EncString,
  payloadEnc: EncString,
  baseRevision: z.number().int().nullable(),
});
export const PutItemResponse = ItemDto;

export const DeleteItemRequest = Empty;
export const DeleteItemResponse = ItemDto;

export const RestoreItemRequest = Empty;
export const RestoreItemResponse = ItemDto;

/** Body of a `409 conflict` on a PUT: the server's current copy. */
export const ItemConflictBody = z.object({
  code: z.literal("conflict"),
  message: z.string(),
  current: ItemDto.optional(),
});

// ---- audit / health ----

export const AuditEntryDto = z.object({
  id: Uuid,
  event: z.string(),
  userAgent: z.string().nullable(),
  createdAt: Iso,
});
export const ExportAuditRequest = Empty;
export const ExportAuditResponse = z.object({ entries: z.array(AuditEntryDto) });

export const HealthRequest = Empty;
export const HealthResponse = z.object({ status: z.string(), db: z.string() });
