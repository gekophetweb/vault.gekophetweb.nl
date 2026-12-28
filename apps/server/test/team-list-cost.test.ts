import { describe, expect, it } from "vitest";
import { v7 as uuid } from "uuid";
import type { SyncGate } from "../src/security/sync-gate.js";
import { newUser, setup } from "./helpers/auth.js";
import { withTestDb } from "./helpers/db.js";
import { call, fullMember, makeTeam } from "./helpers/team.js";

const { db } = withTestDb();
const NOTES = 200_000;
const PAYLOAD = 60_000;

/** A gate that refuses any answer over `max.bytes`, and every turn while `max.full`. */
function world() {
  const max = { bytes: Number.POSITIVE_INFINITY, write: Number.POSITIVE_INFINITY, full: false, paused: null as string | null };
  const writes: { userId: string; spaceId: string; bytes: number }[] = [];
  const spent: { userId: string; spaceId: string | null; bytes: number }[] = [];
  let open = 0;
  const syncGate: SyncGate = {
    enter: async () => {
      if (max.full) return null;
      open++;
      return () => void open--;
    },
    spend: (userId, _sessionId, spaceId, bytes) => {
      if (bytes > max.bytes) return false;
      spent.push({ userId, spaceId, bytes });
      return true;
    },
    enterWrite: async () => () => undefined,
    enterChange: async () => () => undefined,
    enterSignup: async () => () => undefined,
    spendList: () => true,
    spendKeyChange: () => true,
    writePaused: (_sessionId, spaceId) => max.paused === spaceId,
    spendWrite: (userId, _sessionId, spaceId, bytes) => {
      if (bytes > max.write) return false;
      writes.push({ userId, spaceId, bytes });
      return true;
    },
  };
  return { s: setup(db, { syncGate }), max, spent, writes, open: () => open };
}

describe("a write to a team counts what it makes the members fetch (security review 2026-12-23)", () => {
  it("deleting a folder, and trashing or restoring an item: over the limit it is refused with nothing changed", async () => {
    const { s, max, writes } = world();
    const admin = await newUser(s, "admin@example.com");
    const team = await makeTeam(s, admin);
    const enc = (n: number) => "v1.AAAAAAAAAAAAAAAA." + "x".repeat(n);
    const at = { teamId: team.id, keyVersion: 1, baseRevision: null };
    const folder = uuid();
    const ids = [uuid(), uuid()];
    expect((await call(s, "PUT", `/api/folders/${folder}`, admin.auth, { ...at, parentId: null, nameEnc: enc(8) })).status).toBe(201);
    for (const id of ids) {
      const res = await call(s, "PUT", `/api/items/${id}`, admin.auth, { ...at, folderId: folder, wrappedItemKey: enc(8), payloadEnc: enc(PAYLOAD) });
      expect(res.status).toBe(201);
    }
    const state = () => db.sql`select id, revision, deleted_at, folder_id from items order by id`;
    const before = await state();

    max.write = PAYLOAD;
    const refused = await call(s, "DELETE", `/api/folders/${folder}`, admin.auth, { teamId: team.id });
    expect(refused.status).toBe(429);
    expect(refused.headers.get("retry-after")).not.toBeNull();
    expect((await call(s, "DELETE", `/api/items/${ids[0]}`, admin.auth, { teamId: team.id })).status).toBe(429);
    expect(await state()).toEqual(before);

    max.write = Number.POSITIVE_INFINITY;
    // While its writes pause nothing is even looked up; the personal vault goes on.
    max.paused = team.id;
    const paused = await call(s, "DELETE", `/api/folders/${uuid()}`, admin.auth, { teamId: team.id });
    expect(paused.status).toBe(429);
    expect(paused.headers.get("retry-after")).toBe("60");
    expect((await call(s, "PUT", `/api/folders/${uuid()}`, admin.auth, { baseRevision: null, parentId: null, nameEnc: enc(8), accountKeyVersion: 1 })).status).toBe(201);
    max.paused = null;
    writes.length = 0;
    expect((await call(s, "DELETE", `/api/items/${ids[0]}`, admin.auth, { teamId: team.id })).status).toBe(200);
    expect((await call(s, "POST", `/api/items/${ids[0]}/restore`, admin.auth, { teamId: team.id })).status).toBe(200);
    // The items of a folder are counted before they are written again, the folder itself after it.
    expect((await call(s, "DELETE", `/api/folders/${folder}`, admin.auth, { teamId: team.id })).status).toBe(200);
    expect(writes.map((w) => Math.round(w.bytes / PAYLOAD))).toEqual([1, 1, 2, 0]);
    expect(writes.every((w) => w.userId === admin.userId && w.spaceId === team.id)).toBe(true);
    // The personal vault counts apart: only its owner syncs it, but the database writes it again too (security review 2026-12-26).
    writes.length = 0;
    await call(s, "PUT", `/api/folders/${uuid()}`, admin.auth, { baseRevision: null, parentId: null, nameEnc: enc(8), accountKeyVersion: 1 });
    expect(writes).toMatchObject([{ userId: admin.userId, spaceId: "personal" }]);
  });
});

describe("the team list counts towards the sync limits (security review 2026-12-23)", () => {
  it("in GET /api/teams and in the personal sync, apart from the personal vault's own bytes", async () => {
    const { s, max, spent, open } = world();
    const admin = await newUser(s, "admin@example.com");
    const team = await makeTeam(s, admin);
    const member = await fullMember(s, admin, team, "member@example.com");
    const notesEnc = "v1.AAAAAAAAAAAAAAAA." + "x".repeat(NOTES);
    expect((await call(s, "PUT", `/api/teams/${team.id}/notes`, admin.auth, { notesEnc, keyVersion: 1 })).status).toBeLessThan(300);

    for (const path of ["/api/teams", "/api/sync"]) {
      spent.length = 0;
      const res = await call(s, "GET", path, admin.auth);
      expect(res.status).toBe(200);
      const size = (await res.text()).length;
      const list = spent.filter((x) => x.spaceId === "teams" || x.spaceId === `notes:${team.id}`);
      expect(list).toHaveLength(2);
      expect(list.every((x) => x.userId === admin.userId)).toBe(true);
      expect(list.find((x) => x.spaceId !== "teams")!.bytes).toBeGreaterThan(NOTES);
      expect(list[0]!.bytes + list[1]!.bytes).toBeGreaterThan(size * 0.9);
    }
    // A member doesn't get the notes, and isn't charged for them.
    spent.length = 0;
    expect((await call(s, "GET", "/api/teams", member.auth)).status).toBe(200);
    expect(spent.map((x) => x.spaceId)).toEqual(["teams"]);
    expect(spent[0]!.bytes).toBeLessThan(NOTES);

    // One team's notes over their limit: only those stay out, and say so. The rest of the answer goes.
    const other = await makeTeam(s, admin);
    max.bytes = NOTES;
    for (const path of ["/api/teams", "/api/sync"]) {
      const res = await call(s, "GET", path, admin.auth);
      expect(res.status).toBe(200);
      const list = ((await res.json()) as { teams: { id: string; rosterEnc: string | null; notesEnc: string | null; notesLeftOut?: boolean }[] }).teams;
      expect(list.find((x) => x.id === team.id)).toMatchObject({ notesEnc: null, notesLeftOut: true, rosterEnc: expect.any(String) });
      expect(list.find((x) => x.id === other.id)).not.toHaveProperty("notesLeftOut");
    }

    // The list itself over the limit: refused, and the member's smaller one still goes.
    spent.length = 0;
    await call(s, "GET", "/api/teams", admin.auth);
    max.bytes = spent.find((x) => x.spaceId === "teams")!.bytes - 1;
    for (const path of ["/api/teams", "/api/sync"]) {
      const res = await call(s, "GET", path, admin.auth);
      expect({ path, status: res.status }).toEqual({ path, status: 429 });
      expect(res.headers.get("retry-after")).toBe("30");
      expect((await call(s, "GET", path, member.auth)).status).toBe(200);
    }
    // Too many at once.
    max.full = true;
    expect((await call(s, "GET", "/api/teams", member.auth)).status).toBe(429);
    expect(open()).toBe(0);
  });
});
