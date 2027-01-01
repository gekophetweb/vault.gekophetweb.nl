export {
  CONFLICT_FIELD,
  FOLDER_DELETED_MESSAGE,
  FORKED_SAVE,
  ITEM_TOO_LARGE,
  ITEM_TOO_LARGE_MESSAGE,
  STALE_KEY_MESSAGE,
  NEWER_KEY_COPY_MESSAGE,
  GONE_COPY_MESSAGE,
  OLDER_KEY_COPY_MESSAGE,
  OLDER_KEY_RESTORE_MESSAGE,
  NO_TEAM_ACCESS_MESSAGE,
  unfinishedRemoval,
  StaleKeyError,
  Vault,
  VaultLockedError,
  VAULT_KEY_CHANGE_NEEDED,
  VaultStorageError,
  filterItems,
  urlHost,
  type DecryptedFolder,
  type DecryptedItem,
  type RefusedChange,
  type RejectedWrite,
  REPAIRED_OFTEN_MESSAGE,
  type SaveOptions,
  type SyncError,
  type UnsupportedItem,
  type VaultApi,
  type VaultOptions,
  type VaultStatus,
} from "./vault.js";
export { hidesHost } from "@vault/core";
export { personalCrypto, spaceApi, teamCrypto, type SpaceApiSource, type SpaceCrypto } from "./space.js";
export {
  MemoryStorage,
  PERSONAL_SPACE,
  type CachedTeams,
  type CachedVault,
  type PendingOp,
  type PendingWrite,
  type PutFolderBody,
  type PutItemBody,
  type RejectedEntry,
  type VaultStorage,
} from "./storage.js";
export {
  SIGN_KEY_MISMATCH,
  SIGN_KEY_NOT_OURS_WARNING,
  assertSignKeyKept,
  assertSignKeyOurs,
  SIGN_KEYS_UNAVAILABLE,
  HANDOVER_REFUSED,
  INVITE_REFUSED,
  HandoverRefusedError,
  TEAM_ANCHOR_CONFLICT,
  TEAM_UNVERIFIED,
  USER_KEYS_CHANGED,
  VaultAccount,
  type AccountApi,
  type OwnVaultToAccept,
  type TeamThatDoesntOpen,
  type AccountOptions,
  type MismatchedTeam,
  type TeamAwaitingCheck,
  type AdminCheck,
  type AdminCheckWarning,
  type TeamView,
} from "./account.js";
export { SPACE_LIST_MISSING, SPACE_LIST_RESTORED, SPACE_LIST_ROLLBACK, type VouchState } from "./space-list-sync.js";
export { FIRST_LIST_BLOCKED, type BlockedMember, type FirstListDraft, type FirstListEntry } from "./first-list.js";
export { MEMBER_KEY_UNUSABLE } from "./sealable.js";
export { MEMBER_CHECK_NEEDED, MEMBER_KEY_MISMATCH, MEMBER_REKEY_NEEDED, MemberCheckNeededError, PERSONAL_VAULT_SHARED, RECONFIRM_NEEDED, ReconfirmNeededError, REMOVAL_UNFINISHED, REMOVED_MEMBER_BACK, REMOVED_MEMBER_LISTED, ROSTER_MISSING, SELF_NOT_IN_ROTATION, TRUSTED_MEMBER_MISSING, DEPARTURE_UNCONFIRMED } from "./rotation.js";
export { CLOSED_TEAM_NAME, PASSWORD_PER_SERVER, isTeamWarning, teamWarnings } from "./team-warning.js";
export { DEVICE_UNVOUCHED, LISTED_WITH_OTHER_KEYS, TEAM_KEY_ANCHOR_MISMATCH, TEAM_KEY_UNTRUSTED, TEAM_TRUST_CONFLICT, type TrustState } from "./team-space.js";
export { ROSTER_UNTRUSTED, RosterTrust, type RosterListDto, type RosterTrustResult } from "./roster-trust.js";
export { ADMIN_CANT_CHECK, ASK_SIZES, CHECK_OVERTAKEN, CHECK_REQUIRED, CONFIRM_NOT_STARTED, MEMBER_KEY_UNSIGNED, ROSTER_INVALID, SERVER_OUTDATED, SIGNED_ROSTERS_OFF, TEAM_NOT_SIGNED, type CheckSession } from "./team-check.js";
export { PASSWORD_CHANGED_ELSEWHERE, PASSWORD_CHANGED_MESSAGE, STALE_CHECK_MS, cacheIsStale } from "./stale-cache.js";
export {
  KEY_WENT_BACK,
  OLD_PASSWORD_NEEDED,
  accountKeyId,
  compareAccountKey,
  followKeyChange,
  keyChangeNotice,
  keyVersionOfRecord,
  materialApplied,
  moveCacheToNewKey,
  replyLost,
  withKeyId,
  wrapKeysForRecords,
  otherKeyRecords,
  rememberKeyId,
  LOGIN_ATTEMPT_TTL_MS,
  LOGIN_EXPIRED,
  LOGIN_EXPIRED_MESSAGE,
  LOGIN_MISMATCH,
  assertLoginMatchesPrelogin,
  type KeyChangeAnswer,
} from "./key-change.js";
export {
  PERSONAL_VAULT_MISSING,
  ROTATION_REFUSED,
  ROTATION_UNCERTAIN,
  rotateAccountKey,
  type HandoverDto,
  type KeyRotationApi,
  type NextAccountKeys,
  type RotateAccountKeyInput,
  type RotatedAccount,
} from "./account-rekey.js";
export { nothingHeld, unsyncedCount, type OpenVaults } from "./unsynced.js";
export { drawn, quotedName, shownName, vaultLabel } from "./shown-name.js";
export { REFUSED_SHOWN, discardQuestion, type RefusedRow } from "./refused.js";
