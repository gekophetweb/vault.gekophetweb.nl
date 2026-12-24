import { utf8 } from "./crypto/encoding.js";

const LABEL = "vault/safety/v3/half";
/** A half tied to a team's member list (`SafetyParty.list`). */
const LIST_LABEL = "vault/safety/v4/half-at-list";
/**
 * The same for someone the list already holds (`list.hash`): never the digits of a confirmation, also at the same number.
 * v5 held the list's number only, which a removed admin could reach with lists of their own (security review
 * 2026-12-24, sixth round).
 */
const MEMBER_LIST_LABEL = "vault/safety/v6/half-at-member-list";
const GROUPS = 12;
const HALF = GROUPS / 2;
/** PBKDF2 rounds per half: each key a server tries costs this much, on top of matching the digits. */
export const SAFETY_ROUNDS = 100_000;
/** v4: one half only (the shower's own); v3 held the whole number, so a device's own QR passed its own check. */
const QR_PREFIX = "vault-safety:4:";

const compareBytes = (a: Uint8Array, b: Uint8Array): number => {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i]! < b[i]! ? -1 : 1;
  return a.length - b.length;
};

/**
 * One side of a safety number: whose signing key it is, and the key. `list`: the newest member list of the team that
 * person's device holds, which their half then also vouches for: a device that was told another one computes other
 * digits, so what the two people read to each other also says how new the team's list is. `hash` (`rosterHash`): the check
 * is with someone already in that list, not with someone being confirmed, and is tied to that very list.
 */
export type SafetyParty = { userId: string; key: Uint8Array; list?: { teamId: string; seq: number; hash?: string } };

const owner = (p: SafetyParty) => p.userId.toLowerCase();

/**
 * Six groups of 5 digits from one person's key alone: PBKDF2-SHA256 of the key, salted with the label and that
 * person's user id, so keys tried against one user are no use against another (no table for everyone at once). With
 * `list` the salt holds the team, the list's number and its hash (when given) too.
 */
async function half(p: SafetyParty): Promise<string[]> {
  const at = p.list && `${owner(p)}\n${p.list.teamId.toLowerCase()}\n${p.list.seq}`;
  const salt = !p.list ? `${LABEL}\n${owner(p)}` : p.list.hash === undefined ? `${LIST_LABEL}\n${at}` : `${MEMBER_LIST_LABEL}\n${at}\n${p.list.hash}`;
  const base = await globalThis.crypto.subtle.importKey("raw", new Uint8Array(p.key), "PBKDF2", false, ["deriveBits"]);
  const bits = await globalThis.crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: new Uint8Array(utf8(salt)), iterations: SAFETY_ROUNDS },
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

/** 0 when `a`'s half comes first in the number of `a` and `b` (by user id, then key bytes), else 1. */
export function halfIndex(a: SafetyParty, b: SafetyParty): 0 | 1 {
  const x = owner(a);
  const y = owner(b);
  if (x !== y) return x < y ? 0 : 1;
  return compareBytes(a.key, b.key) <= 0 ? 0 : 1;
}

/**
 * The safety number two people compare out of band (design §5.4): 12 groups of 5 digits, the same whichever
 * order the parties are given in. Each person's key makes one half on its own (groups 0–5 for the lower user id,
 * 6–11 for the other), stretched (SAFETY_ROUNDS) and salted with that person's user id. A device checks only the
 * other person's half (`pickGroups` with `from`): its own half is computed from its own key and can't be wrong
 * there, so every group typed counts against the one key a server could have swapped. Async: PBKDF2 is WebCrypto.
 */
export async function safetyNumber(a: SafetyParty, b: SafetyParty): Promise<string[]> {
  const [first, second] = halfIndex(a, b) === 0 ? [a, b] : [b, a];
  const [x, y] = await Promise.all([half(first), half(second)]);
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
 * `n` distinct group indexes (0–11) to ask the user for. With `from` (0 or 1, see `halfIndex`): all from that half,
 * the other person's, so at most 6. Without: as many from each half as can be (the odd one from a random half).
 * `random` returns a float in [0, 1). Throws RangeError for an `n` out of range.
 */
export function pickGroups(random: () => number, n = 2, from?: 0 | 1): number[] {
  const most = from === undefined ? GROUPS : HALF;
  if (!Number.isInteger(n) || n < 1 || n > most) throw new RangeError(`pickGroups: n must be 1..${most}`);
  const idx = (m: number) => Math.min(m - 1, Math.max(0, Math.floor(random() * m)));
  // A partial Fisher-Yates shuffle within a half: each pick is uniform over its indexes not picked yet.
  const pick = (start: number, k: number): number[] => {
    const pool = Array.from({ length: HALF }, (_, i) => start + i);
    for (let i = 0; i < k; i++) {
      const j = i + idx(HALF - i);
      [pool[i], pool[j]] = [pool[j]!, pool[i]!];
    }
    return pool.slice(0, k);
  };
  if (from !== undefined) return pick(from * HALF, n);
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

/**
 * The QR a device shows: only the half `half` of the number (0 or 1, see `halfIndex`), which is the device's own,
 * the half its user reads out. Never the whole number: scanned with any reader it would show the other person's half,
 * the groups this device asks its user to type, next to its own; and a device's own QR (or one from its user's other
 * device) would pass its own check.
 */
export const safetyQrPayload = (number: readonly string[], half: 0 | 1): string =>
  QR_PREFIX + number.slice(half * HALF, half * HALF + HALF).join("");

/** Whether `payload` is the QR of half `half` of the number: the other person's half, as their device shows it. */
export const checkQrPayload = (number: readonly string[], half: 0 | 1, payload: string): boolean =>
  constantTimeEqual(utf8(safetyQrPayload(number, half)), utf8(payload));
