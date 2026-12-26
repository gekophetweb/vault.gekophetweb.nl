import { randomBytes } from "node:crypto";
import { expect, it } from "vitest";
import { v7 as uuid } from "uuid";
import { TEAM_SIGNATURE_HEADER } from "@vault/api-client";
import { createSignKeys, generateKey, signEncryptionKey, signTeamChange } from "@vault/core";
import { bearer, loginBody, newUser, setup } from "./helpers/auth.js";
import { withTestDb } from "./helpers/db.js";
import { call, fullMember, makeTeam } from "./helpers/team.js";

// Security review 2026-12-26, tenth round, finding 8: what still raised a team's revision while an admin held its writes, so that
// their key change couldn't land: another session of that same admin, and someone joining or leaving.
const { db } = withTestDb();
const b64 = (n: number) => randomBytes(n).toString("base64url");
const junk = (n = 48) => `v1.${b64(12)}.${b64(n)}`;
const sealed = () => `s1.${b64(32)}.${b64(12)}.${b64(48)}`;
const big = { limit: 1000, windowMs: 3_600_000 };

it("a key change under a hold lands while someone tries to join or leave; both can after it", async () => {
  const s = setup(db, { rateLimits: { register: big, login: big } });
  const admin = await newUser(s, "admin@example.com");
  const t = await makeTeam(s, admin);
  const T = `/api/teams/${t.id}`;
  const m = await fullMember(s, admin, t, "m@example.com");
  const made = await createSignKeys(generateKey());
  expect((await call(s, "PUT", "/api/account/sign-key", admin.auth, { ...made.upload, keySig: signEncryptionKey(made.keys, admin.userId, admin.keys.publicKey) })).status).toBe(204);
  const signed = async (path: string, body: unknown) => {
    const signature = await signTeamChange(made.keys, { userId: admin.userId, method: "POST", path, accessToken: admin.auth.authorization!.slice(7), body: JSON.stringify(body) });
    return call(s, "POST", path, { ...admin.auth, [TEAM_SIGNATURE_HEADER]: signature }, body);
  };
  expect((await signed("/api/account/signs-team-changes", {})).status).toBe(204);
  // The thief has another session of the admin (no signing key, no password) and an account of their own.
  const thief = bearer(((await (await s.post("/api/auth/login", loginBody(admin.authKey, "admin@example.com"))).json()) as { accessToken: string }).accessToken);
  const friend = await newUser(s, "friend@example.com");

  const build = async () => {
    const [h] = await db.sql`select revision::int as rev from teams where id = ${t.id}`;
    return { baseRevision: h!.rev as number, keyVersion: 2, nameEnc: junk(), notesEnc: junk(), rosterEnc: junk(), keyLink: junk(), members: [admin, m].map((u) => ({ userId: u.userId, wrappedTeamKey: sealed() })), items: [], folders: [] };
  };
  const invite = async () => {
    expect((await call(s, "POST", `${T}/invites`, thief, { email: "friend@example.com" })).status).toBe(204);
    return (await db.sql`select id from team_invites where team_id = ${t.id}`)[0]!.id as string;
  };
  expect((await signed(`${T}/hold-writes`, {})).status).toBe(200);
  // Control: a member's save waits, and an unsigned change by the thief is refused.
  expect((await call(s, "PUT", `/api/items/${uuid()}`, m.auth, { folderId: null, wrappedItemKey: junk(), payloadEnc: junk(), baseRevision: null, teamId: t.id, keyVersion: 1 })).status).toBe(429);
  expect((await call(s, "POST", `${T}/members/${m.userId}/suspend`, thief)).status).toBe(426);
  const id = await invite();
  const body = await build();
  const join = () => call(s, "POST", `/api/team-invites/${id}/accept`, friend.auth);
  const leave = () => call(s, "DELETE", `${T}/members/${m.userId}`, m.auth);
  for (const r of [await join(), await leave()]) {
    expect(r.status).toBe(429);
    expect(Number(r.headers.get("retry-after"))).toBeGreaterThan(0);
  }
  expect((await signed(`${T}/rotate`, body)).status).toBe(200);
  expect((await join()).status).toBe(204);
  expect((await leave()).status).toBe(204);
}, 60_000);

it("a stolen session of the admin who holds the team can't write in it either, and the key change lands", async () => {
  const s = setup(db, { rateLimits: { register: big, login: big } });
  const admin = await newUser(s, "admin@example.com");
  const t = await makeTeam(s, admin);
  const T = `/api/teams/${t.id}`;
  const m = await fullMember(s, admin, t, "m@example.com");
  const made = await createSignKeys(generateKey());
  expect((await call(s, "PUT", "/api/account/sign-key", admin.auth, { ...made.upload, keySig: signEncryptionKey(made.keys, admin.userId, admin.keys.publicKey) })).status).toBe(204);
  const signed = async (path: string, body: unknown) => {
    const signature = await signTeamChange(made.keys, { userId: admin.userId, method: "POST", path, accessToken: admin.auth.authorization!.slice(7), body: JSON.stringify(body) });
    return call(s, "POST", path, { ...admin.auth, [TEAM_SIGNATURE_HEADER]: signature }, body);
  };
  expect((await signed("/api/account/signs-team-changes", {})).status).toBe(204);
  const thief = bearer(((await (await s.post("/api/auth/login", loginBody(admin.authKey, "admin@example.com"))).json()) as { accessToken: string }).accessToken);
  const save = (auth: Record<string, string>, id: string, base: number | null) =>
    call(s, "PUT", `/api/items/${id}`, auth, { folderId: null, wrappedItemKey: junk(), payloadEnc: junk(), baseRevision: base, teamId: t.id, keyVersion: 1 });
  const id = uuid();
  const rev = ((await (await save(thief, id, null)).json()) as { revision: number }).revision;
  const build = async () => {
    const [h] = await db.sql`select revision::int as rev from teams where id = ${t.id}`;
    return {
      baseRevision: h!.rev as number, keyVersion: 2, nameEnc: junk(), notesEnc: junk(), rosterEnc: junk(), keyLink: junk(), removeUserIds: [m.userId],
      members: [{ userId: admin.userId, wrappedTeamKey: sealed() }], items: [{ id, wrappedItemKey: junk(), payloadEnc: junk() }], folders: [],
    };
  };
  expect((await signed(`${T}/hold-writes`, {})).status).toBe(200);
  // Control: the hold does stop the member who is being removed.
  expect((await save(m.auth, uuid(), null)).status).toBe(429);
  const body = await build();
  expect((await save(thief, id, rev)).status).toBe(429);
  // The session that holds it goes on, and asking again gives the same hold.
  const own = await save(admin.auth, uuid(), null);
  expect(own.status).toBe(201);
  expect((await signed(`${T}/hold-writes`, {})).status).toBe(200);
  expect((await signed(`${T}/rotate`, body)).status).toBe(409); // its own save
  const next = await build();
  expect((await signed(`${T}/rotate`, { ...next, items: [...next.items, { id: ((await own.json()) as { id: string }).id, wrappedItemKey: junk(), payloadEnc: junk() }] })).status).toBe(200);
  // Over: everybody writes again.
  expect((await call(s, "PUT", `/api/items/${uuid()}`, thief, { folderId: null, wrappedItemKey: junk(), payloadEnc: junk(), baseRevision: null, teamId: t.id, keyVersion: 2 })).status).toBe(201);
}, 60_000);
