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
  const { admin } = await world();
  const undo = new Error("undo");
  const plans: string[] = [];
  // In a vault with a lot in it, as Postgres checks the foreign keys. On an empty table every index costs the same, and the one on
  // user_id, which reads the whole vault, was sometimes the one it took.
  await db.sql
    .begin(async (sql) => {
      await sql`insert into folders (id, user_id, name_enc, revision) select gen_random_uuid(), ${admin.userId}, 'x', n from generate_series(1, 2000) n`;
      await sql`update folders set parent_id = (select id from folders where user_id = ${admin.userId} and revision = 1) where user_id = ${admin.userId} and revision between 2 and 5`;
      await sql`insert into items (id, user_id, folder_id, wrapped_item_key, payload_enc, revision) select gen_random_uuid(), user_id, id, 'x', 'x', revision from folders where user_id = ${admin.userId}`;
      await sql`analyze folders`;
      await sql`analyze items`;
      for (const [table, col] of [["items", "folder_id"], ["folders", "parent_id"]] as const) {
        const rows = await sql.unsafe(`explain select 1 from ${table} where ${col} = '${randomUUID()}' and user_id = '${admin.userId}'`);
        plans.push(rows.map((r) => r["QUERY PLAN"]).join("\n"));
      }
      throw undo;
    })
    .catch((e: unknown) => {
      if (e !== undo) throw e;
    });
  expect(plans[0]).toMatch(/Index Cond: \(folder_id =/);
  expect(plans[1]).toMatch(/Index Cond: \(parent_id =/);
});
