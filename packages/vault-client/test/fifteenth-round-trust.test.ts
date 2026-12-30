import { afterAll, describe, expect, it, vi } from "vitest";
import { ApiError } from "@vault/api-client";
import { decryptTeamItem, fromB64url, generateKey, newItemPayload, openTeamKey, openUserKeys, sealTeamKey, type KdfParams } from "@vault/core";
import { DEVICE_UNVOUCHED, MemoryStorage, VaultAccount, moveCacheToNewKey, rotateAccountKey, type AccountApi } from "../src/index.js";
import { A, B, C, clone, team, viewed, type View } from "./hostile-views.js";
import { FakeServer, autoVouchNewDevices } from "./fake-api.js";

/*
 * Security audit 2026-12-29, fifteenth round: findings 2, 3 and 8. A hostile server works with someone who had a key: of the
 * account (2), or of a team they were removed from (3 and 8).
 */
vi.setConfig({ testTimeout: 200_000 });
afterAll(() => autoVouchNewDevices(true));
const FAST: KdfParams = { alg: "argon2id", memoryKiB: 1024, iterations: 1, parallelism: 1 };

describe("an account key change on a device that was shown an older vault list, or none (finding 2)", () => {
  type Shown = { list: "older" | "newest" | "none"; vault: "older" | "newest" | "none"; ahead?: number; key?: 1 };

  /** An extra vault on key 2 (or 1), and what the server had before and after it got that key. */
  async function world(o: Shown) {
    autoVouchNewDevices(false);
    const server = new FakeServer();
    server.addUser(A, "a@example.com");
    const K0 = generateKey();
    const user = server.user(A);
    const open = (storage: MemoryStorage, key: Uint8Array, api: AccountApi = server.client(A)) =>
      VaultAccount.open({ signedRosters: true, rotateSignKey: true, api, storage, userId: A, accountKey: key, accountKeyVersion: user.accountKeyVersion, userKeys: user.keys });
    const disk = new MemoryStorage();
    const laptop = await open(disk, K0);
    const pid = await laptop.createVault("Mine");
    await laptop.team(pid)!.vault.saveItem(null, newItemPayload({ name: "One" }), null);
    await laptop.sync();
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
    const v = o.key ?? 2;
    t.rotationPending = v === 2;
    for (let i = 0; i < 2; i++) await laptop.sync();
    expect(t.space.keyVersion).toBe(v);
    // The laptop goes on: its list gets further ahead of the one the phone is shown.
    for (let i = 0; i < (o.ahead ?? 0); i++) {
      await laptop.deleteTeam(await laptop.createVault(`Tmp ${i}`), "k");
      await laptop.sync();
    }
    const newest = { list: clone(user.spaceList)!, vault: take() };
    laptop.close();
    await laptop.written();
    const ref = { teamId: pid, keyVersion: v };
    const known = await openTeamKey(await openUserKeys(K0, user.keys!), newest.vault.me.wrappedTeamKey!, ref, A);
    /** The names of the items the thief reads with the key they have. */
    const thiefReads = async () => {
      const names: string[] = [];
      for (const i of t.space.itemRows.values()) {
        const p = await decryptTeamItem(known, ref, i.id, i.wrappedItemKey, i.payloadEnc).catch(() => null);
        if (p) names.push(p.name);
      }
      return names;
    };

    put(o.vault === "newest" ? newest.vault : older.vault);
    if (o.vault === "none") t.members.delete(A);
    user.spaceList = o.list === "none" ? null : { ...(o.list === "older" ? older.list : newest.list), revision: 50 };
    user.spaceLists = [];
    // The server refuses the vault's key change, and answers each new list with "changed meanwhile", with that very list.
    const s = { refuse: true, inflate: true };
    const client = server.client(A);
    const hostile = {
      ...client,
      rotateTeam: async (...a: Parameters<typeof client.rotateTeam>) => {
        if (s.refuse) throw new ApiError("internal", "no", 500);
        return client.rotateTeam(...a);
      },
      putSpaceList: async (b: Parameters<typeof client.putSpaceList>[0]) => {
        const r = await client.putSpaceList(b);
        if (s.refuse && s.inflate) throw new ApiError("conflict", "changed", 409, { error: "conflict", message: "changed", current: clone(user.spaceList) } as never);
        return r;
      },
    };
    const storage = new MemoryStorage();
    const phone = await open(storage, K0, hostile);
    for (let i = 0; i < 1 + (o.ahead ?? 0) * 4; i++) await phone.sync();
    s.inflate = o.list === "none";
    const change = () =>
      rotateAccountKey({
        api: hostile, userId: A, email: "a@example.com", accountKey: K0, accountKeyVersion: 1, askAgainMs: 0, password: "correct horse battery staple", kdf: FAST,
        currentAuthKey: "x".repeat(43), userKeys: user.keys!, held: () => phone.heldForRotation(), rotateSignKey: true,
        recordFormerSignKey: (k) => phone.addFormerSignKey(k), handovers: (n, x) => phone.handoverLists(n, x),
      });
    /** The laptop signs in again after the change. The server shows the vault on the key the thief sealed to the new keypair. */
    const backOnLaptop = async (key: Uint8Array) => {
      put(newest.vault);
      t.members.get(A)!.wrappedTeamKey = await sealTeamKey(known, fromB64url(user.keys!.publicKey), ref, A);
      await moveCacheToNewKey(disk, A, K0, key);
      const x = await open(disk, key, hostile);
      for (let i = 0; i < 2; i++) await x.sync();
      return x;
    };
    return { server, K0, user, open, pid, t, s, storage, phone, change, hostile, backOnLaptop, thiefReads };
  }

  it.each([
    ["the older list and vault", { list: "older", vault: "older" }],
    ["the same, the laptop far ahead", { list: "older", vault: "older", ahead: 8 }],
    ["no list and no vault", { list: "none", vault: "none" }],
    ["no list and no vault, which never had another key", { list: "none", vault: "none", key: 1 }],
  ] as const)("the laptop saves nothing under a key the thief has: %s", async (_, o) => {
    const w = await world(o);
    // Whatever the banner says, the user goes on.
    await w.phone.vouchThisDevice();
    const changed = await w.change().catch(async () => {
      // Shown nothing, the phone has no list to count up until the change itself writes one: the next try goes on.
      for (let i = 0; i < 4; i++) await w.phone.sync();
      w.s.inflate = false;
      return w.change();
    });
    w.phone.close();
    await moveCacheToNewKey(w.storage, A, w.K0, changed.accountKey);
    w.s.inflate = true;
    const after = await w.open(w.storage, changed.accountKey, w.hostile);
    for (let i = 0; i < 6; i++) await after.sync();
    after.close();

    const x = await w.backOnLaptop(changed.accountKey);
    await x.team(w.pid)?.vault.saveItem(null, newItemPayload({ name: "Secret" }), null).catch(() => undefined);
    await x.sync();
    expect(await w.thiefReads()).not.toContain("Secret");

    // An honest server again: the vault gets a key of its own, and works.
    w.s.refuse = false;
    for (let i = 0; i < 3; i++) await x.sync();
    expect(w.t.space.keyVersion).toBe(("key" in o ? 1 : 2) + 1);
    await x.team(w.pid)!.vault.saveItem(null, newItemPayload({ name: "Later" }), null);
    await x.sync();
    expect(x.team(w.pid)!.vault.status()).toMatchObject({ pending: 0, rejected: 0 });
    expect(x.team(w.pid)!.vault.items().map((i) => i.payload.name)).toContain("Later");
    expect(await w.thiefReads()).not.toContain("Later");
  });

  it("a device that isn't confirmed changes nothing until its user confirms it", async () => {
    const w = await world({ list: "older", vault: "older" });
    const keys = clone(w.user.keys);
    const list = clone(w.user.spaceList);
    expect(w.phone.deviceUnvouched()).toBe(true);
    await expect(w.change()).rejects.toMatchObject({ code: DEVICE_UNVOUCHED });
    expect([w.user.keys, w.user.spaceList]).toEqual([keys, list]);
    await w.phone.vouchThisDevice();
    await expect(w.change()).resolves.toMatchObject({ newKeypair: true });
  });
});

/** B was removed (team key 2); the server shows A's new device the team from before that, and gave B their place back. */
async function removed(now?: () => Date) {
  const w = await team([A, B, C], now);
  const old = w.snap(A);
  const before = clone(w.t.members.get(B)!);
  await w.a.remove(w.id, B);
  await w.acct[C]!.sync();
  await w.a.sync();
  expect(w.t.space.keyVersion).toBe(2);
  w.replayTeam(A, old);
  w.t.members.set(B, clone(before));
  /** What B reads with any key of the team the server holds for them. */
  const readAsB = async () => {
    const names = new Set<string>();
    const mine = await openUserKeys(w.keys[B]!, w.server.user(B).keys!);
    for (const [wrapped, v] of [[before.wrappedTeamKey, 1], [w.t.members.get(B)?.wrappedTeamKey, w.t.space.keyVersion]] as const) {
      const ref = { teamId: w.id, keyVersion: v };
      const key = wrapped ? await openTeamKey(mine, wrapped, ref, B).catch(() => null) : null;
      if (!key) continue;
      for (const i of w.t.space.itemRows.values()) {
        const p = await decryptTeamItem(key, ref, i.id, i.wrappedItemKey, i.payloadEnc).catch(() => null);
        if (p) names.add(p.name);
      }
    }
    return [...names];
  };
  return { ...w, oldList: { enc: old.spaceList!.enc, revision: 100 }, readAsB };
}

describe("a team's key change under way when the team is closed (finding 3)", () => {
  it.each([["the answer comes after the old list", true], ["the answer comes first", false]])("doesn't open it again: %s", async (_, late) => {
    const w = await removed();
    const view: View = { list: null, teams: false };
    const storage = new MemoryStorage();
    let x = await w.open(A, storage, viewed(w.server, A, view));
    await x.sync(); // nothing shown: it takes itself for the account's first device
    view.teams = true;
    w.t.rotationPending = true;
    if (late) {
      let reached!: () => void, release!: () => void;
      const at = new Promise<void>((r) => (reached = r));
      const go = new Promise<void>((r) => (release = r));
      w.server.rotateGate = async () => {
        reached();
        await go;
      };
      const first = x.sync();
      await at;
      view.list = w.oldList;
      const second = x.sync();
      await x.personal.sync();
      expect({ unconfirmed: x.deviceUnvouched(), open: x.team(w.id) !== undefined }).toEqual({ unconfirmed: true, open: false });
      release();
      await Promise.all([first, second]);
      w.server.rotateGate = null;
    } else {
      await x.sync();
      view.list = w.oldList;
      await x.sync();
    }
    for (const restart of [false, true]) {
      if (restart) {
        x.close();
        await x.written();
        x = await w.open(A, storage, viewed(w.server, A, view));
      }
      await x.sync();
      expect({ unconfirmed: x.deviceUnvouched(), open: x.team(w.id) !== undefined }).toEqual({ unconfirmed: true, open: false });
      expect(await w.tryWrite(x)).toEqual([]);
      expect(await w.readAsB()).toEqual([]);
    }
    // The key it made isn't lost: the user says there is no other device, and it is taken from the server.
    await x.vouchThisDevice();
    await x.sync();
    expect(x.team(w.id)).toMatchObject({ keyVersion: 2 });
  });
});

describe("a clock put back between a new device's first sync and the team it is shown (finding 8)", () => {
  it.each([
    ["a minute ahead at first", 60_000, 0, false],
    ["an hour ahead at first", 3_600_000, 0, false],
    ["an hour ahead at first, and a restart", 3_600_000, 0, true],
    ["right all the time", 0, 0, false],
    ["ahead all the time", 3_600_000, 3_600_000, false],
  ])("closes the team when the old list comes: %s", async (_, first, then, restart) => {
    let n = 0;
    const now = () => new Date(Date.UTC(2026, 11, 29, 12) + ++n * 1000);
    const w = await removed(now);
    let ahead = first;
    const view: View = { list: null, teams: false };
    const storage = new MemoryStorage();
    const open = () =>
      VaultAccount.open({
        signedRosters: true, rotateSignKey: true, api: viewed(w.server, A, view), storage, userId: A, accountKey: w.keys[A]!,
        userKeys: w.server.user(A).keys, now: () => new Date(now().getTime() + ahead),
      });
    let x = await open();
    await x.sync();
    ahead = then;
    view.teams = true;
    await x.sync();
    expect(x.team(w.id)?.unverified).toBe(true);
    if (restart) {
      x.close();
      await x.written();
      x = await open();
    }
    view.list = w.oldList;
    for (let i = 0; i < 2; i++) await x.sync();
    expect({ unconfirmed: x.deviceUnvouched(), open: x.team(w.id) !== undefined }).toEqual({ unconfirmed: true, open: false });
    expect(await w.tryWrite(x)).toEqual([]);
    expect(await w.readAsB()).toEqual([]);
  });
});
