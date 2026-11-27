export {
  CONFLICT_FIELD,
  FOLDER_DELETED_MESSAGE,
  STALE_KEY_MESSAGE,
  StaleKeyError,
  Vault,
  VaultLockedError,
  VaultStorageError,
  filterItems,
  urlHost,
  type DecryptedFolder,
  type DecryptedItem,
  type RejectedWrite,
  type SaveOptions,
  type SyncError,
  type UnsupportedItem,
  type VaultApi,
  type VaultOptions,
  type VaultStatus,
} from "./vault.js";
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
export { USER_KEYS_CHANGED, VaultAccount, type AccountApi, type AccountOptions, type TeamView } from "./account.js";
