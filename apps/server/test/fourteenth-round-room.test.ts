import { describe, expect, it } from "vitest";
import { v7 as uuid } from "uuid";
import { withTestDb } from "./helpers/db.js";
import { BIG, DAY, GOOD, GROWN, HOUR, JUNK, KEY, LESS_JUNK, enc, roomWorld, sizeOf, type Body } from "./helpers/room.js";
import type { U } from "./helpers/team.js";

// Security audit 2026-12-28, fourteenth round, findings 9, 10 and 11: the room kept for a good copy went too early (when a member left, or a day
// after junk was saved), or stayed for nothing (junk of a removed member that someone else's app had repaired).
const { db } = withTestDb();
const world = () => roomWorld(db);

describe("a member who saves junk and leaves (finding 9)", () => {
  it("over items of their own: putting the good copies back costs nobody else anything", async () => {
    const w = await world();
    const id = await w.has(w.m1, GOOD);
    // Made bigger by themselves first: still nobody else's.
    const other = await w.has(w.m1, JUNK);
    expect(await w.put(w.m1, other, BIG)).toBe("ok");
    for (const x of [id, other]) expect(await w.put(w.m1, x, JUNK)).toBe("ok");
    await w.leave(w.m1);
    expect(await w.put(w.m2, id, GOOD)).toBe("ok");
    expect(await w.put(w.m2, other, BIG)).toBe("ok");
    expect(await w.charged(w.m2)).toBe(0);
  });

  it.each([
    ["junk alone", 0, [JUNK]],
    ["a little bigger first", 0, [GROWN, JUNK]],
    ["a little bigger first, and the junk much later", 40, [GROWN, JUNK]],
    ["much bigger first", 0, [BIG, JUNK]],
  ] as const)("over someone else's, with %s: the good copy still fits in a full team", async (_, days, saves) => {
    const w = await world();
    const id = await w.has(w.admin, GOOD);
    await w.fill(40_000);
    for (const [i, body] of saves.entries()) {
      if (i > 0 && days > 0) await w.later(days * DAY);
      expect(await w.put(w.m1, id, body)).toBe("ok");
    }
    await w.leave(w.m1);
    // The other one takes all the room there is.
    for (const body of [BIG, GOOD, { ...GOOD, payloadEnc: enc(3000) }, { ...GOOD, payloadEnc: enc(1000) }, JUNK]) while ((await w.put(w.m2, uuid(), body)) === "ok");
    // As a save: the row that fills the team is small, and a key change only counts what is really there.
    expect(await w.put(w.admin, id, GOOD)).toBe("ok");
    // What stood for 30 days is the team's, whoever saved it (fifteenth round).
    expect(await w.counted(id)).toBe(sizeOf(days >= 30 ? GROWN : GOOD));
  });
});

describe("an item someone made big and a colleague then changed", () => {
  it("keeps the room of the colleague's copy when the first one saves junk and leaves", async () => {
    const w = await world();
    const id = await w.has(w.admin, JUNK);
    expect(await w.put(w.m1, id, BIG)).toBe("ok");
    expect(await w.put(w.m2, id, GOOD)).toBe("ok");
    expect(await w.put(w.m1, id, JUNK)).toBe("ok");
    await w.leave(w.m1);
    expect(await w.counted(id)).toBe(sizeOf(GOOD));
    expect(await w.put(w.m2, id, GOOD)).toBe("ok");
    expect(await w.charged(w.m2)).toBe(0);
  });
});

describe("a member who prepares, waits a month and then saves junk (finding 10)", () => {
  it.each([
    ["made a little bigger and put back", [GROWN, GOOD], JUNK],
    ["made a little smaller", [{ ...GOOD, payloadEnc: enc(5997) }], JUNK],
    ["the same junk before, repaired by another one's app", [JUNK, "repaired"], JUNK],
    ["other junk before, repaired by another one's app", [LESS_JUNK, "repaired"], JUNK],
  ] as const)("%s: the good copy keeps its room for 30 days from the junk", async (_, before, junk) => {
    const w = await world();
    const id = await w.has(w.admin, GOOD);
    for (const body of before) expect(await w.put(body === "repaired" ? w.admin : w.m1, id, body === "repaired" ? GOOD : body)).toBe("ok");
    const held = sizeOf(before[0] === GROWN || before.length === 2 ? GOOD : (before[0] as Body));
    await w.later(30 * DAY - HOUR);
    expect(await w.put(w.m1, id, junk)).toBe("ok");
    await w.later(2 * HOUR);
    expect(await w.counted(id)).toBeGreaterThanOrEqual(held);
    await w.later(29 * DAY);
    expect(await w.counted(id)).toBeGreaterThanOrEqual(held);
    await w.later(DAY);
    expect(await w.counted(id)).toBe(sizeOf(junk));
  });

  it("an item that was big once and gets a little smaller now and then doesn't keep that room for good", async () => {
    const w = await world();
    const id = await w.has(w.admin, BIG);
    let size = 1000;
    for (let i = 0; i < 5; i++) {
      expect(await w.put(w.admin, id, { ...GOOD, payloadEnc: enc(size--) })).toBe("ok");
      await w.later(10 * DAY);
    }
    expect(await w.counted(id)).toBeLessThan(2000);
  });
});

describe("a member who made items big, and is removed (finding 11)", () => {
  it.each([
    ["repaired before the removal", async (w: Awaited<ReturnType<typeof world>>, id: string) => { expect(await w.put(w.admin, id, JUNK)).toBe("ok"); expect(await w.rotate([w.m1])).toBe("ok"); }],
    ["repaired in the key change that removes them", async (w: Awaited<ReturnType<typeof world>>, id: string) => void expect(await w.rotate([w.m1], { [id]: JUNK })).toBe("ok")],
    ["repaired after they left themselves", async (w: Awaited<ReturnType<typeof world>>, id: string) => { await w.leave(w.m1); expect(await w.put(w.admin, id, JUNK)).toBe("ok"); }],
    ["repaired after they left and the key changed", async (w: Awaited<ReturnType<typeof world>>, id: string) => { await w.leave(w.m1); expect(await w.rotate()).toBe("ok"); expect(await w.put(w.m2, id, JUNK)).toBe("ok"); }],
  ])("%s: the room is free at once", async (_, how) => {
    const w = await world();
    const id = await w.has(w.admin, JUNK);
    expect(await w.put(w.m1, id, BIG)).toBe("ok");
    await how(w, id);
    expect(await w.counted(id)).toBe(sizeOf(JUNK));
  });

  it("what they wrote stays safe from junk once it is there for a while", async () => {
    const w = await world();
    const id = await w.has(w.admin, JUNK);
    expect(await w.put(w.m1, id, GOOD)).toBe("ok");
    await w.leave(w.m1);
    await w.later(31 * DAY);
    expect(await w.put(w.m2, id, LESS_JUNK)).toBe("ok");
    expect(await w.counted(id)).toBe(sizeOf(GOOD));
  });
});

describe("whatever order saves, key changes, leaving and waiting come in", () => {
  type Copy = { size: number; by: string; own: boolean; at: number; replacedAt: number };
  /** Everything an item ever held. `own`: only the one who made the item had saved it by then. What stood for 30 days is the team's. */
  type Model = { maker: string; own: boolean; now: Copy; past: Copy[] };

  it.each([1, 2, 3, 4])("each good copy keeps its room for 30 days, and nothing keeps more than it should (seed %i)", { timeout: 120_000 }, async (seed) => {
    let x = seed * 7919;
    const rnd = (n: number) => (x = (x * 48271) % 2147483647) % n;
    const w = await world();
    const people = [w.admin, w.m1, w.m2];
    const gone = new Set<string>();
    const models = new Map<string, Model>();
    const body = (): Body => ({ wrappedItemKey: KEY, payloadEnc: enc([48, 60, 300, 303, 1500, 1503, 4000][rnd(7)]!) });
    const stood = (c: Copy) => c.replacedAt - c.at >= 30 * DAY;
    const save = (m: Model, by: string, size: number) => {
      m.past.push({ ...m.now, replacedAt: w.s.now.t });
      m.own &&= by === m.maker;
      m.now = { size, by, own: m.own, at: w.s.now.t, replacedAt: 0 };
    };
    const check = async (step: string) => {
      for (const [id, m] of models) {
        const n = await w.counted(id);
        const age = (c: Copy) => w.s.now.t - c.replacedAt;
        const must = m.past.filter((c) => age(c) < 30 * DAY - HOUR && (c.own || !gone.has(c.by) || stood(c))).map((c) => c.size);
        expect([step, id, n >= Math.max(m.now.size, ...must)]).toEqual([step, id, true]);
        // Twice 30 days at most: a second one waits for the first.
        const may = m.past.filter((c) => age(c) <= 60 * DAY + HOUR).map((c) => c.size);
        expect([step, id, n <= Math.max(m.now.size, ...may)]).toEqual([step, id, true]);
      }
    };
    /** Once `u` is gone, no item keeps more than anyone else ever had in it. */
    const checkGone = async (u: U) => {
      for (const [id, m] of models) {
        const others = [...m.past, m.now].filter((c) => c.own || c.by !== u.userId || stood(c)).map((c) => c.size);
        expect([id, (await w.counted(id)) <= Math.max(m.now.size, ...others)]).toEqual([id, true]);
      }
    };
    for (let i = 0; i < 90; i++) {
      const here = people.filter((u) => !gone.has(u.userId));
      const u = here[rnd(here.length)]!;
      const what = rnd(20);
      const ids = [...models.keys()];
      if (ids.length < 5) {
        const b = body();
        const id = await w.has(u, b);
        models.set(id, { maker: u.userId, own: true, now: { size: sizeOf(b), by: u.userId, own: true, at: w.s.now.t, replacedAt: 0 }, past: [] });
      } else if (what < 14) {
        const [id, b] = [ids[rnd(ids.length)]!, body()];
        expect(await w.put(u, id, b)).toBe("ok");
        save(models.get(id)!, u.userId, sizeOf(b));
      } else if (what < 16) {
        const bodies = Object.fromEntries(ids.filter(() => rnd(3) === 0).map((id) => [id, body()]));
        expect(await w.rotate([], bodies)).toBe("ok");
        for (const [id, b] of Object.entries(bodies)) if (sizeOf(b) !== models.get(id)!.now.size) save(models.get(id)!, w.admin.userId, sizeOf(b));
      } else if (what < 19) await w.later([DAY, 5 * DAY, 15 * DAY][rnd(3)]!);
      else if (i > 60 && here.length > 1 && u !== w.admin) {
        if (rnd(2) === 0) await w.leave(u);
        else expect(await w.rotate([u])).toBe("ok");
        gone.add(u.userId);
        if (gone.size === 1) await checkGone(u);
      }
      await check(`${seed}/${i}`);
    }
    // The last one to go in every run, so that is always checked.
    if (gone.size === 0) {
      await w.leave(w.m1);
      await checkGone(w.m1);
    }
  });
});

describe("junk inside a key change", () => {
  it("keeps the room of what it takes the place of, like a save", async () => {
    const w = await world();
    const id = await w.has(w.admin, GOOD);
    expect(await w.rotate([], { [id]: JUNK })).toBe("ok");
    expect(await w.put(w.m1, id, GOOD)).toBe("ok");
    expect(await w.charged(w.m1)).toBe(0);
  });
});
