import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { v7 as uuid } from "uuid";
import { purgeDeleted } from "../src/vault/purge.js";
import { newUser, setup } from "./helpers/auth.js";
import { withTestDb } from "./helpers/db.js";
import { call, fullMember, makeTeam, type U } from "./helpers/team.js";

// Security audit 2026-12-28, fourteenth round, findings 9, 10 and 11: the room kept for a good copy went too early (when a member left, or a day
// after junk was saved), or stayed for nothing (junk of a removed member that someone else's app had repaired).
const { db } = withTestDb();
const b64 = (n: number) => randomBytes(n).toString("base64url");
const enc = (n = 48) => `v1.${b64(12)}.${b64(n)}`;
const sealed = () => `s1.${b64(32)}.${b64(12)}.${b64(48)}`;
const DAY = 86_400_000;
const HOUR = 3_600_000;
const MIB = 1024 * 1024;
type Body = { wrappedItemKey: string; payloadEnc: string };
const KEY = enc();
const GOOD: Body = { wrappedItemKey: KEY, payloadEnc: enc(6000) };
/** The same content with a letter more in its name. */
const GROWN: Body = { wrappedItemKey: KEY, payloadEnc: enc(6003) };
const BIG: Body = { wrappedItemKey: KEY, payloadEnc: enc(30_000) };
const JUNK: Body = { wrappedItemKey: KEY, payloadEnc: enc() };
const LESS_JUNK: Body = { wrappedItemKey: KEY, payloadEnc: enc(30) };
const sizeOf = (b: Body) => b.payloadEnc.length + b.wrappedItemKey.length;

async function world() {
  const s = setup(db);
  const admin = await newUser(s, "admin@example.com");
  const team = await makeTeam(s, admin);
  const m1 = await fullMember(s, admin, team, "m1@example.com");
  const m2 = await fullMember(s, admin, team, "m2@example.com");
  const emails = new Map([[admin, "admin@example.com"], [m1, "m1@example.com"], [m2, "m2@example.com"]]);
  let keyVersion = 1;
  const put = async (u: U, id: string, body: Body) => {
    const [cur] = await db.sql`select revision::int as revision from items where id = ${id}`;
    const r = await call(s, "PUT", `/api/items/${id}`, u.auth, { folderId: null, ...body, baseRevision: cur?.revision ?? null, teamId: team.id, keyVersion });
    return r.status < 300 ? "ok" : ((await r.json()) as { message: string }).message;
  };
  const leave = async (u: U) => expect((await call(s, "DELETE", `/api/teams/${team.id}/members/${u.userId}`, u.auth)).status).toBe(204);
  /** A key change; `bodies` are the items it changes, the others go along as they are. */
  const rotate = async (remove: U[] = [], bodies: Record<string, Body> = {}) => {
    const [t] = await db.sql`select revision::int as revision from teams where id = ${team.id}`;
    const gone = remove.map((u) => u.userId);
    const members = (await db.sql`select user_id from team_members where team_id = ${team.id}`).map((m) => m.user_id as string).filter((m) => !gone.includes(m));
    const rows = await db.sql`select id, wrapped_item_key as k, payload_enc as p from items where team_id = ${team.id}`;
    const r = await call(s, "POST", `/api/teams/${team.id}/rotate`, admin.auth, {
      baseRevision: t!.revision, keyVersion: keyVersion + 1, nameEnc: enc(), notesEnc: enc(), rosterEnc: enc(), keyLink: enc(), removeUserIds: gone,
      members: members.map((userId) => ({ userId, wrappedTeamKey: sealed() })), folders: [],
      items: rows.map((i) => ({ id: i.id, ...(bodies[i.id as string] ?? { wrappedItemKey: i.k, payloadEnc: i.p }) })),
    });
    if (r.status !== 200) return ((await r.json()) as { message: string }).message;
    keyVersion++;
    return "ok";
  };
  const charged = async (u: U) =>
    Number((await db.sql`select coalesce(sum(greatest(octet_length(payload_enc) + octet_length(wrapped_item_key), coalesce(reserved_size, 0))), 0)::int as n from items where created_by = ${u.userId}`)[0]!.n);
  /** What an item counts for in the team. */
  const counted = async (id: string) =>
    Number((await db.sql`select greatest(octet_length(payload_enc) + octet_length(wrapped_item_key), coalesce(reserved_size, 0))::int as n from items where id = ${id}`)[0]!.n);
  /** One big row fills the team, up to `left` bytes. It is small in the database, so a key change stays small. */
  const fill = async (left: number) => {
    const [used] = await db.sql`select coalesce(sum(greatest(octet_length(payload_enc) + octet_length(wrapped_item_key), coalesce(reserved_size, 0))), 0)::int as n from items where team_id = ${team.id}`;
    await db.sql`insert into items (id, team_id, key_version, created_by, wrapped_item_key, payload_enc, revision, reserved_size, reserved_at)
      values (${uuid()}, ${team.id}, ${keyVersion}, null, ${JUNK.wrappedItemKey}, ${JUNK.payloadEnc}, 1, ${64 * MIB - Number(used!.n) - left}::int, '2100-01-01')`;
  };
  /** The clock goes on, and with it the sign-ins; the server cleans up every day. */
  const later = async (ms: number) => {
    const end = s.now.t + ms;
    for (let t = s.now.t + DAY; t < end; t += DAY) await purgeDeleted(db, new Date(t));
    s.now.t = end;
    await purgeDeleted(db, new Date(end));
    for (const [u, email] of emails) {
      const login = await s.post("/api/auth/login", { email, authKey: u.authKey, deviceName: "x", deviceType: "web" });
      u.auth = { authorization: `Bearer ${((await login.json()) as { accessToken: string }).accessToken}` };
    }
  };
  const has = async (u: U, body: Body) => {
    const id = uuid();
    expect(await put(u, id, body)).toBe("ok");
    return id;
  };
  return { s, team, admin, m1, m2, put, leave, rotate, charged, counted, fill, later, has };
}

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
    expect(await w.counted(id)).toBe(sizeOf(GOOD));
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
  type Copy = { size: number; by: string; own: boolean; replacedAt: number };
  /** Everything an item ever held. `own`: only the one who made the item had saved it by then. */
  type Model = { maker: string; own: boolean; now: Copy; past: Copy[] };

  it.each([1, 2, 3, 4])("each good copy keeps its room for 30 days, and nothing keeps more than it should (seed %i)", { timeout: 120_000 }, async (seed) => {
    let x = seed * 7919;
    const rnd = (n: number) => (x = (x * 48271) % 2147483647) % n;
    const w = await world();
    const people = [w.admin, w.m1, w.m2];
    const gone = new Set<string>();
    const models = new Map<string, Model>();
    const body = (): Body => ({ wrappedItemKey: KEY, payloadEnc: enc([48, 60, 300, 303, 1500, 1503, 4000][rnd(7)]!) });
    const save = (m: Model, by: string, size: number) => {
      if (size === m.now.size && by === m.now.by) return;
      m.past.push({ ...m.now, replacedAt: w.s.now.t });
      m.own &&= by === m.maker;
      m.now = { size, by, own: m.own, replacedAt: 0 };
    };
    const check = async (step: string) => {
      for (const [id, m] of models) {
        const n = await w.counted(id);
        const age = (c: Copy) => w.s.now.t - c.replacedAt;
        const must = m.past.filter((c) => age(c) < 30 * DAY - HOUR && (c.own || !gone.has(c.by))).map((c) => c.size);
        expect([step, id, n >= Math.max(m.now.size, ...must)]).toEqual([step, id, true]);
        // Twice 30 days at most: a second one waits for the first.
        const may = m.past.filter((c) => age(c) <= 60 * DAY + HOUR).map((c) => c.size);
        expect([step, id, n <= Math.max(m.now.size, ...may)]).toEqual([step, id, true]);
      }
    };
    /** Once `u` is gone, no item keeps more than anyone else ever had in it. */
    const checkGone = async (u: U) => {
      for (const [id, m] of models) {
        const others = [...m.past, m.now].filter((c) => c.own || c.by !== u.userId).map((c) => c.size);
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
        models.set(id, { maker: u.userId, own: true, now: { size: sizeOf(b), by: u.userId, own: true, replacedAt: 0 }, past: [] });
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
