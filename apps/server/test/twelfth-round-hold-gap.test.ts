import { randomBytes } from "node:crypto";
import { expect, it } from "vitest";
import { TEAM_SIGNATURE_HEADER } from "@vault/api-client";
import { createSignKeys, generateKey, signEncryptionKey, signTeamChange, type SignKeys } from "@vault/core";
import { newUser, setup, type Setup } from "./helpers/auth.js";
import { withTestDb } from "./helpers/db.js";
import { call, fullMember, makeTeam, type U } from "./helpers/team.js";

// Security audit 2026-12-26, eleventh round, finding 4: an admin could hold a team's writes nearly without a break, by ending each hold early.
// Members couldn't leave then, nor re-encrypt their own vault.
const { db } = withTestDb();
const big = { limit: 1000, windowMs: 3_600_000 };
const b64 = (n: number) => randomBytes(n).toString("base64url");
const junk = (n = 48) => `v1.${b64(12)}.${b64(n)}`;
const sealed = () => `s1.${b64(32)}.${b64(12)}.${b64(48)}`;

async function signer(s: Setup, u: U) {
  const { keys, upload } = await createSignKeys(generateKey());
  expect((await call(s, "PUT", "/api/account/sign-key", u.auth, { ...upload, keySig: signEncryptionKey(keys, u.userId, u.keys.publicKey) })).status).toBe(204);
  const signed = async (method: string, path: string, body?: unknown) => {
    const text = body === undefined ? "" : JSON.stringify(body);
    const signature = await signTeamChange(keys as SignKeys, { userId: u.userId, method, path, accessToken: u.auth.authorization!.slice(7), body: text });
    return call(s, method, path, { ...u.auth, [TEAM_SIGNATURE_HEADER]: signature }, body);
  };
  expect((await signed("POST", "/api/account/signs-team-changes", {})).status).toBe(204);
  return signed;
}

it.each(["a key change", "the holder being suspended"])("the free minute also follows a hold that ended early, by %s", async (how) => {
  const s = setup(db, { rateLimits: { register: big, login: big } });
  const admin = await newUser(s, "admin@example.com");
  const team = await makeTeam(s, admin);
  const T = `/api/teams/${team.id}`;
  const second = await fullMember(s, admin, team, "second@example.com");
  const member = await fullMember(s, admin, team, "member@example.com");
  const [byAdmin, bySecond] = [await signer(s, admin), await signer(s, second)];
  expect((await byAdmin("PATCH", `${T}/members/${second.userId}`, { role: "admin" })).status).toBe(204);
  const first = how === "a key change" ? byAdmin : bySecond;
  expect((await first("POST", `${T}/hold-writes`, {})).status).toBe(200);
  const leave = () => call(s, "DELETE", `${T}/members/${member.userId}`, member.auth);
  expect((await leave()).status).toBe(429);
  s.now.t += 5000;
  if (how === "a key change") {
    const [h] = await db.sql`select revision::int as rev from teams where id = ${team.id}`;
    const body = { baseRevision: h!.rev as number, keyVersion: 2, nameEnc: junk(), notesEnc: junk(), rosterEnc: junk(), keyLink: junk(), members: [admin, second, member].map((u) => ({ userId: u.userId, wrappedTeamKey: sealed() })), items: [], folders: [] };
    expect((await byAdmin("POST", `${T}/rotate`, body)).status).toBe(200);
  } else {
    expect((await byAdmin("POST", `${T}/members/${second.userId}/suspend`, {})).status).toBe(204);
  }
  // Nobody can hold it again for a minute, and the member can leave.
  const again = await byAdmin("POST", `${T}/hold-writes`, {});
  expect(again.status).toBe(429);
  expect(Number(again.headers.get("retry-after"))).toBe(60);
  s.now.t += 59_000;
  expect((await byAdmin("POST", `${T}/hold-writes`, {})).status).toBe(429);
  expect((await leave()).status).toBe(204);
  s.now.t += 1000;
  expect((await byAdmin("POST", `${T}/hold-writes`, {})).status).toBe(200);
}, 60_000);

it("one account can't hold its teams in turns: re-encrypting a vault needs all of them free at once", async () => {
  const s = setup(db, { rateLimits: { register: big, login: big } });
  const admin = await newUser(s, "admin@example.com");
  const teams = [await makeTeam(s, admin), await makeTeam(s, admin)];
  const signed = await signer(s, admin);
  const hold = async (n: number) => (await signed("POST", `/api/teams/${teams[n]!.id}/hold-writes`, {})).status;
  expect(await hold(0)).toBe(200);
  s.now.t += 25_000;
  expect(await hold(1)).toBe(429);
  s.now.t += 40_000;
  expect(await hold(1)).toBe(429);
  s.now.t += 60_000;
  expect(await hold(1)).toBe(200);
}, 60_000);
