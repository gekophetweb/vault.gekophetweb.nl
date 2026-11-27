import { describe, expect, it } from "vitest";
import {
  createTeamKey,
  decryptTeamItem,
  encryptTeamItem,
  generateKey,
  newItemPayload,
  toB64url,
  type ItemPayload,
  type TeamRef,
} from "@vault/core";
import {
  CONFLICT_FIELD,
  MemoryStorage,
  Vault,
  personalCrypto,
  spaceApi,
  teamCrypto,
  type CachedVault,
  type DecryptedItem,
  type SpaceCrypto,
} from "../src/index.js";
import { FakeApi } from "./fake-api.js";

const USER = "0190a0a0-0000-7000-8000-0000000000aa";
const TEAM = "0190a0a0-0000-7000-8000-0000000000ee";
const ref = (keyVersion: number): TeamRef => ({ teamId: TEAM, keyVersion });

const login = (name: string, extra: Partial<Parameters<typeof newItemPayload>[0]> = {}): ItemPayload =>
  newItemPayload({ name, ...extra });

function teamApi(): FakeApi {
  const api = new FakeApi();
  api.teamId = TEAM;
  return api;
}

function openTeam(api: FakeApi, crypto: SpaceCrypto, storage = new MemoryStorage()): Promise<Vault> {
  return Vault.open({ api: spaceApi(api, TEAM), storage, crypto, spaceId: TEAM, userId: USER });
}

const byName = (v: Vault, name: string): DecryptedItem | undefined =>
  v.items().find((i) => i.payload.name === name);
const conflictCopies = (v: Vault) => v.items().filter((i) => i.conflictOf !== undefined);

/** What the server holds for `id`, decrypted with a team key of version `keyVersion`. */
async function serverPayload(api: FakeApi, key: Uint8Array, keyVersion: number, id: string): Promise<ItemPayload> {
  const row = api.itemRows.get(id)!;
  return decryptTeamItem(key, ref(keyVersion), id, row.wrappedItemKey, row.payloadEnc);
}

/** Rotates the fake team to key version 2: every item is re-encrypted under `key2` (as an admin's client would). */
async function rotate(api: FakeApi, key1: Uint8Array, key2: Uint8Array): Promise<void> {
  const items = [];
  for (const id of api.itemRows.keys()) {
    const payload = await serverPayload(api, key1, 1, id);
    items.push({ id, ...(await encryptTeamItem(key2, ref(2), id, payload)) });
  }
  api.rotate(2, { items });
}

describe("team vault", () => {
  it("saves and syncs through the team's sync and writes, encrypted with the team key", async () => {
    const api = teamApi();
    const key = createTeamKey();
    const storage = new MemoryStorage();
    const a = await openTeam(api, teamCrypto(key, ref(1)), storage);
    const folderId = await a.saveFolder(null, "Ops", null);
    const id = await a.saveItem(null, login("DB", { password: "s3cret" }), folderId);
    await a.sync();

    expect(a.status()).toMatchObject({ pending: 0, lastError: null });
    expect(api.calls).toContain("teamSync");
    expect(api.calls).not.toContain("sync");
    expect(api.writeSpaces).toEqual([
      { call: "putFolder " + folderId, teamId: TEAM, keyVersion: 1 },
      { call: "putItem " + id, teamId: TEAM, keyVersion: 1 },
    ]);
    expect((await serverPayload(api, key, 1, id)).password).toBe("s3cret");
    const cached = JSON.stringify(storage.all());
    expect(cached).not.toContain("s3cret");
    expect(cached).not.toContain(toB64url(key));
    expect(storage.snapshot(USER, TEAM)?.spaceId).toBe(TEAM);
    expect(storage.snapshot(USER)).toBeNull();

    const b = await openTeam(api, teamCrypto(key, ref(1)));
    await b.sync();
    expect(byName(b, "DB")).toMatchObject({ id, folderId });
    expect(b.folders().map((f) => f.name)).toEqual(["Ops"]);
    await b.deleteItem(id);
    await b.sync();
    expect(api.writeSpaces.at(-1)).toEqual({ call: "deleteItem " + id, teamId: TEAM, keyVersion: null });
    expect(api.itemRows.get(id)?.deletedAt).not.toBeNull();
  });

  it("a 409 makes the conflict copy in the same team, through the team key", async () => {
    const api = teamApi();
    const key = createTeamKey();
    const a = await openTeam(api, teamCrypto(key, ref(1)));
    const b = await openTeam(api, teamCrypto(key, ref(1)));
    const id = await a.saveItem(null, login("Shared", { password: "v1" }), null);
    await a.sync();
    await b.sync();

    await b.saveItem(id, login("Shared", { password: "theirs" }), null);
    await b.sync();
    await a.saveItem(id, login("Shared", { password: "mine" }), null);
    await a.sync();

    expect(a.status()).toMatchObject({ pending: 0, lastError: null });
    const copies = conflictCopies(a);
    expect(copies).toHaveLength(1);
    const copy = copies[0]!;
    expect(copy).toMatchObject({ conflictOf: id, payload: { password: "mine" } });
    expect(api.writeSpaces.at(-1)).toEqual({ call: "putItem " + copy.id, teamId: TEAM, keyVersion: 1 });
    const onServer = await serverPayload(api, key, 1, copy.id);
    expect(onServer.fields.find((f) => f.name === CONFLICT_FIELD)?.value).toBe(id);
    expect((await serverPayload(api, key, 1, id)).password).toBe("theirs");
    await b.sync();
    expect(conflictCopies(b).map((c) => c.payload.password)).toEqual(["mine"]);
  });
});

describe("stale key version", () => {
  it("a 409 for a stale keyVersion pulls in full, then re-puts under the new key after unlock", async () => {
    const api = teamApi();
    const key1 = createTeamKey();
    const key2 = createTeamKey();
    const a = await openTeam(api, teamCrypto(key1, ref(1)));
    const x = await a.saveItem(null, login("X"), null);
    await a.sync();
    await a.saveItem(x, login("X", { password: "edited" }), null);
    const y = await a.saveItem(null, login("Y"), null);
    await rotate(api, key1, key2);

    const callsBefore = api.calls.length;
    await a.sync();
    expect(a.status()).toMatchObject({ pending: 2, consecutiveFailures: 0 });
    expect(a.status().lastError?.code).toBe("stale_key");
    expect(api.syncSince.at(-1)).toBe(0); // a full pull
    expect(api.calls.slice(callsBefore)).not.toContain("putItem " + y);
    expect(conflictCopies(a)).toEqual([]);

    // Until the new key comes, a sync does not send the stale writes again.
    const callsStale = api.calls.length;
    await a.sync();
    expect(api.calls.slice(callsStale).filter((c) => c.startsWith("putItem"))).toEqual([]);

    await a.unlock(teamCrypto(key2, ref(2)));
    expect(a.pendingWrites().map((w) => (w.op === "putItem" ? w.body.keyVersion : null))).toEqual([2, 2]);
    await a.sync();
    expect(a.status()).toMatchObject({ pending: 0, rejected: 0, lastError: null });
    expect((await serverPayload(api, key2, 2, x)).password).toBe("edited");
    expect((await serverPayload(api, key2, 2, y)).name).toBe("Y");
    expect(conflictCopies(a)).toEqual([]);
    expect(a.items().map((i) => i.payload.name).sort()).toEqual(["X", "Y"]);
    expect(a.unsupported()).toEqual([]);
  });

  it("the new key handed over before any 409 (seen in the personal sync first) also re-puts without a copy", async () => {
    const api = teamApi();
    const key1 = createTeamKey();
    const key2 = createTeamKey();
    const a = await openTeam(api, teamCrypto(key1, ref(1)));
    const x = await a.saveItem(null, login("X"), null);
    await a.sync();
    await a.saveItem(x, login("X", { password: "edited" }), null);
    await rotate(api, key1, key2);

    await a.unlock(teamCrypto(key2, ref(2)));
    await a.sync();
    expect(a.status()).toMatchObject({ pending: 0, rejected: 0, lastError: null });
    expect((await serverPayload(api, key2, 2, x)).password).toBe("edited");
    expect(conflictCopies(a)).toEqual([]);
    expect(a.items().map((i) => i.payload.password)).toEqual(["edited"]);
  });

  it("an edit that also lost to a remote edit before the rotation becomes a conflict copy", async () => {
    const api = teamApi();
    const key1 = createTeamKey();
    const key2 = createTeamKey();
    const a = await openTeam(api, teamCrypto(key1, ref(1)));
    const b = await openTeam(api, teamCrypto(key1, ref(1)));
    const x = await a.saveItem(null, login("X", { password: "v1" }), null);
    await a.sync();
    await b.sync();
    await b.saveItem(x, login("X", { password: "theirs" }), null);
    await b.sync();
    await a.saveItem(x, login("X", { password: "mine" }), null);
    await rotate(api, key1, key2);

    await a.sync();
    expect(a.status().lastError?.code).toBe("stale_key");
    await a.unlock(teamCrypto(key2, ref(2)));
    await a.sync();
    expect(a.status()).toMatchObject({ pending: 0, lastError: null });
    expect((await serverPayload(api, key2, 2, x)).password).toBe("theirs");
    expect(conflictCopies(a).map((c) => c.payload.password)).toEqual(["mine"]);
  });

  it("stale writes that the old key can no longer open (locked in between) are refused, not dropped", async () => {
    const api = teamApi();
    const key1 = createTeamKey();
    const key2 = createTeamKey();
    const a = await openTeam(api, teamCrypto(key1, ref(1)));
    const y = await a.saveItem(null, login("Y"), null);
    await rotate(api, key1, key2);
    a.lock();
    await a.unlock(teamCrypto(key2, ref(2)));
    expect(a.status()).toMatchObject({ pending: 0, rejected: 1 });
    expect(a.rejected()[0]).toMatchObject({ id: y, op: "putItem" });
  });
});

describe("locking a team vault", () => {
  it("lock() wipes the team key bytes held by the space crypto (and unlock wipes the replaced one)", async () => {
    const key = createTeamKey();
    const original = key.slice();
    const c1 = teamCrypto(key, ref(1));
    const probe = await c1.encryptItem("0190a0a0-0000-7000-8000-0000000000f1", login("Probe"));
    const read = (c: SpaceCrypto) =>
      c.decryptItem("0190a0a0-0000-7000-8000-0000000000f1", probe.wrappedItemKey, probe.payloadEnc);
    const v = await openTeam(teamApi(), c1);
    await expect(read(c1)).resolves.toMatchObject({ name: "Probe" });
    v.lock();
    await v.idle();
    await expect(read(c1)).rejects.toThrow();
    expect(key).toEqual(original); // the caller's own copy is theirs to wipe

    const c2 = teamCrypto(key, ref(1));
    await v.unlock(c2);
    const c3 = teamCrypto(key, ref(1));
    await v.unlock(c3);
    await v.idle();
    await expect(read(c2)).rejects.toThrow();
    await expect(read(c3)).resolves.toMatchObject({ name: "Probe" });
  });
});

describe("per-space storage", () => {
  it("an old single-space cache loads as the personal space; removeSpace deletes only that space", async () => {
    const accountKey = generateKey();
    const api = new FakeApi();
    const first = new MemoryStorage();
    const p1 = await Vault.open({ api, storage: first, crypto: personalCrypto(accountKey), spaceId: "personal", userId: USER });
    await p1.saveItem(null, login("Mine"), null);
    const legacy = first.snapshot(USER)! as CachedVault & { spaceId?: string };
    delete legacy.spaceId;

    const storage = new MemoryStorage([legacy]);
    expect(await storage.listSpaces(USER)).toEqual(["personal"]);
    const personal = await Vault.open({ api, storage, crypto: personalCrypto(accountKey), spaceId: "personal", userId: USER });
    expect(byName(personal, "Mine")).toBeDefined();
    expect(personal.status().pending).toBe(1);

    const team = await openTeam(teamApi(), teamCrypto(createTeamKey(), ref(1)), storage);
    expect(team.items()).toEqual([]);
    await team.saveItem(null, login("Ours"), null);
    expect((await storage.listSpaces(USER)).sort()).toEqual(["personal", TEAM].sort());
    expect(await Vault.peekStatus(storage, USER, TEAM)).toEqual({ pending: 1, rejected: 0 });
    expect(await Vault.peekStatus(storage, USER)).toEqual({ pending: 1, rejected: 0 });

    await storage.removeSpace(USER, TEAM);
    expect(await storage.load(USER, TEAM)).toBeNull();
    expect((await storage.load(USER, "personal"))?.pending).toHaveLength(1);
    expect(await storage.listSpaces(USER)).toEqual(["personal"]);
    expect(await storage.listUsers()).toEqual([USER]);

    await storage.save(USER, TEAM, storage.snapshot(USER)!);
    await storage.clear(USER);
    expect(await storage.listUsers()).toEqual([]);
  });
});
