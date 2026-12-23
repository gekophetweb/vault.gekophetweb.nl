import { describe, expect, it } from "vitest";
import { generateKey, newItemPayload } from "@vault/core";
import { MemoryStorage, VaultAccount } from "../src/index.js";
import { FakeServer } from "./fake-api.js";

/*
 * Security review 2026-12-23, last round: a server that leaves an extra vault (or a team) out of the list once makes this
 * device drop its copy. The save counts stay, so an older save served once the vault is back is told.
 */
const A = "0190a0a0-0000-7000-8000-0000000000a1";
const RETURNED = "older_copy_returned";
const login = (password: string) => newItemPayload({ name: "Bank", password });

describe.each(["personal", "team"] as const)("a %s vault the server hides for one sync", (kind) => {
  async function setup() {
    const server = new FakeServer();
    server.addUser(A, "a@example.com");
    const accountKey = generateKey();
    const open = (storage: MemoryStorage) => VaultAccount.open({ signedRosters: true, api: server.client(A), storage, userId: A, accountKey, userKeys: server.user(A).keys });
    const storage = new MemoryStorage();
    const a = await open(storage);
    const id = kind === "personal" ? await a.createVault("Mine") : await a.createTeam("Ops");
    const vault = () => a.team(id)!.vault;
    const item = await vault().saveItem(null, login("OLD"), null);
    const folder = await vault().saveFolder(null, "Old", null);
    await a.sync();
    const space = server.team(id).space;
    const old = structuredClone(space.itemRows.get(item)!);
    const oldFolder = structuredClone(space.folderRows.get(folder)!);
    await vault().saveItem(item, login("NEW"), null);
    await a.sync();
    const hidden = server.teams.get(id)!;
    const hide = () => server.teams.delete(id);
    const show = () => server.teams.set(id, hidden);
    const serveOld = () => space.itemRows.set(item, { ...old, revision: ++space.revision });
    const back = async (x: VaultAccount) => {
      await x.sync();
      expect(x.rejoinedTeams()).toEqual([id]);
      await x.acknowledgeTeam(id);
      return x.team(id)!.vault;
    };
    return { server, a, id, item, folder, oldFolder, space, storage, open, hide, show, serveOld, back };
  }

  it("an older save in it is told, also after a restart while it was hidden", async () => {
    for (const restart of [false, true]) {
      const { a, item, storage, open, hide, show, serveOld, back } = await setup();
      hide();
      await a.sync();
      if (restart) a.close();
      const x = restart ? await open(storage) : a;
      show();
      serveOld();
      const v = await back(x);
      expect(v.items().find((i) => i.id === item)?.payload.editSeq).toBe(1);
      expect(v.status().lastError?.code, `restart ${restart}`).toBe(RETURNED);
      // Saved again it counts above the copy that was dropped.
      await v.saveItem(item, login("CHECKED"), null);
      await v.sync();
      expect(v.status().lastError).toBeNull();
      expect(v.items().find((i) => i.id === item)?.payload.editSeq).toBe(3);
    }
  });

  it("nothing is said when it comes back as it was, and the kept counts go", async () => {
    const { a, id, storage, hide, show, back } = await setup();
    hide();
    await a.sync();
    // Only counts stay on the device meanwhile.
    expect(JSON.stringify(storage.teamsSnapshot(A))).not.toContain("payloadEnc");
    expect(storage.teamsSnapshot(A)!.droppedCounts?.map((d) => d.teamId)).toEqual([id]);
    show();
    const v = await back(a);
    expect(v.status().lastError).toBeNull();
    expect(storage.teamsSnapshot(A)!.droppedCounts ?? []).toEqual([]);
    expect((await storage.load(A, id))!.dropped).toBeUndefined();
  });

  it("hidden twice before the user takes it back", async () => {
    const { a, hide, show, serveOld, back } = await setup();
    hide();
    await a.sync();
    show();
    await a.sync();
    hide();
    await a.sync();
    show();
    serveOld();
    expect((await back(a)).status().lastError?.code).toBe(RETURNED);
  });

  it("the user's own delete keeps nothing", async () => {
    const { a, id, storage } = await setup();
    await a.deleteTeam(id, "x".repeat(43));
    expect(storage.teamsSnapshot(A)!.droppedCounts ?? []).toEqual([]);
  });
});

it("a personal vault hidden while this device is locked", async () => {
  const server = new FakeServer();
  server.addUser(A, "a@example.com");
  const accountKey = generateKey();
  const storage = new MemoryStorage();
  const a = await VaultAccount.open({ signedRosters: true, api: server.client(A), storage, userId: A, accountKey, userKeys: server.user(A).keys });
  const id = await a.createVault("Mine");
  const item = await a.team(id)!.vault.saveItem(null, login("OLD"), null);
  await a.sync();
  const space = server.team(id).space;
  const old = structuredClone(space.itemRows.get(item)!);
  await a.team(id)!.vault.saveItem(item, login("NEW"), null);
  await a.sync();
  a.lock();
  const hidden = server.teams.get(id)!;
  server.teams.delete(id);
  await a.sync();
  server.teams.set(id, hidden);
  space.itemRows.set(item, { ...old, revision: ++space.revision });
  await a.sync();
  await a.unlock(accountKey, server.user(A).keys!);
  await a.acknowledgeTeam(id);
  expect(a.team(id)!.vault.status().lastError?.code).toBe(RETURNED);
});
