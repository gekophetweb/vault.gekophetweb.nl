import { describe, expect, it } from "vitest";
import { v7 as uuid } from "uuid";
import { TEAM_SIGNATURE_HEADER } from "@vault/api-client";
import {
  createSignKeys,
  encryptTeamFolderName,
  encryptTeamItem,
  encryptTeamName,
  encryptTeamNotes,
  generateKey,
  newItemPayload,
  rotateTeam,
  sealTeamKey,
  signEncryptionKey,
  signTeamChange,
  type SignKeys,
} from "@vault/core";
import { newUser, setup, type Setup } from "./helpers/auth.js";
import { withTestDb } from "./helpers/db.js";
import { call, confirmBody, fullMember, makeTeam, teamWorld, type Team, type U } from "./helpers/team.js";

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
  /** What the admin gets on an admin-only row (positive control). */
  adminStatus?: number;
  /**
   * The call names existing rows of the team by id: with `teamId` set to another team the caller
   * belongs to, those ids are simply not in that space (the same 404).
   */
  namesRows?: true;
  run: (w: World, actor: U, teamId: string) => Response | Promise<Response>;
};

const signKeys = new WeakMap<U, SignKeys>();
/** `call`, signed with the user's signing key (made on the first use): for the routes that take nothing else. */
async function signedCall(s: Setup, u: U, method: string, path: string, body: unknown) {
  let keys = signKeys.get(u);
  if (!keys) {
    const made = await createSignKeys(generateKey());
    keys = made.keys;
    signKeys.set(u, keys);
    await call(s, "PUT", "/api/account/sign-key", u.auth, { ...made.upload, keySig: signEncryptionKey(keys, u.userId, u.keys.publicKey) });
  }
  const accessToken = u.auth.authorization!.slice("Bearer ".length);
  const signature = await signTeamChange(keys, { userId: u.userId, method, path, accessToken, body: JSON.stringify(body) });
  const res = await call(s, method, path, { ...u.auth, [TEAM_SIGNATURE_HEADER]: signature }, body);
  // The other rows send theirs unsigned, as an app from before signing.
  await db.sql`update users set signs_team_changes = false where id = ${u.userId}`;
  return res;
}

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

/** A confirmed member who isn't the caller: aimed at themselves, some calls answer 400 before the team is looked at. */
const other = (w: World, u: U): string => (u.userId === w.member.userId ? w.admin : w.member).userId;

const ROWS: Row[] = [
  { name: "team sync", adminOnly: false, run: (w, u, t) => call(w.s, "GET", `/api/teams/${t}/sync`, u.auth) },
  { name: "team sync (delta)", adminOnly: false, run: (w, u, t) => call(w.s, "GET", `/api/teams/${t}/sync?since=0`, u.auth) },
  {
    name: "put item (update)",
    namesRows: true,
    adminOnly: false,
    run: async (w, u, t) =>
      call(w.s, "PUT", `/api/items/${w.rows.itemId}`, u.auth, await itemBody(fakeTeam(w.team, t), w.rows.itemId, w.rows.item)),
  },
  {
    name: "put item (create over an existing id)",
    namesRows: true,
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
  { name: "delete item", adminOnly: false, namesRows: true, run: (w, u, t) => call(w.s, "DELETE", `/api/items/${w.rows.itemId}`, u.auth, { teamId: t }) },
  {
    name: "restore item",
    adminOnly: false,
    namesRows: true,
    run: (w, u, t) => call(w.s, "POST", `/api/items/${w.rows.trashedItem}/restore`, u.auth, { teamId: t }),
  },
  {
    name: "put folder (update)",
    namesRows: true,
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
  { name: "delete folder", adminOnly: false, namesRows: true, run: (w, u, t) => call(w.s, "DELETE", `/api/folders/${w.rows.folderId}`, u.auth, { teamId: t }) },
  {
    name: "restore folder",
    adminOnly: false,
    namesRows: true,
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
  { name: "admins list", adminOnly: false, run: (w, u, t) => call(w.s, "GET", `/api/teams/${t}/admins`, u.auth) },
  { name: "key links", adminOnly: false, run: (w, u, t) => call(w.s, "GET", `/api/teams/${t}/key-links?since=0`, u.auth) },
  { name: "key links (no since)", adminOnly: false, run: (w, u, t) => call(w.s, "GET", `/api/teams/${t}/key-links`, u.auth) },
  {
    name: "public-key",
    adminOnly: true,
    adminStatus: 200,
    run: (w, u, t) => call(w.s, "GET", `/api/teams/${t}/members/${w.accepted.userId}/public-key`, u.auth),
  },
  {
    name: "confirm",
    adminOnly: true,
    adminStatus: 204,
    run: async (w, u, t) =>
      call(w.s, "POST", `/api/teams/${t}/members/${w.accepted.userId}/confirm`, u.auth, {
        ...(await confirmBody(w.s, w.admin, w.team, w.accepted.userId, w.accepted.keys.publicKey)),
        wrappedTeamKey: await sealTeamKey(w.team.key, w.accepted.keys.publicKey, w.team.ref, w.accepted.userId),
      }),
  },
  { name: "role", adminOnly: true, adminStatus: 409, run: (w, u, t) => call(w.s, "PATCH", `/api/teams/${t}/members/${w.admin.userId}`, u.auth, { role: "member" }) },
  { name: "remove", adminOnly: true, adminStatus: 409, run: (w, u, t) => call(w.s, "DELETE", `/api/teams/${t}/members/${w.admin.userId}`, u.auth) },
  { name: "invite", adminOnly: true, adminStatus: 204, run: (w, u, t) => call(w.s, "POST", `/api/teams/${t}/invites`, u.auth, { email: "new@example.com" }) },
  {
    name: "revoke invite",
    adminOnly: true,
    adminStatus: 204,
    run: (w, u, t) => call(w.s, "DELETE", `/api/teams/${t}/invites/${w.rows.inviteId}`, u.auth),
  },
  { name: "team audit", adminOnly: true, adminStatus: 200, run: (w, u, t) => call(w.s, "GET", `/api/teams/${t}/audit`, u.auth) },
  {
    name: "rename",
    adminOnly: true,
    adminStatus: 200,
    run: async (w, u, t) =>
      call(w.s, "PATCH", `/api/teams/${t}`, u.auth, { nameEnc: await encryptTeamName(w.team.key, w.team.ref, "New"), keyVersion: 1 }),
  },
  {
    name: "rotate",
    adminOnly: true,
    adminStatus: 200,
    run: async (w, u, t) => {
      // A complete, well-formed rotation of the team's real rows, aimed at `t`.
      const [team] = await db.sql`select revision from teams where id = ${w.team.id}`;
      const { body } = await rotateTeam({
        teamId: t,
        fromVersion: 1,
        fromKey: w.team.key,
        name: "Team",
        notes: { removals: [] },
        members: [w.admin, w.member].map((m) => ({ userId: m.userId, publicKey: m.keys.publicKey })),
        items: [w.rows.itemId, w.rows.trashedItem].map((id) => ({ id, payload: newItemPayload({ name: "x" }) })),
        folders: [w.rows.folderId, w.rows.trashedFolder].map((id) => ({ id, name: "f" })),
      });
      return call(w.s, "POST", `/api/teams/${t}/rotate`, u.auth, { ...body, baseRevision: Number(team!.revision) });
    },
  },
  {
    name: "notes",
    adminOnly: true,
    adminStatus: 204,
    run: async (w, u, t) =>
      call(w.s, "PUT", `/api/teams/${t}/notes`, u.auth, {
        notesEnc: await encryptTeamNotes(w.team.key, fakeTeam(w.team, t).ref, { removals: [] }),
        keyVersion: 1,
      }),
  },
  { name: "member lists", adminOnly: false, run: (w, u, t) => call(w.s, "GET", `/api/teams/${t}/rosters?since=0`, u.auth) },
  { name: "member lists (no since)", adminOnly: false, memberStatus: 400, run: (w, u, t) => call(w.s, "GET", `/api/teams/${t}/rosters`, u.auth) },
  {
    name: "reconfirm",
    adminOnly: true,
    adminStatus: 204,
    run: (w, u, t) => call(w.s, "POST", `/api/teams/${t}/members/${other(w, u)}/reconfirm`, u.auth, { rosterSeq: 1, keyVersion: 1, rosterEnc: enc() }),
  },
  { name: "suspend", adminOnly: true, adminStatus: 204, run: (w, u, t) => call(w.s, "POST", `/api/teams/${t}/members/${other(w, u)}/suspend`, u.auth) },
  { name: "give access back", adminOnly: true, adminStatus: 204, run: (w, u, t) => call(w.s, "DELETE", `/api/teams/${t}/members/${other(w, u)}/suspend`, u.auth) },
  { name: "empty trash", adminOnly: true, adminStatus: 200, run: (w, u, t) => call(w.s, "POST", `/api/teams/${t}/empty-trash`, u.auth) },
  { name: "hold writes", adminOnly: true, adminStatus: 200, run: (w, u, t) => signedCall(w.s, u, "POST", `/api/teams/${t}/hold-writes`, {}) },
  { name: "allowed networks", adminOnly: true, adminStatus: 200, run: (w, u, t) => call(w.s, "GET", `/api/teams/${t}/ip-allowlist`, u.auth) },
  {
    name: "change allowed networks",
    adminOnly: true,
    adminStatus: 200,
    run: (w, u, t) => call(w.s, "PUT", `/api/teams/${t}/ip-allowlist`, u.auth, { entries: [], previous: [] }),
  },
  { name: "record a team export", adminOnly: true, adminStatus: 204, run: (w, u, t) => call(w.s, "POST", "/api/audit/export", u.auth, { kind: "plain", teamId: t }) },
  { name: "delete team", adminOnly: true, adminStatus: 204, run: (w, u, t) => call(w.s, "DELETE", `/api/teams/${t}`, u.auth, { authKey: u.authKey }) },
];

async function world(opts: Parameters<typeof setup>[1] = {}): Promise<World> {
  const s = setup(db, opts);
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

/** Every team-held row and setting a refused call could have touched. */
const snapshot = async () => ({
  items: await db.sql`select id, user_id, team_id, revision, deleted_at, folder_id, wrapped_item_key, payload_enc, key_version from items where team_id is not null order by id`,
  folders: await db.sql`select id, revision, deleted_at, parent_id, name_enc, key_version from folders order by id`,
  team: await db.sql`select id, revision, key_version, name_enc, notes_enc, roster_enc, rotation_pending, pending_removals from teams order by id`,
  links: await db.sql`select team_id, key_version, link_enc from team_key_links order by team_id, key_version`,
  members: await db.sql`select team_id, user_id, role, status, wrapped_team_key, key_version from team_members order by team_id, user_id`,
  invites: await db.sql`select id from team_invites order by id`,
});

/** `real` and `unknown` are both the 404, byte for byte. */
async function sameNotFound(label: string, real: Response, unknown: Response): Promise<void> {
  const [a, b] = [await real.text(), await unknown.text()];
  expect({ label, status: real.status }).toEqual({ label, status: 404 });
  expect({ label, status: unknown.status }).toEqual({ label, status: 404 });
  expect({ label, body: a }).toEqual({ label, body: b });
  expect(JSON.parse(a)).toEqual({ code: "not_found", message: "Not found" });
}

describe("team access matrix", () => {
  for (const row of ROWS) {
    it(`${row.name}: ${row.adminOnly ? "outsider, accepted, removed and member" : "outsider, accepted and removed"} get the unknown-team 404`, async () => {
      const w = await world();
      const before = await snapshot();
      for (const [who, u] of actors(w, row.adminOnly)) {
        await sameNotFound(who, await row.run(w, u, w.team.id), await row.run(w, u, uuid()));
      }
      // Nothing they tried changed anything in the team.
      expect(await snapshot()).toEqual(before);
      // Positive control, so the 404s above mean something: a confirmed member gets through on a
      // member row, the admin on an admin-only row with that row's own answer (role and remove aim
      // at the only admin, so they get their 409 last_admin rather than a 404).
      if (row.adminOnly) {
        expect(row.adminStatus).toBeDefined();
        const status = (await row.run(w, w.admin, w.team.id)).status;
        expect({ row: row.name, status }).toEqual({ row: row.name, status: row.adminStatus });
      } else {
        const status = (await row.run(w, w.member, w.team.id)).status;
        if (row.memberStatus) expect(status).toBe(row.memberStatus);
        else expect(status).toBeLessThan(300);
      }
    });
  }

  it("a confirmed member of another team: team A's endpoints and rows answer the unknown-team 404, also through their own team", async () => {
    // Two more accounts than one IP may register per hour.
    const w = await world({ rateLimits: { register: { limit: 100, windowMs: 3_600_000 } } });
    const bAdmin = await newUser(w.s, "b-admin@example.com");
    const teamB = await makeTeam(w.s, bAdmin);
    const b = await fullMember(w.s, bAdmin, teamB, "b-member@example.com");
    const before = await snapshot();
    for (const row of ROWS) {
      await sameNotFound(`${row.name} (teamId A)`, await row.run(w, b, w.team.id), await row.run(w, b, uuid()));
      // Team A's row ids, written through team B (which b can reach): they are not in that space.
      if (row.namesRows) await sameNotFound(`${row.name} (teamId B)`, await row.run(w, b, teamB.id), await row.run(w, b, uuid()));
    }
    expect(await snapshot()).toEqual(before);
  });

  it("only the accepted member sees who confirms them", async () => {
    const w = await world();
    const ask = (u: U, t: string) => call(w.s, "GET", `/api/teams/${t}/confirming-admin?list=1`, u.auth);
    const everyone: [string, U][] = [...actors(w, true), ["admin", w.admin]];
    // Before an admin opened the check, the accepted member gets the 404 too.
    for (const [who, u] of everyone) await sameNotFound(who, await ask(u, w.team.id), await ask(u, uuid()));
    expect((await call(w.s, "GET", `/api/teams/${w.team.id}/members/${w.accepted.userId}/public-key`, w.admin.auth)).status).toBe(200);
    for (const [who, u] of everyone) if (who !== "accepted") await sameNotFound(who, await ask(u, w.team.id), await ask(u, uuid()));
    // This admin has no signing key yet, which only the accepted member is told.
    expect([200, 409]).toContain((await ask(w.accepted, w.team.id)).status);
  });

  it("has a row for every team route", async () => {
    const w = await world({ rateLimits: { register: { limit: 100, windowMs: 3_600_000 } } });
    const asked: string[] = [];
    const s = { ...w.s, app: { request: (path: string, init: RequestInit) => (asked.push(`${init.method} ${path.split("?")[0]}`), w.s.app.request(path, init)) } } as unknown as Setup;
    for (const row of ROWS) await row.run({ ...w, s }, w.outsider, uuid());
    const routes = [...new Set(w.s.app.routes.filter((r) => r.method !== "ALL" && r.path.startsWith("/api/teams/:id")).map((r) => `${r.method} ${r.path}`))];
    expect(routes.length).toBeGreaterThan(20);
    const missing = routes.filter((r) => !asked.some((a) => new RegExp(`^${r.replace(/:\w+/g, "[^/]+")}$`).test(a)));
    // Its own test above: its positive control is the accepted member.
    expect(missing).toEqual(["GET /api/teams/:id/confirming-admin"]);
  });

  it("a team-scoped call on another user's personal item id is the same 404", async () => {
    const w = await world();
    const id = uuid();
    const put = await call(w.s, "PUT", `/api/items/${id}`, w.outsider.auth, {
      folderId: null,
      wrappedItemKey: enc(),
      payloadEnc: enc(),
      baseRevision: null,
    });
    expect(put.status).toBe(201);
    const { revision } = (await put.json()) as { revision: number };
    const personal = () => db.sql`select user_id, team_id, revision, deleted_at, wrapped_item_key, payload_enc from items where id = ${id}`;
    const before = { team: await snapshot(), personal: await personal() };
    const t = w.team;
    const update = async (target: string) => call(w.s, "PUT", `/api/items/${target}`, w.member.auth, await itemBody(t, target, revision));
    const del = (target: string) => call(w.s, "DELETE", `/api/items/${target}`, w.member.auth, { teamId: t.id });
    const restore = (target: string) => call(w.s, "POST", `/api/items/${target}/restore`, w.member.auth, { teamId: t.id });
    type Run = (target: string) => Response | Promise<Response>;
    const calls: [string, Run, Run][] = [
      ["put (update)", update, update],
      // A create on an unused id would succeed, so its unknown control is an update of one.
      ["put (create over the id)", async (target) => call(w.s, "PUT", `/api/items/${target}`, w.member.auth, await itemBody(t, target, null)), update],
      ["delete", del, del],
      ["restore", restore, restore],
    ];
    for (const [what, run, control] of calls) await sameNotFound(what, await run(id), await control(uuid()));
    expect({ team: await snapshot(), personal: await personal() }).toEqual(before);
  });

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
