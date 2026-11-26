import { VaultError } from "../errors.js";
import { randomInt } from "./random.js";

export class GeneratorOptionsError extends VaultError {
  constructor(message: string) {
    super("generator_options", message);
    this.name = "GeneratorOptionsError";
  }
}

export type PasswordOptions = {
  length: number;
  upper: boolean;
  lower: boolean;
  digits: boolean;
  symbols: boolean;
  avoidAmbiguous: boolean;
  minPerSet: number;
};

export const DEFAULT_PASSWORD_OPTIONS: Readonly<PasswordOptions> = Object.freeze({
  length: 20,
  upper: true,
  lower: true,
  digits: true,
  symbols: true,
  avoidAmbiguous: false,
  minPerSet: 1,
});

const UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const LOWER = "abcdefghijklmnopqrstuvwxyz";
const DIGITS = "0123456789";
export const SYMBOLS = "!@#$%^&*()-_=+[]{};:,.?/~";
const AMBIGUOUS = new Set("0O1lI");

function resolve(opts: Partial<PasswordOptions>): { o: PasswordOptions; sets: string[][] } {
  const o: PasswordOptions = { ...DEFAULT_PASSWORD_OPTIONS, ...opts };
  if (!Number.isInteger(o.length) || o.length < 8 || o.length > 128) {
    throw new GeneratorOptionsError("length must be an integer between 8 and 128");
  }
  if (!Number.isInteger(o.minPerSet) || o.minPerSet < 0) {
    throw new GeneratorOptionsError("minPerSet must be a non-negative integer");
  }
  const candidates = [
    [o.upper, UPPER],
    [o.lower, LOWER],
    [o.digits, DIGITS],
    [o.symbols, SYMBOLS],
  ] as const;
  const sets: string[][] = [];
  for (const [enabled, chars] of candidates) {
    if (!enabled) continue;
    const set = [...chars].filter((c) => !(o.avoidAmbiguous && AMBIGUOUS.has(c)));
    sets.push(set);
  }
  if (sets.length === 0) throw new GeneratorOptionsError("at least one character set must be enabled");
  if (o.minPerSet * sets.length > o.length) {
    throw new GeneratorOptionsError("minPerSet times the number of enabled sets exceeds length");
  }
  return { o, sets };
}

/**
 * Entropy in bits of a generated password: length x log2(pool size after avoidAmbiguous).
 * A close upper bound (the minPerSet guarantee removes a little entropy).
 */
export function passwordEntropy(opts: Partial<PasswordOptions> = {}): number {
  const { o, sets } = resolve(opts);
  return o.length * Math.log2(sets.reduce((n, s) => n + s.length, 0));
}

export function generatePassword(opts: Partial<PasswordOptions> = {}): string {
  const { o, sets } = resolve(opts);

  const pick = (set: readonly string[]): string => set[randomInt(set.length)]!;
  const out: string[] = [];
  for (const set of sets) for (let i = 0; i < o.minPerSet; i++) out.push(pick(set));
  const all = sets.flat();
  while (out.length < o.length) out.push(pick(all));

  for (let i = out.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out.join("");
}
