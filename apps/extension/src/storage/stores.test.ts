import { beforeEach, describe, expect, it } from "vitest";
import { browser } from "wxt/browser";
import { fakeBrowser } from "wxt/testing/fake-browser";
import { DEFAULT_PASSWORD_OPTIONS } from "@vault/core";
import { DEFAULT_GENERATOR_SETTINGS, local, session } from "./stores";

beforeEach(() => fakeBrowser.reset());

describe("local store", () => {
  it("defaults the server and accepts an override", async () => {
    expect(await local.getServer()).toBe("https://vault.gekophetweb.nl");
    await local.setServer("https://vault.example.com");
    expect(await local.getServer()).toBe("https://vault.example.com");
  });

  it("remembers the last user", async () => {
    expect(await local.getLastUser()).toBeNull();
    await local.setLastUser({ userId: "A", email: "a@example.com" });
    expect(await local.getLastUser()).toEqual({ userId: "A", email: "a@example.com" });
  });

  it("retainRefreshToken keeps only one user's token", async () => {
    await local.setRefreshToken("A", "ta");
    await local.setRefreshToken("B", "tb");
    await local.retainRefreshToken("B");
    expect(await local.getRefreshToken("A")).toBeNull();
    expect(await local.getRefreshToken("B")).toBe("tb");
    await local.retainRefreshToken("C");
    expect(await local.getRefreshToken("B")).toBeNull();
  });

  it("keeps a refresh token per user; clearRefreshTokens removes all", async () => {
    expect(await local.getRefreshToken("A")).toBeNull();
    await local.setRefreshToken("A", "ta");
    await local.setRefreshToken("B", "tb");
    expect(await local.getRefreshToken("A")).toBe("ta");
    expect(await local.getRefreshToken("B")).toBe("tb");
    await local.clearRefreshTokens();
    expect(await local.getRefreshToken("A")).toBeNull();
    expect(await local.getRefreshToken("B")).toBeNull();
  });

  it("seals the refresh token on disk under the account key; only an unlock with that key opens it", async () => {
    const key = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
    await session.setUnlocked({ userId: "A", accountKey: key, accessToken: null });
    await local.setRefreshToken("A", "secret-token");
    expect(JSON.stringify(await browser.storage.local.get())).not.toContain("secret-token");
    expect(await local.getRefreshToken("A")).toBe("secret-token");
    // The browser closes: only the sealed copy is left.
    await browser.storage.session.clear();
    expect(await local.getRefreshToken("A")).toBeNull();
    expect(await local.hasRefreshToken("A")).toBe(true);
    // Another key (the account key changed elsewhere) can't open it, and the copy is dropped.
    await local.syncRefreshToken("A", new Uint8Array(32).fill(9));
    expect(await local.getRefreshToken("A")).toBeNull();
    expect(await local.hasRefreshToken("A")).toBe(false);
  });

  it("the sealed copy opens with the right key, bound to its user", async () => {
    const key = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
    await session.setUnlocked({ userId: "A", accountKey: key, accessToken: null });
    await local.setRefreshToken("A", "secret-token");
    await browser.storage.session.clear();
    // Moved to another user id, it doesn't open (the user id is in the associated data).
    const { refreshTokensEnc } = (await browser.storage.local.get("refreshTokensEnc")) as { refreshTokensEnc: Record<string, string> };
    await browser.storage.local.set({ refreshTokensEnc: { B: refreshTokensEnc.A } });
    await local.syncRefreshToken("B", key);
    expect(await local.getRefreshToken("B")).toBeNull();
    await browser.storage.local.set({ refreshTokensEnc });
    await local.syncRefreshToken("A", key);
    expect(await local.getRefreshToken("A")).toBe("secret-token");
  });

  it("lockRefreshTokens drops only the copy in memory; clearRefreshTokens drops both", async () => {
    const key = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
    await session.setUnlocked({ userId: "A", accountKey: key, accessToken: null });
    await local.setRefreshToken("A", "t");
    await local.lockRefreshTokens();
    expect(await local.getRefreshToken("A")).toBeNull();
    expect(await local.hasRefreshToken("A")).toBe(true);
    await local.clearRefreshTokens();
    expect(await local.hasRefreshToken("A")).toBe(false);
  });

  it("the sign-out token stays readable while locked, for one user, until the refresh tokens are cleared", async () => {
    expect(await local.getSignOutToken("A")).toBeNull();
    await local.setSignOutToken("A", "ta");
    await local.setSignOutToken("B", "tb");
    await local.lockRefreshTokens();
    expect(await local.getSignOutToken("A")).toBe("ta");
    await local.retainRefreshToken("B");
    expect(await local.getSignOutToken("A")).toBeNull();
    expect(await local.getSignOutToken("B")).toBe("tb");
    // A sign-in at a server that gives none: the one of the session before is no use.
    await local.setSignOutToken("B", undefined);
    expect(await local.getSignOutToken("B")).toBeNull();
    await local.setSignOutToken("B", "tb");
    await local.clearRefreshTokens();
    expect(await browser.storage.local.get()).toEqual({});
  });

  it("auto-lock defaults to 15, accepts the choices and falls back for anything else", async () => {
    expect(await local.getAutoLockMinutes()).toBe(15);
    for (const m of [1, 5, 15, 60, 0]) {
      await local.setAutoLockMinutes(m);
      expect(await local.getAutoLockMinutes()).toBe(m);
    }
    await browser.storage.local.set({ autoLockMinutes: 7 });
    expect(await local.getAutoLockMinutes()).toBe(15);
  });

  it("vault choice defaults to all", async () => {
    expect(await local.getVaultChoice()).toBe("all");
    await local.setVaultChoice("personal");
    expect(await local.getVaultChoice()).toBe("personal");
  });

  it("generator options default to the core defaults and round-trip", async () => {
    expect(await local.getGeneratorOptions()).toEqual(DEFAULT_GENERATOR_SETTINGS);
    expect(DEFAULT_GENERATOR_SETTINGS.password).toEqual(DEFAULT_PASSWORD_OPTIONS);
    const next = { ...DEFAULT_GENERATOR_SETTINGS, mode: "passphrase" as const };
    await local.setGeneratorOptions(next);
    expect(await local.getGeneratorOptions()).toEqual(next);
  });
});

describe("session store", () => {
  it("round-trips the unlocked record with an equal key", async () => {
    expect(await session.getUnlocked()).toBeNull();
    const accountKey = Uint8Array.from({ length: 32 }, (_, i) => i * 7);
    await session.setUnlocked({ userId: "A", accountKey, accessToken: "at" });
    const got = await session.getUnlocked();
    expect(got?.userId).toBe("A");
    expect(got?.accessToken).toBe("at");
    expect(got?.accountKey).toBeInstanceOf(Uint8Array);
    expect(got?.accountKey).toEqual(accountKey);
  });

  it("setAccessToken replaces only the token; clearUnlocked empties it", async () => {
    const accountKey = new Uint8Array(32).fill(3);
    await session.setUnlocked({ userId: "A", accountKey, accessToken: null });
    await session.setAccessToken("new");
    expect((await session.getUnlocked())?.accessToken).toBe("new");
    await session.clearUnlocked();
    expect(await session.getUnlocked()).toBeNull();
    await session.setAccessToken("x");
    expect(await session.getUnlocked()).toBeNull();
  });

  it("keeps the key in storage.session, never storage.local", async () => {
    await session.setUnlocked({ userId: "A", accountKey: new Uint8Array(32).fill(1), accessToken: "at" });
    const localDump = JSON.stringify(await browser.storage.local.get());
    expect(localDump).not.toContain("accountKey");
    expect(localDump).not.toContain("accessToken");
    expect(localDump).not.toContain("\"at\"");
    expect(JSON.stringify(await browser.storage.session.get())).toContain("accountKey");
  });

  it("a token write racing a lock does not bring the unlocked record back", async () => {
    await session.setUnlocked({ userId: "A", accountKey: new Uint8Array(32).fill(2), accessToken: "old" });
    const pending = session.setAccessToken("late");
    await session.clearUnlocked();
    await pending;
    expect(await session.getUnlocked()).toBeNull();
    expect(JSON.stringify(await browser.storage.session.get())).not.toContain("accountKey");
  });

  it("stores the lock deadline", async () => {
    expect(await session.getLockDeadline()).toBeNull();
    await session.setLockDeadline(12345);
    expect(await session.getLockDeadline()).toBe(12345);
    await session.setLockDeadline(null);
    expect(await session.getLockDeadline()).toBeNull();
  });
});
