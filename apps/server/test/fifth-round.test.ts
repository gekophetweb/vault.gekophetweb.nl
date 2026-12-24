import { describe, expect, it } from "vitest";
import { v7 as uuid } from "uuid";
import { KEY_LINK_PAGE } from "../src/teams/routes.js";
import { syncGate } from "../src/security/sync-gate.js";
import { bearer, loginBody, newUser, setup, type Setup } from "./helpers/auth.js";
import { withTestDb } from "./helpers/db.js";
import { call, makeTeam } from "./helpers/team.js";

// Security review 2026-12-24, fifth round.
const { db } = withTestDb();
const HOUR = 3_600_000;
const many = { limit: 1000, windowMs: HOUR };
const OWNER = "owner@example.com";

const signIn = async (s: Setup, authKey: string) => {
  const res = await s.post("/api/auth/login", loginBody(authKey, OWNER));
  expect(res.status).toBe(200);
  return (await res.json()) as { accessToken: string; refreshToken: string; signOutToken: string };
};

describe("requests of a stolen session don't use up the owner's", () => {
  const two = { limit: 2, windowMs: HOUR };
  const id = uuid();
  const cases = [
    ["account-key rows", "keyRotationRows", "PUT", `/api/account/key-rotation/${id}/rows`],
    ["team key changes", "rotate", "POST", `/api/teams/${id}/rotate`],
    ["team notes", "teamNotes", "PUT", `/api/teams/${id}/notes`],
    ["team renames", "teamChange", "PATCH", `/api/teams/${id}`],
    ["member confirms", "teamChange", "POST", `/api/teams/${id}/members/${id}/confirm`],
    ["role changes", "roleChange", "PATCH", `/api/teams/${id}/members/${id}`],
    ["emptying a team's trash", "teamEmptyTrash", "POST", `/api/teams/${id}/empty-trash`],
  ] as const;

  it.each(cases)("%s", async (_name, limit, method, path) => {
    const s = setup(db, { rateLimits: { [limit]: two, login: many } });
    const u = await newUser(s, OWNER);
    const ask = async (auth: Record<string, string>) => (await call(s, method, path, auth, {})).status;
    const stolen = bearer((await signIn(s, u.authKey)).accessToken);
    expect([await ask(stolen), await ask(stolen)]).not.toContain(429);
    expect(await ask(stolen)).toBe(429);
    expect(await ask(u.auth)).not.toBe(429);
  });

  it.each(cases)("%s stay limited per account, however many sessions it has", async (_name, limit, method, path) => {
    const s = setup(db, { rateLimits: { [limit]: two, login: many } });
    const u = await newUser(s, OWNER);
    const answers: boolean[] = [];
    for (let i = 0; i < 4; i++) {
      const auth = bearer((await signIn(s, u.authKey)).accessToken);
      for (let j = 0; j < 2; j++) answers.push((await call(s, method, path, auth, {})).status === 429);
    }
    expect(answers).toEqual([false, false, false, false, false, false, true, true]);
  });
});

describe("a team's key links", () => {
  type Page = { links: { keyVersion: number; linkEnc: string }[]; more: boolean };
  async function longChain(s: Setup) {
    const u = await newUser(s, OWNER);
    const t = await makeTeam(s, u);
    const link = `v1.${"A".repeat(16)}.${"B".repeat(80)}`;
    await db.sql`insert into team_key_links (team_id, key_version, link_enc) select ${t.id}::uuid, n, ${link} from generate_series(2, ${KEY_LINK_PAGE + 11}) n`;
    const get = (since: number) => call(s, "GET", `/api/teams/${t.id}/key-links?since=${since}`, u.auth);
    return { u, t, get, bytes: link.length };
  }

  it("are handed out a page at a time", async () => {
    const { get } = await longChain(setup(db));
    const one = (await (await get(0)).json()) as Page;
    expect([one.links.length, one.links[0]!.keyVersion, one.more]).toEqual([KEY_LINK_PAGE, 2, true]);
    const two = (await (await get(one.links.at(-1)!.keyVersion)).json()) as Page;
    expect([two.links.length, two.links.at(-1)!.keyVersion, two.more]).toEqual([10, KEY_LINK_PAGE + 11, false]);
  });

  it("take a turn and count like a sync, with a share of their own", async () => {
    const gate = syncGate(() => new Date());
    const spent: [string | null, number][] = [];
    let turns = 0;
    let full = false;
    const s = setup(db, {
      syncGate: {
        ...gate,
        enter: async (id) => (turns++, full ? null : gate.enter(id)),
        spend: (_u, _s, space, n) => (spent.push([space, n]), n === 0 || spent.length < 2),
      },
    });
    const { get, t, bytes } = await longChain(s);
    turns = 0;
    spent.length = 0;
    expect((await get(0)).status).toBe(200);
    expect(turns).toBe(1);
    expect(spent).toEqual([[`${t.id}:links`, KEY_LINK_PAGE * bytes]]);
    expect((await get(0)).status).toBe(429);
    full = true;
    expect((await get(0)).status).toBe(429);
  });
});

describe("a session's sign-out token", () => {
  const alive = async (s: Setup, accessToken: string) => (await call(s, "GET", "/api/account/sessions", bearer(accessToken))).status === 200;

  it("ends that session and no other, without a sign-in", async () => {
    const s = setup(db);
    const u = await newUser(s, OWNER);
    const mine = await signIn(s, u.authKey);
    const other = await signIn(s, u.authKey);
    expect((await s.post("/api/auth/end-session", { signOutToken: mine.signOutToken })).status).toBe(204);
    expect(await alive(s, mine.accessToken)).toBe(false);
    expect((await s.post("/api/auth/refresh", { refreshToken: mine.refreshToken })).status).toBe(401);
    expect(await alive(s, other.accessToken)).toBe(true);
    // Again: it is over already.
    expect((await s.post("/api/auth/end-session", { signOutToken: mine.signOutToken })).status).toBe(204);
  });

  it("comes with a refresh too, for a session from before it existed, and stays the same", async () => {
    const s = setup(db);
    const u = await newUser(s, OWNER);
    const mine = await signIn(s, u.authKey);
    const next = (await (await s.post("/api/auth/refresh", { refreshToken: mine.refreshToken })).json()) as { signOutToken: string };
    expect(next.signOutToken).toMatch(/^[0-9a-f-]{36}\.[\w-]{43}$/);
    expect(next.signOutToken).toBe(mine.signOutToken);
  });

  it("is good for nothing else, and can't be made up", async () => {
    const s = setup(db);
    const u = await newUser(s, OWNER);
    const mine = await signIn(s, u.authKey);
    const other = await signIn(s, u.authKey);
    expect(await alive(s, mine.signOutToken)).toBe(false);
    expect((await s.post("/api/auth/refresh", { refreshToken: mine.signOutToken })).status).toBe(401);
    const [sid, tag] = mine.signOutToken.split(".") as [string, string];
    const otherSid = other.signOutToken.split(".")[0]!;
    for (const bad of [`${otherSid}.${tag}`, sid, `${sid}.`, `${sid}.${"A".repeat(tag.length)}`, mine.refreshToken, "", "x.y"]) {
      expect((await s.post("/api/auth/end-session", { signOutToken: bad })).status).toBe(401);
    }
    expect(await alive(s, mine.accessToken)).toBe(true);
    expect(await alive(s, other.accessToken)).toBe(true);
  });
});
