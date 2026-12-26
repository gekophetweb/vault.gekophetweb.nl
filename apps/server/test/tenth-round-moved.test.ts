import { describe, expect, it } from "vitest";
import { v7 as uuid } from "uuid";
import { syncGate } from "../src/security/sync-gate.js";
import { MAX_MOVES, purgeDeleted } from "../src/vault/purge.js";
import { newUser, setup } from "./helpers/auth.js";
import { withTestDb } from "./helpers/db.js";
import { call, makeTeam } from "./helpers/team.js";

// Security review 2026-12-26, tenth round, finding 10: the list of items that moved to a team was kept for as long as nothing was
// purged, and a sync answered all of it without counting it.
const { db } = withTestDb();
const ENC = "v1.AAAAAAAAAAAAAAAA.xx";

async function world() {
  const gate = syncGate(() => new Date());
  const charged: number[] = [];
  const s = setup(db, { syncGate: { ...gate, spend: (u, se, sp, n) => (sp === null && charged.push(n), gate.spend(u, se, sp, n)) } });
  const u = await newUser(s, "u@example.com");
  const team = await makeTeam(s, u);
  const move = async () => {
    const id = uuid();
    const put = await call(s, "PUT", `/api/items/${id}`, u.auth, { baseRevision: null, folderId: null, accountKeyVersion: 1, wrappedItemKey: ENC, payloadEnc: ENC });
    const { revision } = (await put.json()) as { revision: number };
    const res = await call(s, "POST", `/api/items/${id}/move-to-team`, u.auth, { baseRevision: revision, teamId: team.id, keyVersion: 1, folderId: null, wrappedItemKey: ENC, payloadEnc: ENC });
    expect(res.status).toBe(200);
    return id;
  };
  /** `n` moves as the route writes them, at revisions 1 to n. */
  const many = async (n: number) => {
    await db.sql`insert into space_moves (item_id, user_id, revision) select gen_random_uuid(), ${u.userId}, g from generate_series(1, ${n}::int) g`;
    await db.sql`update users set revision = ${n} where id = ${u.userId}`;
  };
  const sync = async (since: number) => (await (await call(s, "GET", `/api/sync?since=${since}`, u.auth)).json()) as { revision: number; reset: boolean; moved: string[] };
  const kept = async () => Number((await db.sql`select count(*) n from space_moves where user_id = ${u.userId}`)[0]!.n);
  return { s, u, charged, move, many, sync, kept };
}

describe("the list of items that moved to a team", () => {
  it("is counted in what a sync costs", async () => {
    const w = await world();
    await w.many(5000);
    w.charged.length = 0;
    const out = await w.sync(0);
    expect(out.moved).toHaveLength(5000);
    expect(w.charged.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(JSON.stringify(out.moved).length);
  });

  it("keeps the newest; a device from before those fetches everything again", async () => {
    const w = await world();
    await w.many(MAX_MOVES + 20);
    const id = await w.move();
    expect(await w.kept()).toBe(MAX_MOVES);
    expect(await w.sync(5)).toMatchObject({ reset: true, moved: [] });
    // One that is up to date is told as before.
    const now = await w.sync(MAX_MOVES + 20);
    expect(now).toMatchObject({ reset: false, moved: [id] });
  });

  it("goes after thirty days, like the trash; a device from before that fetches everything again", async () => {
    const w = await world();
    const old = await w.move();
    const { revision } = await w.sync(0);
    const now = new Date(w.s.now.t);
    await db.sql`update space_moves set created_at = ${new Date(now.getTime() - 31 * 86_400_000).toISOString()} where item_id = ${old}`;
    const recent = await w.move();
    await purgeDeleted(db, now);
    expect(await db.sql`select item_id from space_moves`).toEqual([{ item_id: recent }]);
    expect(await w.sync(0)).toMatchObject({ reset: true, moved: [] });
    expect(await w.sync(revision)).toMatchObject({ reset: false, moved: [recent] });
  });

  it("is looked up by its account with an index", async () => {
    const { u } = await world();
    const plan = await db.sql.begin(async (sql) => {
      await sql`set local enable_seqscan = off`;
      return (await sql`explain select distinct item_id from space_moves where user_id = ${u.userId} and revision > 1`).map((r) => r["QUERY PLAN"]).join("\n");
    });
    expect(plan).toContain("space_moves_user_revision_idx");
  });
});
