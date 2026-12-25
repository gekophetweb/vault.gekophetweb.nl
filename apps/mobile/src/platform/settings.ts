import type { RegionsInfo } from "@vault/api-client";
import { DEFAULT_PASSWORD_OPTIONS, type PassphraseOptions, type PasswordOptions } from "@vault/core";
import type { Fs } from "./fs";

export const DEFAULT_SERVER = "https://vault.gekophetweb.nl";

export type AutoLockChoice = "immediately" | 1 | 5 | 15 | 60 | "never";
export const AUTO_LOCK_CHOICES: readonly AutoLockChoice[] = ["immediately", 1, 5, 15, 60, "never"];

/** Light or dark, or as the phone is set. */
export type AppearanceChoice = "system" | "light" | "dark";
export const APPEARANCE_CHOICES: readonly AppearanceChoice[] = ["system", "light", "dark"];

/** "all", "personal" or a team id. */
export type VaultChoice = "all" | "personal" | (string & {});

// Copied from apps/extension/src/storage/stores.ts (the apps share no code outside packages/*).
export type GeneratorSettings = {
  mode: "password" | "passphrase";
  password: PasswordOptions;
  passphrase: PassphraseOptions;
};

export const DEFAULT_GENERATOR_SETTINGS: GeneratorSettings = {
  mode: "password",
  password: { ...DEFAULT_PASSWORD_OPTIONS },
  passphrase: { words: 5, separator: "-", capitalize: false, includeNumber: false },
};

/** Biometric unlock preferences (Task 6): on or off, when the master password was last used, offered yet. */
export type BiometricPrefs = { enabled: boolean; lastPasswordUnlockAt: number | null; offered: boolean };

export type SettingsValues = {
  server: string;
  /** The signed-in (or last signed-in, locked) user; null when signed out. */
  userId: string | null;
  autoLock: AutoLockChoice;
  vaultChoice: VaultChoice;
  appearance: AppearanceChoice;
  generator: GeneratorSettings;
  biometric: BiometricPrefs;
  /** The last region list fetched, with the server it came from. */
  regions: { server: string; info: RegionsInfo } | null;
};

export const DEFAULT_SETTINGS: SettingsValues = {
  server: DEFAULT_SERVER,
  userId: null,
  autoLock: 5,
  vaultChoice: "all",
  appearance: "system",
  generator: DEFAULT_GENERATOR_SETTINGS,
  biometric: { enabled: false, lastPasswordUnlockAt: null, offered: false },
  regions: null,
};

/** Non-secret app settings. Never a key, password or token. */
export interface Settings {
  get(): Promise<SettingsValues>;
  update(patch: Partial<SettingsValues>): Promise<void>;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => v !== null && typeof v === "object" && !Array.isArray(v);
// JSON round trip: the values are plain JSON, and Hermes need not have structuredClone.
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/** `defaults` with each field of `raw` that has the same type as the default's. */
function sameTypes<T extends object>(defaults: T, raw: unknown): T {
  const out = { ...defaults } as Record<string, unknown>;
  if (isObj(raw)) {
    for (const [k, d] of Object.entries(defaults)) {
      if (typeof raw[k] === typeof d && (typeof d !== "number" || Number.isFinite(raw[k]))) out[k] = raw[k];
    }
  }
  return out as T;
}

const isRegion = (r: unknown): boolean =>
  isObj(r) && typeof r["id"] === "string" && typeof r["name"] === "string" && typeof r["origin"] === "string";

function regionsOf(raw: unknown): { server: string; info: RegionsInfo } | null {
  if (!isObj(raw) || typeof raw["server"] !== "string" || !isObj(raw["info"])) return null;
  const info = raw["info"];
  if (typeof info["current"] !== "string" || !Array.isArray(info["regions"]) || !info["regions"].every(isRegion)) return null;
  return { server: raw["server"], info: info as RegionsInfo };
}

/** Every field checked on its own: a bad one falls back to its default, the rest are kept. */
function sanitize(raw: unknown): SettingsValues {
  const v = isObj(raw) ? raw : {};
  const d = DEFAULT_SETTINGS;
  const gen = isObj(v["generator"]) ? v["generator"] : {};
  const bio = isObj(v["biometric"]) ? v["biometric"] : {};
  return clone({
    server: typeof v["server"] === "string" && v["server"] ? v["server"] : d.server,
    userId: typeof v["userId"] === "string" && v["userId"] ? v["userId"] : null,
    autoLock: AUTO_LOCK_CHOICES.find((c) => c === v["autoLock"]) ?? d.autoLock,
    vaultChoice: typeof v["vaultChoice"] === "string" && v["vaultChoice"] ? v["vaultChoice"] : d.vaultChoice,
    appearance: APPEARANCE_CHOICES.find((c) => c === v["appearance"]) ?? d.appearance,
    generator: {
      mode: gen["mode"] === "passphrase" ? "passphrase" : "password",
      password: sameTypes(d.generator.password, gen["password"]),
      passphrase: sameTypes(d.generator.passphrase, gen["passphrase"]),
    },
    biometric: {
      enabled: bio["enabled"] === true,
      lastPasswordUnlockAt: typeof bio["lastPasswordUnlockAt"] === "number" ? bio["lastPasswordUnlockAt"] : null,
      offered: bio["offered"] === true,
    },
    regions: regionsOf(v["regions"]),
  });
}

function parse(text: string | null): unknown {
  if (text === null) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * Settings as one JSON file (`settings.json` beside the vault root, not inside it). Written to
 * `<path>.tmp` and moved onto the path; a read after a kill mid-replace promotes the tmp file.
 * Reads and updates run one after another, so concurrent updates never lose each other's fields.
 */
export class FileSettings implements Settings {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly fs: Fs,
    private readonly path: string,
  ) {}

  private exclusive<T>(op: () => Promise<T>): Promise<T> {
    const result = this.queue.then(op);
    this.queue = result.catch(() => undefined);
    return result;
  }

  private async read(): Promise<SettingsValues> {
    const text = await this.fs.readText(this.path);
    if (text !== null) return sanitize(parse(text));
    const tmp = `${this.path}.tmp`;
    const recovered = parse(await this.fs.readText(tmp));
    if (!isObj(recovered)) return sanitize(undefined);
    await this.fs.move(tmp, this.path);
    return sanitize(recovered);
  }

  get(): Promise<SettingsValues> {
    return this.exclusive(() => this.read());
  }

  update(patch: Partial<SettingsValues>): Promise<void> {
    return this.exclusive(async () => {
      const next = sanitize({ ...(await this.read()), ...patch });
      const tmp = `${this.path}.tmp`;
      await this.fs.writeText(tmp, JSON.stringify(next));
      await this.fs.move(tmp, this.path);
    });
  }
}
