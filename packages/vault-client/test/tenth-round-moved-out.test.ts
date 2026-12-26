import { beforeEach, describe, expect, it } from "vitest";
import { generateKey, newItemPayload, type KdfParams } from "@vault/core";
import { MemoryStorage, VaultAccount, rotateAccountKey, unsyncedCount } from "../src/index.js";
import { FakeServer, autoVouchNewDevices } from "./fake-api.js";

// Security review 2026-12-26, tenth round, finding 2: someone with only a session (no password, no account key) makes a team
// and moves every item of My vault into it, with junk as its new ciphertext. A device that still had the items kept them, but
// didn't send them again: a full sync or a sign-out then dropped the only copy.
const A = "0190a0a0-0000-7000-8000-0000000000a1";
const T = "0190a0a0-0000-7000-8000-00000000dead";
const FAST: KdfParams = { alg: "argon2id", memoryKiB: 1024, iterations: 1, parallelism: 1 };
const x = (n: number) => "A".repeat(n);
const JUNK = `v1.${x(16)}.${x(40)}`;
const names = (v: VaultAccount) => v.personal.items().filter((i) => i.deletedAt === null).map((i) => i.payload.name).sort();

async function world() {
  const server = new FakeServer();
  server.addUser(A, "a@example.com");
  const key = generateKey();
  const open = (storage = new MemoryStorage(), api = server.client(A)) =>
    VaultAccount.open({ signedRosters: true, rotateSignKey: true, api, storage, userId: A, accountKey: key, accountKeyVersion: 1, userKeys: server.user(A).keys });
  const storage = new MemoryStorage();
  const laptop = await open(storage);
  // An ordinary vault: something was deleted and purged at some time, and something is in the trash now.
  for (const name of ["Old", "Trashed", "Bank", "Mail"]) await laptop.personal.saveItem(null, newItemPayload({ name }), null);
  await laptop.sync();
  const idOf = (name: string) => laptop.personal.items().find((i) => i.payload.name === name)!.id;
  const [old, trashed] = [idOf("Old"), idOf("Trashed")];
  await laptop.personal.deleteItem(old);
  await laptop.sync();
  server.user(A).personal.purge(old);
  await laptop.personal.deleteItem(trashed);
  await laptop.sync();
  const phone = await open();
  await phone.sync();
  await laptop.sync();
  expect(names(laptop)).toEqual(["Bank", "Mail"]);
  const steal = async (how: "move" | "save") => {
    const api = server.client(A);
    if (how === "move") await api.createTeam({ id: T, nameEnc: JUNK, wrappedTeamKey: `s1.${x(43)}.${x(16)}.${x(64)}`, rosterEnc: JUNK });
    for (const i of (await api.sync()).items.filter((i) => i.deletedAt === null)) {
      if (how === "move") await api.moveItemToTeam(i.id, { teamId: T, keyVersion: 1, folderId: null, wrappedItemKey: JUNK, payloadEnc: JUNK, baseRevision: i.revision });
      else await api.putItem(i.id, { folderId: null, wrappedItemKey: JUNK, payloadEnc: JUNK, baseRevision: i.revision, accountKeyVersion: 1 });
    }
  };
  const emptyTrash = async () => {
    const r = await server.client(A).emptyTrash({ authKey: "k", revision: server.user(A).personal.revision });
    expect(r.removed).toBeGreaterThan(0);
  };
  const rotate = (a: VaultAccount) =>
    rotateAccountKey({
      api: server.client(A), userId: A, email: "a@example.com", accountKey: key, accountKeyVersion: 1, askAgainMs: 0,
      password: "correct horse battery staple", kdf: FAST, currentAuthKey: x(43), userKeys: server.user(A).keys!, held: () => a.heldForRotation(),
    });
  const twice = async (...vs: VaultAccount[]) => {
    for (const v of [...vs, ...vs]) await v.sync();
  };
  return { server, storage, open, laptop, phone, steal, emptyTrash, rotate, twice };
}

describe("items a stolen session moved out of My vault", () => {
  beforeEach(() => autoVouchNewDevices(true));
  const all = ["Bank", "Mail"];

  it("count as not on the server, and any device that has them sends them again, once", async () => {
    const w = await world();
    await w.steal("move");
    await w.laptop.sync();
    expect(names(w.laptop)).toEqual(all);
    expect(w.laptop.personal.status().warning?.code).toBe("moved_unconfirmed");
    // The question before a sign-out ("changes that aren't on the server") comes, also from the lock screen.
    expect(await unsyncedCount(w.storage, A, w.laptop)).toBe(2);
    expect(await unsyncedCount(w.storage, A, null)).toBe(2);
    await w.twice(w.laptop, w.phone);
    await w.twice(w.laptop, w.phone);
    const fresh = await w.open();
    await fresh.sync();
    expect([names(w.laptop), names(w.phone), names(fresh)]).toEqual([all, all, all]);
    expect(await unsyncedCount(w.storage, A, w.laptop)).toBe(0);
  });

  it("stay when the owner empties the trash", async () => {
    const w = await world();
    await w.steal("move");
    await w.laptop.sync();
    await w.phone.sync();
    await w.emptyTrash();
    await w.twice(w.laptop, w.phone);
    await w.twice(w.laptop, w.phone);
    const fresh = await w.open();
    await fresh.sync();
    expect([names(w.laptop), names(w.phone), names(fresh)]).toEqual([all, all, all]);
  });

  it("stay on a device that heard of it while locked, through a restart and a full sync", async () => {
    const w = await world();
    await w.steal("move");
    w.laptop.lock();
    await w.laptop.personal.sync().catch(() => undefined);
    w.laptop.close();
    await w.emptyTrash();
    const again = await w.open(w.storage);
    await w.twice(again);
    await w.twice(again);
    expect(names(again)).toEqual(all);
    const fresh = await w.open();
    await fresh.sync();
    expect(names(fresh)).toEqual(all);
  });

  it("stay on the device that starts to re-encrypt the vault, which is what one does after a theft", async () => {
    const w = await world();
    await w.steal("move");
    await w.twice(w.laptop);
    await w.twice(w.laptop);
    await w.rotate(w.laptop).catch(() => undefined);
    await w.laptop.sync().catch(() => undefined);
    expect(names(w.laptop)).toEqual(all);
  });

  it("one the user deletes instead isn't sent again", async () => {
    const w = await world();
    await w.steal("move");
    await w.laptop.sync();
    await w.laptop.personal.deleteItem(w.laptop.personal.items().find((i) => i.payload.name === "Bank")!.id);
    await w.twice(w.laptop);
    await w.twice(w.laptop);
    const fresh = await w.open();
    await fresh.sync();
    expect(names(fresh)).toEqual(["Mail"]);
  });

  it("control: junk saved over them instead is put right by any device that has them", async () => {
    const w = await world();
    await w.steal("save");
    await w.twice(w.laptop, w.phone);
    await w.emptyTrash();
    await w.twice(w.laptop, w.phone);
    const fresh = await w.open();
    await fresh.sync();
    expect([names(w.laptop), names(w.phone), names(fresh)]).toEqual([all, all, all]);
  });
});

it("a move to a team is signed", async () => {
  const w = await world();
  const real = w.server.client(A);
  const signed: string[] = [];
  const api = { ...real, moveItemToTeam: (async (id, b, sign) => {
    signed.push((await sign?.({ method: "POST", path: `/api/items/${id}/move-to-team`, accessToken: "t", body: JSON.stringify(b) })) ?? "unsigned");
    return real.moveItemToTeam(id, b);
  }) as typeof real.moveItemToTeam };
  const v = await w.open(new MemoryStorage(), api);
  await v.sync();
  const team = await v.createTeam("Ops");
  await v.moveToTeam(v.personal.items().find((i) => i.payload.name === "Bank")!.id, team, null);
  expect(signed).toEqual([expect.stringMatching(/^(?!unsigned).{40,}/)]);
});
