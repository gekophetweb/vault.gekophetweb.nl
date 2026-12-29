import { describe, expect, it, vi } from "vitest";
import { generateKey, newItemPayload } from "@vault/core";
import { MemoryStorage, VaultAccount, type CachedTeams } from "../src/index.js";
import { FakeServer, autoVouchNewDevices } from "./fake-api.js";
import { A, B, C, EMAIL, clone, team, viewed, type ListDto, type View } from "./hostile-views.js";

/*
 * Security audit 2026-12-28, fourteenth round: findings 1 and 2. A hostile server works with B, who was removed from the team
 * and still has its first key. It shows a new device of someone else the account as it was before that.
 */
vi.setConfig({ testTimeout: 120_000 });

type World = Awaited<ReturnType<typeof team>>;

/** B is removed (key 2), and `user`'s view of the team is put back to before that. */
async function removed(user: string) {
  const w = await team();
  const old = w.snap(user);
  const keptByB = w.t.members.get(B)!.wrappedTeamKey!;
  await w.a.remove(w.id, B);
  await w.acct[C]!.sync();
  await w.a.sync();
  expect(w.t.space.keyVersion).toBe(2);
  const now = w.snap(user);
  w.replayTeam(user, old);
  const oldList = (revision = 100): ListDto => ({ enc: old.spaceList!.enc, revision });
  return { ...w, old, now, keptByB, oldList };
}
/** Nothing `x` saves in the team goes out, and B reads none of it. */
async function nothingLeaks(w: World & { keptByB: string }, x: VaultAccount): Promise<void> {
  expect(await w.tryWrite(x)).toEqual([]);
  expect(await w.readWithKey1(B, w.keptByB)).toEqual([]);
}

describe("a new device that was told the account has nothing, then shown an old team, then its old list (finding 1)", () => {
  async function attack(user: string, restart = false, invited = false) {
    const w = await removed(user);
    const view: View = { list: null, teams: false };
    const storage = new MemoryStorage();
    let x = await w.open(user, storage, viewed(w.server, user, view));
    await x.sync();
    if (invited) {
      const member = w.t.members.get(user)!;
      w.t.members.delete(user);
      w.server.invites.push({ id: "0190a0a0-0000-7000-8000-00000000eeee", teamId: w.id, email: EMAIL[user]!, expiresAt: new Date(Date.UTC(2027, 1, 1)).toISOString() });
      await x.acceptInvite((await x.invites())[0]!.id);
      w.t.members.set(user, member);
    }
    for (const step of ["team", "list"]) {
      view.teams = true;
      if (step === "list") view.list = w.oldList();
      if (restart) {
        x.close();
        await x.written();
        x = await w.open(user, storage, viewed(w.server, user, view));
      }
      await x.sync();
    }
    await x.sync();
    return { ...w, x, view, storage };
  }

  it.each([[false, false], [true, false], [false, true]])("closes the team it opened meanwhile (restarts: %s, given an invite to it: %s)", async (restart, invited) => {
    const w = await attack(A, restart, invited);
    expect(w.x.deviceUnvouched()).toBe(true);
    expect(w.x.team(w.id)).toBeUndefined();
    await nothingLeaks(w, w.x);
  });

  it("opens it again on the key of now, with what was saved here meanwhile, once another device confirms it", async () => {
    const w = await removed(A);
    const view: View = { list: null, teams: false };
    const x = await w.open(A, new MemoryStorage(), viewed(w.server, A, view));
    await x.sync();
    view.teams = true;
    await x.sync();
    const vault = x.team(w.id)!.vault;
    await vault.saveItem(null, newItemPayload({ name: "Meanwhile" }), null);
    view.list = w.oldList();
    // From here the server is honest again.
    w.replayTeam(A, w.now);
    view.list = clone(w.now.spaceList);
    await x.sync();
    expect([x.deviceUnvouched(), x.team(w.id)]).toEqual([true, undefined]);
    w.server.user(A).spaceList = clone(view.list);
    await w.a.sync();
    view.list = clone(w.server.user(A).spaceList);
    for (let i = 0; i < 2; i++) await x.sync();
    expect(x.deviceUnvouched()).toBe(false);
    expect(x.team(w.id)).toMatchObject({ trustState: "trusted", keyVersion: 2 });
    expect(x.team(w.id)!.vault.items().map((i) => i.payload.name)).toEqual(["Meanwhile"]);
    expect(await w.readWithKey1(B, w.keptByB)).toEqual([]);
  });

  it("a device in use since before apps noted this keeps its teams open while it asks", async () => {
    const w = await team();
    const storage = new MemoryStorage();
    let x = await w.open(C, storage);
    await x.sync();
    await w.acct[C]!.sync();
    await x.sync();
    expect(x.team(w.id)).toBeDefined();
    x.close();
    await x.written();
    const team2 = await w.acct[C]!.createTeam("Made while it was off");
    const cached = storage.teamsSnapshot(C)! as CachedTeams & { spaceListVouchNoted?: true };
    delete cached.spaceListVouchNoted;
    await storage.saveTeams(C, cached);
    x = await w.open(C, storage);
    await x.sync();
    expect(x.team(w.id)).toBeDefined();
    await w.acct[C]!.sync();
    await x.sync();
    expect(x.deviceUnvouched()).toBe(false);
    expect([x.team(w.id), x.team(team2)].every((t) => t !== undefined)).toBe(true);
  });
});

describe("two new devices of one user (finding 2)", () => {
  /** The phone was told the account has nothing. The laptop was shown the old team without a list, and asks to be confirmed. */
  async function twoNew(user: string) {
    const w = await removed(user);
    const phoneView: View = { list: null, teams: false };
    const phone = await w.open(user, new MemoryStorage(), viewed(w.server, user, phoneView));
    await phone.sync();
    expect(phone.deviceUnvouched()).toBe(false);
    const laptopView: View = { list: null, teams: true };
    const storage = new MemoryStorage();
    const laptop = await w.open(user, storage, viewed(w.server, user, laptopView));
    await laptop.sync();
    expect(laptop.deviceUnvouched()).toBe(true);
    /** The phone answers the laptop's question; the list with the answer. */
    const answer = async () => {
      phoneView.list = { enc: laptopView.list!.enc, revision: 50 };
      await phone.sync();
      return clone(phoneView.list);
    };
    const show = async (list: ListDto, revision: number) => {
      laptopView.list = { enc: list!.enc, revision };
      await laptop.sync();
    };
    return { ...w, phone, phoneView, laptop, laptopView, storage, answer, show };
  }

  it.each([["member", C], ["admin", A]] as const)("don't confirm each other for good: a %s's laptop closes again when the old list comes", async (_, user) => {
    const w = await twoNew(user);
    await w.show(await w.answer(), 60);
    await w.show(w.oldList(), 100);
    for (let i = 0; i < 2; i++) await w.laptop.sync();
    expect(w.laptop.deviceUnvouched()).toBe(true);
    expect(w.laptop.team(w.id)).toBeUndefined();
    await nothingLeaks(w, w.laptop);
    // The laptop asks again. Its list now has the old team in it, so the phone finds out as well.
    await w.show(await w.answer(), 200);
    expect([w.phone.deviceUnvouched(), w.laptop.deviceUnvouched()]).toEqual([true, true]);
    await nothingLeaks(w, w.laptop);
  });

  it("nor with the old list first and the answer after it", async () => {
    const w = await twoNew(A);
    const answered = await w.answer();
    await w.show(w.oldList(), 100);
    await w.show(answered, 101);
    await w.laptop.sync();
    expect(w.laptop.deviceUnvouched()).toBe(true);
    await nothingLeaks(w, w.laptop);
  });

  it("nor with both in one list, written by the phone after it was shown the old one", async () => {
    const w = await twoNew(A);
    await w.answer();
    w.phoneView.list = w.oldList();
    await w.phone.sync();
    await w.show(clone(w.phoneView.list), 101);
    await w.laptop.sync();
    expect(w.laptop.deviceUnvouched()).toBe(true);
    await nothingLeaks(w, w.laptop);
  });

  it("nor over a third new device that got both", async () => {
    const w = await twoNew(A);
    const answered = await w.answer();
    const view: View = { list: answered, teams: false };
    const tablet = await w.open(A, new MemoryStorage(), viewed(w.server, A, view));
    await tablet.sync();
    view.list = w.oldList();
    await tablet.sync();
    await w.show(clone(view.list), 102);
    await w.laptop.sync();
    expect(w.laptop.deviceUnvouched()).toBe(true);
    await nothingLeaks(w, w.laptop);
  });

  it("nor after a restart of the laptop between the answer and the old list", async () => {
    const w = await twoNew(C);
    await w.show(await w.answer(), 60);
    w.laptop.close();
    await w.laptop.written();
    w.laptopView.list = w.oldList();
    const laptop = await w.open(C, w.storage, viewed(w.server, C, w.laptopView));
    for (let i = 0; i < 2; i++) await laptop.sync();
    expect(laptop.deviceUnvouched()).toBe(true);
    await nothingLeaks(w, laptop);
  });
});

describe("new devices on an honest server", () => {
  /** C with a phone that is really the account's first device, or one in use since before apps noted that. */
  async function honest(phoneIs: "first" | "in use since before") {
    const w = await team();
    const storage = new MemoryStorage();
    let phone = w.acct[C]!;
    if (phoneIs === "in use since before") {
      phone = await w.open(C, storage);
      await phone.sync();
      await w.acct[C]!.sync();
      await phone.sync();
      phone.close();
      await phone.written();
      const cached = storage.teamsSnapshot(C)! as CachedTeams & { spaceListVouchNoted?: true };
      delete cached.spaceListVouchNoted;
      await storage.saveTeams(C, cached);
      phone = await w.open(C, storage);
      await phone.sync();
    }
    expect(phone.deviceUnvouched()).toBe(false);
    return { ...w, phone };
  }
  const confirmedBy = async (w: World, by: VaultAccount) => {
    const x = await w.open(C);
    await x.sync();
    expect(x.deviceUnvouched()).toBe(true);
    await by.sync();
    await x.sync();
    return x;
  };

  it.each(["first", "in use since before"] as const)("one after the other is confirmed by the one before it (the phone is: %s)", async (phoneIs) => {
    const w = await honest(phoneIs);
    const laptop = await confirmedBy(w, w.phone);
    expect([laptop.deviceUnvouched(), laptop.team(w.id)?.trustState]).toEqual([false, "trusted"]);
    const tablet = await confirmedBy(w, laptop);
    expect([tablet.deviceUnvouched(), tablet.team(w.id)?.trustState]).toEqual([false, "trusted"]);
    // What one of them adds later comes to the others as ever, a change of something they already had too.
    const vault = await tablet.createVault("Later");
    const made = await laptop.createTeam("Later too");
    for (let i = 0; i < 2; i++) for (const x of [w.phone, laptop, tablet]) await x.sync();
    for (const x of [w.phone, laptop, tablet]) {
      expect(x.deviceUnvouched()).toBe(false);
      expect([w.id, vault, made].map((id) => x.team(id) !== undefined)).toEqual([true, true, true]);
    }
  });

  it("an account without teams and vaults gets no list: a second device needs no confirming", async () => {
    autoVouchNewDevices(false);
    const server = new FakeServer();
    server.addUser(C, EMAIL[C]!);
    const accountKey = generateKey();
    const open = () => VaultAccount.open({ signedRosters: true, rotateSignKey: true, api: server.client(C), storage: new MemoryStorage(), userId: C, accountKey, userKeys: server.user(C).keys });
    for (let i = 0; i < 2; i++) {
      const x = await open();
      for (let j = 0; j < 2; j++) await x.sync();
      expect(x.deviceUnvouched()).toBe(false);
    }
    expect(server.user(C).spaceList).toBeNull();
  });

  it("the list doesn't go up again once everything in it is answered", async () => {
    const w = await honest("first");
    const laptop = await confirmedBy(w, w.phone);
    for (let i = 0; i < 2; i++) for (const x of [w.phone, laptop]) await x.sync();
    const revision = w.server.user(C).spaceList!.revision;
    for (let i = 0; i < 3; i++) for (const x of [w.phone, laptop]) await x.sync();
    expect(w.server.user(C).spaceList!.revision).toBe(revision);
  });
});

describe("a first device whose clock was ahead when it was set up", () => {
  it("still confirms another one, and what it makes after its clock was put right closes nothing on it", async () => {
    autoVouchNewDevices(false);
    const server = new FakeServer();
    server.addUser(C, EMAIL[C]!);
    const accountKey = generateKey();
    const start = Date.UTC(2026, 11, 29, 12);
    let ahead = 2 * 3600_000;
    const open = (skew: () => number) =>
      VaultAccount.open({ signedRosters: true, rotateSignKey: true, api: server.client(C), storage: new MemoryStorage(), userId: C, accountKey, userKeys: server.user(C).keys, now: () => new Date(start + skew()) });
    const phone = await open(() => ahead);
    await phone.sync();
    ahead = 60_000;
    const first = await phone.createVault("First");
    await phone.sync();
    const laptop = await open(() => 120_000);
    await laptop.sync();
    expect(laptop.deviceUnvouched()).toBe(true);
    await phone.sync();
    await laptop.sync();
    expect(laptop.deviceUnvouched()).toBe(false);
    ahead = 180_000;
    const second = await phone.createVault("Second");
    for (let i = 0; i < 2; i++) for (const x of [phone, laptop]) await x.sync();
    expect([phone, laptop].map((x) => [x.deviceUnvouched(), !!x.team(first), !!x.team(second)])).toEqual([[false, true, true], [false, true, true]]);
  });
});
