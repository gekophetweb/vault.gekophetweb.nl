import { fromB64url, toB64url } from "./encoding.js";
import { VaultError } from "../errors.js";
import { DecryptError } from "./errors.js";

export type EncString = `v1.${string}.${string}`;

const IV_BYTES = 12;
const KEY_BYTES = 32;

export function randomBytes(n: number): Uint8Array {
  const out = new Uint8Array(n);
  // getRandomValues is limited to 65536 bytes per call.
  for (let i = 0; i < n; i += 65536) {
    globalThis.crypto.getRandomValues(out.subarray(i, Math.min(n, i + 65536)));
  }
  return out;
}

export function generateKey(): Uint8Array {
  return randomBytes(KEY_BYTES);
}

// Copy into a plain-ArrayBuffer-backed view, as WebCrypto's BufferSource type requires.
const buf = (b: Uint8Array): Uint8Array<ArrayBuffer> => new Uint8Array(b);

function params(iv: Uint8Array, aad?: Uint8Array): AesGcmParams {
  return aad
    ? { name: "AES-GCM", iv: buf(iv), additionalData: buf(aad) }
    : { name: "AES-GCM", iv: buf(iv) };
}

function assertKey(key: Uint8Array): void {
  if (key.length !== KEY_BYTES) throw new VaultError("key_length", "AES-256-GCM requires a 32-byte key");
}

/**
 * Throws for a key that was wiped (all zeros). Locking zeroes the keys in memory, also under work that is still
 * running: what that then encrypted or sealed would be open to anyone.
 */
export function assertNotWiped(key: Uint8Array): void {
  if (key.every((b) => b === 0)) throw new VaultError("key_wiped", "The vault was locked before this was done");
}

/** Internal: deterministic encryption for test vectors only. Not exported from index. */
export async function encryptWithIv(
  key: Uint8Array,
  iv: Uint8Array,
  plaintext: Uint8Array,
  aad?: Uint8Array,
): Promise<EncString> {
  assertKey(key);
  assertNotWiped(key);
  const k = await globalThis.crypto.subtle.importKey("raw", buf(key), "AES-GCM", false, ["encrypt"]);
  const ct = new Uint8Array(await globalThis.crypto.subtle.encrypt(params(iv, aad), k, buf(plaintext)));
  return `v1.${toB64url(iv)}.${toB64url(ct)}`;
}

export function encrypt(key: Uint8Array, plaintext: Uint8Array, aad?: Uint8Array): Promise<EncString> {
  return encryptWithIv(key, randomBytes(IV_BYTES), plaintext, aad);
}

export async function decrypt(key: Uint8Array, enc: string, aad?: Uint8Array): Promise<Uint8Array> {
  try {
    if (key.length !== KEY_BYTES) throw new DecryptError("Invalid key length");
    const parts = enc.split(".");
    if (parts.length !== 3 || parts[0] !== "v1") throw new DecryptError("Malformed EncString");
    const iv = fromB64url(parts[1]!);
    const ct = fromB64url(parts[2]!);
    if (iv.length !== IV_BYTES) throw new DecryptError("Malformed EncString");
    const k = await globalThis.crypto.subtle.importKey("raw", buf(key), "AES-GCM", false, ["decrypt"]);
    return new Uint8Array(await globalThis.crypto.subtle.decrypt(params(iv, aad), k, buf(ct)));
  } catch (e) {
    throw e instanceof DecryptError ? e : new DecryptError();
  }
}

export async function wrapKey(wrappingKey: Uint8Array, key: Uint8Array, aad: Uint8Array): Promise<EncString> {
  assertNotWiped(key);
  return encrypt(wrappingKey, key, aad);
}

export function unwrapKey(wrappingKey: Uint8Array, enc: string, aad: Uint8Array): Promise<Uint8Array> {
  return decrypt(wrappingKey, enc, aad);
}
