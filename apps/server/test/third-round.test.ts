import { afterEach, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { v7 as uuid } from "uuid";
import { ACCOUNT_UPLOADS_PER_SESSION } from "../src/security/uploads.js";
import { retrying } from "../src/db/transactions.js";
import { hostLookup } from "../src/teams/ip-allowlist.js";
import { newUser, setup } from "./helpers/auth.js";
import { withTestDb } from "./helpers/db.js";
import { call, makeTeam, type U } from "./helpers/team.js";

// Security review 2026-12-23, third round.
const { db } = withTestDb();
const ENC = "v1.AAAAAAAAAAAAAAAA.xx";
const item = { baseRevision: null, folderId: null, accountKeyVersion: 1, wrappedItemKey: ENC, payloadEnc: ENC };
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Connections of this database that are inside a transaction and wait for the app, not for Postgres. */
const heldConnections = async () =>
  Number((await db.sql`select count(*)::int as n from pg_stat_activity where datname = current_database() and state = 'idle in transaction'`)[0]!.n);

describe("host names in an allowlist", () => {
  const restore = hostLookup.resolve;
  afterEach(() => { hostLookup.resolve = restore; hostLookup.clear(); });
  const IP = "203.0.113.10";
  const NAME = "h.example.com";

  async function world() {
    const s = setup(db);
    const admin = await newUser(s, "admin@example.com");
    const team = await makeTeam(s, admin);
    const auth = { ...admin.auth, "cf-connecting-ip": IP };
    hostLookup.resolve = async (_h, f) => (f === 4 ? [IP] : []);
    expect((await call(s, "PUT", `/api/teams/${team.id}/ip-allowlist`, auth, { entries: [NAME], previous: [] })).status).toBe(200);
    hostLookup.clear();
    return { s, team, auth };
  }

  it("are looked up without a database connection, on every kind of request", async () => {
    const { s, team, auth } = await world();
    const requests: [string, string, unknown?][] = [
      ["GET", `/api/teams/${team.id}/sync`],
      ["GET", "/api/sync"],
      ["GET", "/api/teams"],
      ["PATCH", `/api/teams/${team.id}`, { nameEnc: ENC, keyVersion: 1 }],
      ["PUT", `/api/items/${uuid()}`, { ...item, teamId: team.id, keyVersion: 1 }],
      ["POST", `/api/items/${uuid()}/move-to-team`, { teamId: team.id, baseRevision: 1, folderId: null, keyVersion: 1, wrappedItemKey: ENC, payloadEnc: ENC }],
    ];
    for (const [method, path, body] of requests) {
      let answer: (addresses: string[]) => void = () => undefined;
      let asked = false;
      hostLookup.clear();
      hostLookup.resolve = () => ((asked = true), new Promise((r) => (answer = r)));
      const res = Promise.resolve(call(s, method, path, auth, body));
      for (let i = 0; i < 100 && !asked; i++) await pause(10);
      expect(asked, path).toBe(true);
      await pause(30);
      expect(await heldConnections(), path).toBe(0);
      answer([IP]);
      // The answer counts: the caller is let in.
      expect([200, 201, 404], path).toContain((await res).status);
    }
  });

  it("one that doesn't answer lets nobody in, and ends", async () => {
    const { s, team, auth } = await world();
    hostLookup.resolve = () => new Promise(() => undefined);
    expect((await call(s, "GET", `/api/teams/${team.id}/sync`, auth)).status).toBe(403);
  });
});

describe("the allowed networks", () => {
  it("are only saved by someone who says which list they changed", async () => {
    const s = setup(db);
    const admin = await newUser(s, "admin@example.com");
    const team = await makeTeam(s, admin);
    const auth = { ...admin.auth, "cf-connecting-ip": "203.0.113.9" };
    expect((await call(s, "PUT", `/api/teams/${team.id}/ip-allowlist`, auth, { entries: ["203.0.113.9"] })).status).toBe(400);
    expect((await call(s, "PUT", `/api/teams/${team.id}/ip-allowlist`, auth, { entries: ["203.0.113.9"], previous: [] })).status).toBe(200);
  });
});

describe("a session signed out while its request waits", () => {
  /** Runs `request` while something else holds `table`'s row `id`, and signs the session out before it goes on. */
  async function during(who: U, table: "users" | "teams", id: string, request: () => Response | Promise<Response>): Promise<number> {
    let res: Promise<Response>;
    await db.orm.transaction(async (tx) => {
      await tx.execute(sql`select 1 from ${sql.identifier(table)} where id = ${id} for update`);
      res = Promise.resolve(request());
      await pause(300);
      await db.sql`update sessions set revoked_at = now() where user_id = ${who.userId}`;
    });
    return (await res!).status;
  }

  it("changes nothing", async () => {
    const s = setup(db);
    const back = (u: U) => db.sql`update sessions set revoked_at = null where user_id = ${u.userId}`;
    const u = await newUser(s, "a@example.com");
    const team = await makeTeam(s, u);
    const id = uuid();
    expect(await during(u, "users", u.userId, () => call(s, "PUT", `/api/items/${id}`, u.auth, item))).toBe(401);
    expect(await db.sql`select 1 from items where id = ${id}`).toHaveLength(0);
    await back(u);
    expect(await during(u, "users", u.userId, () => call(s, "PUT", "/api/account/space-list", u.auth, { baseRevision: 0, enc: ENC, accountKeyVersion: 1 }))).toBe(401);
    expect((await db.sql`select space_list_enc as e from users where id = ${u.userId}`)[0]!.e).toBeNull();
    await back(u);
    expect(await during(u, "teams", team.id, () => call(s, "PATCH", `/api/teams/${team.id}`, u.auth, { nameEnc: ENC, keyVersion: 1 }))).toBe(401);
    expect((await db.sql`select name_enc as e from teams where id = ${team.id}`)[0]!.e).not.toBe(ENC);
    await back(u);
    expect(await during(u, "teams", team.id, () => call(s, "POST", `/api/teams/${team.id}/invites`, u.auth, { email: "x@example.com" }))).toBe(401);
    expect(await db.sql`select 1 from team_invites`).toHaveLength(0);
    await back(u);
    // Signed in again (as here), the same request goes in.
    expect((await call(s, "PUT", `/api/items/${id}`, u.auth, item)).status).toBe(201);
  });
});

describe("two changes that wait for each other", () => {
  it("both go in", async () => {
    const s = setup(db);
    const a = await newUser(s, "a@example.com");
    const b = await newUser(s, "b@example.com");
    const safe = retrying(db);
    let met = 0;
    const lock = (first: string, second: string) =>
      safe.orm.transaction(async (tx) => {
        await tx.execute(sql`update users set revision = revision + 1 where id = ${first}`);
        met++;
        for (let i = 0; i < 200 && met < 2; i++) await pause(5);
        await tx.execute(sql`update users set revision = revision + 1 where id = ${second}`);
      });
    const before = await db.sql`select sum(revision)::int as n from users`;
    await Promise.all([lock(a.userId, b.userId), lock(b.userId, a.userId)]);
    expect((await db.sql`select sum(revision)::int as n from users`)[0]!.n).toBe(before[0]!.n + 4);
  });
});

describe("account uploads", () => {
  /** A body without a stated length that sends one piece and never ends. */
  const hanging = () => {
    let sent = false;
    return new ReadableStream<Uint8Array>({ pull: (ctl) => (sent ? new Promise(() => undefined) : ((sent = true), ctl.enqueue(new Uint8Array(1000)))) }, { highWaterMark: 0 });
  };

  it("that never end are few per session, and are cut off; someone else's go on", async () => {
    const s = setup(db);
    const u = await newUser(s, "a@example.com");
    const other = await newUser(s, "b@example.com");
    for (const path of ["/api/account/key-rotation/x/commit", "/api/account/space-list"]) {
      const method = path.endsWith("commit") ? "POST" : "PUT";
      const send = () => Promise.resolve(s.app.request(path, { method, headers: { "content-type": "application/json", ...u.auth }, body: hanging(), duplex: "half" } as RequestInit));
      const held = Array.from({ length: ACCOUNT_UPLOADS_PER_SESSION }, send);
      const started = Date.now();
      await pause(100);
      const more = await Promise.race([send(), pause(2_000)]);
      expect((more as Response | undefined)?.status, path).toBe(429);
      expect((await call(s, "PUT", "/api/account/space-list", other.auth, { baseRevision: 999, enc: ENC, accountKeyVersion: 1 })).status).toBe(409);
      for (const r of await Promise.all(held)) expect([408, 429], path).toContain(r.status);
      expect(Date.now() - started, path).toBeLessThan(9_000);
    }
    // Their places are free again.
    expect((await call(s, "PUT", "/api/account/space-list", u.auth, { baseRevision: 999, enc: ENC, accountKeyVersion: 1 })).status).toBe(409);
  });

  it("over the limit are refused before they are read", async () => {
    const s = setup(db);
    const u = await newUser(s, "a@example.com");
    const res = await s.app.request("/api/account/space-list", { method: "PUT", headers: { ...u.auth, "content-type": "application/json", "content-length": "600000" }, body: "x".repeat(600_000) });
    expect(res.status).toBe(413);
  });
});
