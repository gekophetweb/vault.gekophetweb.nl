import { describe, expect, it } from "vitest";
import {
  createSignKeys, createUserKeys, decryptAnyRoster, encryptSignedRoster, generateKey, openSignKeys, openTeamKey, openUserKeys, rosterHash,
  signEncryptionKey, signRoster, type KdfParams, type SignedRoster,
} from "@vault/core";
import { LISTED_WITH_OTHER_KEYS, MemoryStorage, RECONFIRM_NEEDED, VaultAccount, rotateAccountKey, type CheckSession } from "../src/index.js";
import { FakeServer, autoVouchNewDevices } from "./fake-api.js";

/*
 * Security audit 2026-12-27, twelfth round, finding 14: an admin with a changed app puts keys of their own in another
 * member's entry of the signed list, and the server serves those keys for that member. Removed after that, they still got
 * every new team key under that member's name.
 */
autoVouchNewDevices(true);

const [A, B, E, F] = ["a1", "b2", "e5", "f6"].map((x) => `0190a0a0-0000-7000-8000-0000000000${x}`) as [string, string, string, string];
const EMAIL: Record<string, string> = { [A]: "a@example.com", [B]: "b@example.com", [E]: "e@example.com", [F]: "f@example.com" };
const FAST: KdfParams = { alg: "argon2id", memoryKiB: 1024, iterations: 1, parallelism: 1 };
const readOut = (asker: CheckSession, reader: CheckSession) => asker.ask.map((i) => reader.groups[i]!);

async function world() {
  const server = new FakeServer();
  const keys: Record<string, Uint8Array> = {};
  const acct: Record<string, VaultAccount> = {};
  const storage = new MemoryStorage();
  /** What the server answers A about the lists of the team. */
  const serve = { from: 0 };
  const open = (u: string, s = new MemoryStorage()) => {
    const api = server.client(u);
    const served = u !== A ? api : { ...api, teamRosters: async (t: string, since: number) => ({ rosters: (await api.teamRosters(t, since)).rosters.filter((r) => r.seq >= serve.from) }) };
    return VaultAccount.open({
      signedRosters: true, rotateSignKey: true, api: served, storage: s, userId: u, accountKey: keys[u]!, accountKeyVersion: server.user(u).accountKeyVersion,
      userKeys: server.user(u).keys ?? null,
    });
  };
  for (const u of [A, B, E, F]) {
    server.addUser(u, EMAIL[u]!);
    keys[u] = generateKey();
    acct[u] = await open(u, u === A ? storage : undefined);
  }
  const a = acct[A]!;
  const id = await a.createTeam("Ops");
  for (const u of [B, E, F]) {
    const m = acct[u]!;
    await a.invite(id, EMAIL[u]!);
    await m.acceptInvite((await m.invites()).find((i) => i.teamId === id)!.id);
    const check = await a.confirm(id, u);
    const mine = await m.checkWithAdmin(id);
    expect(await mine.submit(readOut(mine, check))).toBe(true);
    expect(await check.submit(readOut(check, mine))).toBe(true);
    await check.commit();
    await a.sync();
  }
  await a.setRole(id, B, "admin");
  await a.setRole(id, E, "admin");
  for (const u of [A, B, E, F]) await acct[u]!.sync();
  const t = server.team(id);

  /** `signer` signs the next list with keys of B's making in the entry of `whose` (`drop`: takes them out of the list). */
  const signAs = async (signer: { userId: string; sign?: Awaited<ReturnType<typeof createSignKeys>>["keys"] }, change: (m: SignedRoster["body"]["members"]) => SignedRoster["body"]["members"]) => {
    const ref = { teamId: id, keyVersion: 1 };
    const k1 = await openTeamKey(await openUserKeys(keys[B]!, server.user(B).keys!), t.members.get(B)!.wrappedTeamKey!, ref, B);
    const sign = signer.sign ?? (await openSignKeys(keys[B]!, server.user(B).keys as { signPublicKey: string; signPrivateKeyEnc: string }));
    const last = (await decryptAnyRoster(k1, ref, t.rosters.at(-1)!.rosterEnc)) as SignedRoster;
    const list = await signRoster({ teamId: id, seq: last.body.seq + 1, keyVersion: 1, prevHash: await rosterHash(last), members: change(last.body.members), signer: signer.userId }, k1, sign);
    const rosterEnc = await encryptSignedRoster(k1, ref, list);
    t.rosters.push({ seq: list.body.seq, keyVersion: 1, rosterEnc });
    t.rosterSeq = list.body.seq;
    t.rosterEnc = rosterEnc;
  };
  /** Keys made by B for `whose`, which the server serves for them. */
  const evil = async (whose: string) => {
    const sign = await createSignKeys(generateKey());
    const enc = await createUserKeys(generateKey());
    const entry = { publicKey: enc.upload.publicKey, signPublicKey: sign.upload.signPublicKey, keySig: signEncryptionKey(sign.keys, whose, enc.keys.publicKey) };
    server.memberKeyOverride.set(whose, entry.publicKey);
    server.signKeyOverride.set(whose, { signPublicKey: entry.signPublicKey, keySig: entry.keySig });
    return { entry, sign: sign.keys };
  };
  const swap = async (whose: string, by: Parameters<typeof signAs>[0] = { userId: B }) => {
    const e = await evil(whose);
    await signAs(by, (ms) => ms.map((m) => (m.userId === whose ? { ...m, ...e.entry } : m)));
    return e;
  };
  /** `u` changes their account key, for real. */
  const changeKey = async (u: string) => {
    const old = acct[u]!;
    const r = await rotateAccountKey({
      api: server.client(u), userId: u, email: EMAIL[u]!, accountKey: keys[u]!, accountKeyVersion: server.user(u).accountKeyVersion, askAgainMs: 0,
      password: "correct horse battery staple", kdf: FAST, currentAuthKey: "x".repeat(43), userKeys: server.user(u).keys!, held: () => old.heldForRotation(),
      rotateSignKey: true, recordFormerSignKey: (k) => old.addFormerSignKey(k), handovers: (next, o) => old.handoverLists(next, o),
    });
    keys[u] = r.accountKey;
    old.close();
    acct[u] = await open(u);
    await acct[u]!.sync();
  };
  const checkAgain = async (admin: VaultAccount, adminId: string, u: string) => {
    const check = await admin.reconfirm(id, u);
    const mine = await acct[u]!.showCodeForReconfirm(id, adminId);
    const ok = await check.submit(readOut(check, mine));
    return { check, ok };
  };
  const version = () => t.space.keyVersion;
  return { server, storage, serve, open, acct, a, id, t, signAs, evil, swap, changeKey, checkAgain, version };
}
const stopped = (...emails: string[]) => ({ code: RECONFIRM_NEEDED, message: expect.stringContaining(emails.join(" and ")) });

describe("removing an admin who put keys in someone's entry", () => {
  it("goes on as always when they changed nobody's keys", async () => {
    const w = await world();
    await w.a.remove(w.id, B);
    expect(w.version()).toBe(2);
    expect(w.t.members.has(B)).toBe(false);
  });

  it("stops before the new key goes to those keys, and names whose they are", async () => {
    const w = await world();
    await w.swap(E);
    await w.a.sync();
    await expect(w.a.remove(w.id, B)).rejects.toMatchObject(stopped(EMAIL[E]!));
    expect(w.version()).toBe(1);
    expect(w.t.members.get(B)!.suspended).toBe(true);
    expect(await w.a.membersToReconfirm(w.id)).toEqual([E]);
    // The person themselves never made those keys: the numbers don't match, and nothing changes.
    const { check, ok } = await w.checkAgain(w.a, A, E);
    expect(ok).toBe(false);
    await expect(check.commit()).rejects.toThrow();
    await w.a.sync();
    expect(w.version()).toBe(1);
    // Out with the made-up keys as well: the key change goes through.
    await w.a.remove(w.id, E);
    expect(w.version()).toBe(2);
    expect([...w.t.members.keys()].sort()).toEqual([A, F]);
  });

  it("names everyone, also whose keys were changed under the first one's name or by taking them out in between", async () => {
    const w = await world();
    const e = await w.swap(E);
    const f = await w.evil(F);
    await w.signAs({ userId: E, sign: e.sign }, (ms) => ms.filter((m) => m.userId !== F));
    await w.signAs({ userId: E, sign: e.sign }, (ms) => [...ms, { userId: F, role: "member" as const, ...f.entry }]);
    await w.a.sync();
    await expect(w.a.remove(w.id, B)).rejects.toMatchObject(stopped(EMAIL[E]!, EMAIL[F]!));
    expect(await w.a.membersToReconfirm(w.id)).toEqual([E, F]);
  });

  it("still knows after a restart with a server that leaves the lists of that time out", async () => {
    const w = await world();
    await w.swap(E);
    await w.a.sync();
    w.a.close();
    w.serve.from = w.t.rosterSeq!;
    const a = await w.open(A, w.storage);
    await a.sync();
    await expect(a.remove(w.id, B)).rejects.toMatchObject(stopped(EMAIL[E]!));
    expect(w.version()).toBe(1);
  });

  it("finds it in the older lists on a device that never saw the change", async () => {
    const w = await world();
    await w.swap(E);
    await w.a.sync();
    const fresh = await w.open(A);
    await fresh.sync();
    await expect(fresh.remove(w.id, B)).rejects.toMatchObject(stopped(EMAIL[E]!));
    expect(w.version()).toBe(1);
  });

  it("keys that really are theirs: once checked again, the removal finishes by itself", async () => {
    const w = await world();
    await w.changeKey(F);
    await w.acct[B]!.sync();
    const first = await w.checkAgain(w.acct[B]!, B, F);
    expect(first.ok).toBe(true);
    await first.check.commit();
    await w.acct[B]!.sync();
    await w.a.sync();
    const before = w.version();
    await expect(w.a.remove(w.id, B)).rejects.toMatchObject(stopped(EMAIL[F]!));
    expect(w.version()).toBe(before);
    const { check, ok } = await w.checkAgain(w.a, A, F);
    await expect(check.commit()).resolves.toBeUndefined();
    expect(ok).toBe(true);
    await w.a.sync();
    expect(w.version()).toBe(before + 1);
    expect(w.t.members.has(B)).toBe(false);
    expect(await w.a.membersToReconfirm(w.id)).toEqual([]);
    expect(w.a.team(w.id)!.lastError).toBeNull();
    await w.acct[F]!.sync();
    expect(w.acct[F]!.team(w.id)!.keyVersion).toBe(before + 1);
  });

  it("keys another admin checked after them don't stop it", async () => {
    const w = await world();
    await w.swap(F);
    w.server.memberKeyOverride.clear();
    w.server.signKeyOverride.clear();
    await w.a.sync();
    const { check, ok } = await w.checkAgain(w.a, A, F);
    expect(ok).toBe(true);
    await check.commit();
    await w.a.remove(w.id, B);
    expect(w.t.members.has(B)).toBe(false);
  });
});

// Security review 2026-12-26, eleventh round, finding 10.
describe("the member whose keys were replaced, on a device that never had the team", () => {
  it("is told, and the team stays closed", async () => {
    const w = await world();
    const control = await w.open(E);
    await control.sync();
    expect(control.team(w.id)).toBeDefined();
    expect(control.closedWarnings()).toEqual([]);

    await w.swap(E);
    const fresh = await w.open(E);
    await fresh.sync();
    expect(fresh.team(w.id)).toBeUndefined();
    expect(fresh.closedWarnings()).toEqual([{ id: w.id, message: LISTED_WITH_OTHER_KEYS }]);
    // A device that has the team open says it on the team itself.
    await control.sync();
    expect(control.team(w.id)!.lastError?.message).toBe(LISTED_WITH_OTHER_KEYS);
    expect(control.closedWarnings()).toEqual([]);
  });
});
