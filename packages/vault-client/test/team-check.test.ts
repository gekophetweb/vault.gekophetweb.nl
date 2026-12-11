import { describe, expect, it } from "vitest";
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
  type CheckSession,
} from "../src/index.js";
import { startCheck } from "../src/team-check.js";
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
): Promise<VaultAccount> {
  return VaultAccount.open({
    signedRosters,
    api: w.server.client(userId),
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

/** A creates a team with a signed `seq 1`; B accepts an invite to it (still `accepted`). */
async function setup(): Promise<Setup> {
  const w = world();
  const a = await open(w, A);
  const storageB = new MemoryStorage();
  const b = await open(w, B, storageB);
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
const readOut = (asker: CheckSession, reader: CheckSession): [string, string] => [
  reader.groups[asker.ask[0]]!,
  reader.groups[asker.ask[1]]!,
];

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
  it("shows the whole safety number of the pair, asks for two groups, and a failed submit asks for new ones", async () => {
    const mine = (await createSignKeys(generateKey())).keys.publicKey;
    const theirs = (await createSignKeys(generateKey())).keys.publicKey;
    const picks = [0.0, 0.0, 0.5, 0.5, 0.99, 0.99];
    let passed = 0;
    const s = await startCheck(
      mine,
      theirs,
      async () => void passed++,
      () => picks.shift()!,
    );
    const number = await safetyNumber(theirs, mine);
    expect(s.groups).toEqual(number);
    expect(s.ask).toEqual([0, 1]);
    expect(await s.submit([number[0]!, number[2]!])).toBe(false);
    expect(s.ask).toEqual([6, 5]);
    expect(await s.submitQr("vault-safety:1:" + "0".repeat(60))).toBe(false);
    expect(s.ask).toEqual([11, 10]);
    expect(passed).toBe(0);
    expect(await s.submit([number[11]!, ` ${number[10]!} `])).toBe(true);
    expect(passed).toBe(1);
  });

  it("a pass whose onPass throws is not a pass", async () => {
    const mine = (await createSignKeys(generateKey())).keys.publicKey;
    const theirs = (await createSignKeys(generateKey())).keys.publicKey;
    const s = await startCheck(mine, theirs, async () => {
      throw new VaultLockedError();
    });
    await expect(s.submitQr(s.qr)).rejects.toBeInstanceOf(VaultLockedError);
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
    for (let i = 0; i < 6; i++) {
      asks.add(check.ask.join(","));
      const [x, y] = readOut(check, member);
      // One digit off in the second group.
      const wrong = String((Number(y[0]) + 1) % 10) + y.slice(1);
      expect(await check.submit([x, wrong])).toBe(false);
    }
    // A new pick each time (the same two of 12 groups six times in a row is ~1 in 10^12).
    expect(asks.size).toBeGreaterThan(1);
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

  it("commit on a team without a signed list: team_not_signed", async () => {
    const w = world();
    const a = await open(w, A);
    const b = await open(w, B);
    const teamId = await a.createTeam("Ops");
    await a.invite(teamId, EMAIL[B]!);
    await b.acceptInvite((await b.invites())[0]!.id);
    const check = await a.confirm(teamId, B);
    const member = await b.checkWithAdmin(teamId);
    expect(await check.submit(readOut(check, member))).toBe(true);
    await expect(check.commit()).rejects.toMatchObject({ code: TEAM_NOT_SIGNED });
    expect(w.server.team(teamId).members.get(B)!.status).toBe("accepted");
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
