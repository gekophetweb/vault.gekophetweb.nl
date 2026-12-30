import { describe, expect, it } from "vitest";
import { v7 as uuid } from "uuid";
import { TEAM_QUOTA_PER_USER } from "../src/vault/routes.js";
import { withTestDb } from "./helpers/db.js";
import { BIG, DAY, GOOD, GROWN, HOUR, JUNK, enc, roomWorld, sizeOf, type Body } from "./helpers/room.js";
import { call } from "./helpers/team.js";

// Security audit 2026-12-29, fifteenth round, findings 11, 12 and 13: what an item keeps its room for, and who pays for it.
const { db } = withTestDb();
type World = Awaited<ReturnType<typeof roomWorld>>;
const SOME: Body = { ...JUNK, payloadEnc: enc(300) };

/** m1 made a small item of the admin's into a good one, 100 days before they were removed. */
async function longAgo(w: World) {
  const id = await w.has(w.admin, SOME);
  expect(await w.put(w.m1, id, GOOD)).toBe("ok");
  await w.later(100 * DAY);
  return id;
}

describe("junk over what someone wrote who left since (finding 11)", () => {
  it.each([
    ["60 days after", async (w: World) => { expect(await w.rotate([w.m1])).toBe("ok"); await w.later(60 * DAY); }],
    ["a day after", async (w: World) => { expect(await w.rotate([w.m1])).toBe("ok"); await w.later(DAY); }],
    ["put in the trash and back first", async (w: World, id: string) => { expect(await w.rotate([w.m1])).toBe("ok"); await w.later(60 * DAY); await w.trash(w.m2, id); await w.restore(w.m2, id); }],
    ["after another key change", async (w: World) => { expect(await w.rotate([w.m1])).toBe("ok"); await w.later(60 * DAY); expect(await w.rotate()).toBe("ok"); }],
  ])("%s: the good copy keeps its room, and costs nobody anything", async (_, before) => {
    const w = await roomWorld(db);
    const id = await longAgo(w);
    await before(w, id);
    expect(await w.put(w.m2, id, JUNK)).toBe("ok");
    expect(await w.counted(id)).toBe(sizeOf(GOOD));
    await w.fill(10_000);
    while ((await w.put(w.m2, uuid(), JUNK)) === "ok");
    expect(await w.put(w.admin, id, GOOD)).toBe("ok");
    expect(await w.charged(w.admin)).toBe(0);
  });

  it("also when the junk came first, and whoever wrote the good copy leaves after it", async () => {
    const w = await roomWorld(db);
    const id = await longAgo(w);
    expect(await w.put(w.m2, id, JUNK)).toBe("ok");
    await w.leave(w.m1);
    expect(await w.counted(id)).toBe(sizeOf(GOOD));
  });

  it("and when they changed it a little right before they left", async () => {
    const w = await roomWorld(db);
    const id = await longAgo(w);
    expect(await w.put(w.m1, id, { ...GOOD, payloadEnc: enc(5990) })).toBe("ok");
    await w.leave(w.m1);
    expect(await w.put(w.m2, id, JUNK)).toBe("ok");
    expect(await w.counted(id)).toBeGreaterThanOrEqual(sizeOf({ ...GOOD, payloadEnc: enc(5990) }));
  });
});

describe("a key change that makes an item longer (finding 12)", () => {
  it.each([1, 64, 65])("by %i characters is charged to the admin who does it, not to whoever made the item", async (by) => {
    const w = await roomWorld(db);
    const id = await w.has(w.m1, GOOD);
    await w.leave(w.m1);
    const longer = { ...GOOD, payloadEnc: GOOD.payloadEnc + "A".repeat(by) };
    expect(await w.rotate([], { [id]: longer })).toBe("ok");
    expect(await w.charged(w.m1)).toBe(0);
    expect(await w.charged(w.admin)).toBe(sizeOf(longer));
  });

  it("control: one that leaves the lengths as they are charges nobody else", async () => {
    const w = await roomWorld(db);
    const id = await w.has(w.m1, GOOD);
    expect(await w.rotate([], { [id]: { ...GOOD, payloadEnc: enc(6000) } })).toBe("ok");
    expect([await w.charged(w.m1), await w.charged(w.admin)]).toEqual([sizeOf(GOOD), 0]);
  });
});

describe("junk of a removed member in items they made themselves (finding 13)", () => {
  it("keeps no more room than what colleagues had in them since", async () => {
    const w = await roomWorld(db);
    const id = await w.has(w.m1, SOME);
    expect(await w.put(w.m2, id, { ...JUNK, payloadEnc: enc(300) })).toBe("ok");
    await w.later(40 * DAY);
    expect(await w.put(w.m1, id, BIG)).toBe("ok");
    expect(await w.put(w.m2, id, JUNK)).toBe("ok");
    expect(await w.rotate([w.m1])).toBe("ok");
    expect(await w.counted(id)).toBe(sizeOf(SOME));
  });

  it("but what they had made themselves before a colleague first saved it does", async () => {
    const w = await roomWorld(db);
    const id = await w.has(w.m1, GOOD);
    expect(await w.put(w.m2, id, JUNK)).toBe("ok");
    await w.leave(w.m1);
    expect(await w.counted(id)).toBe(sizeOf(GOOD));
    // Also when it was their own junk, and the colleague's app saved something over that.
    const other = await w.has(w.m2, GOOD);
    expect(await w.put(w.m2, other, JUNK)).toBe("ok");
    expect(await w.put(w.admin, other, SOME)).toBe("ok");
    await w.leave(w.m2);
    expect(await w.counted(other)).toBe(sizeOf(GOOD));
  });
});

describe("the date of the content (finding 11)", () => {
  const dateOf = async (id: string) => new Date((await db.sql`select content_at from items where id = ${id}`)[0]!.content_at as string).getTime();

  it("changes with the content only: not by the trash, a restore or a key change that leaves it as it is", async () => {
    const w = await roomWorld(db);
    const id = await w.has(w.m1, GOOD);
    const made = w.s.now.t;
    expect(await dateOf(id)).toBe(made);
    await w.later(HOUR);
    await w.trash(w.m2, id);
    await w.restore(w.m2, id);
    expect(await w.rotate()).toBe("ok");
    expect(await dateOf(id)).toBe(made);
    await w.later(HOUR);
    expect(await w.rotate([], { [id]: GROWN })).toBe("ok");
    expect(await dateOf(id)).toBe(w.s.now.t);
    await w.later(HOUR);
    expect(await w.put(w.m2, id, GOOD)).toBe("ok");
    expect(await dateOf(id)).toBe(w.s.now.t);
  });

  it("is that of the move for an item that comes from someone's own vault", async () => {
    const w = await roomWorld(db);
    const id = uuid();
    const own = await call(w.s, "PUT", `/api/items/${id}`, w.m1.auth, { folderId: null, ...GOOD, baseRevision: null });
    expect(own.status).toBeLessThan(300);
    const { revision } = (await db.sql`select revision::int as revision from items where id = ${id}`)[0]!;
    await w.later(40 * DAY);
    const move = await call(w.s, "POST", `/api/items/${id}/move-to-team`, w.m1.auth, { teamId: w.team.id, keyVersion: 1, folderId: null, ...BIG, baseRevision: revision });
    expect(move.status).toBe(200);
    expect(await dateOf(id)).toBe(w.s.now.t);
  });
});

it("an admin whose room is used up can't make items a little bigger in a key change either (finding 12)", async () => {
  const w = await roomWorld(db);
  const id = await w.has(w.m1, GOOD);
  await db.sql`insert into items (id, team_id, key_version, created_by, wrapped_item_key, payload_enc, revision, reserved_size, reserved_at)
    values (${uuid()}, ${w.team.id}, 1, ${w.admin.userId}, ${JUNK.wrappedItemKey}, ${JUNK.payloadEnc}, 1, ${TEAM_QUOTA_PER_USER - 40}::int, '2100-01-01')`;
  expect(await w.rotate([], { [id]: GROWN })).toMatch(/quota/i);
  expect(await w.rotate()).toBe("ok");
});
