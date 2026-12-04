import { describe, expect, it, vi } from "vitest";
import { openDB } from "idb";
import type { CachedVault } from "@vault/vault-client";
import { BLOCKED_NOTICE, IdbStorage, RELOAD_NOTICE } from "./idb-storage";

const slot = (userId: string, revision: number): CachedVault => ({
  userId,
  revision,
  folders: [],
  items: [],
  pending: [],
  rejected: [],
});

describe("IdbStorage", () => {
  it("keeps each user's slot independent", async () => {
    const s = new IdbStorage("idb-test-1");
    await s.save("A", "personal", slot("A", 1));
    await s.save("B", "personal", slot("B", 7));
    expect(await s.load("A")).toEqual(slot("A", 1));
    expect(await s.load("B")).toEqual(slot("B", 7));
    expect((await s.listUsers()).sort()).toEqual(["A", "B"]);
    await s.save("A", "personal", slot("A", 2));
    expect(await s.load("B")).toEqual(slot("B", 7));
    await s.clear("A");
    expect(await s.load("A")).toBeNull();
    expect(await s.load("B")).toEqual(slot("B", 7));
    expect(await s.listUsers()).toEqual(["B"]);
  });

  it("persists across instances on the same database", async () => {
    await new IdbStorage("idb-test-2").save("A", "personal", slot("A", 3));
    expect(await new IdbStorage("idb-test-2").load("A")).toEqual(slot("A", 3));
  });

  it("keeps each space of a user apart; removeSpace drops one, clear drops them all", async () => {
    const s = new IdbStorage("idb-test-4");
    const team = "0190a0a0-0000-7000-8000-0000000000ee";
    await s.save("A", "personal", slot("A", 1));
    await s.save("A", team, { ...slot("A", 5), spaceId: team });
    await s.save("B", team, { ...slot("B", 6), spaceId: team });
    expect(await s.load("A", team)).toEqual({ ...slot("A", 5), spaceId: team });
    expect((await s.listSpaces("A")).sort()).toEqual(["personal", team].sort());
    expect((await s.listUsers()).sort()).toEqual(["A", "B"]);
    await s.removeSpace("A", team);
    expect(await s.load("A", team)).toBeNull();
    expect(await s.load("A", "personal")).toEqual(slot("A", 1));
    expect(await s.load("B", team)).toEqual({ ...slot("B", 6), spaceId: team });
    await s.save("A", team, slot("A", 7));
    await s.clear("A");
    expect(await s.listSpaces("A")).toEqual([]);
    expect(await s.listUsers()).toEqual(["B"]);
  });

  it("migrates a version 1 database: each user's single slot becomes their personal space", async () => {
    const v1 = await openDB("idb-test-5", 1, {
      upgrade(db) {
        db.createObjectStore("vaults");
        db.createObjectStore("accounts");
      },
    });
    await v1.put("vaults", slot("A", 4), "A");
    await v1.put("vaults", slot("B", 9), "B");
    v1.close();
    const s = new IdbStorage("idb-test-5");
    expect(await s.load("A", "personal")).toEqual(slot("A", 4));
    expect(await s.load("B", "personal")).toEqual(slot("B", 9));
    expect((await s.listUsers()).sort()).toEqual(["A", "B"]);
    expect(await s.listSpaces("A")).toEqual(["personal"]);
  });

  it("stores the account record (public params and ciphertext only) per user", async () => {
    const s = new IdbStorage("idb-test-3");
    const rec = {
      userId: "A",
      email: "a@example.com",
      kdf: { alg: "argon2id" as const, memoryKiB: 65536, iterations: 3, parallelism: 1 },
      salt: "c2FsdHNhbHRzYWx0c2FsdA",
      wrappedAccountKey: "v1.AAAAAAAAAAAAAAAA.xyz",
    };
    await s.putAccount(rec);
    expect(await s.getAccount("A")).toEqual(rec);
    expect(await s.getAccount("B")).toBeNull();
    await s.clear("A");
    expect(await s.getAccount("A")).toBeNull();
  });

  it("keeps the team list and sealed team keys per user; clear drops them", async () => {
    const s = new IdbStorage("idb-test-6");
    const teams = {
      userId: "A",
      teams: [],
      sealedKeys: [{ teamId: "0190a0a0-0000-7000-8000-0000000000ee", keyVersion: 1, wrappedTeamKey: "s1.a.b.c" }],
    };
    await s.saveTeams("A", teams);
    expect(await s.loadTeams("A")).toEqual(teams);
    expect(await s.loadTeams("B")).toBeNull();
    await s.clear("A");
    expect(await s.loadTeams("A")).toBeNull();
  });

  it("upgrades a version 2 database with a teams store, keeping its slots", async () => {
    const v2 = await openDB("idb-test-7", 2, {
      upgrade(db) {
        db.createObjectStore("vaults");
        db.createObjectStore("accounts");
      },
    });
    await v2.put("vaults", slot("A", 4), ["A", "personal"]);
    v2.close();
    const s = new IdbStorage("idb-test-7");
    expect(await s.load("A", "personal")).toEqual(slot("A", 4));
    expect(await s.loadTeams("A")).toBeNull();
  });

  it("an upgrade held up by an old tab says so, and finishes once that tab lets go", async () => {
    // An old tab with the version 2 database open, ignoring versionchange (as old builds did).
    const old = await openDB("idb-test-8", 2, {
      upgrade(db) {
        db.createObjectStore("vaults");
        db.createObjectStore("accounts");
      },
    });
    const s = new IdbStorage("idb-test-8");
    const seen: (string | null)[] = [];
    s.subscribeNotice(() => seen.push(s.notice()));
    const loading = s.load("A", "personal");
    await vi.waitFor(() => expect(s.notice()).toBe("blocked"));
    expect(BLOCKED_NOTICE).toBe("Close other Vault tabs to finish the update.");
    old.close();
    expect(await loading).toBeNull();
    expect(s.notice()).toBeNull();
    expect(seen).toEqual(["blocked", null]);
  });

  it("a newer tab's upgrade closes this tab's database and asks for a reload", async () => {
    const s = new IdbStorage("idb-test-9");
    await s.save("A", "personal", slot("A", 1));
    // A newer build in another tab opens the next version: this tab must not hold it up.
    const newer = await openDB("idb-test-9", 4);
    expect(s.notice()).toBe("reload");
    expect(RELOAD_NOTICE).toMatch(/reload/i);
    newer.close();
    // This tab's code is out of date for the database now: it stops using it.
    await expect(s.load("A", "personal")).rejects.toThrow(/reload/i);
  });

  it("a failed open is not cached: the next call opens again", async () => {
    const newer = await openDB("idb-test-10", 9);
    newer.close();
    const s = new IdbStorage("idb-test-10");
    // The database is at a later version than this build knows.
    await expect(s.load("A", "personal")).rejects.toThrow();
    await new Promise<void>((resolve, reject) => {
      const r = indexedDB.deleteDatabase("idb-test-10");
      r.onsuccess = () => resolve();
      r.onerror = () => reject(r.error);
    });
    expect(await s.load("A", "personal")).toBeNull();
  });
});
