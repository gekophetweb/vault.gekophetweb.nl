import { COMMON_ROWS, COMMON_WORDS } from "./common.js";
import { SYMBOLS } from "./password.js";

export type StrengthLabel = "weak" | "fair" | "strong" | "very strong";

const SYMBOL_SET = new Set(SYMBOLS);
const labelOf = (bits: number): StrengthLabel => (bits < 40 ? "weak" : bits < 60 ? "fair" : bits < 80 ? "strong" : "very strong");

/** What a common word, a piece of a row or a year adds: about its place in a list of them. */
const WORD_BITS = 9;
const ROW_BITS = 8;
const YEAR_BITS = 7;
/** Capitals, and digits or symbols for letters: each is a rule that guessing tries for every word. */
const VARIANT_BITS = 2;
const LONGEST_WORD = Math.max(...[...COMMON_WORDS].map((w) => w.length));
const LOOKALIKE: Readonly<Record<string, string>> = { "0": "o", "1": "i", "3": "e", "4": "a", "5": "s", "7": "t", "@": "a", $: "s", "!": "i" };
/** Only this much is looked at for patterns, which takes longer the longer it is. Random characters reach the top well before it. */
const LOOKED_AT = 100;

/** The fewest bits `pw` can be put together with, from common pieces, repeats, and characters of `perChar` bits. */
function fewestBits(chars: string[], perChar: number): number {
  const lower = chars.map((c) => c.toLowerCase());
  const plain = lower.map((c) => LOOKALIKE[c] ?? c);
  const known = new Map<string, number>();

  /** For the characters from `from` up to `to`. */
  const best = (from: number, to: number): number => {
    const key = chars.slice(from, to).join("");
    const had = known.get(key);
    if (had !== undefined) return had;
    const bits = Array<number>(to - from + 1).fill(Infinity);
    bits[0] = 0;
    for (let i = from; i < to; i++) {
      const here = bits[i - from]!;
      const reach = (end: number, cost: number) => {
        if (end <= to && here + cost < bits[end - from]!) bits[end - from] = here + cost;
      };
      reach(i + 1, perChar);
      if (/^(19|20)\d\d$/.test(lower.slice(i, i + 4).join(""))) reach(i + 4, YEAR_BITS);
      for (let end = i + 3; end <= Math.min(to, i + LONGEST_WORD); end++) {
        const asIs = lower.slice(i, end).join("");
        const asTyped = COMMON_WORDS.has(asIs);
        if (asTyped || COMMON_WORDS.has(plain.slice(i, end).join(""))) reach(end, WORD_BITS + (asTyped && chars.slice(i, end).join("") === asIs ? 0 : VARIANT_BITS));
      }
      for (let end = i + 4; end <= to; end++) {
        const piece = lower.slice(i, end).join("");
        if (!COMMON_ROWS.some((r) => r.includes(piece))) break;
        reach(end, ROW_BITS);
      }
      // The same piece again and again: once, and how often. Not also two of them as one piece.
      const periods: number[] = [];
      for (let n = 1; i + 2 * n <= to; n++) {
        if (periods.some((p) => n % p === 0)) continue;
        let end = i + n;
        while (end < to && lower[end] === lower[end - n]) end++;
        const times = Math.floor((end - i) / n);
        if (times < 2 || times * n < 3) continue;
        periods.push(n);
        const once = best(i, i + n);
        for (let k = 2; k <= times; k++) if (k * n >= 3) reach(i + k * n, once + Math.log2(k) + 1);
      }
    }
    known.set(key, bits[to - from]!);
    return bits[to - from]!;
  };
  return best(0, chars.length);
}

/**
 * Estimates the strength of a password a person typed: by the kinds of characters in it, and less for what guessing starts
 * with (common words, rows of the keyboard, repeats, years). `common`: it would get a better label without that.
 * For typed input; use passwordEntropy/passphraseEntropy for generated values.
 */
export function estimateStrength(pw: string): { bits: number; label: StrengthLabel; common: boolean } {
  const chars = [...pw];
  if (chars.length === 0) return { bits: 0, label: "weak", common: false };
  let lower = false;
  let upper = false;
  let digit = false;
  let symbol = false;
  let other = false;
  for (const c of chars) {
    if (c >= "a" && c <= "z") lower = true;
    else if (c >= "A" && c <= "Z") upper = true;
    else if (c >= "0" && c <= "9") digit = true;
    else if (SYMBOL_SET.has(c)) symbol = true;
    else other = true;
  }
  const pool = (lower ? 26 : 0) + (upper ? 26 : 0) + (digit ? 10 : 0) + (symbol ? 25 : 0) + (other ? 33 : 0);
  const perChar = Math.log2(pool);
  const bits = Math.min(chars.length * perChar, fewestBits(chars.slice(0, LOOKED_AT), perChar));
  const label = labelOf(bits);
  return { bits, label, common: label !== labelOf(chars.length * perChar) };
}
