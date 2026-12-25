import { beforeEach, describe, expect, it } from "vitest";
import { decryptSpaceList, encryptSpaceList, generateKey, newItemPayload, type KdfParams } from "@vault/core";
import { MemoryStorage, SPACE_LIST_RESTORED, VaultAccount, rotateAccountKey } from "../src/index.js";
import { FakeServer, autoVouchNewDevices } from "./fake-api.js";

// Security review 2026-12-25, eighth round: what a stolen session (no password, no account key) leaves behind.
const A = "0190a0a0-0000-7000-8000-0000000000a1";
const B = "0190a0a0-0000-7000-8000-0000000000b2";
const T = "0190a0a0-0000-7000-8000-00000000dead";
const FAST: KdfParams = { alg: "argon2id", memoryKiB: 1024, iterations: 1, parallelism: 1 };
const x = (n: number) => "A".repeat(n);
const JUNK = `v1.${x(16)}.${x(40)}`;
const SEALED = `s1.${x(43)}.${x(16)}.${x(64)}`;
const AUTH = { authKey: "k" };
const names = (v: VaultAccount) => v.personal.items().map((i) => i.payload.name).sort();

function world() {
  const server = new FakeServer();
  const keys = new Map<string, Uint8Array>();
  for (const [id, email] of [[A, "a@example.com"], [B, "b@example.com"]] as const) {
    server.addUser(id, email);
    keys.set(id, generateKey());
  }
  const open = (storage = new MemoryStorage(), u = A, signedRosters = true) =>
    VaultAccount.open({ signedRosters, rotateSignKey: signedRosters, api: server.client(u), storage, userId: u, accountKey: keys.get(u)!, accountKeyVersion: 1, userKeys: server.user(u).keys });
  const plant = (enc = JUNK) => server.client(A).putSpaceList({ enc, baseRevision: server.user(A).spaceList!.revision });
  const plantTeam = () => server.client(A).createTeam({ id: T, nameEnc: JUNK, wrappedTeamKey: SEALED, rosterEnc: JUNK });
  const rotate = (a: VaultAccount) =>
    rotateAccountKey({
      api: server.client(A), userId: A, email: "a@example.com", accountKey: keys.get(A)!, accountKeyVersion: 1, askAgainMs: 0,
      password: "correct horse battery staple", kdf: FAST, currentAuthKey: x(43), userKeys: server.user(A).keys!, held: () => a.heldForRotation(),
    });
  return { server, keys, open, plant, plantTeam, rotate };
}

describe("a space list nobody can open, and no device left that holds the owner's", () => {
  beforeEach(() => autoVouchNewDevices(true));
  /** The owner's vault and team; their only device is gone. */
  async function lost() {
    const w = world();
    const a = await w.open();
    const mine = await a.createVault("Mine");
    await a.team(mine)!.vault.saveItem(null, newItemPayload({ name: "Bank" }), null);
    await a.createTeam("Ops");
    await a.sync();
    a.close();
    return { ...w, mine };
  }
  const shown = (f: VaultAccount) => f.teams().map((t) => [t.name, t.kind, t.unverified]).sort();
  const ALL = [["Mine", "personal", false], ["Ops", "team", false]];

  it("a new device goes back to the newest earlier one that opens, says so, and puts it back up", async () => {
    const w = await lost();
    for (let i = 0; i < 12; i++) await w.plant();
    const storage = new MemoryStorage();
    const f = await w.open(storage);
    await f.sync();
    expect(shown(f)).toEqual(ALL);
    expect(f.team(w.mine)!.vault.items().map((i) => i.payload.name)).toEqual(["Bank"]);
    await f.sync();
    expect(f.spaceListError()?.code).toBe(SPACE_LIST_RESTORED);
    expect((await decryptSpaceList(w.keys.get(A)!, A, w.server.user(A).spaceList!.enc)).entries[w.mine]?.state).toBe("known");
    f.close();
    // Also after a restart; the next device has nothing to say.
    expect((await w.open(storage)).spaceListError()?.code).toBe(SPACE_LIST_RESTORED);
    const g = await w.open();
    await g.sync();
    expect(shown(g)).toEqual(ALL);
    expect(g.spaceListError()).toBeNull();
  });

  it("an older one of the account's own put back is told by what was there after it", async () => {
    const w = world();
    const a = await w.open();
    await a.sync();
    await a.createVault("First");
    const old = w.server.user(A).spaceList!.enc;
    await a.createVault("Second");
    await a.sync();
    a.close();
    await w.plant(old);
    const f = await w.open();
    await f.sync();
    expect(f.personalVaults().map((v) => v.name).sort()).toEqual(["First", "Second"]);
    expect(f.spaceListError()?.code).toBe(SPACE_LIST_RESTORED);
  });

  it("the device still waits to be confirmed: an earlier list is no newer than one the server could replay", async () => {
    autoVouchNewDevices(false);
    const w = await lost();
    await w.plant();
    const f = await w.open();
    await f.sync();
    expect(f.deviceUnvouched()).toBe(true);
    expect(f.teams()).toEqual([]);
    expect(await f.ownVaultsToAccept()).toEqual([]);
    await f.vouchThisDevice();
    expect(shown(f)).toEqual(ALL);
  });

  it("a device that has a list never takes an earlier one: its own goes back up", async () => {
    const w = world();
    const a = await w.open();
    await a.createVault("Mine");
    await a.sync();
    await w.plant();
    let asked = 0;
    w.server.user(A).spaceLists = new Proxy(w.server.user(A).spaceLists, { get: (t, k, r) => (k === "filter" ? (asked++, Reflect.get(t, k, r)) : Reflect.get(t, k, r)) });
    await a.sync();
    await a.sync();
    expect(asked).toBe(0);
    expect(a.spaceListError()).toBeNull();
    expect((await decryptSpaceList(w.keys.get(A)!, A, w.server.user(A).spaceList!.enc)).entries).not.toEqual({});
  });

  it("while they can't be fetched nothing goes up in their place, and the next sync tries again", async () => {
    const w = await lost();
    await w.plant();
    w.server.earlierLists = "offline";
    const f = await w.open();
    await f.sync();
    expect(w.server.user(A).spaceList!.enc).toBe(JUNK);
    w.server.earlierLists = "kept";
    await f.sync();
    expect(shown(f)).toEqual(ALL);
  });

  it("with none left, the owner can say a vault is theirs; it opens on every device from then on", async () => {
    const w = await lost();
    await w.plant();
    w.server.earlierLists = "none";
    const f = await w.open();
    await f.sync();
    await f.sync();
    // Never by itself.
    expect(f.team(w.mine)).toBeUndefined();
    expect(await f.ownVaultsToAccept()).toMatchObject([{ id: w.mine, name: "Mine" }]);
    await f.acceptOwnVault(w.mine);
    expect(f.team(w.mine)!.kind).toBe("personal");
    expect(f.team(w.mine)!.vault.items().map((i) => i.payload.name)).toEqual(["Bank"]);
    expect(await f.ownVaultsToAccept()).toEqual([]);
    const g = await w.open();
    await g.sync();
    expect(g.personalVaults().map((v) => v.name)).toEqual(["Mine"]);
  });

  it("only a vault with nobody else in it, no member list and a key that opens can be accepted", async () => {
    const w = await lost();
    await w.plant();
    w.server.earlierLists = "none";
    const f = await w.open();
    await f.sync();
    const t = w.server.team(w.mine);
    t.members.set(B, { role: "member", status: "confirmed", wrappedTeamKey: SEALED });
    await f.sync();
    expect(await f.ownVaultsToAccept()).toEqual([]);
    await expect(f.acceptOwnVault(w.mine)).rejects.toMatchObject({ code: "unknown_team" });
    t.members.delete(B);
    await w.plantTeam();
    const g = await w.open();
    await g.sync();
    expect((await g.ownVaultsToAccept()).map((v) => v.id)).toEqual([w.mine]);
  });

  it("a list of another account isn't one that opens", async () => {
    const w = await lost();
    await w.plant();
    w.server.user(A).spaceLists.push({ revision: 99, replacedAt: "", enc: await encryptSpaceList(generateKey(), A, { version: 99, entries: {} }) });
    const f = await w.open();
    await f.sync();
    expect(shown(f)).toEqual(ALL);
  });
});

describe("a team whose key doesn't open", () => {
  beforeEach(() => autoVouchNewDevices(true));

  it.each([false, true])("is listed, stops the account-key change until it is deleted, and says where (signed lists: %s)", async (signed) => {
    const w = world();
    const a = await w.open(new MemoryStorage(), A, signed);
    await a.personal.saveItem(null, newItemPayload({ name: "Bank" }), null);
    const ops = await a.createTeam("Ops");
    await w.plantTeam();
    await a.sync();
    expect(await a.teamsThatDontOpen()).toMatchObject([{ id: T, role: "admin", memberCount: 1, way: "delete" }]);
    await expect(w.rotate(a)).rejects.toMatchObject({ code: "rotation_refused", message: expect.stringContaining("Teams that don't open") });
    await a.deleteTeam(T, "k");
    expect(await a.teamsThatDontOpen()).toEqual([]);
    expect(a.team(ops)).toBeDefined();
    expect((await w.rotate(a)).accountKeyVersion).toBe(2);
  });

  it("from an admin who sealed it to another key can be left", async () => {
    const w = world();
    const [a, b] = [await w.open(new MemoryStorage(), A, false), await w.open(new MemoryStorage(), B, false)];
    const id = await b.createTeam("Ops");
    await b.invite(id, "a@example.com");
    await a.acceptInvite((await a.invites())[0]!.id);
    await (await b.confirm(id, A)).commit();
    w.server.team(id).members.get(A)!.wrappedTeamKey = SEALED;
    await a.sync();
    expect(await a.teamsThatDontOpen()).toMatchObject([{ id, role: "member", way: "leave" }]);
    await a.leave(id);
    expect(await a.teamsThatDontOpen()).toEqual([]);
  });

  it("isn't one that is closed for another reason: no key sent, outside the allowed networks, or waiting", async () => {
    const w = world();
    const a = await w.open();
    const id = await a.createTeam("Ops");
    await a.sync();
    a.close();
    autoVouchNewDevices(false);
    const f = await w.open();
    await f.sync();
    expect(f.teams()).toEqual([]);
    expect(await f.teamsThatDontOpen()).toEqual([]);
    w.server.team(id).members.get(A)!.wrappedTeamKey = null;
    expect(await f.teamsThatDontOpen()).toEqual([]);
  });
});

describe("emptying the trash of My vault", () => {
  beforeEach(() => autoVouchNewDevices(true));

  it("leaves what a stolen session put there after the last sync, on every device", async () => {
    const w = world();
    const a = await w.open();
    const bank = await a.personal.saveItem(null, newItemPayload({ name: "Bank" }), null);
    await a.personal.deleteItem(await a.personal.saveItem(null, newItemPayload({ name: "Old" }), null));
    await a.sync();
    await w.server.client(A).deleteItem(bank);
    expect(await a.emptyPersonalTrash(AUTH)).toBe(1);
    expect(names(a)).toEqual(["Bank"]);
  });

  it("leaves an item another device repaired after this one said it can't be opened", async () => {
    const w = world();
    const a = await w.open();
    const bank = await a.personal.saveItem(null, newItemPayload({ name: "Bank" }), null);
    await a.sync();
    const b = await w.open();
    const rows = w.server.user(A).personal;
    rows.itemRows.set(bank, { ...rows.itemRows.get(bank)!, payloadEnc: "v1.AAAAAAAAAAAAAAAA.xx", revision: ++rows.revision });
    await b.sync();
    const closed = b.personal.undecryptable();
    expect(closed.itemIds).toEqual([bank]);
    await a.sync();
    await a.sync();
    expect(await b.emptyPersonalTrash(AUTH, closed)).toBe(0);
    await a.sync();
    expect([names(a), names(b)]).toEqual([["Bank"], ["Bank"]]);
  });
});
