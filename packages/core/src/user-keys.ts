import { x25519 } from "@noble/curves/ed25519.js";
import { unwrapKey, wrapKey, type EncString } from "./crypto/aead.js";
import { fromB64url, toB64url, utf8 } from "./crypto/encoding.js";
import { DecryptError } from "./crypto/errors.js";
import { generateKeyPair, type KeyPair } from "./crypto/seal.js";

export type UserKeys = KeyPair;
export type UserKeysUpload = { publicKey: string; privateKeyEnc: EncString };

/** Internal (vector generation only): not exported from index. Changing it locks users out. */
export const PRIVATE_KEY_AAD = utf8("private-key");

export async function createUserKeys(
  accountKey: Uint8Array,
): Promise<{ upload: UserKeysUpload; keys: UserKeys }> {
  const keys = generateKeyPair();
  return {
    keys,
    upload: {
      publicKey: toB64url(keys.publicKey),
      privateKeyEnc: await wrapKey(accountKey, keys.privateKey, PRIVATE_KEY_AAD),
    },
  };
}

/** Throws DecryptError when the key can't be opened or the private key doesn't derive the public key. */
export async function openUserKeys(
  accountKey: Uint8Array,
  upload: { publicKey: string; privateKeyEnc: string },
): Promise<UserKeys> {
  const privateKey = await unwrapKey(accountKey, upload.privateKeyEnc, PRIVATE_KEY_AAD);
  let publicKey: Uint8Array;
  let derived: Uint8Array;
  try {
    publicKey = fromB64url(upload.publicKey);
    derived = x25519.getPublicKey(privateKey);
  } catch {
    throw new DecryptError();
  }
  if (publicKey.length !== derived.length || !publicKey.every((b, i) => b === derived[i])) {
    throw new DecryptError("public key does not match private key");
  }
  return { publicKey, privateKey };
}
