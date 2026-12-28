import { beforeEach, describe, expect, it } from "vitest";
import { v5 as uuidv5 } from "uuid";
import { createTeamKey, generateKey, newItemPayload, type KdfParams } from "@vault/core";
import { GONE_COPY_MESSAGE, MemoryStorage, OLDER_KEY_COPY_MESSAGE, Vault, VaultAccount, moveCacheToNewKey, rotateAccountKey, spaceApi, teamCrypto } from "../src/index.js";
import { FakeApi, FakeServer, autoVouchNewDevices } from "./fake-api.js";

// Good copies a device could lose, or put back where they don't belong: security audit 2026-12-27 (twelfth round), findings 7 and 9,
// and security audit 2026-12-26 (eleventh round), finding 5.
const A = "0190a0a0-0000-7000-8000-0000000000a1";
const TEAM = "0190a0a0-0000-7000-8000-0000000000e5";
const EVIL = "0190a0a0-0000-7000-8000-00000000dead";
const FAST: KdfParams = { alg: "argon2id", memoryKiB: 1024, iterations: 1, parallelism: 1 };
const c = (n: number) => "A".repeat(n);
const JUNK = `v1.${c(16)}.${c(40)}`;
const live = (v: VaultAccount) => v.personal.items().filter((i) => i.deletedAt === null).map((i) => `${i.payload.name} ${i.payload.password}`).sort();

async function world(names = ["Bank", "Mail"]) {
  const server = new FakeServer();
  server.addUser(A, "a@example.com");
  const key = generateKey();
  const open = (storage = new MemoryStorage(), accountKey: Uint8Array = key, accountKeyVersion = 1, api = server.client(A)) =>
    VaultAccount.open({ signedRosters: true, rotateSignKey: true, api, storage, userId: A, accountKey, accountKeyVersion, userKeys: server.user(A).keys });
  const storage = new MemoryStorage();
  const phone = await open(storage);
  for (const name of names) await phone.personal.saveItem(null, newItemPayload({ name, password: "pw" }), null);
  await phone.sync();
  await phone.sync();
  return { server, key, open, storage, phone, space: server.user(A).personal };
}

describe("items that can't be opened are deleted before the device with the good copies syncs (12th round, finding 7)", () => {
  beforeEach(() => autoVouchNewDevices(true));

  async function rekeyed(before: (w: Awaited<ReturnType<typeof world>>) => Promise<void>, after: (browser: VaultAccount) => Promise<void>) {
    const w = await world();
    const { server, key, open, storage, phone, space } = w;
    phone.close();
    await before(w);
    const old = await open();
    await old.sync();
    const r = await rotateAccountKey({
      api: server.client(A), userId: A, email: "a@example.com", accountKey: key, accountKeyVersion: 1, askAgainMs: 0,
      password: "correct horse battery staple", kdf: FAST, currentAuthKey: c(43), userKeys: server.user(A).keys!, held: () => old.heldForRotation(),
      rotateSignKey: true, handovers: (n, o) => old.handoverLists(n, o), recordFormerSignKey: (k) => old.addFormerSignKey(k),
    });
    const browser = await open(new MemoryStorage(), r.accountKey, 2);
    await browser.sync();
    await after(browser);
    await moveCacheToNewKey(storage, A, key, r.accountKey);
    return { space, browser, again: await open(storage, r.accountKey, 2) };
  }

  it("after a key change its copies wait for the user, and one saved again is back for every device", async () => {
    const { space, browser, again } = await rekeyed(
      async ({ server, space }) => {
        for (const i of [...space.itemRows.values()]) await server.client(A).putItem(i.id, { accountKeyVersion: 1, folderId: null, wrappedItemKey: JUNK, payloadEnc: JUNK, baseRevision: i.revision });
      },
      async (browser) => void (await browser.emptyPersonalTrash({ authKey: c(43) }, browser.personal.undecryptable())),
    );
    expect(space.itemRows.size).toBe(0);
    await again.sync();
    await again.sync();
    expect(again.personal.refused()).toMatchObject([{ message: GONE_COPY_MESSAGE, canSave: true }, { message: GONE_COPY_MESSAGE, canSave: true }]);
    expect(space.itemRows.size).toBe(0);
    const bank = again.personal.refused().find((r) => r.name === "Bank")!;
    await again.personal.saveRefused(bank.id);
    await again.sync();
    await browser.sync();
    expect(live(browser)).toEqual(["Bank pw"]);
    expect(again.personal.status()).toMatchObject({ pending: 0, rejected: 1 });
  });

  it("after a key change, one that was in the trash here, or that a team has now, isn't asked about", async () => {
    const { again } = await rekeyed(
      async ({ open, storage, key }) => {
        const phone = await open(storage, key);
        await phone.personal.deleteItem(phone.personal.items().find((i) => i.payload.name === "Mail")!.id);
        await phone.sync();
        phone.close();
      },
      async (browser) => {
        await browser.emptyPersonalTrash({ authKey: c(43) });
        const team = await browser.createTeam("Ops");
        await browser.moveToTeam(browser.personal.items().find((i) => i.payload.name === "Bank")!.id, team, null);
        await browser.sync();
      },
    );
    for (let n = 0; n < 4; n++) await again.sync();
    expect(again.personal.refused()).toEqual([]);
    expect(live(again)).toEqual([]);
  });
});

describe("the vault locks during the first sync after a team's key change (12th round, finding 9)", () => {
  const ref = (keyVersion: number) => ({ teamId: TEAM, keyVersion });

  it("the kept copies are still offered, whenever it locks", { timeout: 30_000 }, async () => {
    const kept: number[] = [];
    let ended = false;
    for (let ticks = 0; !ended; ticks++) {
      const api = new FakeApi();
      api.teamId = TEAM;
      const [k1, k2] = [createTeamKey(), createTeamKey()];
      const storage = new MemoryStorage();
      const open = (k: Uint8Array, v: number) => Vault.open({ api: spaceApi(api as never, TEAM), storage, userId: A, spaceId: TEAM, crypto: teamCrypto(k, ref(v)) });
      let v = await open(k1, 1);
      for (let i = 0; i < 5; i++) await v.saveItem(null, newItemPayload({ name: "i" + i, password: "good" }), null);
      await v.sync();
      api.rotate(2, { items: v.items().map(({ id }) => ({ id, wrappedItemKey: JUNK, payloadEnc: JUNK })) });
      const unlock = () => v.unlock(teamCrypto(k2, ref(2)), { previous: [teamCrypto(k1, ref(1))] });
      await unlock();
      let answered = false;
      api.syncGate = async () => void (answered = true);
      let done = false;
      const syncing = v.sync().finally(() => (done = true));
      while (!answered) await Promise.resolve();
      // Every few steps of the pull, until one runs to its end.
      for (let n = 0; n < ticks * 3 && !done; n++) await new Promise((r) => (n % 3 === 0 ? setImmediate(r) : queueMicrotask(() => r(null))));
      ended = done;
      v.lock();
      await syncing;
      await v.idle();
      // Also through a restart.
      v = await Vault.open({ api: spaceApi(api as never, TEAM), storage, userId: A, spaceId: TEAM, crypto: teamCrypto(k2, ref(2)) });
      await unlock();
      await v.sync();
      await v.sync();
      expect(v.rejected().every((r) => r.message === OLDER_KEY_COPY_MESSAGE)).toBe(true);
      kept.push(v.refused().length);
    }
    expect(kept.length).toBeGreaterThan(3);
    expect(kept).toEqual(kept.map(() => 5));
  });
});

describe("items wrongly said to be moved to a team (11th round, finding 5)", () => {
  beforeEach(() => autoVouchNewDevices(true));
  const newIdOf = (i: { id: string; payloadEnc: string }) => uuidv5(`moved:personal:${i.payloadEnc}`, i.id);

  async function stolen(w: Awaited<ReturnType<typeof world>>, plant: boolean) {
    const api = w.server.client(A);
    const rows = [...w.space.itemRows.values()];
    await api.createTeam({ id: EVIL, nameEnc: JUNK, wrappedTeamKey: `s1.${c(43)}.${c(16)}.${c(64)}`, rosterEnc: JUNK });
    for (const i of rows) {
      await api.moveItemToTeam(i.id, { teamId: EVIL, keyVersion: 1, folderId: null, wrappedItemKey: JUNK, payloadEnc: JUNK, baseRevision: i.revision });
      if (plant) await api.putItem(newIdOf(i), { accountKeyVersion: 1, folderId: null, wrappedItemKey: JUNK, payloadEnc: JUNK, baseRevision: null });
    }
    return rows;
  }

  it("junk that was put under their new id first doesn't make the device drop its copy", async () => {
    const w = await world();
    const other = await w.open();
    await other.sync();
    await stolen(w, true);
    for (let n = 0; n < 3; n++) for (const v of [w.phone, other]) await v.sync();
    const fresh = await w.open();
    await fresh.sync();
    // Once each, not once per device.
    expect([live(w.phone), live(other), live(fresh)]).toEqual(Array(3).fill(["Bank pw", "Mail pw"]));
  });

  it("one another device put back already, and changed since, isn't put back a second time", async () => {
    const w = await world(["Bank"]);
    const other = await w.open();
    await other.sync();
    await stolen(w, false);
    for (let n = 0; n < 2; n++) await w.phone.sync();
    const back = w.phone.personal.items()[0]!;
    await w.phone.personal.saveItem(back.id, { ...back.payload, password: "new" }, null);
    await w.phone.sync();
    for (let n = 0; n < 3; n++) await other.sync();
    expect(live(other)).toEqual(["Bank new"]);
  });

  it("one the user moved isn't put back by a device that can't reach the team", async () => {
    const w = await world();
    const real = w.server.client(A);
    let down = false;
    const api = { ...real, teamSync: (async (...a) => {
      if (down) throw new TypeError("Failed to fetch");
      return real.teamSync(...a);
    }) as typeof real.teamSync };
    const other = await w.open(new MemoryStorage(), w.key, 1, api);
    const team = await w.phone.createTeam("Ops");
    await w.phone.sync();
    await other.sync();
    await other.sync();
    expect(other.team(team)).toBeTruthy();
    await w.phone.moveToTeam(w.phone.personal.items().find((i) => i.payload.name === "Bank")!.id, team, null);
    down = true;
    for (let n = 0; n < 4; n++) await other.sync();
    await w.phone.sync();
    expect(live(w.phone)).toEqual(["Mail pw"]);
    // It stays here until the team was asked, and counts as not sent: signing out would lose it.
    expect(live(other)).toEqual(["Bank pw", "Mail pw"]);
    expect(other.personal.status().pending).toBe(1);
    down = false;
    await other.sync();
    await other.sync();
    expect(live(other)).toEqual(["Mail pw"]);
    expect(other.personal.status().pending).toBe(0);
    await w.phone.sync();
    expect(live(w.phone)).toEqual(["Mail pw"]);
  });
});
