import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { newUser, setup } from "./helpers/auth.js";
import { withTestDb } from "./helpers/db.js";
import { call, join, makeTeam } from "./helpers/team.js";

// Security review 2026-12-26, tenth round, finding 9: requests that waited for a row with one of the ten database connections each,
// so that everybody else waited too, and the two missing indexes that made such a wait seconds long.
const { db } = withTestDb();

/** Runs `fn` while the row of `userId` is locked, as emptying their trash does. */
async function whileLocked(userId: string, fn: () => Promise<void>): Promise<void> {
  let unlock = () => {};
  const over = new Promise<void>((r) => (unlock = r));
  let locked = () => {};
  const ready = new Promise<void>((r) => (locked = r));
  const lock = db.sql.begin(async (sql) => {
    await sql`select id from users where id = ${userId} for update`;
    locked();
    await over;
  });
  await ready;
  try {
    await fn();
  } finally {
    unlock();
    await lock;
  }
}

async function world() {
  const s = setup(db);
  const admin = await newUser(s, "admin@example.com");
  const other = await newUser(s, "other@example.com");
  const friend = await newUser(s, "friend@example.com");
  const team = await makeTeam(s, admin);
  await join(s, admin, team.id, friend, "friend@example.com");
  const answered = async () => {
    const r = await Promise.race([call(s, "GET", "/api/sync?since=0", other.auth), new Promise<null>((ok) => setTimeout(() => ok(null), 3000))]);
    return r?.status ?? "no answer";
  };
  return { s, admin, friend, team, answered };
}

describe("fourteen requests that wait for a locked row leave connections for everybody else", () => {
  it("reporting an export", async () => {
    const { s, admin, answered } = await world();
    let sent: Promise<Response>[] = [];
    await whileLocked(admin.userId, async () => {
      sent = Array.from({ length: 14 }, async () => call(s, "POST", "/api/audit/export", admin.auth, { kind: "plain" }));
      await new Promise((r) => setTimeout(r, 300));
      expect(await answered()).toBe(200);
    });
    expect((await Promise.all(sent)).every((r) => r.status === 204)).toBe(true);
  }, 30_000);

  it("opening a member's key check", async () => {
    const { s, admin, friend, team, answered } = await world();
    let sent: Promise<Response>[] = [];
    await whileLocked(admin.userId, async () => {
      sent = Array.from({ length: 14 }, async () => call(s, "GET", `/api/teams/${team.id}/members/${friend.userId}/public-key?listSeq=1`, admin.auth));
      await new Promise((r) => setTimeout(r, 300));
      expect(await answered()).toBe(200);
    });
    expect((await Promise.all(sent)).every((r) => r.status === 200)).toBe(true);
    const [m] = await db.sql`select confirming_admin_id, confirming_list_seq from team_members where team_id = ${team.id} and user_id = ${friend.userId}`;
    expect(m).toEqual({ confirming_admin_id: admin.userId, confirming_list_seq: 1 });
  }, 30_000);
});

it("a key check that is opened again writes nothing", async () => {
  const { s, admin, friend, team } = await world();
  const open = (seq: number) => call(s, "GET", `/api/teams/${team.id}/members/${friend.userId}/public-key?listSeq=${seq}`, admin.auth);
  const version = async () => (await db.sql`select xmin::text as x from team_members where team_id = ${team.id} and user_id = ${friend.userId}`)[0]!.x as string;
  expect((await open(1)).status).toBe(200);
  const first = await version();
  expect((await open(1)).status).toBe(200);
  expect(await version()).toBe(first);
  expect((await open(2)).status).toBe(200);
  expect(await version()).not.toBe(first);
});

it("a folder that goes for good is looked for with an index, not by reading every vault", async () => {
  await world();
  // As Postgres checks the foreign keys: with sequential scans off, a plan without an index still shows one.
  const plan = (table: string, col: string) =>
    db.sql.begin(async (sql) => {
      await sql`set local enable_seqscan = off`;
      return (await sql.unsafe(`explain select 1 from ${table} where ${col} = '${randomUUID()}' and user_id = '${randomUUID()}'`)).map((r) => r["QUERY PLAN"]).join("\n");
    });
  const cond = async (table: string, col: string) => expect(await plan(table, col)).toMatch(new RegExp(`Index Cond: \\(${col} =`));
  await cond("items", "folder_id");
  await cond("folders", "parent_id");
});
