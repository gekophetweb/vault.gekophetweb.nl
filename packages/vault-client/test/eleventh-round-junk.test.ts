import { describe, expect, it } from "vitest";
import { createTeamKey, encryptTeamItem, generateKey, newItemPayload, type KdfParams } from "@vault/core";
import {
  MemoryStorage,
  OLDER_KEY_COPY_MESSAGE,
  Vault,
  VaultAccount,
  moveCacheToNewKey,
  personalCrypto,
  rotateAccountKey,
  spaceApi,
  teamCrypto,
  unsyncedCount,
  type CheckSession,
  GONE_COPY_MESSAGE,
} from "../src/index.js";
import { FakeApi, FakeServer } from "./fake-api.js";

// Security review 2026-12-26, eleventh round, findings 1 and 2: someone with only a session (no key, no password) saves junk
// over items. Any device that still has the good copy puts it right, in every kind of vault, in the trash too.
const A = "0190a0a0-0000-7000-8000-0000000000a1";
const X = "0190a0a0-0000-7000-8000-0000000000c3";
const TEAM = "0190a0a0-0000-7000-8000-0000000000e5";
const EMAIL: Record<string, string> = { [A]: "a@example.com", [X]: "x@example.com" };
const FAST: KdfParams = { alg: "argon2id", memoryKiB: 1024, iterations: 1, parallelism: 1 };
const c = (n: number) => "A".repeat(n);
const JUNK = `v1.${c(16)}.${c(40)}`;
const readOut = (asker: CheckSession, reader: CheckSession) => asker.ask.map((i) => reader.groups[i]!);
const live = (v: Vault) => v.items().filter((i) => i.deletedAt === null).map((i) => i.payload.name).sort();
const trash = (v: Vault) => v.items().filter((i) => i.deletedAt !== null).map((i) => i.payload.name).sort();

type Kind = "mine" | "team" | "extra";
async function world(kind: Kind) {
  const server = new FakeServer();
  const keys: Record<string, Uint8Array> = {};
  const stores: Record<string, MemoryStorage> = {};
  for (const u of [A, X]) {
    server.addUser(u, EMAIL[u]!);
    keys[u] = generateKey();
    stores[u] = new MemoryStorage();
  }
  const open = (u: string, storage = stores[u]!) =>
    VaultAccount.open({ signedRosters: true, rotateSignKey: true, api: server.client(u), storage, userId: u, accountKey: keys[u]!, userKeys: server.user(u).keys });
  const [a, x] = [await open(A), await open(X)];
  let teamId: string | null = null;
  if (kind === "team") {
    teamId = await a.createTeam("Ops");
    await a.invite(teamId, EMAIL[X]!);
    await x.acceptInvite((await x.invites())[0]!.id);
    await x.sync();
    const cs = await a.confirm(teamId, X);
    const s = await x.checkWithAdmin(teamId);
    expect(await s.submit(readOut(s, cs))).toBe(true);
    expect(await cs.submit(readOut(cs, s))).toBe(true);
    await cs.commit();
    await x.sync();
  }
  if (kind === "extra") teamId = await a.createVault("Work");
  const vault = (m: VaultAccount) => (teamId ? m.team(teamId)!.vault! : m.personal);
  const space = teamId ? server.team(teamId).space : server.user(A).personal;
  for (const name of ["Bank", "Mail"]) await vault(a).saveItem(null, newItemPayload({ name, password: "pw-" + name }), null);
  for (let n = 0; n < 2; n++) {
    await a.sync();
    await x.sync();
  }
  // The thief: a copy of a session's tokens.
  const thief = server.client(kind === "team" ? X : A);
  const junk = async (andTrash: boolean) => {
    for (const i of [...space.itemRows.values()]) {
      await thief.putItem(i.id, { ...(teamId ? { teamId, keyVersion: space.keyVersion } : { accountKeyVersion: 1 }), folderId: null, wrappedItemKey: JUNK, payloadEnc: JUNK, baseRevision: i.revision } as never);
      if (andTrash) await thief.deleteItem(i.id, teamId ? { teamId } : undefined);
    }
  };
  const left = () => [...space.itemRows.values()].filter((i) => i.payloadEnc === JUNK).length;
  const fresh = async () => {
    const d = await open(A, new MemoryStorage());
    await d.sync();
    return vault(d);
  };
  return { server, a, x, stores, vault, space, junk, left, fresh, keys };
}

describe.each(["mine", "team", "extra"] as const)("junk saved over items (%s)", (kind) => {
  it("is replaced by the good copy a device still has, at its next sync", async () => {
    const w = await world(kind);
    await w.junk(false);
    await w.a.sync();
    expect(w.left()).toBe(0);
    expect(w.vault(w.a).status()).toMatchObject({ pending: 0, rejected: 0, warning: { code: "rolled_back" } });
    expect(live(await w.fresh())).toEqual(["Bank", "Mail"]);
  });

  it("and then trashed: put right in the trash, so a new device can restore it", async () => {
    const w = await world(kind);
    await w.junk(true);
    await w.a.sync();
    expect(w.left()).toBe(0);
    expect(await unsyncedCount(w.stores[A]!, A, w.a)).toBe(0);
    const f = await w.fresh();
    expect([live(f), trash(f)]).toEqual([[], ["Bank", "Mail"]]);
    expect([live(w.vault(w.a)), trash(w.vault(w.a))]).toEqual([[], ["Bank", "Mail"]]);
  });

  it("counts as not sent while the server can't be reached, also after a restart", async () => {
    const w = await world(kind);
    await w.junk(true);
    w.space.writesFail = true;
    await w.a.sync();
    expect(w.left()).toBe(2);
    expect(await unsyncedCount(w.stores[A]!, A, w.a)).toBeGreaterThanOrEqual(2);
    expect(await unsyncedCount(w.stores[A]!, A, null)).toBeGreaterThanOrEqual(2);
    w.space.writesFail = false;
    await w.a.sync();
    expect(w.left()).toBe(0);
  });
});

describe("two devices that both have the good copies", () => {
  it.each([false, true])("make no conflict copies of them (trashed: %s)", async (andTrash) => {
    const w = await world("team");
    await w.junk(andTrash);
    await Promise.all([w.a.sync(), w.x.sync()]);
    for (let n = 0; n < 3; n++) {
      await w.a.sync();
      await w.x.sync();
    }
    expect(w.left()).toBe(0);
    expect(w.space.itemRows.size).toBe(2);
    for (const m of [w.a, w.x]) expect((andTrash ? trash : live)(w.vault(m))).toEqual(["Bank", "Mail"]);
  });
});

describe("what the user did on the device meanwhile", () => {
  it("restored: it ends up live", async () => {
    const w = await world("mine");
    await w.junk(true);
    w.space.writesFail = true;
    await w.a.sync();
    for (const i of w.a.personal.items()) await w.a.personal.restoreItem(i.id);
    w.space.writesFail = false;
    await w.a.sync();
    expect(live(await w.fresh())).toEqual(["Bank", "Mail"]);
  });

  it("trashed while the server still had live junk: it ends up in the trash, without conflict copies", async () => {
    const w = await world("mine");
    await w.junk(false);
    w.space.writesFail = true;
    for (const i of w.a.personal.items()) await w.a.personal.deleteItem(i.id);
    await w.a.sync();
    w.space.writesFail = false;
    await w.a.sync();
    const f = await w.fresh();
    expect([live(f), trash(f)]).toEqual([[], ["Bank", "Mail"]]);
  });
});

describe("a team whose key changed", () => {
  const ref = (keyVersion: number) => ({ teamId: TEAM, keyVersion });
  const team = async () => {
    const api = new FakeApi();
    api.teamId = TEAM;
    const [k1, k2] = [createTeamKey(), createTeamKey()];
    const storage = new MemoryStorage();
    const v = await Vault.open({ api: spaceApi(api as never, TEAM), storage, userId: A, spaceId: TEAM, crypto: teamCrypto(k1, ref(1)) });
    const id = await v.saveItem(null, newItemPayload({ name: "Bank" }), null);
    await v.sync();
    return { api, v, id, k1, k2 };
  };
  const sent = (api: FakeApi) => api.calls.filter((x) => x.startsWith("putItem")).length;

  it("rows this device can't open yet are never written over with its older copies", async () => {
    const { api, v, id, k2 } = await team();
    const before = sent(api);
    api.rotate(2, { items: [{ id, ...(await encryptTeamItem(k2, ref(2), id, newItemPayload({ name: "Newer", editSeq: 9 }))) }] });
    for (let n = 0; n < 3; n++) await v.sync();
    expect(sent(api)).toBe(before);
    await v.unlock(teamCrypto(k2, ref(2)));
    await v.sync();
    expect(live(v)).toEqual(["Newer"]);
  });

  it("nor when the server doesn't say under which key they are (an older one)", async () => {
    const { api, v, id } = await team();
    api.silentOnKey = true;
    api.itemRows.set(id, { ...api.itemRows.get(id)!, wrappedItemKey: JUNK, payloadEnc: JUNK, revision: ++api.revision });
    const before = sent(api);
    for (let n = 0; n < 3; n++) await v.sync();
    expect(sent(api)).toBe(before);
    expect(live(v)).toEqual(["Bank"]);
    expect(v.status().warning?.code).toBe("unreadable_copy");
  });

  it("while junk was carried along: the good copy from before waits for the user, and saving it puts it right", async () => {
    const { api, v, id, k1, k2 } = await team();
    // Another device, without the good copy, changed the key: what it couldn't open went along as it was.
    api.rotate(2, { items: [{ id, wrappedItemKey: JUNK, payloadEnc: JUNK }] });
    const before = sent(api);
    await v.unlock(teamCrypto(k2, ref(2)), { previous: [teamCrypto(k1, ref(1))] });
    for (let n = 0; n < 2; n++) await v.sync();
    // Someone who was removed may have made it: not re-encrypted for everyone without being asked.
    expect(sent(api)).toBe(before);
    expect(v.rejected()).toMatchObject([{ id, op: "putItem", message: OLDER_KEY_COPY_MESSAGE }]);
    expect(live(v)).toEqual(["Bank"]);
    await v.saveItem(id, v.items()[0]!.payload, null);
    await v.sync();
    expect(v.status()).toMatchObject({ pending: 0, rejected: 0 });
    const other = await Vault.open({ api: spaceApi(api as never, TEAM), storage: new MemoryStorage(), userId: X, spaceId: TEAM, crypto: teamCrypto(k2, ref(2)) });
    await other.sync();
    expect(live(other)).toEqual(["Bank"]);
  });
});

describe("the vault was re-encrypted on another device, which only had junk for the items", () => {
  const rekeyed = async (andTrash: boolean) => {
    const w = await world("mine");
    w.a.close();
    await w.junk(andTrash);
    const key = w.keys[A]!;
    const browser = await VaultAccount.open({ signedRosters: true, rotateSignKey: true, api: w.server.client(A), storage: new MemoryStorage(), userId: A, accountKey: key, userKeys: w.server.user(A).keys });
    await browser.sync();
    const r = await rotateAccountKey({
      api: w.server.client(A), userId: A, email: EMAIL[A]!, accountKey: key, accountKeyVersion: 1, askAgainMs: 0,
      password: "correct horse battery staple", kdf: FAST, currentAuthKey: c(43), userKeys: w.server.user(A).keys!, held: () => browser.heldForRotation(),
      rotateSignKey: true, handovers: (n, o) => browser.handoverLists(n, o), recordFormerSignKey: (k) => browser.addFormerSignKey(k),
    });
    const storage = w.stores[A]!;
    const open = () => Vault.open({ api: spaceApi(w.server.client(A) as never, null), storage, userId: A, spaceId: "personal", crypto: personalCrypto(r.accountKey) });
    return { w, r, key, storage, open };
  };

  it.each([false, true])("the good copies of another device wait for the user, and survive a restart (trashed: %s)", async (andTrash) => {
    const { r, key, storage, open } = await rekeyed(andTrash);
    // Halfway through a crash, it runs again.
    for (let n = 0; n < 2; n++) expect(await moveCacheToNewKey(storage, A, key, r.accountKey)).toEqual({ lost: 0 });
    let v = await open();
    await v.sync();
    expect(v.items().map((i) => i.payload.name).sort()).toEqual(["Bank", "Mail"]);
    expect(v.rejected().map((x) => x.message)).toEqual([OLDER_KEY_COPY_MESSAGE, OLDER_KEY_COPY_MESSAGE]);
    v.close();
    v = await open();
    await v.sync();
    expect(v.items().map((i) => i.payload.name).sort()).toEqual(["Bank", "Mail"]);
    expect(v.status().rejected).toBe(2);
  });

  it("an item the server has a good copy of isn't asked about; one it doesn't have any more is (security audit 2026-12-27, finding 7)", async () => {
    const { w, r, key, storage, open } = await rekeyed(false);
    const [first, second] = [...w.space.itemRows.values()];
    w.space.itemRows.set(first!.id, { ...first!, ...(await personalCrypto(r.accountKey).encryptItem(first!.id, newItemPayload({ name: "Newer", editSeq: 9, passwordHistory: ["Bank", "Mail"].map((n) => ({ password: "pw-" + n, changedAt: "2026-12-26T00:00:00.000Z" })) }))), revision: ++w.space.revision });
    w.space.purge(second!.id);
    await moveCacheToNewKey(storage, A, key, r.accountKey);
    const v = await open();
    await v.sync();
    expect(live(v)).toEqual(["Mail", "Newer"]);
    expect(v.rejected()).toMatchObject([{ id: second!.id, message: GONE_COPY_MESSAGE }]);
    expect(storage.snapshot(A, "personal")!.former).toBeUndefined();
  });

  it("a pull while locked keeps them for the next one", async () => {
    const { r, key, storage, open } = await rekeyed(false);
    await moveCacheToNewKey(storage, A, key, r.accountKey);
    const v = await open();
    v.lock();
    await v.sync();
    await v.unlock(personalCrypto(r.accountKey));
    await v.sync();
    expect(v.rejected()).toHaveLength(2);
  });
});
