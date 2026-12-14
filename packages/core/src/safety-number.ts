import { utf8 } from "./crypto/encoding.js";

const LABEL = "vault/safety/v2/half";
const GROUPS = 12;
const HALF = GROUPS / 2;
/** PBKDF2 rounds per half: each key a server tries costs this much, on top of matching the digits. */
export const SAFETY_ROUNDS = 100_000;
const QR_PREFIX = "vault-safety:2:";

const compareBytes = (a: Uint8Array, b: Uint8Array): number => {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i]! < b[i]! ? -1 : 1;
  return a.length - b.length;
};

/** Six groups of 5 digits from one public key alone: PBKDF2-SHA256 of the key, salted with the label. */
async function half(key: Uint8Array): Promise<string[]> {
  const base = await globalThis.crypto.subtle.importKey("raw", new Uint8Array(key), "PBKDF2", false, ["deriveBits"]);
  const bits = await globalThis.crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: new Uint8Array(utf8(LABEL)), iterations: SAFETY_ROUNDS },
    base,
    HALF * 5 * 8,
  );
  const bytes = new Uint8Array(bits);
  const out: string[] = [];
  for (let i = 0; i < HALF; i++) {
    let n = 0n;
    for (let j = 0; j < 5; j++) n = (n << 8n) | BigInt(bytes[5 * i + j]!);
    out.push((n % 100000n).toString().padStart(5, "0"));
  }
  return out;
}

/**
 * The safety number two people compare out of band (design §5.4): 12 groups of 5 digits, the same whichever
 * order the keys are given in. Groups 0–5 come from one key alone and 6–11 from the other (the lower key first,
 * by bytes), so a server that swaps both keys must find, for each, a key of its own whose half matches the real
 * one: two searches against fixed digits, not one collision between two numbers it controls. Each half is
 * stretched (SAFETY_ROUNDS), so every key tried costs that much more. Async because PBKDF2 is WebCrypto.
 */
export async function safetyNumber(a: Uint8Array, b: Uint8Array): Promise<string[]> {
  const [lo, hi] = compareBytes(a, b) <= 0 ? [a, b] : [b, a];
  const [x, y] = await Promise.all([half(lo), half(hi)]);
  return [...x, ...y];
}

/** A random float in [0, 1) from the platform CSPRNG, for `pickGroups`. */
export function cryptoRandom(): number {
  const w = new Uint32Array(2);
  globalThis.crypto.getRandomValues(w);
  // 53 random bits: exactly representable, uniform in [0, 1).
  return ((w[0]! >>> 5) * 67108864 + (w[1]! >>> 6)) / 9007199254740992;
}

/**
 * `n` distinct group indexes (0–11) to ask the user for, two by default: as many from each key's half as can be
 * (the odd one from a random half), so each key is checked. `random` returns a float in [0, 1). Throws RangeError
 * unless `n` is an integer from 1 to 12.
 */
export function pickGroups(random: () => number, n = 2): number[] {
  if (!Number.isInteger(n) || n < 1 || n > GROUPS) throw new RangeError("pickGroups: n must be 1..12");
  const idx = (m: number) => Math.min(m - 1, Math.max(0, Math.floor(random() * m)));
  // A partial Fisher-Yates shuffle within a half: each pick is uniform over its indexes not picked yet.
  const pick = (from: number, k: number): number[] => {
    const pool = Array.from({ length: HALF }, (_, i) => from + i);
    for (let i = 0; i < k; i++) {
      const j = i + idx(HALF - i);
      [pool[i], pool[j]] = [pool[j]!, pool[i]!];
    }
    return pool.slice(0, k);
  };
  const first = Math.floor(n / 2) + (n % 2 === 1 && idx(2) === 1 ? 1 : 0);
  return [...pick(0, first), ...pick(HALF, n - first)];
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

const strip = (s: string): Uint8Array => utf8(s.replace(/\s+/g, ""));

/**
 * Whether the typed groups match the picked groups of the number, in order (whitespace ignored). False for
 * no picks, a repeated pick, or a different number of typed groups than picks.
 */
export function checkGroups(number: readonly string[], picked: readonly number[], typed: readonly string[]): boolean {
  if (picked.length === 0 || picked.length !== typed.length || new Set(picked).size !== picked.length) return false;
  let ok = true;
  for (let i = 0; i < picked.length; i++) {
    const expected = number[picked[i]!];
    if (expected === undefined) return false;
    ok = constantTimeEqual(strip(expected), strip(typed[i]!)) && ok;
  }
  return ok;
}

export const safetyQrPayload = (number: string[]): string => QR_PREFIX + number.join("");

export const checkQrPayload = (number: string[], payload: string): boolean =>
  constantTimeEqual(utf8(safetyQrPayload(number)), utf8(payload));
