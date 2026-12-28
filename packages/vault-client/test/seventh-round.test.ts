import { describe, expect, it } from "vitest";
import { ApiError } from "@vault/api-client";
import { encrypt, encryptFolderName, encryptItem, generateKey, newItemPayload, openTeamKey, openUserKeys, utf8, wrapKey, type ItemPayload } from "@vault/core";
import { itemAad } from "../../core/src/item.js";
import { teamItemKeyAad } from "../../core/src/team.js";
import { MemoryStorage, Vault, VaultAccount, hidesHost, spaceApi, teamCrypto, type CheckSession } from "../src/index.js";
import { FakeApi, FakeServer } from "./fake-api.js";

// Security review 2026-12-25, seventh round.
const A = "0190a0a0-0000-7000-8000-0000000000a1";
const B = "0190a0a0-0000-7000-8000-0000000000b2";
const X = "0190a0a0-0000-7000-8000-0000000000c3";
const EMAIL: Record<string, string> = { [A]: "a@example.com", [B]: "b@example.com", [X]: "x@example.com" };
const id = (n: number) => `0190a0a0-0000-7000-8000-${String(n).padStart(12, "0")}`;
const AUTH = { authKey: "k" };

const readOut = (asker: CheckSession, reader: CheckSession) => asker.ask.map((i) => reader.groups[i]!);

function teams() {
  const server = new FakeServer();
  const keys: Record<string, Uint8Array> = {};
  for (const u of [A, B, X]) {
    server.addUser(u, EMAIL[u]!);
    keys[u] = generateKey();
  }
  const open = (u: string, storage = new MemoryStorage()) =>
    VaultAccount.open({ signedRosters: true, rotateSignKey: true, api: server.client(u), storage, userId: u, accountKey: keys[u]!, userKeys: server.user(u).keys });
  return { server, keys, open };
}

async function join(a: VaultAccount, m: VaultAccount, teamId: string, user: string) {
  await a.invite(teamId, EMAIL[user]!);
  await m.acceptInvite((await m.invites())[0]!.id);
  await m.sync();
  const c = await a.confirm(teamId, user);
  const s = await m.checkWithAdmin(teamId);
  expect(await s.submit(readOut(s, c))).toBe(true);
  expect(await c.submit(readOut(c, s))).toBe(true);
  await c.commit();
  await m.sync();
}

describe("junk in My vault, uploaded with a stolen session (it has no account key)", () => {
  async function world() {
    const server = new FakeServer();
    server.addUser(A, "a@example.com");
    const accountKey = generateKey();
    const open = () => VaultAccount.open({ signedRosters: true, api: server.client(A), storage: new MemoryStorage(), userId: A, accountKey, userKeys: server.user(A).keys });
    const a = await open();
    const keep = await a.personal.saveItem(null, newItemPayload({ name: "Keep" }), null);
    const trashed = await a.personal.saveItem(null, newItemPayload({ name: "Trashed" }), null);
    await a.personal.deleteItem(trashed);
    await a.sync();
    const space = server.user(A).personal;
    const junkKey = generateKey();
    space.seedItem({ id: id(1), folderId: null, ...(await encryptItem(junkKey, id(1), newItemPayload({ name: "x" }))), deletedAt: null });
    space.folderRows.set(id(2), { id: id(2), parentId: null, nameEnc: await encryptFolderName(junkKey, id(2), "x"), revision: ++space.revision, updatedAt: new Date().toISOString(), deletedAt: null });
    await a.sync();
    return { server, space, a, open, keep, trashed };
  }

  it("is told apart from what opens, and goes with the trash on every device", async () => {
    const w = await world();
    const other = await w.open();
    await other.sync();
    const junk = w.a.personal.undecryptable();
    expect(junk).toEqual({ itemIds: [id(1)], folderIds: [id(2)] });
    expect(await w.a.emptyPersonalTrash(AUTH, junk)).toBe(3);
    expect([...w.space.itemRows.keys()]).toEqual([w.keep]);
    expect(w.space.folderRows.size).toBe(0);
    for (const d of [w.a, other]) {
      await d.sync();
      expect(d.personal.items().map((i) => i.payload.name)).toEqual(["Keep"]);
      expect(d.personal.undecryptable()).toEqual({ itemIds: [], folderIds: [] });
    }
  });

  it("stays when it isn't named", async () => {
    const w = await world();
    expect(await w.a.emptyPersonalTrash(AUTH)).toBe(1);
    expect(new Set(w.space.itemRows.keys())).toEqual(new Set([w.keep, id(1)]));
  });

  it("isn't deleted by a device whose account key was replaced: nothing opens there", async () => {
    const w = await world();
    w.server.user(A).accountKeyVersion = 2;
    await expect(w.a.emptyPersonalTrash(AUTH, { itemIds: [w.keep], folderIds: [] })).rejects.toThrow(ApiError);
    expect(w.space.itemRows.has(w.keep)).toBe(true);
  });
});

describe("an item a team member nested thousands of levels deep", () => {
  it("doesn't stop the team's sync, nor the key change that removes them", async () => {
    const w = teams();
    const [a, b, x] = [await w.open(A), await w.open(B), await w.open(X)];
    const teamId = await a.createTeam("Ops");
    await join(a, b, teamId, B);
    await join(a, x, teamId, X);
    const vault = (m: VaultAccount) => m.team(teamId)!.vault;
    const router = await vault(a).saveItem(null, newItemPayload({ name: "Router", password: "r1" }), null);
    const bank = await vault(a).saveItem(null, newItemPayload({ name: "Bank", password: "old" }), null);
    for (const d of [a, b, x, a]) await d.sync();
    const password = (m: VaultAccount, item: string) => vault(m).items().find((i) => i.id === item)?.payload.password;

    // X's modified app saves the router under the save count it has, through the server's own route.
    const ref = { teamId, keyVersion: 1 };
    const teamKey = await openTeamKey(await openUserKeys(w.keys[X]!, w.server.user(X).keys!), w.server.team(teamId).members.get(X)!.wrappedTeamKey!, ref, X);
    const itemKey = generateKey();
    const seq = vault(x).items().find((i) => i.id === router)!.payload.editSeq!;
    const json = `{"v":1,"type":"login","name":"Router","password":"evil","editSeq":${seq},"x":${'{"0":'.repeat(4000)}1${"}".repeat(4000)}}`;
    await w.server.client(X).putItem(router, {
      teamId, keyVersion: 1, folderId: null, baseRevision: w.server.team(teamId).space.itemRows.get(router)!.revision,
      wrappedItemKey: await wrapKey(teamKey, itemKey, teamItemKeyAad(ref, router)), payloadEnc: await encrypt(itemKey, utf8(json), itemAad(router)),
    });
    await vault(b).saveItem(bank, { ...vault(b).items().find((i) => i.id === bank)!.payload, password: "NEW" }, null);
    await b.sync();
    for (let i = 0; i < 3; i++) await a.sync();
    expect(vault(a).status().consecutiveFailures).toBe(0);
    expect(password(a, bank)).toBe("NEW");
    // This device keeps the copy it has.
    expect(password(a, router)).toBe("r1");
    await a.remove(teamId, X);
    await a.sync();
    expect(w.server.team(teamId).members.has(X)).toBe(false);
    expect(w.server.team(teamId).space.keyVersion).toBe(2);
    await b.sync();
    expect(password(b, bank)).toBe("NEW");
  });
});

describe("a row whose copies can't be compared", () => {
  it("keeps the copy held here, and the rest of the pull goes in", async () => {
    const api = new FakeApi();
    api.teamId = id(9);
    const TEAM = { teamId: id(9), keyVersion: 1 };
    const key = generateKey();
    const real = teamCrypto(key, TEAM);
    let odd = false;
    // Something in an item that no check knows of yet makes comparing it throw.
    const crypto = Object.assign(Object.create(real) as typeof real, {
      decryptItem: async (i: string, w: string, e: string) => {
        const p = await real.decryptItem(i, w, e);
        return odd && p.name === "Odd" ? ({ ...p, toJSON: () => { throw new RangeError("too much"); } } as unknown as ItemPayload) : p;
      },
    });
    const v = await Vault.open({ api: spaceApi(api, id(9)), storage: new MemoryStorage(), crypto, spaceId: id(9), userId: A });
    const item = await v.saveItem(null, newItemPayload({ name: "Odd", password: "1" }), null);
    const fine = await v.saveItem(null, newItemPayload({ name: "Fine", password: "1" }), null);
    await v.sync();
    const again = async (i: string, name: string, editSeq: number) => {
      const row = api.itemRows.get(i)!;
      api.itemRows.set(i, { ...row, ...(await real.encryptItem(i, newItemPayload({ name, password: "2", editSeq, passwordHistory: [{ password: "1", changedAt: "2026-12-25T00:00:00.000Z" }] }))), revision: ++api.revision });
    };
    await again(item, "Odd", 1);
    await again(fine, "Fine", 2);
    odd = true;
    await v.sync();
    // The notice that the server's copy can't be opened, not a failed sync.
    expect(v.status()).toMatchObject({ consecutiveFailures: 0, lastError: { code: "unreadable_copy" } });
    expect(Object.fromEntries(v.items().map((i) => [i.payload.name, i.payload.password]))).toEqual({ Odd: "1", Fine: "2" });
  });
});

describe("hidesHost", () => {
  it("tells an address that reads like another one from one that doesn't", () => {
    for (const url of ["https://a.example/x", "HTTP://a.example:8080", "a.example:8080/x", "https://b\u00fccher.example", "https://a.example/b c?d=@e", "http://[::1]:80/"]) expect(hidesHost(url), url).toBe(false);
    for (const url of ["", "https://", "//a.example", "https:a.example", "https:80a.example", "https:///a.example", "https://b@a.example", "https://a.example\\@b.example", "https://b.example\n.a.example", "b.example\u3002a.example"]) expect(hidesHost(url), url).toBe(true);
  });
});

describe("an account that was closed while the server kept an answer", () => {
  /** An account whose next space list upload is answered when `release` is called. */
  async function held() {
    const server = new FakeServer();
    server.addUser(A, "a@example.com");
    const key = generateKey();
    const storage = new MemoryStorage();
    let hold: (() => Promise<void>) | null = null;
    const open = () => {
      const api = server.client(A);
      const put = api.putSpaceList.bind(api);
      api.putSpaceList = async (b) => {
        const res = await put(b);
        const h = hold;
        hold = null;
        await h?.();
        return res;
      };
      return VaultAccount.open({ api, storage, userId: A, accountKey: key, userKeys: server.user(A).keys });
    };
    const holdNext = () => {
      let release!: () => void;
      const wait = new Promise<void>((r) => (release = r));
      const reached = new Promise<void>((r) => (hold = () => (r(), wait)));
      return { release, reached };
    };
    return { server, storage, open, holdNext };
  }

  it("doesn't write its teams back after a sign-out removed everything", async () => {
    const w = await held();
    const a = await w.open();
    await a.sync();
    const h = w.holdNext();
    const creating = a.createTeam("Secret project").catch(() => undefined);
    await h.reached;
    a.close();
    await a.written();
    await w.storage.clear(A);
    h.release();
    await creating;
    expect(w.storage.teamsSnapshot(A)).toBeNull();
  });

  it("doesn't put its older record over that of the account opened after it", async () => {
    const w = await held();
    const first = await w.open();
    await first.sync();
    const h = w.holdNext();
    const creating = first.createTeam("One").catch(() => undefined);
    await h.reached;
    first.close();
    await first.written();
    const second = await w.open();
    await second.sync();
    await second.createTeam("Two");
    const stored = w.storage.teamsSnapshot(A);
    h.release();
    await creating;
    expect(w.storage.teamsSnapshot(A)).toEqual(stored);
  });

  it("says when what it was still writing is stored, so it can be removed after that", async () => {
    const w = await held();
    const a = await w.open();
    let finish!: () => void;
    const slow = new Promise<void>((r) => (finish = r));
    const save = w.storage.saveTeams.bind(w.storage);
    w.storage.saveTeams = async (u, r) => {
      await slow;
      await save(u, r);
    };
    const syncing = a.sync().catch(() => undefined);
    await new Promise((r) => setTimeout(r, 20));
    a.close();
    let done = false;
    const written = a.written().then(() => (done = true));
    await new Promise((r) => setTimeout(r, 20));
    expect(done).toBe(false);
    finish();
    await written;
    await w.storage.clear(A);
    await syncing;
    expect(w.storage.teamsSnapshot(A)).toBeNull();
  });
});
