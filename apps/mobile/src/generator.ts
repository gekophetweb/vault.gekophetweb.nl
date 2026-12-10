import { generatePassphrase, generatePassword, passphraseEntropy, passwordEntropy } from "@vault/core";
import type { GeneratorSettings } from "./platform/settings";

export type Generated = { value: string; bits: number; error: string | null };

/** A password or passphrase for `s`; options that cannot make one give an empty value and the reason. */
export function generate(s: GeneratorSettings): Generated {
  try {
    return s.mode === "password"
      ? { value: generatePassword(s.password), bits: passwordEntropy(s.password), error: null }
      : { value: generatePassphrase(s.passphrase), bits: passphraseEntropy(s.passphrase), error: null };
  } catch (e) {
    return { value: "", bits: 0, error: e instanceof Error ? e.message : "Can't generate with these options" };
  }
}

type Range = { min: number; max: number };

// The same ranges as the extension's Generator (and @vault/core's own checks).
export const LIMITS = {
  length: { min: 8, max: 128 },
  minPerSet: { min: 0, max: 10 },
  words: { min: 3, max: 10 },
} as const satisfies Record<string, Range>;

export const SEPARATORS: readonly { value: string; label: string }[] = [
  { value: "-", label: "hyphen -" },
  { value: " ", label: "space" },
  { value: ".", label: "period ." },
  { value: "_", label: "underscore _" },
  { value: "", label: "none" },
];

/** `n` rounded and held inside `range`; not a number gives the minimum. */
export function clampTo(n: number, range: Range): number {
  if (!Number.isFinite(n)) return range.min;
  return Math.max(range.min, Math.min(range.max, Math.round(n)));
}

export function withPassword(s: GeneratorSettings, patch: Partial<GeneratorSettings["password"]>): GeneratorSettings {
  return { ...s, password: { ...s.password, ...patch } };
}

export function withPassphrase(s: GeneratorSettings, patch: Partial<GeneratorSettings["passphrase"]>): GeneratorSettings {
  return { ...s, passphrase: { ...s.passphrase, ...patch } };
}
