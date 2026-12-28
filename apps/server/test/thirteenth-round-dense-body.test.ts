import { MAX_FOLDERS_PER_USER, MAX_ITEMS_PER_USER, MAX_TEAM_MEMBERS } from "@vault/api-client";
import { v7 as uuid } from "uuid";
import { describe, expect, it } from "vitest";
import { tooDense } from "../src/http.js";
import { newUser, setup } from "./helpers/auth.js";
import { withTestDb } from "./helpers/db.js";
import { call, makeTeam } from "./helpers/team.js";

/**
 * Security audit 2026-12-28 (thirteenth round), finding 3: a text full of empty items is small and very slow to read, and nobody
 * else got an answer meanwhile. It is refused before it is parsed, and a team change without its signature before that.
 */
const { db } = withTestDb();
const enc = (n: number) => `v1.${"A".repeat(16)}.${"A".repeat(n)}`;
const body = (items: string, more = {}) =>
  `${JSON.stringify({ baseRevision: 1, keyVersion: 2, members: [], folders: [], nameEnc: enc(40), notesEnc: null, rosterEnc: enc(40), keyLink: enc(40), ...more }).slice(0, -1)},"items":[${items}]}`;
const dense = (el: string) => body(Array(400_000).fill(el).join(","));

async function world() {
  const s = setup(db);
  const admin = await newUser(s, "admin@example.com");
  const team = await makeTeam(s, admin);
  const send = async (path: string, text: string) => {
    const r = await s.app.request(path, { method: "POST", headers: { "content-type": "application/json", "content-length": String(text.length), ...admin.auth }, body: text });
    return { status: r.status, ...((await r.json()) as { code: string; message: string }) };
  };
  return { s, admin, team, send };
}

describe("a body with more parts than any request has (finding 3)", () => {
  it.each(["{}", "[]", "0", "[[]]"])("is refused before it is parsed: %s", async (el) => {
    const { team, send } = await world();
    const refused = { status: 400, code: "validation", message: "Invalid request: too many values" };
    expect(await send(`/api/teams/${team.id}/rotate`, dense(el))).toEqual(refused);
    expect(await send(`/api/account/key-rotation/${uuid()}/commit`, dense(el))).toEqual(refused);
  });

  it("a key change of a team that is full fits", () => {
    const id = uuid();
    const items = Array(MAX_ITEMS_PER_USER).fill(JSON.stringify({ id, wrappedItemKey: enc(80), payloadEnc: enc(80) })).join(",");
    const folders = Array(MAX_FOLDERS_PER_USER).fill({ id, nameEnc: enc(40) });
    const members = Array(MAX_TEAM_MEMBERS).fill({ userId: id, wrappedTeamKey: enc(80) });
    expect(tooDense(body(items, { folders, members, removeUserIds: Array(MAX_TEAM_MEMBERS).fill(id) }))).toBe(false);
  });

  it("a key change without its signature is refused before anything of it is parsed", async () => {
    const { admin, team, send } = await world();
    await db.sql`update users set signs_team_changes = true where id = ${admin.userId}`;
    expect(await send(`/api/teams/${team.id}/rotate`, "{ no json")).toMatchObject({ status: 426, code: "upgrade_required" });
  });

  it("an ordinary mistake in a body is still named", async () => {
    const { s, admin } = await world();
    const r = await call(s, "PUT", `/api/items/${uuid()}`, admin.auth, { folderId: null });
    expect(r.status).toBe(400);
    expect(((await r.json()) as { message: string }).message).toMatch(/payloadEnc/);
  });
});
