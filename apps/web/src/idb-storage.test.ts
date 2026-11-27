import { describe, expect, it } from "vitest";
import type { CachedVault } from "@vault/vault-client";
import { IdbStorage } from "./idb-storage";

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
    await s.save("A", slot("A", 1));
    await s.save("B", slot("B", 7));
    expect(await s.load("A")).toEqual(slot("A", 1));
    expect(await s.load("B")).toEqual(slot("B", 7));
    expect((await s.listUsers()).sort()).toEqual(["A", "B"]);
    await s.save("A", slot("A", 2));
    expect(await s.load("B")).toEqual(slot("B", 7));
    await s.clear("A");
    expect(await s.load("A")).toBeNull();
    expect(await s.load("B")).toEqual(slot("B", 7));
    expect(await s.listUsers()).toEqual(["B"]);
  });

  it("persists across instances on the same database", async () => {
    await new IdbStorage("idb-test-2").save("A", slot("A", 3));
    expect(await new IdbStorage("idb-test-2").load("A")).toEqual(slot("A", 3));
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
});
