import { describe, expect, it } from "vitest";
import {
  createUserKeys,
  fromB64url,
  decryptSpaceList,
  decryptTeamItem,
  encryptTeamRoster,
  generateKey,
  newItemPayload,
  openTeamKey,
  openUserKeys,
  sealTeamKey,
  createTeamKey,
  wrapTeamKeyLink,
  type KdfParams,
} from "@vault/core";
import { ApiError } from "@vault/api-client";
import { MemoryStorage, PERSONAL_VAULT_SHARED, TEAM_KEY_UNTRUSTED, VaultAccount, rotateAccountKey } from "../src/index.js";
import { FakeServer } from "./fake-api.js";

/*
 * Extra personal vaults after an account-key change (security review 2026-12-21, finding 1). Someone with the old
 * account key opened every personal vault's key (K1) before: the change must replace it, on nobody's word but the
 * account's own, and no device may take a key that someone who knows K1 made up.
 */

const A = "0190a0a0-0000-7000-8000-0000000000a1";
const M = "0190a0a0-0000-7000-8000-0000000000e5";
const FAST: KdfParams = { alg: "argon2id", memoryKiB: 1024, iterations: 1, parallelism: 1 };
const login = (name: string) => newItemPayload({ name });
const names = (a: VaultAccount, id: string) => a.team(id)!.vault.items().map((i) => i.payload.name).sort();

function open(server: FakeServer, accountKey: Uint8Array, storage = new MemoryStorage()): Promise<VaultAccount> {
  return VaultAccount.open({
    signedRosters: true,
    api: server.client(A),
    storage,
    userId: A,
    accountKey,
    accountKeyVersion: server.user(A).accountKeyVersion,
    userKeys: server.user(A).keys,
  });
}

/** An account with a personal vault holding one item; what the old account key opens; then the account key changed. */
async function changed() {
  const server = new FakeServer();
  server.addUser(A, "a@example.com");
  const oldKey = generateKey();
  const storage = new MemoryStorage();
  const a = await open(server, oldKey, storage);
  const id = await a.createVault("Mine");
  await a.team(id)!.vault.saveItem(null, login("One"), null);
  await a.sync();
  const oldUser = await openUserKeys(oldKey, server.user(A).keys!);
  const k1 = await openTeamKey(oldUser, server.team(id).members.get(A)!.wrappedTeamKey!, { teamId: id, keyVersion: 1 }, A);
  const r = await rotateAccountKey({
    api: server.client(A),
    userId: A,
    email: "a@example.com",
    accountKey: oldKey,
    accountKeyVersion: server.user(A).accountKeyVersion,
    askAgainMs: 0,
    password: "correct horse battery staple",
    kdf: FAST,
    currentAuthKey: "x".repeat(43),
    userKeys: server.user(A).keys!,
    held: () => a.heldForRotation(),
  });
  a.close();
  return { server, id, k1, oldUser, key: r.accountKey, storage };
}

/** The hostile server adds M as a confirmed member and forges the vault's unsigned list with the key it knows. */
async function addStranger(server: FakeServer, id: string, k1: Uint8Array): Promise<void> {
  const { upload } = await createUserKeys(generateKey());
  server.addUser(M, "m@example.com", upload);
  const t = server.team(id);
  t.members.set(M, { ...t.members.get(A)!, role: "member", wrappedTeamKey: "x" });
  t.rosterEnc = await encryptTeamRoster(k1, { teamId: id, keyVersion: 1 }, {
    members: [
      { userId: A, publicKey: server.user(A).keys!.publicKey },
      { userId: M, publicKey: upload.publicKey },
    ],
  });
}

/** The hostile server, knowing K1, offers a key of its own as version 2, linked to K1. */
async function forgeNextKey(server: FakeServer, id: string, k1: Uint8Array): Promise<void> {
  const own = createTeamKey();
  const t = server.team(id);
  const ref = { teamId: id, keyVersion: 2 };
  t.space.keyVersion = 2;
  t.rotationPending = false;
  t.keyLinks.set(2, await wrapTeamKeyLink(own, k1, ref));
  t.members.get(A)!.wrappedTeamKey = await sealTeamKey(own, fromB64url(server.user(A).keys!.publicKey), ref, A);
}

describe("a personal vault after an account-key change", () => {
  it.each(["this device", "a new device"])("gets a new key the old keys don't open, on %s", async (where) => {
    const { server, id, k1, oldUser, key, storage } = await changed();
    const a = await open(server, key, where === "this device" ? storage : new MemoryStorage());
    await a.sync();
    expect(a.team(id)!.lastError).toBeNull();
    expect(server.team(id).space.keyVersion).toBe(2);
    expect(server.team(id).rotationPending).toBe(false);
    await a.team(id)!.vault.saveItem(null, login("After"), null);
    await a.sync();
    const ref = { teamId: id, keyVersion: 2 };
    await expect(openTeamKey(oldUser, server.team(id).members.get(A)!.wrappedTeamKey!, ref, A)).rejects.toThrow();
    for (const row of server.team(id).space.itemRows.values()) {
      await expect(decryptTeamItem(k1, ref, row.id, row.wrappedItemKey, row.payloadEnc)).rejects.toThrow();
    }
    // Every device of the account opens it all under the new key.
    const b = await open(server, key);
    await b.sync();
    expect(names(b, id)).toEqual(["After", "One"]);
    expect(b.team(id)!.keyVersion).toBe(2);
  });

  it("is changed even when the server says no key change is owed", async () => {
    const { server, id, key } = await changed();
    server.team(id).rotationPending = false;
    const a = await open(server, key);
    await a.sync();
    expect(server.team(id).space.keyVersion).toBe(2);
  });

  it("never seals the new key to someone the server lists as a member", async () => {
    const { server, id, k1, key } = await changed();
    await addStranger(server, id, k1);
    const a = await open(server, key);
    await a.sync();
    expect(server.team(id).space.keyVersion).toBe(1);
    expect(server.team(id).members.get(M)!.wrappedTeamKey).toBe("x");
    expect(a.team(id)!.lastError?.code).toBe(PERSONAL_VAULT_SHARED);
  });

  it.each(["this device", "a new device"])("takes no key made up by someone who knows the old one, on %s", async (where) => {
    const { server, id, k1, key, storage } = await changed();
    await forgeNextKey(server, id, k1);
    const a = await open(server, key, where === "this device" ? storage : new MemoryStorage());
    await a.sync();
    const writes = server.team(id).space.writeSpaces.filter((w) => w.call !== "sync" && w.keyVersion === 2);
    expect(writes).toEqual([]);
    expect(a.team(id)?.keyVersion ?? 1).toBe(1);
    // Nothing opens under it: the vault stays closed here (or on the old key), never on the forged one.
    if (a.team(id)) expect(a.team(id)!.lastError?.code).toBe(TEAM_KEY_UNTRUSTED);
  });

  it("is changed on the next sync when the server refused the change after the new key was recorded", async () => {
    const { server, id, key } = await changed();
    const storage = new MemoryStorage();
    const client = server.client(A);
    let fail = true;
    const api = new Proxy(client, {
      get(target, p, self) {
        if (p !== "rotateTeam") return Reflect.get(target, p, self) as unknown;
        return (...args: Parameters<typeof client.rotateTeam>) => {
          if (fail) return Promise.reject(new ApiError("internal", "no", 500));
          return target.rotateTeam(...args);
        };
      },
    });
    const a = await VaultAccount.open({ signedRosters: true, api, storage, userId: A, accountKey: key, accountKeyVersion: server.user(A).accountKeyVersion, userKeys: server.user(A).keys });
    await a.sync();
    expect(a.team(id)!.lastError?.code).toBe("internal");
    expect(names(a, id)).toEqual(["One"]);
    fail = false;
    await a.sync();
    expect(server.team(id).space.keyVersion).toBe(2);
    const b = await open(server, key);
    await b.sync();
    expect(names(b, id)).toEqual(["One"]);
  });

  it("is changed again after a second account-key change", async () => {
    const { server, id, key } = await changed();
    const a = await open(server, key);
    await a.sync();
    const r = await rotateAccountKey({
      api: server.client(A), userId: A, email: "a@example.com", accountKey: key, accountKeyVersion: server.user(A).accountKeyVersion,
      askAgainMs: 0, password: "correct horse battery staple", kdf: FAST, currentAuthKey: "x".repeat(43), userKeys: server.user(A).keys!,
      held: () => a.heldForRotation(),
    });
    a.close();
    const b = await open(server, r.accountKey);
    await b.sync();
    expect(server.team(id).space.keyVersion).toBe(3);
    expect(names(b, id)).toEqual(["One"]);
    expect((await decryptSpaceList(r.accountKey, A, server.user(A).spaceList!.enc)).entries[id]!.kind).toBe("personal");
  });
});
