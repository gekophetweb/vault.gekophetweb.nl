import { expect } from "vitest";
import { v7 } from "uuid";
import { createTeamKey, decryptTeamRoster, encryptTeamName, encryptTeamRoster, fromB64url, sealTeamKey, toB64url } from "@vault/core";
import { newUser, type Setup } from "./auth.js";

export type U = Omit<Awaited<ReturnType<typeof newUser>>, "refreshToken">;
export type Team = { id: string; key: Uint8Array; ref: { teamId: string; keyVersion: number } };

/** One JSON request as `h` (a bearer header). */
export const call = (s: Setup, method: string, path: string, h: Record<string, string>, body?: unknown) =>
  s.app.request(path, {
    method,
    headers: { "content-type": "application/json", ...h },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

export async function makeTeam(s: Setup, u: U): Promise<Team> {
  const id = v7();
  const ref = { teamId: id, keyVersion: 1 };
  const key = createTeamKey();
  const res = await call(s, "POST", "/api/teams", u.auth, {
    id,
    nameEnc: await encryptTeamName(key, ref, "Team"),
    wrappedTeamKey: await sealTeamKey(key, u.keys.publicKey, ref, u.userId),
    rosterEnc: await encryptTeamRoster(key, ref, { members: [{ userId: u.userId, publicKey: toB64url(u.keys.publicKey) }] }),
  });
  expect(res.status).toBe(201);
  return { id, key, ref };
}

/** Invites `u` and accepts: `u` ends up an `accepted` (unconfirmed) member. */
export async function join(s: Setup, admin: U, teamId: string, u: U, email: string): Promise<void> {
  expect((await call(s, "POST", `/api/teams/${teamId}/invites`, admin.auth, { email })).status).toBe(204);
  const list = (await (await call(s, "GET", "/api/teams", u.auth)).json()) as { invites: { id: string; teamId: string }[] };
  const inv = list.invites.find((i) => i.teamId === teamId)!;
  expect((await call(s, "POST", `/api/team-invites/${inv.id}/accept`, u.auth)).status).toBe(204);
}

/** The admin's view of the team's roster ciphertext (null when it has none). */
export async function rosterOf(s: Setup, admin: U, teamId: string): Promise<string | null> {
  const list = (await (await call(s, "GET", "/api/teams", admin.auth)).json()) as { teams: { id: string; rosterEnc: string | null }[] };
  return list.teams.find((x) => x.id === teamId)?.rosterEnc ?? null;
}

/** The confirm body an honest admin client sends: the sealed key plus the roster with `publicKey` added. */
export async function confirmBody(s: Setup, admin: U, t: Team, userId: string, publicKey: Uint8Array) {
  const baseRosterEnc = await rosterOf(s, admin, t.id);
  const roster = baseRosterEnc ? await decryptTeamRoster(t.key, t.ref, baseRosterEnc) : { members: [] };
  roster.members = [...roster.members.filter((m) => m.userId !== userId), { userId, publicKey: toB64url(publicKey) }];
  return {
    wrappedTeamKey: await sealTeamKey(t.key, publicKey, t.ref, userId),
    keyVersion: t.ref.keyVersion,
    rosterEnc: await encryptTeamRoster(t.key, t.ref, roster),
    baseRosterEnc,
  };
}

export async function confirm(s: Setup, admin: U, t: Team, u: U): Promise<void> {
  const pk = await call(s, "GET", `/api/teams/${t.id}/members/${u.userId}/public-key`, admin.auth);
  expect(pk.status).toBe(200);
  const { publicKey } = (await pk.json()) as { publicKey: string };
  const res = await call(s, "POST", `/api/teams/${t.id}/members/${u.userId}/confirm`, admin.auth, await confirmBody(s, admin, t, u.userId, fromB64url(publicKey)));
  expect(res.status).toBe(204);
}

export async function fullMember(s: Setup, admin: U, t: Team, email: string): Promise<U> {
  const u = await newUser(s, email);
  await join(s, admin, t.id, u, email);
  await confirm(s, admin, t, u);
  return u;
}

/** A team with an admin, a confirmed member, an accepted member, a removed member, and an outsider. */
export async function teamWorld(s: Setup) {
  const admin = await newUser(s, "admin@example.com");
  const team = await makeTeam(s, admin);
  const member = await fullMember(s, admin, team, "member@example.com");
  const accepted = await newUser(s, "accepted@example.com");
  await join(s, admin, team.id, accepted, "accepted@example.com");
  const removed = await fullMember(s, admin, team, "removed@example.com");
  expect((await call(s, "DELETE", `/api/teams/${team.id}/members/${removed.userId}`, admin.auth)).status).toBe(204);
  const outsider = await newUser(s, "outsider@example.com");
  return { admin, team, member, accepted, removed, outsider };
}
