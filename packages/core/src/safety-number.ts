import { utf8 } from "./crypto/encoding.js";
import { hkdf } from "./crypto/hkdf.js";

const LABEL = "vault/safety/v1";
const DIGITS_INFO = "vault/safety/v1/digits";
const GROUPS = 12;
const QR_PREFIX = "vault-safety:1:";

const compareBytes = (a: Uint8Array, b: Uint8Array): number => {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i]! < b[i]! ? -1 : 1;
  return a.length - b.length;
};

/**
 * The safety number two people compare out of band (design §5.4): 12 groups of 5 digits derived from
 * both public keys, the same whichever order they are given in. Async because HKDF is WebCrypto.
 */
export async function safetyNumber(a: Uint8Array, b: Uint8Array): Promise<string[]> {
  const [lo, hi] = compareBytes(a, b) <= 0 ? [a, b] : [b, a];
  const label = utf8(LABEL);
  const input = new Uint8Array(label.length + lo.length + hi.length);
  input.set(label, 0);
  input.set(lo, label.length);
  input.set(hi, label.length + lo.length);
  const ikm = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", input));
  const bytes = await hkdf(ikm, DIGITS_INFO, GROUPS * 5);
  const out: string[] = [];
  for (let i = 0; i < GROUPS; i++) {
    let n = 0n;
    for (let j = 0; j < 5; j++) n = (n << 8n) | BigInt(bytes[5 * i + j]!);
    out.push((n % 100000n).toString().padStart(5, "0"));
  }
  return out;
}

/** A random float in [0, 1) from the platform CSPRNG, for `pickGroups`. */
export function cryptoRandom(): number {
  const w = new Uint32Array(2);
  globalThis.crypto.getRandomValues(w);
  // 53 random bits: exactly representable, uniform in [0, 1).
  return ((w[0]! >>> 5) * 67108864 + (w[1]! >>> 6)) / 9007199254740992;
}

/** Two distinct group indexes (0–11) to ask the user for. `random` returns a float in [0, 1). */
export function pickGroups(random: () => number): [number, number] {
  const idx = (n: number) => Math.min(n - 1, Math.max(0, Math.floor(random() * n)));
  const first = idx(GROUPS);
  const rest = idx(GROUPS - 1);
  return [first, rest >= first ? rest + 1 : rest];
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

const strip = (s: string): Uint8Array => utf8(s.replace(/\s+/g, ""));

/** Whether the two typed groups match the picked groups of the number (whitespace ignored). */
export function checkGroups(number: string[], picked: [number, number], typed: [string, string]): boolean {
  let ok = true;
  for (let i = 0; i < 2; i++) {
    const expected = number[picked[i]!];
    if (expected === undefined) return false;
    ok = constantTimeEqual(strip(expected), strip(typed[i]!)) && ok;
  }
  return ok;
}

export const safetyQrPayload = (number: string[]): string => QR_PREFIX + number.join("");

export const checkQrPayload = (number: string[], payload: string): boolean =>
  constantTimeEqual(utf8(safetyQrPayload(number)), utf8(payload));
