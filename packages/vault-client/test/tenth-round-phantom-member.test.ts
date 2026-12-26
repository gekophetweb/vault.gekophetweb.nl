import { describe, expect, it } from "vitest";
import { ApiError, RotateTeamRequest } from "@vault/api-client";
import {
  createSignKeys,
  createUserKeys,
  decryptAnyRoster,
  encryptSignedRoster,
  fromB64url,
  generateKey,
  openSignKeys,
  openTeamKey,
  openUserKeys,
  signEncryptionKey,
  type RosterMember,
  type SignedRoster,
} from "@vault/core";
import { MemoryStorage, VaultAccount, type AccountApi, type CheckSession } from "../src/index.js";
import { nextRoster } from "../src/roster-trust.js";
import { FakeServer } from "./fake-api.js";

// Security review 2026-12-26, tenth round, finding 6: an admin with a modified app put entries in the signed member list that no
// key change could take out: ids the server refuses in `removeUserIds`, or more of them than it takes. The team key could
// then never change again, and nobody could be removed completely.
const A = "0190a0a0-0000-7000-8000-0000000000a1";
const B = "0190a0a0-0000-7000-8000-0000000000b2";
const M = "0190a0a0-0000-7000-8000-0000000000c3";
const EMAIL: Record<string, string> = { [A]: "a@example.com", [B]: "b@example.com", [M]: "m@example.com" };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The fake server with the real server's own body check on a key change (teams/routes.ts: RotateTeamRequest), and its 404 for a member id that is no uuid. */
function strict(api: AccountApi): AccountApi {
  return {
    ...api,
    rotateTeam: async (id, body, sign) => {
      if (!RotateTeamRequest.safeParse(body).success) throw new ApiError("validation", "Invalid request", 400, { code: "validation", message: "Invalid request" }, true);
      return api.rotateTeam(id, body, sign);
    },
    suspendMember: async (id, user, sign) => {
      if (!UUID.test(user)) throw new ApiError("not_found", "Not found", 404, { code: "not_found", message: "Not found" }, true);
      return api.suspendMember(id, user, sign);
    },
  };
}

const readOut = (asker: CheckSession, reader: CheckSession) => asker.ask.map((i) => reader.groups[i]!);

async function setup() {
  const server = new FakeServer();
  const keys: Record<string, Uint8Array> = {};
  for (const u of [A, B, M]) {
    server.addUser(u, EMAIL[u]!);
    keys[u] = generateKey();
  }
  const open = (u: string) =>
    VaultAccount.open({
      signedRosters: true,
      rotateSignKey: true,
      api: strict(server.client(u)),
      storage: new MemoryStorage(),
      userId: u,
      accountKey: keys[u]!,
      accountKeyVersion: server.user(u).accountKeyVersion,
      userKeys: server.user(u).keys,
    });
  const [a, b, m] = [await open(A), await open(B), await open(M)];
  const teamId = await a.createTeam("Ops");
  for (const [d, id] of [[m, M], [b, B]] as const) {
    await a.invite(teamId, EMAIL[id]!);
    await d.acceptInvite((await d.invites())[0]!.id);
    await d.sync();
    const c = await a.confirm(teamId, id);
    const mine = await d.checkWithAdmin(teamId);
    expect(await mine.submit(readOut(mine, c))).toBe(true);
    expect(await c.submit(readOut(c, mine))).toBe(true);
    await c.commit();
    await a.sync();
    await d.sync();
  }
  await a.setRole(teamId, M, "admin");
  for (const d of [a, m, b]) await d.sync();
  return { server, keys, a, b, m, teamId };
}

/** An entry nobody owns: keys made up on the spot, with a valid keySig. */
async function phantom(userId: string): Promise<RosterMember> {
  const accountKey = generateKey();
  const enc = await createUserKeys(accountKey);
  const sign = await createSignKeys(accountKey);
  return {
    userId,
    publicKey: enc.upload.publicKey,
    signPublicKey: sign.upload.signPublicKey,
    keySig: signEncryptionKey(sign.keys, userId, fromB64url(enc.upload.publicKey)),
    role: "member",
  };
}

/** M's modified app: the next list, with `extra` added, sent through the ordinary role route (no role changes). */
async function plant(w: Awaited<ReturnType<typeof setup>>, extra: RosterMember[]) {
  const t = w.server.team(w.teamId);
  const top = t.rosters.at(-1)!;
  const ref = { teamId: w.teamId, keyVersion: top.keyVersion };
  const dto = w.server.user(M).keys!;
  const key = await openTeamKey(await openUserKeys(w.keys[M]!, dto), t.members.get(M)!.wrappedTeamKey!, ref, M);
  const current = (await decryptAnyRoster(key, ref, top.rosterEnc)) as SignedRoster;
  const sign = await openSignKeys(w.keys[M]!, { signPublicKey: dto.signPublicKey!, signPrivateKeyEnc: dto.signPrivateKeyEnc! });
  const next = await nextRoster(current, [...current.body.members, ...extra], { userId: M, keys: sign }, key, ref);
  await w.server.client(M).setMemberRole(w.teamId, B, { role: "member", rosterEnc: await encryptSignedRoster(key, ref, next), rosterSeq: next.body.seq, keyVersion: ref.keyVersion });
  return key;
}

const uuidOf = (n: number) => `0190ffff-0000-7000-8000-${String(n).padStart(12, "0")}`;

describe("entries in the signed list that no key change can take out", () => {
  it("control: one made-up member with an ordinary id goes with the button in team settings, and then M goes", async () => {
    const w = await setup();
    await plant(w, [await phantom(uuidOf(1))]);
    await w.a.sync();
    expect(w.a.team(w.teamId)).toMatchObject({ trustState: "trusted", keyVersion: 1 });
    const hidden = await w.a.hiddenMembers(w.teamId);
    expect(hidden).toEqual([uuidOf(1)]);
    await w.a.confirmDepartures(w.teamId, hidden.map((userId) => ({ userId, email: "" })));
    await w.a.remove(w.teamId, M);
    expect(w.server.team(w.teamId).members.has(M)).toBe(false);
    expect(w.a.team(w.teamId)).toMatchObject({ keyVersion: 3, trustState: "trusted" });
  });

  it("control: fifty of them still go", async () => {
    const w = await setup();
    await plant(w, await Promise.all(Array.from({ length: 50 }, (_, n) => phantom(uuidOf(n + 1)))));
    await w.a.sync();
    const hidden = await w.a.hiddenMembers(w.teamId);
    expect(hidden).toHaveLength(50);
    await w.a.confirmDepartures(w.teamId, hidden.map((userId) => ({ userId, email: "" })));
    expect(w.a.team(w.teamId)).toMatchObject({ keyVersion: 2 });
  });

  it.each([
    ["one with an id that is no uuid", 0],
    ["fifty-one with ordinary ids", 51],
  ])("%s: go with the button in team settings, and then M goes", async (_, count) => {
    const w = await setup();
    const planted = count === 0 ? [await phantom("zzz")] : await Promise.all(Array.from({ length: count }, (_x, n) => phantom(uuidOf(n + 1))));
    await plant(w, planted);
    for (const d of [w.a, w.b]) await d.sync();
    const hidden = await w.a.hiddenMembers(w.teamId);
    expect(hidden).toEqual(planted.map((p) => p.userId).sort());
    await w.a.confirmDepartures(w.teamId, hidden.map((userId) => ({ userId, email: "" })));
    expect(w.a.team(w.teamId)).toMatchObject({ keyVersion: 2, trustState: "trusted" });
    expect(await w.a.hiddenMembers(w.teamId)).toEqual([]);
    await w.a.remove(w.teamId, M);
    expect(w.server.team(w.teamId).members.has(M)).toBe(false);
    await w.b.sync();
    for (const d of [w.a, w.b]) expect(d.team(w.teamId)).toMatchObject({ keyVersion: 3, trustState: "trusted", lastError: null });
  }, 60_000);

  it("fifty-one, and M, in one step", async () => {
    const w = await setup();
    await plant(w, await Promise.all(Array.from({ length: 51 }, (_x, n) => phantom(uuidOf(n + 1)))));
    await w.a.sync();
    await w.a.remove(w.teamId, M, { alongWith: await w.a.hiddenMembers(w.teamId) });
    expect(w.server.team(w.teamId).members.has(M)).toBe(false);
    expect(w.a.team(w.teamId)).toMatchObject({ keyVersion: 2, trustState: "trusted" });
  }, 60_000);
});
