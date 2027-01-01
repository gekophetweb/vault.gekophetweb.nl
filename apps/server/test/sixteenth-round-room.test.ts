import { expect, it } from "vitest";
import { v7 as uuid } from "uuid";
import { newUser, setup } from "./helpers/auth.js";
import { withTestDb } from "./helpers/db.js";
import { call, fullMember, makeTeam, type U } from "./helpers/team.js";
import { JUNK, enc, type Body } from "./helpers/room.js";

// Security audit 2026-12-31, sixteenth round, finding 2: a key change only looked at what the items store, and a save at what they
// count for, with the room kept for good copies. An admin filled that room in a key change, and could not be removed after it.
const { db } = withTestDb();
const sealed = () => "s1." + "A".repeat(43) + "." + "A".repeat(16) + "." + "A".repeat(64);
const big = (): Body => ({ wrappedItemKey: enc(), payloadEnc: enc(44_000) });

it("an admin can't fill the room of the good copies with a key change, and can be removed", async () => {
  const s = setup(db);
  const admin = await newUser(s, "admin@example.com");
  const team = await makeTeam(s, admin);
  const eve = await fullMember(s, admin, team, "eve@example.com");
  expect((await call(s, "PATCH", `/api/teams/${team.id}/members/${eve.userId}`, admin.auth, { role: "admin" })).status).toBe(204);
  const one = big();
  const small: Body = { wrappedItemKey: enc(), payloadEnc: enc() };
  const good = new Set(Array.from({ length: 620 }, () => uuid()));
  const hers = new Set(Array.from({ length: 700 }, () => uuid()));
  // Put in directly; everything after this goes through the server.
  for (const [ids, by, body] of [[good, admin.userId, one], [hers, eve.userId, small]] as const)
    await db.sql`insert into items (id, team_id, key_version, created_by, wrapped_item_key, payload_enc, revision)
      select x::uuid, ${team.id}, 1, ${by}, ${body.wrappedItemKey}, ${body.payloadEnc}, 1 from unnest(${[...ids]}::text[]) x`;
  let kv = 1;
  const rotate = async (u: U, change: (id: string, b: Body) => Body, remove: string[] = []) => {
    const [t] = await db.sql`select revision::int as revision from teams where id = ${team.id}`;
    const members = (await db.sql`select user_id from team_members where team_id = ${team.id}`).map((m) => m.user_id as string).filter((m) => !remove.includes(m));
    const rows = await db.sql`select id, wrapped_item_key as k, payload_enc as p from items where team_id = ${team.id}`;
    const r = await call(s, "POST", `/api/teams/${team.id}/rotate`, u.auth, {
      baseRevision: t!.revision, keyVersion: kv + 1, nameEnc: enc(), notesEnc: enc(), rosterEnc: enc(), keyLink: enc(), removeUserIds: remove,
      members: members.map((userId) => ({ userId, wrappedTeamKey: sealed() })), folders: [],
      items: rows.map((i) => ({ id: i.id, ...change(i.id as string, { wrappedItemKey: i.k as string, payloadEnc: i.p as string }) })),
    });
    if (r.status !== 200) return `${r.status} ${((await r.json()) as { message: string }).message}`;
    kv++;
    return "ok";
  };
  const junk = (b: Body): Body => ({ ...JUNK, wrappedItemKey: b.wrappedItemKey });
  // Junk in every good item, and 44,000 characters in each of hers.
  expect(await rotate(eve, (id, b) => (good.has(id) ? junk(b) : { ...one, wrappedItemKey: b.wrappedItemKey }))).toBe("400 Invalid request: quota exceeded");
  // Only the junk is taken, as a key change always was; the good copies come back in the one that removes her.
  expect(await rotate(eve, (id, b) => (good.has(id) ? junk(b) : b))).toBe("ok");
  expect(await rotate(admin, (id, b) => (good.has(id) ? { ...one, wrappedItemKey: b.wrappedItemKey } : b), [eve.userId])).toBe("ok");
  const [left] = await db.sql`select count(*)::int as n from team_members where team_id = ${team.id} and user_id = ${eve.userId}`;
  expect(left!.n).toBe(0);
}, 60_000);
