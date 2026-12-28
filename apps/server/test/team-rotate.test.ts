import { describe, expect, it } from "vitest";
import { v7 as uuid } from "uuid";
import {
  decryptTeamFolderName,
  decryptTeamItem,
  decryptTeamName,
  decryptTeamNotes,
  decryptTeamRoster,
  encryptTeamFolderName,
  encryptTeamItem,
  encryptTeamNotes,
  newItemPayload,
  fromB64url,
  openTeamKey,
  rotateTeam,
  toB64url,
  unwrapTeamKeyLink,
  type TeamNotes,
} from "@vault/core";
import * as S from "@vault/api-client";
import { rotateBodyLimit } from "../src/teams/rotate.js";
import { QUOTA_CHARS } from "../src/vault/routes.js";
import { setup } from "./helpers/auth.js";
import { withTestDb } from "./helpers/db.js";
import { call, confirm, teamWorld, type Team, type U } from "./helpers/team.js";

const { db } = withTestDb();

type Row = { id: string; revision: number; deletedAt: string | null; wrappedItemKey: string; payloadEnc: string };
type FolderRow = { id: string; revision: number; deletedAt: string | null; nameEnc: string };
type Sync = { revision: number; items: Row[]; folders: FolderRow[] };
type TeamDto = {
  id: string;
  keyVersion: number;
  wrappedTeamKey: string | null;
  rotationPending: boolean;
  nameEnc: string | null;
  notesEnc: string | null;
  rosterEnc: string | null;
};
type Links = { links: { keyVersion: number; linkEnc: string }[] };
const json = async <T>(r: Response) => (await r.json()) as T;
const NOT_FOUND = { code: "not_found", message: "Not found" };

async function world() {
  const s = setup(db);
  const w = await teamWorld(s);
  const a = w.admin.auth;
  const ids = { live: uuid(), trashed: uuid(), folder: uuid(), trashedFolder: uuid() };
  const putItem = async (id: string, name: string) => {
    const e = await encryptTeamItem(w.team.key, w.team.ref, id, newItemPayload({ name }));
    const r = await call(s, "PUT", `/api/items/${id}`, a, { folderId: null, ...e, baseRevision: null, teamId: w.team.id, keyVersion: 1 });
    expect(r.status).toBe(201);
  };
  const putFolder = async (id: string) => {
    const nameEnc = await encryptTeamFolderName(w.team.key, w.team.ref, id, `folder ${id}`);
    const r = await call(s, "PUT", `/api/folders/${id}`, a, { parentId: null, nameEnc, baseRevision: null, teamId: w.team.id, keyVersion: 1 });
    expect(r.status).toBe(201);
  };
  await putItem(ids.live, "Live login");
  await putItem(ids.trashed, "Trashed login");
  expect((await call(s, "DELETE", `/api/items/${ids.trashed}`, a, { teamId: w.team.id })).status).toBe(200);
  await putFolder(ids.folder);
  await putFolder(ids.trashedFolder);
  expect((await call(s, "DELETE", `/api/folders/${ids.trashedFolder}`, a, { teamId: w.team.id })).status).toBe(200);
  const sync = (u: U, teamId = w.team.id) => call(s, "GET", `/api/teams/${teamId}/sync`, u.auth);
  const teamOf = async (u: U) => (await json<{ teams: TeamDto[] }>(await call(s, "GET", "/api/teams", u.auth))).teams.find((t) => t.id === w.team.id);
  const rotate = (u: U, body: unknown) => call(s, "POST", `/api/teams/${w.team.id}/rotate`, u.auth, body);
  return { s, ...w, ids, sync, teamOf, rotate };
}
type W = Awaited<ReturnType<typeof world>>;

/**
 * What an admin's client does: sync, decrypt every row (trash included) with `t`'s key, take the
 * confirmed members and their public keys from the admin members view, and rotate. `skip` leaves
 * members out (to build a body that misses one).
 */
async function build(w: W, by: U, t: Team, o: { notes?: TeamNotes; skip?: string[] } = {}) {
  const view = await call(w.s, "GET", `/api/teams/${t.id}/members`, by.auth);
  expect(view.status).toBe(200);
  const members = (await json<{ members: { userId: string; status: string; publicKey: string | null }[] }>(view)).members
    .filter((m) => m.status === "confirmed" && !(o.skip ?? []).includes(m.userId))
    .map((m) => ({ userId: m.userId, publicKey: fromB64url(m.publicKey!) }));
  const r = await w.sync(by);
  expect(r.status).toBe(200);
  const sync = await json<Sync>(r);
  const items = await Promise.all(
    sync.items.map(async (i) => ({ id: i.id, payload: await decryptTeamItem(t.key, t.ref, i.id, i.wrappedItemKey, i.payloadEnc) })),
  );
  const folders = await Promise.all(
    sync.folders.map(async (f) => ({ id: f.id, name: await decryptTeamFolderName(t.key, t.ref, f.id, f.nameEnc) })),
  );
  const { teamKey, body } = await rotateTeam({
    teamId: t.id,
    fromVersion: t.ref.keyVersion,
    fromKey: t.key,
    name: "Team",
    notes: o.notes ?? { removals: [] },
    members,
    items,
    folders,
  });
  const next: Team = { id: t.id, key: teamKey, ref: { teamId: t.id, keyVersion: body.keyVersion } };
  return { body: { ...body, baseRevision: sync.revision }, next, before: sync };
}

describe("a member who is being removed", () => {
  const path = (w: W, u: U) => `/api/teams/${w.team.id}/members/${u.userId}/suspend`;

  it("loses all access at once, so they can't keep the rotation from landing, and never gets the new key", async () => {
    const w = await world();
    const id = uuid();
    const write = async (base: number | null) => {
      const e = await encryptTeamItem(w.team.key, w.team.ref, id, newItemPayload({ name: "noise" }));
      return call(w.s, "PUT", `/api/items/${id}`, w.member.auth, { folderId: null, ...e, baseRevision: base, teamId: w.team.id, keyVersion: 1 });
    };
    expect((await write(null)).status).toBe(201);
    expect((await call(w.s, "POST", path(w, w.member), w.admin.auth)).status).toBe(204);
    expect((await write(null)).status).toBe(404);
    expect((await w.sync(w.member)).status).toBe(404);
    expect(await w.teamOf(w.member)).toBeUndefined();
    const view = await json<{ members: { userId: string; suspended?: boolean }[] }>(await call(w.s, "GET", `/api/teams/${w.team.id}/members`, w.admin.auth));
    expect(view.members.find((m) => m.userId === w.member.userId)?.suspended).toBe(true);
    // A rotation that would seal the new key to them is refused; the one that removes them lands.
    const keeping = await build(w, w.admin, w.team);
    expect((await w.rotate(w.admin, keeping.body)).status).toBe(409);
    const { body } = await build(w, w.admin, w.team, { skip: [w.member.userId] });
    const r = await w.rotate(w.admin, { ...body, removeUserIds: [w.member.userId.toUpperCase()] });
    expect(r.status).toBe(200);
    expect(await db.sql`select 1 from team_members where user_id = ${w.member.userId}`).toHaveLength(0);
  });

  it("gets the access back when the removal is called off; only an admin can do either, never to themselves", async () => {
    const w = await world();
    for (const [by, target, status] of [
      [w.member, w.admin, 404],
      [w.outsider, w.member, 404],
      [w.admin, w.accepted, 404],
      [w.admin, w.admin, 400],
    ] as const) {
      expect((await call(w.s, "POST", path(w, target), by.auth)).status).toBe(status);
    }
    expect((await call(w.s, "POST", path(w, w.member), w.admin.auth)).status).toBe(204);
    expect((await call(w.s, "DELETE", path(w, w.member), w.member.auth)).status).toBe(400);
    expect((await w.sync(w.member)).status).toBe(404);
    expect((await call(w.s, "DELETE", path(w, w.member), w.admin.auth)).status).toBe(204);
    expect((await w.sync(w.member)).status).toBe(200);
  });

  it("an admin whose access is stopped doesn't count as the other admin", async () => {
    const w = await world();
    expect((await call(w.s, "PATCH", `/api/teams/${w.team.id}/members/${w.member.userId}`, w.admin.auth, { role: "admin" })).status).toBe(204);
    expect((await call(w.s, "POST", path(w, w.member), w.admin.auth)).status).toBe(204);
    expect((await call(w.s, "PATCH", `/api/teams/${w.team.id}/members/${w.admin.userId}`, w.admin.auth, { role: "member" })).status).toBe(409);
    expect((await call(w.s, "DELETE", `/api/teams/${w.team.id}/members/${w.admin.userId}`, w.admin.auth)).status).toBe(409);
  });
});

describe("limits of a full team", () => {
  it("a rotation of a team filled to every limit fits the body limit, with the longest list of passwords to change", () => {
    const uuidJson = 36 + '{"id":"","wrappedItemKey":"","payloadEnc":""},'.length;
    const most =
      QUOTA_CHARS +
      S.MAX_ITEMS_PER_USER * uuidJson +
      S.MAX_FOLDERS_PER_USER * (S.MAX_NAME_CHARS + 36 + '{"id":"","nameEnc":""},'.length) +
      S.MAX_NOTES_CHARS +
      S.MAX_TEAM_MEMBERS * 700 +
      90_000 * 2;
    expect(rotateBodyLimit()).toBeGreaterThan(most);
  });

  it("a small team's rotation body is limited by what it stores, not by the size of a full team (sixth review)", async () => {
    const w = await world();
    const { body } = await build(w, w.admin, w.team);
    const r = await w.rotate(w.admin, { ...body, padding: "A".repeat(8 * 1024 * 1024) });
    expect(r.status).toBe(413);
  });

  it("takes a long list of passwords to change, also on its own", async () => {
    const w = await world();
    const notesEnc = `v1.${"A".repeat(16)}.${"A".repeat(S.MAX_NOTES_CHARS - 20)}`;
    const { body } = await build(w, w.admin, w.team);
    expect((await w.rotate(w.admin, { ...body, notesEnc })).status).toBe(200);
    expect((await call(w.s, "PUT", `/api/teams/${w.team.id}/notes`, w.admin.auth, { notesEnc, keyVersion: 2 })).status).toBe(204);
  });
});

describe("emptying the team's trash", () => {
  it("an admin deletes it for good; the team's other rows stay; nobody else can", async () => {
    const w = await world();
    const empty = (u: U) => call(w.s, "POST", `/api/teams/${w.team.id}/empty-trash`, u.auth);
    expect((await empty(w.member)).status).toBe(404);
    const cursor = (await json<Sync>(await w.sync(w.admin))).revision;
    const r = await empty(w.admin);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ removed: 2 });
    // A device that still held them hears of it: its delta can't be trusted, so it starts over.
    const delta = await json<Sync & { reset: boolean }>(await call(w.s, "GET", `/api/teams/${w.team.id}/sync?since=${cursor}`, w.member.auth));
    expect(delta.reset).toBe(true);
    expect(delta.items.map((i) => i.id)).toEqual([w.ids.live]);
    expect(delta.folders.map((f) => f.id)).toEqual([w.ids.folder]);
  });
});

describe("team key rotation", () => {
  it("after a removal: 200, rotationPending clears, every member opens the new key, every row is re-keyed, old-version writes 409", async () => {
    const w = await world();
    expect((await w.teamOf(w.admin))?.rotationPending).toBe(true);
    const { body, next, before } = await build(w, w.admin, w.team);
    // The admin view named exactly the remaining confirmed members.
    expect(body.members.map((m) => m.userId).sort()).toEqual([w.admin.userId, w.member.userId].sort());
    const r = await w.rotate(w.admin, body);
    expect(r.status).toBe(200);
    expect(await json<TeamDto>(r)).toMatchObject({ id: w.team.id, keyVersion: 2, rotationPending: false });

    for (const u of [w.admin, w.member]) {
      const dto = (await w.teamOf(u))!;
      expect(dto).toMatchObject({ keyVersion: 2, rotationPending: false });
      expect(await openTeamKey(u.keys, dto.wrappedTeamKey!, next.ref, u.userId)).toEqual(next.key);
      expect(await decryptTeamName(next.key, next.ref, dto.nameEnc!)).toBe("Team");
    }
    // The admin view has no pending removals left.
    const members = await json<{ pendingRemovals: unknown[] }>(await call(w.s, "GET", `/api/teams/${w.team.id}/members`, w.admin.auth));
    expect(members.pendingRemovals).toEqual([]);

    // Every row, the trash included, opens with the new key only; every item has a new item key.
    const after = await json<Sync>(await w.sync(w.member));
    expect(after.items.map((i) => i.id).sort()).toEqual([w.ids.live, w.ids.trashed].sort());
    expect(after.folders.map((f) => f.id).sort()).toEqual([w.ids.folder, w.ids.trashedFolder].sort());
    expect(after.items.find((i) => i.id === w.ids.trashed)!.deletedAt).not.toBeNull();
    for (const i of after.items) {
      expect(i.revision).toBe(after.revision);
      expect(i.wrappedItemKey).not.toBe(before.items.find((b) => b.id === i.id)!.wrappedItemKey);
      expect((await decryptTeamItem(next.key, next.ref, i.id, i.wrappedItemKey, i.payloadEnc)).name).toMatch(/login$/);
      // The removed member's old team key opens nothing the team now holds.
      await expect(decryptTeamItem(w.team.key, w.team.ref, i.id, i.wrappedItemKey, i.payloadEnc)).rejects.toThrow();
    }
    for (const f of after.folders) {
      expect(await decryptTeamFolderName(next.key, next.ref, f.id, f.nameEnc)).toBe(`folder ${f.id}`);
      await expect(decryptTeamFolderName(w.team.key, w.team.ref, f.id, f.nameEnc)).rejects.toThrow();
    }
    expect((await w.sync(w.removed)).status).toBe(404);

    // A member still `accepted` is untouched.
    const [acc] = await db.sql`select status, key_version, wrapped_team_key from team_members where user_id = ${w.accepted.userId}`;
    expect(acc).toEqual({ status: "accepted", key_version: null, wrapped_team_key: null });

    // Writes under the old key version are refused; under the new one they go through.
    const live = after.items.find((i) => i.id === w.ids.live)!;
    const oldPut = async (t: Team, id: string, baseRevision: number | null) =>
      call(w.s, "PUT", `/api/items/${id}`, w.member.auth, {
        folderId: null,
        ...(await encryptTeamItem(t.key, t.ref, id, newItemPayload({ name: "Edited" }))),
        baseRevision,
        teamId: w.team.id,
        keyVersion: t.ref.keyVersion,
      });
    expect((await oldPut(w.team, w.ids.live, live.revision)).status).toBe(409);
    expect((await oldPut(w.team, uuid(), null)).status).toBe(409);
    const folderPut = await call(w.s, "PUT", `/api/folders/${uuid()}`, w.member.auth, {
      parentId: null,
      nameEnc: await encryptTeamFolderName(w.team.key, w.team.ref, uuid(), "x"),
      baseRevision: null,
      teamId: w.team.id,
      keyVersion: 1,
    });
    expect(folderPut.status).toBe(409);
    expect((await oldPut(next, w.ids.live, live.revision)).status).toBe(200);

    const audit = await json<{ events: { event: string }[] }>(await call(w.s, "GET", `/api/teams/${w.team.id}/audit`, w.admin.auth));
    expect(audit.events.map((e) => e.event)).toContain("team_rotated");
  });

  it("a rotation stores its roster and key link; confirmed members read the links since a version", async () => {
    const w = await world();
    const links = (u: U, since?: number) =>
      call(w.s, "GET", `/api/teams/${w.team.id}/key-links${since === undefined ? "" : `?since=${since}`}`, u.auth);
    expect(await json<Links>(await links(w.member))).toEqual({ links: [], more: false });
    const one = await build(w, w.admin, w.team);
    expect((await w.rotate(w.admin, one.body)).status).toBe(200);
    const [row] = await db.sql`select roster_enc from teams where id = ${w.team.id}`;
    expect(row!.roster_enc).toBe(one.body.rosterEnc);
    for (const u of [w.admin, w.member]) {
      const dto = (await w.teamOf(u))!;
      expect(dto.rosterEnc).toBe(one.body.rosterEnc);
      // The roster is the members sealed to, without the removed one.
      const roster = await decryptTeamRoster(one.next.key, one.next.ref, dto.rosterEnc!);
      expect(roster.members.map((m) => m.userId).sort()).toEqual([w.admin.userId, w.member.userId].sort());
      expect(roster.members.find((m) => m.userId === w.member.userId)!.publicKey).toBe(toB64url(w.member.keys.publicKey));
    }
    // A second rotation: a member at version 1 walks both links back from the current key to theirs.
    const two = await build(w, w.admin, one.next);
    expect((await w.rotate(w.admin, two.body)).status).toBe(200);
    const all = await json<Links>(await links(w.member, 1));
    expect(all.links.map((l) => l.keyVersion)).toEqual([2, 3]);
    let k = two.next.key;
    for (const l of [...all.links].reverse()) k = await unwrapTeamKeyLink(k, l.linkEnc, { teamId: w.team.id, keyVersion: l.keyVersion });
    expect(k).toEqual(w.team.key);
    // The stored links give nothing to someone holding only the old key (a removed member).
    await expect(unwrapTeamKeyLink(w.team.key, all.links[0]!.linkEnc, { teamId: w.team.id, keyVersion: 2 })).rejects.toThrow();
    expect((await json<Links>(await links(w.member, 2))).links.map((l) => l.keyVersion)).toEqual([3]);
    expect((await json<Links>(await links(w.member))).links.map((l) => l.keyVersion)).toEqual([2, 3]);
    expect((await links(w.member, -1)).status).toBe(400);
    expect((await links(w.member, 1.5)).status).toBe(400);
  });

  it("a rotation without a roster or key link, or with malformed ones, answers 400 and changes nothing", async () => {
    const w = await world();
    const { body } = await build(w, w.admin, w.team);
    const noRoster: Record<string, unknown> = { ...body };
    delete noRoster.rosterEnc;
    const noLink: Record<string, unknown> = { ...body };
    delete noLink.keyLink;
    for (const b of [noRoster, noLink, { ...body, keyLink: "s1.x" }, { ...body, rosterEnc: "x" }]) {
      expect((await w.rotate(w.admin, b)).status).toBe(400);
    }
    expect((await w.teamOf(w.admin))!.keyVersion).toBe(1);
    expect(await db.sql`select 1 from team_key_links`).toHaveLength(0);
  });

  it("a member confirmed during rotation pending holds the old key and must be in the rotation", async () => {
    const w = await world();
    await confirm(w.s, w.admin, w.team, w.accepted);
    const without = await build(w, w.admin, w.team, { skip: [w.accepted.userId] });
    expect((await w.rotate(w.admin, without.body)).status).toBe(409);
    const { body, next } = await build(w, w.admin, w.team);
    expect((await w.rotate(w.admin, body)).status).toBe(200);
    const dto = (await w.teamOf(w.accepted))!;
    expect(await openTeamKey(w.accepted.keys, dto.wrappedTeamKey!, next.ref, w.accepted.userId)).toEqual(next.key);
  });

  it("refuses bodies that do not cover the team exactly, and changes nothing", async () => {
    const w = await world();
    const snapshot = async () => ({
      team: await db.sql`select revision, key_version, name_enc, notes_enc, rotation_pending, pending_removals from teams`,
      members: await db.sql`select user_id, wrapped_team_key, key_version from team_members order by user_id`,
      items: await db.sql`select id, revision, wrapped_item_key, payload_enc, key_version from items order by id`,
      folders: await db.sql`select id, revision, name_enc, key_version from folders order by id`,
    });
    const before = await snapshot();
    const { body } = await build(w, w.admin, w.team);
    const bad: [string, unknown][] = [
      ["missing an item", { ...body, items: body.items.filter((i) => i.id !== w.ids.trashed) }],
      ["an item twice", { ...body, items: [...body.items, body.items[0]!] }],
      ["an unknown item", { ...body, items: [...body.items.slice(1), { ...body.items[0]!, id: uuid() }] }],
      ["missing a folder", { ...body, folders: body.folders.filter((f) => f.id !== w.ids.trashedFolder) }],
      ["an extra member (accepted)", { ...body, members: [...body.members, { ...body.members[0]!, userId: w.accepted.userId }] }],
      ["an extra member (removed)", { ...body, members: [...body.members, { ...body.members[0]!, userId: w.removed.userId }] }],
      ["missing a member", { ...body, members: body.members.filter((m) => m.userId !== w.member.userId) }],
      ["a member twice", { ...body, members: [...body.members, body.members[0]!] }],
      ["a skipped key version", { ...body, keyVersion: 3 }],
      ["the same key version", { ...body, keyVersion: 1 }],
      ["an old base revision", { ...body, baseRevision: body.baseRevision - 1 }],
    ];
    for (const [what, b] of bad) {
      const r = await w.rotate(w.admin, b);
      expect({ what, status: r.status }).toEqual({ what, status: 409 });
      expect({ what, code: (await json<{ code: string }>(r)).code }).toEqual({ what, code: "conflict" });
    }
    expect(await snapshot()).toEqual(before);
    expect((await w.rotate(w.admin, body)).status).toBe(200);
  });

  it("a member edit after the admin's sync: the rotate gets 409, a rebuilt rotate succeeds and carries the edit", async () => {
    const w = await world();
    const stale = await build(w, w.admin, w.team);
    const live = stale.before.items.find((i) => i.id === w.ids.live)!;
    const edit = await call(w.s, "PUT", `/api/items/${w.ids.live}`, w.member.auth, {
      folderId: null,
      ...(await encryptTeamItem(w.team.key, w.team.ref, w.ids.live, newItemPayload({ name: "Edited during rotation" }))),
      baseRevision: live.revision,
      teamId: w.team.id,
      keyVersion: 1,
    });
    expect(edit.status).toBe(200);
    expect((await w.rotate(w.admin, stale.body)).status).toBe(409);
    const { body, next } = await build(w, w.admin, w.team);
    expect((await w.rotate(w.admin, body)).status).toBe(200);
    const row = (await json<Sync>(await w.sync(w.admin))).items.find((i) => i.id === w.ids.live)!;
    expect((await decryptTeamItem(next.key, next.ref, row.id, row.wrappedItemKey, row.payloadEnc)).name).toBe("Edited during rotation");
  });

  it("two admins rotating at once: one 200, one 409, and the winner's key is the team's", async () => {
    const w = await world();
    expect((await call(w.s, "PATCH", `/api/teams/${w.team.id}/members/${w.member.userId}`, w.admin.auth, { role: "admin" })).status).toBe(204);
    const one = await build(w, w.admin, w.team);
    const two = await build(w, w.member, w.team);
    expect(one.body.baseRevision).toBe(two.body.baseRevision);
    const res = await Promise.all([w.rotate(w.admin, one.body), w.rotate(w.member, two.body)]);
    expect(res.map((r) => r.status).sort()).toEqual([200, 409]);
    const winner = res[0]!.status === 200 ? one.next : two.next;
    const dto = (await w.teamOf(w.admin))!;
    expect(dto.keyVersion).toBe(2);
    expect(await openTeamKey(w.admin.keys, dto.wrappedTeamKey!, winner.ref, w.admin.userId)).toEqual(winner.key);
  });

  it("one key change upload at a time per account, refused before anything is read (eighth review)", async () => {
    const w = await world();
    const { body } = await build(w, w.admin, w.team);
    const text = JSON.stringify(body);
    // The first upload sends half its body, then waits.
    let finish!: () => void;
    const rest = new Promise<void>((r) => (finish = r));
    const stream = new ReadableStream<Uint8Array>({
      async start(ctl) {
        ctl.enqueue(new TextEncoder().encode(text.slice(0, 10)));
        await rest;
        ctl.enqueue(new TextEncoder().encode(text.slice(10)));
        ctl.close();
      },
    });
    const first = w.s.app.request(`/api/teams/${w.team.id}/rotate`, {
      method: "POST",
      headers: { "content-type": "application/json", ...w.admin.auth },
      body: stream,
      duplex: "half",
    } as RequestInit);
    await new Promise((r) => setTimeout(r, 50));
    const second = await w.rotate(w.admin, body);
    expect(second.status).toBe(429);
    expect(((await second.json()) as { message: string }).message).toMatch(/still running/);
    finish();
    expect((await first).status).toBe(200);
  });

  it("an item that comes back bigger is charged like a save: to the admin, up to their quota (ninth and eleventh review)", async () => {
    const w = await world();
    const grown = async () => {
      const { body } = await build(w, w.admin, w.team);
      const items = body.items as { id: string; payloadEnc: string }[];
      items[0]!.payloadEnc += "A".repeat(4_000);
      return { body, id: items[0]!.id };
    };
    // The admin is at their limit through items of theirs elsewhere.
    const others: string[] = [];
    for (let i = 0; i < 4; i++) {
      const other = uuid();
      others.push(other);
      await db.sql`insert into teams (id) values (${other})`;
      await db.sql`insert into items (id, team_id, key_version, created_by, wrapped_item_key, payload_enc, revision)
        values (${uuid()}, ${other}, 1, ${w.admin.userId}, 'k', repeat('x', 64 * 1024 * 1024 - 1024), 1)`;
    }
    const before = await db.sql`select key_version, revision from teams where id = ${w.team.id}`;
    const r = await w.rotate(w.admin, (await grown()).body);
    expect(r.status).toBe(400);
    expect(((await r.json()) as { message: string }).message).toContain("quota");
    expect(await db.sql`select key_version, revision from teams where id = ${w.team.id}`).toEqual(before);
    // With room it goes through. Junk a member saved over an item is short, and the good copy a device still has isn't:
    // refused, that member could never be removed completely.
    await db.sql`delete from items where team_id in ${db.sql(others)}`;
    const { body, id } = await grown();
    await db.sql`update items set created_by = ${w.member.userId} where id = ${id}`;
    expect((await w.rotate(w.admin, body)).status).toBe(200);
    expect((await db.sql`select created_by from items where id = ${id}`)[0]!.created_by).toBe(w.admin.userId);
  });

  it("a key change that makes nothing bigger isn't held up by the admin's quota", async () => {
    const w = await world();
    const { body } = await build(w, w.admin, w.team);
    for (let i = 0; i < 4; i++) {
      const other = uuid();
      await db.sql`insert into teams (id) values (${other})`;
      await db.sql`insert into items (id, team_id, key_version, created_by, wrapped_item_key, payload_enc, revision)
        values (${uuid()}, ${other}, 1, ${w.admin.userId}, 'k', repeat('x', 64 * 1024 * 1024), 1)`;
    }
    const owners = await db.sql`select id, created_by from items where team_id = ${w.team.id} order by id`;
    expect((await w.rotate(w.admin, body)).status).toBe(200);
    expect(await db.sql`select id, created_by from items where team_id = ${w.team.id} order by id`).toEqual(owners);
  });

  it("a key change upload that falls behind its pace is cut off early, and frees its place (ninth review)", async () => {
    const w = await world();
    const { body } = await build(w, w.admin, w.team);
    const text = JSON.stringify(body);
    let stop!: () => void;
    const never = new Promise<void>((r) => (stop = r));
    const stream = new ReadableStream<Uint8Array>({
      async start(ctl) {
        ctl.enqueue(new TextEncoder().encode(text.slice(0, 10)));
        await never;
        ctl.close();
      },
    });
    const started = Date.now();
    const slow = await w.s.app.request(`/api/teams/${w.team.id}/rotate`, {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": String(text.length), ...w.admin.auth },
      body: stream,
      duplex: "half",
    } as RequestInit);
    stop();
    expect(slow.status).toBe(408);
    expect(Date.now() - started).toBeLessThan(20_000);
    // The account's next key change goes (one at a time, and the slow one counted once).
    expect((await w.rotate(w.admin, body)).status).toBe(200);
  }, 30_000);

  it("a key change upload that keeps sending tiny pieces is cut off early too (security review 2026-12-23)", async () => {
    const w = await world();
    const { body } = await build(w, w.admin, w.team);
    const text = JSON.stringify(body);
    let drip: ReturnType<typeof setInterval> | undefined;
    const stream = new ReadableStream<Uint8Array>({
      start(ctl) {
        let at = 0;
        // A byte every 100 ms: never silent, and far below the pace.
        drip = setInterval(() => ctl.enqueue(new TextEncoder().encode(text.slice(at, ++at))), 100);
      },
      cancel() {
        clearInterval(drip);
      },
    });
    const started = Date.now();
    const slow = await Promise.race([
      w.s.app.request(`/api/teams/${w.team.id}/rotate`, {
        method: "POST",
        headers: { "content-type": "application/json", "content-length": String(text.length), ...w.admin.auth },
        body: stream,
        duplex: "half",
      } as RequestInit),
      new Promise<null>((r) => setTimeout(() => r(null), 20_000)),
    ]);
    clearInterval(drip);
    expect(slow?.status).toBe(408);
    expect(Date.now() - started).toBeLessThan(20_000);
    expect((await w.rotate(w.admin, body)).status).toBe(200);
  }, 30_000);

  it("team notes changes are limited per account before anything is read (eighth review)", async () => {
    const s = setup(db, { rateLimits: { teamNotes: { limit: 1, windowMs: 3_600_000 } } });
    const w = await teamWorld(s);
    const put = () => call(s, "PUT", `/api/teams/${w.team.id}/notes`, w.admin.auth, { notesEnc: "v1.AAAAAAAAAAAAAAAA.xx", keyVersion: 1 });
    expect((await put()).status).not.toBe(429);
    expect((await put()).status).toBe(429);
  });

  it("a body over 256 KiB but under the rotate limit is accepted", async () => {
    const w = await world();
    // Big items: each payload near the per-item limit, together well past the usual body limit.
    for (let n = 0; n < 8; n++) {
      const id = uuid();
      const e = await encryptTeamItem(w.team.key, w.team.ref, id, newItemPayload({ name: `big ${n}`, notes: "n".repeat(45_000) }));
      const r = await call(w.s, "PUT", `/api/items/${id}`, w.admin.auth, { folderId: null, ...e, baseRevision: null, teamId: w.team.id, keyVersion: 1 });
      expect(r.status).toBe(201);
    }
    const { body } = await build(w, w.admin, w.team);
    expect(JSON.stringify(body).length).toBeGreaterThan(256 * 1024);
    expect((await w.rotate(w.admin, body)).status).toBe(200);
  });

  it("a non-admin's large body is never read: the unknown-team 404, while an admin's is parsed (400) or limited (413)", async () => {
    const w = await world();
    // Invalid JSON, past every normal limit: if it were read, the answer would be a 400 or a 413.
    const junk = "{" + "x".repeat(2_000_000);
    const raw = (u: U, method: string, path: string) =>
      w.s.app.request(path, { method, headers: { "content-type": "application/json", ...u.auth }, body: junk });
    for (const [method, route] of [
      ["POST", "rotate"],
      ["PUT", "notes"],
    ] as const) {
      for (const [who, u] of [
        ["outsider", w.outsider],
        ["member", w.member],
        ["accepted", w.accepted],
        ["removed", w.removed],
      ] as const) {
        const real = await raw(u, method, `/api/teams/${w.team.id}/${route}`);
        const unknown = await raw(u, method, `/api/teams/${uuid()}/${route}`);
        const [a, b] = [await real.text(), await unknown.text()];
        expect({ route, who, status: real.status, body: a }).toEqual({ route, who, status: 404, body: b });
        expect(unknown.status).toBe(404);
        expect(JSON.parse(a)).toEqual(NOT_FOUND);
      }
    }
    // Positive controls: the admin's body is read, under each route's own limit.
    expect((await raw(w.admin, "POST", `/api/teams/${w.team.id}/rotate`)).status).toBe(400);
    expect((await raw(w.admin, "PUT", `/api/teams/${w.team.id}/notes`)).status).toBe(413);
  });

  it("other team routes keep the small body limit", async () => {
    const w = await world();
    const r = await call(w.s, "PATCH", `/api/teams/${w.team.id}`, w.admin.auth, {
      nameEnc: "v1.AAAAAAAAAAAAAAAA." + "x".repeat(80_000),
      keyVersion: 1,
    });
    expect(r.status).toBe(413);
  });
});

describe("team notes", () => {
  it("round-trip for admins; members never see notesEnc; a stale key version is a 409", async () => {
    const w = await world();
    const notes: TeamNotes = { removals: [{ email: "removed@example.com", at: "2026-01-01T00:00:00.000Z", itemIds: [w.ids.live], done: [] }] };
    const notesEnc = await encryptTeamNotes(w.team.key, w.team.ref, notes);
    expect((await call(w.s, "PUT", `/api/teams/${w.team.id}/notes`, w.admin.auth, { notesEnc, keyVersion: 1 })).status).toBe(204);
    const mine = (await w.teamOf(w.admin))!;
    expect(mine.notesEnc).toBe(notesEnc);
    expect(await decryptTeamNotes(w.team.key, w.team.ref, mine.notesEnc!)).toEqual(notes);

    expect((await w.teamOf(w.member))!.notesEnc).toBeNull();
    expect((await w.teamOf(w.accepted))!.notesEnc).toBeNull();
    const personal = await json<{ teams: TeamDto[] }>(await call(w.s, "GET", "/api/sync", w.member.auth));
    expect(personal.teams.find((t) => t.id === w.team.id)!.notesEnc).toBeNull();
    const adminPersonal = await json<{ teams: TeamDto[] }>(await call(w.s, "GET", "/api/sync", w.admin.auth));
    expect(adminPersonal.teams.find((t) => t.id === w.team.id)!.notesEnc).toBe(notesEnc);

    const stale = await call(w.s, "PUT", `/api/teams/${w.team.id}/notes`, w.admin.auth, { notesEnc, keyVersion: 2 });
    expect(stale.status).toBe(409);
    const member = await call(w.s, "PUT", `/api/teams/${w.team.id}/notes`, w.member.auth, { notesEnc, keyVersion: 1 });
    expect(member.status).toBe(404);
    expect(await member.json()).toEqual(NOT_FOUND);
    expect((await w.teamOf(w.admin))!.notesEnc).toBe(notesEnc);
  });

  it("notes at their schema maximum fit the notes route's own body limit", async () => {
    const w = await world();
    const prefix = "v1.AAAAAAAAAAAAAAAA.";
    const notesEnc = prefix + "x".repeat(S.MAX_NOTES_CHARS - prefix.length);
    expect(notesEnc.length).toBe(S.MAX_NOTES_CHARS);
    expect((await call(w.s, "PUT", `/api/teams/${w.team.id}/notes`, w.admin.auth, { notesEnc, keyVersion: 1 })).status).toBe(204);
    expect((await w.teamOf(w.admin))!.notesEnc).toBe(notesEnc);
    // One character more is a validation error, not a body-limit one.
    expect((await call(w.s, "PUT", `/api/teams/${w.team.id}/notes`, w.admin.auth, { notesEnc: notesEnc + "x", keyVersion: 1 })).status).toBe(400);
  });

  it("a rotation replaces the notes with the ones it carries, under the new key", async () => {
    const w = await world();
    const notes: TeamNotes = { removals: [{ email: "removed@example.com", at: "2026-01-01T00:00:00.000Z", itemIds: [w.ids.live], done: [] }] };
    const { body, next } = await build(w, w.admin, w.team, { notes });
    expect((await w.rotate(w.admin, body)).status).toBe(200);
    const mine = (await w.teamOf(w.admin))!;
    expect(await decryptTeamNotes(next.key, next.ref, mine.notesEnc!)).toEqual(notes);
  });
});

describe("team export audit", () => {
  const exportCall = (w: W, u: U, body: unknown) => call(w.s, "POST", "/api/audit/export", u.auth, body);

  it("an admin's team export is recorded on the team; anyone else gets the unknown-team 404", async () => {
    const w = await world();
    expect((await exportCall(w, w.admin, { kind: "plain", teamId: w.team.id })).status).toBe(204);
    expect((await exportCall(w, w.admin, { kind: "encrypted", teamId: w.team.id })).status).toBe(204);
    const audit = await json<{ events: { event: string }[] }>(await call(w.s, "GET", `/api/teams/${w.team.id}/audit`, w.admin.auth));
    expect(audit.events.map((e) => e.event)).toEqual(expect.arrayContaining(["team_export_plain", "team_export_encrypted"]));

    const unknown = await exportCall(w, w.member, { kind: "plain", teamId: uuid() });
    expect(unknown.status).toBe(404);
    const unknownBody = await unknown.text();
    for (const u of [w.member, w.accepted, w.removed, w.outsider]) {
      const r = await exportCall(w, u, { kind: "plain", teamId: w.team.id });
      expect(r.status).toBe(404);
      expect(await r.text()).toBe(unknownBody);
    }
    expect(JSON.parse(unknownBody)).toEqual(NOT_FOUND);
    const [n] = await db.sql`select count(*)::int as n from audit_log where team_id = ${w.team.id} and event like 'team_export_%'`;
    expect(n!.n).toBe(2);
  });

  it("without teamId it stays a personal export (no team id)", async () => {
    const w = await world();
    expect((await exportCall(w, w.member, { kind: "plain" })).status).toBe(204);
    const rows = await db.sql`select event, team_id from audit_log where user_id = ${w.member.userId} and event like '%export%'`;
    expect(rows).toEqual([{ event: "export_plain", team_id: null }]);
  });
});

describe("a key change body without a stated length (security review 2026-12-23)", () => {
  const send = async (first: Uint8Array, end: boolean) => {
    const s = setup(db);
    const w = await teamWorld(s);
    let stop!: () => void;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(first);
        if (end) c.close();
        stop = () => { try { c.close(); } catch { /* cut off already */ } };
      },
    });
    const init = { method: "POST", headers: { "content-type": "application/json", ...w.admin.auth }, body, duplex: "half" } as RequestInit;
    const res = await Promise.race([Promise.resolve(s.app.request(`/api/teams/${w.team.id}/rotate`, init)), new Promise<"held">((r) => setTimeout(r, 9_000, "held"))]);
    stop();
    return res === "held" ? res : res.status;
  };

  it("is held to the same pace: a trickle is cut off", async () => {
    expect(await send(new TextEncoder().encode("{"), false)).toBe(408);
  });

  it("and to the team's size limit", async () => {
    expect(await send(new Uint8Array(5 * 1024 * 1024), true)).toBe(413);
  });
});
