import { afterAll, describe, expect, it } from "vitest";
import { v7 as uuid } from "uuid";
import { ACCOUNT_LIMIT_FACTOR } from "../src/security/rate-limit.js";
import { RESENT_BYTES_PER_HOUR, WRITTEN_BYTES_PER_HOUR, syncGate } from "../src/security/sync-gate.js";
import { bearer, loginBody, newUser, setup } from "./helpers/auth.js";
import { withTestDb } from "./helpers/db.js";
import { call } from "./helpers/team.js";

// Security review 2026-12-26, eleventh round, finding 3: what round ten's limit on rewritten rows let through.
const { db } = withTestDb();
const HEAD = "v1.AAAAAAAAAAAAAAAA.";
const size = async () => Number((await db.sql`select pg_total_relation_size('folders') n`)[0]!.n);
// The table may be large afterwards: give the disk back.
afterAll(async () => void (await db.sql`truncate table folders, items cascade`));

describe("deleting a folder full of subfolders", () => {
  it("over the limit it is refused before the subfolders are written again, from every session", async () => {
    const now = { t: 0 };
    const gate = syncGate(() => new Date(now.t));
    const s = setup(db, { syncGate: gate, rateLimits: { login: { limit: 1e6, windowMs: 1 } } });
    now.t = s.now.t;
    const u = await newUser(s, "evil@example.com");
    const f = uuid();
    expect((await call(s, "PUT", `/api/folders/${f}`, u.auth, { parentId: null, nameEnc: HEAD + "n", baseRevision: null })).status).toBe(201);
    // What ordinary saves leave: 1,990 subfolders with names of about 1,900 characters, 4 MB in all.
    await db.sql`insert into folders (id, user_id, parent_id, name_enc, revision)
      select gen_random_uuid(), ${u.userId}, ${f}, ${HEAD} || (select string_agg(md5(random()::text || j::text), '') from generate_series(1, 58) j where g > 0), 1 from generate_series(1, 1990) g`;
    for (const x of ["x", "y", "z"]) expect(gate.spendWrite(u.userId, x, "personal", RESENT_BYTES_PER_HOUR - 1000)).toBe(true);
    await db.sql`vacuum full folders`;
    const before = await size();
    for (let n = 0; n < 10; n++) {
      const { accessToken } = (await (await s.post("/api/auth/login", loginBody(u.authKey, "evil@example.com"))).json()) as { accessToken: string };
      expect((await call(s, "DELETE", `/api/folders/${f}`, bearer(accessToken), {})).status).toBe(429);
    }
    expect((await size()) - before).toBeLessThan(1_000_000);
  }, 60_000);

  it("within the limit it goes through, and is counted once", async () => {
    const spent: number[] = [];
    const s = setup(db);
    const real = syncGate(() => new Date(s.now.t));
    const s2 = setup(db, { syncGate: { ...real, spendWrite: (u, x, t, bytes) => { spent.push(bytes); return real.spendWrite(u, x, t, bytes); } } });
    const u = await newUser(s2, "a@example.com");
    const [f, sub] = [uuid(), uuid()];
    const put = (id: string, parentId: string | null, name: string) => call(s2, "PUT", `/api/folders/${id}`, u.auth, { parentId, nameEnc: HEAD + name, baseRevision: null });
    expect((await put(f, null, "n")).status).toBe(201);
    expect((await put(sub, f, "s".repeat(3000))).status).toBe(201);
    spent.length = 0;
    expect((await call(s2, "DELETE", `/api/folders/${f}`, u.auth, {})).status).toBe(200);
    const total = spent.reduce((n, b) => n + b, 0);
    expect(total).toBeGreaterThan(3000);
    expect(total).toBeLessThan(4500);
    expect((await db.sql`select parent_id from folders where id = ${sub}`)[0]!.parent_id).toBe(null);
  });
});

describe("the limit over all vaults of an account together", () => {
  const world = () => {
    const now = { t: 0 };
    return { now, g: syncGate(() => new Date(now.t)) };
  };
  /** Spends whole vault shares until one is refused; how many bytes went. */
  const drain = (g: ReturnType<typeof syncGate>, sessions: string[]) => {
    let went = 0;
    for (const x of sessions) for (let v = 0; v < 21; v++) if (g.spendWrite("a", x, "vault-" + v, RESENT_BYTES_PER_HOUR)) went += RESENT_BYTES_PER_HOUR;
    return went;
  };

  it("one session can't have a share in each of its vaults", () => {
    const { g } = world();
    expect(drain(g, ["s"])).toBe(WRITTEN_BYTES_PER_HOUR);
    // Another account isn't held up.
    expect(g.spendWrite("b", "b-session", "vault-0", 1)).toBe(true);
  });

  it("nor can many sessions, and an hour later it goes on", () => {
    const { g, now } = world();
    expect(drain(g, Array.from({ length: 30 }, (_, n) => "s" + n))).toBe(WRITTEN_BYTES_PER_HOUR * ACCOUNT_LIMIT_FACTOR);
    now.t += 3_600_001;
    expect(g.spendWrite("a", "s0", "vault-0", RESENT_BYTES_PER_HOUR)).toBe(true);
  });

  it("one full vault leaves room for the others, and one stolen session leaves room for its owner", () => {
    const { g } = world();
    expect(g.spendWrite("a", "thief", "vault-0", RESENT_BYTES_PER_HOUR)).toBe(true);
    expect(g.spendWrite("a", "thief", "vault-0", 1)).toBe(false);
    expect(g.spendWrite("a", "thief", "vault-1", 1)).toBe(true);
    drain(g, ["thief"]);
    expect(g.spendWrite("a", "owner", "vault-0", RESENT_BYTES_PER_HOUR)).toBe(true);
  });

  it("what the total refuses isn't charged to the vault", () => {
    const { g } = world();
    const all = WRITTEN_BYTES_PER_HOUR / RESENT_BYTES_PER_HOUR;
    for (let v = 0; v < all - 1; v++) expect(g.spendWrite("a", "s", "vault-" + v, RESENT_BYTES_PER_HOUR)).toBe(true);
    expect(g.spendWrite("a", "s", "x", RESENT_BYTES_PER_HOUR / 2)).toBe(true);
    // 128 MiB left in all: "y" has its whole share, but this doesn't fit.
    for (let n = 0; n < 5; n++) expect(g.spendWrite("a", "s", "y", RESENT_BYTES_PER_HOUR)).toBe(false);
    expect(g.spendWrite("a", "s", "y", RESENT_BYTES_PER_HOUR / 2)).toBe(true);
    expect(g.spendWrite("a", "other", "y", RESENT_BYTES_PER_HOUR)).toBe(true);
  });
});

// Security audit 2026-12-27, twelfth round, finding 11: a team member's junk, which the other members' devices put right by
// themselves, used up the share of all vaults together, and with it that of My vault.
describe("My vault has a share of its own", () => {
  const all = WRITTEN_BYTES_PER_HOUR / RESENT_BYTES_PER_HOUR;

  it("whatever was written to teams, from one session or from all", () => {
    const g = syncGate(() => new Date(0));
    for (const x of ["s", "s2", "s3"]) for (let v = 0; v < all; v++) expect(g.spendWrite("a", x, "team-" + v, RESENT_BYTES_PER_HOUR)).toBe(true);
    expect(g.spendWrite("a", "s", "team-x", 1)).toBe(false);
    expect(g.spendWrite("a", "s", "personal", RESENT_BYTES_PER_HOUR)).toBe(true);
  });

  it("which is still limited, and leaves the teams theirs", () => {
    const g = syncGate(() => new Date(0));
    expect(g.spendWrite("a", "s", "personal", RESENT_BYTES_PER_HOUR)).toBe(true);
    expect(g.spendWrite("a", "s", "personal", 1)).toBe(false);
    for (let v = 0; v < all; v++) expect(g.spendWrite("a", "s", "team-" + v, RESENT_BYTES_PER_HOUR)).toBe(true);
    expect(g.spendWrite("a", "s", "team-x", 1)).toBe(false);
  });
});
