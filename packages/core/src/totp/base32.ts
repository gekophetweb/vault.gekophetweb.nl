import { VaultError } from "../errors.js";

export class TotpSecretError extends VaultError {
  constructor(message: string) {
    super("totp_secret", message);
    this.name = "TotpSecretError";
  }
}

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** Strips whitespace, `-` and `=`, uppercases, and validates A-Z/2-7. */
export function normalizeBase32(input: string): string {
  const s = input.replace(/[\s\-=]/g, "").toUpperCase();
  if (s.length === 0) throw new TotpSecretError("TOTP secret is empty");
  if (!/^[A-Z2-7]+$/.test(s)) throw new TotpSecretError("TOTP secret is not valid Base32");
  // A single Base32 character carries only 5 bits: it decodes to zero bytes.
  if (s.length * 5 < 8) throw new TotpSecretError("TOTP secret is too short");
  return s;
}

/** Decodes normalized Base32 (A-Z, 2-7). Trailing bits are ignored. */
export function base32Decode(s: string): Uint8Array {
  const out: number[] = [];
  let bits = 0;
  let value = 0;
  for (const ch of s) {
    const idx = ALPHABET.indexOf(ch);
    if (idx < 0) throw new TotpSecretError("TOTP secret is not valid Base32");
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((value >> bits) & 0xff);
      value &= (1 << bits) - 1;
    }
  }
  return Uint8Array.from(out);
}

/** Encodes bytes as unpadded Base32. */
export function base32Encode(b: Uint8Array): string {
  let out = "";
  let bits = 0;
  let value = 0;
  for (const byte of b) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += ALPHABET[(value >> bits) & 31];
    }
    value &= (1 << bits) - 1;
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}
