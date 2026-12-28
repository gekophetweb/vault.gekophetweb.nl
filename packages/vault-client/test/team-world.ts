import { expect } from "vitest";
import {
  createSignKeys, createUserKeys, decryptAnyRoster, encryptSignedRoster, generateKey, openSignKeys, openTeamKey, openUserKeys, rosterHash,
  signEncryptionKey, signRoster, fromB64url, type KdfParams, type SignedRoster,
} from "@vault/core";
import { MemoryStorage, VaultAccount, rotateAccountKey, type CheckSession } from "../src/index.js";
import { CheckLevels, startCheck } from "../src/team-check.js";
import { FakeServer } from "./fake-api.js";

export const [A, B, E, F, C] = ["a1", "b2", "e5", "f6", "c3"].map((x) => `0190a0a0-0000-7000-8000-0000000000${x}`) as [string, string, string, string, string];
export const EMAIL: Record<string, string> = { [A]: "a@example.com", [B]: "b@example.com", [E]: "e@example.com", [F]: "f@example.com", [C]: "c@example.com" };
export const FAST: KdfParams = { alg: "argon2id", memoryKiB: 1024, iterations: 1, parallelism: 1 };
export const readOut = (asker: CheckSession, reader: CheckSession) => asker.ask.map((i) => reader.groups[i]!);

/** A, B, C, E admins, F member, all checked for real. `serve.from`: older lists are withheld from A. */
export async function world(users: string[] = [A, B, E, F, C], admins: string[] = [B, E, C]) {
  const server = new FakeServer();
  const keys: Record<string, Uint8Array> = {};
  const acct: Record<string, VaultAccount> = {};
  const storage = new MemoryStorage();
  const serve = { from: 0 };
  const open = (u: string, s = new MemoryStorage()) => {
    const api = server.client(u);
    const served = u !== A ? api : { ...api, teamRosters: async (t: string, since: number) => ({ rosters: (await api.teamRosters(t, since)).rosters.filter((r) => r.seq >= serve.from) }) };
    return VaultAccount.open({
      signedRosters: true, rotateSignKey: true, api: served, storage: s, userId: u, accountKey: keys[u]!, accountKeyVersion: server.user(u).accountKeyVersion,
      userKeys: server.user(u).keys ?? null,
    });
  };
  for (const u of users) {
    server.addUser(u, EMAIL[u]!);
    keys[u] = generateKey();
    acct[u] = await open(u, u === A ? storage : undefined);
  }
  const a = acct[A]!;
  const id = await a.createTeam("Ops");
  for (const u of users.filter((x) => x !== A)) {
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
  for (const u of admins.filter((x) => users.includes(x))) await a.setRole(id, u, "admin");
  for (const u of users) await acct[u]!.sync();
  const t = server.team(id);

  type Members = SignedRoster["body"]["members"];
  type Signer = { userId: string; sign?: Awaited<ReturnType<typeof createSignKeys>>["keys"] };
  /** Signs the next list; B (hostile) supplies the team key, also when somebody else's (made-up) key signs. */
  const signAs = async (signer: Signer, change: (m: Members) => Members) => {
    const v = t.space.keyVersion;
    const ref = { teamId: id, keyVersion: v };
    const k = await openTeamKey(await openUserKeys(keys[B]!, server.user(B).keys!), t.members.get(B)!.wrappedTeamKey!, ref, B);
    const sign = signer.sign ?? (await openSignKeys(keys[B]!, server.user(B).keys as { signPublicKey: string; signPrivateKeyEnc: string }));
    const last = (await decryptAnyRoster(k, ref, t.rosters.at(-1)!.rosterEnc)) as SignedRoster;
    const list = await signRoster({ teamId: id, seq: last.body.seq + 1, keyVersion: v, prevHash: await rosterHash(last), members: change(last.body.members), signer: signer.userId }, k, sign);
    const rosterEnc = await encryptSignedRoster(k, ref, list);
    t.rosters.push({ seq: list.body.seq, keyVersion: v, rosterEnc, by: B });
    t.rosterSeq = list.body.seq;
    t.rosterEnc = rosterEnc;
    return list;
  };
  /** Keys made by B for `whose`, which the server serves for them. */
  const evil = async (whose: string) => {
    const acctKey = generateKey();
    const sign = await createSignKeys(acctKey);
    const enc = await createUserKeys(acctKey);
    const entry = { publicKey: enc.upload.publicKey, signPublicKey: sign.upload.signPublicKey, keySig: signEncryptionKey(sign.keys, whose, enc.keys.publicKey) };
    server.memberKeyOverride.set(whose, entry.publicKey);
    server.signKeyOverride.set(whose, { signPublicKey: entry.signPublicKey, keySig: entry.keySig });
    return { entry, sign: sign.keys, enc: enc.keys };
  };
  /**
   * B replaces their own signing key with a hand-over, as a client that is the team's only admin does: the next list,
   * signed with the old key, holds the new one; one more signed with the new key. B's account goes on with it.
   */
  const handOver = async (also: (m: Members) => Members = (m) => m) => {
    const oldSign = await openSignKeys(keys[B]!, server.user(B).keys as { signPublicKey: string; signPrivateKeyEnc: string });
    const made = await createSignKeys(keys[B]!);
    const pub = server.user(B).keys!.publicKey;
    const keySig = signEncryptionKey(made.keys, B, fromB64url(pub));
    const mine = (ms: Members) => ms.map((m) => (m.userId === B ? { ...m, signPublicKey: made.upload.signPublicKey, keySig } : m));
    await signAs({ userId: B, sign: oldSign }, (ms) => also(mine(ms)));
    await signAs({ userId: B, sign: made.keys }, (ms) => ms);
    server.user(B).keys = { ...server.user(B).keys!, ...made.upload, keySig };
    acct[B]!.close();
    acct[B] = await open(B);
    await acct[B]!.sync();
  };
  /** What the app of B shows for a check with `u` about the newest list (as VaultAccount.checkMember). */
  const sideOfB = async (u: string) => {
    const ref = { teamId: id, keyVersion: t.space.keyVersion };
    const k = await openTeamKey(await openUserKeys(keys[B]!, server.user(B).keys!), t.members.get(B)!.wrappedTeamKey!, ref, B);
    const last = (await decryptAnyRoster(k, ref, t.rosters.at(-1)!.rosterEnc)) as SignedRoster;
    const mine = await openSignKeys(keys[B]!, server.user(B).keys as { signPublicKey: string; signPrivateKeyEnc: string });
    const theirs = fromB64url(last.body.members.find((m) => m.userId === u)!.signPublicKey);
    return startCheck({ userId: B, key: mine.publicKey, list: { teamId: id, seq: last.body.seq, hash: await rosterHash(last) } }, { userId: u, key: theirs }, async () => {}, new CheckLevels().for(id, u));
  };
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
  const version = () => t.space.keyVersion;
  return { server, storage, serve, open, acct, a, id, t, signAs, evil, handOver, sideOfB, changeKey, version, keys };
}
