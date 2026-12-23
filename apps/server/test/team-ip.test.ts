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

async function world(list: string[] = ["10.0.0.0/8"], opts: Parameters<typeof setup>[1] = {}) {
  const s = setup(db, opts);
  const w = await teamWorld(s);
  await db.orm.update(teams).set({ ipAllowlist: list }).where(eq(teams.id, w.team.id));
  /** A save of the allowed networks names the list as it is, unless the body says another. */
  const req = async (u: U, method: string, path: string, ip?: string, body?: unknown) => {
    const save = method === "PUT" && path.endsWith("/ip-allowlist");
    const previous = save ? (await db.sql`select ip_allowlist as l from teams where id = ${w.team.id}`)[0]!.l : undefined;
    return call(s, method, path, from(u, ip), save ? { previous, ...(body as object) } : body);
  };
  return { s, ...w, req };
}

const expectRestricted = async (r: Response) => {
  expect(r.status).toBe(403);
  expect(await r.json()).toEqual({ code: "ip_restricted", message: "This team can only be used from approved networks" });
};

describe("team IP allowlist: endpoints", () => {
  const path = (id: string) => `/api/teams/${id}/ip-allowlist`;

  it("is admin-only", async () => {
    const { req, member, outsider, team } = await world([]);
    expect((await req(member, "GET", path(team.id), HOME)).status).toBe(404);
    expect((await req(member, "PUT", path(team.id), HOME, { entries: [] })).status).toBe(404);
    expect((await req(outsider, "GET", path(team.id), HOME)).status).toBe(404);
  });

  it("rejects an entry that is not an address or range", async () => {
    const { req, admin, team } = await world([]);
    const r = await req(admin, "PUT", path(team.id), HOME, { entries: [HOME, "nope"] });
    expect(r.status).toBe(400);
    expect(await r.json()).toMatchObject({ code: "validation", message: expect.stringContaining("nope") });
  });

  it("refuses a list that leaves out the caller", async () => {
    const { req, admin, team } = await world([]);
    const out = await req(admin, "PUT", path(team.id), HOME, { entries: ["10.0.0.0/8"] });
    expect(out.status).toBe(400);
    expect(await out.json()).toMatchObject({ code: "would_lock_out" });
    const noIp = await req(admin, "PUT", path(team.id), undefined, { entries: ["10.0.0.0/8"] });
    expect(noIp.status).toBe(400);
    expect(await noIp.json()).toMatchObject({ code: "would_lock_out" });
  });

  it("saves a normalized list, logs it, and reads it back", async () => {
    const { req, admin, team } = await world([]);
    const r = await req(admin, "PUT", path(team.id), HOME, { entries: [HOME, "10.1.2.3/8", " 203.0.113.9 "] });
    expect(r.status).toBe(200);
    const want = { entries: ["203.0.113.9/32", "10.0.0.0/8"], yourIp: HOME };
    expect(await r.json()).toEqual(want);
    const g = await req(admin, "GET", path(team.id), HOME);
    expect(await g.json()).toEqual(want);
    const audit = (await (await req(admin, "GET", `/api/teams/${team.id}/audit`, HOME)).json()) as { events: { event: string }[] };
    expect(audit.events.map((e) => e.event)).toContain("team_ip_allowlist_changed");
  });

  it("logs what each change added and removed", async () => {
    const { req, admin, team } = await world([]);
    const detail = async () => {
      const r = await req(admin, "GET", `/api/teams/${team.id}/audit`, HOME);
      const { events } = (await r.json()) as { events: { event: string; detail?: string | null }[] };
      return events.find((e) => e.event === "team_ip_allowlist_changed")?.detail;
    };
    await req(admin, "PUT", path(team.id), HOME, { entries: [HOME, "10.0.0.0/8"] });
    expect(await detail()).toBe("Added 203.0.113.9/32, 10.0.0.0/8");
    await req(admin, "PUT", path(team.id), HOME, { entries: [HOME, "192.168.0.0/16"] });
    expect(await detail()).toBe("Added 192.168.0.0/16; removed 10.0.0.0/8");
    await req(admin, "PUT", path(team.id), HOME, { entries: [] });
    expect(await detail()).toBe("Any network; removed 203.0.113.9/32, 192.168.0.0/16");
  });

  it("a network added at the end of a long list is still in the log, and a cut list says so (security review 2026-12-21, finding 9)", async () => {
    const { req, admin, team } = await world([]);
    const detail = async () => {
      const r = await req(admin, "GET", `/api/teams/${team.id}/audit`, HOME);
      const { events } = (await r.json()) as { events: { event: string; detail?: string | null }[] };
      return events.find((e) => e.event === "team_ip_allowlist_changed")?.detail;
    };
    const long = [HOME, ...Array.from({ length: 60 }, (_, i) => `10.0.${i}.0/24`)];
    expect((await req(admin, "PUT", path(team.id), HOME, { entries: long })).status).toBe(200);
    expect(await detail()).toMatch(/^Added 203\.0\.113\.9\/32, 10\.0\.0\.0\/24, .* \(\+\d+ more\)$/);
    expect((await req(admin, "PUT", path(team.id), HOME, { entries: [...long, "198.51.100.0/24"] })).status).toBe(200);
    expect(await detail()).toBe("Added 198.51.100.0/24");
  });

  it("refuses to save over a list another admin changed meanwhile", async () => {
    const { req, admin, team } = await world([`${HOME}/32`]);
    const stale = await req(admin, "PUT", path(team.id), HOME, { entries: [HOME, "10.0.0.0/8"], previous: [] });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ code: "conflict" });
    expect(await (await req(admin, "GET", path(team.id), HOME)).json()).toMatchObject({ entries: [`${HOME}/32`] });
    const fresh = await req(admin, "PUT", path(team.id), HOME, { entries: [HOME, "10.0.0.0/8"], previous: [`${HOME}/32`] });
    expect(fresh.status).toBe(200);
  });

  it("an empty list turns the restriction off", async () => {
    const { req, admin, member, team } = await world([`${HOME}/32`]);
    expect((await req(admin, "PUT", path(team.id), HOME, { entries: [] })).status).toBe(200);
    expect((await req(member, "GET", `/api/teams/${team.id}/sync`, OFFICE)).status).toBe(200);
  });

  it("takes at most 100 entries", async () => {
    const { req, admin, team } = await world([]);
    const entries = [HOME, ...Array.from({ length: 100 }, (_, i) => `10.0.${i}.0/24`)];
    expect((await req(admin, "PUT", path(team.id), HOME, { entries })).status).toBe(400);
  });
});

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

  it("team list withholds the key outside the list", async () => {
    const { req, member, team } = await world();
    type T = { id: string; wrappedTeamKey: string | null; keyVersion: number | null; ipRestricted?: boolean };
    const entry = async (path: string, ip?: string) => {
      const r = await req(member, "GET", path, ip);
      expect(r.status).toBe(200);
      return ((await r.json()) as { teams: T[] }).teams.find((x) => x.id === team.id)!;
    };
    for (const path of ["/api/teams", "/api/sync"]) {
      const out = await entry(path, HOME);
      expect(out.ipRestricted).toBe(true);
      expect(out.wrappedTeamKey).toBeNull();
      expect(out.keyVersion).toBe(1);
      const ok = await entry(path, OFFICE);
      expect(ok.ipRestricted).toBeUndefined();
      expect(ok.wrappedTeamKey).toEqual(expect.any(String));
    }
  });

  it("team list withholds the admin's notes outside the list (security review)", async () => {
    const { req, admin, team } = await world();
    await db.orm.update(teams).set({ notesEnc: "notes-ciphertext" }).where(eq(teams.id, team.id));
    type T = { id: string; notesEnc: string | null; nameEnc: string | null; rosterEnc: string | null };
    const entry = async (path: string, ip: string) =>
      ((await (await req(admin, "GET", path, ip)).json()) as { teams: T[] }).teams.find((x) => x.id === team.id)!;
    for (const path of ["/api/teams", "/api/sync"]) {
      const out = await entry(path, HOME);
      expect(out.notesEnc).toBeNull();
      expect(out.nameEnc).toEqual(expect.any(String));
      expect(out.rosterEnc).toEqual(expect.any(String));
      expect((await entry(path, OFFICE)).notesEnc).toBe("notes-ciphertext");
    }
  });

  it("blocks key changes, key links, member lists and the admin list", async () => {
    const { req, admin, member, team } = await world();
    await expectRestricted(await req(admin, "POST", `/api/teams/${team.id}/rotate`, HOME, {}));
    await expectRestricted(await req(member, "GET", `/api/teams/${team.id}/key-links`, HOME));
    await expectRestricted(await req(member, "GET", `/api/teams/${team.id}/rosters`, HOME));
    await expectRestricted(await req(member, "GET", `/api/teams/${team.id}/admins`, HOME));
    expect((await req(member, "GET", `/api/teams/${team.id}/key-links`, OFFICE)).status).toBe(200);
  });

  it("blocks moving an item into the team", async () => {
    const { req, member, team } = await world();
    const id = uuid();
    const e = await encryptTeamItem(team.key, team.ref, id, newItemPayload({ name: "x" }));
    const body = { teamId: team.id, keyVersion: 1, folderId: null, ...e, baseRevision: 0 };
    await expectRestricted(await req(member, "POST", `/api/items/${id}/move-to-team`, HOME, body));
  });

  it("still lets a member leave from outside the list", async () => {
    const { req, member, team } = await world();
    expect((await req(member, "DELETE", `/api/teams/${team.id}/members/${member.userId}`, HOME)).status).toBe(204);
  });

  it("blocked requests don't use up the rate limits", async () => {
    const limit = { limit: 2, windowMs: 3_600_000 };
    const { req, admin, team } = await world(["10.0.0.0/8"], { rateLimits: { teamChange: limit, teamNotes: limit } });
    const body = { entries: ["10.0.0.0/8", HOME] };
    for (let i = 0; i < 3; i++) {
      await expectRestricted(await req(admin, "PUT", `/api/teams/${team.id}/ip-allowlist`, HOME, body));
    }
    expect((await req(admin, "PUT", `/api/teams/${team.id}/ip-allowlist`, OFFICE, { entries: ["10.0.0.0/8"] })).status).toBe(200);
  });

  it("empty list allows all", async () => {
    const { req, member, team } = await world([]);
    expect((await req(member, "GET", `/api/teams/${team.id}/sync`, HOME)).status).toBe(200);
    expect((await req(member, "GET", `/api/teams/${team.id}/sync`)).status).toBe(200);
  });
});

describe("team IP allowlist behind a proxy (security audit 2026-12-22)", () => {
  // The proxy (cloudflared) at 172.18.0.7 is not trusted yet: its host name isn't resolved, or a restart moved it.
  const TRUSTED = "172.30.0.0/16";
  const PROXY_NOT_YET_TRUSTED = "172.18.0.7";
  const via = (w: Awaited<ReturnType<typeof world>>, u: U, peer: string, cf: string) =>
    w.s.app.request(
      `/api/teams/${w.team.id}/sync`,
      { method: "GET", headers: { "content-type": "application/json", ...u.auth, "cf-connecting-ip": cf } },
      { incoming: { socket: { remoteAddress: peer } } },
    );

  it("an untrusted peer that names a client is an unknown address, not a pass for a private-range allowlist", async () => {
    const w = await world(["172.16.0.0/12"], { trustedProxies: [TRUSTED] });
    await expectRestricted(await via(w, w.member, PROXY_NOT_YET_TRUSTED, HOME));
  });

  it("a trusted proxy still passes on the client it names", async () => {
    const w = await world(["172.16.0.0/12"], { trustedProxies: [TRUSTED] });
    expect((await via(w, w.member, "172.30.0.2", "172.18.0.50")).status).toBe(200);
    await expectRestricted(await via(w, w.member, "172.30.0.2", HOME));
  });
});
