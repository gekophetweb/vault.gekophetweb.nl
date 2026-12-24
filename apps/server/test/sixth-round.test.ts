import { describe, expect, it } from "vitest";
import { v7 as uuid } from "uuid";
import { SMALL_SYNC_BYTES, SYNC_BYTES_PER_HOUR, SYNC_RESERVE_PER_HOUR, syncGate } from "../src/security/sync-gate.js";
import { bearer, loginBody, newUser, setup, type Setup } from "./helpers/auth.js";
import { withTestDb } from "./helpers/db.js";
import { call, makeTeam } from "./helpers/team.js";

// Security review 2026-12-24, sixth round.
const { db } = withTestDb();
const OWNER = "owner@example.com";

const signIn = async (s: Setup, authKey: string) => {
  const res = await s.post("/api/auth/login", loginBody(authKey, OWNER));
  expect(res.status).toBe(200);
  const t = (await res.json()) as { accessToken: string; signOutToken: string };
  return { auth: bearer(t.accessToken), sessionId: t.signOutToken.split(".")[0]! };
};

describe("the bytes a stolen session syncs", () => {
  it("don't stop the owner's full sync, team list, or a team's sync, lists and key links", async () => {
    const now = Date.parse("2026-01-01T00:00:00Z");
    const gate = syncGate(() => new Date(now));
    const s = setup(db, { syncGate: gate });
    const u = await newUser(s, OWNER);
    const team = await makeTeam(s, u);
    const enc = "v1.AAAAAAAAAAAAAAAA.xx";
    const put = (teamId?: string) =>
      call(s, "PUT", `/api/items/${uuid()}`, u.auth, {
        baseRevision: null, folderId: null, wrappedItemKey: enc, payloadEnc: enc,
        ...(teamId ? { teamId, keyVersion: 1 } : { accountKeyVersion: 1 }),
      });
    expect((await put()).status).toBe(201);
    expect((await put(team.id)).status).toBe(201);
    await db.sql`insert into team_key_links (team_id, key_version, link_enc) values (${team.id}::uuid, 2, ${enc})`;
    await db.sql`insert into team_rosters (team_id, seq, key_version, roster_enc) values (${team.id}::uuid, 1, 1, ${enc})`;

    const thief = await signIn(s, u.authKey);
    const paths = ["/api/sync", "/api/teams", `/api/teams/${team.id}/sync`, `/api/teams/${team.id}/rosters?since=0`, `/api/teams/${team.id}/key-links?since=0`];
    // The thief uses up all their session may have, for every space.
    for (const space of [null, "teams", team.id, `${team.id}:rosters`, `${team.id}:links`]) {
      expect(gate.spend(u.userId, thief.sessionId, space, SYNC_BYTES_PER_HOUR)).toBe(true);
      for (let i = 0; i < SYNC_RESERVE_PER_HOUR / SMALL_SYNC_BYTES; i++) gate.spend(u.userId, thief.sessionId, space, SMALL_SYNC_BYTES);
    }
    const ask = async (auth: Record<string, string>) => {
      const out: number[] = [];
      for (const p of paths) out.push((await call(s, "GET", p, auth)).status);
      return out;
    };
    expect(await ask(thief.auth)).toEqual([429, 429, 429, 429, 429]);
    expect(await ask(u.auth)).toEqual([200, 200, 200, 200, 200]);
  });
});

describe("requests another website makes a visitor's browser send", () => {
  const body = (email: string) => JSON.stringify({ email, authKey: Buffer.alloc(32, 7).toString("base64url"), deviceName: "x", deviceType: "web" });
  const attempts = async () => Number((await db.sql`select count(*) as n from login_attempts`)[0]!.n);

  // What a page can send without asking the server first (no CORS preflight): these types, or none at all.
  it.each(["text/plain;charset=UTF-8", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x", "text/plain; application/json", null])(
    "of type %s are refused before they count against the owner",
    async (type) => {
      const s = setup(db);
      const u = await newUser(s, OWNER);
      const before = await attempts();
      for (const path of ["login", "prelogin", "register", "recover/challenge", "recover", "refresh", "end-session"]) {
        for (let i = 0; i < 12; i++) {
          const res = await s.app.request(`/api/auth/${path}`, { method: "POST", headers: type === null ? {} : { "content-type": type }, body: new TextEncoder().encode(body(OWNER)) });
          expect([path, res.status]).toEqual([path, 415]);
        }
      }
      expect(await attempts()).toBe(before);
      // Nor against the rate limits of the network they come from.
      expect((await s.post("/api/auth/login", loginBody(u.authKey, OWNER))).status).toBe(200);
    },
  );

  it("JSON with a charset, and a sign-out without a body, still go", async () => {
    const s = setup(db);
    const u = await newUser(s, OWNER);
    const res = await s.app.request("/api/auth/login", { method: "POST", headers: { "content-type": "Application/JSON; charset=utf-8" }, body: JSON.stringify(loginBody(u.authKey, OWNER)) });
    expect(res.status).toBe(200);
    expect((await s.app.request("/api/auth/logout", { method: "POST", headers: u.auth })).status).toBe(204);
    // As the web app sends it after a reload: the 401 makes it refresh and send it again.
    expect((await s.app.request("/api/auth/logout", { method: "POST" })).status).toBe(401);
  });
});
