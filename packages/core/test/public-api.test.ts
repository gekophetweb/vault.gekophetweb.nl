import { describe, expect, it } from "vitest";
import * as api from "../src/index";

// Explicit list on purpose (not a snapshot): adding or removing a public export
// must be a deliberate edit to this array.
const EXPECTED_RUNTIME_EXPORTS = [
  "CORE_VERSION",
  "DEFAULT_KDF",
  "DEFAULT_PASSWORD_OPTIONS",
  "DecryptError",
  "EFF_LARGE_WORDLIST",
  "EXPORT_KDF_MAX",
  "EncodingError",
  "GeneratorOptionsError",
  "IMPORTERS",
  "ImportError",
  "ItemPayloadSchema",
  "KDF_MIN",
  "KdfParamsError",
  "TotpConfigSchema",
  "TotpSecretError",
  "UnsupportedPayloadError",
  "VaultError",
  "assertExportKdf",
  "assertKdfParams",
  "base32Decode",
  "base32Encode",
  "createAccount",
  "decrypt",
  "decryptFolderName",
  "decryptItem",
  "deriveAuthKey",
  "deriveLoginKeys",
  "deriveMasterKey",
  "deriveRecoveryAuth",
  "deriveSubKeys",
  "encrypt",
  "encryptFolderName",
  "encryptItem",
  "estimateStrength",
  "exportCsv",
  "exportEncrypted",
  "exportPlainJson",
  "formatRecoveryKey",
  "fromB64url",
  "fromUtf8",
  "generateKey",
  "generatePassphrase",
  "generatePassword",
  "generateTotp",
  "hkdf",
  "hotp",
  "importEncrypted",
  "inspectEncryptedExport",
  "newItemPayload",
  "normalizeBase32",
  "openAccountKey",
  "parseCsvHeaders",
  "parseOtpauthUri",
  "parseRecoveryKey",
  "parseTotpInput",
  "passphraseEntropy",
  "passwordEntropy",
  "randomBytes",
  "randomInt",
  "recoverAccount",
  "reencryptItem",
  "rewrapForNewPassword",
  "secondsRemaining",
  "setArgon2id",
  "toB64url",
  "toOtpauthUri",
  "unlockAccount",
  "unwrapKey",
  "utf8",
  "withPasswordChange",
  "wrapKey",
];

describe("public API surface", () => {
  it("exports exactly the documented runtime names", () => {
    expect(Object.keys(api).sort()).toEqual(EXPECTED_RUNTIME_EXPORTS);
  });

  it.each(["encryptWithIv", "HKDF_INFO", "SYMBOLS"])("does not export internal %s", (name) => {
    expect(name in api).toBe(false);
  });
});
