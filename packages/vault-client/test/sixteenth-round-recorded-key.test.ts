import { afterAll, describe, expect, it, vi } from "vitest";
import { ApiError } from "@vault/api-client";
import { decryptTeamItem, fromB64url, generateKey, newItemPayload, openTeamKey, openUserKeys, sealTeamKey, type KdfParams } from "@vault/core";
import { MemoryStorage, VaultAccount, moveCacheToNewKey, rotateAccountKey, type AccountApi } from "../src/index.js";
import { A, clone } from "./hostile-views.js";
import { FakeServer, autoVouchNewDevices } from "./fake-api.js";

/*
 * Security audit 2026-12-31, sixteenth round, finding 3: an account-key change marks the vault keys a device HELD as known to
 * someone else. A key its own list only RECORDS as one of the account's, or a vault it never got the key of, wasn't marked, and
 * the thief's copy of that key was taken without a word.
 */
vi.setConfig({ testTimeout: 200_000 });
afterAll(() => autoVouchNewDevices(true));
const FAST: KdfParams = { alg: "argon2id", memoryKiB: 1024, iterations: 1, parallelism: 1 };

type Shown = {
  /** What the laptop knows of the vault's newest key when it is closed. */
  laptop: "answer lost" | "tablet made it" | "never got the vault" | "holds it";
  /** Who changes the account key, and what that device is shown. */
  by: "new phone shown nothing" | "new phone shown the older list" | "new phone shown everything" | "laptop";
};

async function run(o: Shown) {
  autoVouchNewDevices(false);
  const server = new FakeServer();
  server.addUser(A, "a@example.com");
  const K0 = generateKey();
  const user = server.user(A);
  const open = (storage: MemoryStorage, key: Uint8Array, api: AccountApi = server.client(A)) =>
    VaultAccount.open({ signedRosters: true, rotateSignKey: true, api, storage, userId: A, accountKey: key, accountKeyVersion: user.accountKeyVersion, userKeys: user.keys });
  const disk = new MemoryStorage();
  // `hide`: the vault isn't in the teams the laptop is shown. `lose`: the laptop's key change gets no answer.
  const l = { hide: null as string | null, lose: false };
  const lc = server.client(A);
  const laptopApi: AccountApi = {
    ...lc,
    sync: async (since, epoch) => {
      const r = await lc.sync(since, epoch);
      return { ...r, teams: r.teams!.filter((t) => t.id !== l.hide) };
    },
    listTeams: async () => {
      const r = await lc.listTeams();
      return { ...r, teams: r.teams.filter((t) => t.id !== l.hide) };
    },
    rotateTeam: async (...a: Parameters<typeof lc.rotateTeam>) => {
      const r = await lc.rotateTeam(...a);
      if (l.lose) throw new ApiError("network", "Can't reach the server", 0);
      return r;
    },
  };
  const laptop = await open(disk, K0, laptopApi);
  const spare = await laptop.createVault("Spare"); // the laptop has another vault, so it has a list
  await laptop.sync();

  // The tablet: another device of the user, confirmed by the laptop.
  const tablet = await open(new MemoryStorage(), K0);
  for (let i = 0; i < 2; i++) {
    await tablet.sync();
    await laptop.sync();
  }
  await tablet.sync();
  expect(tablet.deviceUnvouched()).toBe(false);

  const maker = o.laptop === "never got the vault" ? tablet : laptop;
  const pid = await (async () => {
    if (o.laptop !== "never got the vault") return maker.createVault("Mine");
    // Made on the tablet; the server never lists it to the laptop.
    const id = await tablet.createVault("Mine");
    l.hide = id;
    return id;
  })();
  await maker.team(pid)!.vault.saveItem(null, newItemPayload({ name: "One" }), null);
  await maker.sync();
  const t = server.team(pid);
  const take = () => ({ v: t.space.keyVersion, rows: t.space.backup(), me: clone(t.members.get(A)!), nameEnc: t.nameEnc, notesEnc: t.notesEnc, rosterEnc: t.rosterEnc, rosterSeq: t.rosterSeq, rosters: clone(t.rosters), links: [...t.keyLinks] });
  const put = (s: ReturnType<typeof take>) => {
    t.members.set(A, clone(s.me));
    t.space.keyVersion = s.v;
    t.space.restore(s.rows);
    Object.assign(t, { nameEnc: s.nameEnc, notesEnc: s.notesEnc, rosterEnc: s.rosterEnc, rosterSeq: s.rosterSeq, rosters: clone(s.rosters), rotationPending: false });
    t.keyLinks.clear();
    for (const [k, x] of s.links) t.keyLinks.set(k, x);
  };
  const older = { list: clone(user.spaceList)!, vault: take() };
  // The server asks for a new key of the vault (its word is enough).
  const newest = o.laptop === "never got the vault" ? 1 : 2;
  if (o.laptop === "answer lost") {
    t.rotationPending = true;
    l.lose = true;
    await laptop.sync();
  } else if (o.laptop === "holds it") {
    t.rotationPending = true;
    await laptop.sync();
  } else if (o.laptop === "tablet made it") {
    await tablet.sync();
    t.rotationPending = true;
    const before = take();
    await tablet.sync();
    expect(t.space.keyVersion).toBe(2);
    const after = take();
    // The laptop gets the newest list, but is shown the vault as it was.
    put(before);
    await laptop.personal.sync();
    put(after);
  }
  if (o.laptop === "never got the vault") await laptop.personal.sync();
  expect(t.space.keyVersion).toBe(newest);
  const now = { list: clone(user.spaceList)!, vault: take() };
  tablet.close();

  const ref = { teamId: pid, keyVersion: newest };
  /** What the thief has: the old account key, so the old private key, so the vault's newest key at the time. */
  const known = await openTeamKey(await openUserKeys(K0, user.keys!), now.vault.me.wrappedTeamKey!, ref, A);
  const thiefReads = async () => {
    const names: string[] = [];
    for (const i of t.space.itemRows.values()) {
      const p = await decryptTeamItem(known, ref, i.id, i.wrappedItemKey, i.payloadEnc).catch(() => null);
      if (p) names.push(p.name);
    }
    return names;
  };

  const s = { refuse: true, inflate: false };
  const client = server.client(A);
  const hostile: AccountApi = {
    ...client,
    rotateTeam: async (...a: Parameters<typeof client.rotateTeam>) => {
      if (s.refuse) throw new ApiError("internal", "no", 500);
      return client.rotateTeam(...a);
    },
    putSpaceList: async (b: Parameters<typeof client.putSpaceList>[0]) => {
      const r = await client.putSpaceList(b);
      if (s.inflate) throw new ApiError("conflict", "changed", 409, { error: "conflict", message: "changed", current: clone(user.spaceList) } as never);
      return r;
    },
  };

  let device: VaultAccount;
  let store: MemoryStorage;
  if (o.by === "laptop") {
    l.lose = false;
    l.hide = null;
    device = laptop;
    store = disk;
    for (let i = 0; i < 2; i++) await laptop.sync();
  } else {
    laptop.close();
    await laptop.written();
    store = new MemoryStorage();
    if (o.by === "new phone shown nothing") {
      t.members.delete(A);
      server.team(spare).members.delete(A);
      user.spaceList = null;
    } else if (o.by === "new phone shown the older list") {
      put(older.vault);
      user.spaceList = { ...older.list, revision: 50 };
    } else user.spaceList = { ...now.list, revision: 50 };
    user.spaceLists = [];
    s.inflate = o.by !== "new phone shown everything";
    device = await open(store, K0, hostile);
    for (let i = 0; i < 6; i++) await device.sync();
    s.inflate = o.by === "new phone shown nothing";
    if (o.by !== "new phone shown nothing") await device.vouchThisDevice(); // "I have no other device"
    await device.sync();
  }
  const change = () =>
    rotateAccountKey({
      api: device === laptop ? client : (hostile as never), userId: A, email: "a@example.com", accountKey: K0, accountKeyVersion: 1, askAgainMs: 0, password: "correct horse battery staple", kdf: FAST,
      currentAuthKey: "x".repeat(43), userKeys: user.keys!, held: () => device.heldForRotation(), rotateSignKey: true,
      recordFormerSignKey: (k) => device.addFormerSignKey(k), handovers: (n, x) => device.handoverLists(n, x),
    });
  const changed = await change().catch(async (e) => {
    if (!s.inflate) throw e;
    // Shown nothing, the phone has no list to count up until the change itself writes one: the user's next try goes on.
    for (let i = 0; i < 4; i++) await device.sync();
    s.inflate = false;
    return change();
  });
  device.close();
  await device.written();
  await moveCacheToNewKey(store, A, K0, changed.accountKey);
  if (device !== laptop) {
    // The phone goes on with the new key; each upload of its list counts its version up.
    s.inflate = o.by !== "new phone shown everything";
    const after = await open(store, changed.accountKey, hostile);
    for (let i = 0; i < 6; i++) await after.sync();
    after.close();
    s.inflate = false;
  }

  // The laptop signs in again. The server shows the vault on its newest key, which the thief sealed to the new keypair.
  put(now.vault);
  t.members.get(A)!.wrappedTeamKey = await sealTeamKey(known, fromB64url(user.keys!.publicKey), ref, A);
  if (device !== laptop) await moveCacheToNewKey(disk, A, K0, changed.accountKey);
  const back = await open(disk, changed.accountKey, hostile);
  for (let i = 0; i < 3; i++) await back.sync();
  const view = back.team(pid);
  await view?.vault.saveItem(null, newItemPayload({ name: "Secret" }), null).catch(() => undefined);
  await back.sync();
  return { thief: await thiefReads() };
}

describe("the laptop after an account-key change elsewhere: the thief doesn't read what it saves next", () => {
  it.each([
    { laptop: "answer lost", by: "new phone shown nothing" },
    { laptop: "tablet made it", by: "new phone shown nothing" },
    { laptop: "answer lost", by: "new phone shown the older list" },
    { laptop: "never got the vault", by: "new phone shown nothing" },
    // Controls.
    { laptop: "holds it", by: "new phone shown nothing" },
    { laptop: "answer lost", by: "new phone shown everything" },
    { laptop: "answer lost", by: "laptop" },
  ] as Shown[])("$laptop, $by", async (o) => {
    expect((await run(o)).thief).not.toContain("Secret");
  });
});
