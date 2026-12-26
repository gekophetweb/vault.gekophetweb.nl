import { x25519 } from "@noble/curves/ed25519.js";
import { decrypt, encryptWithIv, randomBytes } from "./aead.js";
import { fromB64url, toB64url } from "./encoding.js";
import { DecryptError, EncodingError } from "./errors.js";
import { hkdf } from "./hkdf.js";

export type SealedString = string & { readonly __sealed: unique symbol };

export interface KeyPair {
  publicKey: Uint8Array;
  privateKey: Uint8Array;
}

const IV_BYTES = 12;
const KEY_BYTES = 32;
const SEAL_INFO = "vault/seal/v1";

export function generateKeyPair(): KeyPair {
  const privateKey = x25519.utils.randomSecretKey();
  return { publicKey: x25519.getPublicKey(privateKey), privateKey };
}

const isZero = (b: Uint8Array): boolean => b.every((x) => x === 0);

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

/** ECDH + HKDF into an AES key. Throws `fail()` on low-order points or all-zero secrets. */
async function deriveSealKey(
  priv: Uint8Array,
  pub: Uint8Array,
  ephPub: Uint8Array,
  recipientPub: Uint8Array,
  fail: () => Error,
): Promise<Uint8Array> {
  let shared: Uint8Array;
  try {
    shared = x25519.getSharedSecret(priv, pub);
  } catch {
    throw fail();
  }
  if (isZero(shared)) throw fail();
  return hkdf(shared, SEAL_INFO, KEY_BYTES, concat(ephPub, recipientPub));
}

/** Internal: deterministic sealing for test vectors only. Not exported from index. */
export async function sealWithEphemeral(
  ephPriv: Uint8Array,
  iv: Uint8Array,
  recipientPub: Uint8Array,
  plaintext: Uint8Array,
  aad: Uint8Array,
): Promise<SealedString> {
  const ephPub = x25519.getPublicKey(ephPriv);
  const key = await deriveSealKey(
    ephPriv,
    recipientPub,
    ephPub,
    recipientPub,
    () => new EncodingError("Invalid recipient public key"),
  );
  const enc = await encryptWithIv(key, iv, plaintext, aad);
  const ct = enc.split(".")[2]!;
  return `s1.${toB64url(ephPub)}.${toB64url(iv)}.${ct}` as SealedString;
}

/**
 * False for a public key nothing can be sealed to (a low-order point, or no key at all). Its owner can sign such a key like any
 * other, and then every key change of their team failed on it (security review 2026-12-26, tenth round).
 */
export function canSealTo(publicKey: Uint8Array): boolean {
  try {
    // The multiplication clears the low-order part, whatever the private key: which one doesn't matter.
    return !isZero(x25519.getSharedSecret(new Uint8Array(KEY_BYTES).fill(1), publicKey));
  } catch {
    return false;
  }
}

export function seal(recipientPub: Uint8Array, plaintext: Uint8Array, aad: Uint8Array): Promise<SealedString> {
  return sealWithEphemeral(x25519.utils.randomSecretKey(), randomBytes(IV_BYTES), recipientPub, plaintext, aad);
}

export async function openSealed(keys: KeyPair, sealed: string, aad: Uint8Array): Promise<Uint8Array> {
  try {
    const parts = sealed.split(".");
    if (parts.length !== 4 || parts[0] !== "s1") throw new DecryptError("Malformed sealed string");
    const ephPub = fromB64url(parts[1]!);
    const iv = fromB64url(parts[2]!);
    if (ephPub.length !== KEY_BYTES || iv.length !== IV_BYTES) throw new DecryptError("Malformed sealed string");
    const key = await deriveSealKey(keys.privateKey, ephPub, ephPub, keys.publicKey, () => new DecryptError());
    return await decrypt(key, `v1.${parts[2]!}.${parts[3]!}`, aad);
  } catch (e) {
    throw e instanceof DecryptError ? e : new DecryptError();
  }
}

/** First 16 bytes of SHA-256(publicKey) as 8 space-separated groups of 4 lowercase hex chars. */
export async function fingerprint(publicKey: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", new Uint8Array(publicKey)));
  const hexStr = [...digest.subarray(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return hexStr.match(/.{4}/g)!.join(" ");
}
