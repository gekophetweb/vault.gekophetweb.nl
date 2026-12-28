import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { v7 as uuid } from "uuid";
import { purgeDeleted } from "../src/vault/purge.js";
import { newUser, setup } from "./helpers/auth.js";
import { withTestDb } from "./helpers/db.js";
import { call, fullMember, makeTeam, type U } from "./helpers/team.js";

// Security audit 2026-12-27, twelfth round, findings 12 and 13: short junk saved over a team's items freed their room. The good copy that
// a device puts back was then charged to its owner, or didn't fit any more, and neither did the key change that carried it.
const { db } = withTestDb();
const b64 = (n: number) => randomBytes(n).toString("base64url");
const junk = (n = 48) => `v1.${b64(12)}.${b64(n)}`;
const sealed = () => `s1.${b64(32)}.${b64(12)}.${b64(48)}`;
const MIB = 1024 * 1024;
const GOOD = { wrappedItemKey: junk(), payloadEnc: junk(6000) };
const JUNK = { wrappedItemKey: junk(), payloadEnc: junk() };
type Body = { wrappedItemKey: string; payloadEnc: string };

async function world() {
  const s = setup(db);
  const admin = await newUser(s, "admin@example.com");
  const team = await makeTeam(s, admin);
  const member = await fullMember(s, admin, team, "member@example.com");
  const row = async (id: string) => (await db.sql`select revision::int as revision, created_by, octet_length(payload_enc) as size from items where id = ${id}`)[0]!;
  const put = async (u: U, id: string, body: Body) => {
    const [cur] = await db.sql`select revision::int as revision from items where id = ${id}`;
    const r = await call(s, "PUT", `/api/items/${id}`, u.auth, { folderId: null, ...body, baseRevision: cur?.revision ?? null, teamId: team.id, keyVersion: 1 });
    return r.status < 300 ? "ok" : ((await r.json()) as { message: string }).message;
  };
  /** `u` is `room` bytes from what one account may store in teams. */
  const nearlyOut = async (u: U, room: number) => {
    for (let i = 0; i < 4; i++) {
      const other = uuid();
      await db.sql`insert into teams (id) values (${other})`;
      await db.sql`insert into items (id, team_id, key_version, created_by, wrapped_item_key, payload_enc, revision)
        values (${uuid()}, ${other}, 1, ${u.userId}, 'k', repeat('x', ${64 * MIB - 1 - (i === 0 ? room : 0)}::int), 1)`;
    }
  };
  /** Other items fill the team, up to `room` bytes. */
  const fill = async (room: number) => {
    const [used] = await db.sql`select coalesce(sum(octet_length(payload_enc) + octet_length(wrapped_item_key)), 0)::int as n from items where team_id = ${team.id}`;
    const id = uuid();
    await db.sql`insert into items (id, team_id, key_version, created_by, wrapped_item_key, payload_enc, revision)
      values (${id}, ${team.id}, 1, null, 'k', repeat('x', ${64 * MIB - Number(used!.n) - room - 1}::int), 1)`;
    return id;
  };
  return { s, admin, member, team, row, put, nearlyOut, fill };
}

describe("a good copy put back over junk (finding 12)", () => {
  it.each(["the owner of the item", "someone else"])("costs whoever puts it back nothing, when %s saved the junk", async (who) => {
    const { admin, member, row, put, nearlyOut } = await world();
    const id = uuid();
    expect(await put(admin, id, GOOD)).toBe("ok");
    await nearlyOut(member, 1000);
    expect(await put(who === "someone else" ? member : admin, id, JUNK)).toBe("ok");
    expect(await put(member, id, GOOD)).toBe("ok");
    expect(await row(id)).toMatchObject({ created_by: admin.userId, size: GOOD.payloadEnc.length });
    // More than there was is charged as before.
    expect(await put(member, id, { ...GOOD, payloadEnc: junk(7000) })).toMatch(/quota/);
  });

  it("junk over one's own items doesn't make room for more", async () => {
    const { admin, put, nearlyOut } = await world();
    const id = uuid();
    expect(await put(admin, id, GOOD)).toBe("ok");
    await nearlyOut(admin, 1000 + GOOD.payloadEnc.length + GOOD.wrappedItemKey.length);
    expect(await put(admin, id, JUNK)).toBe("ok");
    expect(await put(admin, uuid(), GOOD)).toMatch(/quota/);
    expect(await put(admin, id, GOOD)).toBe("ok");
  });
});

describe("the room of an item with junk over it, in a full team (finding 13)", () => {
  it("can't be taken, so the good copy still fits", async () => {
    const { admin, member, put, fill } = await world();
    const id = uuid();
    expect(await put(admin, id, GOOD)).toBe("ok");
    await fill(200);
    expect(await put(member, id, JUNK)).toBe("ok");
    expect(await put(member, uuid(), { ...JUNK, payloadEnc: junk(3000) })).toMatch(/quota/);
    expect(await put(admin, id, GOOD)).toBe("ok");
  });

  it("is still there for the key change that removes the member", async () => {
    const { s, admin, member, team, row, put, fill, nearlyOut } = await world();
    const id = uuid();
    expect(await put(admin, id, GOOD)).toBe("ok");
    const other = await fill(200);
    expect(await put(member, id, JUNK)).toBe("ok");
    expect(await put(member, uuid(), { ...JUNK, payloadEnc: junk(3000) })).toMatch(/quota/);
    // A small stand-in for the big row, so the request stays small: what the team holds, it holds.
    await db.sql`update items set payload_enc = ${JUNK.payloadEnc}, reserved_size = octet_length(payload_enc) where id = ${other}`;
    await nearlyOut(admin, 1000);
    const [t] = await db.sql`select revision::int as revision from teams where id = ${team.id}`;
    const rotate = await call(s, "POST", `/api/teams/${team.id}/rotate`, admin.auth, {
      baseRevision: t!.revision, keyVersion: 2, nameEnc: junk(), notesEnc: junk(), rosterEnc: junk(), keyLink: junk(), removeUserIds: [member.userId],
      members: [{ userId: admin.userId, wrappedTeamKey: sealed() }], items: [{ id, ...GOOD }, { id: other, ...JUNK }], folders: [],
    });
    expect([rotate.status, await rotate.text()]).toEqual([200, expect.anything()]);
    expect(await row(id)).toMatchObject({ size: GOOD.payloadEnc.length, created_by: admin.userId });
    // What wasn't put back in that key change keeps its room.
    expect(await db.sql`select reserved_size > 60000000 as kept from items where id = ${other}`).toEqual([{ kept: true }]);
  });

  it("is free again once nobody has saved the item for 30 days, or once it is deleted for good", async () => {
    const { s, admin, put, fill } = await world();
    const id = uuid();
    expect(await put(admin, id, GOOD)).toBe("ok");
    await fill(200);
    expect(await put(admin, id, JUNK)).toBe("ok");
    const day = 86_400_000;
    await purgeDeleted(db, new Date(s.now.t + 29 * day));
    expect(await put(admin, uuid(), { ...JUNK, payloadEnc: junk(3000) })).toMatch(/quota/);
    await purgeDeleted(db, new Date(s.now.t + 31 * day));
    expect(await put(admin, uuid(), { ...JUNK, payloadEnc: junk(3000) })).toBe("ok");
  });
});
