import { describe, expect, it } from "vitest";
import { v7 } from "uuid";
import {
  createAccount,
  createTeamKey,
  decryptTeamRoster,
  deriveRecoveryAuth,
  encryptTeamName,
  encryptTeamRoster,
  generateTotp,
  sealTeamKey,
  toB64url,
} from "@vault/core";
import { FAST, PASSWORD, bearer, loginBody, newUser, refreshed, setup, type Setup } from "./helpers/auth.js";
import { purgeDeleted } from "../src/vault/purge.js";
import { withTestDb } from "./helpers/db.js";

const { db } = withTestDb();

type U = Awaited<ReturnType<typeof newUser>>;
const call = (s: Setup, method: string, path: string, h: Record<string, string>, body?: unknown) =>
  s.app.request(path, {
    method,
    headers: { "content-type": "application/json", ...h },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

async function createBody(u: U, name = "Team") {
  const id = v7();
  const ref = { teamId: id, keyVersion: 1 };
  const key = createTeamKey();
  return {
    id,
    key,
    body: {
      id,
      nameEnc: await encryptTeamName(key, ref, name),
      wrappedTeamKey: await sealTeamKey(key, u.keys.publicKey, ref, u.userId),
      rosterEnc: await encryptTeamRoster(key, ref, { members: [{ userId: u.userId, publicKey: toB64url(u.keys.publicKey) }] }),
    },
  };
}
async function makeTeam(s: Setup, u: U, name?: string) {
  const t = await createBody(u, name);
  const res = await call(s, "POST", "/api/teams", u.auth, t.body);
  expect(res.status).toBe(201);
  return t;
}
const code = async (r: Response) => ((await r.json()) as { code: string }).code;

describe("teams", () => {
  it("create then list shows an admin, confirmed team with the sealed key", async () => {
    const s = setup(db);
    const u = await newUser(s, "a@example.com");
    const t = await makeTeam(s, u);
    const res = await call(s, "GET", "/api/teams", u.auth);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { teams: Record<string, unknown>[]; invites: unknown[] };
    expect(body.invites).toEqual([]);
    expect(body.teams).toEqual([
      {
        id: t.id,
        nameEnc: t.body.nameEnc,
        role: "admin",
        status: "confirmed",
        keyVersion: 1,
        wrappedTeamKey: t.body.wrappedTeamKey,
        rotationPending: false,
        memberCount: 1,
        notesEnc: null,
        rosterEnc: t.body.rosterEnc,
        createdAt: expect.any(String),
      },
    ]);
    // The roster is stored as sent: ciphertext the creator alone could have built.
    const [row] = await db.sql`select roster_enc from teams where id = ${t.id}`;
    expect(row!.roster_enc).toBe(t.body.rosterEnc);
    expect(await decryptTeamRoster(t.key, { teamId: t.id, keyVersion: 1 }, t.body.rosterEnc)).toEqual({
      members: [{ userId: u.userId, publicKey: toB64url(u.keys.publicKey) }],
    });
  });

  it("create without a roster, or with a malformed one, answers 400", async () => {
    const s = setup(db);
    const u = await newUser(s, "a@example.com");
    const t = await createBody(u);
    const without: Record<string, unknown> = { ...t.body };
    delete without.rosterEnc;
    expect((await call(s, "POST", "/api/teams", u.auth, without)).status).toBe(400);
    expect((await call(s, "POST", "/api/teams", u.auth, { ...t.body, rosterEnc: "s1.nope" })).status).toBe(400);
    expect(await db.sql`select 1 from teams where id = ${t.id}`).toHaveLength(0);
  });

  it("rejects a malformed sealed key", async () => {
    const s = setup(db);
    const u = await newUser(s, "a@example.com");
    const t = await createBody(u);
    const res = await call(s, "POST", "/api/teams", u.auth, { ...t.body, wrappedTeamKey: "v1.AAAAAAAAAAAAAAAA.xx" });
    expect(res.status).toBe(400);
  });

  it("a 21st team answers 400 limit", async () => {
    const s = setup(db);
    const u = await newUser(s, "a@example.com");
    for (let i = 0; i < 20; i++) await makeTeam(s, u);
    const res = await call(s, "POST", "/api/teams", u.auth, (await createBody(u)).body);
    expect(res.status).toBe(400);
    expect(await code(res)).toBe("limit");
  });

  it("a user without keys answers 409 no_keys", async () => {
    const s = setup(db);
    const acct = await createAccount(PASSWORD, FAST);
    const recoveryAuth = await deriveRecoveryAuth(acct.secrets.recoveryKey);
    const { keys, ...rest } = acct.registration;
    void keys;
    expect((await s.post("/api/auth/register", { email: "nk@example.com", ...rest, recoveryAuth })).status).toBe(201);
    const m = /verify\?token=([A-Za-z0-9_-]+)/.exec(s.mailer.sent.at(-1)!.text);
    expect((await s.post("/api/auth/verify-email", { token: m![1]!, authKey: rest.authKey })).status).toBe(204);
    const login = await s.post("/api/auth/login", loginBody(rest.authKey, "nk@example.com"));
    const auth = bearer(((await login.json()) as { accessToken: string }).accessToken);
    const other = await newUser(s, "other@example.com");
    const res = await call(s, "POST", "/api/teams", auth, (await createBody(other)).body);
    expect(res.status).toBe(409);
    expect(await code(res)).toBe("no_keys");
  });

  it("a duplicate team id answers 409 conflict", async () => {
    const s = setup(db);
    const u = await newUser(s, "a@example.com");
    const t = await makeTeam(s, u);
    const res = await call(s, "POST", "/api/teams", u.auth, t.body);
    expect(res.status).toBe(409);
    expect(await code(res)).toBe("conflict");
  });

  describe("rename", () => {
    it("admin renames; a stale keyVersion answers 409", async () => {
      const s = setup(db);
      const u = await newUser(s, "a@example.com");
      const t = await makeTeam(s, u);
      const nameEnc = await encryptTeamName(t.key, { teamId: t.id, keyVersion: 1 }, "Renamed");
      const ok = await call(s, "PATCH", `/api/teams/${t.id}`, u.auth, { nameEnc, keyVersion: 1 });
      expect(ok.status).toBe(200);
      expect(((await ok.json()) as { nameEnc: string }).nameEnc).toBe(nameEnc);
      const stale = await call(s, "PATCH", `/api/teams/${t.id}`, u.auth, { nameEnc, keyVersion: 2 });
      expect(stale.status).toBe(409);
    });

    it("a non-member and a plain member get 404", async () => {
      const s = setup(db);
      const a = await newUser(s, "a@example.com");
      const b = await newUser(s, "b@example.com");
      const t = await makeTeam(s, a);
      const body = { nameEnc: t.body.nameEnc, keyVersion: 1 };
      const stranger = await call(s, "PATCH", `/api/teams/${t.id}`, b.auth, body);
      expect(stranger.status).toBe(404);
      expect(await code(stranger)).toBe("not_found");
      await db.sql`insert into team_members (team_id, user_id, role, status, wrapped_team_key, key_version)
        values (${t.id}, ${b.userId}, 'member', 'confirmed', ${t.body.wrappedTeamKey}, 1)`;
      expect((await call(s, "PATCH", `/api/teams/${t.id}`, b.auth, body)).status).toBe(404);
    });
  });

  describe("delete", () => {
    it("a non-member and a plain member get 404", async () => {
      const s = setup(db);
      const a = await newUser(s, "a@example.com");
      const b = await newUser(s, "b@example.com");
      const t = await makeTeam(s, a);
      expect((await call(s, "DELETE", `/api/teams/${t.id}`, b.auth, { authKey: "x" })).status).toBe(404);
      await db.sql`insert into team_members (team_id, user_id, role, status, wrapped_team_key, key_version)
        values (${t.id}, ${b.userId}, 'member', 'confirmed', ${t.body.wrappedTeamKey}, 1)`;
      expect((await call(s, "DELETE", `/api/teams/${t.id}`, b.auth, { authKey: "x" })).status).toBe(404);
    });

    it("a wrong authKey answers 401 and keeps the team", async () => {
      const s = setup(db);
      const u = await newUser(s, "a@example.com");
      const t = await makeTeam(s, u);
      const res = await call(s, "DELETE", `/api/teams/${t.id}`, u.auth, { authKey: "wrong" });
      expect(res.status).toBe(401);
      expect(await db.sql`select 1 from teams where id = ${t.id}`).toHaveLength(1);
    });

    it("the right authKey answers 204 and removes the team's items and folders", async () => {
      const s = setup(db);
      const u = await newUser(s, "a@example.com");
      const t = await makeTeam(s, u);
      await db.sql`insert into folders (id, team_id, name_enc, revision) values (${v7()}, ${t.id}, 'v1.x.y', 1)`;
      await db.sql`insert into items (id, team_id, wrapped_item_key, payload_enc, revision) values (${v7()}, ${t.id}, 'v1.x.y', 'v1.x.y', 1)`;
      const res = await call(s, "DELETE", `/api/teams/${t.id}`, u.auth, { authKey: u.authKey });
      expect(res.status).toBe(204);
      expect(await db.sql`select 1 from teams where id = ${t.id}`).toHaveLength(0);
      expect(await db.sql`select 1 from items where team_id = ${t.id}`).toHaveLength(0);
      expect(await db.sql`select 1 from folders where team_id = ${t.id}`).toHaveLength(0);
    });
  });

  it("the check constraint rejects an item in both spaces or in neither", async () => {
    const s = setup(db);
    const u = await newUser(s, "a@example.com");
    const t = await makeTeam(s, u);
    await expect(
      db.sql`insert into items (id, user_id, team_id, wrapped_item_key, payload_enc, revision)
        values (${v7()}, ${u.userId}, ${t.id}, 'v1.x.y', 'v1.x.y', 1)`,
    ).rejects.toThrow();
    await expect(
      db.sql`insert into items (id, wrapped_item_key, payload_enc, revision) values (${v7()}, 'v1.x.y', 'v1.x.y', 1)`,
    ).rejects.toThrow();
  });

  describe("database constraints (migration 0011)", () => {
    const enc = "v1.x.y";
    async function twoTeams() {
      const s = setup(db);
      const u = await newUser(s, "a@example.com");
      const v = await newUser(s, "b@example.com");
      const t1 = await makeTeam(s, u);
      const t2 = await makeTeam(s, u);
      const f1 = v7();
      const pf = v7();
      await db.sql`insert into folders (id, team_id, name_enc, revision) values (${f1}, ${t1.id}, ${enc}, 1)`;
      await db.sql`insert into folders (id, user_id, name_enc, revision) values (${pf}, ${u.userId}, ${enc}, 1)`;
      return { u, v, t1, t2, f1, pf };
    }

    it("a team item or folder can only sit in a folder of the same team", async () => {
      const { t1, t2, f1, pf } = await twoTeams();
      // Same team: fine.
      await db.sql`insert into items (id, team_id, folder_id, wrapped_item_key, payload_enc, revision) values (${v7()}, ${t1.id}, ${f1}, ${enc}, ${enc}, 1)`;
      await db.sql`insert into folders (id, team_id, parent_id, name_enc, revision) values (${v7()}, ${t1.id}, ${f1}, ${enc}, 1)`;
      // Another team's folder, or a personal one: refused.
      for (const folder of [f1, pf]) {
        const team = folder === f1 ? t2.id : t1.id;
        await expect(
          db.sql`insert into items (id, team_id, folder_id, wrapped_item_key, payload_enc, revision) values (${v7()}, ${team}, ${folder}, ${enc}, ${enc}, 1)`,
        ).rejects.toThrow(/foreign key/);
        await expect(
          db.sql`insert into folders (id, team_id, parent_id, name_enc, revision) values (${v7()}, ${team}, ${folder}, ${enc}, 1)`,
        ).rejects.toThrow(/foreign key/);
      }
      // Moving an existing team item under another team's folder is refused too.
      const it1 = v7();
      await db.sql`insert into items (id, team_id, wrapped_item_key, payload_enc, revision) values (${it1}, ${t2.id}, ${enc}, ${enc}, 1)`;
      await expect(db.sql`update items set folder_id = ${f1} where id = ${it1}`).rejects.toThrow(/foreign key/);
    });

    it("a personal item or folder can only sit in a folder of the same user", async () => {
      const { u, v, f1, pf } = await twoTeams();
      await db.sql`insert into items (id, user_id, folder_id, wrapped_item_key, payload_enc, revision) values (${v7()}, ${u.userId}, ${pf}, ${enc}, ${enc}, 1)`;
      for (const [owner, folder] of [[v.userId, pf], [u.userId, f1]] as const) {
        await expect(
          db.sql`insert into items (id, user_id, folder_id, wrapped_item_key, payload_enc, revision) values (${v7()}, ${owner}, ${folder}, ${enc}, ${enc}, 1)`,
        ).rejects.toThrow(/foreign key/);
        await expect(
          db.sql`insert into folders (id, user_id, parent_id, name_enc, revision) values (${v7()}, ${owner}, ${folder}, ${enc}, 1)`,
        ).rejects.toThrow(/foreign key/);
      }
    });

    it("team_members.role and status only take the known values; user_id is indexed", async () => {
      const { v, t1 } = await twoTeams();
      await expect(
        db.sql`insert into team_members (team_id, user_id, role, status) values (${t1.id}, ${v.userId}, ${"owner"}, ${"accepted"})`,
      ).rejects.toThrow(/check constraint/);
      await expect(
        db.sql`insert into team_members (team_id, user_id, role, status) values (${t1.id}, ${v.userId}, ${"member"}, ${"invited"})`,
      ).rejects.toThrow(/check constraint/);
      const idx = await db.sql`select indexdef from pg_indexes where tablename = 'team_members'`;
      expect(idx.map((r) => String(r.indexdef))).toContainEqual(expect.stringMatching(/\(user_id\)$/));
    });
  });

  it("audits team_created, team_renamed and team_deleted", async () => {
    const s = setup(db);
    const u = await newUser(s, "a@example.com");
    const t = await makeTeam(s, u);
    const nameEnc = await encryptTeamName(t.key, { teamId: t.id, keyVersion: 1 }, "R");
    expect((await call(s, "PATCH", `/api/teams/${t.id}`, u.auth, { nameEnc, keyVersion: 1 })).status).toBe(200);
    const rows = async (event: string) =>
      db.sql`select team_id from audit_log where user_id = ${u.userId} and event = ${event}`;
    expect(await rows("team_created")).toEqual([{ team_id: t.id }]);
    expect(await rows("team_renamed")).toEqual([{ team_id: t.id }]);
    expect((await call(s, "DELETE", `/api/teams/${t.id}`, u.auth, { authKey: u.authKey })).status).toBe(204);
    expect(await rows("team_deleted")).toEqual([{ team_id: t.id }]);
  });

  it("team rows stay out of the personal sync", async () => {
    const s = setup(db);
    const u = await newUser(s, "a@example.com");
    const t = await makeTeam(s, u);
    await db.sql`insert into items (id, team_id, wrapped_item_key, payload_enc, revision) values (${v7()}, ${t.id}, 'v1.x.y', 'v1.x.y', 1)`;
    const res = await call(s, "GET", "/api/sync", u.auth);
    expect(((await res.json()) as { items: unknown[] }).items).toEqual([]);
  });
  it("an accepted member is 404 on PATCH and DELETE and sees the team without name or key", async () => {
    const s = setup(db);
    const a = await newUser(s, "a@example.com");
    const b = await newUser(s, "b@example.com");
    const t = await makeTeam(s, a);
    await db.sql`insert into team_members (team_id, user_id, role, status) values (${t.id}, ${b.userId}, 'member', 'accepted')`;
    expect((await call(s, "PATCH", `/api/teams/${t.id}`, b.auth, { nameEnc: t.body.nameEnc, keyVersion: 1 })).status).toBe(404);
    expect((await call(s, "DELETE", `/api/teams/${t.id}`, b.auth, { authKey: b.authKey })).status).toBe(404);
    const list = (await (await call(s, "GET", "/api/teams", b.auth)).json()) as { teams: Record<string, unknown>[] };
    expect(list.teams).toHaveLength(1);
    // An accepted member learns nothing about the team beyond its id and their own role.
    expect(list.teams[0]).toMatchObject({
      id: t.id,
      status: "accepted",
      nameEnc: null,
      wrappedTeamKey: null,
      memberCount: null,
      rotationPending: null,
      keyVersion: null,
      rosterEnc: null,
      notesEnc: null,
    });
  });

  it("the 404 is identical for a non-member, a plain member, an accepted member and a missing team", async () => {
    const s = setup(db);
    const a = await newUser(s, "a@example.com");
    const stranger = await newUser(s, "s@example.com");
    const member = await newUser(s, "m@example.com");
    const accepted = await newUser(s, "x@example.com");
    const t = await makeTeam(s, a);
    await db.sql`insert into team_members (team_id, user_id, role, status, wrapped_team_key, key_version)
      values (${t.id}, ${member.userId}, 'member', 'confirmed', ${t.body.wrappedTeamKey}, 1)`;
    await db.sql`insert into team_members (team_id, user_id, role, status) values (${t.id}, ${accepted.userId}, 'member', 'accepted')`;
    const seen = async (u: U, id: string, method: string) => {
      const body = method === "PATCH" ? { nameEnc: t.body.nameEnc, keyVersion: 1 } : { authKey: u.authKey };
      const r = await call(s, method, `/api/teams/${id}`, u.auth, body);
      return { status: r.status, body: await r.text() };
    };
    for (const method of ["PATCH", "DELETE"]) {
      const results = [
        await seen(stranger, t.id, method),
        await seen(member, t.id, method),
        await seen(accepted, t.id, method),
        await seen(a, v7(), method),
      ];
      expect(results[0]!.status).toBe(404);
      for (const r of results) expect(r).toEqual(results[0]);
    }
  });

  it("delete with 2FA: missing code is totp_required, a wrong one totp_invalid, the right one 204", async () => {
    const s = setup(db);
    const u = await newUser(s, "a@example.com");
    const t = await makeTeam(s, u);
    const setupRes = await s.post("/api/account/2fa/setup", { authKey: u.authKey }, u.auth);
    const { secret } = (await setupRes.json()) as { secret: string };
    const cfg = { secret, algorithm: "SHA1", digits: 6, period: 30 } as const;
    expect((await s.post("/api/account/2fa/enable", { code: await generateTotp(cfg, s.now.t) }, u.auth)).status).toBe(204);
    s.now.t += 31_000;
    const auth = await refreshed(s, u.refreshToken);
    const del = (body: unknown) => call(s, "DELETE", `/api/teams/${t.id}`, auth, body);
    const missing = await del({ authKey: u.authKey });
    expect(missing.status).toBe(401);
    expect(await code(missing)).toBe("totp_required");
    const wrong = await del({ authKey: u.authKey, totpCode: "d3JvbmcK" });
    expect(wrong.status).toBe(401);
    expect(await code(wrong)).toBe("totp_invalid");
    expect(await db.sql`select 1 from teams where id = ${t.id}`).toHaveLength(1);
    expect((await del({ authKey: u.authKey, totpCode: await generateTotp(cfg, s.now.t) })).status).toBe(204);
  });

  it("delete with 2FA: wrong codes from many networks lock account changes, and the owner is told once (review 4)", async () => {
    const s = setup(db);
    const u = await newUser(s, "a@example.com");
    const t = await makeTeam(s, u);
    const setupRes = await s.post("/api/account/2fa/setup", { authKey: u.authKey }, u.auth);
    const { secret } = (await setupRes.json()) as { secret: string };
    const cfg = { secret, algorithm: "SHA1", digits: 6, period: 30 } as const;
    expect((await s.post("/api/account/2fa/enable", { code: await generateTotp(cfg, s.now.t) }, u.auth)).status).toBe(204);
    s.now.t += 31_000;
    const auth = await refreshed(s, u.refreshToken);
    const del = (i: number, totpCode: string) =>
      call(s, "DELETE", `/api/teams/${t.id}`, { ...auth, "cf-connecting-ip": `198.51.${i}.7` }, { authKey: u.authKey, totpCode });
    for (let i = 0; i < 5; i++) expect(await code(await del(i, "000000"))).toBe("totp_invalid");
    expect((await del(9, await generateTotp(cfg, s.now.t))).status).toBe(423);
    expect(await db.sql`select 1 from teams where id = ${t.id}`).toHaveLength(1);
    expect(s.mailer.sent.filter((m) => m.subject === "Someone is trying to change your vault account")).toHaveLength(1);
  });

  it("delete is rate limited per account (review 4)", async () => {
    const s = setup(db, { rateLimits: { accountChange: { limit: 2, windowMs: 3_600_000 } } });
    const u = await newUser(s, "a@example.com");
    const t = await makeTeam(s, u);
    const del = () => call(s, "DELETE", `/api/teams/${t.id}`, u.auth, { authKey: "wrong" });
    expect((await del()).status).toBe(401);
    expect((await del()).status).toBe(401);
    expect((await del()).status).toBe(429);
  });

  it("purgeDeleted purges team tombstones into the team's purged_revision, not the user's", async () => {
    const s = setup(db);
    const u = await newUser(s, "a@example.com");
    const t = await makeTeam(s, u);
    const old = "2025-01-01T00:00:00Z";
    await db.sql`insert into items (id, team_id, wrapped_item_key, payload_enc, revision, deleted_at)
      values (${v7()}, ${t.id}, 'v1.x.y', 'v1.x.y', 1, ${old}::timestamptz)`;
    await db.sql`insert into folders (id, team_id, name_enc, revision, deleted_at)
      values (${v7()}, ${t.id}, 'v1.x.y', 1, ${old}::timestamptz)`;
    expect(await purgeDeleted(db, new Date(s.now.t))).toBe(2);
    expect(await db.sql`select 1 from items where team_id = ${t.id}`).toHaveLength(0);
    expect(await db.sql`select 1 from folders where team_id = ${t.id}`).toHaveLength(0);
    expect(Number((await db.sql`select purged_revision from teams where id = ${t.id}`)[0]!.purged_revision)).toBe(1);
    expect(Number((await db.sql`select purged_revision from users where id = ${u.userId}`)[0]!.purged_revision)).toBe(0);
  });
});

it("a password changed while a team delete runs with the old one stops the delete (security review 2026-12-23)", async () => {
  const s = setup(db);
  const u = await newUser(s, "admin@example.com");
  const t = await makeTeam(s, u);
  let running!: Promise<Response>;
  await db.sql.begin(async (tx) => {
    await tx`update users set auth_hash = 'changed' where id = ${u.userId}`;
    running = Promise.resolve(call(s, "DELETE", `/api/teams/${t.id}`, u.auth, { authKey: u.authKey }));
    // Long enough for the old password to be checked.
    await Promise.race([running, new Promise((r) => setTimeout(r, 2_000))]);
  });
  const res = await running;
  expect(res.status).toBe(409);
  expect(await db.sql`select id from teams`).toHaveLength(1);
});
