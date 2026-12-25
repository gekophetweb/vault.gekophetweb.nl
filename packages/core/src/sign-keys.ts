import { ed25519 } from "@noble/curves/ed25519.js";
import { canonicalJson } from "./canonical-json.js";
import { unwrapKey, wrapKey, type EncString } from "./crypto/aead.js";
import { fromB64url, toB64url, utf8 } from "./crypto/encoding.js";
import { DecryptError } from "./crypto/errors.js";

/** Ed25519 key pair; privateKey is the 32-byte seed. */
export type SignKeys = { publicKey: Uint8Array; privateKey: Uint8Array };
export type SignKeysUpload = { signPublicKey: string; signPrivateKeyEnc: EncString };

/** Internal (vector generation only): not exported from index. Changing it locks users out. */
export const SIGN_PRIVATE_KEY_AAD = utf8("sign-private-key");
const KEY_SIG_PREFIX = "vault/encryption-key/v1\n";
/** Domain label of a signed request (signTeamChange). Changing it locks every signing app out of team changes. */
const TEAM_CHANGE_PREFIX = "vault/team-change/v1\n";

export async function createSignKeys(
  accountKey: Uint8Array,
): Promise<{ keys: SignKeys; upload: SignKeysUpload }> {
  const { secretKey, publicKey } = ed25519.keygen();
  return {
    keys: { publicKey, privateKey: secretKey },
    upload: {
      signPublicKey: toB64url(publicKey),
      signPrivateKeyEnc: await wrapKey(accountKey, secretKey, SIGN_PRIVATE_KEY_AAD),
    },
  };
}

/** Throws DecryptError when the key can't be opened or the private key doesn't derive the public key. */
export async function openSignKeys(
  accountKey: Uint8Array,
  upload: { signPublicKey: string; signPrivateKeyEnc: string },
): Promise<SignKeys> {
  const privateKey = await unwrapKey(accountKey, upload.signPrivateKeyEnc, SIGN_PRIVATE_KEY_AAD);
  let publicKey: Uint8Array;
  let derived: Uint8Array;
  try {
    publicKey = fromB64url(upload.signPublicKey);
    derived = ed25519.getPublicKey(privateKey);
  } catch {
    throw new DecryptError();
  }
  if (publicKey.length !== derived.length || !publicKey.every((b, i) => b === derived[i])) {
    throw new DecryptError("sign public key does not match private key");
  }
  return { publicKey, privateKey };
}

/**
 * The hash of a signing public key kept as `trust.k` in the space list (design §5.5): b64url SHA-256 of
 * the 32 key bytes. Throws on a key that is not 32 bytes.
 */
export async function signKeyHash(signPublicKey: Uint8Array): Promise<string> {
  if (signPublicKey.length !== 32) throw new Error("sign public key must be 32 bytes");
  return toB64url(new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", new Uint8Array(signPublicKey))));
}

/** Throws on an encryption key that is not 32 bytes or a userId with a NUL byte (it is the separator). */
function keySigMessage(userId: string, encPublicKey: Uint8Array): Uint8Array {
  if (encPublicKey.length !== 32) throw new Error("encryption public key must be 32 bytes");
  if (userId.includes("\0")) throw new Error("userId must not contain a NUL byte");
  const head = utf8(KEY_SIG_PREFIX + userId);
  const msg = new Uint8Array(head.length + 1 + encPublicKey.length);
  msg.set(head, 0);
  msg[head.length] = 0;
  msg.set(encPublicKey, head.length + 1);
  return msg;
}

/** Signs (userId, encryption public key) so others can check the key really belongs to that user. */
export function signEncryptionKey(sign: SignKeys, userId: string, encPublicKey: Uint8Array): string {
  return toB64url(ed25519.sign(keySigMessage(userId, encPublicKey), sign.privateKey));
}

export function verifyEncryptionKey(
  signPublicKey: Uint8Array,
  userId: string,
  encPublicKey: Uint8Array,
  keySig: string,
): boolean {
  try {
    // zip215 off: RFC 8032 rules, so a small-order public key (one that "signs" every message) never verifies.
    return ed25519.verify(fromB64url(keySig), keySigMessage(userId, encPublicKey), signPublicKey, { zip215: false });
  } catch {
    return false;
  }
}

/** A request that changes a team, as its signature covers it. */
export type TeamChange = {
  userId: string;
  method: string;
  /** With the ids in it, without the host: `/api/teams/<id>/rotate`. */
  path: string;
  /** The access token it is sent with: a request someone copied is worth nothing once that token ended. */
  accessToken: string;
  /** Exactly the text sent. */
  body: string;
};

async function teamChangeMessage(r: TeamChange): Promise<Uint8Array> {
  const sha256 = async (s: string) => toB64url(new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", new Uint8Array(utf8(s)))));
  const head = utf8(TEAM_CHANGE_PREFIX);
  const json = canonicalJson({
    userId: r.userId,
    method: r.method,
    path: r.path,
    token: await sha256(r.accessToken),
    body: await sha256(r.body),
  });
  const msg = new Uint8Array(head.length + json.length);
  msg.set(head, 0);
  msg.set(json, head.length);
  return msg;
}

/**
 * Signs a request that changes a team with the account's signing key, which a stolen session doesn't have: the server
 * can't tell junk from ciphertext, and with the session alone someone could replace a team's key and every item with it
 * (security review 2026-12-25, eighth round).
 */
export async function signTeamChange(sign: SignKeys, r: TeamChange): Promise<string> {
  const msg = await teamChangeMessage(r);
  return toB64url(ed25519.sign(msg, sign.privateKey));
}

export async function verifyTeamChange(signPublicKey: string, r: TeamChange, signature: string): Promise<boolean> {
  try {
    // zip215 off, as in verifyEncryptionKey.
    return ed25519.verify(fromB64url(signature), await teamChangeMessage(r), fromB64url(signPublicKey), { zip215: false });
  } catch {
    return false;
  }
}
