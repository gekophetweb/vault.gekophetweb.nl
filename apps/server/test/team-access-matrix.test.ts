import { describe, expect, it } from "vitest";
import { v7 as uuid } from "uuid";
import { encryptTeamFolderName, encryptTeamItem, encryptTeamName, newItemPayload, sealTeamKey } from "@vault/core";
import { setup, type Setup } from "./helpers/auth.js";
import { withTestDb } from "./helpers/db.js";
import { call, teamWorld, type Team, type U } from "./helpers/team.js";

const { db } = withTestDb();
const enc = (n = 8) => "v1.AAAAAAAAAAAAAAAA." + "x".repeat(n);

/**
 * Every team-scoped call, made by people who must not reach the team. Each answers 404 with a body
 * byte-identical to the same call against a random unknown team id, so nobody can tell an existing
 * team (or row) from a missing one.
 */
type World = Awaited<ReturnType<typeof teamWorld>> & {
  s: Setup;
  /** A live team item, a trashed team item, a live team folder and a trashed team folder (made by the admin). */
  rows: { item: number; itemId: string; trashedItem: string; folder: number; folderId: string; trashedFolder: string; inviteId: string };
};
type Row = {
  name: string;
  /** What a confirmed member gets (positive control); default: a 2xx. */
  memberStatus?: number;
  /** Only admins may make this call: a plain confirmed member gets the same 404. */
  adminOnly: boolean;
  run: (w: World, actor: U, teamId: string) => Response | Promise<Response>;
};

const fakeTeam = (t: Team, id: string): Team => ({ ...t, id, ref: { ...t.ref, teamId: id } });
const itemBody = async (t: Team, id: string, baseRevision: number | null) => ({
  folderId: null,
  ...(await encryptTeamItem(t.key, t.ref, id, newItemPayload({ name: "x" }))),
  baseRevision,
  teamId: t.id,
  keyVersion: 1,
});
const folderBody = async (t: Team, id: string, baseRevision: number | null) => ({
  parentId: null,
  nameEnc: await encryptTeamFolderName(t.key, t.ref, id, "f"),
  baseRevision,
  teamId: t.id,
  keyVersion: 1,
});

const ROWS: Row[] = [
  { name: "team sync", adminOnly: false, run: (w, u, t) => call(w.s, "GET", `/api/teams/${t}/sync`, u.auth) },
  { name: "team sync (delta)", adminOnly: false, run: (w, u, t) => call(w.s, "GET", `/api/teams/${t}/sync?since=0`, u.auth) },
  {
    name: "put item (update)",
    adminOnly: false,
    run: async (w, u, t) =>
      call(w.s, "PUT", `/api/items/${w.rows.itemId}`, u.auth, await itemBody(fakeTeam(w.team, t), w.rows.itemId, w.rows.item)),
  },
  {
    name: "put item (create over an existing id)",
    memberStatus: 409,
    adminOnly: false,
    run: async (w, u, t) => call(w.s, "PUT", `/api/items/${w.rows.itemId}`, u.auth, await itemBody(fakeTeam(w.team, t), w.rows.itemId, null)),
  },
  {
    name: "put item (create)",
    adminOnly: false,
    run: async (w, u, t) => {
      const id = uuid();
      return call(w.s, "PUT", `/api/items/${id}`, u.auth, await itemBody(fakeTeam(w.team, t), id, null));
    },
  },
  { name: "delete item", adminOnly: false, run: (w, u, t) => call(w.s, "DELETE", `/api/items/${w.rows.itemId}`, u.auth, { teamId: t }) },
  {
    name: "restore item",
    adminOnly: false,
    run: (w, u, t) => call(w.s, "POST", `/api/items/${w.rows.trashedItem}/restore`, u.auth, { teamId: t }),
  },
  {
    name: "put folder (update)",
    adminOnly: false,
    run: async (w, u, t) =>
      call(w.s, "PUT", `/api/folders/${w.rows.folderId}`, u.auth, await folderBody(fakeTeam(w.team, t), w.rows.folderId, w.rows.folder)),
  },
  {
    name: "put folder (create)",
    adminOnly: false,
    run: async (w, u, t) => {
      const id = uuid();
      return call(w.s, "PUT", `/api/folders/${id}`, u.auth, await folderBody(fakeTeam(w.team, t), id, null));
    },
  },
  { name: "delete folder", adminOnly: false, run: (w, u, t) => call(w.s, "DELETE", `/api/folders/${w.rows.folderId}`, u.auth, { teamId: t }) },
  {
    name: "restore folder",
    adminOnly: false,
    run: (w, u, t) => call(w.s, "POST", `/api/folders/${w.rows.trashedFolder}/restore`, u.auth, { teamId: t }),
  },
  {
    name: "move-to-team into the team",
    adminOnly: false,
    run: async (w, u, t) => {
      // The actor's own personal item, moved into the team they can't reach.
      const id = uuid();
      const put = await call(w.s, "PUT", `/api/items/${id}`, u.auth, { folderId: null, wrappedItemKey: enc(), payloadEnc: enc(), baseRevision: null });
      expect(put.status).toBe(201);
      const { revision } = (await put.json()) as { revision: number };
      const e = await encryptTeamItem(w.team.key, w.team.ref, id, newItemPayload({ name: "x" }));
      return call(w.s, "POST", `/api/items/${id}/move-to-team`, u.auth, { teamId: t, keyVersion: 1, folderId: null, ...e, baseRevision: revision });
    },
  },
  {
    name: "move-to-team into a team folder",
    adminOnly: false,
    run: async (w, u, t) => {
      const id = uuid();
      const put = await call(w.s, "PUT", `/api/items/${id}`, u.auth, { folderId: null, wrappedItemKey: enc(), payloadEnc: enc(), baseRevision: null });
      const { revision } = (await put.json()) as { revision: number };
      const e = await encryptTeamItem(w.team.key, w.team.ref, id, newItemPayload({ name: "x" }));
      return call(w.s, "POST", `/api/items/${id}/move-to-team`, u.auth, {
        teamId: t,
        keyVersion: 1,
        folderId: w.rows.folderId,
        ...e,
        baseRevision: revision,
      });
    },
  },
  { name: "members list", adminOnly: false, run: (w, u, t) => call(w.s, "GET", `/api/teams/${t}/members`, u.auth) },
  {
    name: "public-key",
    adminOnly: true,
    run: (w, u, t) => call(w.s, "GET", `/api/teams/${t}/members/${w.accepted.userId}/public-key`, u.auth),
  },
  {
    name: "confirm",
    adminOnly: true,
    run: async (w, u, t) =>
      call(w.s, "POST", `/api/teams/${t}/members/${w.accepted.userId}/confirm`, u.auth, {
        wrappedTeamKey: await sealTeamKey(w.team.key, w.accepted.keys.publicKey, w.team.ref, w.accepted.userId),
        keyVersion: 1,
      }),
  },
  { name: "role", adminOnly: true, run: (w, u, t) => call(w.s, "PATCH", `/api/teams/${t}/members/${w.admin.userId}`, u.auth, { role: "member" }) },
  { name: "remove", adminOnly: true, run: (w, u, t) => call(w.s, "DELETE", `/api/teams/${t}/members/${w.admin.userId}`, u.auth) },
  { name: "invite", adminOnly: true, run: (w, u, t) => call(w.s, "POST", `/api/teams/${t}/invites`, u.auth, { email: "new@example.com" }) },
  {
    name: "revoke invite",
    adminOnly: true,
    run: (w, u, t) => call(w.s, "DELETE", `/api/teams/${t}/invites/${w.rows.inviteId}`, u.auth),
  },
  { name: "team audit", adminOnly: true, run: (w, u, t) => call(w.s, "GET", `/api/teams/${t}/audit`, u.auth) },
  {
    name: "rename",
    adminOnly: true,
    run: async (w, u, t) =>
      call(w.s, "PATCH", `/api/teams/${t}`, u.auth, { nameEnc: await encryptTeamName(w.team.key, w.team.ref, "New"), keyVersion: 1 }),
  },
  { name: "delete team", adminOnly: true, run: (w, u, t) => call(w.s, "DELETE", `/api/teams/${t}`, u.auth, { authKey: u.authKey }) },
];
const TODO = ["rotate", "notes"];

async function world(): Promise<World> {
  const s = setup(db);
  const w = await teamWorld(s);
  const a = w.admin.auth;
  const put = async (path: string, body: unknown) => {
    const r = await call(s, "PUT", path, a, body);
    expect(r.status).toBe(201);
    return ((await r.json()) as { revision: number }).revision;
  };
  const [itemId, trashedItem, folderId, trashedFolder] = [uuid(), uuid(), uuid(), uuid()];
  const item = await put(`/api/items/${itemId}`, await itemBody(w.team, itemId, null));
  await put(`/api/items/${trashedItem}`, await itemBody(w.team, trashedItem, null));
  expect((await call(s, "DELETE", `/api/items/${trashedItem}`, a, { teamId: w.team.id })).status).toBe(200);
  const folder = await put(`/api/folders/${folderId}`, await folderBody(w.team, folderId, null));
  await put(`/api/folders/${trashedFolder}`, await folderBody(w.team, trashedFolder, null));
  expect((await call(s, "DELETE", `/api/folders/${trashedFolder}`, a, { teamId: w.team.id })).status).toBe(200);
  expect((await call(s, "POST", `/api/teams/${w.team.id}/invites`, a, { email: "pending@example.com" })).status).toBe(204);
  const members = (await (await call(s, "GET", `/api/teams/${w.team.id}/members`, a)).json()) as { invites: { id: string }[] };
  return { ...w, s, rows: { item, itemId, trashedItem, folder, folderId, trashedFolder, inviteId: members.invites[0]!.id } };
}

const actors = (w: World, adminOnly: boolean): [string, U][] => [
  ["outsider", w.outsider],
  ["accepted", w.accepted],
  ["removed", w.removed],
  ...(adminOnly ? ([["member", w.member]] as [string, U][]) : []),
];

describe("team access matrix", () => {
  for (const row of ROWS) {
    it(`${row.name}: ${row.adminOnly ? "outsider, accepted, removed and member" : "outsider, accepted and removed"} get the unknown-team 404`, async () => {
      const w = await world();
      const snapshot = async () => ({
        items: await db.sql`select id, user_id, team_id, revision, deleted_at, folder_id from items where team_id is not null order by id`,
        folders: await db.sql`select id, revision, deleted_at, parent_id from folders order by id`,
        team: await db.sql`select revision, key_version, name_enc from teams`,
        members: await db.sql`select user_id, role, status from team_members order by user_id`,
        invites: await db.sql`select id from team_invites order by id`,
      });
      const before = await snapshot();
      for (const [who, u] of actors(w, row.adminOnly)) {
        const real = await row.run(w, u, w.team.id);
        const unknown = await row.run(w, u, uuid());
        const [a, b] = [await real.text(), await unknown.text()];
        expect({ who, status: real.status }).toEqual({ who, status: 404 });
        expect({ who, status: unknown.status }).toEqual({ who, status: 404 });
        expect({ who, body: a }).toEqual({ who, body: b });
        expect(JSON.parse(a)).toEqual({ code: "not_found", message: "Not found" });
      }
      // Nothing they tried changed anything in the team.
      expect(await snapshot()).toEqual(before);
      // Positive control: the row is real, a confirmed member (or the admin, for admin-only rows) gets through.
      if (!row.adminOnly) {
        const status = (await row.run(w, w.member, w.team.id)).status;
        if (row.memberStatus) expect(status).toBe(row.memberStatus);
        else expect(status).toBeLessThan(300);
      }
    });
  }
  for (const name of TODO) it.todo(`${name}: outsider, accepted, removed and member get the unknown-team 404`);

  it("a plain member's members list is the restricted view (no ids, no invites)", async () => {
    const w = await world();
    const body = (await (await call(w.s, "GET", `/api/teams/${w.team.id}/members`, w.member.auth)).json()) as Record<string, unknown>;
    expect(body.invites).toBeUndefined();
    expect(body.pendingRemovals).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain(w.accepted.userId);
  });

  it("team rows never show up in the personal sync of anyone; only confirmed members' team list carries the key", async () => {
    const w = await world();
    for (const u of [w.admin, w.member, w.accepted, w.removed, w.outsider]) {
      const body = (await (await call(w.s, "GET", "/api/sync", u.auth)).json()) as {
        items: unknown[];
        folders: unknown[];
        teams: { id: string; status: string; wrappedTeamKey: string | null; nameEnc: string | null }[];
      };
      expect(body.items).toEqual([]);
      expect(body.folders).toEqual([]);
      const mine = body.teams.find((t) => t.id === w.team.id);
      if (u === w.removed || u === w.outsider) expect(mine).toBeUndefined();
      else if (u === w.accepted) expect(mine).toMatchObject({ status: "accepted", wrappedTeamKey: null, nameEnc: null });
      else expect(mine).toMatchObject({ status: "confirmed", wrappedTeamKey: expect.any(String) });
    }
  });
});
