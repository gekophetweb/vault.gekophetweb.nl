import { utf8 } from "./encoding.js";

const buf = (b: Uint8Array): Uint8Array<ArrayBuffer> => new Uint8Array(b);

export const HKDF_INFO = {
  auth: "vault-auth-v1",
  wrap: "vault-wrap-v1",
  recovery: "vault-recovery-v1",
  recoveryAuth: "vault-recovery-auth-v1",
} as const;

/** HKDF-SHA256; the salt defaults to empty. */
export async function hkdf(
  ikm: Uint8Array,
  info: string,
  length = 32,
  salt: Uint8Array = new Uint8Array(0),
): Promise<Uint8Array> {
  const key = await globalThis.crypto.subtle.importKey("raw", buf(ikm), "HKDF", false, ["deriveBits"]);
  const bits = await globalThis.crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: buf(salt), info: buf(utf8(info)) },
    key,
    length * 8,
  );
  return new Uint8Array(bits);
}
