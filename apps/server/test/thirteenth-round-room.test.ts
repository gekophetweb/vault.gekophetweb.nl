import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { v7 as uuid } from "uuid";
import { MAX_PURGED_IDS, PURGED_ID_DAYS, purgeDeleted } from "../src/vault/purge.js";
import { newUser, setup } from "./helpers/auth.js";
import { withTestDb } from "./helpers/db.js";
import { call, fullMember, makeTeam, type U } from "./helpers/team.js";

// Security audit 2026-12-28, thirteenth round, findings 13 and 14: the id of an item that was deleted for good could be used again, so a
// device that hadn't synced sent its old copy back; and the room kept for shrunk items could be used to fill a team.
const { db } = withTestDb();
const b64 = (n: number) => randomBytes(n).toString("base64url");
const enc = (n = 48) => `v1.${b64(12)}.${b64(n)}`;
const sealed = () => `s1.${b64(32)}.${b64(12)}.${b64(48)}`;
const DAY = 86_400_000;
const SMALL = { wrappedItemKey: enc(), payloadEnc: enc() };
const BIG = { wrappedItemKey: enc(), payloadEnc: enc(6000) };
type Body = typeof SMALL;

async function world() {
  const s = setup(db);
  const admin = await newUser(s, "admin@example.com");
  const team = await makeTeam(s, admin);
  const member = await fullMember(s, admin, team, "member@example.com");
  let keyVersion = 1;
  const put = async (u: U, id: string, body: Body, teamId: string | null = team.id) => {
    const [cur] = await db.sql`select revision::int as revision from items where id = ${id}`;
    const r = await call(s, "PUT", `/api/items/${id}`, u.auth, { folderId: null, ...body, baseRevision: cur?.revision ?? null, ...(teamId ? { teamId, keyVersion } : {}) });
    return { status: r.status, body: (await r.json()) as { code?: string; message?: string; current?: unknown; keyVersion?: number; revision?: number } };
  };
  const del = (u: U, id: string, teamId: string | null = team.id) => call(s, "DELETE", `/api/items/${id}`, u.auth, teamId ? { teamId } : {});
  const reserved = async (id: string) => (await db.sql`select reserved_size from items where id = ${id}`)[0]!.reserved_size as number | null;
  const rotate = async (body: Body, removeUserIds: string[] = []) => {
    const [t] = await db.sql`select revision::int as revision from teams where id = ${team.id}`;
    const members = (await db.sql`select user_id from team_members where team_id = ${team.id}`).map((m) => m.user_id as string).filter((m) => !removeUserIds.includes(m));
    const r = await call(s, "POST", `/api/teams/${team.id}/rotate`, admin.auth, {
      baseRevision: t!.revision, keyVersion: ++keyVersion, nameEnc: enc(), notesEnc: enc(), rosterEnc: enc(), keyLink: enc(), removeUserIds,
      members: members.map((userId) => ({ userId, wrappedTeamKey: sealed() })), folders: [],
      items: (await db.sql`select id from items where team_id = ${team.id}`).map((i) => ({ id: i.id, ...body })),
    });
    expect([r.status, await r.text()]).toEqual([200, expect.anything()]);
  };
  /** The clock goes on, and with it the sign-in of `u`. */
  const later = async (u: U, email: string, days: number) => {
    s.now.t += days * DAY;
    const login = await s.post("/api/auth/login", { email, authKey: u.authKey, deviceName: "x", deviceType: "web" });
    u.auth = { authorization: `Bearer ${((await login.json()) as { accessToken: string }).accessToken}` };
  };
  return { s, admin, member, team, put, del, reserved, rotate, later };
}

describe("the id of an item that was deleted for good (finding 13)", () => {
  it("can't be used again in My vault: a conflict without a current copy", async () => {
    const { s, admin, put, del } = await world();
    const id = uuid();
    await put(admin, id, SMALL, null);
    await del(admin, id, null);
    await purgeDeleted(db, new Date(s.now.t + 31 * DAY));
    const again = await put(admin, id, SMALL, null);
    expect(again).toMatchObject({ status: 409, body: { code: "conflict" } });
    expect(again.body.current).toBeUndefined();
    expect(await db.sql`select 1 from items where id = ${id}`).toHaveLength(0);
    // Other ids are taken as before.
    expect((await put(admin, uuid(), SMALL, null)).status).toBe(201);
  });

  it("can't be used again in the team, after its trash was emptied: neither by a save nor by a move", async () => {
    const { s, admin, member, team, put, del } = await world();
    const id = uuid();
    await put(admin, id, SMALL);
    await del(admin, id);
    expect((await call(s, "POST", `/api/teams/${team.id}/empty-trash`, admin.auth)).status).toBe(200);
    expect(await put(member, id, SMALL)).toMatchObject({ status: 409, body: { code: "conflict", keyVersion: 1 } });
    // My vault doesn't know the id, but what is made there can't go into the team.
    const own = await put(member, id, SMALL, null);
    expect(own.status).toBe(201);
    const move = await call(s, "POST", `/api/items/${id}/move-to-team`, member.auth, { teamId: team.id, keyVersion: 1, folderId: null, ...SMALL, baseRevision: own.body.revision });
    expect(move.status).toBe(400);
    expect(await db.sql`select 1 from items where team_id = ${team.id}`).toHaveLength(0);
  });

  it("is remembered for a while, and not without end", async () => {
    const { s, admin, put, del } = await world();
    const id = uuid();
    await put(admin, id, SMALL, null);
    await del(admin, id, null);
    const gone = s.now.t + 31 * DAY;
    await purgeDeleted(db, new Date(gone));
    const known = async () => (await db.sql`select 1 from purged_items`).length;
    await purgeDeleted(db, new Date(gone + (PURGED_ID_DAYS - 1) * DAY));
    expect(await known()).toBe(1);
    await purgeDeleted(db, new Date(gone + (PURGED_ID_DAYS + 1) * DAY));
    expect(await known()).toBe(0);
    // The newest MAX_PURGED_IDS of a space stay.
    await db.sql`insert into purged_items (item_id, user_id, purged_at) select gen_random_uuid(), ${admin.userId}, ${new Date(s.now.t).toISOString()}::timestamptz from generate_series(1, ${MAX_PURGED_IDS}::int)`;
    const newest = uuid();
    await put(admin, newest, SMALL, null);
    await del(admin, newest, null);
    await purgeDeleted(db, new Date(s.now.t + 31 * DAY));
    expect(await known()).toBe(MAX_PURGED_IDS);
    expect(await db.sql`select 1 from purged_items where item_id = ${newest}`).toHaveLength(1);
  });
});

describe("the room kept for an item that got smaller (finding 14)", () => {
  /** A member makes the admin's small item big, and puts the same content back. */
  async function grown() {
    const w = await world();
    const id = uuid();
    expect((await w.put(w.admin, id, SMALL)).status).toBe(201);
    expect((await w.put(w.member, id, BIG)).status).toBe(200);
    expect((await w.put(w.member, id, SMALL)).status).toBe(200);
    expect(await w.reserved(id)).toBeGreaterThan(6000);
    return { ...w, id };
  }

  it("is free 30 days after it got smaller, also with saves and a key change in between", async () => {
    const w = await grown();
    await w.later(w.admin, "admin@example.com", 29);
    expect((await w.put(w.admin, w.id, SMALL)).status).toBe(200);
    await w.rotate(SMALL);
    await purgeDeleted(db, new Date(w.s.now.t));
    expect(await w.reserved(w.id)).toBeGreaterThan(6000);
    await purgeDeleted(db, new Date(w.s.now.t + 2 * DAY));
    expect(await w.reserved(w.id)).toBeNull();
  });

  it("is free at once when the member who made it big and small again is removed", async () => {
    const w = await grown();
    await w.rotate(SMALL, [w.member.userId]);
    expect(await w.reserved(w.id)).toBeNull();
  });

  it("stays when a removed member saved junk over someone else's item", async () => {
    const w = await world();
    const id = uuid();
    await w.put(w.admin, id, BIG);
    await w.put(w.member, id, SMALL);
    await w.rotate(SMALL, [w.member.userId]);
    expect(await w.reserved(id)).toBeGreaterThan(6000);
  });
});
