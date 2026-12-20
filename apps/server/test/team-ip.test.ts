import { describe, expect, it } from "vitest";
import { v7 as uuid } from "uuid";
import { encryptTeamItem, newItemPayload } from "@vault/core";
import { eq } from "drizzle-orm";
import { setup } from "./helpers/auth.js";
import { withTestDb } from "./helpers/db.js";
import { call, teamWorld, type U } from "./helpers/team.js";
import { teams } from "../src/db/schema.js";

const { db } = withTestDb();

const OFFICE = "10.1.1.1";
const HOME = "203.0.113.9";
const from = (u: U, ip?: string) => (ip ? { ...u.auth, "cf-connecting-ip": ip } : u.auth);

async function world(list: string[] = ["10.0.0.0/8"]) {
  const s = setup(db);
  const w = await teamWorld(s);
  await db.orm.update(teams).set({ ipAllowlist: list }).where(eq(teams.id, w.team.id));
  const req = (u: U, method: string, path: string, ip?: string, body?: unknown) => call(s, method, path, from(u, ip), body);
  return { s, ...w, req };
}

const expectRestricted = async (r: Response) => {
  expect(r.status).toBe(403);
  expect(await r.json()).toEqual({ code: "ip_restricted", message: "This team can only be used from approved networks" });
};

describe("team IP allowlist: enforcement", () => {
  it("blocks a member outside the list on team sync", async () => {
    const { req, member, team } = await world();
    await expectRestricted(await req(member, "GET", `/api/teams/${team.id}/sync`, HOME));
    expect((await req(member, "GET", `/api/teams/${team.id}/sync`, OFFICE)).status).toBe(200);
  });

  it("blocks the admin too", async () => {
    const { req, admin, team } = await world();
    await expectRestricted(await req(admin, "GET", `/api/teams/${team.id}/members`, HOME));
    expect((await req(admin, "GET", `/api/teams/${team.id}/members`, OFFICE)).status).toBe(200);
  });

  it("blocks vault writes to the team", async () => {
    const { req, member, team } = await world();
    const id = uuid();
    const e = await encryptTeamItem(team.key, team.ref, id, newItemPayload({ name: "x" }));
    const body = { folderId: null, ...e, baseRevision: null, teamId: team.id, keyVersion: 1 };
    await expectRestricted(await req(member, "PUT", `/api/items/${id}`, HOME, body));
    expect((await req(member, "PUT", `/api/items/${id}`, OFFICE, body)).status).toBe(201);
  });

  it("outsiders still get 404", async () => {
    const { req, outsider, accepted, team } = await world();
    expect((await req(outsider, "GET", `/api/teams/${team.id}/sync`, HOME)).status).toBe(404);
    expect((await req(accepted, "GET", `/api/teams/${team.id}/sync`, HOME)).status).toBe(404);
  });

  it("no IP is blocked", async () => {
    const { req, member, team } = await world();
    await expectRestricted(await req(member, "GET", `/api/teams/${team.id}/sync`));
  });

  it("empty list allows all", async () => {
    const { req, member, team } = await world([]);
    expect((await req(member, "GET", `/api/teams/${team.id}/sync`, HOME)).status).toBe(200);
    expect((await req(member, "GET", `/api/teams/${team.id}/sync`)).status).toBe(200);
  });
});
