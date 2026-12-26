import { describe, expect, it, vi } from "vitest";
import {
  createSignKeys,
  createUserKeys,
  fromB64url,
  generateKey,
  halfIndex,
  safetyNumber,
  signEncryptionKey,
  toB64url,
} from "@vault/core";
import { MemoryStorage, VaultAccount, type CheckSession } from "../src/index.js";
import * as checks from "../src/sealable.js";
import { FakeServer } from "./fake-api.js";

// Security review 2026-12-26, tenth round, finding 7: a member with a modified app changed to an encryption key nobody can seal to
// (a low-order X25519 point), properly vouched for by their own signing key. Once re-confirmed, every key change of the team
// failed without saying who caused it.
const A = "0190a0a0-0000-7000-8000-0000000000a1";
const M = "0190a0a0-0000-7000-8000-0000000000c3";
const C = "0190a0a0-0000-7000-8000-0000000000d4";
const EMAIL: Record<string, string> = { [A]: "a@example.com", [M]: "m@example.com", [C]: "c@example.com" };
const readOut = (asker: CheckSession, reader: CheckSession) => asker.ask.map((i) => reader.groups[i]!);

async function setup() {
  const server = new FakeServer();
  const keys: Record<string, Uint8Array> = {};
  for (const u of [A, M, C]) {
    server.addUser(u, EMAIL[u]!);
    keys[u] = generateKey();
  }
  const open = (u: string) =>
    VaultAccount.open({
      signedRosters: true,
      rotateSignKey: true,
      api: server.client(u),
      storage: new MemoryStorage(),
      userId: u,
      accountKey: keys[u]!,
      userKeys: server.user(u).keys,
    });
  const [a, m, c] = [await open(A), await open(M), await open(C)];
  const teamId = await a.createTeam("Ops");
  for (const [d, id] of [[m, M], [c, C]] as const) {
    await a.invite(teamId, EMAIL[id]!);
    await d.acceptInvite((await d.invites())[0]!.id);
    await d.sync();
    const check = await a.confirm(teamId, id);
    const mine = await d.checkWithAdmin(teamId);
    expect(await mine.submit(readOut(mine, check))).toBe(true);
    expect(await check.submit(readOut(check, mine))).toBe(true);
    await check.commit();
    await a.sync();
    await d.sync();
  }
  return { server, a, teamId };
}

/** M re-encrypts their vault, as the server sees it: a new signing key that vouches for `publicKey`. A checks it with M and re-confirms. */
async function memberChangesKey({ server, a, teamId }: Awaited<ReturnType<typeof setup>>, publicKey: Uint8Array) {
  const sign = await createSignKeys(generateKey());
  server.user(M).keys = { ...server.user(M).keys!, ...sign.upload, publicKey: toB64url(publicKey), keySig: signEncryptionKey(sign.keys, M, publicKey) };
  server.team(teamId).rotationPending = true;
  await a.sync();
  expect(a.team(teamId)!.lastError).toMatchObject({ code: "reconfirm_needed" });
  const check = await a.reconfirm(teamId, M);
  const me = { userId: A, key: a.signKeys().publicKey };
  const them = { userId: M, key: sign.keys.publicKey };
  const at = halfIndex(them, me) * 6;
  const half = (await safetyNumber(me, them)).slice(at, at + 6);
  // What M's app shows them, by the place asked for.
  expect(await check.submit(check.ask.map((i) => half[i % 6]!))).toBe(true);
  await check.commit();
  await a.sync();
}

describe("a member whose new encryption key can't be sealed to", () => {
  it("control: with an ordinary new key the team key changes, and somebody else can be removed", async () => {
    const w = await setup();
    await memberChangesKey(w, fromB64url((await createUserKeys(generateKey())).upload.publicKey));
    expect(w.a.team(w.teamId)).toMatchObject({ lastError: null, keyVersion: 2 });
    await w.a.remove(w.teamId, C);
    expect(w.server.team(w.teamId).members.has(C)).toBe(false);
  });

  const bad: [string, Uint8Array][] = [
    ["all zeros", new Uint8Array(32)],
    ["the point of order one", Uint8Array.from({ length: 32 }, (_, i) => (i === 0 ? 1 : 0))],
  ];

  it.each(bad)("%s: not re-confirmed, by name, and the rest of the team goes on without them", async (_, key) => {
    const w = await setup();
    await expect(memberChangesKey(w, key)).rejects.toMatchObject({ code: "member_key_unusable", message: expect.stringContaining(EMAIL[M]!) });
    await w.a.remove(w.teamId, M, { alongWith: [C] });
    expect([...w.server.team(w.teamId).members.keys()]).toEqual([A]);
  });

  it.each(bad)("%s, already in the list (an older app re-confirmed them): the key change says who it is", async (_, key) => {
    const w = await setup();
    // As the older app did it: the check on the key isn't made here.
    const spy = vi.spyOn(checks, "assertSealable").mockImplementation(() => undefined);
    await memberChangesKey(w, key);
    spy.mockRestore();
    await w.a.sync();
    expect(w.a.team(w.teamId)!.lastError?.message).toContain(EMAIL[M]!);
    await expect(w.a.remove(w.teamId, C)).rejects.toMatchObject({ message: expect.stringContaining(EMAIL[M]!) });
    await w.a.remove(w.teamId, M, { alongWith: [C] });
    expect([...w.server.team(w.teamId).members.keys()]).toEqual([A]);
    expect(w.a.team(w.teamId)).toMatchObject({ keyVersion: 2, trustState: "trusted" });
  });
});
