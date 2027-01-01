export const CORE_VERSION = "0.1.0";

export { utf8, fromUtf8, toB64url, fromB64url } from "./crypto/encoding.js";
export {
  randomBytes,
  generateKey,
  encrypt,
  decrypt,
  wrapKey,
  unwrapKey,
  type EncString,
} from "./crypto/aead.js";
export { DecryptError, EncodingError } from "./crypto/errors.js";
export { ImportError, KdfParamsError, UnsupportedPayloadError, VaultError } from "./errors.js";
export { hkdf } from "./crypto/hkdf.js";
export {
  DEFAULT_KDF,
  KDF_MAX,
  KDF_MIN,
  assertKdfParams,
  deriveMasterKey,
  deriveSubKeys,
  setArgon2id,
  type Argon2idFn,
  type KdfParams,
} from "./crypto/kdf.js";
export { formatRecoveryKey, parseRecoveryKey } from "./recovery-key.js";
export {
  createAccount,
  createRecoveryMaterial,
  unlockAccount,
  deriveAuthKey,
  deriveLoginKeys,
  deriveRecoveryAuth,
  openAccountKey,
  recoverAccount,
  rewrapForNewPassword,
  type AccountRegistration,
  type AccountSecrets,
  type AccountSetup,
} from "./account.js";
export {
  rekeyFolderName,
  rekeyItem,
  rekeyPrivateKey,
  rekeySignPrivateKey,
  rekeySpaceList,
  replaceAccountKeys,
  replaceUserKeys,
  type HeldTeamKey,
  type ReplacedAccountKeys,
  type ReplacedUserKeys,
} from "./account-rekey.js";
export { TotpConfigSchema, type TotpConfig } from "./totp/schema.js";
export {
  TotpSecretError,
  normalizeBase32,
  base32Decode,
  base32Encode,
} from "./totp/base32.js";
export { hotp, generateTotp, secondsRemaining } from "./totp/totp.js";
export { parseOtpauthUri, toOtpauthUri, parseTotpInput } from "./totp/otpauth.js";
export {
  ItemPayloadSchema,
  newItemPayload,
  encryptItem,
  reencryptItem,
  decryptItem,
  withPasswordChange,
  nextEditSeq,
  countOf,
  jumpedCount,
  laterCount,
  latestCount,
  nextCount,
  MAX_PASSWORD_HISTORY,
  MAX_SAVE_COUNT,
  forkedSave,
  olderSave,
  type ItemPayload,
  type EncryptedItem,
} from "./item.js";
export {
  encryptFolderName,
  decryptFolderName,
  compareFolderNames,
  FOLDER_LAST_PREFIX,
  packFolderName,
  unpackFolderName,
  forkedFolderName,
  olderFolderName,
  type FolderName,
} from "./folder.js";
export { compareNames } from "./name-order.js";
export { randomInt } from "./generator/random.js";
export {
  GeneratorOptionsError,
  DEFAULT_PASSWORD_OPTIONS,
  generatePassword,
  passwordEntropy,
  type PasswordOptions,
} from "./generator/password.js";
export { generatePassphrase, passphraseEntropy, type PassphraseOptions } from "./generator/passphrase.js";
export { estimateStrength, type StrengthLabel } from "./generator/strength.js";
export { EFF_LARGE_WORDLIST } from "./generator/eff-large-wordlist.js";
export { IMPORTERS, parseCsvHeaders } from "./import/index.js";
export { readMigrationBatch, type MigrationBatch } from "./import/formats/google-authenticator.js";
export type { GenericColumns, ImportFormatId, ImportResult, Importer, ParseOptions } from "./import/index.js";
export {
  EXPORT_KDF_MAX,
  EXPORT_TOO_LARGE,
  MAX_EXPORT_CHARS,
  assertExportKdf,
  exportEncrypted,
  importEncrypted,
  inspectEncryptedExport,
  exportPlainJson,
  type ExportData,
} from "./export/vault-export.js";
export { exportCsv, defuseFormula, type CsvExportOptions } from "./export/csv-export.js";
export { canSealTo, generateKeyPair, seal, openSealed, fingerprint, type SealedString, type KeyPair } from "./crypto/seal.js";
export { createUserKeys, openUserKeys, type UserKeys, type UserKeysUpload } from "./user-keys.js";
export {
  createTeamKey,
  teamKeyAnchor,
  checkTeamKeyAnchor,
  sealTeamKey,
  openTeamKey,
  encryptTeamItem,
  reencryptTeamItem,
  rekeyTeamFolderName,
  rekeyTeamItem,
  decryptTeamItem,
  encryptTeamFolderName,
  decryptTeamFolderName,
  encryptTeamName,
  decryptTeamName,
  encryptTeamNotes,
  decryptTeamNotes,
  encryptTeamRoster,
  decryptTeamRoster,
  wrapTeamKeyLink,
  unwrapTeamKeyLink,
  rotateTeam,
  type TeamRef,
  type TeamNotes,
  type TeamRoster,
  type RotateTeamInput,
  type RotateTeamBody,
} from "./team.js";
export { MATCH_RANK, hidesHost, isWebUrl, matchItem, matchUrl, samePort, siteOrigin, type UrlMatch, type UrlRule } from "./url-match.js";
export {
  encryptSpaceList,
  decryptSpaceList,
  mergeSpaceLists,
  mergeAnchors,
  mergeTrust,
  type TeamKeyAnchor,
  type TeamTrust,
  type SpaceList,
  type SpaceListEntry,
  type SpaceListEncodeOptions,
  VAULT_KEY_PREFIX,
  VAULT_REKEY_PREFIX,
  TEAM_REKEY_PREFIX,
  TEAM_KEY_KNOWN_PREFIX,
  TEAM_LIST_FLOOR_PREFIX,
  TEAM_INVITED_PREFIX,
  recordedVaultKey,
  nextVaultRekey,
  vaultRekeyVersion,
} from "./space-list.js";
export {
  createSignKeys,
  openSignKeys,
  signEncryptionKey,
  signKeyHash,
  signTeamChange,
  verifyEncryptionKey,
  verifyTeamChange,
  type SignKeys,
  type SignKeysUpload,
  type TeamChange,
} from "./sign-keys.js";
export { canonicalJson } from "./canonical-json.js";
export {
  signRoster,
  rosterHash,
  rosterIdCanonical,
  verifyRosterStep,
  verifyStartingList,
  encryptSignedRoster,
  decryptAnyRoster,
  type RosterMember,
  type SignedRosterBody,
  type SignedRoster,
  type RosterCheck,
  type StartingListOpts,
} from "./signed-roster.js";
export { safetyNumber, halfIndex, pickGroups, checkGroups, cryptoRandom, safetyQrPayload, checkQrPayload, type SafetyParty } from "./safety-number.js";
