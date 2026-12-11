import { describe, expect, it } from "vitest";
import { ApiError } from "@vault/api-client";
import {
  createSignKeys,
  decryptAnyRoster,
  decryptSpaceList,
  encryptSignedRoster,
  fromB64url,
  generateKey,
  openTeamKey,
  openUserKeys,
  safetyNumber,
  signEncryptionKey,
  signKeyHash,
  signRoster,
  toB64url,
  verifyRosterStep,
  type SignKeys,
  type SignedRoster,
} from "@vault/core";
import {
  CHECK_REQUIRED,
  MEMBER_KEY_UNSIGNED,
  MemoryStorage,
  SIGNED_ROSTERS_OFF,
  TEAM_NOT_SIGNED,
  VaultAccount,
  VaultLockedError,
  type AccountApi,
  type CheckSession,
} from "../src/index.js";
import { CheckLevels, checkSession, startCheck } from "../src/team-check.js";
import { FakeServer } from "./fake-api.js";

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

/** What an admin's device will sign as `seq 1` (Task 10): the admin alone. Put on the fake server as the newest list. */
async function signFirstList(w: World, admin: VaultAccount, teamId: string): Promise<SignedRoster> {
  const key = await serverKey(w, teamId, A, 1);
  const k = w.server.user(A).keys!;
  const list = await signRoster(
    {
      teamId,
      seq: 1,
      keyVersion: 1,
      prevHash: null,
      members: [
        {
          userId: A,
          publicKey: k.publicKey,
          signPublicKey: k.signPublicKey!,
          keySig: k.keySig!,
          role: "admin",
        },
      ],
      signer: A,
    },
    key,
    admin.signKeys(),
  );
  const rosterEnc = await encryptSignedRoster(key, { teamId, keyVersion: 1 }, list);
  const t = w.server.team(teamId);
  t.rosters.push({ seq: 1, keyVersion: 1, rosterEnc });
  t.rosterSeq = 1;
  t.rosterEnc = rosterEnc;
  return list;
}

type Setup = {
  w: World;
  a: VaultAccount;
  b: VaultAccount;
  storageB: MemoryStorage;
  teamId: string;
  first: SignedRoster;
};

/** A creates a team with a signed `seq 1`; B accepts an invite to it (still `accepted`). `apiB` wraps B's api. */
async function setup(apiB: (api: AccountApi) => AccountApi = (api) => api): Promise<Setup> {
  const w = world();
  const a = await open(w, A);
  const storageB = new MemoryStorage();
  const b = await open(w, B, storageB, true, apiB(w.server.client(B)));
  const teamId = await a.createTeam("Ops");
  const first = await signFirstList(w, a, teamId);
  await a.invite(teamId, EMAIL[B]!);
  const [invite] = await b.invites();
  await b.acceptInvite(invite!.id);
  // B's space list is on the server (with the team, known, no trust), so what a check writes goes up.
  await b.sync();
  return { w, a, b, storageB, teamId, first };
}

/** What the other person reads out: the groups `asker` asks for, from the number `reader` shows. */
const readOut = (asker: CheckSession, reader: CheckSession): string[] =>
  asker.ask.map((i) => reader.groups[i]!);

/** `readOut` with one digit off in the last group. */
const misread = (asker: CheckSession, reader: CheckSession): string[] => {
  const out = readOut(asker, reader);
  const last = out[out.length - 1]!;
  out[out.length - 1] = String((Number(last[0]) + 1) % 10) + last.slice(1);
  return out;
};

const ALL = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];

const trustOf = (s: MemoryStorage, userId: string, teamId: string) =>
  s.teamsSnapshot(userId)?.spaceList?.entries[teamId]?.trust;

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
    mine: (await createSignKeys(generateKey())).keys.publicKey,
    theirs: (await createSignKeys(generateKey())).keys.publicKey,
  });

  it("shows the whole safety number of the pair; a miss asks 4 groups, another all 12; the QR passes at any level", async () => {
    const { mine, theirs } = await pair();
    let passed = 0;
    const s = await startCheck(mine, theirs, async () => void passed++, new CheckLevels().for("t", "u"), () => 0);
    const number = await safetyNumber(theirs, mine);
    expect(s.groups).toEqual(number);
    expect(s.ask).toEqual([0, 1]);
    expect(await s.submit([number[0]!, number[2]!])).toBe(false);
    expect(s.ask).toEqual([0, 1, 2, 3]);
    // Two groups right is not enough any more.
    expect(await s.submit([number[0]!, number[1]!])).toBe(false);
    expect(s.ask).toEqual(ALL);
    expect(await s.submit(number.slice(0, 11))).toBe(false);
    expect(s.ask).toEqual(ALL);
    expect(passed).toBe(0);
    expect(await s.submitQr(s.qr)).toBe(true);
    expect(passed).toBe(1);
  });

  it("the twelve groups typed pass, whitespace ignored", async () => {
    const { mine, theirs } = await pair();
    const levels = new CheckLevels();
    const s = await startCheck(mine, theirs, async () => {}, levels.for("t", "u"));
    expect(await s.submitQr("vault-safety:1:" + "0".repeat(60))).toBe(false);
    expect(await s.submit(["0", "0", "0", "0"])).toBe(false);
    expect(s.ask).toEqual(ALL);
    expect(await s.submit(s.groups.map((g) => ` ${g.slice(0, 2)} ${g.slice(2)} `))).toBe(true);
    // A pass resets the pair's level.
    expect((await startCheck(mine, theirs, async () => {}, levels.for("t", "u"))).ask).toHaveLength(2);
  });

  it("levels are per pair", async () => {
    const { mine, theirs } = await pair();
    const levels = new CheckLevels();
    const s = await startCheck(mine, theirs, async () => {}, levels.for("t", "u"));
    expect(await s.submit(["0", "0"])).toBe(false);
    expect((await startCheck(mine, theirs, async () => {}, levels.for("t", "u"))).ask).toHaveLength(4);
    expect((await startCheck(mine, theirs, async () => {}, levels.for("t", "v"))).ask).toHaveLength(2);
    expect((await startCheck(mine, theirs, async () => {}, levels.for("t2", "u"))).ask).toHaveLength(2);
  });

  it("a session started before another one for the pair missed asks again at the new level", async () => {
    const { mine, theirs } = await pair();
    const levels = new CheckLevels();
    const old = await startCheck(mine, theirs, async () => {}, levels.for("t", "u"));
    const other = await startCheck(mine, theirs, async () => {}, levels.for("t", "u"));
    expect(await other.submit(["0", "0"])).toBe(false);
    // The right two groups on the older session: not enough at this level.
    expect(await old.submit(old.ask.map((i) => old.groups[i]!))).toBe(false);
    expect(old.ask).toHaveLength(4);
    expect(await old.submit(old.ask.map((i) => old.groups[i]!))).toBe(true);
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
    expect(s.ask).toEqual([0, 1]);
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
    await expect(s.submitQr(s.qr)).rejects.toBeInstanceOf(VaultLockedError);
    expect(s.ask).toHaveLength(2);
  });

  it("a forged key whose number matches the real one in exactly two groups never passes once escalated", async () => {
    const { mine, theirs } = await pair();
    const real = await safetyNumber(mine, theirs);
    // What a server that searched ~2^33 keys gets: the pair number matches the real one at 3 and 8 only.
    const forged = real.map((g, i) => (i === 3 || i === 8 ? g : String((Number(g) + 1) % 100000).padStart(5, "0")));
    const typedReal = (s: CheckSession) => s.ask.map((i) => real[i]!);

    // The threat with two groups: when 3 and 8 are the ones asked, the real digits pass.
    const picks = [0.26, 0.65];
    const lucky = checkSession(forged, async () => {}, new CheckLevels().for("t", "u"), () => picks.shift()!);
    expect(lucky.ask).toEqual([3, 8]);
    expect(await lucky.submit(typedReal(lucky))).toBe(true);

    // After one miss: four groups or more, never all inside {3, 8}.
    const s = checkSession(forged, async () => {}, new CheckLevels().for("t", "u"));
    expect(await s.submit(["0", "0"])).toBe(false);
    for (let i = 0; i < 300; i++) {
      expect(s.ask.length).toBeGreaterThanOrEqual(4);
      expect(await s.submit(typedReal(s))).toBe(false);
    }
    expect(await s.submitQr("vault-safety:1:" + real.join(""))).toBe(false);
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
    for (let i = 0; i < 3; i++) {
      asks.add(check.ask.join(","));
      expect(await check.submit(misread(check, member))).toBe(false);
    }
    // New picks each time: 2 groups, then 4, then all 12.
    expect(asks.size).toBe(3);
    expect(check.ask).toEqual(ALL);
    // The groups shown don't change: they are the pair's number.
    expect(check.groups).toEqual(member.groups);
  });

  it("the right groups on both sides: the member's account keeps the checked admin, and commit signs and seals seq+1", async () => {
    const { w, a, b, storageB, teamId, first } = await setup();
    const check = await a.confirm(teamId, B);
    const member = await b.checkWithAdmin(teamId);
    expect(check.groups).toHaveLength(12);
    expect(check.groups).toEqual(member.groups);
    expect(check.qr).toBe(member.qr);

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
  async function neverPasses(
    check: CheckSession & { commit(): Promise<void> },
    member: CheckSession,
  ): Promise<void> {
    expect(check.groups).not.toEqual(member.groups);
    for (let i = 0; i < 20; i++) {
      expect(await check.submit(readOut(check, member))).toBe(false);
      expect(await member.submit(readOut(member, check))).toBe(false);
    }
    expect(await check.submitQr(member.qr)).toBe(false);
    expect(await member.submitQr(check.qr)).toBe(false);
    await expect(check.commit()).rejects.toMatchObject({ code: CHECK_REQUIRED });
  }

  it("a server-swapped signing key for the member (admin's side): numbers differ, the other side's digits never pass", async () => {
    const { w, a, b, storageB, teamId } = await setup();
    const forged = await forgedSignKey(w, B);
    w.server.signKeyOverride.set(B, { signPublicKey: forged.signPublicKey, keySig: forged.keySig });
    const check = await a.confirm(teamId, B);
    const member = await b.checkWithAdmin(teamId);
    // The admin's number is the one the server's key makes, not the member's.
    expect(check.groups).toEqual(
      await safetyNumber(fromB64url(w.server.user(A).keys!.signPublicKey!), forged.keys.publicKey),
    );
    await neverPasses(check, member);
    expect(trustOf(storageB, B, teamId)).toBeUndefined();
    expect(w.server.team(teamId).members.get(B)!.status).toBe("accepted");
  });

  it("a server-swapped signing key for the admin (member's side): numbers differ, the other side's digits never pass", async () => {
    const { w, a, b, storageB, teamId } = await setup();
    const forged = await forgedSignKey(w, A);
    w.server.signKeyOverride.set(A, { signPublicKey: forged.signPublicKey });
    const check = await a.confirm(teamId, B);
    const member = await b.checkWithAdmin(teamId);
    expect(member.groups).toEqual(
      await safetyNumber(fromB64url(w.server.user(B).keys!.signPublicKey!), forged.keys.publicKey),
    );
    await neverPasses(check, member);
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
    const a = await open(w, A);
    const b = await open(w, B);
    const teamId = await a.createTeam("Ops");
    await a.invite(teamId, EMAIL[B]!);
    await b.acceptInvite((await b.invites())[0]!.id);
    await expect(a.confirm(teamId, B)).rejects.toMatchObject({ code: TEAM_NOT_SIGNED });
    expect(w.server.calls.filter((c) => c.startsWith(`${A} memberPublicKey`))).toEqual([]);
    expect(w.server.team(teamId).members.get(B)!.status).toBe("accepted");
  });

  it("commit reads the list again: one that stops being there in between still refuses (team_not_signed)", async () => {
    const { w, a, b, teamId } = await setup();
    const check = await a.confirm(teamId, B);
    const member = await b.checkWithAdmin(teamId);
    expect(await check.submit(readOut(check, member))).toBe(true);
    w.server.team(teamId).rosters.length = 0;
    await expect(check.commit()).rejects.toMatchObject({ code: TEAM_NOT_SIGNED });
    expect(w.server.team(teamId).members.get(B)!.status).toBe("accepted");
  });

  it("a miss asks 4 groups, another all 12; a new session for the same pair keeps the level; a pass resets it", async () => {
    const { a, b, teamId } = await setup();
    // The admin's side.
    const first = await a.confirm(teamId, B);
    const member = await b.checkWithAdmin(teamId);
    expect(first.ask).toHaveLength(2);
    expect(await first.submit(misread(first, member))).toBe(false);
    expect(first.ask).toHaveLength(4);
    const second = await a.confirm(teamId, B);
    expect(second.ask).toHaveLength(4);
    expect(await second.submit(misread(second, member))).toBe(false);
    expect(second.ask).toEqual(ALL);
    const third = await a.confirm(teamId, B);
    expect(third.ask).toEqual(ALL);
    expect(await third.submitQr(member.qr)).toBe(true);
    expect((await a.confirm(teamId, B)).ask).toHaveLength(2);

    // The member's side, the same way.
    expect(member.ask).toHaveLength(2);
    expect(await member.submit(misread(member, first))).toBe(false);
    expect(member.ask).toHaveLength(4);
    const again = await b.checkWithAdmin(teamId);
    expect(again.ask).toHaveLength(4);
    expect(await again.submit(readOut(again, first))).toBe(true);
    expect((await b.checkWithAdmin(teamId)).ask).toHaveLength(2);
  });

  it("the member's level is per team: a server naming another admin after a miss doesn't reset it", async () => {
    const { w, a, b, teamId } = await setup();
    const check = await a.confirm(teamId, B);
    const member = await b.checkWithAdmin(teamId);
    expect(await member.submit(misread(member, check))).toBe(false);
    expect(member.ask).toHaveLength(4);
    // Another account with a signing key; the server now names it as the confirming admin.
    const C = "0190a0a0-0000-7000-8000-0000000000c3";
    w.server.addUser(C, "c@example.com");
    w.keys[C] = generateKey();
    await open(w, C);
    w.server.team(teamId).confirmingAdmins.set(B, C);
    const next = await b.checkWithAdmin(teamId);
    expect(next.admin.userId).toBe(C);
    expect(next.ask).toHaveLength(4);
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
