import { describe, expect, it } from "vitest";
import { ApiError } from "@vault/api-client";
import {
  checkTeamKeyAnchor,
  createTeamKey,
  decryptSpaceList,
  encrypt,
  encryptSpaceList,
  encryptTeamName,
  fromB64url,
  generateKey,
  newItemPayload,
  openTeamKey,
  openUserKeys,
  sealTeamKey,
  teamKeyAnchor,
  toB64url,
  utf8,
  type SpaceList,
  type TeamKeyAnchor,
} from "@vault/core";
import { SPACE_LIST_MISSING, MemoryStorage, SPACE_LIST_ROLLBACK, TEAM_ANCHOR_CONFLICT, TEAM_KEY_ANCHOR_MISMATCH, TEAM_KEY_UNTRUSTED, VaultAccount } from "../src/index.js";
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

function open(w: World, userId: string, storage = new MemoryStorage(), writeTeamAnchors = false, uploaded?: SpaceList[]): Promise<VaultAccount> {
  const api = w.server.client(userId);
  if (uploaded) {
    // Every list this device sends, decrypted (whether the server takes it or not).
    const put = api.putSpaceList.bind(api);
    api.putSpaceList = async (b) => {
      uploaded.push(await decryptSpaceList(w.keys[userId]!, userId, b.enc));
      return put(b);
    };
  }
  return VaultAccount.open({
    // Release A: these tests write and read the list by the anchor rules alone.
    signedRosters: false,
    writeTeamAnchors,
    api,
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

/** The team key of `version` as `userId` opens it from what the server holds for them. */
async function serverKey(w: World, teamId: string, userId: string, version: number): Promise<Uint8Array> {
  const keys = await openUserKeys(w.keys[userId]!, w.server.user(userId).keys!);
  return openTeamKey(keys, w.server.team(teamId).members.get(userId)!.wrappedTeamKey!, { teamId, keyVersion: version }, userId);
}

/** A hostile server's own team key at `version`, sealed to every confirmed member. */
async function forgeKey(w: World, teamId: string, version: number): Promise<Uint8Array> {
  const t = w.server.team(teamId);
  const key = createTeamKey();
  for (const [id, m] of t.members) {
    if (m.status !== "confirmed") continue;
    m.wrappedTeamKey = await sealTeamKey(key, fromB64url(w.server.user(id).keys!.publicKey), { teamId, keyVersion: version }, id);
  }
  t.space.keyVersion = version;
  return key;
}

/** Writes `anchor` into `userId`'s space list on the server (as another device, or a hostile server's replay). */
async function putServerAnchor(w: World, userId: string, teamId: string, anchor: TeamKeyAnchor): Promise<void> {
  const u = w.server.user(userId);
  const list = (await serverList(w, userId))!;
  list.entries[teamId] = { ...list.entries[teamId]!, anchor };
  u.spaceList = { enc: await encryptSpaceList(w.keys[userId]!, userId, { ...list, version: list.version + 1 }), revision: u.spaceList!.revision + 1 };
}

/** The server serves `list` (re-encrypted at a version above any seen, so no device refuses it as a rollback). */
async function serveList(w: World, userId: string, list: SpaceList): Promise<void> {
  const u = w.server.user(userId);
  const version = Math.max(list.version, (await serverList(w, userId))?.version ?? 0) + 100;
  u.spaceList = { enc: await encryptSpaceList(w.keys[userId]!, userId, { ...list, version }), revision: (u.spaceList?.revision ?? 0) + 1 };
}

/** A device's TeamSpace (internals, for what the views don't show). */
const spaceIn = (acct: VaultAccount, teamId: string) =>
  (acct as unknown as { spaces: Map<string, { keys: Map<number, Uint8Array>; sealed: Map<number, string>; pending: unknown; lastError: { code: string } | null; trustedAt: string | null }> }).spaces.get(teamId)!;

/** A device's space list (internals). */
const spaceListOf = (acct: VaultAccount) => (acct as unknown as { lists: SpaceListSync }).lists;

const forgedAnchor1 = async (w: World, teamId: string, v = 1): Promise<TeamKeyAnchor> => ({
  v,
  h: await teamKeyAnchor(createTeamKey(), { teamId, keyVersion: v }),
  at: w.now().toISOString(),
});

/** The real (not reset) anchor of `teamId` in `list`. */
function realAnchor(list: SpaceList, teamId: string): { v: number; h: string; at: string } {
  const a = list.entries[teamId]?.anchor;
  if (!a || "reset" in a) throw new Error(`no real anchor for ${teamId}`);
  return a;
}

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
    rosterSeq: null,
    rosters: [],
    confirmingAdmins: new Map(),
    confirmingLists: new Map(),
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

  it("a server that leaves the list out: reported, nothing uploaded, a new device takes no team key", async () => {
    const w = world();
    w.server.spaceLists = false;
    const a = await open(w, A);
    await a.sync();
    const teamId = await a.createTeam("Ops");
    await a.sync();
    expect(puts(w, A)).toBe(0);
    expect(a.spaceListError()?.code).toBe(SPACE_LIST_MISSING);
    const a2 = await open(w, A);
    await a2.sync();
    expect(a2.team(teamId)).toBeUndefined();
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

describe("VaultAccount team key anchors", () => {
  it("creating a team and a personal vault writes an anchor for each", async () => {
    const w = world();
    const a = await open(w, A, new MemoryStorage(), true);
    await a.sync();
    const teamId = await a.createTeam("Ops");
    const vaultId = await a.createVault("Private");
    const list = (await serverList(w, A))!;
    for (const id of [teamId, vaultId]) {
      const anchor = realAnchor(list, id);
      expect(anchor.v).toBe(1);
      expect(await checkTeamKeyAnchor(await serverKey(w, id, A, 1), { teamId: id, keyVersion: 1 }, anchor.h)).toBe(true);
      // The anchor never moves the entry's own time.
      expect(list.entries[id]).toMatchObject({ state: "known" });
    }
  });

  it("an account opened without options writes anchors for created teams and backfills on unlock", async () => {
    const w = world();
    const storage = new MemoryStorage();
    const off = await open(w, A, storage);
    await off.sync();
    const old = await off.createTeam("Old");
    expect((await serverList(w, A))!.entries[old]?.anchor).toBeUndefined();
    off.lock();
    // No writeTeamAnchors at all: release B writes anchors by default.
    const a = await VaultAccount.open({
      api: w.server.client(A),
      storage,
      userId: A,
      accountKey: w.keys[A]!,
      userKeys: w.server.user(A).keys,
      now: w.now,
    });
    a.lock();
    await a.unlock(w.keys[A]!, null);
    // The unlock backfilled the team created while writing was off, without a sync.
    const afterUnlock = (await serverList(w, A))!;
    expect(await checkTeamKeyAnchor(await serverKey(w, old, A, 1), { teamId: old, keyVersion: 1 }, realAnchor(afterUnlock, old).h)).toBe(true);
    await a.sync();
    const created = await a.createTeam("New");
    const list = (await serverList(w, A))!;
    expect(realAnchor(list, created).v).toBe(1);
    expect(await checkTeamKeyAnchor(await serverKey(w, created, A, 1), { teamId: created, keyVersion: 1 }, realAnchor(list, created).h)).toBe(true);
  });

  it("backfill anchors every known team in one upload", async () => {
    const w = world();
    const storage = new MemoryStorage();
    const a = await open(w, A, storage);
    await a.sync();
    const ids = [await a.createTeam("One"), await a.createTeam("Two"), await a.createVault("Three")];
    for (const id of ids) expect((await serverList(w, A))!.entries[id]?.anchor).toBeUndefined();
    a.lock();
    const before = puts(w, A);
    const again = await open(w, A, storage, true);
    await again.sync();
    expect(puts(w, A) - before).toBe(1);
    const list = (await serverList(w, A))!;
    for (const id of ids) {
      expect(await checkTeamKeyAnchor(await serverKey(w, id, A, 1), { teamId: id, keyVersion: 1 }, realAnchor(list, id).h)).toBe(true);
    }
    // Nothing more to write.
    await again.sync();
    expect(puts(w, A) - before).toBe(1);
  });

  it("an anchor write does not undo a leave on another device", async () => {
    const w = world();
    const one = await open(w, A);
    await one.sync();
    const teamId = await one.createTeam("Ops");
    const key = await serverKey(w, teamId, A, 1);
    const storage2 = new MemoryStorage();
    const two = await open(w, A, storage2);
    await two.sync();
    expect(two.team(teamId)?.unverified).toBe(false);
    two.lock();

    await one.leave(teamId);
    // Device 2 comes back from its cache with an older list and backfills before it hears of the leave.
    const two2 = await open(w, A, storage2, true);
    two2.lock();
    await two2.unlock(w.keys[A]!, null);
    await one.sync();
    await two2.sync();
    expect(one.team(teamId)).toBeUndefined();
    expect(two2.team(teamId)).toBeUndefined();
    const list = (await serverList(w, A))!;
    expect(list.entries[teamId]).toMatchObject({ state: "dropped" });
    expect(await checkTeamKeyAnchor(key, { teamId, keyVersion: 1 }, realAnchor(list, teamId).h)).toBe(true);
  });

  it("a rejoined team is checked against the anchor on its dropped entry", async () => {
    const w = world();
    const a = await open(w, A, new MemoryStorage(), true);
    await a.sync();
    const teamId = await a.createTeam("Ops");
    const member = { ...w.server.team(teamId).members.get(A)! };
    await a.leave(teamId);
    const dropped = (await serverList(w, A))!.entries[teamId]!;
    expect(dropped).toMatchObject({ state: "dropped" });
    expect(realAnchor((await serverList(w, A))!, teamId).v).toBe(1);
    // The server lists the user again, with a key of its own.
    w.server.team(teamId).members.set(A, member);
    await forgeKey(w, teamId, 1);
    const b = await open(w, A, new MemoryStorage(), true);
    await b.sync();
    expect(b.rejoinedTeams()).toEqual([teamId]);
    await b.acknowledgeTeam(teamId);
    expect(b.team(teamId)).toBeUndefined();
    expect(b.mismatchedTeams()).toEqual([teamId]);
  });

  it("with writeTeamAnchors off nothing is written, but anchors are still checked", async () => {
    const w = world();
    const a = await open(w, A, new MemoryStorage(), true);
    await a.sync();
    const teamId = await a.createTeam("Ops");
    await forgeKey(w, teamId, 1);
    const b = await open(w, A);
    await b.sync();
    expect(b.team(teamId)).toBeUndefined();
    expect(b.mismatchedTeams()).toEqual([teamId]);
    const vaultId = await b.createVault("Private");
    await b.sync();
    const list = (await serverList(w, A))!;
    expect(list.entries[vaultId]).toMatchObject({ state: "known", kind: "personal" });
    expect(list.entries[vaultId]!.anchor).toBeUndefined();
  });

  it("no anchor is written for a team that isn't known", async () => {
    const w = world();
    const c = await open(w, C, new MemoryStorage(), true);
    await c.sync();
    await c.createTeam("Mine");
    const hostile = await serverMadeTeam(w, C);
    await c.sync();
    await c.sync();
    expect(c.team(hostile)?.unverified).toBe(true);
    expect((await serverList(w, C))!.entries[hostile]).toBeUndefined();
  });

  /**
   * A forged anchor: device B took the server's own key on trust and anchored it. A new device C,
   * offered the real key, is refused.
   */
  async function forgedAnchor() {
    const w = world();
    const a = await open(w, A);
    await a.sync();
    const teamId = await a.createTeam("Ops");
    await a.team(teamId)!.vault.saveItem(null, newItemPayload({ name: "One" }), null);
    await a.sync();
    const real = w.server.team(teamId).members.get(A)!.wrappedTeamKey;
    const realKey = await serverKey(w, teamId, A, 1);
    await forgeKey(w, teamId, 1);
    const b = await open(w, A, new MemoryStorage(), true);
    await b.sync();
    const forged = realAnchor((await serverList(w, A))!, teamId);
    w.server.team(teamId).members.get(A)!.wrappedTeamKey = real;
    const c = await open(w, A, new MemoryStorage(), true);
    await c.sync();
    return { w, teamId, realKey, forged, b, c };
  }

  it("resetTeamAnchor: next key taken on trust and anchored again", async () => {
    const { w, teamId, realKey, forged, c } = await forgedAnchor();
    expect(c.team(teamId)).toBeUndefined();
    await c.resetTeamAnchor(teamId);
    const view = c.team(teamId)!;
    expect(view.keyVersion).toBe(1);
    expect(view.lastError).toBeNull();
    expect(view.vault.items().map((i) => i.payload.name)).toEqual(["One"]);
    const list = (await serverList(w, A))!;
    const anchor = realAnchor(list, teamId);
    expect(await checkTeamKeyAnchor(realKey, { teamId, keyVersion: 1 }, anchor.h)).toBe(true);
    expect(anchor.h).not.toBe(forged.h);
    // Dated just before the anchor it replaces (the first real anchor wins); the entry itself is set now.
    expect(anchor.at).toBe(msBefore(forged.at));
    expect(list.entries[teamId]!.at > forged.at).toBe(true);
    // A fresh device now takes the real key.
    const d = await open(w, A);
    await d.sync();
    expect(d.team(teamId)?.keyVersion).toBe(1);
  });

  it("a no-key reset survives the device that still holds the forged anchor (receive and 409), and that device is flagged", async () => {
    const { w, teamId, forged, b, c } = await forgedAnchor();
    // q holds F in its cached list and writes on a stale revision later.
    const q = await open(w, A, new MemoryStorage(), true);
    await q.sync();
    expect(spaceListOf(q).entry(teamId)!.anchor).toEqual(forged);
    await c.resetTeamAnchor(teamId);
    const anchor = realAnchor((await serverList(w, A))!, teamId);
    expect(anchor.h).not.toBe(forged.h);
    // b holds F (and the forged key): its merge keeps the new anchor, and its key fails it.
    await b.sync();
    expect(realAnchor((await serverList(w, A))!, teamId)).toEqual(anchor);
    expect(b.mismatchedTeams()).toEqual([teamId]);
    const before = puts(w, A);
    await q.createVault("Stale");
    expect(puts(w, A) - before).toBe(2);
    expect(realAnchor((await serverList(w, A))!, teamId)).toEqual(anchor);
    await c.sync();
    expect(c.mismatchedTeams()).toEqual([]);
    expect(c.team(teamId)?.keyVersion).toBe(1);
  });

  it("a no-key reset with no key offered uploads nothing, survives a reload, and anchors the key taken later; no reset ever goes up", async () => {
    const { w, teamId, forged, b } = await forgedAnchor();
    const uploaded: SpaceList[] = [];
    const storage = new MemoryStorage();
    const c = await open(w, A, storage, true, uploaded);
    await c.sync();
    expect(c.mismatchedTeams()).toEqual([teamId]);
    const member = w.server.team(teamId).members.get(A)!;
    const real = member.wrappedTeamKey;
    member.wrappedTeamKey = null;
    const before = puts(w, A);
    await c.resetTeamAnchor(teamId);
    await c.sync();
    // Nothing went up: the server (and every other device) still has the anchor the reset replaces.
    expect(puts(w, A)).toBe(before);
    expect(realAnchor((await serverList(w, A))!, teamId)).toEqual(forged);
    expect(c.mismatchedTeams()).toEqual([]);
    expect(c.team(teamId)).toBeUndefined();
    // The reset waits for a key across a reload.
    c.lock();
    member.wrappedTeamKey = real;
    const c2 = await open(w, A, storage, true, uploaded);
    await c2.sync();
    expect(c2.team(teamId)?.keyVersion).toBe(1);
    const anchor = realAnchor((await serverList(w, A))!, teamId);
    expect(anchor.at).toBe(msBefore(forged.at));
    expect(await checkTeamKeyAnchor(await serverKey(w, teamId, A, 1), { teamId, keyVersion: 1 }, anchor.h)).toBe(true);
    await b.sync();
    expect(realAnchor((await serverList(w, A))!, teamId)).toEqual(anchor);
    // No list this client uploaded ever held a reset anchor.
    expect(uploaded.length).toBeGreaterThan(0);
    expect(uploaded.some((l) => Object.values(l.entries).some((e) => e.anchor && "reset" in e.anchor))).toBe(false);
  });

  it("a pending reset doesn't overwrite a different real anchor that arrived meanwhile: the key is judged by it", async () => {
    const { w, teamId, realKey, c } = await forgedAnchor();
    const member = w.server.team(teamId).members.get(A)!;
    const real = member.wrappedTeamKey;
    member.wrappedTeamKey = null;
    await c.resetTeamAnchor(teamId);
    // Another device's anchor of the real key, earlier than the forged one, arrives before the key does.
    const genuine = { v: 1, h: await teamKeyAnchor(realKey, { teamId, keyVersion: 1 }), at: "2000-01-01T00:00:01.000Z" };
    await putServerAnchor(w, A, teamId, genuine);
    member.wrappedTeamKey = real;
    await c.sync();
    expect(c.team(teamId)?.keyVersion).toBe(1);
    expect(c.mismatchedTeams()).toEqual([]);
    expect(spaceListOf(c).entry(teamId)!.anchor).toEqual(genuine);
    expect((await serverList(w, A))!.entries[teamId]!.anchor).toEqual(genuine);
    // The reset is over: a later sync writes nothing over it.
    await c.sync();
    expect((await serverList(w, A))!.entries[teamId]!.anchor).toEqual(genuine);
  });

  it("a pending reset whose offered key doesn't open is not a dead end: the team is listed, and the reset can be made again", async () => {
    const { w, teamId, forged, c } = await forgedAnchor();
    const member = w.server.team(teamId).members.get(A)!;
    const real = member.wrappedTeamKey;
    // The server offers a sealed key that doesn't open here (tampered).
    const tail = real!.slice(-8);
    member.wrappedTeamKey = real!.slice(0, -8) + (tail === "AAAAAAAA" ? "BBBBBBBB" : "AAAAAAAA");
    const before = puts(w, A);
    await c.resetTeamAnchor(teamId);
    expect(puts(w, A)).toBe(before);
    expect(c.team(teamId)).toBeUndefined();
    expect(c.mismatchedTeamDetails().map((t) => ({ c: t.canCheckAgain, h: t.heldKeyMismatch }))).toEqual([{ c: false, h: false }]);
    // Reset again once the server offers a key that opens: it is taken and anchored before the forged anchor.
    member.wrappedTeamKey = real;
    await c.resetTeamAnchor(teamId);
    expect(c.mismatchedTeams()).toEqual([]);
    expect(c.team(teamId)?.keyVersion).toBe(1);
    expect(realAnchor((await serverList(w, A))!, teamId).at).toBe(msBefore(forged.at));
  });

  it("mismatchedTeams lists a mismatched team, and not after resetTeamAnchor lets the real key in", async () => {
    const { teamId, c } = await forgedAnchor();
    expect(c.mismatchedTeams()).toEqual([teamId]);
    await c.resetTeamAnchor(teamId);
    expect(c.mismatchedTeams()).toEqual([]);
    expect(c.team(teamId)?.unverified).toBe(false);
  });

  it("resetTeamAnchor wipes a forged key held on this device from before a reset", async () => {
    const w = world();
    const a = await open(w, A);
    await a.sync();
    const teamId = await a.createTeam("Ops");
    const real = w.server.team(teamId).members.get(A)!.wrappedTeamKey;
    await forgeKey(w, teamId, 1);
    const storage = new MemoryStorage();
    const b = await open(w, A, storage, true);
    await b.sync();
    const forgedSealed = storage.teamsSnapshot(A)!.sealedKeys.find((k) => k.teamId === teamId)!.wrappedTeamKey;
    const held = (b as unknown as { spaces: Map<string, { keys: Map<number, Uint8Array> }> }).spaces.get(teamId)!.keys.get(1)!;
    // The server goes back to the real key; another device of the user's reset the team's trusted key
    // after this device took the forged one: the key held here is no longer trusted. (Under a real
    // anchor the reset here would keep the key held here instead: see the held-key reset tests.)
    w.server.team(teamId).members.get(A)!.wrappedTeamKey = real;
    await putServerAnchor(w, A, teamId, { reset: true, at: "2100-01-01T00:00:00.000Z" });
    await b.sync();
    expect(b.mismatchedTeamDetails().map((t) => t.heldKeyMismatch)).toEqual([false]);
    expect(storage.teamsSnapshot(A)!.sealedKeys.find((k) => k.teamId === teamId)!.wrappedTeamKey).toBe(forgedSealed);
    expect(b.mismatchedTeams()).toEqual([teamId]);
    await b.resetTeamAnchor(teamId);
    expect(held.every((x) => x === 0)).toBe(true);
    // The key the server offers now is taken (on trust) and anchored; the forged one is gone.
    expect(b.team(teamId)!.lastError).toBeNull();
    expect(await checkTeamKeyAnchor(await serverKey(w, teamId, A, 1), { teamId, keyVersion: 1 }, realAnchor((await serverList(w, A))!, teamId).h)).toBe(true);
    await b.sync();
    const sealed = storage.teamsSnapshot(A)!.sealedKeys.filter((k) => k.teamId === teamId).map((k) => k.wrappedTeamKey);
    expect(sealed).toEqual([real]);
    expect(sealed).not.toContain(forgedSealed);
  });

  it("resetTeamAnchor never uploads an edit made under a forged key held from before a reset", async () => {
    const w = world();
    const a = await open(w, A);
    await a.sync();
    const teamId = await a.createTeam("Ops");
    const real = w.server.team(teamId).members.get(A)!.wrappedTeamKey;
    await forgeKey(w, teamId, 1);
    const storage = new MemoryStorage();
    const b = await open(w, A, storage, true);
    await b.sync();
    // B's team space is offline while the user saves an item under the forged (version 1) key.
    const space = w.server.team(teamId).space;
    space.offline = true;
    await b.team(teamId)!.vault.saveItem(null, newItemPayload({ name: "Secret" }), null).catch(() => undefined);
    expect(b.team(teamId)!.vault.pendingWrites()).toHaveLength(1);
    space.offline = false;
    // The server goes back to the real key (same version); another device reset the team's trusted key
    // after this device took the forged one: the user resets here too.
    w.server.team(teamId).members.get(A)!.wrappedTeamKey = real;
    await putServerAnchor(w, A, teamId, { reset: true, at: "2100-01-01T00:00:00.000Z" });
    await b.sync();
    expect(b.mismatchedTeams()).toEqual([teamId]);
    expect(b.mismatchedTeamDetails().map((t) => t.heldKeyMismatch)).toEqual([false]);
    // The edit made under the forged key is not pushed while the team is mismatched.
    expect(space.itemRows.size).toBe(0);
    await b.resetTeamAnchor(teamId);
    await b.sync();
    await b.sync();
    expect(space.itemRows.size).toBe(0);
    expect(b.team(teamId)!.vault.pendingWrites()).toEqual([]);
    expect(b.team(teamId)!.vault.rejected()).toEqual([]);
    expect(b.team(teamId)!.vault.items()).toEqual([]);
    expect(b.team(teamId)!.lastError).toBeNull();
    // The genuine device sees nothing it can't read.
    await a.sync();
    expect(a.team(teamId)!.vault.items()).toEqual([]);
    expect(a.team(teamId)!.vault.rejected()).toEqual([]);
  });

  it("an anchor conflict shows as a space list error", async () => {
    const w = world();
    const a = await open(w, A, new MemoryStorage(), true);
    await a.sync();
    const teamId = await a.createTeam("Ops");
    expect(a.spaceListError()).toBeNull();
    const u = w.server.user(A);
    const list = (await serverList(w, A))!;
    const h = await teamKeyAnchor(createTeamKey(), { teamId, keyVersion: 1 });
    const at = new Date(Date.UTC(2030, 0, 1)).toISOString();
    list.entries[teamId] = { ...list.entries[teamId]!, anchor: { v: 1, h, at } };
    u.spaceList = { enc: await encryptSpaceList(w.keys[A]!, A, { ...list, version: list.version + 1 }), revision: u.spaceList!.revision + 1 };
    await a.sync();
    expect(a.spaceListError()).toMatchObject({ code: TEAM_ANCHOR_CONFLICT });
    // A refused list is the error shown first (the conflict doesn't mask it).
    u.spaceList = { enc: await encryptSpaceList(generateKey(), A, list), revision: u.spaceList!.revision + 1 };
    await a.sync();
    expect(a.spaceListError()).toMatchObject({ code: "decrypt" });
  });
});

/**
 * The genuine anchor (of the team's version then) is written by another device, `y`; the server
 * replays the list from before it, with a key of its own labelled `forgedVersion`, to a brand-new
 * device `n` (writing on) that takes it on trust and anchors it on that list. The server then offers
 * the real key again; `n` has not seen the real list yet.
 */
async function forgedAroundAnchor(forgedVersion: number, rotate: boolean) {
  const w = world();
  const x = await open(w, A);
  await x.sync();
  const teamId = await x.createTeam("Ops");
  if (rotate) {
    w.server.team(teamId).rotationPending = true;
    await x.sync();
  }
  const pre = (await serverList(w, A))!;
  const y = await open(w, A, new MemoryStorage(), true);
  await y.sync();
  const real = (await serverList(w, A))!;
  const anchor = realAnchor(real, teamId);
  const member = w.server.team(teamId).members.get(A)!;
  const realSealed = member.wrappedTeamKey;
  const realVersion = w.server.team(teamId).space.keyVersion;
  await forgeKey(w, teamId, forgedVersion);
  await serveList(w, A, pre);
  const n = await open(w, A, new MemoryStorage(), true);
  await n.sync();
  expect([...spaceIn(n, teamId).keys.keys()]).toEqual([forgedVersion]);
  member.wrappedTeamKey = realSealed;
  w.server.team(teamId).space.keyVersion = realVersion;
  return { w, teamId, n, y, real, anchor, member, realSealed };
}

const COULDNT_CHECK = "This team's key couldn't be checked yet";
const OTHER_DEVICE = "Another of your devices trusts a different key for this team. Check that device.";

describe("VaultAccount team key anchors: held keys, resets and conflicts (writing on)", () => {
  it("a device holding the real key sees a forged anchor at its version: mismatched, closed, nothing written", async () => {
    const w = world();
    const storage = new MemoryStorage();
    const a = await open(w, A, storage);
    await a.sync();
    const teamId = await a.createTeam("Ops");
    a.lock();
    const forged = await forgedAnchor1(w, teamId);
    await putServerAnchor(w, A, teamId, forged);
    // The same device, now writing anchors: it holds the real key and must not anchor it over the forged one.
    const a2 = await open(w, A, storage, true);
    await a2.sync();
    expect(a2.mismatchedTeams()).toEqual([teamId]);
    expect(a2.team(teamId)).toBeUndefined();
    expect(spaceIn(a2, teamId).lastError?.code).toBe(TEAM_KEY_ANCHOR_MISMATCH);
    await a2.sync();
    expect((await serverList(w, A))!.entries[teamId]!.anchor).toEqual(forged);
  });

  it("a device holding only a newer key walks down to a forged anchor's older version: mismatched", async () => {
    const w = world();
    const a = await open(w, A);
    await a.sync();
    const teamId = await a.createTeam("Ops");
    w.server.team(teamId).rotationPending = true;
    await a.sync();
    expect(w.server.team(teamId).space.keyVersion).toBe(2);
    // A new device takes version 2 on trust and anchors it.
    const n = await open(w, A, new MemoryStorage(), true);
    await n.sync();
    expect(realAnchor((await serverList(w, A))!, teamId).v).toBe(2);
    expect([...spaceIn(n, teamId).keys.keys()]).toEqual([2]);
    // The genuine anchor of version 1, written before the held one: it wins the merge, and is checked through the link, and fine.
    const genuine = { v: 1, h: await teamKeyAnchor(await keyOf(a, teamId, 1), { teamId, keyVersion: 1 }), at: "2000-01-01T00:00:01.000Z" };
    await putServerAnchor(w, A, teamId, genuine);
    await n.sync();
    expect(n.mismatchedTeams()).toEqual([]);
    expect(n.team(teamId)?.keyVersion).toBe(2);
    expect((await serverList(w, A))!.entries[teamId]!.anchor).toEqual(genuine);
    // A forged anchor of the same version written later does not replace the genuine one: the first real anchor wins.
    const later = await forgedAnchor1(w, teamId, 1);
    await putServerAnchor(w, A, teamId, later);
    await n.sync();
    // Same version, different hash: the disagreement is surfaced, and the genuine anchor stays. The key
    // here matches it, so the team stays open, with a warning naming the other device.
    expect(n.spaceListError()).toMatchObject({ code: TEAM_ANCHOR_CONFLICT });
    expect(n.mismatchedTeams()).toEqual([]);
    expect(n.team(teamId)?.lastError).toMatchObject({ code: TEAM_KEY_UNTRUSTED, message: OTHER_DEVICE });
    expect((await serverList(w, A))!.entries[teamId]!.anchor).toEqual(genuine);
    expect((await serverList(w, A))!.entries[teamId]!.anchor).not.toEqual(later);
    // A forged one of version 1 that is earlier than the genuine anchor wins the merge: the held key does not lead to it.
    const forged = { ...(await forgedAnchor1(w, teamId, 1)), at: "2000-01-01T00:00:00.000Z" };
    await putServerAnchor(w, A, teamId, forged);
    await n.sync();
    expect(n.mismatchedTeams()).toEqual([teamId]);
    expect(n.team(teamId)).toBeUndefined();
    expect((await serverList(w, A))!.entries[teamId]!.anchor).toEqual(forged);
  });

  describe("a held key that can't be checked through the links is 'can't tell', not a mismatch", () => {
    
    /**
     * A device that holds only version 2, taken before the team had an anchor; then the genuine anchor of
     * version 1 is written (by another device): the check needs the version-2 link.
     */
    async function walkDownSetup() {
      const w = world();
      const a = await open(w, A);
      await a.sync();
      const teamId = await a.createTeam("Ops");
      w.server.team(teamId).rotationPending = true;
      await a.sync();
      const n = await open(w, A);
      await n.sync();
      expect([...spaceIn(n, teamId).keys.keys()]).toEqual([2]);
      const genuine = { v: 1, h: await teamKeyAnchor(await keyOf(a, teamId, 1), { teamId, keyVersion: 1 }), at: w.now().toISOString() };
      await putServerAnchor(w, A, teamId, genuine);
      return { w, a, n, teamId, genuine };
    }

    async function expectCantTell(w: World, n: VaultAccount, teamId: string, genuine: TeamKeyAnchor) {
      expect(n.mismatchedTeams()).toEqual([]);
      expect(n.team(teamId)?.keyVersion).toBe(2);
      expect(spaceIn(n, teamId).lastError).toMatchObject({ code: TEAM_KEY_UNTRUSTED, message: COULDNT_CHECK });
      expect((await serverList(w, A))!.entries[teamId]!.anchor).toEqual(genuine);
    }

    it("held key, links answer lacks a link: not mismatched, team stays open, lastError team_key_untrusted, no anchor written", async () => {
      const { w, n, teamId, genuine } = await walkDownSetup();
      w.server.team(teamId).keyLinks.delete(2);
      await n.sync();
      await expectCantTell(w, n, teamId, genuine);
    });

    it("held key, a link doesn't open: same", async () => {
      const { w, n, teamId, genuine } = await walkDownSetup();
      w.server.team(teamId).keyLinks.set(2, "AAAA");
      await n.sync();
      await expectCantTell(w, n, teamId, genuine);
    });

    it("links request fails: same, and re-checked on the next sync", async () => {
      const { w, n, teamId, genuine } = await walkDownSetup();
      w.server.failKeyLinks = 100; // a sync may activate more than once: every request in it fails
      await n.sync();
      await expectCantTell(w, n, teamId, genuine);
      w.server.failKeyLinks = 0;
      await n.sync();
      expect(n.mismatchedTeams()).toEqual([]);
      expect(spaceIn(n, teamId).lastError).toBeNull();
    });

    it("once the links are there and match, the error clears", async () => {
      const { w, n, teamId, genuine } = await walkDownSetup();
      const link = w.server.team(teamId).keyLinks.get(2)!;
      w.server.team(teamId).keyLinks.delete(2);
      await n.sync();
      await expectCantTell(w, n, teamId, genuine);
      w.server.team(teamId).keyLinks.set(2, link);
      await n.sync();
      expect(n.mismatchedTeams()).toEqual([]);
      expect(n.team(teamId)?.keyVersion).toBe(2);
      expect(spaceIn(n, teamId).lastError).toBeNull();
    });

    it("an already mismatched team stays mismatched, with its mismatch error, when the links can't be fetched", async () => {
      const { w, n, teamId } = await walkDownSetup();
      const forged = { ...(await forgedAnchor1(w, teamId, 1)), at: "2000-01-01T00:00:00.000Z" };
      await putServerAnchor(w, A, teamId, forged);
      await n.sync();
      expect(n.mismatchedTeams()).toEqual([teamId]);
      w.server.failKeyLinks = 1;
      await n.sync();
      expect(n.mismatchedTeams()).toEqual([teamId]);
      expect(spaceIn(n, teamId).lastError?.code).toBe(TEAM_KEY_ANCHOR_MISMATCH);
    });
  });

  describe("a held key that can't be checked gets no trust from that unless it was held before the anchor, or verified against it", () => {
    it("a forged key labelled anchor.v + 1, its link withheld: the team closes (mismatch, check again offered)", async () => {
      const { w, teamId, n, real, anchor } = await forgedAroundAnchor(2, false);
      expect(anchor.v).toBe(1);
      expect(w.server.team(teamId).keyLinks.has(2)).toBe(false);
      // The server keeps offering the forged key, and has no link for it.
      await forgeKey(w, teamId, 2);
      await serveList(w, A, real);
      await n.sync();
      expect(n.mismatchedTeams()).toEqual([teamId]);
      expect(n.team(teamId)).toBeUndefined();
      expect(spaceIn(n, teamId).lastError?.code).toBe(TEAM_KEY_ANCHOR_MISMATCH);
      expect(n.mismatchedTeamDetails().map((t) => t.canCheckAgain)).toEqual([true]);
      // The first anchor stays.
      expect((await serverList(w, A))!.entries[teamId]!.anchor).toEqual(anchor);
    });

    it("a forged key labelled below the anchor's version: the team closes", async () => {
      const { w, teamId, n, real, anchor } = await forgedAroundAnchor(1, true);
      expect(anchor.v).toBe(2);
      await serveList(w, A, real);
      await n.sync();
      expect(n.mismatchedTeams()).toEqual([teamId]);
      expect(n.team(teamId)).toBeUndefined();
    });

    it("a key held from before an anchor of a newer version stays open while the newer key can't be had", async () => {
      const w = world();
      const x = await open(w, A);
      await x.sync();
      const teamId = await x.createTeam("Ops");
      const storage = new MemoryStorage();
      const m = await open(w, A, storage);
      await m.sync();
      expect([...spaceIn(m, teamId).keys.keys()]).toEqual([1]);
      w.server.team(teamId).rotationPending = true;
      await x.sync();
      // Another device anchors version 2; the link from 2 to 1 is withheld from this one.
      const y = await open(w, A, new MemoryStorage(), true);
      await y.sync();
      expect(realAnchor((await serverList(w, A))!, teamId).v).toBe(2);
      w.server.team(teamId).keyLinks.delete(2);
      await m.sync();
      expect(m.mismatchedTeams()).toEqual([]);
      expect(m.team(teamId)?.keyVersion).toBe(1);
    });

    it("a key verified against the anchor survives a reload with the links withheld", async () => {
      const w = world();
      const a = await open(w, A, new MemoryStorage(), true);
      await a.sync();
      const teamId = await a.createTeam("Ops");
      w.server.team(teamId).rotationPending = true;
      await a.sync();
      expect(realAnchor((await serverList(w, A))!, teamId).v).toBe(1);
      // A new device takes version 2 by walking down to the anchor of version 1.
      const storage = new MemoryStorage();
      const n = await open(w, A, storage, true);
      await n.sync();
      expect(n.team(teamId)?.keyVersion).toBe(2);
      n.lock();
      // As an app from before the older keys were kept left it: version 1 can't be compared here.
      const cached = storage.teamsSnapshot(A)!;
      await storage.saveTeams(A, { ...cached, sealedKeys: cached.sealedKeys.filter((k) => k.teamId !== teamId || k.keyVersion === 2) });
      w.server.team(teamId).keyLinks.delete(2);
      const n2 = await open(w, A, storage, true);
      await n2.sync();
      expect(n2.mismatchedTeams()).toEqual([]);
      expect(n2.team(teamId)?.keyVersion).toBe(2);
      expect(spaceIn(n2, teamId).lastError).toBeNull();
    });

    it("an older cache without checkedAnchor still loads (the check is just made again)", async () => {
      const w = world();
      const a = await open(w, A, new MemoryStorage(), true);
      await a.sync();
      const teamId = await a.createTeam("Ops");
      const storage = new MemoryStorage();
      const n = await open(w, A, storage, true);
      await n.sync();
      n.lock();
      const cached = storage.teamsSnapshot(A)!;
      expect(cached.checkedAnchor).toEqual([{ teamId, anchor: `1:${realAnchor((await serverList(w, A))!, teamId).h}` }]);
      delete cached.checkedAnchor;
      await storage.saveTeams(A, cached);
      const n2 = await open(w, A, storage, true);
      await n2.sync();
      expect(n2.team(teamId)?.keyVersion).toBe(1);
      expect(n2.mismatchedTeams()).toEqual([]);
    });
  });

  it("invites() before the first sync on a new device takes no first key; the sync then checks it", async () => {
    const w = world();
    const a = await open(w, A, new MemoryStorage(), true);
    await a.sync();
    const teamId = await a.createTeam("Ops");
    await forgeKey(w, teamId, 1);
    const storage = new MemoryStorage();
    const n = await open(w, A, storage, true);
    await n.invites();
    expect(n.team(teamId)).toBeUndefined();
    expect(spaceIn(n, teamId).keys.size).toBe(0);
    expect(storage.teamsSnapshot(A)!.sealedKeys).toEqual([]);
    expect(n.mismatchedTeams()).toEqual([]);
    await n.sync();
    expect(n.team(teamId)).toBeUndefined();
    expect(n.mismatchedTeams()).toEqual([teamId]);
    expect(storage.teamsSnapshot(A)!.sealedKeys).toEqual([]);
  });

  it("a server that leaves the list out: neither invites() nor the first sync takes a first key", async () => {
    const w = world();
    w.server.spaceLists = false;
    const a = await open(w, A);
    const teamId = await a.createTeam("Ops");
    const n = await open(w, A, new MemoryStorage(), true);
    await n.invites();
    expect(n.team(teamId)).toBeUndefined();
    await n.sync();
    expect(n.team(teamId)).toBeUndefined();
    expect(spaceIn(n, teamId).keys.size).toBe(0);
  });

  it("a server that says there is no list yet counts as a list received (trust on first use)", async () => {
    const w = world();
    const a = await open(w, A);
    const teamId = await a.createTeam("Ops");
    w.server.user(A).spaceList = null;
    const n = await open(w, A, new MemoryStorage(), true);
    await n.sync();
    expect(n.team(teamId)?.keyVersion).toBe(1);
  });

  for (const write of [false, true]) {
    it(`a new device fed a pre-anchor list, then the real one, checks the key it took (writing ${write ? "on" : "off"})`, async () => {
      const w = world();
      const x = await open(w, A);
      await x.sync();
      const teamId = await x.createTeam("Ops");
      const pre = (await serverList(w, A))!;
      expect(pre.entries[teamId]!.anchor).toBeUndefined();
      // Another device anchors the real key.
      const y = await open(w, A, new MemoryStorage(), true);
      await y.sync();
      const real = (await serverList(w, A))!;
      expect(realAnchor(real, teamId).v).toBe(1);
      const realSealed = w.server.team(teamId).members.get(A)!.wrappedTeamKey;
      // The server replays the pre-anchor list and a key of its own to a brand-new device.
      await forgeKey(w, teamId, 1);
      await serveList(w, A, pre);
      const n = await open(w, A, new MemoryStorage(), write);
      await n.sync();
      expect(n.team(teamId)?.keyVersion).toBe(1);
      // Then the real list (and key) again.
      w.server.team(teamId).members.get(A)!.wrappedTeamKey = realSealed;
      await serveList(w, A, real);
      await n.sync();
      expect(n.mismatchedTeams()).toEqual([teamId]);
      expect(n.team(teamId)).toBeUndefined();
      // The device that holds the real key is not misled by what the new one wrote: the first real anchor wins.
      await y.sync();
      expect(y.mismatchedTeams()).toEqual([]);
    });
  }

  it("after a reset anchor in the list (an older build's, or replayed), a device holding a key from before does not re-anchor it, and is offered the reset", async () => {
    const w = world();
    const x = await open(w, A);
    await x.sync();
    const teamId = await x.createTeam("Ops");
    const member = w.server.team(teamId).members.get(A)!;
    const real = member.wrappedTeamKey;
    // B takes the server's own key on trust and anchors it.
    await forgeKey(w, teamId, 1);
    const b = await open(w, A, new MemoryStorage(), true);
    await b.sync();
    expect(realAnchor((await serverList(w, A))!, teamId).v).toBe(1);
    // The server goes back to the real key: a new device C refuses it. The list then holds a bare reset
    // (this client never uploads one; an older build of it did).
    member.wrappedTeamKey = real;
    const c = await open(w, A, new MemoryStorage(), true);
    await c.sync();
    expect(c.mismatchedTeams()).toEqual([teamId]);
    const reset = { reset: true as const, at: w.now().toISOString() };
    await putServerAnchor(w, A, teamId, reset);
    member.wrappedTeamKey = null;
    await c.sync();
    expect(spaceListOf(c).entry(teamId)!.anchor).toEqual(reset);
    member.wrappedTeamKey = real;
    // B holds the forged key from before the reset: it does not anchor it again, and is offered the reset.
    await b.sync();
    await b.sync();
    expect((await serverList(w, A))!.entries[teamId]!.anchor).toEqual(reset);
    expect(b.mismatchedTeams()).toEqual([teamId]);
    expect(b.team(teamId)).toBeUndefined();
    expect(b.mismatchedTeamDetails().map((t) => t.heldKeyMismatch)).toEqual([false]);
    // B resets too: it takes the server's current key and anchors it, later than the reset.
    await b.resetTeamAnchor(teamId);
    const anchor = realAnchor((await serverList(w, A))!, teamId);
    expect(await checkTeamKeyAnchor(await serverKey(w, teamId, A, 1), { teamId, keyVersion: 1 }, anchor.h)).toBe(true);
    expect(anchor.at > reset.at).toBe(true);
    expect(b.mismatchedTeams()).toEqual([]);
    expect(b.team(teamId)?.keyVersion).toBe(1);
    // C, which has seen the reset, takes it now as well, checked against that anchor. (A device that never
    // saw the reset keeps the earlier real anchor: over a reset the anchor can't also be earlier than the
    // real anchor the reset replaced. Known limit, spec §5.5: this client never uploads a bare reset.)
    await c.sync();
    expect(c.team(teamId)?.keyVersion).toBe(1);
  });

  it("a sync that takes a key after an offline reset uploads the anchor, never the bare reset first", async () => {
    const w = world();
    const x = await open(w, A);
    await x.sync();
    const teamId = await x.createTeam("Ops");
    const member = w.server.team(teamId).members.get(A)!;
    const real = member.wrappedTeamKey;
    await forgeKey(w, teamId, 1);
    const b = await open(w, A, new MemoryStorage(), true);
    await b.sync();
    member.wrappedTeamKey = real;
    const c = await open(w, A, new MemoryStorage(), true);
    await c.sync();
    // C resets while the list can't go up (and no key is offered).
    member.wrappedTeamKey = null;
    w.server.failSpaceListPuts = 5;
    await c.resetTeamAnchor(teamId);
    w.server.failSpaceListPuts = 0;
    member.wrappedTeamKey = real;
    const before = puts(w, A);
    await c.sync();
    // One upload, already carrying the new anchor.
    expect(puts(w, A) - before).toBe(1);
    expect(realAnchor((await serverList(w, A))!, teamId).v).toBe(1);
  });

  it("an anchor conflict stays shown across syncs and a reload; a device whose key matches the first anchor stays open, with a warning", async () => {
    const w = world();
    const storage = new MemoryStorage();
    const a = await open(w, A, storage, true);
    await a.sync();
    const teamId = await a.createTeam("Ops");
    await putServerAnchor(w, A, teamId, await forgedAnchor1(w, teamId));
    await a.sync();
    expect(a.spaceListError()).toMatchObject({ code: TEAM_ANCHOR_CONFLICT });
    await a.sync();
    await a.sync();
    expect(a.spaceListError()).toMatchObject({ code: TEAM_ANCHOR_CONFLICT });
    expect(a.mismatchedTeams()).toEqual([]);
    expect(a.team(teamId)?.lastError).toMatchObject({ code: TEAM_KEY_UNTRUSTED, message: OTHER_DEVICE });
    // Nothing to check again or reset here.
    await expect(a.checkTeamAgain(teamId)).rejects.toMatchObject({ code: "unknown_team" });
    await expect(a.resetTeamAnchor(teamId)).rejects.toMatchObject({ code: "unknown_team" });
    a.lock();
    const a2 = await open(w, A, storage, true);
    expect(a2.spaceListError()).toMatchObject({ code: TEAM_ANCHOR_CONFLICT });
    expect(a2.mismatchedTeams()).toEqual([]);
    expect(a2.team(teamId)?.lastError).toMatchObject({ code: TEAM_KEY_UNTRUSTED, message: OTHER_DEVICE });
    await a2.sync();
    expect(a2.spaceListError()).toMatchObject({ code: TEAM_ANCHOR_CONFLICT });
    expect(a2.team(teamId)?.lastError).toMatchObject({ code: TEAM_KEY_UNTRUSTED, message: OTHER_DEVICE });
    // The team's anchor changing (a reset made on another device) ends the conflict.
    await putServerAnchor(w, A, teamId, { reset: true, at: "2100-01-01T00:00:00.000Z" });
    await a2.sync();
    expect(a2.spaceListError()).toBeNull();
  });

  it("a conflict: the device whose key fails the first anchor is closed, can check again, and that clears its conflict", async () => {
    const { w, teamId, n, y, anchor } = await forgedAroundAnchor(1, false);
    // n anchored its forged key on the replayed list, later than the real anchor; that list went up.
    const forged = realAnchor((await serverList(w, A))!, teamId);
    expect(forged.h).not.toBe(anchor.h);
    expect(forged.at > anchor.at).toBe(true);
    // The honest device merges it: a conflict; the first (real) anchor wins and its key matches it.
    await y.sync();
    expect(y.spaceListError()).toMatchObject({ code: TEAM_ANCHOR_CONFLICT });
    expect(y.mismatchedTeams()).toEqual([]);
    expect(y.team(teamId)?.keyVersion).toBe(1);
    expect(y.team(teamId)?.lastError).toMatchObject({ code: TEAM_KEY_UNTRUSTED, message: OTHER_DEVICE });
    expect((await serverList(w, A))!.entries[teamId]!.anchor).toEqual(anchor);
    // The device with the forged key merges the real list: same conflict, but its key fails the winner.
    await n.sync();
    expect(n.spaceListError()).toMatchObject({ code: TEAM_ANCHOR_CONFLICT });
    expect(n.mismatchedTeams()).toEqual([teamId]);
    expect(n.team(teamId)).toBeUndefined();
    expect(n.mismatchedTeamDetails().map((t) => t.canCheckAgain)).toEqual([true]);
    const before = puts(w, A);
    await n.checkTeamAgain(teamId);
    expect(puts(w, A)).toBe(before);
    expect(n.mismatchedTeams()).toEqual([]);
    expect(n.team(teamId)?.keyVersion).toBe(1);
    expect(n.team(teamId)?.lastError).toBeNull();
    expect(n.spaceListError()).toBeNull();
    expect(await checkTeamKeyAnchor(await keyOf(n, teamId, 1), { teamId, keyVersion: 1 }, anchor.h)).toBe(true);
    await n.sync();
    expect(n.spaceListError()).toBeNull();
    expect((await serverList(w, A))!.entries[teamId]!.anchor).toEqual(anchor);
  });

  it("checkTeamAgain keeps the conflict recorded here when the wipe fails", async () => {
    const { teamId, n, y } = await forgedAroundAnchor(1, false);
    await y.sync();
    await n.sync();
    expect(n.spaceListError()).toMatchObject({ code: TEAM_ANCHOR_CONFLICT });
    expect(n.mismatchedTeamDetails().map((t) => t.canCheckAgain)).toEqual([true]);
    const storage = (n as unknown as { storage: MemoryStorage }).storage;
    const removeSpace = storage.removeSpace.bind(storage);
    storage.removeSpace = async () => {
      throw new Error("disk full");
    };
    await expect(n.checkTeamAgain(teamId)).rejects.toThrow("disk full");
    expect(n.spaceListError()).toMatchObject({ code: TEAM_ANCHOR_CONFLICT });
    storage.removeSpace = removeSpace;
    await n.checkTeamAgain(teamId);
    expect(n.spaceListError()).toBeNull();
  });

  it("a reset under a future-dated anchor anchors the key at its own time, not the future's, and wins when that anchor comes back", async () => {
    const w = world();
    // Writing off: the team has no anchor until the fast-clock device writes the first one.
    const a = await open(w, A);
    await a.sync();
    const teamId = await a.createTeam("Ops");
    // A device with a fast clock wrote the first anchor (here: one this device's key fails).
    const future = { ...(await forgedAnchor1(w, teamId)), at: "2100-01-01T00:00:00.000Z" };
    const list = (await serverList(w, A))!;
    list.entries[teamId] = { ...list.entries[teamId]!, anchor: future };
    await serveList(w, A, list);
    // A new device, offered the real key, refuses it: a first-key mismatch. It resets.
    const n = await open(w, A, new MemoryStorage(), true);
    await n.sync();
    expect(n.mismatchedTeamDetails().map((t) => t.heldKeyMismatch)).toEqual([false]);
    await n.resetTeamAnchor(teamId);
    const anchor = realAnchor((await serverList(w, A))!, teamId);
    expect(anchor.at < "2027").toBe(true);
    expect(anchor.at).toBe(spaceIn(n, teamId).trustedAt);
    // A device holding the key from before the future anchor keeps it: anchored at its own time of taking.
    a.lock();
    await serveList(w, A, list);
    const a2 = await open(w, A, (a as unknown as { storage: MemoryStorage }).storage, true);
    await a2.sync();
    expect(a2.mismatchedTeamDetails().map((t) => ({ c: t.canCheckAgain, h: t.heldKeyMismatch }))).toEqual([{ c: false, h: true }]);
    const taken = spaceIn(a2, teamId).trustedAt!;
    await a2.resetTeamAnchor(teamId);
    const kept = realAnchor((await serverList(w, A))!, teamId);
    expect(kept.at).toBe(taken);
    // The server replays the list with the future anchor: the kept anchor still wins.
    await serveList(w, A, list);
    await a2.sync();
    expect(spaceListOf(a2).entry(teamId)!.anchor).toEqual(kept);
  });

  it("an anchor written over a reset dated ahead of this device's clock is dated 1ms after it", async () => {
    const w = world();
    const x = await open(w, A);
    await x.sync();
    const teamId = await x.createTeam("Ops");
    await putServerAnchor(w, A, teamId, { reset: true, at: "2100-01-01T00:00:00.000Z" });
    const n = await open(w, A, new MemoryStorage(), true);
    await n.sync();
    expect(n.team(teamId)?.keyVersion).toBe(1);
    const anchor = realAnchor((await serverList(w, A))!, teamId);
    expect(anchor.at).toBe("2100-01-01T00:00:00.001Z");
    expect(await checkTeamKeyAnchor(await keyOf(n, teamId, 1), { teamId, keyVersion: 1 }, anchor.h)).toBe(true);
  });

  it("an anchor time that can't be read never throws inside unlock, sync or a reset", async () => {
    const w = world();
    const storage = new MemoryStorage();
    const a = await open(w, A, storage);
    await a.sync();
    const teamId = await a.createTeam("Ops");
    a.lock();
    // A cached list (not checked against the wire schema) with a reset whose time doesn't parse, and
    // sorts before the key's own time: the key counts as taken after it, so an anchor is written over it.
    const cached = storage.teamsSnapshot(A)!;
    cached.spaceList!.entries[teamId] = { ...cached.spaceList!.entries[teamId]!, anchor: { reset: true, at: "0000-garbage" } };
    await storage.saveTeams(A, cached);
    const a2 = await open(w, A, storage, true);
    await a2.sync();
    a2.lock();
    await a2.unlock(w.keys[A]!, null);
    expect(a2.team(teamId)?.keyVersion).toBe(1);
    expect(spaceListOf(a2).entry(teamId)!.anchor).toMatchObject({ v: 1 });
    // One that sorts after it: the key is mismatched, and the reset still goes through.
    a2.lock();
    const c2 = storage.teamsSnapshot(A)!;
    c2.spaceList!.entries[teamId] = { ...c2.spaceList!.entries[teamId]!, anchor: { reset: true, at: "zzz" } };
    await storage.saveTeams(A, c2);
    const a3 = await open(w, A, storage, true);
    expect(a3.mismatchedTeams()).toEqual([teamId]);
    await a3.resetTeamAnchor(teamId);
    expect(a3.mismatchedTeams()).toEqual([]);
    expect(a3.team(teamId)?.keyVersion).toBe(1);
  });

  it("writing off: neither unlock nor sync writes or uploads an anchor for known teams", async () => {
    const w = world();
    const storage = new MemoryStorage();
    const a = await open(w, A, storage);
    await a.sync();
    const ids = [await a.createTeam("One"), await a.createVault("Two")];
    const before = puts(w, A);
    a.lock();
    await a.unlock(w.keys[A]!, null);
    await a.sync();
    a.lock();
    const again = await open(w, A, storage);
    await again.sync();
    again.lock();
    await again.unlock(w.keys[A]!, null);
    await again.sync();
    expect(puts(w, A)).toBe(before);
    const list = (await serverList(w, A))!;
    for (const id of ids) expect(list.entries[id]!.anchor).toBeUndefined();
  });

  it("resetTeamAnchor refuses a team that isn't mismatched", async () => {
    const w = world();
    const a = await open(w, A, new MemoryStorage(), true);
    await a.sync();
    const teamId = await a.createTeam("Ops");
    await expect(a.resetTeamAnchor(teamId)).rejects.toMatchObject({ code: "unknown_team" });
    await expect(a.resetTeamAnchor("0190a0a0-0000-7000-8000-00000000ffff")).rejects.toMatchObject({ code: "unknown_team" });
    expect(a.team(teamId)?.keyVersion).toBe(1);
    expect(realAnchor((await serverList(w, A))!, teamId).v).toBe(1);
  });

  it("mismatchedTeamDetails: the name a held key still opens, else none; role and member count", async () => {
    const w = world();
    const storage = new MemoryStorage();
    const a = await open(w, A, storage);
    await a.sync();
    const teamId = await a.createTeam("Ops");
    await putServerAnchor(w, A, teamId, await forgedAnchor1(w, teamId));
    await a.sync();
    expect(a.mismatchedTeamDetails()).toEqual([{ id: teamId, name: "Ops", role: "admin", memberCount: 1, canCheckAgain: false, heldKeyMismatch: true }]);
    // A device that never took the key has no name for it.
    await forgeKey(w, teamId, 1);
    const n = await open(w, A);
    await n.sync();
    expect(n.mismatchedTeamDetails()).toEqual([{ id: teamId, name: null, role: "admin", memberCount: 1, canCheckAgain: false, heldKeyMismatch: false }]);
  });

  it("canCheckAgain is true for a key taken after the anchor that fails it, and false for a first-key mismatch", async () => {
    // Held key, taken after the real anchor was written.
    const h = await heldForgedKey();
    expect(h.b.mismatchedTeamDetails()).toEqual([{ id: h.teamId, name: null, role: "admin", memberCount: 1, canCheckAgain: true, heldKeyMismatch: true }]);
    // First key refused by a real anchor: nothing held here.
    const w = world();
    const a = await open(w, A);
    await a.sync();
    const teamId = await a.createTeam("Ops");
    await putServerAnchor(w, A, teamId, await forgedAnchor1(w, teamId));
    await forgeKey(w, teamId, 1);
    const n = await open(w, A);
    await n.sync();
    expect(n.mismatchedTeamDetails().map((t) => t.canCheckAgain)).toEqual([false]);
    // checkTeamAgain refuses exactly what canCheckAgain doesn't offer: nothing is dropped or re-offered.
    const before = w.server.calls.length;
    await expect(n.checkTeamAgain(teamId)).rejects.toMatchObject({ code: "unknown_team" });
    expect(w.server.calls.length).toBe(before);
    expect(n.mismatchedTeams()).toEqual([teamId]);
    // Held key, but the anchor is a reset: nothing to check against.
    const r = await heldForgedKey();
    await putServerAnchor(r.w, A, r.teamId, { reset: true, at: "2100-01-01T00:00:00.000Z" });
    await r.b.sync();
    expect(r.b.mismatchedTeamDetails().map((t) => ({ c: t.canCheckAgain, h: t.heldKeyMismatch }))).toEqual([{ c: false, h: false }]);
  });

  it("a key held from before the anchor that fails it: the anchor is the suspect, so only the reset is offered", async () => {
    // The device took its key before the anchor (here: forged, written later on another device) existed.
    const w2 = world();
    const b = await open(w2, A);
    await b.sync();
    const team2 = await b.createTeam("Ops");
    await putServerAnchor(w2, A, team2, await forgedAnchor1(w2, team2));
    await b.sync();
    expect(b.mismatchedTeamDetails()).toEqual([{ id: team2, name: "Ops", role: "admin", memberCount: 1, canCheckAgain: false, heldKeyMismatch: true }]);
    const before = w2.server.calls.length;
    await expect(b.checkTeamAgain(team2)).rejects.toMatchObject({ code: "unknown_team" });
    expect(w2.server.calls.length).toBe(before);
    expect(spaceIn(b, team2).keys.size).toBe(1);
  });

  it("a key whose time of taking is unknown (a cache from before trustedAt) is offered only the reset", async () => {
    const { w, b, storage, teamId } = await heldForgedKey();
    expect(b.mismatchedTeamDetails().map((t) => t.canCheckAgain)).toEqual([true]);
    b.lock();
    const cached = storage.teamsSnapshot(A)!;
    delete cached.trustedAt;
    await storage.saveTeams(A, cached);
    const b2 = await open(w, A, storage, true);
    await b2.sync();
    expect(b2.mismatchedTeams()).toEqual([teamId]);
    expect(b2.mismatchedTeamDetails().map((t) => ({ c: t.canCheckAgain, h: t.heldKeyMismatch }))).toEqual([{ c: false, h: true }]);
    await expect(b2.checkTeamAgain(teamId)).rejects.toMatchObject({ code: "unknown_team" });
  });

  /**
   * B holds a forged team key (taken on trust, writing off so it anchors nothing); the user's other
   * device then anchors the real key: B holds a key at the anchor's version that fails it.
   */
  async function heldForgedKey() {
    const w = world();
    const a = await open(w, A);
    await a.sync();
    const teamId = await a.createTeam("Ops");
    const member = w.server.team(teamId).members.get(A)!;
    const real = member.wrappedTeamKey;
    const realKey = await serverKey(w, teamId, A, 1);
    await forgeKey(w, teamId, 1);
    const storage = new MemoryStorage();
    const b = await open(w, A, storage);
    await b.sync();
    const realAnchorEntry = { v: 1, h: await teamKeyAnchor(realKey, { teamId, keyVersion: 1 }), at: "2000-01-01T00:00:01.000Z" };
    await putServerAnchor(w, A, teamId, realAnchorEntry);
    await b.sync();
    expect(b.mismatchedTeams()).toEqual([teamId]);
    // The device the user then works on runs with anchor writing on.
    b.lock();
    const b2 = await open(w, A, storage, true);
    await b2.sync();
    expect(b2.mismatchedTeams()).toEqual([teamId]);
    return { w, a, b: b2, storage, teamId, member, real, realKey };
  }

  it("checkTeamAgain: a device holding a forged key drops it and takes the real key the server offers next, checked against the anchor", async () => {
    const { w, b, teamId, member, real, realKey } = await heldForgedKey();
    const held = spaceIn(b, teamId).keys.get(1)!;
    member.wrappedTeamKey = real;
    const listBefore = await serverList(w, A);
    const before = puts(w, A);
    await b.checkTeamAgain(teamId);
    expect(puts(w, A)).toBe(before);
    expect(await serverList(w, A)).toEqual(listBefore);
    expect(held.every((x) => x === 0)).toBe(true);
    expect(b.mismatchedTeams()).toEqual([]);
    expect(b.team(teamId)!.keyVersion).toBe(1);
    expect(b.team(teamId)!.lastError).toBeNull();
    expect(await checkTeamKeyAnchor(await keyOf(b, teamId, 1), { teamId, keyVersion: 1 }, realAnchor((await serverList(w, A))!, teamId).h)).toBe(true);
    expect(await keyOf(b, teamId, 1)).toEqual(realKey);
    await b.sync();
    expect(puts(w, A)).toBe(before);
  });

  it("checkTeamAgain while the server still offers the forged key: team stays mismatched, nothing written", async () => {
    const { w, b, teamId } = await heldForgedKey();
    const listBefore = await serverList(w, A);
    const before = puts(w, A);
    await b.checkTeamAgain(teamId);
    expect(b.mismatchedTeams()).toEqual([teamId]);
    expect(b.team(teamId)).toBeUndefined();
    expect(spaceIn(b, teamId).lastError).toMatchObject({ code: TEAM_KEY_ANCHOR_MISMATCH });
    expect(puts(w, A)).toBe(before);
    expect(await serverList(w, A)).toEqual(listBefore);
    // First-key mismatch now: nothing held, so nothing to check again.
    expect(b.mismatchedTeamDetails().map((t) => t.canCheckAgain)).toEqual([false]);
    await expect(b.checkTeamAgain(teamId)).rejects.toMatchObject({ code: "unknown_team" });
  });

  it("checkTeamAgain discards edits queued under the dropped key", async () => {
    const w = world();
    const a = await open(w, A);
    await a.sync();
    const teamId = await a.createTeam("Ops");
    const member = w.server.team(teamId).members.get(A)!;
    const real = member.wrappedTeamKey;
    const realKey = await serverKey(w, teamId, A, 1);
    await forgeKey(w, teamId, 1);
    const storage = new MemoryStorage();
    const b0 = await open(w, A, storage);
    await b0.sync();
    const space = w.server.team(teamId).space;
    space.offline = true;
    await b0.team(teamId)!.vault.saveItem(null, newItemPayload({ name: "Secret" }), null).catch(() => undefined);
    expect(b0.team(teamId)!.vault.pendingWrites()).toHaveLength(1);
    space.offline = false;
    member.wrappedTeamKey = real;
    await putServerAnchor(w, A, teamId, { v: 1, h: await teamKeyAnchor(realKey, { teamId, keyVersion: 1 }), at: "2000-01-01T00:00:01.000Z" });
    // Reopened with anchor writing on, from the same storage (the queued edit comes with it).
    b0.lock();
    const b = await open(w, A, storage, true);
    await b.sync();
    expect(b.mismatchedTeams()).toEqual([teamId]);
    expect(space.itemRows.size).toBe(0);
    const before = puts(w, A);
    await b.checkTeamAgain(teamId);
    await b.sync();
    await b.sync();
    expect(space.itemRows.size).toBe(0);
    expect(b.team(teamId)!.vault.pendingWrites()).toEqual([]);
    expect(b.team(teamId)!.vault.rejected()).toEqual([]);
    expect(b.team(teamId)!.vault.items()).toEqual([]);
    expect(b.team(teamId)!.lastError).toBeNull();
    expect(puts(w, A)).toBe(before);
  });

  it("checkTeamAgain offline: closed, no key, re-checked on the next sync", async () => {
    const { w, b, teamId, member, real } = await heldForgedKey();
    member.wrappedTeamKey = real;
    const api = (b as unknown as { api: { listTeams: () => Promise<unknown> } }).api;
    const listTeams = api.listTeams;
    api.listTeams = async () => {
      throw new ApiError("network", "offline");
    };
    const listBefore = await serverList(w, A);
    const before = puts(w, A);
    await b.checkTeamAgain(teamId);
    expect(b.team(teamId)).toBeUndefined();
    expect(spaceIn(b, teamId).keys.size).toBe(0);
    expect(puts(w, A)).toBe(before);
    api.listTeams = listTeams;
    await b.sync();
    expect(b.mismatchedTeams()).toEqual([]);
    expect(b.team(teamId)!.keyVersion).toBe(1);
    expect(await serverList(w, A)).toEqual(listBefore);
  });

  it("checkTeamAgain refuses a team that isn't mismatched, or whose anchor is a reset", async () => {
    const w = world();
    const a = await open(w, A, new MemoryStorage(), true);
    await a.sync();
    const teamId = await a.createTeam("Ops");
    await expect(a.checkTeamAgain(teamId)).rejects.toMatchObject({ code: "unknown_team" });
    await expect(a.checkTeamAgain("0190a0a0-0000-7000-8000-00000000ffff")).rejects.toMatchObject({ code: "unknown_team" });
    expect(a.team(teamId)?.keyVersion).toBe(1);
    // A reset anchor: the held key is mismatched, but there is nothing to check against.
    const h = await heldForgedKey();
    await putServerAnchor(h.w, A, h.teamId, { reset: true, at: "2100-01-01T00:00:00.000Z" });
    await h.b.sync();
    expect(h.b.mismatchedTeams()).toEqual([h.teamId]);
    const before = puts(h.w, A);
    await expect(h.b.checkTeamAgain(h.teamId)).rejects.toMatchObject({ code: "unknown_team" });
    expect(puts(h.w, A)).toBe(before);
    expect(spaceIn(h.b, h.teamId).keys.size).toBe(1);
  });
});

/** The opened team key `version` a device holds (internals). */
async function keyOf(acct: VaultAccount, teamId: string, version: number): Promise<Uint8Array> {
  return spaceIn(acct, teamId).keys.get(version)!;
}

/**
 * The genuine key is held by two honest devices (`one`, `two`) from before any anchor; the server
 * forges a key, a new device `f` takes it on trust and anchors it first (F). The server keeps offering
 * the forged key. `one` and `two` (writing on) hold the genuine key, which fails F: held-key
 * mismatches, offered only the reset (their keys are older than F).
 */
async function forgedEarlierAnchor() {
  const w = world();
  const storage1 = new MemoryStorage();
  const storage2 = new MemoryStorage();
  const d1 = await open(w, A, storage1);
  await d1.sync();
  const teamId = await d1.createTeam("Ops");
  await d1.team(teamId)!.vault.saveItem(null, newItemPayload({ name: "One" }), null);
  await d1.sync();
  const member = w.server.team(teamId).members.get(A)!;
  const realSealed = member.wrappedTeamKey;
  const realKey = await serverKey(w, teamId, A, 1);
  const d2 = await open(w, A, storage2);
  await d2.sync();
  expect(d2.team(teamId)?.keyVersion).toBe(1);
  await forgeKey(w, teamId, 1);
  const f = await open(w, A, new MemoryStorage(), true);
  await f.sync();
  const forged = realAnchor((await serverList(w, A))!, teamId);
  expect(await checkTeamKeyAnchor(realKey, { teamId, keyVersion: 1 }, forged.h)).toBe(false);
  d1.lock();
  d2.lock();
  const one = await open(w, A, storage1, true);
  await one.sync();
  expect(one.mismatchedTeamDetails()).toEqual([{ id: teamId, name: "Ops", role: "admin", memberCount: 1, canCheckAgain: false, heldKeyMismatch: true }]);
  const two = await open(w, A, storage2, true);
  await two.sync();
  expect(two.mismatchedTeams()).toEqual([teamId]);
  return { w, teamId, member, realSealed, realKey, forged, f, one, two, storage1 };
}

/** One millisecond before `at`. */
const msBefore = (at: string) => new Date(Date.parse(at) - 1).toISOString();

describe("VaultAccount resetTeamAnchor on a device that holds a key: keeps that key (writing on)", () => {
  it("stays open on its own key, writes the winning anchor, takes no server offer, and is no longer mismatched", async () => {
    const { w, teamId, realSealed, realKey, forged, one, storage1 } = await forgedEarlierAnchor();
    const sealedOf = () => storage1.teamsSnapshot(A)!.sealedKeys.filter((k) => k.teamId === teamId).map((k) => k.wrappedTeamKey);
    expect(sealedOf()).toEqual([realSealed]);
    const before = w.server.calls.length;
    // The server still offers the forged key: the reset must not take it.
    await one.resetTeamAnchor(teamId);
    expect(w.server.calls.slice(before)).not.toContain(`${A} listTeams`);
    expect(one.mismatchedTeams()).toEqual([]);
    expect(one.mismatchedTeamDetails()).toEqual([]);
    const view = one.team(teamId)!;
    expect(view.keyVersion).toBe(1);
    expect(view.lastError).toBeNull();
    expect(view.vault.items().map((i) => i.payload.name)).toEqual(["One"]);
    expect(await checkTeamKeyAnchor(await keyOf(one, teamId, 1), { teamId, keyVersion: 1 }, forged.h)).toBe(false);
    expect(sealedOf()).toEqual([realSealed]);
    // The anchor of this device's key, dated when this device took it (before the anchor it replaces: the
    // first real anchor wins every merge, and a key taken after it is the suspect, offered check again).
    const anchor = realAnchor((await serverList(w, A))!, teamId);
    expect(await checkTeamKeyAnchor(realKey, { teamId, keyVersion: 1 }, anchor.h)).toBe(true);
    const taken = spaceIn(one, teamId).trustedAt!;
    expect(taken < msBefore(forged.at)).toBe(true);
    expect(anchor).toEqual({ v: 1, h: anchor.h, at: taken });
    expect(spaceListOf(one).entry(teamId)!.anchor).toEqual(anchor);
    expect(spaceListOf(one).entry(teamId)!.state).toBe("known");
    // Nothing left to reset.
    await expect(one.resetTeamAnchor(teamId)).rejects.toMatchObject({ code: "unknown_team" });
    await one.sync();
    expect(one.mismatchedTeams()).toEqual([]);
    expect(realAnchor((await serverList(w, A))!, teamId)).toEqual(anchor);
  });

  it("another honest device then sees no mismatch, and the forged device is flagged; F never comes back", async () => {
    const { w, teamId, forged, f, one, two } = await forgedEarlierAnchor();
    await one.resetTeamAnchor(teamId);
    const anchor = realAnchor((await serverList(w, A))!, teamId);
    // The honest device merges its cached F with the new anchor: the new one wins, its key matches.
    await two.sync();
    expect(two.mismatchedTeams()).toEqual([]);
    expect(two.team(teamId)?.keyVersion).toBe(1);
    expect(two.team(teamId)?.vault.items().map((i) => i.payload.name)).toEqual(["One"]);
    // It met both anchors (same version, different hash): it warns about the device holding the other key.
    expect(two.team(teamId)?.lastError).toMatchObject({ code: TEAM_KEY_UNTRUSTED, message: OTHER_DEVICE });
    expect(realAnchor((await serverList(w, A))!, teamId)).toEqual(anchor);
    // The device holding the forged key (and F in its cache) is flagged, and F stays gone.
    await f.sync();
    expect(f.mismatchedTeams()).toEqual([teamId]);
    expect(f.team(teamId)).toBeUndefined();
    expect(spaceListOf(f).entry(teamId)!.anchor).toEqual(anchor);
    expect(realAnchor((await serverList(w, A))!, teamId)).toEqual(anchor);
    // It took its key after the new anchor's time: it is the suspect, offered check again, and its reset
    // is refused (it would make the forged key the account's anchor).
    expect(f.mismatchedTeamDetails().map((t) => ({ c: t.canCheckAgain, h: t.heldKeyMismatch }))).toEqual([{ c: true, h: true }]);
    const before = w.server.calls.length;
    await expect(f.resetTeamAnchor(teamId)).rejects.toMatchObject({ code: "unknown_team" });
    expect(w.server.calls.slice(before)).toEqual([]);
    expect(f.mismatchedTeams()).toEqual([teamId]);
    await one.sync();
    await two.sync();
    await f.sync();
    expect(one.mismatchedTeams()).toEqual([]);
    expect(two.mismatchedTeams()).toEqual([]);
    expect(f.mismatchedTeams()).toEqual([teamId]);
    const final = realAnchor((await serverList(w, A))!, teamId);
    expect(final).toEqual(anchor);
    expect(final.h).not.toBe(forged.h);
  });

  it("a device with F in a pending or a cached list can't bring it back (merge on receive, merge on a 409)", async () => {
    const { w, teamId, forged, one } = await forgedEarlierAnchor();
    // p holds F with a list change waiting for an upload; q holds F in its cached list.
    const p = await open(w, A, new MemoryStorage(), true);
    await p.sync();
    const q = await open(w, A, new MemoryStorage(), true);
    await q.sync();
    expect(spaceListOf(p).entry(teamId)!.anchor).toEqual(forged);
    expect(spaceListOf(q).entry(teamId)!.anchor).toEqual(forged);
    w.server.failSpaceListPuts = 100;
    await p.createVault("Offline");
    w.server.failSpaceListPuts = 0;
    expect(spaceListOf(p).canUpload()).toBe(true);
    await one.resetTeamAnchor(teamId);
    const anchor = realAnchor((await serverList(w, A))!, teamId);
    // p receives the new list and merges its pending F into it: the new anchor wins, and goes up.
    await p.sync();
    expect(spaceListOf(p).entry(teamId)!.anchor).toEqual(anchor);
    expect(realAnchor((await serverList(w, A))!, teamId)).toEqual(anchor);
    // q writes on its stale revision without syncing: a 409, the server's list is merged in, F loses.
    const before = puts(w, A);
    await q.createVault("Stale");
    expect(puts(w, A) - before).toBe(2);
    expect(spaceListOf(q).entry(teamId)!.anchor).toEqual(anchor);
    expect(realAnchor((await serverList(w, A))!, teamId)).toEqual(anchor);
    await one.sync();
    expect(one.mismatchedTeams()).toEqual([]);
  });

  it("a forged key held under an earlier genuine anchor: the reset is refused (check again is the way out), nothing is anchored or uploaded", async () => {
    const w = world();
    const a = await open(w, A);
    await a.sync();
    const teamId = await a.createTeam("Ops");
    const member = w.server.team(teamId).members.get(A)!;
    const real = member.wrappedTeamKey;
    await forgeKey(w, teamId, 1);
    const storage = new MemoryStorage();
    const b = await open(w, A, storage, true);
    await b.sync();
    // B's team space is offline while the user saves an item under the forged key.
    const space = w.server.team(teamId).space;
    space.offline = true;
    await b.team(teamId)!.vault.saveItem(null, newItemPayload({ name: "Secret" }), null).catch(() => undefined);
    expect(b.team(teamId)!.vault.pendingWrites()).toHaveLength(1);
    space.offline = false;
    // The server goes back to the real key, which another device anchored first (earlier `at`).
    member.wrappedTeamKey = real;
    await putServerAnchor(w, A, teamId, { v: 1, h: await teamKeyAnchor(await serverKey(w, teamId, A, 1), { teamId, keyVersion: 1 }), at: "2000-01-01T00:00:01.000Z" });
    await b.sync();
    expect(b.mismatchedTeamDetails().map((t) => ({ c: t.canCheckAgain, h: t.heldKeyMismatch }))).toEqual([{ c: true, h: true }]);
    const list = await serverList(w, A);
    const sealed = storage.teamsSnapshot(A)!.sealedKeys.filter((k) => k.teamId === teamId).map((k) => k.wrappedTeamKey);
    const before = w.server.calls.length;
    await expect(b.resetTeamAnchor(teamId)).rejects.toMatchObject({ code: "unknown_team" });
    expect(w.server.calls.slice(before)).toEqual([]);
    expect(await serverList(w, A)).toEqual(list);
    expect(spaceIn(b, teamId).keys.size).toBe(1);
    expect(storage.teamsSnapshot(A)!.sealedKeys.filter((k) => k.teamId === teamId).map((k) => k.wrappedTeamKey)).toEqual(sealed);
    expect(b.mismatchedTeams()).toEqual([teamId]);
    await b.sync();
    expect(await serverList(w, A)).toEqual(list);
    expect(w.server.team(teamId).space.itemRows.size).toBe(0);
  });

  it("a first-key mismatch reset takes the key the server offers on trust and anchors it before the anchor it replaces", async () => {
    const { w, teamId, member, realSealed, forged } = await forgedEarlierAnchor();
    member.wrappedTeamKey = realSealed;
    const n = await open(w, A, new MemoryStorage(), true);
    await n.sync();
    expect(n.mismatchedTeamDetails().map((t) => ({ c: t.canCheckAgain, h: t.heldKeyMismatch }))).toEqual([{ c: false, h: false }]);
    const before = w.server.calls.length;
    await n.resetTeamAnchor(teamId);
    expect(w.server.calls.slice(before)).toContain(`${A} listTeams`);
    expect(n.mismatchedTeams()).toEqual([]);
    expect(n.team(teamId)?.keyVersion).toBe(1);
    const anchor = realAnchor((await serverList(w, A))!, teamId);
    expect(await checkTeamKeyAnchor(await serverKey(w, teamId, A, 1), { teamId, keyVersion: 1 }, anchor.h)).toBe(true);
    expect(anchor.at).toBe(msBefore(forged.at));
  });

  it("a held key whose anchor time can't be read, taken at an unknown time: the reset refuses, keeps the key and takes no offer", async () => {
    const { w, teamId, one, storage1 } = await forgedEarlierAnchor();
    one.lock();
    const cached = storage1.teamsSnapshot(A)!;
    const e = cached.spaceList!.entries[teamId]!;
    cached.spaceList!.entries[teamId] = { ...e, anchor: { ...(e.anchor as { v: number; h: string; at: string }), at: "garbage" } };
    // With the time this device took its key, the anchor would be dated then; without it there is no bound.
    delete cached.trustedAt;
    await storage1.saveTeams(A, cached);
    const one2 = await open(w, A, storage1, true);
    expect(one2.mismatchedTeamDetails().map((t) => t.heldKeyMismatch)).toEqual([true]);
    const before = w.server.calls.length;
    await expect(one2.resetTeamAnchor(teamId)).rejects.toMatchObject({ code: "team_key" });
    expect(w.server.calls.slice(before)).toEqual([]);
    expect(spaceIn(one2, teamId).keys.size).toBe(1);
    expect(one2.mismatchedTeams()).toEqual([teamId]);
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

  it("set with an explicit anchor replaces an existing real anchor", async () => {
    const { sync, dto } = setup();
    await sync.receive(await dto(listOf(1, anchor(h1, 1, "2026-12-20T00:00:00.000Z"))), none);
    const reset: TeamKeyAnchor = { reset: true, at: "2026-12-05T00:00:00.000Z" };
    sync.set(T, { state: "known", kind: "team", anchor: reset });
    // Replaced outright, not merged (a merge would keep the later real anchor).
    expect(sync.entry(T)?.anchor).toEqual(reset);
    expect(sync.canUpload()).toBe(true);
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
    // A later merge of agreeing lists does not clear it, and it survives a reload from the cache.
    await sync.receive(await dto(listOf(3), 3), none);
    await sync.receive(await dto(listOf(4, anchor(h2, 1, "2026-12-03T00:00:00.000Z")), 4), none);
    expect(sync.anchorConflicts()).toEqual([T]);
    const again = new SpaceListSync(spaceListCrypto(generateKey(), A), async () => {}, clock());
    again.load(JSON.parse(JSON.stringify({ userId: A, teams: [], sealedKeys: [], ...sync.cacheFields() })));
    expect(again.anchorConflicts()).toEqual([T]);
    // The team's anchor changing (a reset) clears it.
    sync.set(T, { state: "known", kind: "team", anchor: { reset: true, at: "2026-12-04T00:00:00.000Z" } });
    expect(sync.anchorConflicts()).toEqual([]);
  });

  it("received: false until a list (or 'none yet') is accepted, kept in the cache", async () => {
    const { sync, dto, key } = setup();
    expect(sync.received()).toBe(false);
    // A list that does not decrypt does not count.
    await sync.receive(await dto(listOf(1)).then((d) => ({ ...d, enc: d.enc.slice(0, -4) + "AAAA" })), none);
    expect(sync.received()).toBe(false);
    await sync.receive(null, none);
    expect(sync.received()).toBe(true);
    const again = new SpaceListSync(spaceListCrypto(key, A), async () => {}, clock());
    again.load(JSON.parse(JSON.stringify({ userId: A, teams: [], sealedKeys: [], ...sync.cacheFields() })));
    expect(again.received()).toBe(true);
    // A cache from before the flag: a known revision means a list was received.
    const old = new SpaceListSync(spaceListCrypto(key, A), async () => {}, clock());
    old.load({ userId: A, teams: [], sealedKeys: [], spaceListRevision: 3 });
    expect(old.received()).toBe(true);
  });
});

describe("SpaceListSync former signing keys", () => {
  const local = { known: [], dropped: [], personal: new Set<string>() };
  const at = () => new Date("2026-12-21T10:00:00.000Z");
  const key = generateKey();
  const crypto = () => spaceListCrypto(key, A);
  const dto = async (list: SpaceList, revision = 1) => ({ enc: await crypto().encrypt(list), revision });
  const list = (version: number, opaque?: Record<string, unknown>): SpaceList => ({
    version,
    entries: { t1: { state: "known", kind: "team", at: "2026-12-01T00:00:00.000Z" } },
    ...(opaque ? { opaque } : {}),
  });
  const pub = (n: number) => toB64url(new Uint8Array(32).fill(n));
  const fresh = () => {
    const s = new SpaceListSync(crypto(), async () => {}, at);
    s.load({ userId: A, teams: [], sealedKeys: [], spaceListReceived: true, spaceListVersion: 1, spaceListRevision: 1, spaceList: list(1) });
    return s;
  };

  it("a former signing key is kept, survives a reload, a merge with another device's list and an older client's upload", async () => {
    const s = fresh();
    s.addFormerSignKey(pub(1), "2026-12-21T09:00:00.000Z");
    expect(s.formerSignKeys()).toEqual(new Set([pub(1)]));
    expect(s.canUpload()).toBe(true);
    expect(s.cacheFields().spaceList!.opaque).toEqual({ [`former-sign-key:${pub(1)}`]: { at: "2026-12-21T09:00:00.000Z" } });

    const reloaded = new SpaceListSync(crypto(), async () => {}, at);
    reloaded.load({ userId: A, teams: [], sealedKeys: [], ...s.cacheFields() });
    expect(reloaded.formerSignKeys()).toEqual(new Set([pub(1)]));

    // Another device's list that doesn't know the key.
    await s.receive(await dto(list(5), 2), local);
    expect(s.formerSignKeys()).toEqual(new Set([pub(1)]));

    // A list whose opaque came back unchanged through a client that can't read it.
    const kept = s.cacheFields().spaceList!;
    await s.receive(await dto({ ...kept, version: 9 }, 3), local);
    expect(s.formerSignKeys()).toEqual(new Set([pub(1)]));

    // A key another device recorded joins ours.
    await s.receive(await dto(list(11, { [`former-sign-key:${pub(2)}`]: { at: "2026-12-20T09:00:00.000Z" } }), 4), local);
    expect(s.formerSignKeys()).toEqual(new Set([pub(1), pub(2)]));
  });

  it("an opaque entry that isn't a b64url 32-byte key is ignored", () => {
    const s = fresh();
    const short31 = toB64url(new Uint8Array(31).fill(7));
    expect(short31).toHaveLength(42);
    s.load({
      userId: A,
      teams: [],
      sealedKeys: [],
      ...s.cacheFields(),
      spaceList: list(2, {
        "former-sign-key:xyz": { at: "x" },
        [`former-sign-key:${short31}`]: { at: "x" },
        [`former-sign-key:${pub(3)}`]: { at: "x" },
        "former-sign-key:": { at: "x" },
        [`other:${pub(4)}`]: { at: "x" },
      }),
    });
    expect(s.formerSignKeys()).toEqual(new Set([pub(3)]));
  });
});
