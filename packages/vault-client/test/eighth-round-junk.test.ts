import { describe, expect, it } from "vitest";
import { encrypt, encryptTeamFolderName, encryptTeamItem, generateKey, newItemPayload, utf8, wrapKey, type TeamRef } from "@vault/core";
import { itemAad } from "../../core/src/item.js";
import { teamItemKeyAad } from "../../core/src/team.js";
import { MemoryStorage, VaultAccount, type CheckSession } from "../src/index.js";
import { FakeServer } from "./fake-api.js";

// Security review 2026-12-25, eighth round: junk in a team, written with a member's session (no team key).
const A = "0190a0a0-0000-7000-8000-0000000000a1";
const X = "0190a0a0-0000-7000-8000-0000000000c3";
const EMAIL: Record<string, string> = { [A]: "a@example.com", [X]: "x@example.com" };
const AUTH = { authKey: "k" };
const id = (n: number) => `0190a0a0-0000-7000-8000-${String(n).padStart(12, "0")}`;
const readOut = (asker: CheckSession, reader: CheckSession) => asker.ask.map((i) => reader.groups[i]!);

async function world() {
  const server = new FakeServer();
  const keys: Record<string, Uint8Array> = {};
  for (const u of [A, X]) {
    server.addUser(u, EMAIL[u]!);
    keys[u] = generateKey();
  }
  const open = (u: string) =>
    VaultAccount.open({ signedRosters: true, rotateSignKey: true, api: server.client(u), storage: new MemoryStorage(), userId: u, accountKey: keys[u]!, userKeys: server.user(u).keys });
  const [a, x] = [await open(A), await open(X)];
  const teamId = await a.createTeam("Ops");
  await a.invite(teamId, EMAIL[X]!);
  await x.acceptInvite((await x.invites())[0]!.id);
  await x.sync();
  const c = await a.confirm(teamId, X);
  const s = await x.checkWithAdmin(teamId);
  expect(await s.submit(readOut(s, c))).toBe(true);
  expect(await c.submit(readOut(c, s))).toBe(true);
  await c.commit();
  await x.sync();
  const space = server.team(teamId).space;
  /** An item and a folder nobody has the key of. */
  const junk = async (n: number) => {
    const key = generateKey();
    const ref = { teamId, keyVersion: 1 };
    await server.client(X).putItem(id(n), { teamId, keyVersion: 1, folderId: null, baseRevision: null, ...(await encryptTeamItem(key, ref, id(n), newItemPayload({ name: "x" }))) });
    await server.client(X).putFolder(id(100 + n), { teamId, keyVersion: 1, parentId: null, baseRevision: null, nameEnc: await encryptTeamFolderName(key, ref, id(100 + n), "x") });
  };
  const vault = (m: VaultAccount) => m.team(teamId)!.vault;
  const none = { itemIds: [], folderIds: [] };
  return { server, a, x, teamId, space, junk, vault, none };
}

describe("rows of a team that no key opens", () => {
  it("go when the admin asks for it, also after a removal, so the team takes new rows again", async () => {
    const w = await world();
    const keep = await w.vault(w.a).saveItem(null, newItemPayload({ name: "Keep" }), null);
    await w.a.sync();
    w.space.maxItems = 4;
    w.space.maxFolders = 3;
    for (const n of [1, 2, 3]) await w.junk(n);
    await w.a.sync();
    await w.a.remove(w.teamId, X);
    await w.a.sync();
    expect(w.space.keyVersion).toBe(2);
    const closed = w.a.undecryptable(w.teamId);
    expect(closed).toEqual({ itemIds: [id(1), id(2), id(3)], folderIds: [id(101), id(102), id(103)] });
    // The trash alone leaves them.
    expect(await w.a.emptyTrash(w.teamId)).toBe(0);
    expect(w.a.undecryptable(w.teamId)).toEqual(closed);

    expect(await w.a.emptyTrash(w.teamId, AUTH, closed)).toBe(6);
    expect([...w.space.itemRows.keys()]).toEqual([keep]);
    await w.vault(w.a).saveFolder(null, "New", null);
    await w.vault(w.a).saveItem(null, newItemPayload({ name: "New" }), null);
    await w.a.sync();
    expect(w.vault(w.a).rejected()).toEqual([]);
  });

  it("go on the other devices too, which neither bring them back nor call them items they had", async () => {
    const w = await world();
    await w.junk(1);
    await w.a.sync();
    await w.x.sync();
    expect(w.x.undecryptable(w.teamId).itemIds).toEqual([id(1)]);
    await w.a.emptyTrash(w.teamId, AUTH, w.a.undecryptable(w.teamId));
    await w.x.sync();
    await w.x.sync();
    expect(w.space.itemRows.size + w.space.folderRows.size).toBe(0);
    expect(w.vault(w.x).status()).toMatchObject({ pending: 0, rejected: 0, lastError: null });
  });

  it("are told apart from what opens, from what a newer app wrote, and from a row saved again meanwhile", async () => {
    const w = await world();
    const good = await w.vault(w.a).saveItem(null, newItemPayload({ name: "Good" }), null);
    const { key, ref } = (w.x as unknown as { currentKey(id: string): { key: Uint8Array; ref: TeamRef } }).currentKey(w.teamId);
    const put = (n: number, sealed: object, baseRevision: number | null) =>
      w.server.client(X).putItem(id(n), { teamId: w.teamId, keyVersion: 1, folderId: null, baseRevision, ...(sealed as { wrappedItemKey: string; payloadEnc: string }) });
    const itemKey = generateKey();
    await put(7, { wrappedItemKey: await wrapKey(key, itemKey, teamItemKeyAad(ref, id(7))), payloadEnc: await encrypt(itemKey, utf8('{"v":2,"type":"passkey"}'), itemAad(id(7))) }, null);
    await w.junk(1);
    await w.junk(2);
    await w.a.sync();
    const seen = w.a.undecryptable(w.teamId);
    expect(seen).toEqual({ itemIds: [id(1), id(2)], folderIds: [id(101), id(102)] });
    // This device hasn't heard of it yet when the admin confirms.
    await put(1, await encryptTeamItem(key, ref, id(1), newItemPayload({ name: "Repaired" })), w.space.itemRows.get(id(1))!.revision);
    expect(await w.a.emptyTrash(w.teamId, AUTH, { ...seen, itemIds: [...seen.itemIds, good] })).toBe(3);
    expect([...w.space.itemRows.keys()].sort()).toEqual([good, id(1), id(7)].sort());
  });

  it("are neither counted nor deleted while this device can't be sure", async () => {
    const w = await world();
    await w.junk(1);
    await w.a.sync();
    const seen = w.a.undecryptable(w.teamId);
    // Not reached: the list of this device may be old.
    w.space.offline = true;
    await expect(w.a.emptyTrash(w.teamId, AUTH, seen)).rejects.toMatchObject({ code: "not_synced" });
    w.space.offline = false;
    expect(w.space.itemRows.size).toBe(1);
    // The team is not trusted here.
    const spaces = (w.a as unknown as { spaces: Map<string, { trustState: string }> }).spaces;
    spaces.get(w.teamId)!.trustState = "waiting_check";
    expect(w.a.undecryptable(w.teamId)).toEqual(w.none);
    await expect(w.a.emptyTrash(w.teamId, AUTH, seen)).rejects.toMatchObject({ code: "team_unverified" });
    expect(w.space.itemRows.size).toBe(1);
  });
});

describe("emptying a team's trash", () => {
  it("deletes only what this device showed, and is signed", async () => {
    const w = await world();
    const saved: string[] = [];
    for (const name of ["Old", "Live"]) saved.push(await w.vault(w.a).saveItem(null, newItemPayload({ name }), null));
    const [old, live] = saved as [string, string];
    await w.a.sync();
    await w.vault(w.a).deleteItem(old);
    await w.a.sync();
    await w.x.sync();
    // Someone else moves a live item to the trash; this device hasn't heard of it.
    await w.vault(w.x).deleteItem(live);
    await w.x.sync();
    w.server.teamSignatures = true;
    expect(await w.a.emptyTrash(w.teamId)).toBe(1);
    expect(w.server.signers.has(A)).toBe(true);
    expect(w.space.itemRows.has(old)).toBe(false);
    expect(w.space.itemRows.has(live)).toBe(true);
  });

  it("with rows that don't open neither", async () => {
    const w = await world();
    const live = await w.vault(w.a).saveItem(null, newItemPayload({ name: "Live" }), null);
    await w.junk(1);
    await w.a.sync();
    await w.x.sync();
    await w.vault(w.x).deleteItem(live);
    await w.x.sync();
    expect(await w.a.emptyTrash(w.teamId, AUTH, w.a.undecryptable(w.teamId))).toBe(2);
    expect(w.space.itemRows.has(live)).toBe(true);
  });
});
