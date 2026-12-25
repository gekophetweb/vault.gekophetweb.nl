import { browser } from "wxt/browser";
import type { RegionsInfo } from "@vault/api-client";
import {
  DEFAULT_PASSWORD_OPTIONS,
  decrypt,
  encrypt,
  fromB64url,
  fromUtf8,
  hkdf,
  toB64url,
  utf8,
  type PassphraseOptions,
  type PasswordOptions,
} from "@vault/core";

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

/**
 * The refresh token is never on disk in the clear (a copied browser profile, or malware reading it, would get a
 * live server session for up to 30 days). On disk (`storage.local`, REFRESH_DISK) it is AES-GCM under a key derived
 * from the account key, bound to the user id, so it needs the master password to use; in the clear only in
 * `storage.session` (REFRESH_MEMORY: memory, gone when the browser closes), where every use reads it. An unlock moves
 * it between the two (`local.syncRefreshToken`). LEGACY_DISK is the plaintext map of older versions, moved over then.
 */
const REFRESH_DISK = "refreshTokensEnc";
const REFRESH_MEMORY = "refreshTokens";
const LEGACY_DISK = "refreshTokens";
/**
 * The session's sign-out token, per user: it can end that session at the server and do nothing else, so it stays in the
 * clear, for a sign-out while locked, when the refresh token can't be opened (security review 2026-12-24, fifth round).
 */
const SIGN_OUT_DISK = "signOutTokens";
const REFRESH_INFO = "vault-ext-refresh-v1";
const refreshAad = (userId: string) => utf8(`ext-refresh:${userId}`);

async function refreshKey(accountKey: Uint8Array): Promise<Uint8Array> {
  return hkdf(accountKey, REFRESH_INFO);
}

async function sealRefresh(userId: string, token: string, accountKey: Uint8Array): Promise<string> {
  const key = await refreshKey(accountKey);
  try {
    return await encrypt(key, utf8(token), refreshAad(userId));
  } finally {
    key.fill(0);
  }
}

async function openRefresh(userId: string, enc: string, accountKey: Uint8Array): Promise<string | null> {
  const key = await refreshKey(accountKey);
  try {
    return fromUtf8(await decrypt(key, enc, refreshAad(userId)));
  } catch {
    // Another account key (changed on another device since): this copy is no use, sign in again.
    return null;
  } finally {
    key.fill(0);
  }
}

/** This user's account key, while the account is unlocked in this browser (the caller wipes it). */
async function unlockedKeyOf(userId: string): Promise<Uint8Array | null> {
  const u = await read<{ userId: string; accountKey: string }>("session", "unlocked");
  return u && u.userId === userId ? fromB64url(u.accountKey) : null;
}

async function writeDisk(userId: string, token: string, accountKey: Uint8Array): Promise<void> {
  const enc = await sealRefresh(userId, token, accountKey);
  const all = (await read<Record<string, string>>("local", REFRESH_DISK)) ?? {};
  await area.local.set({ [REFRESH_DISK]: { ...all, [userId]: enc } });
  // The plaintext of an older version goes once this user's token is sealed.
  const legacy = await read<Record<string, string>>("local", LEGACY_DISK);
  if (legacy && userId in legacy) {
    const { [userId]: _gone, ...rest } = legacy;
    if (Object.keys(rest).length === 0) await area.local.remove(LEGACY_DISK);
    else await area.local.set({ [LEGACY_DISK]: rest });
  }
}

/** Settings and the refresh token (sealed, see REFRESH_DISK): persisted, never the account key. */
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
  clearLastUser: () => area.local.remove("lastUser"),

  /**
   * The refresh token to send: the one in memory, or an older version's plaintext one (until the next unlock seals
   * it). Null after a browser restart until the unlock: the sealed copy needs the account key (`syncRefreshToken`).
   */
  async getRefreshToken(userId: string): Promise<string | null> {
    return (
      (await read<Record<string, string>>("session", REFRESH_MEMORY))?.[userId] ??
      (await read<Record<string, string>>("local", LEGACY_DISK))?.[userId] ??
      null
    );
  },
  /** Whether this user has a refresh token here at all (in memory, sealed on disk, or an older plaintext one). */
  async hasRefreshToken(userId: string): Promise<boolean> {
    if ((await local.getRefreshToken(userId)) !== null) return true;
    return (await read<Record<string, string>>("local", REFRESH_DISK))?.[userId] !== undefined;
  },
  /**
   * A new refresh token: in memory, and sealed on disk while this user's account is unlocked. While it is locked
   * (a refresh that was under way) the disk copy is sealed again at the next unlock (`syncRefreshToken`).
   */
  async setRefreshToken(userId: string, token: string): Promise<void> {
    const all = (await read<Record<string, string>>("session", REFRESH_MEMORY)) ?? {};
    await area.session.set({ [REFRESH_MEMORY]: { ...all, [userId]: token } });
    const key = await unlockedKeyOf(userId);
    if (!key) return;
    try {
      await writeDisk(userId, token, key);
    } finally {
      key.fill(0);
    }
  },
  /**
   * At an unlock with `accountKey`: the token in memory (or an older version's plaintext one) is sealed to disk;
   * without one (after a browser restart) the sealed copy is opened into memory. A copy the key can't open is dropped.
   */
  async syncRefreshToken(userId: string, accountKey: Uint8Array): Promise<void> {
    const current = await local.getRefreshToken(userId);
    if (current !== null) {
      await writeDisk(userId, current, accountKey);
      const all = (await read<Record<string, string>>("session", REFRESH_MEMORY)) ?? {};
      if (all[userId] !== current) await area.session.set({ [REFRESH_MEMORY]: { ...all, [userId]: current } });
      return;
    }
    const enc = (await read<Record<string, string>>("local", REFRESH_DISK))?.[userId];
    if (enc === undefined) return;
    const token = await openRefresh(userId, enc, accountKey);
    if (token === null) {
      const { [userId]: _gone, ...rest } = (await read<Record<string, string>>("local", REFRESH_DISK)) ?? {};
      await area.local.set({ [REFRESH_DISK]: rest });
      return;
    }
    const all = (await read<Record<string, string>>("session", REFRESH_MEMORY)) ?? {};
    await area.session.set({ [REFRESH_MEMORY]: { ...all, [userId]: token } });
  },
  /** At a lock: the refresh token in the clear goes from memory; the sealed copy on disk opens at the next unlock. */
  async lockRefreshTokens(): Promise<void> {
    await area.session.remove(REFRESH_MEMORY);
  },
  async getSignOutToken(userId: string): Promise<string | null> {
    return (await read<Record<string, string>>("local", SIGN_OUT_DISK))?.[userId] ?? null;
  },
  /** The sign-out tokens of every session this browser knows, whoever's. */
  async signOutTokens(): Promise<string[]> {
    return Object.values((await read<Record<string, string>>("local", SIGN_OUT_DISK)) ?? {});
  },
  /** The token of the session this user has now; undefined (an older server) drops the one of a session before. */
  async setSignOutToken(userId: string, token: string | undefined): Promise<void> {
    const { [userId]: _before, ...rest } = (await read<Record<string, string>>("local", SIGN_OUT_DISK)) ?? {};
    await area.local.set({ [SIGN_OUT_DISK]: token === undefined ? rest : { ...rest, [userId]: token } });
  },
  /** Everything of a session goes: the refresh tokens and the sign-out ones. */
  async clearRefreshTokens(): Promise<void> {
    await area.session.remove(REFRESH_MEMORY);
    await area.local.remove([REFRESH_DISK, LEGACY_DISK, SIGN_OUT_DISK]);
  },
  /** Drops every other user's tokens (one signed-in user per browser profile). */
  async retainRefreshToken(userId: string): Promise<void> {
    const only = async (a: "local" | "session", key: string) => {
      const v = (await read<Record<string, string>>(a, key))?.[userId];
      if (v === undefined) await area[a].remove(key);
      else await area[a].set({ [key]: { [userId]: v } });
    };
    await only("session", REFRESH_MEMORY);
    await only("local", REFRESH_DISK);
    await only("local", LEGACY_DISK);
    await only("local", SIGN_OUT_DISK);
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
    if (ms === null) await area.session.remove(["lockDeadline", "lockClock"]);
    else await area.session.set({ lockDeadline: ms });
  },
  /** The computer's clock when the deadline was last looked at: earlier than this later on, it was set back. */
  async getLockClock(): Promise<number | null> {
    return (await read<number>("session", "lockClock")) ?? null;
  },
  setLockClock: (ms: number) => area.session.set({ lockClock: ms }),
};
