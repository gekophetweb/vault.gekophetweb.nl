import { describe, expect, it } from "vitest";
import {
  createSignKeys,
  createTeamKey,
  createUserKeys,
  encryptSignedRoster,
  encryptTeamName,
  fromB64url,
  generateKey,
  sealTeamKey,
  signEncryptionKey,
  signRoster,
  toB64url,
  type SignKeys,
} from "@vault/core";
import { MemoryStorage, SIGN_KEY_MISMATCH, VaultAccount, assertSignKeyOurs } from "../src/index.js";
import { FakeServer } from "./fake-api.js";

// Security review 2026-12-26, tenth round, finding 1: the vault opens with a signing key on the account that isn't the owner's
// (ninth round), but went on naming that key as its own. A member list signed with it rooted a team without any check with an
// admin (TeamSpace.selfRoot), so whoever planted the key had a team of theirs taken for a trusted one.
const A = "0190a0a0-0000-7000-8000-0000000000a1";
const B = "0190a0a0-0000-7000-8000-0000000000b2";

/** What whoever planted the key holds: no account key, no master password. */
async function planted(server: FakeServer, user: string) {
  const { publicKey } = server.user(user).keys!;
  const { keys, upload } = await createSignKeys(generateKey());
  return { keys, upload: { ...upload, keySig: signEncryptionKey(keys, user, fromB64url(publicKey)) } };
}

/** A team under a key the attacker chose, with a list "signed by the victim", through the ordinary create body. */
async function forgedTeam(server: FakeServer, id: string, name: string, sign: SignKeys) {
  const key = createTeamKey();
  const ref = { teamId: id, keyVersion: 1 };
  const { publicKey } = server.user(A).keys!;
  const enc = fromB64url(publicKey);
  const me = { userId: A, publicKey, signPublicKey: toB64url(sign.publicKey), keySig: signEncryptionKey(sign, A, enc), role: "admin" as const };
  const list = await signRoster({ teamId: id, seq: 1, keyVersion: 1, prevHash: null, members: [me], signer: A }, key, sign);
  return {
    body: { id, nameEnc: await encryptTeamName(key, ref, name), wrappedTeamKey: await sealTeamKey(key, enc, ref, A), rosterEnc: await encryptSignedRoster(key, ref, list), rosterSeq: 1 },
  };
}

const openA = (server: FakeServer, accountKey: Uint8Array) =>
  VaultAccount.open({ signedRosters: true, rotateSignKey: true, api: server.client(A), storage: new MemoryStorage(), userId: A, accountKey, userKeys: server.user(A).keys });

/**
 * A accepted B's invite to "Ops" and still has to check the safety number with B. The server then says the team is
 * confirmed, under a key of the server's own. `foreign`: it also serves a signing key of its own for A's account.
 */
async function hostileServer(foreign: boolean, noUpload = false) {
  const server = new FakeServer();
  server.addUser(A, "a@example.com");
  server.addUser(B, "b@example.com");
  const [keyA, keyB] = [generateKey(), generateKey()];
  const first = await openA(server, keyA);
  await first.sync();
  const b = await VaultAccount.open({ signedRosters: true, rotateSignKey: true, api: server.client(B), storage: new MemoryStorage(), userId: B, accountKey: keyB, userKeys: null });
  const id = await b.createTeam("Ops");
  await b.invite(id, "a@example.com");
  await first.acceptInvite((await first.invites())[0]!.id);
  await first.sync();
  first.close();

  const evil = await planted(server, A);
  const own = server.user(A).keys!;
  if (foreign) server.user(A).keys = { ...own, ...evil.upload };
  const { body } = await forgedTeam(server, id, "Ops", evil.keys);
  const t = server.team(id);
  t.nameEnc = body.nameEnc;
  t.rosterEnc = body.rosterEnc;
  t.rosterSeq = 1;
  t.rosters = [{ seq: 1, keyVersion: 1, rosterEnc: body.rosterEnc }];
  t.space.keyVersion = 1;
  t.members.set(A, { role: "admin", status: "confirmed", wrappedTeamKey: body.wrappedTeamKey });

  // A signs in on a new device (or in the web app).
  let a: VaultAccount;
  if (noUpload) {
    // No signing key served, and the upload of a new one fails.
    const api = { ...server.client(A), putSignKey: () => Promise.reject(new Error("no")) };
    const userKeys = { publicKey: own.publicKey, privateKeyEnc: own.privateKeyEnc };
    a = await VaultAccount.open({ signedRosters: true, rotateSignKey: true, api, storage: new MemoryStorage(), userId: A, accountKey: keyA, userKeys });
  } else a = await openA(server, keyA);
  await a.sync();
  await a.sync();
  return { a, id };
}

describe("a team whose list is signed with a planted signing key", () => {
  it("control: with A's own signing key the server's team stays closed until the check", async () => {
    const { a, id } = await hostileServer(false);
    expect(a.signKeyNotOurs()).toBe(false);
    expect(a.team(id)).toBeUndefined();
    expect(a.teamsAwaitingCheck().map((t) => t.id)).toEqual([id]);
  });

  it("stays closed until the check when the server puts its own signing key on the account", async () => {
    const { a, id } = await hostileServer(true);
    expect(a.signKeyNotOurs()).toBe(true);
    expect(a.team(id)).toBeUndefined();
    expect(a.teamsAwaitingCheck().map((t) => t.id)).toEqual([id]);
  });

  it("control: with a failed upload of the signing key (what the fix calls the same state) the team stays closed", async () => {
    const { a, id } = await hostileServer(false, true);
    expect(a.signKeyNotOurs()).toBe(false);
    expect(a.team(id)).toBeUndefined();
  });

  it.each([false, true])("made with only a stolen session, the thief's signing key on the account: %s: stays closed", async (foreign) => {
    const server = new FakeServer();
    server.addUser(A, "a@example.com");
    const keyA = generateKey();
    server.user(A).keys = (await createUserKeys(keyA)).upload;
    const thief = server.client(A);
    const evil = await planted(server, A);
    if (foreign) await thief.putSignKey(evil.upload);
    const id = "0190a0a0-0000-7000-8000-00000000f00d";
    await thief.createTeam((await forgedTeam(server, id, "Ops", evil.keys)).body);
    const a = await openA(server, keyA);
    await a.sync();
    await a.sync();
    expect(a.signKeyNotOurs()).toBe(foreign);
    expect(a.team(id)).toBeUndefined();
  });
});

describe("assertSignKeyOurs", () => {
  it("refuses another signing key than the device had, unless the account key opens it", async () => {
    const accountKey = generateKey();
    const { upload: enc } = await createUserKeys(accountKey);
    const withSign = async (k: Uint8Array) => {
      const { keys, upload } = await createSignKeys(k);
      return { ...enc, ...upload, keySig: signEncryptionKey(keys, A, fromB64url(enc.publicKey)) };
    };
    const had = await withSign(accountKey);
    const replaced = await withSign(accountKey);
    const theirs = await withSign(generateKey());
    await expect(assertSignKeyOurs(accountKey, had, theirs)).rejects.toMatchObject({ code: SIGN_KEY_MISMATCH });
    await assertSignKeyOurs(accountKey, had, had);
    await assertSignKeyOurs(accountKey, had, replaced); // replaced on another device
    await assertSignKeyOurs(accountKey, theirs, theirs); // known already: the vault opens, and says so
    await assertSignKeyOurs(accountKey, enc, theirs); // the device never had one
    await assertSignKeyOurs(accountKey, null, theirs);
  });
});
