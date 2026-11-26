import { base32Decode, TotpSecretError } from "./base32.js";
import type { TotpConfig } from "./schema.js";

type Algorithm = TotpConfig["algorithm"];

export async function hotp(
  key: Uint8Array,
  counter: bigint,
  algorithm: Algorithm,
  digits: number,
): Promise<string> {
  const msg = new Uint8Array(8);
  const view = new DataView(msg.buffer);
  view.setUint32(0, Number((counter >> 32n) & 0xffffffffn), false);
  view.setUint32(4, Number(counter & 0xffffffffn), false);
  let h: Uint8Array;
  try {
    const k = await globalThis.crypto.subtle.importKey(
      "raw",
      key as BufferSource,
      { name: "HMAC", hash: algorithm.replace("SHA", "SHA-") },
      false,
      ["sign"],
    );
    h = new Uint8Array(await globalThis.crypto.subtle.sign("HMAC", k, msg));
  } catch {
    throw new TotpSecretError("Invalid TOTP key");
  }
  const off = h[h.length - 1]! & 0x0f;
  const bin =
    ((h[off]! & 0x7f) << 24) | (h[off + 1]! << 16) | (h[off + 2]! << 8) | h[off + 3]!;
  return String(bin % 10 ** digits).padStart(digits, "0");
}

export async function generateTotp(cfg: TotpConfig, nowMs: number): Promise<string> {
  const counter = BigInt(Math.floor(nowMs / 1000 / cfg.period));
  return hotp(base32Decode(cfg.secret), counter, cfg.algorithm, cfg.digits);
}

export function secondsRemaining(cfg: TotpConfig, nowMs: number): number {
  const s = Math.floor(nowMs / 1000);
  return cfg.period - (s % cfg.period);
}
