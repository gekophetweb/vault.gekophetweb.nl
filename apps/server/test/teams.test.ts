import { describe, expect, it } from "vitest";
import { v7 } from "uuid";
import { createAccount, createTeamKey, deriveRecoveryAuth, encryptTeamName, sealTeamKey } from "@vault/core";
import { FAST, PASSWORD, bearer, loginBody, newUser, setup, type Setup } from "./helpers/auth.js";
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
      },
    ]);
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
    expect((await s.post("/api/auth/verify-email", { token: m![1]! })).status).toBe(204);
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
    // audit_log.team_id is ON DELETE SET NULL, so the deletion event survives with the id cleared.
    expect(await rows("team_deleted")).toHaveLength(1);
  });

  it("team rows stay out of the personal sync", async () => {
    const s = setup(db);
    const u = await newUser(s, "a@example.com");
    const t = await makeTeam(s, u);
    await db.sql`insert into items (id, team_id, wrapped_item_key, payload_enc, revision) values (${v7()}, ${t.id}, 'v1.x.y', 'v1.x.y', 1)`;
    const res = await call(s, "GET", "/api/sync", u.auth);
    expect(((await res.json()) as { items: unknown[] }).items).toEqual([]);
  });
});
