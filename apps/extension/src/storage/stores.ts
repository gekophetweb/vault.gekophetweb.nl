import { browser } from "wxt/browser";
import type { RegionsInfo } from "@vault/api-client";
import { DEFAULT_PASSWORD_OPTIONS, fromB64url, toB64url, type PassphraseOptions, type PasswordOptions } from "@vault/core";

export const DEFAULT_SERVER = "https://vault.gekophetweb.nl";
export const AUTO_LOCK_CHOICES = [1, 5, 15, 60, 0] as const;
export const DEFAULT_AUTO_LOCK_MINUTES = 15;

/** "all", "personal" or a team id. */
export type VaultChoice = "all" | "personal" | (string & {});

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

export type Unlocked = { userId: string; accountKey: Uint8Array; accessToken: string | null };

const area = browser.storage;

async function read<T>(a: "local" | "session", key: string): Promise<T | undefined> {
  return (await area[a].get(key))[key] as T | undefined;
}

/** Settings and the refresh token: persisted, never the account key. */
export const local = {
  async getServer(): Promise<string> {
    return (await read<string>("local", "server")) ?? DEFAULT_SERVER;
  },
  setServer: (origin: string) => area.local.set({ server: origin }),

  /** The last region list fetched, with the server it came from (one entry). */
  async getRegions(): Promise<{ server: string; info: RegionsInfo } | null> {
    return (await read<{ server: string; info: RegionsInfo }>("local", "regions")) ?? null;
  },
  setRegions: (v: { server: string; info: RegionsInfo }) => area.local.set({ regions: v }),

  async getLastUser(): Promise<{ userId: string; email: string } | null> {
    return (await read<{ userId: string; email: string }>("local", "lastUser")) ?? null;
  },
  setLastUser: (u: { userId: string; email: string }) => area.local.set({ lastUser: u }),

  async getRefreshToken(userId: string): Promise<string | null> {
    return (await read<Record<string, string>>("local", "refreshTokens"))?.[userId] ?? null;
  },
  async setRefreshToken(userId: string, token: string): Promise<void> {
    const all = (await read<Record<string, string>>("local", "refreshTokens")) ?? {};
    await area.local.set({ refreshTokens: { ...all, [userId]: token } });
  },
  clearRefreshTokens: () => area.local.remove("refreshTokens"),
  /** Drops every other user's refresh token (one signed-in user per browser profile). */
  async retainRefreshToken(userId: string): Promise<void> {
    const token = await local.getRefreshToken(userId);
    if (token === null) await area.local.remove("refreshTokens");
    else await area.local.set({ refreshTokens: { [userId]: token } });
  },

  async getAutoLockMinutes(): Promise<number> {
    const v = await read<number>("local", "autoLockMinutes");
    return AUTO_LOCK_CHOICES.find((c) => c === v) ?? DEFAULT_AUTO_LOCK_MINUTES;
  },
  setAutoLockMinutes: (m: number) => area.local.set({ autoLockMinutes: m }),

  async getVaultChoice(): Promise<VaultChoice> {
    return (await read<VaultChoice>("local", "vaultChoice")) ?? "all";
  },
  setVaultChoice: (c: VaultChoice) => area.local.set({ vaultChoice: c }),

  async getGeneratorOptions(): Promise<GeneratorSettings> {
    const v = await read<Partial<GeneratorSettings>>("local", "generatorOptions");
    return {
      mode: v?.mode === "passphrase" ? "passphrase" : "password",
      password: { ...DEFAULT_GENERATOR_SETTINGS.password, ...v?.password },
      passphrase: { ...DEFAULT_GENERATOR_SETTINGS.passphrase, ...v?.passphrase },
    };
  },
  setGeneratorOptions: (g: GeneratorSettings) => area.local.set({ generatorOptions: g }),
};

/**
 * Unlocked state: lives in `storage.session` only (memory, cleared when the browser closes). The access
 * token has its own key so a token write never rewrites (and so never resurrects) the account key.
 */
export const session = {
  async getUnlocked(): Promise<Unlocked | null> {
    const v = await read<{ userId: string; accountKey: string }>("session", "unlocked");
    if (!v) return null;
    const accessToken = (await read<string>("session", "accessToken")) ?? null;
    return { userId: v.userId, accountKey: fromB64url(v.accountKey), accessToken };
  },
  async setUnlocked(v: Unlocked): Promise<void> {
    await area.session.set({ unlocked: { userId: v.userId, accountKey: toB64url(v.accountKey) } });
    await session.setAccessToken(v.accessToken);
  },
  async setAccessToken(token: string | null): Promise<void> {
    if (token === null) await area.session.remove("accessToken");
    else await area.session.set({ accessToken: token });
  },
  clearUnlocked: () => area.session.remove(["unlocked", "accessToken"]),

  async getLockDeadline(): Promise<number | null> {
    return (await read<number>("session", "lockDeadline")) ?? null;
  },
  async setLockDeadline(ms: number | null): Promise<void> {
    if (ms === null) await area.session.remove("lockDeadline");
    else await area.session.set({ lockDeadline: ms });
  },
};
