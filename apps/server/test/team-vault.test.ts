import { describe, expect, it } from "vitest";
import { v7 as uuid } from "uuid";
import { decryptTeamItem, encryptTeamFolderName, encryptTeamItem, newItemPayload } from "@vault/core";
import postgres from "postgres";
import { TEST_DATABASE_URL } from "./helpers/config.js";
import { setup } from "./helpers/auth.js";
import { withTestDb } from "./helpers/db.js";
import { call, teamWorld, type Team, type U } from "./helpers/team.js";
import { purgeDeleted } from "../src/vault/purge.js";

const { db } = withTestDb();
const DAY = 86_400_000;
const enc = (n = 8) => "v1.AAAAAAAAAAAAAAAA." + "x".repeat(n);

type Dto = { id: string; revision: number; deletedAt: string | null; folderId?: string | null; wrappedItemKey: string; payloadEnc: string };
type SyncBody = { revision: number; epoch: string; reset: boolean; folders: Dto[]; items: Dto[]; teams?: { id: string }[]; moved?: string[] };
const json = async <T = Dto>(r: Response) => (await r.json()) as T;

async function teamItem(t: Team, id: string, o: Partial<{ folderId: string | null; baseRevision: number | null; keyVersion: number; name: string }> = {}) {
  const e = await encryptTeamItem(t.key, t.ref, id, newItemPayload({ name: o.name ?? "Shared login" }));
  return { folderId: o.folderId ?? null, ...e, baseRevision: o.baseRevision ?? null, teamId: t.id, keyVersion: o.keyVersion ?? t.ref.keyVersion };
}
async function teamFolder(t: Team, id: string, o: Partial<{ parentId: string | null; baseRevision: number | null }> = {}) {
  return {
    parentId: o.parentId ?? null,
    nameEnc: await encryptTeamFolderName(t.key, t.ref, id, "Shared folder"),
    baseRevision: o.baseRevision ?? null,
    teamId: t.id,
    keyVersion: t.ref.keyVersion,
  };
}
const personalItem = (o: Partial<{ folderId: string | null; baseRevision: number | null }> = {}) => ({
  folderId: null,
  wrappedItemKey: enc(),
  payloadEnc: enc(),
  baseRevision: null,
  ...o,
});

async function world() {
  const s = setup(db);
  const w = await teamWorld(s);
  const api = (u: U) => ({
    put: (id: string, body: unknown) => call(s, "PUT", `/api/items/${id}`, u.auth, body),
    putFolder: (id: string, body: unknown) => call(s, "PUT", `/api/folders/${id}`, u.auth, body),
    del: (id: string, body?: unknown) => call(s, "DELETE", `/api/items/${id}`, u.auth, body),
    move: (id: string, body: unknown) => call(s, "POST", `/api/items/${id}/move-to-team`, u.auth, body),
    sync: async (q = "") => json<SyncBody>(await call(s, "GET", `/api/sync${q}`, u.auth)),
    teamSync: async (q = "") => {
      const r = await call(s, "GET", `/api/teams/${w.team.id}/sync${q}`, u.auth);
      expect(r.status).toBe(200);
      return json<SyncBody>(r);
    },
  });
  return { s, ...w, A: api(w.admin), M: api(w.member) };
}
const userRev = async (userId: string) => Number((await db.sql`select revision from users where id = ${userId}`)[0]!.revision);
const teamRow = async (teamId: string) =>
  (await db.sql`select revision, purged_revision from teams where id = ${teamId}`)[0]! as { revision: string; purged_revision: string };

describe("team items: sync and conflicts", () => {
  it("a member's team item reaches the other member's team sync, never anyone's personal sync", async () => {
    const { A, M, team, admin, member } = await world();
    const id = uuid();
    const userBefore = await userRev(member.userId);
    const teamBefore = Number((await teamRow(team.id)).revision);
    const r = await M.put(id, await teamItem(team, id));
    expect(r.status).toBe(201);
    const created = await json(r);
    expect(created.revision).toBe(teamBefore + 1);
    // The team's revision moved, the user's did not.
    expect(await userRev(member.userId)).toBe(userBefore);

    const ts = await A.teamSync();
    expect(ts.reset).toBe(false);
    expect(ts.revision).toBe(created.revision);
    expect(ts.items.map((i) => i.id)).toEqual([id]);
    const got = ts.items[0]!;
    expect(await decryptTeamItem(team.key, team.ref, id, got.wrappedItemKey, got.payloadEnc)).toMatchObject({ name: "Shared login" });
    expect((await A.teamSync(`?since=${created.revision}&epoch=${ts.epoch}`)).items).toEqual([]);

    for (const u of [A, M]) {
      const p = await u.sync();
      expect(p.items).toEqual([]);
      expect(p.moved).toEqual([]);
      expect(p.teams!.map((t) => t.id)).toEqual([team.id]);
    }
    const [row] = await db.sql`select user_id, team_id, key_version, created_by from items where id = ${id}`;
    expect(row).toMatchObject({ user_id: null, team_id: team.id, key_version: 1, created_by: member.userId });
    expect(admin.userId).not.toBe(member.userId);
  });

  it("one account's team items, all teams together, are limited to TEAM_QUOTA_PER_USER (eighth review)", async () => {
    const { team, admin, member, A, M } = await world();
    // Big items this admin created in other teams of theirs, 4 x just under 64 MiB (stored compressed, counted as written).
    for (let i = 0; i < 4; i++) {
      const other = uuid();
      await db.sql`insert into teams (id) values (${other})`;
      await db.sql`insert into items (id, team_id, key_version, created_by, wrapped_item_key, payload_enc, revision)
        values (${uuid()}, ${other}, 1, ${admin.userId}, 'k', repeat('x', 64 * 1024 * 1024 - 1024), 1)`;
    }
    const id = uuid();
    const big = await A.put(id, { ...(await teamItem(team, id)), payloadEnc: "v1.AAAAAAAAAAAAAAAA." + "x".repeat(8_000) });
    expect(big.status).toBe(400);
    expect(((await big.json()) as { message: string }).message).toContain("quota");
    // Another member is charged for their own items, not the admin's.
    expect((await M.put(id, await teamItem(team, id))).status).toBe(201);
    void member;
  });

  it("a save that makes someone else's team item bigger is charged to the one saving, who then holds it (ninth review)", async () => {
    const { team, admin, member, A, M } = await world();
    // The member is at their limit through items of theirs elsewhere.
    for (let i = 0; i < 4; i++) {
      const other = uuid();
      await db.sql`insert into teams (id) values (${other})`;
      await db.sql`insert into items (id, team_id, key_version, created_by, wrapped_item_key, payload_enc, revision)
        values (${uuid()}, ${other}, 1, ${member.userId}, 'k', repeat('x', 64 * 1024 * 1024 - 1024), 1)`;
    }
    const id = uuid();
    const made = await A.put(id, await teamItem(team, id));
    expect(made.status).toBe(201);
    const rev = (await json(made)).revision;
    // Growing the admin's item: refused for the member, not counted against the admin.
    const bigger = { ...(await teamItem(team, id, { baseRevision: rev })), payloadEnc: "v1.AAAAAAAAAAAAAAAA." + "x".repeat(8_000) };
    const r = await M.put(id, bigger);
    expect(r.status).toBe(400);
    expect(((await r.json()) as { message: string }).message).toContain("quota");
    // The admin grows it: still theirs.
    expect((await A.put(id, bigger)).status).toBe(200);
    expect((await db.sql`select created_by from items where id = ${id}`)[0]!.created_by).toBe(admin.userId);
    // A member with room grows it further: it becomes theirs.
    await db.sql`delete from items where created_by = ${member.userId} and team_id <> ${team.id}`;
    const rev2 = Number((await db.sql`select revision from items where id = ${id}`)[0]!.revision);
    const biggest = { ...(await teamItem(team, id, { baseRevision: rev2 })), payloadEnc: "v1.AAAAAAAAAAAAAAAA." + "x".repeat(9_000) };
    expect((await M.put(id, biggest)).status).toBe(200);
    expect((await db.sql`select created_by from items where id = ${id}`)[0]!.created_by).toBe(member.userId);
  });

  it("two members editing from the same baseRevision: one 200, one 409 with current", async () => {
    const { A, M, team } = await world();
    const id = uuid();
    const v1 = await json(await A.put(id, await teamItem(team, id)));
    const first = await M.put(id, await teamItem(team, id, { baseRevision: v1.revision, name: "M" }));
    expect(first.status).toBe(200);
    const v2 = await json(first);
    const second = await A.put(id, await teamItem(team, id, { baseRevision: v1.revision, name: "A" }));
    expect(second.status).toBe(409);
    const body = await json<{ code: string; current: Dto }>(second);
    expect(body.code).toBe("conflict");
    expect(body.current).toMatchObject({ id, revision: v2.revision, payloadEnc: v2.payloadEnc });
  });

  it("two members' concurrent edits from the same baseRevision serialize on the team row (forced overlap)", async () => {
    const { A, M, team } = await world();
    const id = uuid();
    const v1 = await json(await A.put(id, await teamItem(team, id)));
    const other = postgres(TEST_DATABASE_URL, { max: 1 });
    try {
      let pending!: Promise<Response[]>;
      await other.begin(async (tx) => {
        await tx`select id from teams where id = ${team.id} for update`;
        const [a, m] = [await teamItem(team, id, { baseRevision: v1.revision }), await teamItem(team, id, { baseRevision: v1.revision })];
        pending = Promise.all([A.put(id, a), M.put(id, m)]);
        await new Promise((r) => setTimeout(r, 100));
      });
      expect((await pending).map((r) => r.status).sort()).toEqual([200, 409]);
    } finally {
      await other.end();
    }
  });

  it("delete and restore with teamId bump the team revision; without teamId the team row is not found", async () => {
    const { A, M, team, s, admin } = await world();
    const id = uuid();
    await A.put(id, await teamItem(team, id));
    expect((await A.del(id)).status).toBe(404);
    const d = await M.del(id, { teamId: team.id });
    expect(d.status).toBe(200);
    expect((await json(d)).deletedAt).not.toBeNull();
    const r = await call(s, "POST", `/api/items/${id}/restore`, admin.auth, { teamId: team.id });
    expect(r.status).toBe(200);
    const restored = await json(r);
    expect(restored.deletedAt).toBeNull();
    expect(restored.revision).toBe(Number((await teamRow(team.id)).revision));
  });

  it("team sync: a since ahead of the team, or another epoch, resets", async () => {
    const { A, team } = await world();
    const id = uuid();
    await A.put(id, await teamItem(team, id));
    const full = await A.teamSync();
    expect((await A.teamSync("?since=999")).reset).toBe(true);
    const other = await A.teamSync(`?since=0&epoch=other-epoch`);
    expect(other.reset).toBe(true);
    expect(other.items).toHaveLength(1);
    expect((await A.teamSync(`?since=0&epoch=${full.epoch}`)).reset).toBe(false);
  });

  it("limits count per team: at most MAX_ITEMS_PER_USER team items", async () => {
    const { A, team } = await world();
    await db.sql`insert into items (id, team_id, key_version, wrapped_item_key, payload_enc, revision)
      select gen_random_uuid(), ${team.id}, 1, 'v1.k', 'v1.p', 1 from generate_series(1, 10000)`;
    const id = uuid();
    const r = await A.put(id, await teamItem(team, id));
    expect(r.status).toBe(400);
    expect((await json<{ code: string }>(r)).code).toBe("validation");
    // The personal space has its own count.
    expect((await A.put(uuid(), personalItem())).status).toBe(201);
  });

  it("teamId without keyVersion (or the reverse) is a 400", async () => {
    const { A, team } = await world();
    const id = uuid();
    const noVersion: Record<string, unknown> = await teamItem(team, id);
    delete noVersion.keyVersion;
    expect((await A.put(id, noVersion)).status).toBe(400);
    expect((await A.put(id, { ...personalItem(), keyVersion: 1 })).status).toBe(400);
  });
});

describe("team items: key version", () => {
  it("a put with a stale keyVersion -> 409 (with current for an existing row, without for a new id)", async () => {
    const { A, team } = await world();
    const id = uuid();
    const v1 = await json(await A.put(id, await teamItem(team, id)));
    await db.sql`update teams set key_version = 2 where id = ${team.id}`;
    const stale = await A.put(id, await teamItem(team, id, { baseRevision: v1.revision }));
    expect(stale.status).toBe(409);
    expect(await json(stale)).toMatchObject({ keyVersion: 2, current: { id, revision: v1.revision } });
    const fresh = uuid();
    const r = await A.put(fresh, await teamItem(team, fresh));
    expect(r.status).toBe(409);
    const body = await json<{ code: string; current?: Dto; keyVersion?: number }>(r);
    expect(body.code).toBe("conflict");
    expect(body.current).toBeUndefined();
    // Named, so a client doesn't have to guess a key change from a row it can't open.
    expect(body.keyVersion).toBe(2);
    // A newer version than the team's is just as wrong.
    expect((await A.put(uuid(), await teamItem(team, uuid(), { keyVersion: 3 }))).status).toBe(409);
  });
});

describe("team folders", () => {
  it("a team item with a personal folderId -> 400, a personal item with a team folderId -> 400", async () => {
    const { A, team } = await world();
    const pf = uuid();
    expect((await A.putFolder(pf, { parentId: null, nameEnc: enc(), baseRevision: null })).status).toBe(201);
    const tf = uuid();
    expect((await A.putFolder(tf, await teamFolder(team, tf))).status).toBe(201);

    const ti = uuid();
    const bad = await A.put(ti, await teamItem(team, ti, { folderId: pf }));
    expect(bad.status).toBe(400);
    expect(await json(bad)).toMatchObject({ code: "validation", field: "folderId" });
    expect(await json(await A.put(uuid(), personalItem({ folderId: tf })))).toMatchObject({ code: "validation", field: "folderId" });
    // Folder parents stay in their space too.
    const sub = uuid();
    expect(await json(await A.putFolder(sub, await teamFolder(team, sub, { parentId: pf })))).toMatchObject({ field: "parentId" });
    expect(await json(await A.putFolder(uuid(), { parentId: tf, nameEnc: enc(), baseRevision: null }))).toMatchObject({ field: "parentId" });

    expect((await A.put(ti, await teamItem(team, ti, { folderId: tf }))).status).toBe(201);
    expect((await A.putFolder(sub, await teamFolder(team, sub, { parentId: tf }))).status).toBe(201);
    const ts = await A.teamSync();
    expect(ts.folders.map((f) => f.id).sort()).toEqual([tf, sub].sort());
    expect((await A.sync()).folders.map((f) => f.id)).toEqual([pf]);
  });

  it("deleting a team folder moves its team items up, inside the team", async () => {
    const { A, team, s, admin } = await world();
    const tf = uuid();
    await A.putFolder(tf, await teamFolder(team, tf));
    const ti = uuid();
    await A.put(ti, await teamItem(team, ti, { folderId: tf }));
    expect((await call(s, "DELETE", `/api/folders/${tf}`, admin.auth)).status).toBe(404);
    const d = await call(s, "DELETE", `/api/folders/${tf}`, admin.auth, { teamId: team.id });
    expect(d.status).toBe(200);
    const ts = await A.teamSync();
    expect(ts.items.find((i) => i.id === ti)).toMatchObject({ folderId: null });
    const r = await call(s, "POST", `/api/folders/${tf}/restore`, admin.auth, { teamId: team.id });
    expect(r.status).toBe(200);
  });
});

describe("move to team", () => {
  async function moveBody(t: Team, id: string, baseRevision: number, folderId: string | null = null) {
    const e = await encryptTeamItem(t.key, t.ref, id, newItemPayload({ name: "Moved" }));
    return { teamId: t.id, keyVersion: t.ref.keyVersion, folderId, ...e, baseRevision };
  }

  it("leaves the personal sync (listed in moved), arrives in the team sync; a second move with the old base -> 409", async () => {
    const { A, M, team, admin } = await world();
    const id = uuid();
    const v1 = await json(await A.put(id, personalItem()));
    const before = await A.sync();
    const userBefore = await userRev(admin.userId);
    const teamBefore = Number((await teamRow(team.id)).revision);

    const r = await A.move(id, await moveBody(team, id, v1.revision));
    expect(r.status).toBe(200);
    const moved = await json(r);
    expect(moved.id).toBe(id);
    expect(moved.revision).toBe(teamBefore + 1);
    expect(await userRev(admin.userId)).toBe(userBefore + 1);

    const delta = await A.sync(`?since=${before.revision}&epoch=${before.epoch}`);
    expect(delta.reset).toBe(false);
    expect(delta.moved).toEqual([id]);
    expect(delta.items).toEqual([]);
    expect((await A.sync(`?since=${delta.revision}&epoch=${delta.epoch}`)).moved).toEqual([]);
    const full = await A.sync();
    expect(full.items).toEqual([]);
    expect(full.moved).toEqual([]);

    const ts = await M.teamSync();
    expect(ts.items.map((i) => i.id)).toEqual([id]);
    expect(await decryptTeamItem(team.key, team.ref, id, ts.items[0]!.wrappedItemKey, ts.items[0]!.payloadEnc)).toMatchObject({ name: "Moved" });
    const [row] = await db.sql`select user_id, team_id, key_version, created_by from items where id = ${id}`;
    expect(row).toMatchObject({ user_id: null, team_id: team.id, key_version: 1, created_by: admin.userId });
    expect(await db.sql`select 1 from space_moves where item_id = ${id} and user_id = ${admin.userId} and revision = ${userBefore + 1}`).toHaveLength(1);

    const again = await A.move(id, await moveBody(team, id, v1.revision));
    expect(again.status).toBe(409);
    expect((await json<{ code: string }>(again)).code).toBe("conflict");
  });

  it("a stale baseRevision -> 409 with the personal current; a stale keyVersion -> 409; a personal folderId -> 400; nothing changes", async () => {
    const { A, team, admin } = await world();
    const id = uuid();
    const v1 = await json(await A.put(id, personalItem()));
    const v2 = await json(await A.put(id, personalItem({ baseRevision: v1.revision })));
    const userBefore = await userRev(admin.userId);
    const stale = await A.move(id, await moveBody(team, id, v1.revision));
    expect(stale.status).toBe(409);
    expect((await json<{ current: Dto }>(stale)).current).toMatchObject({ id, revision: v2.revision });

    const pf = uuid();
    await A.putFolder(pf, { parentId: null, nameEnc: enc(), baseRevision: null });
    const userMid = await userRev(admin.userId);
    expect(await json(await A.move(id, await moveBody(team, id, v2.revision, pf)))).toMatchObject({ field: "folderId" });
    expect((await A.move(id, { ...(await moveBody(team, id, v2.revision)), keyVersion: 2 })).status).toBe(409);
    expect(await userRev(admin.userId)).toBe(userMid);
    expect(userMid).toBe(userBefore + 1);
    expect((await A.sync()).items.map((i) => i.id)).toEqual([id]);
    expect(await db.sql`select 1 from space_moves`).toHaveLength(0);
  });

  it("the creator's account delete keeps the team item, created_by becomes NULL", async () => {
    const { s, M, team, member } = await world();
    const id = uuid();
    const v1 = await json(await M.put(id, personalItem()));
    expect((await M.move(id, await moveBody(team, id, v1.revision))).status).toBe(200);
    const other = uuid();
    expect((await M.put(other, await teamItem(team, other))).status).toBe(201);
    expect((await call(s, "DELETE", "/api/account", member.auth, { authKey: member.authKey })).status).toBe(204);
    const rows = await db.sql`select id, created_by from items where team_id = ${team.id} order by id`;
    expect(rows.map((r) => r.id).sort()).toEqual([id, other].sort());
    expect(rows.every((r) => r.created_by === null)).toBe(true);
  });
});

describe("team purge", () => {
  it("drops team tombstones after 30 days and raises the team's purged_revision, so an old cursor resets", async () => {
    const { A, team, s, admin } = await world();
    const [old, keep, recent] = [uuid(), uuid(), uuid()];
    await A.put(old, await teamItem(team, old));
    await A.put(keep, await teamItem(team, keep));
    const deleted = await json(await A.del(old, { teamId: team.id }));
    await A.put(recent, await teamItem(team, recent));
    await A.del(recent, { teamId: team.id });
    const tf = uuid();
    await A.putFolder(tf, await teamFolder(team, tf));
    const fd = await json(await call(s, "DELETE", `/api/folders/${tf}`, admin.auth, { teamId: team.id }));
    const now = new Date("2026-06-01T00:00:00Z");
    await db.sql`update items set deleted_at = ${new Date(now.getTime() - 31 * DAY).toISOString()} where id = ${old}`;
    await db.sql`update items set deleted_at = ${new Date(now.getTime() - 29 * DAY).toISOString()} where id = ${recent}`;
    await db.sql`update folders set deleted_at = ${new Date(now.getTime() - 31 * DAY).toISOString()} where id = ${tf}`;
    const before = await A.teamSync();

    expect(await purgeDeleted(db, now)).toBe(2);
    expect((await db.sql`select id from items order by id`).map((r) => r.id).sort()).toEqual([keep, recent].sort());
    expect(Number((await teamRow(team.id)).purged_revision)).toBe(Math.max(deleted.revision, fd.revision));
    // The admin's personal space was not touched.
    expect(Number((await db.sql`select purged_revision from users where id = ${admin.userId}`)[0]!.purged_revision)).toBe(0);

    const stale = await A.teamSync(`?since=1&epoch=${before.epoch}`);
    expect(stale.reset).toBe(true);
    expect(stale.items.map((i) => i.id).sort()).toEqual([keep, recent].sort());
    expect((await A.teamSync(`?since=${fd.revision}&epoch=${before.epoch}`)).reset).toBe(false);
  });

  it("drops space_moves rows at or below the user's purged_revision", async () => {
    const { A, team, admin } = await world();
    const id = uuid();
    const v1 = await json(await A.put(id, personalItem()));
    const e = await encryptTeamItem(team.key, team.ref, id, newItemPayload({ name: "m" }));
    await A.move(id, { teamId: team.id, keyVersion: 1, folderId: null, ...e, baseRevision: v1.revision });
    const [m] = await db.sql`select revision from space_moves where item_id = ${id}`;
    const now = new Date("2026-06-01T00:00:00Z");
    // A recent one: after thirty days it goes by itself.
    await db.sql`update space_moves set created_at = ${now.toISOString()}`;
    await db.sql`update users set purged_revision = ${Number(m!.revision) - 1} where id = ${admin.userId}`;
    await purgeDeleted(db, now);
    expect(await db.sql`select 1 from space_moves`).toHaveLength(1);
    await db.sql`update users set purged_revision = ${Number(m!.revision)} where id = ${admin.userId}`;
    await purgeDeleted(db, now);
    expect(await db.sql`select 1 from space_moves`).toHaveLength(0);
  });
});

