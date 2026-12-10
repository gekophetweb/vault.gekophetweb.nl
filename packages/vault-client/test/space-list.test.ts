import { describe, expect, it } from "vitest";
import {
  createTeamKey,
  decryptSpaceList,
  encrypt,
  encryptSpaceList,
  encryptTeamName,
  fromB64url,
  generateKey,
  sealTeamKey,
  utf8,
  type SpaceList,
  type TeamKeyAnchor,
} from "@vault/core";
import { MemoryStorage, SPACE_LIST_ROLLBACK, VaultAccount } from "../src/index.js";
import { SpaceListSync, spaceListCrypto } from "../src/space-list-sync.js";
import { FakeApi, FakeServer } from "./fake-api.js";

const A = "0190a0a0-0000-7000-8000-0000000000a1";
const C = "0190a0a0-0000-7000-8000-0000000000c3";
const EMAIL: Record<string, string> = { [A]: "a@example.com", [C]: "c@example.com" };

type World = { server: FakeServer; keys: Record<string, Uint8Array>; now: () => Date };

function world(): World {
  const server = new FakeServer();
  const keys: Record<string, Uint8Array> = {};
  for (const u of [A, C]) {
    server.addUser(u, EMAIL[u]!);
    keys[u] = generateKey();
  }
  return { server, keys, now: clock() };
}

function open(w: World, userId: string, storage = new MemoryStorage()): Promise<VaultAccount> {
  return VaultAccount.open({
    api: w.server.client(userId),
    storage,
    userId,
    accountKey: w.keys[userId]!,
    userKeys: w.server.user(userId).keys,
    // One clock for every device, strictly increasing: a later write always has a later `at`.
    now: w.now,
  });
}

function clock(): () => Date {
  let t = Date.UTC(2026, 11, 9);
  return () => new Date((t += 1000));
}

/** The space list the server holds for `userId`, decrypted with their account key. */
async function serverList(w: World, userId: string): Promise<SpaceList | null> {
  const stored = w.server.user(userId).spaceList;
  return stored ? decryptSpaceList(w.keys[userId]!, userId, stored.enc) : null;
}

const puts = (w: World, userId: string) => w.server.calls.filter((c) => c === `${userId} putSpaceList`).length;

/** `member` accepts an invite to `teamId` and `admin` confirms them; both then sync. */
async function join(admin: VaultAccount, member: VaultAccount, memberId: string, teamId: string): Promise<void> {
  await admin.invite(teamId, EMAIL[memberId]!);
  const invite = (await member.invites()).find((i) => i.teamId === teamId)!;
  await member.acceptInvite(invite.id);
  await (await admin.confirm(teamId, memberId)).commit();
  await admin.sync();
  await member.sync();
}

/** What a hostile server can do: a team with a key of its own, `userId` listed as a confirmed member. */
async function serverMadeTeam(w: World, userId: string): Promise<string> {
  const teamId = "0190a0a0-0000-7000-8000-00000000eeee";
  const ref = { teamId, keyVersion: 1 };
  const key = createTeamKey();
  const space = new FakeApi();
  space.teamId = teamId;
  w.server.teams.set(teamId, {
    id: teamId,
    nameEnc: await encryptTeamName(key, ref, "Totally legit"),
    rotationPending: false,
    notesEnc: null,
    rosterEnc: null,
    keyLinks: new Map(),
    pendingRemovals: [],
    members: new Map([
      [userId, { role: "member", status: "confirmed", wrappedTeamKey: await sealTeamKey(key, fromB64url(w.server.user(userId).keys!.publicKey), ref, userId) }],
    ]),
    space,
  });
  return teamId;
}

describe("VaultAccount space list", () => {
  it("new device trusts teams listed known", async () => {
    const w = world();
    const a = await open(w, A);
    await a.sync();
    const teamId = await a.createTeam("Ops");
    const a2 = await open(w, A);
    await a2.sync();
    expect(a2.team(teamId)?.unverified).toBe(false);
  });

  it("team not in list stays unverified", async () => {
    const w = world();
    const c = await open(w, C);
    await c.sync();
    await c.createTeam("Mine");
    const teamId = await serverMadeTeam(w, C);
    const c2 = await open(w, C);
    await c2.sync();
    expect(c2.team(teamId)?.unverified).toBe(true);
    await c.sync();
    expect(c.team(teamId)?.unverified).toBe(true);
    expect((await serverList(w, C))!.entries[teamId]).toBeUndefined();
  });

  it("dropped in list blocks until acknowledged", async () => {
    const w = world();
    const a = await open(w, A);
    await a.sync();
    const teamId = await a.createTeam("Ops");
    const member = { ...w.server.team(teamId).members.get(A)! };
    await a.leave(teamId);
    expect((await serverList(w, A))!.entries[teamId]).toMatchObject({ state: "dropped", highestVersion: 1 });
    // The server lists the user again, with the real key.
    w.server.team(teamId).members.set(A, member);
    const a2 = await open(w, A);
    await a2.sync();
    expect(a2.team(teamId)).toBeUndefined();
    expect(a2.rejoinedTeams()).toEqual([teamId]);

    await a2.acknowledgeTeam(teamId);
    expect(a2.team(teamId)?.unverified).toBe(false);
    expect((await serverList(w, A))!.entries[teamId]).toMatchObject({ state: "known", kind: "team" });
    // The first device dropped it itself: the acknowledgement synced to it stops it asking too.
    await a.sync();
    expect(a.rejoinedTeams()).toEqual([]);
    expect(a.team(teamId)?.unverified).toBe(false);
  });

  it("an equal-version stale list after a leave does not undo it", async () => {
    const w = world();
    const storage = new MemoryStorage();
    const a = await open(w, A, storage);
    await a.sync();
    const teamId = await a.createTeam("Ops");
    const created = (await serverList(w, A))!.entries[teamId]!;
    const member = { ...w.server.team(teamId).members.get(A)! };
    await a.leave(teamId);
    const afterLeave = (await serverList(w, A))!;
    // Another device that never saw the leave wrote the same version, still listing the team
    // known (its 409'd upload); the server serves that one and lists the user in the team again.
    const stale = await encryptSpaceList(w.keys[A]!, A, {
      version: afterLeave.version,
      entries: { [teamId]: created, "0190a0a0-0000-7000-8000-00000000ffff": { state: "known", kind: "personal", at: created.at } },
    });
    const u = w.server.user(A);
    u.spaceList = { enc: stale, revision: u.spaceList!.revision + 1 };
    w.server.team(teamId).members.set(A, member);
    await a.sync();
    expect(a.team(teamId)).toBeUndefined();
    expect(a.rejoinedTeams()).toEqual([teamId]);
    expect(storage.teamsSnapshot(A)!.dropped!.map((d) => d.teamId)).toContain(teamId);
    // The merged list (the drop kept, the other device's entry added) goes back up.
    const list = (await serverList(w, A))!;
    expect(list.entries[teamId]).toMatchObject({ state: "dropped" });
    expect(list.entries["0190a0a0-0000-7000-8000-00000000ffff"]).toMatchObject({ state: "known" });
  });

  it("createVault creates a team, kind personal, listed in personalVaults not realTeams", async () => {
    const w = world();
    const a = await open(w, A);
    await a.sync();
    const vaultId = await a.createVault("Private");
    const teamId = await a.createTeam("Ops");
    expect(w.server.team(vaultId).members.size).toBe(1);
    expect(a.team(vaultId)).toMatchObject({ kind: "personal", name: "Private", unverified: false, role: "admin" });
    expect(a.team(teamId)?.kind).toBe("team");
    expect(a.teams().map((t) => t.id)).toEqual([vaultId, teamId]);
    expect(a.personalVaults().map((t) => t.id)).toEqual([vaultId]);
    expect(a.realTeams().map((t) => t.id)).toEqual([teamId]);
    expect((await serverList(w, A))!.entries[vaultId]).toMatchObject({ state: "known", kind: "personal" });
    // Another device sees it as a personal vault, trusted.
    const a2 = await open(w, A);
    await a2.sync();
    expect(a2.team(vaultId)).toMatchObject({ kind: "personal", unverified: false });
    expect(a2.realTeams().map((t) => t.id)).toEqual([teamId]);
  });

  it("createTeam/accept/acknowledge/leave/delete write the list", async () => {
    const w = world();
    const a = await open(w, A);
    const c = await open(w, C);
    await a.sync();
    await c.sync();
    const ops = await a.createTeam("Ops");
    expect((await serverList(w, A))!.entries[ops]).toMatchObject({ state: "known", kind: "team" });

    await join(a, c, C, ops);
    expect((await serverList(w, C))!.entries[ops]).toMatchObject({ state: "known", kind: "team" });

    const legit = await serverMadeTeam(w, C);
    await c.sync();
    expect((await serverList(w, C))!.entries[legit]).toBeUndefined();
    await c.acknowledgeTeam(legit);
    expect((await serverList(w, C))!.entries[legit]).toMatchObject({ state: "known", kind: "team" });

    await c.leave(ops);
    expect((await serverList(w, C))!.entries[ops]).toMatchObject({ state: "dropped", highestVersion: 1 });

    const gone = await a.createVault("Old");
    await a.deleteTeam(gone, "auth-key");
    expect((await serverList(w, A))!.entries[gone]).toMatchObject({ state: "dropped", kind: "personal", highestVersion: 1 });
    // Every write is a new version.
    const list = (await serverList(w, A))!;
    expect(list.version).toBeGreaterThanOrEqual(3);
  });

  it("invite merely seen does not write the list", async () => {
    const w = world();
    const a = await open(w, A);
    const c = await open(w, C);
    await c.sync();
    const teamId = await a.createTeam("Ops");
    await a.invite(teamId, EMAIL[C]!);
    expect(await c.invites()).toHaveLength(1);
    await c.sync();
    await c.sync();
    expect(puts(w, C)).toBe(0);
    expect(w.server.user(C).spaceList).toBeNull();
  });

  it("team missing from one sync does not write dropped", async () => {
    const w = world();
    const a = await open(w, A);
    const c = await open(w, C);
    await a.sync();
    await c.sync();
    const teamId = await a.createTeam("Ops");
    await join(a, c, C, teamId);
    const before = w.server.user(C).spaceList;
    const putsBefore = puts(w, C);
    // The server leaves the team out of one answer.
    const t = w.server.team(teamId);
    const member = t.members.get(C)!;
    t.members.delete(C);
    await c.sync();
    expect(c.team(teamId)).toBeUndefined();
    t.members.set(C, member);
    await c.sync();
    expect(puts(w, C)).toBe(putsBefore);
    expect(w.server.user(C).spaceList).toEqual(before);
    expect((await serverList(w, C))!.entries[teamId]).toMatchObject({ state: "known" });
    // This device still holds its own drop: the team comes back only once acknowledged.
    expect(c.rejoinedTeams()).toEqual([teamId]);
  });

  it("older server: no list, no upload", async () => {
    const w = world();
    w.server.spaceLists = false;
    const a = await open(w, A);
    await a.sync();
    const teamId = await a.createTeam("Ops");
    await a.sync();
    expect(puts(w, A)).toBe(0);
    expect(a.spaceListError()).toBeNull();
    const a2 = await open(w, A);
    await a2.sync();
    expect(a2.team(teamId)?.unverified).toBe(true);
  });

  it("undecryptable list ignored and reported", async () => {
    const w = world();
    const a = await open(w, A);
    await a.sync();
    const teamId = await a.createTeam("Ops");
    // The server swaps in a list under another key that drops the team.
    const at = new Date(Date.UTC(2030, 0, 1)).toISOString();
    const forged = await encryptSpaceList(generateKey(), A, {
      version: 99,
      entries: { [teamId]: { state: "dropped", kind: "team", at } },
    });
    const u = w.server.user(A);
    u.spaceList = { enc: forged, revision: u.spaceList!.revision + 1 };
    await a.sync();
    expect(a.spaceListError()).toMatchObject({ code: "decrypt" });
    expect(a.team(teamId)?.unverified).toBe(false);
    // Its own list went back up.
    expect((await serverList(w, A))!.entries[teamId]).toMatchObject({ state: "known" });
    await a.sync();
    expect(a.spaceListError()).toBeNull();
  });

  it("lower version ignored, own list re-uploaded", async () => {
    const w = world();
    const a = await open(w, A);
    await a.sync();
    const first = await a.createTeam("One");
    const old = w.server.user(A).spaceList!.enc;
    const second = await a.createTeam("Two");
    const u = w.server.user(A);
    // A replay of the older list, under a fresh revision.
    u.spaceList = { enc: old, revision: u.spaceList!.revision + 1 };
    const a2 = await open(w, A, new MemoryStorage());
    await a.sync();
    expect(a.spaceListError()).toMatchObject({ code: SPACE_LIST_ROLLBACK });
    expect(a.team(second)?.unverified).toBe(false);
    const list = (await serverList(w, A))!;
    expect(Object.keys(list.entries).sort()).toEqual([first, second].sort());
    await a2.sync();
    expect(a2.team(second)?.unverified).toBe(false);
  });

  it("409 merges and retries (both devices' entries present after)", async () => {
    const w = world();
    const a1 = await open(w, A);
    const a2 = await open(w, A);
    await a1.sync();
    await a2.sync();
    const teamId = await a1.createTeam("Ops");
    const vaultId = await a2.createVault("Private");
    const list = (await serverList(w, A))!;
    expect(list.entries[teamId]).toMatchObject({ state: "known", kind: "team" });
    expect(list.entries[vaultId]).toMatchObject({ state: "known", kind: "personal" });
    expect(puts(w, A)).toBe(3);
    expect(a2.spaceListError()).toBeNull();
    // The device that merged trusts the other's team at once.
    expect(a2.team(teamId)).toBeUndefined(); // not synced yet: no space
    await a2.sync();
    expect(a2.team(teamId)?.unverified).toBe(false);
  });

  it("upload failure keeps pending and retries on next sync", async () => {
    const w = world();
    const storage = new MemoryStorage();
    const a = await open(w, A, storage);
    await a.sync();
    w.server.failSpaceListPuts = 1;
    const teamId = await a.createTeam("Ops");
    expect(a.spaceListError()).toMatchObject({ code: "network" });
    expect(storage.teamsSnapshot(A)!.pendingSpaceList).toBe(true);
    expect(w.server.user(A).spaceList).toBeNull();
    await a.sync();
    expect((await serverList(w, A))!.entries[teamId]).toMatchObject({ state: "known" });
    expect(storage.teamsSnapshot(A)!.pendingSpaceList).toBe(false);
    expect(a.spaceListError()).toBeNull();
  });

  it("migration uploads local known", async () => {
    const w = world();
    w.server.spaceLists = false;
    const storage = new MemoryStorage();
    const a = await open(w, A, storage);
    await a.sync();
    const kept = await a.createTeam("Kept");
    const left = await a.createTeam("Left");
    await a.leave(left);
    a.lock();
    // A cache written before the space list existed.
    const legacy = storage.teamsSnapshot(A)!;
    delete legacy.spaceList;
    delete legacy.spaceListVersion;
    delete legacy.spaceListRevision;
    delete legacy.pendingSpaceList;
    delete legacy.personal;
    await storage.saveTeams(A, legacy);
    expect(legacy.known).toEqual([kept]);

    w.server.spaceLists = true;
    const again = await open(w, A, storage);
    await again.sync();
    const list = (await serverList(w, A))!;
    expect(list.entries[kept]).toMatchObject({ state: "known", kind: "team" });
    expect(list.entries[left]).toMatchObject({ state: "dropped", highestVersion: 1 });
    const a2 = await open(w, A);
    await a2.sync();
    expect(a2.team(kept)?.unverified).toBe(false);
  });

  it("multi-member personal falls back to team", async () => {
    const w = world();
    const a = await open(w, A);
    const c = await open(w, C);
    await a.sync();
    const vaultId = await a.createVault("Private");
    // Only an older client or a hostile server can put a second member in.
    await join(a, c, C, vaultId);
    expect(a.team(vaultId)?.memberCount).toBe(2);
    expect(a.team(vaultId)?.kind).toBe("team");
    expect(a.personalVaults()).toEqual([]);
    expect(a.realTeams().map((t) => t.id)).toEqual([vaultId]);
  });

  it("two devices: a vault and an acknowledgement on A are trusted on B without asking", async () => {
    const w = world();
    const a = await open(w, A);
    await a.sync();
    const vaultId = await a.createVault("Private");
    const teamId = await serverMadeTeam(w, A);
    await a.sync();
    expect(a.team(teamId)?.unverified).toBe(true);
    await a.acknowledgeTeam(teamId);
    expect(a.team(teamId)?.unverified).toBe(false);

    const b = await open(w, A);
    await b.sync();
    expect(b.team(vaultId)).toMatchObject({ kind: "personal", unverified: false });
    expect(b.team(teamId)?.unverified).toBe(false);
    expect(b.personalVaults().map((t) => t.id)).toEqual([vaultId]);
    expect(b.realTeams().map((t) => t.id)).toEqual([teamId]);
    expect(b.rejoinedTeams()).toEqual([]);
  });

  it("kind survives reopen from cache before any sync", async () => {
    const w = world();
    const storage = new MemoryStorage();
    const a = await open(w, A, storage);
    await a.sync();
    const vaultId = await a.createVault("Private");
    a.lock();
    const again = await open(w, A, storage);
    expect(again.team(vaultId)).toMatchObject({ kind: "personal", unverified: false });
    expect(again.personalVaults().map((t) => t.id)).toEqual([vaultId]);
  });

  it("a vault acknowledged on B before A's list upload lands ends personal on both", async () => {
    const w = world();
    const a = await open(w, A);
    const b = await open(w, A);
    await a.sync();
    await b.sync();
    w.server.failSpaceListPuts = 1;
    const vaultId = await a.createVault("Private");
    expect(w.server.user(A).spaceList).toBeNull();
    await b.sync();
    expect(b.team(vaultId)).toMatchObject({ kind: "team", unverified: true });
    // "I know this team" on B, before A's entry reached the server.
    await b.acknowledgeTeam(vaultId);
    expect((await serverList(w, A))!.entries[vaultId]).toMatchObject({ state: "known", kind: "team" });
    // A's pending upload lands (a 409, merged): personal wins over B's later "team".
    await a.sync();
    expect((await serverList(w, A))!.entries[vaultId]).toMatchObject({ state: "known", kind: "personal" });
    await b.sync();
    expect(a.team(vaultId)).toMatchObject({ kind: "personal", unverified: false });
    expect(b.team(vaultId)).toMatchObject({ kind: "personal", unverified: false });
    expect(b.personalVaults().map((t) => t.id)).toEqual([vaultId]);
    expect(b.realTeams()).toEqual([]);
  });

  it("acknowledging keeps the kind the list already has", async () => {
    const w = world();
    const a = await open(w, A);
    await a.sync();
    const vaultId = await a.createVault("Private");
    const b = await open(w, A);
    await b.sync();
    await b.acknowledgeTeam(vaultId);
    expect((await serverList(w, A))!.entries[vaultId]).toMatchObject({ state: "known", kind: "personal" });
    expect(b.team(vaultId)?.kind).toBe("personal");
  });

  it("an entry a newer client wrote is kept opaque: known entries apply, it survives an upload", async () => {
    const w = world();
    const a = await open(w, A);
    await a.sync();
    const teamId = await a.createTeam("Ops");
    const hostile = await serverMadeTeam(w, A);
    const at = new Date(Date.UTC(2030, 0, 1)).toISOString();
    const future = { state: "k", kind: "shared", at, note: "from a newer client" };
    // A newer client's list: one entry of a kind this version does not know (for the server-made team).
    const enc = await encrypt(
      w.keys[A]!,
      utf8(JSON.stringify({ version: 50, entries: { [teamId]: { state: "k", kind: "t", at }, [hostile]: future } })),
      utf8(`space-list:${A}`),
    );
    const u = w.server.user(A);
    u.spaceList = { enc, revision: u.spaceList!.revision + 1 };

    const b = await open(w, A);
    await b.sync();
    expect(b.spaceListError()).toBeNull();
    expect(b.team(teamId)?.unverified).toBe(false);
    // The unknown entry never makes a team trusted.
    expect(b.team(hostile)?.unverified).toBe(true);
    // A change on this device goes up with the unknown entry unchanged.
    const vaultId = await b.createVault("Private");
    const list = (await serverList(w, A))!;
    expect(list.opaque).toEqual({ [hostile]: future });
    expect(list.entries[vaultId]).toMatchObject({ state: "known", kind: "personal" });
    expect(list.entries[teamId]).toMatchObject({ state: "known", kind: "team" });
    // And the device that wrote the old list does not fight over it (no re-upload of its own).
    const before = puts(w, A);
    await a.sync();
    await a.sync();
    expect(puts(w, A)).toBe(before);
    expect((await serverList(w, A))!.opaque).toEqual({ [hostile]: future });
  });
});

describe("SpaceListSync anchors", () => {
  const T = "0190a0a0-0000-7000-8000-0000000000d4";
  const none = { known: [] as string[], dropped: [] as [string, number][], personal: new Set<string>() };
  const at0 = "2026-12-01T00:00:00.000Z";
  const h1 = "a".repeat(43);
  const h2 = "b".repeat(43);
  const anchor = (h: string, v = 1, when = "2026-12-02T00:00:00.000Z"): TeamKeyAnchor => ({ v, h, at: when });
  const listOf = (version: number, a?: TeamKeyAnchor): SpaceList => ({
    version,
    entries: { [T]: { state: "known", kind: "team", at: at0, ...(a ? { anchor: a } : {}) } },
  });

  function setup() {
    const key = generateKey();
    const sync = new SpaceListSync(spaceListCrypto(key, A), async () => {}, clock());
    const dto = async (list: SpaceList, revision = 1) => ({ enc: await encryptSpaceList(key, A, list), revision });
    return { key, sync, dto };
  }

  it("setAnchor keeps the entry's at and state", async () => {
    const { sync, dto } = setup();
    await sync.receive(await dto(listOf(1)), none);
    sync.setAnchor(T, anchor(h1));
    expect(sync.entry(T)).toEqual({ state: "known", kind: "team", at: at0, anchor: anchor(h1) });
  });

  it("setAnchor with no entry is a no-op", async () => {
    const { sync, dto } = setup();
    await sync.receive(await dto({ version: 1, entries: {} }), none);
    sync.setAnchor(T, anchor(h1));
    expect(sync.entry(T)).toBeUndefined();
    expect(sync.canUpload()).toBe(false);
  });

  it("set keeps an existing anchor", async () => {
    const { sync, dto } = setup();
    await sync.receive(await dto(listOf(1)), none);
    sync.setAnchor(T, anchor(h1));
    sync.set(T, { state: "known", kind: "team" });
    expect(sync.entry(T)?.anchor).toEqual(anchor(h1));
    expect(sync.entry(T)?.at).not.toBe(at0);
  });

  it("a list that differs only in an anchor is uploaded", async () => {
    const { key, sync, dto } = setup();
    await sync.receive(await dto(listOf(1)), none);
    expect(sync.canUpload()).toBe(false);
    sync.setAnchor(T, anchor(h1));
    expect(sync.canUpload()).toBe(true);
    let sent = "";
    expect(await sync.uploadOnce(async (b) => ((sent = b.enc), { revision: 2 }))).toBe("done");
    expect((await decryptSpaceList(key, A, sent)).entries[T]?.anchor).toEqual(anchor(h1));
    // the same anchor again changes nothing
    sync.setAnchor(T, anchor(h1));
    expect(sync.canUpload()).toBe(false);
  });

  it("a server list without the anchor does not erase ours", async () => {
    const { key, sync, dto } = setup();
    await sync.receive(await dto(listOf(1, anchor(h1))), none);
    expect(sync.canUpload()).toBe(false);
    await sync.receive(await dto(listOf(2), 2), none);
    expect(sync.entry(T)?.anchor).toEqual(anchor(h1));
    expect(sync.canUpload()).toBe(true);
    let sent = "";
    await sync.uploadOnce(async (b) => ((sent = b.enc), { revision: 3 }));
    expect((await decryptSpaceList(key, A, sent)).entries[T]?.anchor).toEqual(anchor(h1));
  });

  it("an anchor conflict is reported", async () => {
    const { sync, dto } = setup();
    await sync.receive(await dto(listOf(1, anchor(h1))), none);
    expect(sync.anchorConflicts()).toEqual([]);
    await sync.receive(await dto(listOf(2, anchor(h2, 1, "2026-12-03T00:00:00.000Z")), 2), none);
    expect(sync.anchorConflicts()).toEqual([T]);
    // a later merge without a conflict clears it
    await sync.receive(await dto(listOf(3), 3), none);
    expect(sync.anchorConflicts()).toEqual([]);
  });
});
