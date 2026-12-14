import { generateKey, randomBytes, unwrapKey, wrapKey, type EncString } from "./crypto/aead.js";
import { fromB64url, toB64url, utf8 } from "./crypto/encoding.js";
import { HKDF_INFO, hkdf } from "./crypto/hkdf.js";
import { DEFAULT_KDF, deriveMasterKey, deriveSubKeys, type KdfParams } from "./crypto/kdf.js";
import { createUserKeys, type UserKeys, type UserKeysUpload } from "./user-keys.js";
import { formatRecoveryKey, parseRecoveryKey } from "./recovery-key.js";

/** Internal (vector generation only): not exported from index. Changing it locks users out. */
export const ACCOUNT_KEY_AAD = utf8("account-key");
const SALT_BYTES = 16;

/** Safe to send to the server: contains no plaintext key material. */
export type AccountRegistration = {
  kdf: KdfParams;
  salt: string;
  authKey: string;
  wrappedAccountKey: EncString;
  wrappedAccountKeyRecovery: EncString;
  keys: UserKeysUpload;
};

/** Client-only secrets. Never send these anywhere. */
export type AccountSecrets = {
  accountKey: Uint8Array;
  recoveryKey: string;
  userKeys: UserKeys;
};

export type AccountSetup = { registration: AccountRegistration; secrets: AccountSecrets };

async function deriveFromPassword(password: string, salt: Uint8Array, kdf: KdfParams) {
  return deriveSubKeys(await deriveMasterKey(password, salt, kdf));
}

export async function createAccount(password: string, kdf: KdfParams = DEFAULT_KDF): Promise<AccountSetup> {
  const salt = randomBytes(SALT_BYTES);
  const { authKey, wrapKey: wk } = await deriveFromPassword(password, salt, kdf);
  const accountKey = generateKey();
  const { upload: keysUpload, keys: userKeys } = await createUserKeys(accountKey);
  const recoveryBytes = randomBytes(32);
  const recoveryWrap = await hkdf(recoveryBytes, HKDF_INFO.recovery);
  return {
    registration: {
      kdf: { ...kdf },
      salt: toB64url(salt),
      authKey: toB64url(authKey),
      wrappedAccountKey: await wrapKey(wk, accountKey, ACCOUNT_KEY_AAD),
      wrappedAccountKeyRecovery: await wrapKey(recoveryWrap, accountKey, ACCOUNT_KEY_AAD),
      keys: keysUpload,
    },
    secrets: { accountKey, recoveryKey: formatRecoveryKey(recoveryBytes), userKeys },
  };
}

/** One Argon2 run: the auth key (b64url, for the server) and the raw wrap key (for openAccountKey). */
export async function deriveLoginKeys(
  password: string,
  saltB64: string,
  kdf: KdfParams,
): Promise<{ authKey: string; wrapKey: Uint8Array }> {
  const { authKey, wrapKey: wk } = await deriveFromPassword(password, fromB64url(saltB64), kdf);
  return { authKey: toB64url(authKey), wrapKey: wk };
}

/** Unwraps the account key. Throws DecryptError when the password (wrap key) is wrong. */
export function openAccountKey(wrapKey: Uint8Array, wrappedAccountKey: string): Promise<Uint8Array> {
  return unwrapKey(wrapKey, wrappedAccountKey, ACCOUNT_KEY_AAD);
}

export async function deriveAuthKey(password: string, saltB64: string, kdf: KdfParams): Promise<string> {
  return (await deriveLoginKeys(password, saltB64, kdf)).authKey;
}

export async function unlockAccount(
  password: string,
  saltB64: string,
  kdf: KdfParams,
  wrappedAccountKey: string,
): Promise<{ accountKey: Uint8Array; authKey: string }> {
  const { authKey, wrapKey: wk } = await deriveLoginKeys(password, saltB64, kdf);
  return { accountKey: await openAccountKey(wk, wrappedAccountKey), authKey };
}

export async function recoverAccount(recoveryKey: string, wrappedAccountKeyRecovery: string): Promise<Uint8Array> {
  const recoveryWrap = await hkdf(parseRecoveryKey(recoveryKey), HKDF_INFO.recovery);
  return unwrapKey(recoveryWrap, wrappedAccountKeyRecovery, ACCOUNT_KEY_AAD);
}

export async function rewrapForNewPassword(
  accountKey: Uint8Array,
  newPassword: string,
  kdf: KdfParams = DEFAULT_KDF,
): Promise<{ kdf: KdfParams; salt: string; authKey: string; wrappedAccountKey: EncString }> {
  const salt = randomBytes(SALT_BYTES);
  const { authKey, wrapKey: wk } = await deriveFromPassword(newPassword, salt, kdf);
  return {
    kdf: { ...kdf },
    salt: toB64url(salt),
    authKey: toB64url(authKey),
    wrappedAccountKey: await wrapKey(wk, accountKey, ACCOUNT_KEY_AAD),
  };
}

/** Auth secret for the recovery path. The server stores only its Argon2id hash, so it can check a recovery key without being able to decrypt anything. */
export async function deriveRecoveryAuth(recoveryKey: string): Promise<string> {
  return toB64url(await hkdf(parseRecoveryKey(recoveryKey), HKDF_INFO.recoveryAuth));
}

/**
 * A new recovery key for an existing account key: the key to show the user once, and what the server stores for it
 * (the account key wrapped under it, and the auth secret it checks a recovery with). Replacing these makes the old
 * recovery key useless.
 */
export async function createRecoveryMaterial(
  accountKey: Uint8Array,
): Promise<{ recoveryKey: string; recoveryAuth: string; wrappedAccountKeyRecovery: EncString }> {
  const recoveryBytes = randomBytes(32);
  const recoveryKey = formatRecoveryKey(recoveryBytes);
  const recoveryWrap = await hkdf(recoveryBytes, HKDF_INFO.recovery);
  return {
    recoveryKey,
    recoveryAuth: await deriveRecoveryAuth(recoveryKey),
    wrappedAccountKeyRecovery: await wrapKey(recoveryWrap, accountKey, ACCOUNT_KEY_AAD),
  };
}
