import { describe, expect, it, onTestFinished, vi } from "vitest";
import { ApiError } from "@vault/api-client";
import {
  createSignKeys,
  createUserKeys,
  decryptAnyRoster,
  decryptSpaceList,
  encryptSignedRoster,
  fromB64url,
  generateKey,
  openSignKeys,
  openTeamKey,
  openUserKeys,
  rosterHash,
  safetyNumber,
  safetyQrPayload,
  sealTeamKey,
  signEncryptionKey,
  signKeyHash,
  signRoster,
  toB64url,
  verifyRosterStep,
  verifyStartingList,
  type RosterMember,
  type SignKeys,
  type SignedRoster,
} from "@vault/core";
import {
  CHECK_OVERTAKEN,
  ADMIN_CANT_CHECK,
  teamWarnings,
  CHECK_REQUIRED,
  MEMBER_KEY_UNSIGNED,
  MemoryStorage,
  RECONFIRM_NEEDED,
  SERVER_OUTDATED,
  SIGNED_ROSTERS_OFF,
  TEAM_NOT_SIGNED,
  VaultAccount,
  VaultLockedError,
  type AccountApi,
  type CheckSession,
  DEPARTURE_UNCONFIRMED,
  ROSTER_INVALID,
  RosterTrust,
} from "../src/index.js";
import { CheckLevels, checkSession, startCheck } from "../src/team-check.js";
import { nextRoster } from "../src/roster-trust.js";
import { SpaceListSync } from "../src/space-list-sync.js";
import type { TeamSpace } from "../src/team-space.js";
import { FakeServer } from "./fake-api.js";
import { newestList } from "./newest-list.js";

const A = "0190a0a0-0000-7000-8000-0000000000a1";
const B = "0190a0a0-0000-7000-8000-0000000000b2";
const EMAIL: Record<string, string> = { [A]: "a@example.com", [B]: "b@example.com" };

type World = { server: FakeServer; keys: Record<string, Uint8Array> };

function world(): World {
  const server = new FakeServer();
  const keys: Record<string, Uint8Array> = {};
  for (const u of [A, B]) {
    server.addUser(u, EMAIL[u]!);
    keys[u] = generateKey();
  }
  return { server, keys };
}

function open(
  w: World,
  userId: string,
  storage = new MemoryStorage(),
  signedRosters = true,
  api: AccountApi = w.server.client(userId),
): Promise<VaultAccount> {
  return VaultAccount.open({
    signedRosters,
    api,
    storage,
    userId,
    accountKey: w.keys[userId]!,
    userKeys: w.server.user(userId).keys,
  });
}

/** The team key of `version` as `userId` opens it from what the server holds for them. */
async function serverKey(
  w: World,
  teamId: string,
  userId: string,
  version: number,
): Promise<Uint8Array> {
  const keys = await openUserKeys(w.keys[userId]!, w.server.user(userId).keys!);
  return openTeamKey(
    keys,
    w.server.team(teamId).members.get(userId)!.wrappedTeamKey!,
    { teamId, keyVersion: version },
    userId,
  );
}

/** The signed `seq 1` the admin's `createTeam` sent (the admin alone), as the server holds it. */
async function firstList(w: World, teamId: string): Promise<SignedRoster> {
  const r = w.server.team(teamId).rosters.find((x) => x.seq === 1)!;
  return (await decryptAnyRoster(await serverKey(w, teamId, A, 1), { teamId, keyVersion: 1 }, r.rosterEnc)) as SignedRoster;
}

type Setup = {
  w: World;
  a: VaultAccount;
  b: VaultAccount;
  storageB: MemoryStorage;
  teamId: string;
  first: SignedRoster;
};

/** A creates a team (it signs `seq 1`); B accepts an invite to it (still `accepted`). `apiB` wraps B's api. */
async function setup(apiB: (api: AccountApi) => AccountApi = (api) => api): Promise<Setup> {
  const w = world();
  const a = await open(w, A);
  const storageB = new MemoryStorage();
  const b = await open(w, B, storageB, true, apiB(w.server.client(B)));
  const teamId = await a.createTeam("Ops");
  const first = await firstList(w, teamId);
  await a.invite(teamId, EMAIL[B]!);
  const [invite] = await b.invites();
  await b.acceptInvite(invite!.id);
  // B's space list is on the server (with the team, known, no trust), so what a check writes goes up.
  await b.sync();
  return { w, a, b, storageB, teamId, first };
}

/** What the other person reads out: the groups `asker` asks for, from the code `reader` shows (its own). */
const readOut = (asker: CheckSession, reader: CheckSession): string[] =>
  asker.ask.map((i) => reader.groups[i]!);

/** `readOut` with one digit off in the last group. */
const misread = (asker: CheckSession, reader: CheckSession): string[] => {
  const out = readOut(asker, reader);
  const last = out[out.length - 1]!;
  out[out.length - 1] = String((Number(last[0]) + 1) % 10) + last.slice(1);
  return out;
};

/** All six groups of the other person's code, as a device asks them after a miss. */
const THEIRS = [0, 1, 2, 3, 4, 5];
/** The same, on the member's device asking the admin's code. */
const ADMINS = THEIRS;

const trustOf = (s: MemoryStorage, userId: string, teamId: string) =>
  s.teamsSnapshot(userId)?.spaceList?.entries[teamId]?.trust;

const entryOf = (s: MemoryStorage, userId: string, teamId: string) => s.teamsSnapshot(userId)?.spaceList?.entries[teamId];

/** The trust in the space list the server holds; the team's entry must be there. */
async function serverTrust(w: World, userId: string, teamId: string) {
  const enc = w.server.user(userId).spaceList!.enc;
  const entry = (await decryptSpaceList(w.keys[userId]!, userId, enc)).entries[teamId];
  expect(entry?.state).toBe("known");
  return entry!.trust;
}

/** A signing key the server made itself, with a keySig over `userId`'s real encryption key (it can make one). */
async function forgedSignKey(
  w: World,
  userId: string,
): Promise<{ keys: SignKeys; signPublicKey: string; keySig: string }> {
  const { keys } = await createSignKeys(generateKey());
  const keySig = signEncryptionKey(keys, userId, fromB64url(w.server.user(userId).keys!.publicKey));
  return { keys, signPublicKey: toB64url(keys.publicKey), keySig };
}

describe("startCheck", () => {
  const pair = async () => ({
    mine: { userId: "a-me", key: (await createSignKeys(generateKey())).keys.publicKey },
    theirs: { userId: "b-them", key: (await createSignKeys(generateKey())).keys.publicKey },
  });

  it("shows this person's own code; asks 4 groups of the other person's code, a miss all 6; the QR passes at any level", async () => {
    const { mine, theirs } = await pair();
    let passed = 0;
    const s = await startCheck(mine, theirs, async () => void passed++, new CheckLevels().for("t", "u"), () => 0);
    const number = await safetyNumber(theirs, mine);
    // "a-me" sorts first: groups 0–5 of the number are made from this device's own key.
    expect(s.groups).toEqual(number.slice(0, 6));
    expect(s.ask).toEqual([0, 1, 2, 3]);
    expect(await s.submit([number[6]!, number[7]!, number[8]!, number[10]!])).toBe(false);
    expect(s.ask).toEqual(THEIRS);
    // Four groups right is not enough any more.
    expect(await s.submit(number.slice(6, 10))).toBe(false);
    expect(s.ask).toEqual(THEIRS);
    expect(await s.submit([...number.slice(6, 11), "00000"])).toBe(false);
    expect(s.ask).toEqual(THEIRS);
    expect(passed).toBe(0);
    // This device's own QR holds its own half only, and never passes its own check.
    expect(s.qr).toBe(safetyQrPayload(number, 0));
    expect(await s.submitQr(s.qr)).toBe(false);
    expect(passed).toBe(0);
    // The other device's QR (their half) passes.
    expect(await s.submitQr(safetyQrPayload(number, 1))).toBe(true);
    expect(passed).toBe(1);
  });

  it("all six groups of their half typed pass, whitespace ignored", async () => {
    const { mine, theirs } = await pair();
    const levels = new CheckLevels();
    const s = await startCheck(mine, theirs, async () => {}, levels.for("t", "u"));
    expect(await s.submitQr("vault-safety:4:" + "0".repeat(30))).toBe(false);
    expect(await s.submit(["0", "0", "0", "0"])).toBe(false);
    expect(s.ask).toEqual(THEIRS);
    // Their own code read back is no use: only theirs passes.
    expect(await s.submit(s.ask.map((i) => s.groups[i]!))).toBe(false);
    const their = (await safetyNumber(mine, theirs)).slice(6);
    expect(await s.submit(s.ask.map((i) => their[i]!).map((g) => ` ${g.slice(0, 2)} ${g.slice(2)} `))).toBe(true);
    // A pass resets the pair's level.
    expect((await startCheck(mine, theirs, async () => {}, levels.for("t", "u"))).ask).toHaveLength(4);
  });

  it("levels are per pair", async () => {
    const { mine, theirs } = await pair();
    const levels = new CheckLevels();
    const s = await startCheck(mine, theirs, async () => {}, levels.for("t", "u"));
    expect(await s.submit(["0", "0"])).toBe(false);
    expect((await startCheck(mine, theirs, async () => {}, levels.for("t", "u"))).ask).toHaveLength(6);
    expect((await startCheck(mine, theirs, async () => {}, levels.for("t", "v"))).ask).toHaveLength(4);
    expect((await startCheck(mine, theirs, async () => {}, levels.for("t2", "u"))).ask).toHaveLength(4);
  });

  it("a session started before another one for the pair missed asks again at the new level", async () => {
    const { mine, theirs } = await pair();
    const levels = new CheckLevels();
    const old = await startCheck(mine, theirs, async () => {}, levels.for("t", "u"));
    const other = await startCheck(mine, theirs, async () => {}, levels.for("t", "u"));
    expect(await other.submit(["0", "0"])).toBe(false);
    const their = (await safetyNumber(mine, theirs)).slice(6);
    // The right four groups on the older session: not enough at this level.
    expect(await old.submit(old.ask.map((i) => their[i]!))).toBe(false);
    expect(old.ask).toHaveLength(6);
    expect(await old.submit(old.ask.map((i) => their[i]!))).toBe(true);
  });

  it("ask can't be changed from outside", async () => {
    const { mine, theirs } = await pair();
    const s = await startCheck(mine, theirs, async () => {}, new CheckLevels().for("t", "u"), () => 0);
    expect(() => {
      (s as unknown as { ask: number[] }).ask = [5];
    }).toThrow(TypeError);
    try {
      (s.ask as number[])[0] = 5;
    } catch {
      // A frozen copy: either way the session's own picks stay.
    }
    expect(s.ask).toEqual([0, 1, 2, 3]);
  });

  it("a pass whose onPass throws is not a pass, nor a miss", async () => {
    const { mine, theirs } = await pair();
    const levels = new CheckLevels();
    const s = await startCheck(
      mine,
      theirs,
      async () => {
        throw new VaultLockedError();
      },
      levels.for("t", "u"),
    );
    // "a-me" sorts first: the other device shows half 1.
    await expect(s.submitQr(safetyQrPayload(await safetyNumber(mine, theirs), 1))).rejects.toBeInstanceOf(VaultLockedError);
    expect(s.ask).toHaveLength(4);
  });

  it("a forged key whose number matches the real one in exactly two groups never passes, not even the first time", async () => {
    const { mine, theirs } = await pair();
    const real = await safetyNumber(mine, theirs);
    // What a server that searched ~2^33 keys gets: the pair number matches the real one at 3 and 8 only.
    const forged = real.map((g, i) => (i === 3 || i === 8 ? g : String((Number(g) + 1) % 100000).padStart(5, "0")));
    const typedReal = (s: CheckSession) => s.ask.map((i) => real[6 + i]!);

    // Four groups or more from the start: never all inside {3, 8}.
    const s = checkSession(forged, async () => {}, new CheckLevels().for("t", "u"));
    for (let i = 0; i < 300; i++) {
      expect(s.ask.length).toBeGreaterThanOrEqual(4);
      expect(await s.submit(typedReal(s))).toBe(false);
    }
    expect(await s.submitQr(safetyQrPayload(real, 1))).toBe(false);
  });

  it("a server that shows both sides one made-up person never passes either check (eighth review)", async () => {
    const admin = { userId: "a-admin", key: (await createSignKeys(generateKey())).keys.publicKey };
    const member = { userId: "c-member", key: (await createSignKeys(generateKey())).keys.publicKey };
    // A user id of the server's choosing that sorts after both, with a key it made: both numbers share its half.
    const fake = { userId: "ffffffff-ffff-4fff-bfff-ffffffffffff", key: (await createSignKeys(generateKey())).keys.publicKey };
    const onAdmin = await startCheck(admin, fake, async () => {}, new CheckLevels().for("t", "fake"));
    const onMember = await startCheck(member, fake, async () => {}, new CheckLevels().forTeam("t"));
    for (let i = 0; i < 20; i++) {
      expect(await onAdmin.submit(readOut(onAdmin, onMember))).toBe(false);
      expect(await onMember.submit(readOut(onMember, onAdmin))).toBe(false);
    }
    expect(await onAdmin.submitQr(onMember.qr)).toBe(false);
    expect(await onMember.submitQr(onAdmin.qr)).toBe(false);
  });
});

describe("removing someone only invited (seventh review)", () => {
  it("an admin device that removed them is told when a list it trusts later has them", async () => {
    const w = world();
    const storageA = new MemoryStorage();
    // The server hides what it likes from A's first device: it says B is only invited, and holds back new lists.
    let hide = false;
    const real = w.server.client(A);
    const apiA: AccountApi = Object.assign({ ...real }, {
      listMembers: async (teamId: string) => {
        const r = await real.listMembers(teamId);
        return hide ? { ...r, members: r.members.map((m) => (m.userId === B ? { ...m, status: "accepted" as const } : m)) } : r;
      },
      teamRosters: async (teamId: string, since: number) => {
        const r = await real.teamRosters(teamId, since);
        return hide ? { ...r, rosters: r.rosters.filter((x) => x.seq === 1) } : r;
      },
    });
    const a = await open(w, A, storageA, true, apiA);
    const storageB = new MemoryStorage();
    const b = await open(w, B, storageB);
    const teamId = await a.createTeam("Ops");
    await a.invite(teamId, EMAIL[B]!);
    const [invite] = await b.invites();
    await b.acceptInvite(invite!.id);
    await b.sync();
    // Another device of A confirms B (list 2); A's first device is kept from seeing it.
    hide = true;
    const a2 = await open(w, A);
    await a2.sync();
    const check = await a2.confirm(teamId, B);
    const member = await b.checkWithAdmin(teamId);
    expect(await member.submitQr(check.qr)).toBe(true);
    expect(await check.submitQr(member.qr)).toBe(true);
    await check.commit();
    // A's first device removes B as only invited: no key change (the server takes it, as a lying one would).
    w.server.requireSignedRosters = false;
    await a.remove(teamId, B);
    w.server.requireSignedRosters = true;
    expect(a.team(teamId)!.lastError).toBeNull();
    // Opening their confirmation and cancelling it forgets nothing (eighth review).
    await a.confirm(teamId, B).catch(() => undefined);
    // Later the held-back list reaches it: A is told.
    hide = false;
    await a.sync();
    // B is gone on the server with a recorded departure: the key change waits for the admin (who removed them here).
    expect(a.team(teamId)!.lastError?.code).toBe(DEPARTURE_UNCONFIRMED);
    expect(a.team(teamId)!.removedBack).toEqual([B]);
    // Said next to the other error, not hidden behind it (security audit 2026-12-27, finding 15).
    expect(teamWarnings(a.team(teamId)!)).toEqual([expect.stringMatching(/is a member now/)]);
    // Kept on the device (eighth review): a lock and a new unlock still show it.
    const again = await open(w, A, storageA, true, apiA);
    await again.sync();
    expect(again.team(teamId)!.removedBack).toEqual([B]);
    expect(again.team(teamId)!.lastError?.code).toBe(DEPARTURE_UNCONFIRMED);
    // Another removal of this device, not (yet) back: the dismissal keeps watching it (ninth review).
    const OTHER = "0190a0a0-0000-7000-8000-0000000000e5";
    (again as unknown as { removedUnlisted: Map<string, Set<string>> }).removedUnlisted.set(teamId, new Set([OTHER]));
    // Dismissed by the admin: gone, and stays gone.
    await again.dismissRemovedBack(teamId);
    expect([...((again as unknown as { removedUnlisted: Map<string, Set<string>> }).removedUnlisted.get(teamId) ?? [])]).toEqual([OTHER]);
    expect(again.team(teamId)!.removedBack).toEqual([]);
    await again.sync();
    expect(again.team(teamId)!.removedBack).toEqual([]);
    // Confirming the departure finishes it.
    await again.confirmDepartures(teamId, await again.departuresToConfirm(teamId));
    expect(again.team(teamId)!.lastError).toBeNull();
  });
});

describe("the safety-number check", () => {
  it("commit before a passed check is refused (check_required), also after a wrong entry; nothing is sent", async () => {
    const { w, a, teamId } = await setup();
    const check = await a.confirm(teamId, B);
    await expect(check.commit()).rejects.toMatchObject({ code: CHECK_REQUIRED });
    expect(await check.submit(["00000", "00000"])).toBe(false);
    await expect(check.commit()).rejects.toMatchObject({ code: CHECK_REQUIRED });
    expect(w.server.calls.filter((c) => c.startsWith(`${A} confirmMember`))).toEqual([]);
    expect(w.server.team(teamId).members.get(B)!.status).toBe("accepted");
  });

  it("wrong groups answer false and ask for new groups", async () => {
    const { a, b, teamId } = await setup();
    const check = await a.confirm(teamId, B);
    const member = await b.checkWithAdmin(teamId);
    const asks = new Set<string>();
    const shown = [...check.groups];
    for (let i = 0; i < 3; i++) {
      asks.add(check.ask.join(","));
      expect(await check.submit(misread(check, member))).toBe(false);
    }
    // New picks after the first miss: 4 groups, then all 6 of the member's half (the same six from then on).
    expect(asks.size).toBe(2);
    expect(check.ask).toEqual(THEIRS);
    // The code shown doesn't change: it is the admin's own.
    expect(check.groups).toEqual(shown);
  });

  it("the right groups on both sides: the member's account keeps the checked admin, and commit signs and seals seq+1", async () => {
    const { w, a, b, storageB, teamId, first } = await setup();
    const check = await a.confirm(teamId, B);
    const member = await b.checkWithAdmin(teamId);
    // Each shows its own code: six groups from its own key.
    expect(check.groups).toHaveLength(6);
    expect(member.groups).toHaveLength(6);
    expect(check.groups).not.toEqual(member.groups);
    // Each QR holds only its own device's half.
    expect(check.qr).not.toBe(member.qr);

    // Each types what the other reads out.
    expect(await member.submit(readOut(member, check))).toBe(true);
    const trust = trustOf(storageB, B, teamId);
    expect(trust).toEqual({
      a: A,
      k: await signKeyHash(fromB64url(w.server.user(A).keys!.signPublicKey!)),
      at: expect.any(String),
    });
    expect(trust!.at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    // Synced: the user's other devices know the checked admin too.
    expect(await serverTrust(w, B, teamId)).toEqual(trust);

    expect(await check.submit(readOut(check, member))).toBe(true);
    await check.commit();

    const t = w.server.team(teamId);
    expect(t.members.get(B)!.status).toBe("confirmed");
    expect(t.rosterSeq).toBe(2);
    expect(t.rosters.map((r) => r.seq)).toEqual([1, 2]);
    const key = await serverKey(w, teamId, A, 1);
    // Sealed to B: B's own key opens the same team key.
    expect(await serverKey(w, teamId, B, 1)).toEqual(key);
    const next = (await decryptAnyRoster(
      key,
      { teamId, keyVersion: 1 },
      t.rosters[1]!.rosterEnc,
    )) as SignedRoster;
    expect(await verifyRosterStep(first, next, key)).toEqual({ ok: true });
    expect(next.body.signer).toBe(A);
    const kb = w.server.user(B).keys!;
    expect(next.body.members.find((m) => m.userId === B)).toEqual({
      userId: B,
      publicKey: kb.publicKey,
      signPublicKey: kb.signPublicKey,
      keySig: kb.keySig,
      role: "member",
    });
    expect(next.body.members.find((m) => m.userId === A)?.role).toBe("admin");
    expect(t.rosterEnc).toBe(t.rosters[1]!.rosterEnc);
  });

  it("the QR payload from the other side passes", async () => {
    const { w, a, b, storageB, teamId } = await setup();
    const check = await a.confirm(teamId, B);
    const member = await b.checkWithAdmin(teamId);
    expect(await check.submitQr(member.qr)).toBe(true);
    expect(await member.submitQr(check.qr)).toBe(true);
    expect(trustOf(storageB, B, teamId)?.a).toBe(A);
    await check.commit();
    expect(w.server.team(teamId).members.get(B)!.status).toBe("confirmed");
  });

  /** Neither side ever passes: the numbers differ, the other side's digits and QR fail every time. */
  /**
   * The side that got the swapped key never passes, by typed groups or QR; the admin can't commit. (Each device
   * asks only the other person's half, so the side whose key from the server is the real one may pass.)
   */
  async function neverPasses(
    check: CheckSession & { commit(): Promise<void> },
    member: CheckSession,
    fooled: "admin" | "member",
  ): Promise<void> {
    expect(check.groups).not.toEqual(member.groups);
    const [victim, other] = fooled === "admin" ? [check, member] : [member, check];
    for (let i = 0; i < 20; i++) expect(await victim.submit(readOut(victim, other))).toBe(false);
    expect(await victim.submitQr(other.qr)).toBe(false);
    await expect(check.commit()).rejects.toMatchObject({ code: CHECK_REQUIRED });
  }

  it("a server-swapped signing key for the member (admin's side): numbers differ, the other side's digits never pass", async () => {
    const { w, a, b, storageB, teamId } = await setup();
    const forged = await forgedSignKey(w, B);
    w.server.signKeyOverride.set(B, { signPublicKey: forged.signPublicKey, keySig: forged.keySig });
    const check = await a.confirm(teamId, B);
    const member = await b.checkWithAdmin(teamId);
    // The admin's number is the one the server's key makes, not the member's.
    // What the admin's device expects of the member is the half the server's key makes.
    const list = { teamId, seq: w.server.team(teamId).rosterSeq! };
    const number = await safetyNumber({ userId: A, key: fromB64url(w.server.user(A).keys!.signPublicKey!), list }, { userId: B, key: forged.keys.publicKey });
    expect(check.groups).toEqual(number.slice(0, 6));
    await neverPasses(check, member, "admin");
    expect(trustOf(storageB, B, teamId)).toBeUndefined();
    expect(w.server.team(teamId).members.get(B)!.status).toBe("accepted");
  });

  it("a server-swapped signing key for the admin (member's side): numbers differ, the other side's digits never pass", async () => {
    const { w, a, b, storageB, teamId } = await setup();
    const forged = await forgedSignKey(w, A);
    w.server.signKeyOverride.set(A, { signPublicKey: forged.signPublicKey });
    const check = await a.confirm(teamId, B);
    const member = await b.checkWithAdmin(teamId);
    const number = await safetyNumber({ userId: B, key: fromB64url(w.server.user(B).keys!.signPublicKey!) }, { userId: A, key: forged.keys.publicKey });
    expect(member.groups).toEqual(number.slice(6));
    await neverPasses(check, member, "member");
    expect(trustOf(storageB, B, teamId)).toBeUndefined();
    expect(await serverTrust(w, B, teamId)).toBeUndefined();
    expect(w.server.team(teamId).members.get(B)!.status).toBe("accepted");
  });

  it("confirm checks the member's keySig before showing anything: member_key_unsigned", async () => {
    const { w, a, teamId } = await setup();
    // A swapped signing key with the member's real keySig (made with their real key): doesn't verify.
    const forged = await forgedSignKey(w, B);
    w.server.signKeyOverride.set(B, { signPublicKey: forged.signPublicKey });
    await expect(a.confirm(teamId, B)).rejects.toMatchObject({ code: MEMBER_KEY_UNSIGNED });
    // A member without a signing key (an app from before signing keys).
    w.server.signKeyOverride.clear();
    const kb = w.server.user(B).keys!;
    w.server.user(B).keys = { publicKey: kb.publicKey, privateKeyEnc: kb.privateKeyEnc };
    await expect(a.confirm(teamId, B)).rejects.toMatchObject({ code: MEMBER_KEY_UNSIGNED });
  });

  it("an interrupted check leaves nothing stored: the member's device locked between start and submit", async () => {
    const { w, a, b, storageB, teamId } = await setup();
    const check = await a.confirm(teamId, B);
    const member = await b.checkWithAdmin(teamId);
    b.lock();
    await expect(member.submit(readOut(member, check))).rejects.toBeInstanceOf(VaultLockedError);
    await expect(member.submitQr(check.qr)).rejects.toBeInstanceOf(VaultLockedError);
    expect(trustOf(storageB, B, teamId)).toBeUndefined();
    expect(await serverTrust(w, B, teamId)).toBeUndefined();
    // Still waiting: accepted, check not done.
    expect(b.waitingTeams()).toEqual([teamId]);

    await b.unlock(w.keys[B]!, null);
    // The session from before the lock stays dead, also unlocked again.
    await expect(member.submit(readOut(member, check))).rejects.toBeInstanceOf(VaultLockedError);
    expect(trustOf(storageB, B, teamId)).toBeUndefined();

    // A new check with the same admin works.
    const again = await b.checkWithAdmin(teamId);
    expect(await again.submit(readOut(again, check))).toBe(true);
    expect(trustOf(storageB, B, teamId)?.a).toBe(A);
    expect(await check.submit(readOut(check, again))).toBe(true);
    await check.commit();
    expect(w.server.team(teamId).members.get(B)!.status).toBe("confirmed");
  });

  it("an admin's passed check doesn't outlive a lock: commit then refuses, a new check works", async () => {
    const { w, a, b, teamId } = await setup();
    const check = await a.confirm(teamId, B);
    const member = await b.checkWithAdmin(teamId);
    expect(await check.submit(readOut(check, member))).toBe(true);
    a.lock();
    await a.unlock(w.keys[A]!, null);
    await expect(check.commit()).rejects.toBeInstanceOf(VaultLockedError);
    expect(w.server.team(teamId).members.get(B)!.status).toBe("accepted");
    const again = await a.confirm(teamId, B);
    expect(await again.submitQr(member.qr)).toBe(true);
    await again.commit();
    expect(w.server.team(teamId).members.get(B)!.status).toBe("confirmed");
  });

  it("a later write of the team's list entry keeps the checked admin", async () => {
    const { a, b, storageB, teamId } = await setup();
    const check = await a.confirm(teamId, B);
    const member = await b.checkWithAdmin(teamId);
    expect(await member.submit(readOut(member, check))).toBe(true);
    const trust = trustOf(storageB, B, teamId);
    await b.acknowledgeTeam(teamId);
    expect(trustOf(storageB, B, teamId)).toEqual(trust);
  });

  it("confirm on a team without a signed list: team_not_signed before any check (the member's key isn't even fetched)", async () => {
    const w = world();
    // A team made before signed lists (by an account with them off) has none.
    const storageA = new MemoryStorage();
    const before = await open(w, A, storageA, false);
    const teamId = await before.createTeam("Ops");
    before.lock();
    const a = await open(w, A, storageA);
    await a.sync();
    const b = await open(w, B);
    await a.invite(teamId, EMAIL[B]!);
    await b.acceptInvite((await b.invites())[0]!.id);
    await expect(a.confirm(teamId, B)).rejects.toMatchObject({ code: TEAM_NOT_SIGNED });
    expect(w.server.calls.filter((c) => c.startsWith(`${A} memberPublicKey`))).toEqual([]);
    expect(w.server.team(teamId).members.get(B)!.status).toBe("accepted");
  });

  it("someone who left and was invited again can check with the admin, and the passed check opens the team (security review 2026-12-23)", async () => {
    const { w, a, b, storageB, teamId } = await setup();
    const first = await a.confirm(teamId, B);
    const mine = await b.checkWithAdmin(teamId);
    expect(await mine.submit(readOut(mine, first))).toBe(true);
    expect(await first.submit(readOut(first, mine))).toBe(true);
    await first.commit();
    await b.sync();
    expect(b.team(teamId)).toBeDefined();
    await b.leave(teamId);
    await a.sync();

    // Not invited: leaving still means no check here.
    await expect(b.checkWithAdmin(teamId)).rejects.toMatchObject({ code: "unknown_team" });

    await a.invite(teamId, EMAIL[B]!);
    await expect(b.checkWithAdmin(teamId)).rejects.toMatchObject({ code: "unknown_team" });
    await b.acceptInvite((await b.invites())[0]!.id);
    await b.sync();
    // Still in the signed list: the admin confirms first that they left, which changes the team key and takes them off.
    await expect(a.confirm(teamId, B)).rejects.toMatchObject({ code: DEPARTURE_UNCONFIRMED });
    await a.confirmDepartures(teamId, await a.departuresToConfirm(teamId));
    await a.invite(teamId, EMAIL[B]!);
    await b.acceptInvite((await b.invites())[0]!.id);
    await b.sync();
    // Another of the member's devices, that knows the team as left.
    const other = await open(w, B);
    await other.sync();

    const check = await a.confirm(teamId, B);
    const member = await b.checkWithAdmin(teamId);
    // Looking at the number alone brings nothing back.
    expect(entryOf(storageB, B, teamId)?.state).toBe("dropped");
    expect(await member.submit(readOut(member, check))).toBe(true);
    expect(await check.submit(readOut(check, member))).toBe(true);
    await check.commit();
    await b.sync();
    expect(b.rejoinedTeams()).toEqual([]);
    const view = b.team(teamId)!;
    expect(view.unverified).toBe(false);
    expect(view.trustState).toBe("trusted");
    expect(view.keyVersion).toBe(w.server.team(teamId).space.keyVersion);
    await other.sync();
    expect(other.team(teamId)?.trustState).toBe("trusted");
  });

  it("commit builds on the list this device trusts, not on what the server lists at commit time", async () => {
    const { w, a, b, teamId, first } = await setup();
    const check = await a.confirm(teamId, B);
    const member = await b.checkWithAdmin(teamId);
    expect(await check.submit(readOut(check, member))).toBe(true);
    w.server.team(teamId).rosters.length = 0;
    await check.commit();
    const t = w.server.team(teamId);
    expect(t.members.get(B)!.status).toBe("confirmed");
    const key = await serverKey(w, teamId, A, 1);
    const next = (await decryptAnyRoster(key, { teamId, keyVersion: 1 }, t.rosters[0]!.rosterEnc)) as SignedRoster;
    expect(next.body.seq).toBe(2);
    expect(await verifyRosterStep(first, next, key)).toEqual({ ok: true });
    // Settle what the commit started, so it doesn't outlive the test.
    await a.sync();
  });

  it("a miss asks all 6 groups of the other half; a new session for the same pair keeps the level; a pass resets it", async () => {
    const { a, b, teamId } = await setup();
    // The admin's side.
    const first = await a.confirm(teamId, B);
    const member = await b.checkWithAdmin(teamId);
    expect(first.ask).toHaveLength(4);
    expect(await first.submit(misread(first, member))).toBe(false);
    expect(first.ask).toEqual(THEIRS);
    const second = await a.confirm(teamId, B);
    expect(second.ask).toEqual(THEIRS);
    expect(await second.submit(misread(second, member))).toBe(false);
    expect(second.ask).toEqual(THEIRS);
    const third = await a.confirm(teamId, B);
    expect(third.ask).toEqual(THEIRS);
    expect(await third.submitQr(member.qr)).toBe(true);
    expect((await a.confirm(teamId, B)).ask).toHaveLength(4);

    // The member's side, the same way.
    expect(member.ask).toHaveLength(4);
    expect(await member.submit(misread(member, first))).toBe(false);
    expect(member.ask).toEqual(ADMINS);
    const again = await b.checkWithAdmin(teamId);
    expect(again.ask).toHaveLength(6);
    expect(await again.submit(readOut(again, first))).toBe(true);
    expect((await b.checkWithAdmin(teamId)).ask).toHaveLength(4);
  });

  it("an admin's raised level holds for the member who missed and for new ids; only their own pass lowers it (ninth review)", () => {
    const levels = new CheckLevels();
    void levels.forAdmin("t", "x").miss();
    expect(levels.forAdmin("t", "x").size()).toBe(6);
    // Another member, or the same person under a new id the server picked: still 6.
    expect(levels.forAdmin("t", "y").size()).toBe(6);
    // Confirming someone else doesn't lower it.
    void levels.forAdmin("t", "y").pass();
    expect(levels.forAdmin("t", "x").size()).toBe(6);
    expect(levels.forAdmin("t", "z").size()).toBe(6);
    // Another team is apart.
    expect(levels.forAdmin("u", "x").size()).toBe(4);
    // The member who missed passing lowers it.
    void levels.forAdmin("t", "x").pass();
    expect(levels.forAdmin("t", "z").size()).toBe(4);
    // Stored and restored.
    void levels.forAdmin("t", "x").miss();
    const again = new CheckLevels();
    again.load(levels.entries());
    expect(again.forAdmin("t", "q").size()).toBe(6);
  });

  it("the member's level is per team: a server naming another admin after a miss doesn't reset it", async () => {
    const { w, a, b, teamId } = await setup();
    const check = await a.confirm(teamId, B);
    const member = await b.checkWithAdmin(teamId);
    expect(await member.submit(misread(member, check))).toBe(false);
    expect(member.ask).toHaveLength(6);
    // Another account with a signing key; the server now names it as the confirming admin.
    const C = "0190a0a0-0000-7000-8000-0000000000c3";
    w.server.addUser(C, "c@example.com");
    w.keys[C] = generateKey();
    await open(w, C);
    w.server.team(teamId).confirmingAdmins.set(B, C);
    const next = await b.checkWithAdmin(teamId);
    expect(next.admin.userId).toBe(C);
    expect(next.ask).toHaveLength(6);
  });

  it("the member's session names the admin it checks with", async () => {
    const { a, b, teamId } = await setup();
    await a.confirm(teamId, B);
    const member = await b.checkWithAdmin(teamId);
    expect(member.admin).toEqual({ userId: A, email: EMAIL[A] });
  });

  it("a passed check whose space list upload fails still passes: kept here, the error recorded, uploaded on the next sync", async () => {
    const { w, a, b, storageB, teamId } = await setup();
    const check = await a.confirm(teamId, B);
    const member = await b.checkWithAdmin(teamId);
    w.server.failSpaceListPuts = 1;
    expect(await member.submit(readOut(member, check))).toBe(true);
    const trust = trustOf(storageB, B, teamId);
    expect(trust?.a).toBe(A);
    expect(b.spaceListError()).not.toBeNull();
    expect(await serverTrust(w, B, teamId)).toBeUndefined();
    await b.sync();
    expect(b.spaceListError()).toBeNull();
    expect(await serverTrust(w, B, teamId)).toEqual(trust);
  });

  it("a passed check whose upload answers unauthorized still passes; the list waits for the next upload", async () => {
    let refuse = false;
    const { w, a, b, storageB, teamId } = await setup((api) => {
      const put = api.putSpaceList.bind(api);
      api.putSpaceList = async (body) => {
        if (refuse) throw new ApiError("unauthorized", "Signed out", 401);
        return put(body);
      };
      return api;
    });
    const check = await a.confirm(teamId, B);
    const member = await b.checkWithAdmin(teamId);
    refuse = true;
    expect(await member.submit(readOut(member, check))).toBe(true);
    expect(trustOf(storageB, B, teamId)?.a).toBe(A);
    expect(await serverTrust(w, B, teamId)).toBeUndefined();
    refuse = false;
    await b.sync();
    expect(await serverTrust(w, B, teamId)).toEqual(trustOf(storageB, B, teamId));
  });

  describe("with signedRosters off (release A)", () => {
    it("checkWithAdmin is refused (signed_rosters_off) and writes nothing", async () => {
      const w = world();
      const a = await open(w, A, new MemoryStorage(), false);
      const storageB = new MemoryStorage();
      const b = await open(w, B, storageB, false);
      const teamId = await a.createTeam("Ops");
      await a.invite(teamId, EMAIL[B]!);
      await b.acceptInvite((await b.invites())[0]!.id);
      await a.confirm(teamId, B);
      await expect(b.checkWithAdmin(teamId)).rejects.toMatchObject({ code: SIGNED_ROSTERS_OFF });
      expect(w.server.calls.filter((c) => c.startsWith(`${B} confirmingAdmin`))).toEqual([]);
      expect(trustOf(storageB, B, teamId)).toBeUndefined();
    });

    it("confirm needs no check and sends an unsigned list (no rosterSeq), as before", async () => {
      const w = world();
      const a = await open(w, A, new MemoryStorage(), false);
      const b = await open(w, B, new MemoryStorage(), false);
      const teamId = await a.createTeam("Ops");
      await a.invite(teamId, EMAIL[B]!);
      await b.acceptInvite((await b.invites())[0]!.id);
      const check = await a.confirm(teamId, B);
      expect(check.fingerprint).toBe(await b.myFingerprint());
      // The check is inert: nothing to show, nothing passes.
      expect(check.groups).toEqual([]);
      expect(check.ask).toEqual([]);
      expect(await check.submit([])).toBe(false);
      expect(await check.submit(["00000", "00000"])).toBe(false);
      expect(await check.submitQr(check.qr)).toBe(false);
      await check.commit();
      const t = w.server.team(teamId);
      expect(t.members.get(B)!.status).toBe("confirmed");
      expect(t.rosterSeq).toBeNull();
      expect(t.rosters).toEqual([]);
      const roster = await decryptAnyRoster(
        await serverKey(w, teamId, A, 1),
        { teamId, keyVersion: 1 },
        t.rosterEnc!,
      );
      expect("v" in roster).toBe(false);
    });
  });
});

const openR = (w: World, userId: string, storage = new MemoryStorage(), rotateSignKey = true): Promise<VaultAccount> =>
  VaultAccount.open({
    signedRosters: true,
    rotateSignKey,
    api: w.server.client(userId),
    storage,
    userId,
    accountKey: w.keys[userId]!,
    userKeys: w.server.user(userId).keys,
  });

const lists = (acct: VaultAccount) => (acct as unknown as { lists: SpaceListSync }).lists;
const signPub = (w: World, userId: string) => fromB64url(w.server.user(userId).keys!.signPublicKey!);

/** A admin, B a member B checked with; both synced (B trusts the team's `seq 2`). */
async function team(rotateSignKey = true) {
  const w = world();
  const storageA = new MemoryStorage();
  const storageB = new MemoryStorage();
  const a = await openR(w, A, storageA);
  const b = await openR(w, B, storageB, rotateSignKey);
  const teamId = await a.createTeam("Ops");
  await a.invite(teamId, EMAIL[B]!);
  await b.acceptInvite((await b.invites())[0]!.id);
  const check = await a.confirm(teamId, B);
  const member = await b.checkWithAdmin(teamId);
  expect(await member.submitQr(check.qr)).toBe(true);
  expect(await check.submitQr(member.qr)).toBe(true);
  await check.commit();
  await a.sync();
  await b.sync();
  expect(trustOf(storageB, B, teamId)?.s).toBe(2);
  return { w, a, b, storageA, storageB, teamId };
}

/** `userId`'s current signing keys (opened from the server) and a new pair with a keySig over their encryption key. */
async function newSignKeys(w: World, userId: string) {
  const dto = w.server.user(userId).keys!;
  const old = await openSignKeys(w.keys[userId]!, { signPublicKey: dto.signPublicKey!, signPrivateKeyEnc: dto.signPrivateKeyEnc! });
  const { keys, upload } = await createSignKeys(w.keys[userId]!);
  const keySig = signEncryptionKey(keys, userId, fromB64url(dto.publicKey));
  return { old, keys, keySig, dto: { ...dto, ...upload, keySig } };
}

describe("an admin's hand-over (signing-key rotation, design §4.4)", () => {
  /**
   * The two hand-over lists after the newest one: list 1 signed with A's `old` key, A's own entry swapped to `fresh`
   * (and `keySig`); list 2 signed with `fresh`, the same members. Appended on the server (`withhold`: list 2 isn't).
   */
  async function handover(w: World, teamId: string, old: SignKeys, fresh: SignKeys, keySig: string, withhold = false) {
    const t = w.server.team(teamId);
    const ref = { teamId, keyVersion: 1 };
    const key = await serverKey(w, teamId, A, 1);
    const top = t.rosters[t.rosters.length - 1]!;
    const current = (await decryptAnyRoster(key, ref, top.rosterEnc)) as SignedRoster;
    const members = current.body.members.map((m) => (m.userId === A ? { ...m, signPublicKey: toB64url(fresh.publicKey), keySig } : m));
    const one = await nextRoster(current, members, { userId: A, keys: old }, key, ref);
    const two = await nextRoster(one, members, { userId: A, keys: fresh }, key, ref);
    for (const list of withhold ? [one] : [one, two]) {
      const rosterEnc = await encryptSignedRoster(key, ref, list);
      t.rosters.push({ seq: list.body.seq, keyVersion: 1, rosterEnc, by: A });
      t.rosterSeq = list.body.seq;
      t.rosterEnc = rosterEnc;
    }
    return { one, two };
  }

  /** What the admin reads out from their device holding `adminKey`: their half of the number with B, tied to the newest list. */
  const adminHalf = async (w: World, teamId: string, adminKey: Uint8Array) =>
    (await safetyNumber({ userId: B, key: signPub(w, B) }, { userId: A, key: adminKey, list: await newestList(w.server, teamId, B, w.keys[B]!) })).slice(0, 6);

  it("a member's device stops at an admin's hand-over and waits for a check with them", async () => {
    const { w, b, storageB, teamId } = await team();
    const before = trustOf(storageB, B, teamId);
    const rot = await newSignKeys(w, A);
    await handover(w, teamId, rot.old, rot.keys, rot.keySig);
    await b.sync();
    expect(b.teamsAwaitingCheck()).toEqual([{ id: teamId, trustState: "waiting_check", admin: A, adminEmail: EMAIL[A] }]);
    expect(b.team(teamId)).toBeUndefined();
    // Nothing past the hand-over is taken: the trusted list, the account's mark and the key stay where they were.
    const space = (b as unknown as { spaces: Map<string, TeamSpace> }).spaces.get(teamId)!;
    expect(space.roster?.current()?.body.seq).toBe(2);
    expect(space.highestVersion()).toBe(1);
    expect(trustOf(storageB, B, teamId)).toEqual(before);
  });

  it("after the check on the second hand-over list (new key) the team opens again", async () => {
    const { w, b, storageB, teamId } = await team();
    const rot = await newSignKeys(w, A);
    const { two } = await handover(w, teamId, rot.old, rot.keys, rot.keySig);
    await b.sync();
    const member = await b.checkWithAdmin(teamId);
    expect(member.admin.userId).toBe(A);
    const theirs = await adminHalf(w, teamId, rot.keys.publicKey);
    expect(await member.submit(member.ask.map((i) => theirs[i]!))).toBe(true);
    expect(b.team(teamId)?.trustState).toBe("trusted");
    expect(trustOf(storageB, B, teamId)).toMatchObject({ a: A, k: await signKeyHash(rot.keys.publicKey), s: two.body.seq });
    expect(b.teamsAwaitingCheck()).toEqual([]);
  });

  describe("stays closed until the check, also when the lists can't be had", () => {
    const waiting = (teamId: string) => [{ id: teamId, trustState: "waiting_check", admin: A, adminEmail: EMAIL[A] }];

    async function closed() {
      const x = await team();
      const rot = await newSignKeys(x.w, A);
      await handover(x.w, x.teamId, rot.old, rot.keys, rot.keySig);
      await x.b.sync();
      expect(x.b.team(x.teamId)).toBeUndefined();
      return { ...x, rot };
    }

    it("a failed fetch of the member lists", async () => {
      const { w, b, teamId } = await closed();
      w.server.rostersFail = true;
      await b.sync();
      expect(b.team(teamId)).toBeUndefined();
      expect(b.teamsAwaitingCheck()).toEqual(waiting(teamId));
    });

    it("a server that names the list before the hand-over again", async () => {
      const { w, b, teamId } = await closed();
      const t = w.server.team(teamId);
      t.rosters = t.rosters.filter((r) => r.seq <= 2);
      t.rosterSeq = 2;
      t.rosterEnc = t.rosters.at(-1)!.rosterEnc;
      await b.sync();
      expect(b.team(teamId)).toBeUndefined();
      expect(b.teamsAwaitingCheck()).toEqual(waiting(teamId));
    });

    it("a reload while the lists can't be fetched", async () => {
      const { w, b, storageB, teamId } = await closed();
      b.close();
      w.server.rostersFail = true;
      const again = await openR(w, B, storageB);
      await again.sync();
      expect(again.team(teamId)).toBeUndefined();
      expect(again.teamsAwaitingCheck()).toMatchObject([{ id: teamId, trustState: "waiting_check", admin: A }]);
    });

    it("a team the server leaves out once and then lists again", async () => {
      const { w, b, teamId } = await closed();
      const t = w.server.team(teamId);
      const mine = t.members.get(B)!;
      t.members.delete(B);
      await b.sync();
      t.members.set(B, mine);
      t.rosters = t.rosters.filter((r) => r.seq <= 2);
      t.rosterSeq = 2;
      t.rosterEnc = t.rosters.at(-1)!.rosterEnc;
      await b.sync();
      expect(b.team(teamId)).toBeUndefined();
    });

    it("and the check opens it for good: a reload without the lists keeps it open", async () => {
      const { w, b, storageB, teamId, rot } = await closed();
      w.server.rostersFail = true;
      await b.sync();
      w.server.rostersFail = false;
      const member = await b.checkWithAdmin(teamId);
      const theirs = await adminHalf(w, teamId, rot.keys.publicKey);
      expect(await member.submit(member.ask.map((i) => theirs[i]!))).toBe(true);
      expect(b.team(teamId)?.trustState).toBe("trusted");
      b.close();
      w.server.rostersFail = true;
      const again = await openR(w, B, storageB);
      expect(again.team(teamId)?.trustState).toBe("trusted");
    });
  });

  it("a re-check on the first hand-over list alone is refused", async () => {
    const { w, b, storageB, teamId } = await team();
    const rot = await newSignKeys(w, A);
    await handover(w, teamId, rot.old, rot.keys, rot.keySig, true);
    await b.sync();
    const before = trustOf(storageB, B, teamId);
    expect(b.teamsAwaitingCheck().map((t) => t.id)).toEqual([teamId]);
    await expect(b.checkWithAdmin(teamId)).rejects.toMatchObject({ code: ROSTER_INVALID });
    expect(trustOf(storageB, B, teamId)).toEqual(before);
  });

  it("a forged hand-over (made with the old key by someone else) fails the member's check", async () => {
    const { w, b, teamId } = await team();
    const rot = await newSignKeys(w, A);
    // Whoever had A's old account key: their own new signing key, vouching for A's encryption key.
    const forged = (await createSignKeys(generateKey())).keys;
    const forgedSig = signEncryptionKey(forged, A, fromB64url(w.server.user(A).keys!.publicKey));
    await handover(w, teamId, rot.old, forged, forgedSig);
    await b.sync();
    const member = await b.checkWithAdmin(teamId);
    // The real admin reads out the half their real new key gives.
    const real = await adminHalf(w, teamId, rot.keys.publicKey);
    expect(await member.submit(member.ask.map((i) => real[i]!))).toBe(false);
    expect(b.team(teamId)).toBeUndefined();
  });

  it("with signing-key rotation off, a hand-over passes the walk as before", async () => {
    const { w, b, storageB, teamId } = await team(false);
    const rot = await newSignKeys(w, A);
    const { two } = await handover(w, teamId, rot.old, rot.keys, rot.keySig);
    await b.sync();
    expect(b.team(teamId)?.trustState).toBe("trusted");
    expect(trustOf(storageB, B, teamId)?.s).toBe(two.body.seq);
  });

  it("the admin's own other device takes its own hand-over through the former key", async () => {
    const { w, a, teamId } = await team();
    const rot = await newSignKeys(w, A);
    // The device that changed the key records the one it replaced in the space list (Task 8 does this in the commit).
    lists(a).addFormerSignKey(toB64url(rot.old.publicKey), new Date().toISOString());
    await a.sync();
    const { two } = await handover(w, teamId, rot.old, rot.keys, rot.keySig);
    w.server.user(A).keys = rot.dto;
    const other = await openR(w, A);
    await other.sync();
    expect(other.team(teamId)?.trustState).toBe("trusted");
    expect(other.team(teamId)?.lastError).toBeNull();
    expect((other as unknown as { spaces: Map<string, TeamSpace> }).spaces.get(teamId)!.roster?.current()?.body.seq).toBe(two.body.seq);
  });

  it("the admin's own hand-over from a key the account never recorded as its own isn't taken", async () => {
    const { w, teamId } = await team();
    const rot = await newSignKeys(w, A);
    await handover(w, teamId, rot.old, rot.keys, rot.keySig);
    w.server.user(A).keys = rot.dto;
    const other = await openR(w, A);
    await other.sync();
    expect(other.team(teamId)).toBeUndefined();
  });

  const E = "0190a0a0-0000-7000-8000-0000000000e5";
  /** A member entry for `userId` under a signing key the old key holder made (keySig valid, the list verifies). */
  const madeUp = async (userId: string, publicKey: string, role: RosterMember["role"]): Promise<RosterMember> => {
    const { keys } = await createSignKeys(generateKey());
    return { userId, publicKey, signPublicKey: toB64url(keys.publicKey), keySig: signEncryptionKey(keys, userId, fromB64url(publicKey)), role };
  };

  /**
   * A list after the newest one, signed with A's old key, that moves A's entry to the new keys and also makes `change`
   * (`bump`: under a new team key of version 2). Not put on the server.
   */
  async function ownHandoverWith(w: World, teamId: string, rot: Awaited<ReturnType<typeof newSignKeys>>, change: (m: RosterMember[]) => Promise<RosterMember[]>, bump = false) {
    const t = w.server.team(teamId);
    const key = await serverKey(w, teamId, A, 1);
    const current = (await decryptAnyRoster(key, { teamId, keyVersion: 1 }, t.rosters[t.rosters.length - 1]!.rosterEnc)) as SignedRoster;
    const swapped = current.body.members.map((m) => (m.userId === A ? { ...m, signPublicKey: toB64url(rot.keys.publicKey), keySig: rot.keySig } : m));
    const members = (await change(swapped)).sort((x, y) => (x.userId < y.userId ? -1 : 1));
    const nextKey = bump ? generateKey() : key;
    const ref = { teamId, keyVersion: bump ? 2 : 1 };
    const list = await nextRoster(current, members, { userId: A, keys: rot.old }, nextKey, ref);
    return { current, key, nextKey, list, ref };
  }

  it("the admin's own other device refuses a hand-over made with the old key that also adds a member", async () => {
    const { w, a, teamId } = await team();
    const rot = await newSignKeys(w, A);
    lists(a).addFormerSignKey(toB64url(rot.old.publicKey), new Date().toISOString());
    await a.sync();
    const { list, ref, nextKey } = await ownHandoverWith(w, teamId, rot, async (m) => [...m, await madeUp(E, toB64url(generateKey()), "admin")]);
    const rosterEnc = await encryptSignedRoster(nextKey, ref, list);
    const t = w.server.team(teamId);
    t.rosters.push({ seq: list.body.seq, keyVersion: 1, rosterEnc, by: A });
    t.rosterSeq = list.body.seq;
    t.rosterEnc = rosterEnc;
    w.server.user(A).keys = rot.dto;
    const other = await openR(w, A);
    await other.sync();
    const space = (other as unknown as { spaces: Map<string, TeamSpace> }).spaces.get(teamId)!;
    // Refused (handover_changed) like any list that doesn't follow: the team stays on the list it trusts, without E.
    expect(space.roster?.current()?.body.seq).toBe(2);
    expect(space.roster?.current()?.body.members.map((m) => m.userId)).toEqual([A, B]);
  });

  it("an own hand-over is taken only when it changes nothing but the own entry", async () => {
    const { w, teamId } = await team();
    const rot = await newSignKeys(w, A);
    const b = w.server.user(B).keys!;
    const cases: [string, (m: RosterMember[]) => Promise<RosterMember[]>, boolean, string][] = [
      ["unchanged", async (m) => m, false, "trusted"],
      ["another member's keys swapped", async (m) => Promise.all(m.map((x) => (x.userId === B ? madeUp(B, b.publicKey, "member") : x))), false, "broken"],
      ["a role changed", async (m) => m.map((x) => (x.userId === B ? { ...x, role: "admin" as const } : x)), false, "broken"],
      ["the key version bumped", async (m) => m, true, "broken"],
    ];
    for (const [name, change, bump, state] of cases) {
      const { current, key, nextKey, list, ref } = await ownHandoverWith(w, teamId, rot, change, bump);
      const me = { userId: A, publicKey: rot.dto.publicKey, signPublicKey: toB64url(rot.keys.publicKey) };
      const rt = new RosterTrust(teamId, me, () => new Set([toB64url(rot.old.publicKey)]));
      const trust = { a: A, k: await signKeyHash(rot.old.publicKey), s: current.body.seq, h: await rosterHash(current), at: "2026-12-21T00:00:00.000Z" };
      rt.rootAt(current, trust);
      const l = { seq: list.body.seq, keyVersion: ref.keyVersion, rosterEnc: await encryptSignedRoster(nextKey, ref, list) };
      const result = await rt.adopt([l], async (v) => (v === ref.keyVersion ? nextKey : key), trust, () => true);
      expect(result, name).toMatchObject(state === "broken" ? { state, reason: "handover_changed" } : { state });
    }
  });

  /**
   * A team made with signed lists off (B confirmed without a check), switched over: A signs `seq 1`. B's device has no
   * check for it, so it looks at its own entry (`warnIfListedWithOtherKeys`). B then gets a new signing key on the
   * server; `recordFormer` puts the replaced one in B's space list first.
   */
  async function switchedOver(recordFormer: boolean) {
    const w = world();
    const storageA = new MemoryStorage();
    const storageB = new MemoryStorage();
    const a0 = await open(w, A, storageA, false);
    const b0 = await open(w, B, storageB, false);
    const teamId = await a0.createTeam("Ops");
    await a0.invite(teamId, EMAIL[B]!);
    await b0.acceptInvite((await b0.invites())[0]!.id);
    await (await a0.confirm(teamId, B)).commit();
    await a0.sync();
    await b0.sync();
    a0.lock();
    b0.lock();
    const a = await openR(w, A, storageA);
    await a.sync();
    await a.signFirstList(teamId, await a.firstListDraft(teamId));
    const b = await openR(w, B, storageB);
    await b.sync();
    expect(b.realTeams().find((t) => t.id === teamId)?.lastError).toBeNull();
    const rot = await newSignKeys(w, B);
    if (recordFormer) {
      lists(b).addFormerSignKey(toB64url(rot.old.publicKey), new Date().toISOString());
      await b.sync();
    }
    b.lock();
    w.server.user(B).keys = rot.dto;
    // Looked at on the unlock's activation, the one that reads the lists (a later sync knows who signed them).
    const again = await openR(w, B, storageB);
    const warning = () => again.realTeams().find((t) => t.id === teamId)?.lastError?.message ?? "";
    return { w, storageB, teamId, again, warning, ownKeys: rot };
  }

  it("an own entry under a former signing key is not 'listed with other keys'", async () => {
    const { again, warning } = await switchedOver(true);
    expect(warning()).not.toContain("isn't yours");
    await again.sync();
    expect(warning()).not.toContain("isn't yours");
  });

  it("an unknown signing key in the own entry still is", async () => {
    const { warning } = await switchedOver(false);
    expect(warning()).toContain("isn't yours");
  });

  it("the warning stays on every sync, also when the server stops showing the lists", async () => {
    const { w, teamId, again, warning } = await switchedOver(false);
    await again.sync();
    await again.sync();
    expect(warning()).toContain("isn't yours");
    const t = w.server.team(teamId);
    const kept = t.rosters.splice(0);
    await again.sync();
    expect(warning()).toContain("isn't yours");
    t.rosters.push(...kept);
    w.server.rostersFail = true;
    await again.sync();
    expect(warning()).toContain("isn't yours");
  });

  it("the warning survives a restart, whatever the server then shows of the lists", async () => {
    const { w, storageB, teamId, again } = await switchedOver(false);
    again.close();
    w.server.rostersFail = true;
    const refused = await openR(w, B, storageB);
    await refused.sync();
    expect(refused.realTeams().find((t) => t.id === teamId)?.lastError?.message).toContain("isn't yours");
    refused.close();
    w.server.rostersFail = false;
    w.server.team(teamId).rosters.splice(0);
    const empty = await openR(w, B, storageB);
    await empty.sync();
    expect(empty.realTeams().find((t) => t.id === teamId)?.lastError?.message).toContain("isn't yours");
  });

  it("a restart while the server refuses the member lists says so, until it shows them again", async () => {
    const { w, a, b, storageB, teamId } = await setup();
    const admin = await a.confirm(teamId, B);
    const member = await b.checkWithAdmin(teamId);
    expect(await member.submit(readOut(member, admin))).toBe(true);
    expect(await admin.submit(readOut(admin, member))).toBe(true);
    await admin.commit();
    await b.sync();
    b.close();
    w.server.rostersFail = true;
    const again = await openR(w, B, storageB);
    await again.sync();
    expect(again.team(teamId)?.lastError).toMatchObject({ code: "roster_untrusted" });
    w.server.rostersFail = false;
    await again.sync();
    expect(again.team(teamId)?.lastError).toBeNull();
  });

  /** The newest list on the server with B's current keys in B's entry, as list `seq`; its signature is A's over other content. */
  async function listWithOwnKeys(w: World, teamId: string, seq: number, prevHash?: string): Promise<SignedRoster> {
    const cur = await (async () => {
      const top = w.server.team(teamId).rosters.at(-1)!;
      return (await decryptAnyRoster(await serverKey(w, teamId, A, 1), { teamId, keyVersion: 1 }, top.rosterEnc)) as SignedRoster;
    })();
    const mine = w.server.user(B).keys!;
    const members = cur.body.members.map((m) => (m.userId === B ? { ...m, publicKey: mine.publicKey, signPublicKey: mine.signPublicKey!, keySig: mine.keySig! } : m));
    return { ...cur, body: { ...cur.body, seq, members, ...(prevHash === undefined ? {} : { prevHash }) } };
  }

  it("an older list with the user's own keys doesn't clear the warning", async () => {
    const { w, teamId, again, warning } = await switchedOver(false);
    const t = w.server.team(teamId);
    const own = await listWithOwnKeys(w, teamId, 1);
    // A forged one, too: whoever holds the team key can encrypt any list, but not sign the step to it.
    const forged = await listWithOwnKeys(w, teamId, 7, "0".repeat(own.body.prevHash?.length ?? 43));
    const ref = { teamId, keyVersion: 1 };
    const key = await serverKey(w, teamId, A, 1);
    const real = t.rosters.splice(0);
    for (const list of [own, forged]) {
      const rosterEnc = await encryptSignedRoster(key, ref, list);
      t.rosters.splice(0, t.rosters.length, ...(list === forged ? real : []), { seq: list.body.seq, keyVersion: 1, rosterEnc, by: A });
      t.rosterSeq = list.body.seq;
      t.rosterEnc = rosterEnc;
      await again.sync();
      expect(warning(), `seq ${list.body.seq}`).toContain("isn't yours");
    }
  });

  it("the warning goes once the newest list holds the user's own keys", async () => {
    const { w, teamId, again, warning } = await switchedOver(false);
    const t = w.server.team(teamId);
    const ref = { teamId, keyVersion: 1 };
    const key = await serverKey(w, teamId, A, 1);
    const cur = (await decryptAnyRoster(key, ref, t.rosters.at(-1)!.rosterEnc)) as SignedRoster;
    const mine = w.server.user(B).keys!;
    const signer = { userId: A, keys: await openSignKeys(w.keys[A]!, w.server.user(A).keys as Parameters<typeof openSignKeys>[1]) };
    const members = cur.body.members.map((m) => (m.userId === B ? { ...m, publicKey: mine.publicKey, signPublicKey: mine.signPublicKey!, keySig: mine.keySig! } : m));
    const next = await nextRoster(cur, members, signer, key, ref);
    const rosterEnc = await encryptSignedRoster(key, ref, next);
    t.rosters.push({ seq: next.body.seq, keyVersion: 1, rosterEnc, by: A });
    t.rosterSeq = next.body.seq;
    t.rosterEnc = rosterEnc;
    await again.sync();
    expect(warning()).toBe("");
  });
});

describe("re-confirming a member's new signing key (signing-key rotation, design §4.3)", () => {
  /**
   * B changes their account keys as the key change does: a new encryption key and a new signing key, the team key
   * sealed again to the new one, the replaced signing key in B's space list. B's device locks; `b2` is a device of B
   * opened with the new keys.
   */
  async function memberChangesKeys(w: World, b: VaultAccount, teamId: string) {
    const before = w.server.user(B).keys!;
    lists(b).addFormerSignKey(before.signPublicKey!, new Date().toISOString());
    await b.sync();
    const teamKey = await serverKey(w, teamId, B, 1);
    const enc = await createUserKeys(w.keys[B]!);
    const sign = await createSignKeys(w.keys[B]!);
    const keySig = signEncryptionKey(sign.keys, B, enc.keys.publicKey);
    const t = w.server.team(teamId);
    t.members.get(B)!.wrappedTeamKey = await sealTeamKey(teamKey, enc.keys.publicKey, { teamId, keyVersion: 1 }, B);
    t.rotationPending = true;
    w.server.user(B).keys = { ...before, ...enc.upload, ...sign.upload, keySig };
    b.lock();
    const b2 = await openR(w, B);
    await b2.sync();
    return { b2, sign: sign.keys };
  }

  /** B's side of the check with A, on the signing key `signB`: B's own code is what B reads out. */
  const memberSide = (w: World, teamId: string, signB: Uint8Array) =>
    startCheck({ userId: B, key: signB }, { userId: A, key: signPub(w, A) }, async () => undefined, new CheckLevels().forTeam(teamId));

  /** The newest list on the server, opened with the team key of `version`. */
  async function newestList(w: World, teamId: string, version = 1): Promise<SignedRoster> {
    const t = w.server.team(teamId);
    const top = t.rosters[t.rosters.length - 1]!;
    return (await decryptAnyRoster(await serverKey(w, teamId, A, version), { teamId, keyVersion: top.keyVersion }, top.rosterEnc)) as SignedRoster;
  }

  /** Whether the admin device `a` holds a key change stopped on B (the members it offers for a check because of it). */
  const stoppedOnB = (a: VaultAccount, teamId: string) =>
    !!(a as unknown as { keyCheckNeeded: Map<string, Set<string>> }).keyCheckNeeded.get(teamId)?.has(B);

  const reconfirmCalls = (w: World) => w.server.calls.filter((c) => c.includes("reconfirmMember"));

  it("an admin re-confirms a member's new key; the member's devices then match the list and rotation goes through", async () => {
    const { w, a, b, teamId } = await team();
    const { b2, sign } = await memberChangesKeys(w, b, teamId);
    await a.sync();
    expect(a.team(teamId)!.lastError?.code).toBe(RECONFIRM_NEEDED);
    expect(await a.membersToReconfirm(teamId)).toEqual([B]);
    expect(stoppedOnB(a, teamId)).toBe(true);

    const check = await a.reconfirm(teamId, B);
    // B's new device shows B's code for the re-confirm, and checks A's.
    const member = await b2.showCodeForReconfirm(teamId, A);
    expect(toB64url(b2.signKeys().publicKey)).toBe(toB64url(sign.publicKey));
    expect(await member.submit(readOut(member, check))).toBe(true);
    expect(await check.submit(readOut(check, member))).toBe(true);
    await check.commit();

    const kb = w.server.user(B).keys!;
    const listed = (await newestList(w, teamId)).body;
    expect(listed.signer).toBe(A);
    expect(listed.members.find((m) => m.userId === B)).toEqual({
      userId: B,
      publicKey: kb.publicKey,
      signPublicKey: kb.signPublicKey,
      keySig: kb.keySig,
      role: "member",
    });
    // The key change that stopped on B goes through now, sealed to B's new key.
    await a.sync();
    expect(a.team(teamId)!.lastError).toBeNull();
    expect(w.server.team(teamId).space.keyVersion).toBe(2);
    expect(await a.membersToReconfirm(teamId)).toEqual([]);
    expect(stoppedOnB(a, teamId)).toBe(false);

    await b2.sync();
    expect(b2.teamsAwaitingReconfirm()).toEqual([]);
    expect(b2.team(teamId)?.trustState).toBe("trusted");
    expect(b2.team(teamId)?.lastError).toBeNull();
    expect((b2 as unknown as { spaces: Map<string, TeamSpace> }).spaces.get(teamId)!.highestVersion()).toBe(2);
  });

  it("the list carries the key that was checked, not one served after", async () => {
    const { w, a, b, teamId } = await team();
    const { sign } = await memberChangesKeys(w, b, teamId);
    await a.sync();
    const checked = w.server.user(B).keys!;
    const check = await a.reconfirm(teamId, B);
    const member = await memberSide(w, teamId, sign.publicKey);
    expect(await check.submit(readOut(check, member))).toBe(true);
    // The server serves another signing key (and a keySig it made) between the check and the commit.
    const forged = await forgedSignKey(w, B);
    w.server.signKeyOverride.set(B, { signPublicKey: forged.signPublicKey, keySig: forged.keySig });
    await check.commit();
    expect((await newestList(w, teamId)).body.members.find((m) => m.userId === B)).toEqual({
      userId: B,
      publicKey: checked.publicKey,
      signPublicKey: checked.signPublicKey,
      keySig: checked.keySig,
      role: "member",
    });
  });

  it("a forged new key (server-made) fails the check: submit with the member's real groups is false, nothing signed", async () => {
    const { w, a, teamId } = await team();
    const forged = await forgedSignKey(w, B);
    w.server.signKeyOverride.set(B, { signPublicKey: forged.signPublicKey, keySig: forged.keySig });
    // It looks like a re-confirm is needed: the keySig verifies under the key the server made.
    expect(await a.membersToReconfirm(teamId)).toEqual([B]);
    const seq = w.server.team(teamId).rosterSeq;
    const check = await a.reconfirm(teamId, B);
    // B reads out the code of their real signing key.
    const member = await memberSide(w, teamId, signPub(w, B));
    expect(await check.submit(readOut(check, member))).toBe(false);
    await expect(check.commit()).rejects.toMatchObject({ code: CHECK_REQUIRED });
    expect(reconfirmCalls(w)).toEqual([]);
    expect(w.server.team(teamId).rosterSeq).toBe(seq);
  });

  it("teamsAwaitingReconfirm lists the team on the member's devices until the re-confirm list arrives", async () => {
    const { w, a, b, teamId } = await team();
    expect(b.teamsAwaitingReconfirm()).toEqual([]);
    const { b2, sign } = await memberChangesKeys(w, b, teamId);
    const b3 = await openR(w, B);
    await b3.sync();
    expect(b2.teamsAwaitingReconfirm()).toEqual([teamId]);
    expect(b3.teamsAwaitingReconfirm()).toEqual([teamId]);
    // The admin's own list never names the admin under another key: nothing waits there.
    expect(a.teamsAwaitingReconfirm()).toEqual([]);

    const check = await a.reconfirm(teamId, B);
    expect(await check.submit(readOut(check, await memberSide(w, teamId, sign.publicKey)))).toBe(true);
    await check.commit();
    expect(b2.teamsAwaitingReconfirm()).toEqual([teamId]);
    await b2.sync();
    await b3.sync();
    expect(b2.teamsAwaitingReconfirm()).toEqual([]);
    expect(b3.teamsAwaitingReconfirm()).toEqual([]);
  });

  it("checkMember on the listed key doesn't stand in for the re-confirm: the member still waits for one", async () => {
    const { w, a, b, teamId } = await team();
    await memberChangesKeys(w, b, teamId);
    const old = (await newestList(w, teamId)).body.members.find((m) => m.userId === B)!.signPublicKey;
    await a.sync();
    expect(stoppedOnB(a, teamId)).toBe(true);
    const check = await a.checkMember(teamId, B);
    expect(await check.submit(readOut(check, await memberSide(w, teamId, fromB64url(old))))).toBe(true);
    expect(stoppedOnB(a, teamId)).toBe(true);
    expect(await a.membersToReconfirm(teamId)).toEqual([B]);
    expect(w.server.team(teamId).space.keyVersion).toBe(1);
  });

  it("an admin who isn't the member's check admin offers them a re-confirm, not a check", async () => {
    const { w, a, b, teamId } = await team();
    // C: confirmed by A, then made an admin. B's check admin stays A (A signed the first list holding B).
    const C = "0190a0a0-0000-7000-8000-0000000000c3";
    w.server.addUser(C, "c@example.com");
    w.keys[C] = generateKey();
    const c = await openR(w, C);
    await a.invite(teamId, "c@example.com");
    await c.acceptInvite((await c.invites())[0]!.id);
    await c.sync();
    const confirmC = await a.confirm(teamId, C);
    const side = await c.checkWithAdmin(teamId);
    expect(await side.submitQr(confirmC.qr)).toBe(true);
    expect(await confirmC.submitQr(side.qr)).toBe(true);
    await confirmC.commit();
    await a.setRole(teamId, C, "admin");
    await a.sync();
    await c.sync();
    expect(await c.membersAwaitingMyCheck(teamId)).not.toContain(B);

    await memberChangesKeys(w, b, teamId);
    await c.sync();
    expect(c.team(teamId)!.lastError?.code).toBe(RECONFIRM_NEEDED);
    expect(stoppedOnB(c, teamId)).toBe(true);
    expect(await c.membersAwaitingMyCheck(teamId)).not.toContain(B);
    expect(await c.membersToReconfirm(teamId)).toEqual([B]);
  });

  it("refused without anything to re-confirm: the same signing key, someone not listed, or the flag off", async () => {
    const { w, a, teamId } = await team();
    expect(await a.membersToReconfirm(teamId)).toEqual([]);
    await expect(a.reconfirm(teamId, B)).rejects.toMatchObject({ code: ROSTER_INVALID });
    await expect(a.reconfirm(teamId, "0190a0a0-0000-7000-8000-0000000000c3")).rejects.toMatchObject({ code: ROSTER_INVALID });
    const forged = await forgedSignKey(w, B);
    w.server.signKeyOverride.set(B, { signPublicKey: forged.signPublicKey, keySig: forged.keySig });
    const off = await openR(w, A, new MemoryStorage(), false);
    await off.sync();
    expect(await off.membersToReconfirm(teamId)).toEqual([]);
    expect(off.teamsAwaitingReconfirm()).toEqual([]);
    await expect(off.reconfirm(teamId, B)).rejects.toMatchObject({ code: SIGNED_ROSTERS_OFF });
    expect(reconfirmCalls(w)).toEqual([]);
  });
});

describe("a member who left and is invited again (security review 2026-12-23)", () => {
  /**
   * B was on the team, left, and is invited again; A opened the confirmation and B started the check. `unseen`: a list
   * was made while B was still on the team that B's device never saw. `rewind` puts the server back to before B left.
   */
  async function returning(unseen = false) {
    const { w, a, b, teamId } = await setup();
    const begin = async () => ({ admin: await a.confirm(teamId, B), member: await b.checkWithAdmin(teamId) });
    const first = await begin();
    expect(await first.member.submit(readOut(first.member, first.admin))).toBe(true);
    expect(await first.admin.submit(readOut(first.admin, first.member))).toBe(true);
    await first.admin.commit();
    await b.sync();
    if (unseen) await a.setRole(teamId, B, "admin");
    const t = w.server.team(teamId);
    const old = { name: t.nameEnc, row: { ...t.members.get(B)! }, lists: t.rosters.length };
    await b.leave(teamId);
    await a.sync();
    await a.confirmDepartures(teamId, await a.departuresToConfirm(teamId));
    await a.invite(teamId, EMAIL[B]!);
    await b.acceptInvite((await b.invites())[0]!.id);
    await b.sync();
    const again = await begin();
    const rewind = () => {
      t.rosters = t.rosters.slice(0, old.lists);
      t.rosterSeq = old.lists;
      t.rosterEnc = t.rosters.at(-1)!.rosterEnc;
      t.members.set(B, old.row);
      t.nameEnc = old.name;
      t.space.keyVersion = 1;
    };
    const finish = async () => {
      expect(await again.member.submit(readOut(again.member, again.admin))).toBe(true);
      expect(await again.admin.submit(readOut(again.admin, again.member))).toBe(true);
      await again.admin.commit();
    };
    const state = () => b.realTeams().find((x) => x.id === teamId)?.trustState;
    return { w, a, b, teamId, again, rewind, finish, state };
  }

  it("is on the team on a second device whose own check the first one overtook", async () => {
    const { w, a, b, teamId, again, finish } = await returning();
    const other = await open(w, B);
    await other.sync();
    const late = await other.checkWithAdmin(teamId);
    await finish();
    await b.sync();
    await other.sync();
    await expect(late.submit(readOut(late, again.admin))).rejects.toMatchObject({ code: CHECK_OVERTAKEN });
    await other.sync();
    expect(other.team(teamId)).toMatchObject({ trustState: "trusted", keyVersion: 2 });
    // Also once the lists went on.
    await a.setRole(teamId, B, "admin");
    await other.sync();
    expect(other.team(teamId)?.trustState).toBe("trusted");
  });

  it("isn't put back when the server calls them a confirmed member during the check", async () => {
    const { b, again, rewind, state } = await returning();
    rewind();
    await b.sync();
    expect(await again.member.submit(readOut(again.member, again.admin))).toBe(true);
    await b.sync();
    expect(state()).not.toBe("trusted");
  });

  it("isn't put back by a list from before they left that their device never saw", async () => {
    const { b, rewind, finish, state } = await returning(true);
    await finish();
    rewind();
    await b.sync();
    expect(state()).not.toBe("trusted");
  });

  it.each([false, true])("isn't put back by checking again on an old list (one never seen: %s)", async (unseen) => {
    const { b, teamId, rewind, finish, state } = await returning(unseen);
    await finish();
    rewind();
    await b.sync();
    await expect(b.checkWithAdmin(teamId)).rejects.toMatchObject({ code: ROSTER_INVALID });
    expect(state()).not.toBe("trusted");
  });

  it("isn't put back on the team as it was before they left", async () => {
    const { w, a, b, teamId } = await setup();
    const confirm = async () => {
      const admin = await a.confirm(teamId, B);
      const member = await b.checkWithAdmin(teamId);
      expect(await member.submit(readOut(member, admin))).toBe(true);
      expect(await admin.submit(readOut(admin, member))).toBe(true);
      await admin.commit();
    };
    await confirm();
    await b.sync();
    const t = w.server.team(teamId);
    const old = { name: t.nameEnc, row: { ...t.members.get(B)! }, lists: t.rosters.length };
    await b.leave(teamId);
    await a.sync();
    await a.confirmDepartures(teamId, await a.departuresToConfirm(teamId));
    expect(t.space.keyVersion).toBe(2);
    await a.invite(teamId, EMAIL[B]!);
    await b.acceptInvite((await b.invites())[0]!.id);
    await b.sync();
    await confirm();
    const now = { name: t.nameEnc, row: { ...t.members.get(B)! }, rosters: [...t.rosters], seq: t.rosterSeq, enc: t.rosterEnc };
    // The server shows B the lists and the key from before they left.
    t.rosters = now.rosters.slice(0, old.lists);
    t.rosterSeq = old.lists;
    t.rosterEnc = t.rosters.at(-1)!.rosterEnc;
    t.members.set(B, old.row);
    t.nameEnc = old.name;
    t.space.keyVersion = 1;
    await b.sync();
    expect(b.realTeams().find((x) => x.id === teamId)?.trustState).not.toBe("trusted");
    // The real ones open it as usual.
    t.rosters = now.rosters;
    t.rosterSeq = now.seq;
    t.rosterEnc = now.enc;
    t.members.set(B, now.row);
    t.nameEnc = now.name;
    t.space.keyVersion = 2;
    await b.sync();
    expect(b.realTeams().find((x) => x.id === teamId)).toMatchObject({ trustState: "trusted", keyVersion: 2 });
  });
});

describe("security review 2026-12-23, third round", () => {
  const floorOf = (acct: VaultAccount, teamId: string) => lists(acct).teamListFloor(teamId);

  /** `team()`, and B's phone next to the laptop `b`. */
  async function withPhone() {
    const x = await team();
    const phone = await openR(x.w, B);
    await phone.sync();
    return { ...x, phone };
  }
  const passed = async (one: CheckSession, other: CheckSession) => expect(await one.submitQr(other.qr)).toBe(true);

  /** A removes B and invites them again; B accepts on `on`. */
  async function reinvited(x: { a: VaultAccount; teamId: string }, on: VaultAccount) {
    await x.a.remove(x.teamId, B);
    await x.a.invite(x.teamId, EMAIL[B]!);
    await on.acceptInvite((await on.invites())[0]!.id);
    await on.sync();
  }

  it("a check finished on a second device keeps the list the first one verified", async () => {
    const x = await withPhone();
    await reinvited(x, x.b);
    await x.phone.sync();
    const admin = await x.a.confirm(x.teamId, B);
    const onPhone = await x.phone.checkWithAdmin(x.teamId);
    const onLaptop = await x.b.checkWithAdmin(x.teamId);
    await passed(onLaptop, admin);
    await passed(admin, onLaptop);
    await admin.commit();
    await x.b.sync();
    if (x.b.rejoinedTeams().length > 0) await x.b.acknowledgeTeam(x.teamId);
    expect(x.b.team(x.teamId)?.trustState).toBe("trusted");
    await x.phone.sync();
    await expect(onPhone.submitQr(admin.qr)).rejects.toMatchObject({ code: CHECK_OVERTAKEN });
    await x.phone.sync();
    if (x.phone.rejoinedTeams().length > 0) await x.phone.acknowledgeTeam(x.teamId);
    await x.b.sync();
    for (const v of [x.b, x.phone]) expect(v.team(x.teamId)?.trustState).toBe("trusted");
  });

  it("also when that device already knew of the first one's check", async () => {
    const x = await withPhone();
    await reinvited(x, x.b);
    const admin = await x.a.confirm(x.teamId, B);
    const onLaptop = await x.b.checkWithAdmin(x.teamId);
    await passed(onLaptop, admin);
    await x.phone.sync();
    const onPhone = await x.phone.checkWithAdmin(x.teamId);
    await passed(admin, onLaptop);
    await admin.commit();
    await x.b.sync();
    if (x.b.rejoinedTeams().length > 0) await x.b.acknowledgeTeam(x.teamId);
    await x.phone.sync();
    await expect(onPhone.submitQr(admin.qr)).rejects.toMatchObject({ code: CHECK_OVERTAKEN });
    await x.phone.sync();
    if (x.phone.rejoinedTeams().length > 0) await x.phone.acknowledgeTeam(x.teamId);
    await x.b.sync();
    for (const v of [x.b, x.phone]) expect(v.team(x.teamId)?.trustState).toBe("trusted");
  });

  it("a check made while the clock was ahead doesn't lower the floor of a new one", async () => {
    const x = await team();
    // The first check, as a device with its clock an hour ahead wrote it.
    const t = lists(x.b).entry(x.teamId)!.trust!;
    lists(x.b).setTrust(x.teamId, { ...t, at: new Date(Date.now() + 3_600_000).toISOString() });
    await x.b.sync();
    await reinvited(x, x.b);
    const admin = await x.a.confirm(x.teamId, B);
    const mine = await x.b.checkWithAdmin(x.teamId);
    await passed(mine, admin);
    expect(floorOf(x.b, x.teamId)).toBeGreaterThanOrEqual(2);
    expect(lists(x.b).entry(x.teamId)!.trust!.s).toBeUndefined();
  });

  it("confirming someone the list already holds by then is refused", async () => {
    const x = await team();
    const other = await openR(x.w, A);
    await other.sync();
    // A's other device takes B off and has them invited again; this one starts from the list without them.
    await other.remove(x.teamId, B);
    await x.a.sync();
    await x.a.invite(x.teamId, EMAIL[B]!);
    await x.b.acceptInvite((await x.b.invites())[0]!.id);
    const late = await x.a.confirm(x.teamId, B);
    const first = await other.confirm(x.teamId, B);
    const mine = await x.b.checkWithAdmin(x.teamId);
    for (const c of [late, first]) await passed(c, mine);
    await first.commit();
    // They leave again right after, and are invited once more: the list still has them.
    await x.b.sync();
    await x.b.leave(x.teamId);
    await other.invite(x.teamId, EMAIL[B]!);
    await x.b.acceptInvite((await x.b.invites())[0]!.id);
    await x.a.sync();
    await expect(late.commit()).rejects.toMatchObject({ code: DEPARTURE_UNCONFIRMED });
  });

  it("a confirmation whose answer was lost is done when tried again", async () => {
    const { w, a, b, teamId } = await setup();
    const api = (a as unknown as { api: AccountApi }).api;
    const real = api.confirmMember.bind(api);
    let lost = false;
    api.confirmMember = async (...args) => {
      const r = await real(...args);
      if (lost) return r;
      lost = true;
      throw new ApiError("network", "offline");
    };
    const check = await a.confirm(teamId, B);
    const mine = await b.checkWithAdmin(teamId);
    await passed(mine, check);
    await passed(check, mine);
    await expect(check.commit()).rejects.toMatchObject({ code: "network" });
    await check.commit();
    expect(w.server.team(teamId).members.get(B)!.status).toBe("confirmed");
    expect(w.server.team(teamId).rosterSeq).toBe(2);
  });

  it("a second check with an admin whose first one never opened the team says so", async () => {
    const { a, b, teamId } = await setup();
    const check = await a.confirm(teamId, B);
    const mine = await b.checkWithAdmin(teamId);
    expect(mine.warning).toBeNull();
    await passed(mine, check);
    expect((await b.checkWithAdmin(teamId)).warning).toBe("never_opened");
  });

  it("lists that keep failing with a broken connection are told, while the server answers the rest", async () => {
    const { w, b, storageB, teamId } = await team();
    b.close();
    // Every list is asked for at the unlock too: a server that lets only that request break off.
    const api: AccountApi = { ...w.server.client(B), teamRosters: async () => { throw new ApiError("network", "reset"); } };
    const again = await open(w, B, storageB, true, api);
    // Once is chance, and so is being offline: nothing is said.
    await again.sync();
    expect(again.team(teamId)?.lastError?.code).not.toBe("roster_untrusted");
    await again.sync();
    expect(again.team(teamId)?.lastError?.code).toBe("roster_untrusted");
  });

  it("an unfinished removal another admin finished doesn't remove someone they let in again", async () => {
    const x = await team();
    const other = await openR(x.w, A);
    await other.sync();
    // This device's removal of B stops halfway.
    const api = (x.a as unknown as { api: AccountApi }).api;
    const rotate = api.rotateTeam;
    api.rotateTeam = async () => { throw new ApiError("internal", "x", 500); };
    await expect(x.a.remove(x.teamId, B)).rejects.toBeDefined();
    api.rotateTeam = rotate;
    await other.sync();
    await other.remove(x.teamId, B);
    await other.invite(x.teamId, EMAIL[B]!);
    await x.b.acceptInvite((await x.b.invites())[0]!.id);
    await x.b.sync();
    const check = await other.confirm(x.teamId, B);
    const mine = await x.b.checkWithAdmin(x.teamId);
    await passed(mine, check);
    await passed(check, mine);
    await check.commit();
    await x.a.sync();
    await x.a.sync();
    expect(x.w.server.team(x.teamId).members.get(B)?.status).toBe("confirmed");
    // Told, not decided: this admin did remove them.
    expect(x.a.team(x.teamId)?.removedBack).toEqual([B]);
  });

  describe("whose removal is done (security review 2026-12-23, fourth round)", () => {
    const apiOf = (v: VaultAccount) => (v as unknown as { api: AccountApi }).api;
    const status = (x: Awaited<ReturnType<typeof team>>) => x.w.server.team(x.teamId).members.get(B)?.status;
    /** This device's removal of B stops halfway. */
    async function halfway(x: Awaited<ReturnType<typeof team>>) {
      const rotate = apiOf(x.a).rotateTeam;
      apiOf(x.a).rotateTeam = async () => { throw new ApiError("internal", "x", 500); };
      await expect(x.a.remove(x.teamId, B)).rejects.toBeDefined();
      apiOf(x.a).rotateTeam = rotate;
    }
    /** `other` removes B, invites them again and checks with them. */
    async function backIn(x: Awaited<ReturnType<typeof team>>, other: VaultAccount) {
      await other.sync();
      await other.remove(x.teamId, B);
      await other.invite(x.teamId, EMAIL[B]!);
      await x.b.acceptInvite((await x.b.invites())[0]!.id);
      await x.b.sync();
      const check = await other.confirm(x.teamId, B);
      const mine = await x.b.checkWithAdmin(x.teamId);
      await passed(mine, check);
      await passed(check, mine);
      await check.commit();
      await other.sync();
    }
    /** The server quietly gives B access back and says no key change is owed. */
    function quietlyBack(x: Awaited<ReturnType<typeof team>>) {
      const t = x.w.server.team(x.teamId) as unknown as { rotationPending: boolean };
      delete (x.w.server.team(x.teamId).members.get(B) as unknown as { suspended?: unknown }).suspended;
      t.rotationPending = false;
    }

    it.each([false, true])("L3: someone let in again stays, after a restart (lists out of reach at the unlock: %s)", async (offline) => {
      const x = await team();
      const other = await openR(x.w, A);
      await other.sync();
      await halfway(x);
      x.a.close();
      await backIn(x, other);
      const real = x.w.server.client(A);
      let out = offline;
      const api: AccountApi = { ...real, teamRosters: async (...q) => { if (out) throw new ApiError("network", "offline"); return real.teamRosters(...q); } };
      const again = await open(x.w, A, x.storageA, true, api);
      out = false;
      for (let i = 0; i < 3; i++) await again.sync();
      expect(status(x)).toBe("confirmed");
      // The admin decides: this device can't show that they were removed in between.
      expect(again.team(x.teamId)?.removedBack).toEqual([B]);
    });

    it("L2: an earlier departure in the same session doesn't count for a new removal", async () => {
      const x = await team();
      const other = await openR(x.w, A);
      await backIn(x, other);
      await x.a.sync();
      await halfway(x);
      quietlyBack(x);
      for (let i = 0; i < 2; i++) await x.a.sync();
      expect(status(x)).toBeUndefined();
    });

    it("an unfinished removal is still finished after a restart", async () => {
      const x = await team();
      await halfway(x);
      quietlyBack(x);
      x.a.close();
      const again = await openR(x.w, A, x.storageA);
      for (let i = 0; i < 2; i++) await again.sync();
      expect(status(x)).toBeUndefined();
    });

    it("and after lists without a key change that another device took first", async () => {
      const x = await team();
      await x.a.setRole(x.teamId, B, "admin");
      const other = await openR(x.w, A);
      await other.sync();
      await halfway(x);
      quietlyBack(x);
      x.a.close();
      await other.sync();
      await other.setRole(x.teamId, B, "member");
      await other.sync();
      const again = await openR(x.w, A, x.storageA);
      for (let i = 0; i < 2; i++) await again.sync();
      expect(status(x)).toBeUndefined();
    });
  });

  it.each([true, false])("L6: a re-invited member isn't put back on the old key by a check on a second device (space list during the check: %s)", async (during) => {
    const { w, a, b, teamId } = await setup();
    const phone = await openR(w, B);
    await phone.sync();
    const c1 = await a.confirm(teamId, B);
    const m1 = await b.checkWithAdmin(teamId);
    await passed(m1, c1);
    await passed(c1, m1);
    await c1.commit();
    await b.sync();
    const t = w.server.team(teamId);
    const old = { row: { ...t.members.get(B)! }, lists: t.rosters.length, name: t.nameEnc };
    await a.remove(teamId, B);
    await a.invite(teamId, EMAIL[B]!);
    if (!during) await phone.sync();
    await phone.acceptInvite((await phone.invites())[0]!.id);
    const c2 = await a.confirm(teamId, B);
    const m2 = await phone.checkWithAdmin(teamId);
    if (during) {
      await phone.sync();
      const kept = lists(phone).entry(teamId)?.trust;
      await expect(m2.submitQr(c2.qr)).rejects.toMatchObject({ code: CHECK_OVERTAKEN });
      expect(lists(phone).entry(teamId)?.trust).toEqual(kept);
      // Started again, it works.
      const m3 = await phone.checkWithAdmin(teamId);
      await passed(m3, c2);
    } else await passed(m2, c2);
    await passed(c2, m2);
    await c2.commit();
    const now = { row: t.members.get(B)!, rosters: t.rosters, seq: t.rosterSeq, enc: t.rosterEnc, name: t.nameEnc, v: t.space.keyVersion };
    // The server shows the phone the team as it was before the removal.
    t.rosters = t.rosters.slice(0, old.lists);
    t.rosterSeq = old.lists;
    t.rosterEnc = t.rosters.at(-1)!.rosterEnc;
    t.members.set(B, old.row);
    t.nameEnc = old.name;
    t.space.keyVersion = 1;
    await phone.sync();
    if (phone.rejoinedTeams().length > 0) await phone.acknowledgeTeam(teamId);
    await phone.sync();
    expect(phone.team(teamId)?.trustState).not.toBe("trusted");
    t.rosters = now.rosters;
    t.rosterSeq = now.seq;
    t.rosterEnc = now.enc;
    t.members.set(B, now.row);
    t.nameEnc = now.name;
    t.space.keyVersion = now.v;
    await phone.sync();
    expect(phone.team(teamId)).toMatchObject({ trustState: "trusted", keyVersion: 2 });
  });

  describe("L6: the check says how new the team's list is", () => {
    /** B was on the team, was removed and is invited again; the phone never hears of it (its space list is held back). */
    async function again() {
      const { w, a, b, teamId } = await setup();
      const phone = await openR(w, B);
      await phone.sync();
      const c1 = await a.confirm(teamId, B);
      const m1 = await b.checkWithAdmin(teamId);
      await passed(m1, c1);
      await passed(c1, m1);
      await c1.commit();
      await b.sync();
      const t = w.server.team(teamId);
      const old = { row: { ...t.members.get(B)! }, lists: t.rosters.length, name: t.nameEnc };
      await a.remove(teamId, B);
      await a.invite(teamId, EMAIL[B]!);
      const real = SpaceListSync.prototype.receive;
      const held = vi.spyOn(SpaceListSync.prototype, "receive").mockImplementation(function (this: SpaceListSync, ...args) {
        return this === lists(phone) ? Promise.resolve() : real.apply(this, args);
      });
      onTestFinished(() => void held.mockRestore());
      await phone.acceptInvite((await phone.invites())[0]!.id);
      return { w, a, b, phone, teamId, t, old, deliver: () => held.mockRestore() };
    }

    it.each([true, false])("a re-invited member isn't put back on the old key, whenever the space list arrives (after the check: %s)", async (after) => {
      const { a, phone, teamId, t, old, deliver } = await again();
      const c2 = await a.confirm(teamId, B);
      const m2 = await phone.checkWithAdmin(teamId);
      await passed(m2, c2);
      await passed(c2, m2);
      await c2.commit();
      if (after) deliver();
      const now = { row: t.members.get(B)!, rosters: t.rosters, seq: t.rosterSeq, enc: t.rosterEnc, name: t.nameEnc, v: t.space.keyVersion };
      // The server shows the phone the team as it was before the removal.
      t.rosters = t.rosters.slice(0, old.lists);
      t.rosterSeq = old.lists;
      t.rosterEnc = t.rosters.at(-1)!.rosterEnc;
      t.members.set(B, old.row);
      t.nameEnc = old.name;
      t.space.keyVersion = 1;
      await phone.sync();
      if (phone.rejoinedTeams().length > 0) await phone.acknowledgeTeam(teamId);
      await phone.sync();
      expect(phone.team(teamId)?.trustState).not.toBe("trusted");
      expect(phone.team(teamId)?.vault ?? null).toBeNull();
      t.rosters = now.rosters;
      t.rosterSeq = now.seq;
      t.rosterEnc = now.enc;
      t.members.set(B, now.row);
      t.nameEnc = now.name;
      t.space.keyVersion = now.v;
      await phone.sync();
      expect(phone.team(teamId)).toMatchObject({ trustState: "trusted", keyVersion: 2 });
    });

    it("a member who finishes the check on two devices isn't locked out on either", async () => {
      const { a, b, phone, teamId, deliver } = await again();
      await b.sync();
      const c2 = await a.confirm(teamId, B);
      const onPhone = await phone.checkWithAdmin(teamId);
      const onLaptop = await b.checkWithAdmin(teamId);
      await passed(onLaptop, c2);
      await passed(c2, onLaptop);
      await c2.commit();
      await b.sync();
      await passed(onPhone, c2);
      deliver();
      for (let i = 0; i < 2; i++) {
        for (const v of [phone, b]) {
          await v.sync();
          // Added again after a removal: the user says they know the team, as before.
          if (v.rejoinedTeams().length > 0) await v.acknowledgeTeam(teamId);
        }
      }
      expect(phone.team(teamId)).toMatchObject({ trustState: "trusted", keyVersion: 2 });
      expect(b.team(teamId)).toMatchObject({ trustState: "trusted", keyVersion: 2 });
    });

    it("a server that names an older list to the member gets digits that never match", async () => {
      const { w, a, phone, teamId } = await again();
      const c2 = await a.confirm(teamId, B);
      const t = w.server.team(teamId);
      const seq = t.confirmingLists.get(B)!;
      expect(seq).toBe(t.rosterSeq);
      t.confirmingLists.set(B, seq - 1);
      const m2 = await phone.checkWithAdmin(teamId);
      expect(await m2.submit(readOut(m2, c2))).toBe(false);
      expect(await m2.submitQr(c2.qr)).toBe(false);
    });

    it("a server that names no list to the member gets no check at all (security review 2026-12-24, fifth round)", async () => {
      const { w, a, phone, teamId } = await again();
      await a.confirm(teamId, B);
      w.server.team(teamId).confirmingLists.delete(B);
      await expect(phone.checkWithAdmin(teamId)).rejects.toMatchObject({ code: ADMIN_CANT_CHECK });
    });

    it("an admin's app doesn't fall back when the server doesn't pass the list on", async () => {
      const { w, a, teamId } = await again();
      w.server.passesListOn = false;
      await expect(a.confirm(teamId, B)).rejects.toMatchObject({ code: SERVER_OUTDATED });
    });
  });

  describe("a second entry for one person under another spelling of their id", () => {
    /** The next list as admin B signs it, with B a second time in capitals. */
    async function doubled() {
      const x = await team();
      await x.a.setRole(x.teamId, B, "admin");
      const t = x.w.server.team(x.teamId);
      const key = await serverKey(x.w, x.teamId, A, 1);
      const ref = { teamId: x.teamId, keyVersion: 1 };
      const cur = (await decryptAnyRoster(key, ref, t.rosters.at(-1)!.rosterEnc)) as SignedRoster;
      const dto = x.w.server.user(B).keys!;
      const keys = await openSignKeys(x.w.keys[B]!, { signPublicKey: dto.signPublicKey!, signPrivateKeyEnc: dto.signPrivateKeyEnc! });
      const pub = fromB64url(dto.publicKey);
      const twice: RosterMember = { userId: B.toUpperCase(), publicKey: dto.publicKey, signPublicKey: toB64url(keys.publicKey), keySig: signEncryptionKey(keys, B.toUpperCase(), pub), role: "admin" };
      const sign = async (from: SignedRoster, members: RosterMember[], signer: string) =>
        signRoster({ teamId: x.teamId, seq: from.body.seq + 1, keyVersion: 1, prevHash: await rosterHash(from), members, signer }, key, keys);
      return { ...x, key, ref, cur, sign, list: await sign(cur, [...cur.body.members, twice], B) };
    }

    it("isn't taken", async () => {
      const { cur, list, key } = await doubled();
      expect(await verifyRosterStep(cur, list, key)).toEqual({ ok: false, reason: "members" });
    });

    it("in a list trusted before, can't sign one, and goes with the next list", async () => {
      const { a, list, key, ref, sign } = await doubled();
      const byTwice = await sign(list, list.body.members.filter((m) => m.userId === B), B.toUpperCase());
      expect(await verifyRosterStep(list, byTwice, key)).toEqual({ ok: false, reason: "not_admin" });
      const keys = (a as unknown as { signKeys(): SignKeys }).signKeys();
      const next = await nextRoster(list, list.body.members, { userId: A, keys }, key, ref);
      expect(next.body.members.map((m) => m.userId)).toEqual([A, B]);
    });

    it("L4: is refused when it is new, instead of left out", async () => {
      const { a, cur, list, key, ref } = await doubled();
      const keys = (a as unknown as { signKeys(): SignKeys }).signKeys();
      await expect(nextRoster(cur, list.body.members, { userId: A, keys }, key, ref)).rejects.toMatchObject({ code: ROSTER_INVALID });
    });

    it("L4: someone the server names in capitals gets no check and no key", async () => {
      const { w, a, teamId } = await setup();
      const dto = w.server.user(B).keys!;
      const keys = await openSignKeys(w.keys[B]!, { signPublicKey: dto.signPublicKey!, signPrivateKeyEnc: dto.signPrivateKeyEnc! });
      const api = (a as unknown as { api: AccountApi }).api;
      const real = api.memberPublicKey.bind(api);
      api.memberPublicKey = async (t, u) => ({
        ...(await real(t, u.toLowerCase())),
        keySig: signEncryptionKey(keys, u, fromB64url(dto.publicKey)),
      });
      await expect(a.confirm(teamId, B.toUpperCase())).rejects.toMatchObject({ code: ROSTER_INVALID });
    });

    it("L5: in the list before, doesn't keep a new member out", async () => {
      const { w, a, list, key, ref } = await doubled();
      const C = "0190a0a0-0000-7000-8000-0000000000c3";
      w.server.addUser(C, "c@example.com");
      w.keys[C] = generateKey();
      await openR(w, C);
      const dto = w.server.user(C).keys!;
      const c = { userId: C, publicKey: dto.publicKey, signPublicKey: dto.signPublicKey!, keySig: dto.keySig! };
      const keys = (a as unknown as { signKeys(): SignKeys }).signKeys();
      const add = await nextRoster(list, [...list.body.members, { ...c, role: "member" }], { userId: A, keys }, key, ref);
      const opts = { checkedAdmin: { userId: A, signPublicKey: keys.publicKey }, me: c, mustAddMe: true };
      expect(await verifyStartingList(add, list, key, opts)).toEqual({ ok: true });
      // Out of order is still refused.
      const mixed = { ...list, body: { ...list.body, members: [...list.body.members].reverse() } };
      expect(await verifyStartingList(add, mixed, key, opts)).toEqual({ ok: false, reason: "members" });
    });

    it("L5: goes with the admin's own hand-over, which their other device takes; anything else is still refused", async () => {
      const { w, a, list, key, ref } = await doubled();
      const oldKeys = (a as unknown as { signKeys(): SignKeys }).signKeys();
      const { keys: newKeys } = await createSignKeys(w.keys[A]!);
      const pub = w.server.user(A).keys!.publicKey;
      const mine = { userId: A, publicKey: pub, signPublicKey: toB64url(newKeys.publicKey), keySig: signEncryptionKey(newKeys, A, fromB64url(pub)) };
      const trust = { a: A, k: await signKeyHash(oldKeys.publicKey), s: list.body.seq, h: await rosterHash(list), at: "2026-01-01T00:00:00.000Z" };
      const take = async (members: RosterMember[]) => {
        const next = await nextRoster(list, members, { userId: A, keys: oldKeys }, key, ref);
        const enc = async (l: SignedRoster) => ({ seq: l.body.seq, keyVersion: 1, rosterEnc: await encryptSignedRoster(key, ref, l) });
        const rt = new RosterTrust(ref.teamId, mine, () => new Set([toB64url(oldKeys.publicKey)]));
        return rt.adopt([await enc(list), await enc(next)], async () => key, trust, () => true);
      };
      const moved = list.body.members.map((m) => (m.userId === A ? { ...m, ...mine } : m));
      expect((await take(moved)).state).toBe("trusted");
      expect((await take(moved.filter((m) => m.userId !== B))).state).toBe("broken");
      expect((await take(moved.map((m) => (m.userId === B ? { ...m, role: "member" as const } : m)))).state).toBe("broken");
    });

    it("L5: an admin who is only one by such an entry doesn't count as another who can sign", async () => {
      const { a, list, cur, sign } = await doubled();
      const only = (l: SignedRoster) => (a as unknown as { onlyAdminWhoCanSign(l: SignedRoster): Promise<boolean> }).onlyAdminWhoCanSign(l);
      expect(await only(cur)).toBe(false);
      const demoted = await sign(list, list.body.members.map((m) => (m.userId === B ? { ...m, role: "member" as const } : m)), A);
      expect(await only(demoted)).toBe(true);
    });

    it("L5: one under this user's own id isn't taken for their entry", async () => {
      const { a, teamId, list } = await doubled();
      const other = list.body.members.find((m) => m.userId === B)!;
      const planted = { ...list, body: { ...list.body, members: [{ ...other, userId: A.toUpperCase() }, ...list.body.members] } };
      const space = (a as unknown as { spaces: Map<string, TeamSpace> }).spaces.get(teamId) as unknown as {
        checkOwnEntry(sc: unknown, now: SignedRoster, at: string): boolean;
      };
      const me = list.body.members.find((m) => m.userId === A)!;
      expect(space.checkOwnEntry({ me: { userId: A, publicKey: me.publicKey, signPublicKey: me.signPublicKey } }, planted, "x")).toBe(true);
    });
  });
});
