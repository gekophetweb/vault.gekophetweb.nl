import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VaultStorageError, type CachedVault } from "@vault/vault-client";
import { NodeFs } from "./test/node-fs";
import { FileVaultStorage } from "./storage";

const slot = (userId: string, revision: number): CachedVault => ({
  userId,
  revision,
  folders: [],
  items: [],
  pending: [],
  rejected: [],
});

const account = {
  userId: "A",
  email: "a@example.com",
  kdf: { alg: "argon2id" as const, memoryKiB: 65536, iterations: 3, parallelism: 1 },
  salt: "c2FsdHNhbHRzYWx0c2FsdA",
  wrappedAccountKey: "v1.AAAAAAAAAAAAAAAA.xyz",
};
const team = "0190a0a0-0000-7000-8000-0000000000ee";
let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "vault-storage-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("FileVaultStorage", () => {
  it("keeps each user's slot independent", async () => {
    const s = new FileVaultStorage(new NodeFs(), dir);
    await s.save("A", "personal", slot("A", 1));
    await s.save("B", "personal", slot("B", 7));
    expect(await s.load("A", "personal")).toEqual(slot("A", 1));
    expect(await s.load("B", "personal")).toEqual(slot("B", 7));
    expect((await s.listUsers()).sort()).toEqual(["A", "B"]);
    await s.save("A", "personal", slot("A", 2));
    expect(await s.load("B", "personal")).toEqual(slot("B", 7));
    await s.wipeUser("A");
    expect(await s.load("A", "personal")).toBeNull();
    expect(await s.load("B", "personal")).toEqual(slot("B", 7));
    expect(await s.listUsers()).toEqual(["B"]);
  });

  it("persists across instances on the same directory", async () => {
    await new FileVaultStorage(new NodeFs(), dir).save("A", "personal", slot("A", 3));
    expect(await new FileVaultStorage(new NodeFs(), dir).load("A", "personal")).toEqual(slot("A", 3));
  });

  it("keeps each space of a user apart; removeSpace drops one, clear drops them all", async () => {
    const s = new FileVaultStorage(new NodeFs(), dir);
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

  it("stores the account record (public params and ciphertext only) per user", async () => {
    const s = new FileVaultStorage(new NodeFs(), dir);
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
    await s.wipeUser("A");
    expect(await s.getAccount("A")).toBeNull();
  });

  it("keeps the team list and sealed team keys per user; clear drops them", async () => {
    const s = new FileVaultStorage(new NodeFs(), dir);
    const teams = {
      userId: "A",
      teams: [],
      sealedKeys: [{ teamId: team, keyVersion: 1, wrappedTeamKey: "s1.a.b.c" }],
    };
    await s.saveTeams("A", teams);
    expect(await s.loadTeams("A")).toEqual(teams);
    expect(await s.loadTeams("B")).toBeNull();
    await s.clear("A");
    expect(await s.loadTeams("A")).toBeNull();
  });

  it("a write interrupted before the rename leaves the previous slot readable", async () => {
    const fs = new NodeFs();
    const s = new FileVaultStorage(fs, dir);
    await s.save("A", "personal", slot("A", 1));
    const failing = {
      ...fs,
      move: async () => {
        throw new Error("killed");
      },
    };
    await expect(new FileVaultStorage(failing, dir).save("A", "personal", slot("A", 2))).rejects.toThrow();
    expect(await new FileVaultStorage(fs, dir).load("A", "personal")).toEqual(slot("A", 1));
  });

  it("ignores leftover .tmp files when listing users and spaces", async () => {
    const fs = new NodeFs();
    const s = new FileVaultStorage(fs, dir);
    await s.save("A", "personal", slot("A", 1));
    await fs.writeText(`${dir}/A/space-personal.json.tmp`, "{}");
    await fs.writeText(`${dir}/C/account.json.tmp`, "{}");
    expect(await s.listSpaces("A")).toEqual(["personal"]);
    expect(await s.listUsers()).toEqual(["A"]);
  });

  it("a corrupt slot file loads as null", async () => {
    const fs = new NodeFs();
    const s = new FileVaultStorage(fs, dir);
    await fs.writeText(`${dir}/A/space-personal.json`, "{not json");
    expect(await s.load("A", "personal")).toBeNull();
    await fs.writeText(`${dir}/A/teams.json`, "garbage");
    expect(await s.loadTeams("A")).toBeNull();
  });

  it("rejects ids that could escape the root", async () => {
    const s = new FileVaultStorage(new NodeFs(), dir);
    for (const bad of ["..", "../x", "a/b", "a\\b", "", "a.b"]) {
      await expect(s.save(bad, "personal", slot("A", 1))).rejects.toBeInstanceOf(VaultStorageError);
      await expect(s.save("A", bad, slot("A", 1))).rejects.toBeInstanceOf(VaultStorageError);
      await expect(s.load("A", bad)).rejects.toBeInstanceOf(VaultStorageError);
      await expect(s.wipeUser(bad)).rejects.toBeInstanceOf(VaultStorageError);
      await expect(s.removeSpace("A", bad)).rejects.toBeInstanceOf(VaultStorageError);
      await expect(s.removeSpace(bad, "personal")).rejects.toBeInstanceOf(VaultStorageError);
      await expect(s.listSpaces(bad)).rejects.toBeInstanceOf(VaultStorageError);
      await expect(s.loadTeams(bad)).rejects.toBeInstanceOf(VaultStorageError);
      await expect(s.saveTeams(bad, { userId: "A", teams: [], sealedKeys: [] })).rejects.toBeInstanceOf(VaultStorageError);
      await expect(s.getAccount(bad)).rejects.toBeInstanceOf(VaultStorageError);
      await expect(s.putAccount({ ...account, userId: bad })).rejects.toBeInstanceOf(VaultStorageError);
    }
  });

  it("a kill after the old file was deleted but before the rename recovers from the tmp", async () => {
    const fs = new NodeFs();
    const s = new FileVaultStorage(fs, dir);
    const teams = { userId: "A", teams: [], sealedKeys: [] };
    await s.save("A", "personal", slot("A", 1));
    await s.saveTeams("A", teams);
    await s.putAccount(account);
    const slotPath = `${dir}/A/space-personal.json`;
    const teamsPath = `${dir}/A/teams.json`;
    const accountPath = `${dir}/A/account.json`;
    await fs.writeText(`${slotPath}.tmp`, JSON.stringify(slot("A", 2)));
    await fs.writeText(`${teamsPath}.tmp`, JSON.stringify({ ...teams, known: ["x"] }));
    await fs.writeText(`${accountPath}.tmp`, JSON.stringify({ ...account, email: "b@example.com" }));
    await fs.remove(slotPath);
    await fs.remove(teamsPath);
    await fs.remove(accountPath);
    const fresh = new FileVaultStorage(fs, dir);
    expect(await fresh.load("A", "personal")).toEqual(slot("A", 2));
    expect(await fresh.loadTeams("A")).toEqual({ ...teams, known: ["x"] });
    expect(await fresh.getAccount("A")).toEqual({ ...account, email: "b@example.com" });
    expect(await fs.readText(slotPath)).not.toBeNull();
    expect(await fs.readText(teamsPath)).not.toBeNull();
    expect(await fs.readText(accountPath)).not.toBeNull();
    expect(await fs.readText(`${slotPath}.tmp`)).toBeNull();
  });

  it("a slot present only as .tmp is listed by listSpaces and listUsers", async () => {
    const fs = new NodeFs();
    const s = new FileVaultStorage(fs, dir);
    await fs.writeText(`${dir}/A/space-${team}.json.tmp`, JSON.stringify(slot("A", 1)));
    expect(await s.listSpaces("A")).toEqual([team]);
    expect(await s.listUsers()).toEqual(["A"]);
  });

  it("two concurrent saves on one slot both resolve and the last one wins", async () => {
    const s = new FileVaultStorage(new NodeFs(), dir);
    await Promise.all([s.save("A", "personal", slot("A", 1)), s.save("A", "personal", slot("A", 2))]);
    expect(await s.load("A", "personal")).toEqual(slot("A", 2));
  });

  it("a file of the wrong shape loads as null", async () => {
    const fs = new NodeFs();
    const s = new FileVaultStorage(fs, dir);
    for (const body of ["{}", "[]"]) {
      await fs.writeText(`${dir}/A/space-personal.json`, body);
      await fs.writeText(`${dir}/A/teams.json`, body);
      await fs.writeText(`${dir}/A/account.json`, body);
      expect(await s.load("A", "personal")).toBeNull();
      expect(await s.loadTeams("A")).toBeNull();
      expect(await s.getAccount("A")).toBeNull();
    }
  });
});
