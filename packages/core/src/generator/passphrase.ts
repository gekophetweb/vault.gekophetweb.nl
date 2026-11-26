import { EFF_LARGE_WORDLIST } from "./eff-large-wordlist.js";
import { GeneratorOptionsError } from "./password.js";
import { randomInt } from "./random.js";

export type PassphraseOptions = {
  words: number;
  separator: string;
  capitalize: boolean;
  includeNumber: boolean;
};

const DEFAULT_PASSPHRASE_OPTIONS: Readonly<PassphraseOptions> = Object.freeze({
  words: 5,
  separator: "-",
  capitalize: false,
  includeNumber: false,
});

function resolve(opts: Partial<PassphraseOptions>): PassphraseOptions {
  const o: PassphraseOptions = { ...DEFAULT_PASSPHRASE_OPTIONS, ...opts };
  if (!Number.isInteger(o.words) || o.words < 3 || o.words > 10) {
    throw new GeneratorOptionsError("words must be an integer between 3 and 10");
  }
  return o;
}

/**
 * Entropy in bits of a generated passphrase: words x log2(7776), plus log2(10 x words)
 * (which word gets the digit, and which digit) when includeNumber is set.
 */
export function passphraseEntropy(opts: Partial<PassphraseOptions> = {}): number {
  const o = resolve(opts);
  return o.words * Math.log2(EFF_LARGE_WORDLIST.length) + (o.includeNumber ? Math.log2(10 * o.words) : 0);
}

/**
 * Note: 4 EFF words contain "-", so with the default separator the output must not
 * be re-split on the separator to recover the words.
 */
export function generatePassphrase(opts: Partial<PassphraseOptions> = {}): string {
  const o = resolve(opts);
  const words: string[] = [];
  for (let i = 0; i < o.words; i++) {
    const w = EFF_LARGE_WORDLIST[randomInt(EFF_LARGE_WORDLIST.length)]!;
    words.push(o.capitalize ? w.charAt(0).toUpperCase() + w.slice(1) : w);
  }
  if (o.includeNumber) {
    words[randomInt(words.length)] += String(randomInt(10));
  }
  return words.join(o.separator);
}
