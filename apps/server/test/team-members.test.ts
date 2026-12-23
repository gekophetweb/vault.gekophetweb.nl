import { describe, expect, it } from "vitest";
import { v7 } from "uuid";
import { eq } from "drizzle-orm";
import {
  createAccount,
  createTeamKey,
  createUserKeys,
  generateKey,
  decryptTeamRoster,
  deriveRecoveryAuth,
  encryptTeamName,
  encryptTeamNotes,
  encryptTeamRoster,
  fromB64url,
  openTeamKey,
  sealTeamKey,
  toB64url,
} from "@vault/core";
import { FAST, PASSWORD, bearer, loginBody, newUser, setup, type Setup } from "./helpers/auth.js";
import { withTestDb } from "./helpers/db.js";
import { confirmBody, rosterOf } from "./helpers/team.js";
import { MAX_TEAM_MEMBERS } from "@vault/api-client";
import { teamInviteMails, teamInvites, teamMembers, teams } from "../src/db/schema.js";
import { MAX_INVITES_PER_ADDRESS, MAX_INVITES_PER_SENDER_TO_ADDRESS } from "../src/teams/members.js";
import { DELETED_EMAIL_DAYS, purgeAudit } from "../src/audit.js";

const { db } = withTestDb();

type U = Awaited<ReturnType<typeof newUser>>;
const call = (s: Setup, method: string, path: string, h: Record<string, string>, body?: unknown) =>
  s.app.request(path, {
    method,
    headers: { "content-type": "application/json", "user-agent": "vitest-agent", "cf-connecting-ip": "203.0.113.7", ...h },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const code = async (r: Response) => ((await r.json()) as { code: string }).code;

async function makeTeam(s: Setup, u: U) {
  const id = v7();
  const ref = { teamId: id, keyVersion: 1 };
  const key = createTeamKey();
  const res = await call(s, "POST", "/api/teams", u.auth, {
    id,
    nameEnc: await encryptTeamName(key, ref, "Secret Team Name"),
    wrappedTeamKey: await sealTeamKey(key, u.keys.publicKey, ref, u.userId),
    rosterEnc: await encryptTeamRoster(key, ref, { members: [{ userId: u.userId, publicKey: toB64url(u.keys.publicKey) }] }),
  });
  expect(res.status).toBe(201);
  return { id, key, ref };
}

type TeamsBody = {
  teams: { id: string; nameEnc: string | null; status: string; wrappedTeamKey: string | null; rotationPending: boolean }[];
  invites: { id: string; teamId: string; inviterEmail: string | null }[];
};
const listTeams = async (s: Setup, u: U) => (await (await call(s, "GET", "/api/teams", u.auth)).json()) as TeamsBody;
const invite = (s: Setup, admin: U, teamId: string, email: string) =>
  call(s, "POST", `/api/teams/${teamId}/invites`, admin.auth, { email });

/** Invites `u` and accepts; returns the team as the member sees it. */
async function join(s: Setup, admin: U, teamId: string, u: U, email: string) {
  expect((await invite(s, admin, teamId, email)).status).toBe(204);
  const inv = (await listTeams(s, u)).invites.find((i) => i.teamId === teamId)!;
  expect((await call(s, "POST", `/api/team-invites/${inv.id}/accept`, u.auth)).status).toBe(204);
}
async function confirm(s: Setup, admin: U, t: Awaited<ReturnType<typeof makeTeam>>, u: U) {
  const pk = await call(s, "GET", `/api/teams/${t.id}/members/${u.userId}/public-key`, admin.auth);
  expect(pk.status).toBe(200);
  const { publicKey } = (await pk.json()) as { publicKey: string };
  const res = await call(s, "POST", `/api/teams/${t.id}/members/${u.userId}/confirm`, admin.auth, await confirmBody(s, admin, t, u.userId, fromB64url(publicKey)));
  expect(res.status).toBe(204);
}
async function fullMember(s: Setup, admin: U, t: Awaited<ReturnType<typeof makeTeam>>, email: string) {
  const u = await newUser(s, email);
  await join(s, admin, t.id, u, email);
  await confirm(s, admin, t, u);
  return u;
}
const audit = async (s: Setup, u: U, teamId: string) =>
  ((await (await call(s, "GET", `/api/teams/${teamId}/audit`, u.auth)).json()) as { events: { event: string; actorEmail: string | null }[] })
    .events;

describe("team members", () => {
  it("join: invite, accept, confirm", async () => {
    const s = setup(db);
    const admin = await newUser(s, "admin@example.com");
    const bob = await newUser(s, "bob@example.com");
    const t = await makeTeam(s, admin);
    expect((await invite(s, admin, t.id, "Bob@Example.com")).status).toBe(204);

    const before = await listTeams(s, bob);
    expect(before.teams).toEqual([]);
    expect(before.invites).toHaveLength(1);
    expect(before.invites[0]!.teamId).toBe(t.id);
    expect(before.invites[0]!.inviterEmail).toBe("admin@example.com");

    expect((await call(s, "POST", `/api/team-invites/${before.invites[0]!.id}/accept`, bob.auth)).status).toBe(204);
    const accepted = (await listTeams(s, bob)).teams[0]!;
    expect(accepted.status).toBe("accepted");
    expect(accepted.nameEnc).toBeNull();
    expect(accepted.wrappedTeamKey).toBeNull();
    expect((await listTeams(s, bob)).invites).toEqual([]);
    // No access to team data until confirmed.
    expect((await call(s, "GET", `/api/teams/${t.id}/members`, bob.auth)).status).toBe(404);

    await confirm(s, admin, t, bob);
    const confirmed = (await listTeams(s, bob)).teams[0]!;
    expect(confirmed.status).toBe("confirmed");
    expect(await openTeamKey(bob.keys, confirmed.wrappedTeamKey!, t.ref, bob.userId)).toEqual(t.key);
    expect(s.mailer.sent.at(-1)!.to).toBe("bob@example.com");
  });

  it("confirm rejects a stale key version and a non-accepted target; public key needs an accepted target", async () => {
    const s = setup(db);
    const admin = await newUser(s, "admin@example.com");
    const bob = await newUser(s, "bob@example.com");
    const t = await makeTeam(s, admin);
    expect((await call(s, "GET", `/api/teams/${t.id}/members/${bob.userId}/public-key`, admin.auth)).status).toBe(404);
    await join(s, admin, t.id, bob, "bob@example.com");
    const sealed = await sealTeamKey(t.key, bob.keys.publicKey, t.ref, bob.userId);
    const good = await confirmBody(s, admin, t, bob.userId, bob.keys.publicKey);
    const stale = await call(s, "POST", `/api/teams/${t.id}/members/${bob.userId}/confirm`, admin.auth, { ...good, wrappedTeamKey: sealed, keyVersion: 2 });
    expect(stale.status).toBe(409);
    await confirm(s, admin, t, bob);
    expect((await call(s, "GET", `/api/teams/${t.id}/members/${bob.userId}/public-key`, admin.auth)).status).toBe(404);
    const again = await call(s, "POST", `/api/teams/${t.id}/members/${bob.userId}/confirm`, admin.auth, {
      ...(await confirmBody(s, admin, t, bob.userId, bob.keys.publicKey)),
      wrappedTeamKey: sealed,
    });
    expect(again.status).toBe(404);
    // A plain member cannot confirm or fetch keys.
    expect((await call(s, "GET", `/api/teams/${t.id}/members/${admin.userId}/public-key`, bob.auth)).status).toBe(404);
  });

  it("confirm and giving access back turn away a non-admin before locking the member's user row (security review 2026-12-22)", async () => {
    const s = setup(db);
    const admin = await newUser(s, "admin@example.com");
    const outsider = await newUser(s, "outsider@example.com");
    const t = await makeTeam(s, admin);
    const bob = await newUser(s, "bob@example.com");
    await join(s, admin, t.id, bob, "bob@example.com");
    const body = await confirmBody(s, admin, t, bob.userId, bob.keys.publicKey);
    // Bob's row is held elsewhere (an account change): a request that wants its lock waits, for 1 s at most here.
    await db.sql.begin(async (tx) => {
      await tx`select 1 from users where id = ${bob.userId} for no key update`;
      const answered = (p: Response | Promise<Response>) =>
        Promise.race([Promise.resolve(p).then((r) => r.status), new Promise<string>((r) => setTimeout(() => r("waited"), 1000))]);
      expect(await answered(call(s, "POST", `/api/teams/${t.id}/members/${bob.userId}/confirm`, outsider.auth, body))).toBe(404);
      expect(await answered(call(s, "DELETE", `/api/teams/${t.id}/members/${bob.userId}/suspend`, outsider.auth))).toBe(404);
    });
  });

  it("an admin of another team can't hold up someone who isn't waiting in it (security review 2026-12-23)", async () => {
    const s = setup(db);
    const other = await newUser(s, "other@example.com");
    const mine = await makeTeam(s, other);
    const bob = await newUser(s, "bob@example.com");
    const body = await confirmBody(s, other, mine, bob.userId, bob.keys.publicKey);
    await db.sql.begin(async (tx) => {
      await tx`select 1 from users where id = ${bob.userId} for no key update`;
      const answered = (p: Response | Promise<Response>) =>
        Promise.race([Promise.resolve(p).then((r) => r.status), new Promise<string>((r) => setTimeout(() => r("waited"), 1000))]);
      expect(await answered(call(s, "POST", `/api/teams/${mine.id}/members/${bob.userId}/confirm`, other.auth, body))).toBe(404);
      expect(await answered(call(s, "DELETE", `/api/teams/${mine.id}/members/${bob.userId}/suspend`, other.auth))).toBe(404);
    });
  });

  it("confirm refuses a key that is no longer the member's: they changed it after the admin fetched it (security review 2026-12-21, finding 6)", async () => {
    const s = setup(db);
    const admin = await newUser(s, "admin@example.com");
    const bob = await newUser(s, "bob@example.com");
    const t = await makeTeam(s, admin);
    await join(s, admin, t.id, bob, "bob@example.com");
    expect((await call(s, "GET", `/api/teams/${t.id}/members/${bob.userId}/public-key`, admin.auth)).status).toBe(200);
    const body = { ...(await confirmBody(s, admin, t, bob.userId, bob.keys.publicKey)), publicKey: toB64url(bob.keys.publicKey) };
    // Bob replaces his keypair (an account-key change) while the admin checks the safety number.
    const fresh = await createUserKeys(generateKey());
    await db.sql`update user_keys set public_key = ${toB64url(fresh.keys.publicKey)} where user_id = ${bob.userId}`;
    const res = await call(s, "POST", `/api/teams/${t.id}/members/${bob.userId}/confirm`, admin.auth, body);
    expect(res.status).toBe(409);
    expect(await code(res)).toBe("member_key_changed");
    const [m] = await db.orm.select().from(teamMembers).where(eq(teamMembers.userId, bob.userId));
    expect(m!.status).toBe("accepted");
    expect(m!.wrappedTeamKey).toBeNull();
    // The key he has now is taken.
    const ok = await call(s, "POST", `/api/teams/${t.id}/members/${bob.userId}/confirm`, admin.auth, {
      ...(await confirmBody(s, admin, t, bob.userId, fresh.keys.publicKey)),
      publicKey: toB64url(fresh.keys.publicKey),
    });
    expect(ok.status).toBe(204);
  });

  it("confirm refuses the old key also when it waited for the member's key change to finish", async () => {
    const s = setup(db);
    const admin = await newUser(s, "admin@example.com");
    const bob = await newUser(s, "bob@example.com");
    const t = await makeTeam(s, admin);
    await join(s, admin, t.id, bob, "bob@example.com");
    const body = { ...(await confirmBody(s, admin, t, bob.userId, bob.keys.publicKey)), publicKey: toB64url(bob.keys.publicKey) };
    const fresh = await createUserKeys(generateKey());
    // Bob's account-key change holds his row, and replaces his keys while the confirm waits for it.
    let release!: () => void;
    let isLocked!: () => void;
    const locked = new Promise<void>((r) => (isLocked = r));
    const change = db.sql.begin(async (sql) => {
      await sql`select 1 from users where id = ${bob.userId} for no key update`;
      isLocked();
      await new Promise<void>((r) => (release = r));
      await sql`update users set account_key_version = account_key_version + 1 where id = ${bob.userId}`;
      await sql`update user_keys set public_key = ${toB64url(fresh.keys.publicKey)} where user_id = ${bob.userId}`;
    });
    await locked;
    const confirming = call(s, "POST", `/api/teams/${t.id}/members/${bob.userId}/confirm`, admin.auth, body);
    await new Promise((r) => setTimeout(r, 500));
    release();
    await change;
    const res = await confirming;
    expect(res.status).toBe(409);
    expect(await code(res)).toBe("member_key_changed");
    const [m] = await db.orm.select().from(teamMembers).where(eq(teamMembers.userId, bob.userId));
    expect(m!.status).toBe("accepted");
  });

  it("confirm stores the roster it carries, in the same request, only when built on the current roster", async () => {
    const s = setup(db);
    const admin = await newUser(s, "admin@example.com");
    const bob = await newUser(s, "bob@example.com");
    const carol = await newUser(s, "carol@example.com");
    const t = await makeTeam(s, admin);
    await join(s, admin, t.id, bob, "bob@example.com");
    await join(s, admin, t.id, carol, "carol@example.com");
    const forBob = await confirmBody(s, admin, t, bob.userId, bob.keys.publicKey);
    const forCarol = await confirmBody(s, admin, t, carol.userId, carol.keys.publicKey);
    // Missing or malformed roster: 400, nothing confirmed.
    const noRoster: Record<string, unknown> = { ...forBob };
    delete noRoster.rosterEnc;
    expect((await call(s, "POST", `/api/teams/${t.id}/members/${bob.userId}/confirm`, admin.auth, noRoster)).status).toBe(400);
    expect((await call(s, "POST", `/api/teams/${t.id}/members/${bob.userId}/confirm`, admin.auth, { ...forBob, rosterEnc: "x" })).status).toBe(400);
    expect((await call(s, "POST", `/api/teams/${t.id}/members/${bob.userId}/confirm`, admin.auth, forBob)).status).toBe(204);
    const stored = await rosterOf(s, admin, t.id);
    expect(stored).toBe(forBob.rosterEnc);
    expect(await decryptTeamRoster(t.key, t.ref, stored!)).toEqual({
      members: [
        { userId: admin.userId, publicKey: toB64url(admin.keys.publicKey) },
        { userId: bob.userId, publicKey: toB64url(bob.keys.publicKey) },
      ],
    });
    // Carol's body was built on the roster before Bob: it would drop him, so it is a 409 and changes nothing.
    const stale = await call(s, "POST", `/api/teams/${t.id}/members/${carol.userId}/confirm`, admin.auth, forCarol);
    expect(stale.status).toBe(409);
    expect(await code(stale)).toBe("conflict");
    expect(await rosterOf(s, admin, t.id)).toBe(forBob.rosterEnc);
    expect((await listTeams(s, carol)).teams[0]!.status).toBe("accepted");
    // Rebuilt on the current roster it goes through.
    await confirm(s, admin, t, carol);
    const roster = await decryptTeamRoster(t.key, t.ref, (await rosterOf(s, admin, t.id))!);
    expect(roster.members.map((m) => m.userId)).toEqual([admin.userId, bob.userId, carol.userId]);
    // Bob, a confirmed member, gets the roster; the server never sees it in plain.
    const bobsView = (await (await call(s, "GET", "/api/teams", bob.auth)).json()) as { teams: { rosterEnc: string | null }[] };
    expect(bobsView.teams[0]!.rosterEnc).toBe(await rosterOf(s, admin, t.id));
  });

  it("re-inviting the same address mails at most once per 12 hours, with the same 204", async () => {
    const s = setup(db);
    const admin = await newUser(s, "admin@example.com");
    const t = await makeTeam(s, admin);
    const mails = () => s.mailer.sent.filter((m) => m.to === "target@example.com").length;
    const answers: string[] = [];
    for (let i = 0; i < 5; i++) {
      const r = await invite(s, admin, t.id, "target@example.com");
      answers.push(`${r.status}:${await r.text()}`);
    }
    expect(answers).toEqual(Array(5).fill("204:"));
    expect(mails()).toBe(1);
    // Revoking the invite first doesn't help.
    const [row] = await db.orm.select().from(teamInvites);
    expect((await call(s, "DELETE", `/api/teams/${t.id}/invites/${row!.id}`, admin.auth)).status).toBe(204);
    expect((await invite(s, admin, t.id, "target@example.com")).status).toBe(204);
    expect(mails()).toBe(1);
    // The last mail went out just under 12 hours ago: still no new one.
    const ago = (ms: number) => db.orm.update(teamInviteMails).set({ sentAt: new Date(s.now.t - ms) });
    await ago(12 * 3600 * 1000 - 1000);
    expect((await invite(s, admin, t.id, "target@example.com")).status).toBe(204);
    expect(mails()).toBe(1);
    // Twelve hours ago: the next re-invite mails again, and the clock restarts.
    await ago(12 * 3600 * 1000);
    expect((await invite(s, admin, t.id, "Target@example.com")).status).toBe(204);
    expect(mails()).toBe(2);
    expect((await invite(s, admin, t.id, "target@example.com")).status).toBe(204);
    expect(mails()).toBe(2);
  });

  it("one address gets five invite mails a day, two from one sender; past that one per team that sent none: nobody can use up another's", async () => {
    const s = setup(db);
    const mails = () => s.mailer.sent.filter((m) => m.to === "target@example.com").length;
    const inviteFrom = async (email: string, n: number) => {
      const u = await newUser(s, email);
      for (let i = 0; i < n; i++) expect((await invite(s, u, (await makeTeam(s, u)).id, "target@example.com")).status).toBe(204);
    };
    await inviteFrom("a@example.com", 5);
    expect(mails()).toBe(2);
    await inviteFrom("b@example.com", 1);
    expect(mails()).toBe(3);
    await inviteFrom("c@example.com", 2);
    expect(mails()).toBe(5);
    // A new team (a real one, or a few working together to use up the day) still gets one, to a cap.
    await inviteFrom("d@example.com", 2);
    expect(mails()).toBe(7);
    const e = await newUser(s, "e@example.com");
    const team = await makeTeam(s, e);
    await invite(s, e, team.id, "target@example.com");
    s.now.t += 13 * 3600_000;
    await invite(s, e, team.id, "target@example.com");
    expect(mails()).toBe(8);
  });

  it("the team log comes in pages, so a flood of events can't hide older ones; a sent invite names its address", async () => {
    const s = setup(db);
    const admin = await newUser(s, "admin@example.com");
    const t = await makeTeam(s, admin);
    await invite(s, admin, t.id, "target@example.com");
    await db.sql`insert into audit_log (id, user_id, team_id, event) select gen_random_uuid(), ${admin.userId}::uuid, ${t.id}::uuid, 'team_renamed' from generate_series(1, 600)`;
    type Page = { more: boolean; events: { id: string; event: string; detail: string | null }[] };
    const page = async (q = "") => (await (await call(s, "GET", `/api/teams/${t.id}/audit${q}`, admin.auth)).json()) as Page;
    const one = await page();
    expect([one.events.length, one.more]).toEqual([500, true]);
    const two = await page(`?before=${one.events.at(-1)!.id}`);
    expect(two.more).toBe(false);
    const all = [...one.events, ...two.events];
    expect(new Set(all.map((e) => e.id)).size).toBe(all.length);
    expect(all.filter((e) => e.event === "team_renamed")).toHaveLength(600);
    expect(all.find((e) => e.event === "team_invited")!.detail).toBe("target@example.com");
    expect((await call(s, "GET", `/api/teams/${t.id}/audit?before=nope`, admin.auth)).status).toBe(400);
  });

  it("the invite route is rate-limited per IP", async () => {
    const s = setup(db, { rateLimits: { invite: { limit: 3, windowMs: 3_600_000 } } });
    const admin = await newUser(s, "admin@example.com");
    const t = await makeTeam(s, admin);
    for (let i = 0; i < 3; i++) expect((await invite(s, admin, t.id, `x${i}@example.com`)).status).toBe(204);
    const r = await invite(s, admin, t.id, "x9@example.com");
    expect(r.status).toBe(429);
    expect(await code(r)).toBe("rate_limited");
  });

  it("probing: inviting an unregistered and a registered email answer alike and mail without the team name", async () => {
    const s = setup(db);
    const admin = await newUser(s, "admin@example.com");
    await newUser(s, "known@example.com");
    const t = await makeTeam(s, admin);
    const n = s.mailer.sent.length;
    const a = await invite(s, admin, t.id, "known@example.com");
    const b = await invite(s, admin, t.id, "nobody@example.com");
    expect(a.status).toBe(204);
    expect(b.status).toBe(204);
    expect(await a.text()).toBe(await b.text());
    const mails = s.mailer.sent.slice(n);
    expect(mails.map((m) => m.to).sort()).toEqual(["known@example.com", "nobody@example.com"]);
    for (const m of mails) {
      expect(m.text).not.toContain("Secret Team Name");
      expect(m.subject).not.toContain("Secret Team Name");
      expect(m.text).toContain("admin@example.com");
      expect(m.text).toContain(`${s.config.appOrigin}/teams`);
    }
  });

  it("re-inviting refreshes the expiry instead of adding a second invite", async () => {
    const s = setup(db);
    const admin = await newUser(s, "admin@example.com");
    const t = await makeTeam(s, admin);
    await invite(s, admin, t.id, "x@example.com");
    await db.orm.update(teamInvites).set({ expiresAt: new Date(s.now.t + 1000) });
    await invite(s, admin, t.id, "X@example.com");
    const rows = await db.orm.select().from(teamInvites);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.expiresAt.getTime()).toBe(s.now.t + 7 * 24 * 3600 * 1000);
    const list = (await (await call(s, "GET", `/api/teams/${t.id}/members`, admin.auth)).json()) as {
      invites: { email: string }[];
    };
    expect(list.invites.map((i) => i.email)).toEqual(["x@example.com"]);
  });

  it("limits: 21st open invite and a full team answer 400 limit", async () => {
    const s = setup(db);
    const admin = await newUser(s, "admin@example.com");
    const t = await makeTeam(s, admin);
    for (let i = 0; i < 20; i++) expect((await invite(s, admin, t.id, `u${i}@example.com`)).status).toBe(204);
    const over = await invite(s, admin, t.id, "u20@example.com");
    expect(over.status).toBe(400);
    expect(await code(over)).toBe("limit");
    // Re-inviting an open address is not a new invite.
    expect((await invite(s, admin, t.id, "u0@example.com")).status).toBe(204);

    const s2 = setup(db);
    const a2 = await newUser(s2, "a2@example.com");
    const t2 = await makeTeam(s2, a2);
    const rows = Array.from({ length: 49 }, () => v7());
    const { users } = await import("../src/db/schema.js");
    for (const id of rows) {
      await db.orm.insert(users).values({
        id,
        email: `m${id}@example.com`,
        kdfParams: FAST,
        kdfSalt: "x",
        authHash: "x",
        wrappedAccountKey: "x",
        wrappedAccountKeyRecovery: "x",
        recoveryAuthHash: "x",
      } as never);
      await db.orm.insert(teamMembers).values({ teamId: t2.id, userId: id, role: "member", status: "accepted" });
    }
    const full = await invite(s2, a2, t2.id, "late@example.com");
    expect(full.status).toBe(400);
    expect(await code(full)).toBe("limit");
  });

  it("wrong person, expired invite and missing keys fail on accept; decline works only for the invitee", async () => {
    const s = setup(db);
    const admin = await newUser(s, "admin@example.com");
    const bob = await newUser(s, "bob@example.com");
    const eve = await newUser(s, "eve@example.com");
    const t = await makeTeam(s, admin);
    await invite(s, admin, t.id, "bob@example.com");
    const inv = (await listTeams(s, bob)).invites[0]!;
    expect((await call(s, "POST", `/api/team-invites/${inv.id}/accept`, eve.auth)).status).toBe(404);
    expect((await call(s, "DELETE", `/api/team-invites/${inv.id}`, eve.auth)).status).toBe(404);
    expect((await call(s, "POST", `/api/team-invites/${v7()}/accept`, bob.auth)).status).toBe(404);
    expect((await call(s, "POST", `/api/team-invites/nope/accept`, bob.auth)).status).toBe(404);

    await db.orm.update(teamInvites).set({ expiresAt: new Date(s.now.t - 1) });
    expect((await call(s, "POST", `/api/team-invites/${inv.id}/accept`, bob.auth)).status).toBe(404);
    expect((await listTeams(s, bob)).invites).toEqual([]);
    await invite(s, admin, t.id, "bob@example.com"); // a fresh invite replaces the expired one
    const fresh = (await listTeams(s, bob)).invites[0]!;
    expect((await call(s, "DELETE", `/api/team-invites/${fresh.id}`, bob.auth)).status).toBe(204);
    expect(await db.orm.select().from(teamInvites)).toHaveLength(0);

    // No keypair: 409 no_keys, the invite stays.
    const acct = await createAccount(PASSWORD, FAST);
    const recoveryAuth = await deriveRecoveryAuth(acct.secrets.recoveryKey);
    const { keys, ...rest } = acct.registration;
    void keys;
    await s.post("/api/auth/register", { email: "nk@example.com", ...rest, recoveryAuth });
    const m = /verify\?token=([A-Za-z0-9_-]+)/.exec(s.mailer.sent.at(-1)!.text);
    await s.post("/api/auth/verify-email", { token: m![1]!, authKey: rest.authKey });
    const login = await s.post("/api/auth/login", loginBody(rest.authKey, "nk@example.com"));
    const nk = bearer(((await login.json()) as { accessToken: string }).accessToken);
    await invite(s, admin, t.id, "nk@example.com");
    const nkInv = ((await (await call(s, "GET", "/api/teams", nk)).json()) as TeamsBody).invites[0]!;
    const res = await call(s, "POST", `/api/team-invites/${nkInv.id}/accept`, nk);
    expect(res.status).toBe(409);
    expect(await code(res)).toBe("no_keys");
    expect(await db.orm.select().from(teamInvites)).toHaveLength(1);
  });

  it("a plain member sees emails and roles only; outsiders and members cannot invite", async () => {
    const s = setup(db);
    const admin = await newUser(s, "admin@example.com");
    const t = await makeTeam(s, admin);
    const bob = await fullMember(s, admin, t, "bob@example.com");
    const out = await newUser(s, "out@example.com");
    expect((await invite(s, bob, t.id, "z@example.com")).status).toBe(404);
    expect((await invite(s, out, t.id, "z@example.com")).status).toBe(404);
    expect((await call(s, "GET", `/api/teams/${t.id}/members`, out.auth)).status).toBe(404);

    const adminView = (await (await call(s, "GET", `/api/teams/${t.id}/members`, admin.auth)).json()) as Record<string, unknown>;
    expect(adminView.pendingRemovals).toEqual([]);
    expect(adminView.invites).toEqual([]);
    expect((adminView.members as { userId: string; status: string }[]).map((m) => m.status).sort()).toEqual(["confirmed", "confirmed"]);

    const memberView = (await (await call(s, "GET", `/api/teams/${t.id}/members`, bob.auth)).json()) as {
      members: Record<string, unknown>[];
    };
    expect(Object.keys(memberView)).toEqual(["members"]);
    expect(memberView.members.map((m) => Object.keys(m).sort())).toEqual([["email", "role"], ["email", "role"]]);
  });

  it("the admin view carries confirmed members' public keys (null for accepted); the plain view has none", async () => {
    const s = setup(db);
    const admin = await newUser(s, "admin@example.com");
    const t = await makeTeam(s, admin);
    const bob = await fullMember(s, admin, t, "bob@example.com");
    const carol = await newUser(s, "carol@example.com");
    await join(s, admin, t.id, carol, "carol@example.com");
    const view = (await (await call(s, "GET", `/api/teams/${t.id}/members`, admin.auth)).json()) as {
      members: { userId: string; status: string; publicKey: string | null }[];
    };
    const key = (u: U) => view.members.find((m) => m.userId === u.userId)!.publicKey;
    expect(key(admin)).toBe(toB64url(admin.keys.publicKey));
    expect(key(bob)).toBe(toB64url(bob.keys.publicKey));
    expect(key(carol)).toBeNull();
    expect(view.members.find((m) => m.userId === carol.userId)!.status).toBe("accepted");

    const memberView = (await (await call(s, "GET", `/api/teams/${t.id}/members`, bob.auth)).json()) as {
      members: Record<string, unknown>[];
    };
    for (const m of memberView.members) expect(m).not.toHaveProperty("publicKey");
  });

  it("last admin: demote, remove, leave and account delete answer 409 last_admin with no change", async () => {
    const s = setup(db);
    const admin = await newUser(s, "admin@example.com");
    const t = await makeTeam(s, admin);
    const bob = await fullMember(s, admin, t, "bob@example.com");
    const demote = await call(s, "PATCH", `/api/teams/${t.id}/members/${admin.userId}`, admin.auth, { role: "member" });
    expect(demote.status).toBe(409);
    expect(await code(demote)).toBe("last_admin");
    for (const path of [`/api/teams/${t.id}/members/${admin.userId}`]) {
      const res = await call(s, "DELETE", path, admin.auth);
      expect(res.status).toBe(409);
      expect(await code(res)).toBe("last_admin");
    }
    const del = await call(s, "DELETE", "/api/account", admin.auth, { authKey: admin.authKey });
    expect(del.status).toBe(409);
    expect(await code(del)).toBe("last_admin");
    const rows = await db.orm.select().from(teamMembers).where(eq(teamMembers.teamId, t.id));
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.userId === admin.userId)!.role).toBe("admin");
    const [team] = await db.orm.select().from(teams).where(eq(teams.id, t.id));
    expect(team!.rotationPending).toBe(false);

    // Promote bob; now the admin may demote and leave.
    expect((await call(s, "PATCH", `/api/teams/${t.id}/members/${bob.userId}`, admin.auth, { role: "admin" })).status).toBe(204);
    expect((await call(s, "PATCH", `/api/teams/${t.id}/members/${admin.userId}`, admin.auth, { role: "member" })).status).toBe(204);
    // Admin is now a plain member: no admin powers.
    expect((await call(s, "PATCH", `/api/teams/${t.id}/members/${bob.userId}`, admin.auth, { role: "member" })).status).toBe(404);
    expect((await call(s, "DELETE", `/api/teams/${t.id}/members/${admin.userId}`, admin.auth)).status).toBe(204);
  });

  it("removing a confirmed member sets rotation pending and mails them; they lose the team", async () => {
    const s = setup(db);
    const admin = await newUser(s, "admin@example.com");
    const t = await makeTeam(s, admin);
    const bob = await fullMember(s, admin, t, "bob@example.com");
    const n = s.mailer.sent.length;
    expect((await call(s, "DELETE", `/api/teams/${t.id}/members/${bob.userId}`, admin.auth)).status).toBe(204);
    expect(s.mailer.sent.slice(n).map((m) => m.to)).toEqual(["bob@example.com"]);
    expect((await listTeams(s, bob)).teams).toEqual([]);
    expect((await call(s, "GET", `/api/teams/${t.id}/members`, bob.auth)).status).toBe(404);
    const view = (await (await call(s, "GET", `/api/teams/${t.id}/members`, admin.auth)).json()) as {
      pendingRemovals: { email: string; at: string }[];
    };
    expect(view.pendingRemovals).toHaveLength(1);
    expect(view.pendingRemovals[0]!.email).toBe("bob@example.com");
    expect((await listTeams(s, admin)).teams[0]!.rotationPending).toBe(true);
    // Removing again is a 404; a non-member cannot remove.
    expect((await call(s, "DELETE", `/api/teams/${t.id}/members/${bob.userId}`, admin.auth)).status).toBe(404);
    expect((await call(s, "DELETE", `/api/teams/${t.id}/members/${admin.userId}`, bob.auth)).status).toBe(404);
  });

  it("removing an accepted member needs no rotation", async () => {
    const s = setup(db);
    const admin = await newUser(s, "admin@example.com");
    const t = await makeTeam(s, admin);
    const bob = await newUser(s, "bob@example.com");
    await join(s, admin, t.id, bob, "bob@example.com");
    expect((await call(s, "DELETE", `/api/teams/${t.id}/members/${bob.userId}`, admin.auth)).status).toBe(204);
    expect((await listTeams(s, admin)).teams[0]!.rotationPending).toBe(false);
  });

  it("leaving does the same as removal, without the email", async () => {
    const s = setup(db);
    const admin = await newUser(s, "admin@example.com");
    const t = await makeTeam(s, admin);
    const bob = await fullMember(s, admin, t, "bob@example.com");
    const n = s.mailer.sent.length;
    expect((await call(s, "DELETE", `/api/teams/${t.id}/members/${bob.userId}`, bob.auth)).status).toBe(204);
    expect(s.mailer.sent.length).toBe(n);
    expect((await listTeams(s, bob)).teams).toEqual([]);
    const team = (await listTeams(s, admin)).teams[0]!;
    expect(team.rotationPending).toBe(true);
    const [row] = await db.orm.select().from(teams).where(eq(teams.id, t.id));
    expect(row!.pendingRemovals).toHaveLength(1);
  });

  it("account delete: sole member's team is deleted; otherwise membership goes as a removal", async () => {
    const s = setup(db);
    const solo = await newUser(s, "solo@example.com");
    const t1 = await makeTeam(s, solo);
    expect((await call(s, "DELETE", "/api/account", solo.auth, { authKey: solo.authKey })).status).toBe(204);
    expect(await db.orm.select().from(teams).where(eq(teams.id, t1.id))).toHaveLength(0);

    const admin = await newUser(s, "admin@example.com");
    const t = await makeTeam(s, admin);
    const bob = await fullMember(s, admin, t, "bob@example.com");
    expect((await call(s, "DELETE", "/api/account", bob.auth, { authKey: bob.authKey })).status).toBe(204);
    const team = (await listTeams(s, admin)).teams[0]!;
    expect(team.rotationPending).toBe(true);
    const [row] = await db.orm.select().from(teams).where(eq(teams.id, t.id));
    expect(row!.pendingRemovals).toHaveLength(1);
    expect(await db.orm.select().from(teamMembers).where(eq(teamMembers.teamId, t.id))).toHaveLength(1);
  });

  it("audit records the membership events and only admins read them", async () => {
    const s = setup(db);
    const admin = await newUser(s, "admin@example.com");
    const t = await makeTeam(s, admin);
    const bob = await newUser(s, "bob@example.com");
    await join(s, admin, t.id, bob, "bob@example.com");
    await confirm(s, admin, t, bob);
    await call(s, "PATCH", `/api/teams/${t.id}/members/${bob.userId}`, admin.auth, { role: "admin" });
    const carol = await fullMember(s, admin, t, "carol@example.com");
    await call(s, "DELETE", `/api/teams/${t.id}/members/${carol.userId}`, admin.auth);
    const dan = await fullMember(s, admin, t, "dan@example.com");
    await call(s, "DELETE", `/api/teams/${t.id}/members/${dan.userId}`, dan.auth);

    const events = await audit(s, admin, t.id);
    const names = events.map((e) => e.event);
    for (const e of ["team_invited", "team_accepted", "team_confirmed", "team_role_changed", "team_removed", "team_left", "team_created"]) {
      expect(names).toContain(e);
    }
    expect(events.find((e) => e.event === "team_left")!.actorEmail).toBe("dan@example.com");
    expect(events.find((e) => e.event === "team_invited")!.actorEmail).toBe("admin@example.com");
    expect(names[0]).toBe("team_left"); // newest first
    expect((await call(s, "GET", `/api/teams/${t.id}/audit`, carol.auth)).status).toBe(404);
    const ex = await newUser(s, "ex@example.com");
    expect((await call(s, "GET", `/api/teams/${t.id}/audit`, ex.auth)).status).toBe(404);
  });

  it("an invite can be revoked by an admin", async () => {
    const s = setup(db);
    const admin = await newUser(s, "admin@example.com");
    const bob = await newUser(s, "bob@example.com");
    const t = await makeTeam(s, admin);
    await invite(s, admin, t.id, "bob@example.com");
    const inv = (await listTeams(s, bob)).invites[0]!;
    expect((await call(s, "DELETE", `/api/teams/${t.id}/invites/${inv.id}`, bob.auth)).status).toBe(404);
    expect((await call(s, "DELETE", `/api/teams/${t.id}/invites/${inv.id}`, admin.auth)).status).toBe(204);
    expect((await call(s, "DELETE", `/api/teams/${t.id}/invites/${inv.id}`, admin.auth)).status).toBe(404);
    expect((await listTeams(s, bob)).invites).toEqual([]);
  });

  it("a membership being removed doesn't count toward the team limit; giving it back over the limit is 400", async () => {
    const s = setup(db);
    const admin = await newUser(s, "admin@example.com");
    const t = await makeTeam(s, admin);
    const bob = await fullMember(s, admin, t, "bob@example.com");
    const suspend = (method: "POST" | "DELETE") => call(s, method, `/api/teams/${t.id}/members/${bob.userId}/suspend`, admin.auth);
    expect((await suspend("POST")).status).toBe(204);
    // Bob can't see that team any more, so it doesn't take one of his 20 places.
    for (let i = 0; i < 20; i++) await makeTeam(s, bob);
    const back = await suspend("DELETE");
    expect(back.status).toBe(400);
    expect(await code(back)).toBe("limit");
    const [m] = await db.sql`select suspended_at from team_members where team_id = ${t.id} and user_id = ${bob.userId}`;
    expect(m!.suspended_at).not.toBeNull();
  });

  it("accepting a 21st team answers 400 limit", async () => {
    const s = setup(db);
    const bob = await newUser(s, "bob@example.com");
    for (let i = 0; i < 20; i++) await makeTeam(s, bob);
    const admin = await newUser(s, "admin@example.com");
    const t = await makeTeam(s, admin);
    await invite(s, admin, t.id, "bob@example.com");
    const inv = (await listTeams(s, bob)).invites[0]!;
    const res = await call(s, "POST", `/api/team-invites/${inv.id}/accept`, bob.auth);
    expect(res.status).toBe(400);
    expect(await code(res)).toBe("limit");
  });

it("the team audit survives the actor's account deletion, still naming them (eighth review); personal audit rows do not", async () => {
    const s = setup(db);
    const a1 = await newUser(s, "a1@example.com");
    const t = await makeTeam(s, a1);
    const a2 = await fullMember(s, a1, t, "a2@example.com");
    expect((await call(s, "PATCH", `/api/teams/${t.id}/members/${a2.userId}`, a1.auth, { role: "admin" })).status).toBe(204);
    const bob = await fullMember(s, a2, t, "bob@example.com");
    await call(s, "DELETE", `/api/teams/${t.id}/members/${bob.userId}`, a2.auth);
    await invite(s, a2, t.id, "zed@example.com");
    const before = await db.sql`select 1 from audit_log where user_id = ${a2.userId} and team_id is not null and ip_hash is not null and user_agent is not null`;
    expect(before.length).toBeGreaterThan(0);
    expect((await call(s, "DELETE", "/api/account", a2.auth, { authKey: a2.authKey })).status).toBe(204);
    expect(await db.sql`select 1 from audit_log where user_id = ${a2.userId}`).toHaveLength(0);
    const orphans = await db.sql`select ip_hash, user_agent from audit_log where user_id is null and team_id = ${t.id}`;
    expect(orphans.length).toBeGreaterThan(0);
    expect(orphans.every((r) => r.ip_hash === null && r.user_agent === null)).toBe(true);
    const events = await audit(s, a1, t.id);
    const mine = events.filter((e) => e.actorEmail === "a2@example.com").map((e) => e.event);
    for (const e of ["team_invited", "team_confirmed", "team_removed", "team_left"]) expect(mine).toContain(e);
    expect(events.some((e) => e.actorEmail === null)).toBe(false);
    // Kept DELETED_EMAIL_DAYS, then the deleted account's email goes (ninth review); others' stay.
    // The rows carry the database's time.
    await purgeAudit(db, new Date(Date.now() + 86_400_000));
    expect((await audit(s, a1, t.id)).some((e) => e.actorEmail === "a2@example.com")).toBe(true);
    await purgeAudit(db, new Date(Date.now() + (DELETED_EMAIL_DAYS + 1) * 86_400_000));
    const later = await audit(s, a1, t.id);
    expect(later.some((e) => e.actorEmail === "a2@example.com")).toBe(false);
    expect(later.some((e) => e.actorEmail === "a1@example.com")).toBe(true);
    expect(await db.sql`select 1 from audit_log where actor_email = 'a2@example.com' or target_email = 'a2@example.com'`).toHaveLength(0);
    expect(await db.sql`select 1 from audit_log where user_id is null and team_id is null`).toHaveLength(0);
  });

  it("deleting the account of a sole member keeps the team_deleted row", async () => {
    const s = setup(db);
    const solo = await newUser(s, "solo@example.com");
    const t = await makeTeam(s, solo);
    await call(s, "DELETE", "/api/account", solo.auth, { authKey: solo.authKey });
    const rows = await db.sql`select event, user_id from audit_log where team_id = ${t.id}`;
    expect(rows.map((r) => r.event)).toContain("team_deleted");
    expect(rows.every((r) => r.user_id === null)).toBe(true);
  });

  it("inviting an address that already belongs to a member answers like a normal invite and adds nothing", async () => {
    const s = setup(db);
    const admin = await newUser(s, "admin@example.com");
    const t = await makeTeam(s, admin);
    const bob = await fullMember(s, admin, t, "bob@example.com");
    void bob;
    const normal = await invite(s, admin, t.id, "new@example.com");
    const n = s.mailer.sent.length;
    const dup = await invite(s, admin, t.id, "Bob@example.com");
    expect(dup.status).toBe(204);
    expect(dup.status).toBe(normal.status);
    expect(await dup.text()).toBe(await normal.text());
    expect(s.mailer.sent.length).toBe(n);
    expect(await db.orm.select().from(teamInvites)).toHaveLength(1);
  });

  it("accept with an unverified email answers 404", async () => {
    const s = setup(db);
    const admin = await newUser(s, "admin@example.com");
    const bob = await newUser(s, "bob@example.com");
    const t = await makeTeam(s, admin);
    await invite(s, admin, t.id, "bob@example.com");
    const inv = (await listTeams(s, bob)).invites[0]!;
    await db.sql`update users set email_verified_at = null where id = ${bob.userId}`;
    expect((await call(s, "POST", `/api/team-invites/${inv.id}/accept`, bob.auth)).status).toBe(404);
    expect(await db.orm.select().from(teamInvites)).toHaveLength(1);
  });

  it("accepting into a full team answers 400 limit", async () => {
    const s = setup(db);
    const admin = await newUser(s, "admin@example.com");
    const bob = await newUser(s, "bob@example.com");
    const t = await makeTeam(s, admin);
    await invite(s, admin, t.id, "bob@example.com");
    const inv = (await listTeams(s, bob)).invites[0]!;
    const { users } = await import("../src/db/schema.js");
    for (let i = 0; i < MAX_TEAM_MEMBERS - 1; i++) {
      const id = v7();
      await db.orm.insert(users).values({
        id,
        email: `f${id}@example.com`,
        kdfParams: FAST,
        kdfSalt: "x",
        authHash: "x",
        wrappedAccountKey: "x",
        wrappedAccountKeyRecovery: "x",
        recoveryAuthHash: "x",
      } as never);
      await db.orm.insert(teamMembers).values({ teamId: t.id, userId: id, role: "member", status: "accepted" });
    }
    const res = await call(s, "POST", `/api/team-invites/${inv.id}/accept`, bob.auth);
    expect(res.status).toBe(400);
    expect(await code(res)).toBe("limit");
  });

  it("a current plain member gets 404 on the team audit", async () => {
    const s = setup(db);
    const admin = await newUser(s, "admin@example.com");
    const t = await makeTeam(s, admin);
    const bob = await fullMember(s, admin, t, "bob@example.com");
    expect((await call(s, "GET", `/api/teams/${t.id}/audit`, bob.auth)).status).toBe(404);
  });
});

describe("fifth review: removals, leaving and invites", () => {
  it("a removal is listed with the removed user's id, so a client can tell it from one the server made up", async () => {
    const s = setup(db);
    const admin = await newUser(s, "admin@example.com");
    const t = await makeTeam(s, admin);
    const bob = await fullMember(s, admin, t, "bob@example.com");
    expect((await call(s, "DELETE", `/api/teams/${t.id}/members/${bob.userId}`, admin.auth)).status).toBe(204);
    const view = (await (await call(s, "GET", `/api/teams/${t.id}/members`, admin.auth)).json()) as {
      pendingRemovals: { email: string; userId?: string }[];
    };
    expect(view.pendingRemovals).toMatchObject([{ email: "bob@example.com", userId: bob.userId }]);
  });

  it("a member whose access is stopped for a removal can't leave instead: the removal finishes as one", async () => {
    const s = setup(db);
    const admin = await newUser(s, "admin@example.com");
    const t = await makeTeam(s, admin);
    const bob = await fullMember(s, admin, t, "bob@example.com");
    expect((await call(s, "POST", `/api/teams/${t.id}/members/${bob.userId}/suspend`, admin.auth)).status).toBe(204);
    expect((await call(s, "DELETE", `/api/teams/${t.id}/members/${bob.userId}`, bob.auth)).status).toBe(404);
    expect(await db.sql`select 1 from team_members where team_id = ${t.id} and user_id = ${bob.userId}`).toHaveLength(1);
  });

  it("a leave that waits on the team while an admin stops the member's access doesn't go through (security review 2026-12-21, finding 11)", async () => {
    const s = setup(db);
    const admin = await newUser(s, "admin@example.com");
    const t = await makeTeam(s, admin);
    const bob = await fullMember(s, admin, t, "bob@example.com");
    // The admin's suspend holds the team row; bob's leave reads his membership and then waits for that row.
    let release!: () => void;
    let isLocked!: () => void;
    const locked = new Promise<void>((r) => (isLocked = r));
    const suspend = db.sql.begin(async (sql) => {
      await sql`select 1 from teams where id = ${t.id} for update`;
      isLocked();
      await new Promise<void>((r) => (release = r));
      await sql`update team_members set suspended_at = now() where team_id = ${t.id} and user_id = ${bob.userId}`;
    });
    await locked;
    const leave = call(s, "DELETE", `/api/teams/${t.id}/members/${bob.userId}`, bob.auth);
    await new Promise((r) => setTimeout(r, 500));
    release();
    await suspend;
    expect((await leave).status).toBe(404);
    expect(await db.sql`select 1 from team_members where team_id = ${t.id} and user_id = ${bob.userId}`).toHaveLength(1);
    expect(await db.sql`select 1 from audit_log where team_id = ${t.id} and event = 'team_left'`).toHaveLength(0);
  });

  it("a suspended member who deletes their account is logged as removed, not as having left (seventh review)", async () => {
    const s = setup(db);
    const admin = await newUser(s, "admin@example.com");
    const t = await makeTeam(s, admin);
    const bob = await fullMember(s, admin, t, "bob@example.com");
    expect((await call(s, "POST", `/api/teams/${t.id}/members/${bob.userId}/suspend`, admin.auth)).status).toBe(204);
    expect((await call(s, "DELETE", "/api/account", bob.auth, { authKey: bob.authKey })).status).toBe(204);
    expect(await db.sql`select 1 from audit_log where team_id = ${t.id} and event = 'team_left'`).toHaveLength(0);
    expect(await db.sql`select 1 from audit_log where team_id = ${t.id} and event = 'team_removed'`).toHaveLength(1);
    // Still named in the team's log (eighth review).
    expect((await audit(s, admin, t.id)).find((e) => e.event === "team_removed")?.actorEmail).toBe("bob@example.com");
  });

  it("a full address drops the oldest invite of whoever holds the most there, so filling it blocks nobody else", async () => {
    const s = setup(db);
    const admin = await newUser(s, "admin@example.com");
    const spammer = await newUser(s, "spam@example.com");
    const t = await makeTeam(s, admin);
    const target = "target@example.com";
    const others = Array.from({ length: MAX_INVITES_PER_ADDRESS }, () => v7());
    for (const id of others) await db.orm.insert(teams).values({ id });
    const future = new Date(s.now.t + 86_400_000);
    for (const [i, id] of others.entries()) {
      await db.orm.insert(teamInvites).values({ teamId: id, email: target, expiresAt: future, invitedBy: spammer.userId, createdAt: new Date(s.now.t + i) });
    }
    expect((await invite(s, admin, t.id, target)).status).toBe(204);
    const left = await db.sql`select team_id from team_invites where email = ${target}`;
    expect(left).toHaveLength(MAX_INVITES_PER_ADDRESS);
    expect(left.map((r) => r.team_id)).toContain(t.id);
    expect(left.map((r) => r.team_id)).not.toContain(others[0]);
  });

  it("refreshing an invite to a full address drops nobody's; the sender's own invite there counts towards the most (seventh review)", async () => {
    const s = setup(db);
    const admin = await newUser(s, "admin@example.com");
    const spammer = await newUser(s, "spam@example.com");
    const victim = await newUser(s, "victim@example.com");
    const t = await makeTeam(s, spammer);
    const target = "target@example.com";
    const future = new Date(s.now.t + 86_400_000);
    // The spammer's own team already has an invite there; 4 more of theirs elsewhere, the rest a victim's.
    await db.orm.insert(teamInvites).values({ teamId: t.id, email: target, expiresAt: future, invitedBy: spammer.userId, createdAt: new Date(s.now.t) });
    for (let i = 0; i < MAX_INVITES_PER_ADDRESS - 1; i++) {
      const id = v7();
      await db.orm.insert(teams).values({ id });
      const by = i < 4 ? spammer.userId : victim.userId;
      await db.orm.insert(teamInvites).values({ teamId: id, email: target, expiresAt: future, invitedBy: by, createdAt: new Date(s.now.t + 1 + i) });
    }
    expect((await invite(s, spammer, t.id, target)).status).toBe(204);
    expect(await db.sql`select 1 from team_invites where email = ${target}`).toHaveLength(MAX_INVITES_PER_ADDRESS);
    expect(await db.sql`select 1 from team_invites where email = ${target} and invited_by = ${victim.userId}`).toHaveLength(MAX_INVITES_PER_ADDRESS - 5);
    void admin;
  });

  it("an address full of one-invite senders: an older account replaces the newest sender's invite, a newer one is refused (eighth and ninth review)", async () => {
    const many = { limit: 10_000, windowMs: 60_000 };
    const s = setup(db, { rateLimits: { register: many, login: many, prelogin: many } });
    const admin = await newUser(s, "admin@example.com");
    const t = await makeTeam(s, admin);
    const target = "target@example.com";
    const future = new Date(s.now.t + 86_400_000);
    const senders: string[] = [];
    for (let i = 0; i < MAX_INVITES_PER_ADDRESS; i++) {
      // Each account a little newer than the one before.
      s.now.t += 1_000;
      const sender = await newUser(s, `sender${i}@example.com`);
      const id = v7();
      senders.push(id);
      await db.orm.insert(teams).values({ id });
      await db.orm.insert(teamInvites).values({ teamId: id, email: target, expiresAt: future, invitedBy: sender.userId, createdAt: new Date(s.now.t + i) });
    }
    // Newer than every sender there: refused, nothing dropped.
    s.now.t += 1_000;
    const late = await newUser(s, "late@example.com");
    const lateTeam = await makeTeam(s, late);
    const r = await invite(s, late, lateTeam.id, target);
    expect(r.status).toBe(400);
    expect(await code(r)).toBe("limit");
    const left = await db.sql`select team_id from team_invites where email = ${target}`;
    expect(left.map((x) => x.team_id).sort()).toEqual([...senders].sort());
    // The admin's account is older than every sender: the newest sender's invite makes room.
    expect((await invite(s, admin, t.id, target)).status).toBe(204);
    const now = (await db.sql`select team_id from team_invites where email = ${target}`).map((x) => x.team_id);
    expect(now).toHaveLength(MAX_INVITES_PER_ADDRESS);
    expect(now).toContain(t.id);
    expect(now).not.toContain(senders[senders.length - 1]);
  });

  it("an invite dropped for room is logged in its team", async () => {
    const s = setup(db);
    const admin = await newUser(s, "admin@example.com");
    const spammer = await newUser(s, "spam@example.com");
    const t = await makeTeam(s, admin);
    const target = "target@example.com";
    const others = Array.from({ length: MAX_INVITES_PER_ADDRESS }, () => v7());
    for (const id of others) await db.orm.insert(teams).values({ id });
    const future = new Date(s.now.t + 86_400_000);
    for (const [i, id] of others.entries()) {
      await db.orm.insert(teamInvites).values({ teamId: id, email: target, expiresAt: future, invitedBy: spammer.userId, createdAt: new Date(s.now.t + i) });
    }
    expect((await invite(s, admin, t.id, target)).status).toBe(204);
    const rows = await db.sql`select user_id, actor_email, detail from audit_log where event = 'team_invite_dropped' and team_id = ${others[0]!}`;
    expect(rows).toHaveLength(1);
    // The server did it (tenth review): not logged as that invite's own sender, nor as the admin who made room.
    expect(rows[0]!.user_id).toBeNull();
    expect(rows[0]!.actor_email).toBeNull();
    expect(rows[0]!.detail).toContain("dropped automatically");
  });

  it("invites dropped with their sender's admin role are logged as the admin who acted, with the request (security review)", async () => {
    const s = setup(db);
    const admin = await newUser(s, "admin@example.com");
    const t = await makeTeam(s, admin);
    const bob = await fullMember(s, admin, t, "bob@example.com");
    const carol = await fullMember(s, admin, t, "carol@example.com");
    expect((await call(s, "PATCH", `/api/teams/${t.id}/members/${bob.userId}`, admin.auth, { role: "admin" })).status).toBe(204);
    expect((await call(s, "PATCH", `/api/teams/${t.id}/members/${carol.userId}`, admin.auth, { role: "admin" })).status).toBe(204);
    expect((await invite(s, bob, t.id, "x1@example.com")).status).toBe(204);
    expect((await invite(s, carol, t.id, "x2@example.com")).status).toBe(204);
    // Demoted by admin, and removed by admin: either way the admin did it.
    expect((await call(s, "PATCH", `/api/teams/${t.id}/members/${bob.userId}`, admin.auth, { role: "member" })).status).toBe(204);
    expect((await call(s, "DELETE", `/api/teams/${t.id}/members/${carol.userId}`, admin.auth)).status).toBe(204);
    const rows = await db.sql`select user_id, ip_hash, user_agent, target_user_id, detail from audit_log where event = 'team_invite_dropped' and team_id = ${t.id} order by detail`;
    expect(rows).toHaveLength(2);
    for (const [r, sender] of [[rows[0]!, bob], [rows[1]!, carol]] as const) {
      expect(r.user_id).toBe(admin.userId);
      expect(r.ip_hash).toEqual(expect.any(String));
      expect(r.user_agent).toBe("vitest-agent");
      expect(r.target_user_id).toBe(sender.userId);
    }
  });

  it("renaming a team and confirming members are limited per account (tenth review)", async () => {
    const s = setup(db, { rateLimits: { teamChange: { limit: 2, windowMs: 3_600_000 } } });
    const admin = await newUser(s, "admin@example.com");
    const t = await makeTeam(s, admin);
    const rename = async () =>
      call(s, "PATCH", `/api/teams/${t.id}`, admin.auth, { nameEnc: await encryptTeamName(t.key, t.ref, "Renamed"), keyVersion: 1 });
    expect((await rename()).status).toBe(200);
    expect((await rename()).status).toBe(200);
    expect((await rename()).status).toBe(429);
    // Its own budget per route: confirms are counted apart from renames, and refused past it too.
    const bob = await newUser(s, "bob@example.com");
    await join(s, admin, t.id, bob, "bob@example.com");
    await confirm(s, admin, t, bob);
    const carol = await newUser(s, "carol@example.com");
    await join(s, admin, t.id, carol, "carol@example.com");
    await confirm(s, admin, t, carol);
    const dan = await newUser(s, "dan@example.com");
    await join(s, admin, t.id, dan, "dan@example.com");
    const pk = (await (await call(s, "GET", `/api/teams/${t.id}/members/${dan.userId}/public-key`, admin.auth)).json()) as { publicKey: string };
    const res = await call(s, "POST", `/api/teams/${t.id}/members/${dan.userId}/confirm`, admin.auth, await confirmBody(s, admin, t, dan.userId, fromB64url(pk.publicKey)));
    expect(res.status).toBe(429);
  });

  describe("re-confirm", () => {
    type T = Awaited<ReturnType<typeof makeTeam>>;
    const reconfirmPath = (t: T, u: U) => `/api/teams/${t.id}/members/${u.userId}/reconfirm`;
    const reconfirmBody = async (t: T, seq: number) => ({
      rosterSeq: seq,
      keyVersion: t.ref.keyVersion,
      rosterEnc: await encryptTeamRoster(t.key, t.ref, { members: [{ userId: `seq-${seq}`, publicKey: "x" }] }),
    });
    const memberRow = async (t: T, u: U) =>
      (await db.orm.select().from(teamMembers).where(eq(teamMembers.userId, u.userId)).then((r) => r.filter((m) => m.teamId === t.id)))[0]!;

    it("an admin's re-confirm appends the list and is audited; the member's key and role are unchanged", async () => {
      const s = setup(db);
      const admin = await newUser(s, "admin@example.com");
      const t = await makeTeam(s, admin);
      const bob = await fullMember(s, admin, t, "bob@example.com");
      expect((await call(s, "PATCH", `/api/teams/${t.id}/members/${bob.userId}`, admin.auth, { role: "admin" })).status).toBe(204);
      const before = await memberRow(t, bob);
      const head = (await db.sql`select roster_seq as seq from teams where id = ${t.id}`)[0]!.seq as number | null;
      const seq = (head ?? 0) + 1;

      const body = await reconfirmBody(t, seq);
      expect((await call(s, "POST", reconfirmPath(t, bob), admin.auth, body)).status).toBe(204);

      const after = await memberRow(t, bob);
      expect(after.wrappedTeamKey).toBe(before.wrappedTeamKey);
      expect(after.role).toBe("admin");
      expect(after.keyVersion).toBe(before.keyVersion);
      const rows = await db.sql`select roster_enc, appended_by from team_rosters where team_id = ${t.id} and seq = ${seq}`;
      expect(rows).toHaveLength(1);
      expect(rows[0]!.roster_enc).toBe(body.rosterEnc);
      expect(rows[0]!.appended_by).toBe(admin.userId);
      const ev = await db.sql`select event, target_user_id from audit_log where team_id = ${t.id} and event = 'team_reconfirmed'`;
      expect(ev).toHaveLength(1);
      expect(ev[0]!.target_user_id).toBe(bob.userId);
    });

    it("refused for a non-admin (404, like every admin route), an unconfirmed or suspended target (404), oneself (400), a stale seq (409)", async () => {
      const s = setup(db);
      const admin = await newUser(s, "admin@example.com");
      const t = await makeTeam(s, admin);
      const bob = await fullMember(s, admin, t, "bob@example.com");
      const carol = await newUser(s, "carol@example.com");
      await join(s, admin, t.id, carol, "carol@example.com");
      const dan = await fullMember(s, admin, t, "dan@example.com");
      await db.sql`update team_members set suspended_at = now() where team_id = ${t.id} and user_id = ${dan.userId}`;
      const body = await reconfirmBody(t, 1);

      expect((await call(s, "POST", reconfirmPath(t, admin), bob.auth, body)).status).toBe(404);
      expect((await call(s, "POST", reconfirmPath(t, carol), admin.auth, body)).status).toBe(404);
      expect((await call(s, "POST", reconfirmPath(t, dan), admin.auth, body)).status).toBe(404);
      const self = await call(s, "POST", reconfirmPath(t, admin), admin.auth, body);
      expect(self.status).toBe(400);
      expect(await code(self)).toBe("validation");
      // The chain's head is at most 1 here, so seq 9 is a gap and a stale one alike.
      expect((await call(s, "POST", reconfirmPath(t, bob), admin.auth, await reconfirmBody(t, 9))).status).toBe(409);
      // Nothing of the refused requests was kept.
      expect(await db.sql`select 1 from team_rosters where team_id = ${t.id} and seq = 9`).toHaveLength(0);
      expect((await call(s, "POST", reconfirmPath(t, bob), admin.auth, { ...body, keyVersion: 2 })).status).toBe(409);
    });

    it("limited like confirms: the teamChange bucket is shared", async () => {
      const s = setup(db, { rateLimits: { teamChange: { limit: 2, windowMs: 3_600_000 } } });
      const admin = await newUser(s, "admin@example.com");
      const t = await makeTeam(s, admin);
      const bob = await fullMember(s, admin, t, "bob@example.com");
      const carol = await newUser(s, "carol@example.com");
      await join(s, admin, t.id, carol, "carol@example.com");
      // One confirm (above) and one re-confirm use up the budget of two; the next confirm is refused.
      expect((await call(s, "POST", reconfirmPath(t, bob), admin.auth, await reconfirmBody(t, 1))).status).toBe(204);
      const pk = (await (await call(s, "GET", `/api/teams/${t.id}/members/${carol.userId}/public-key`, admin.auth)).json()) as { publicKey: string };
      const res = await call(s, "POST", `/api/teams/${t.id}/members/${carol.userId}/confirm`, admin.auth, await confirmBody(s, admin, t, carol.userId, fromB64url(pk.publicKey)));
      expect(res.status).toBe(429);
      expect((await call(s, "POST", reconfirmPath(t, bob), admin.auth, await reconfirmBody(t, 2))).status).toBe(429);
    });
  });

  it("old team rows lose invitees' addresses, network and browser; a gone team's at once (tenth review)", async () => {
    const s = setup(db);
    const admin = await newUser(s, "admin@example.com");
    const t = await makeTeam(s, admin);
    const bob = await fullMember(s, admin, t, "bob@example.com");
    expect((await call(s, "PATCH", `/api/teams/${t.id}/members/${bob.userId}`, admin.auth, { role: "admin" })).status).toBe(204);
    await invite(s, admin, t.id, "never@example.com");
    const gone = await makeTeam(s, admin);
    await invite(s, admin, gone.id, "other@example.com");
    expect((await call(s, "DELETE", `/api/teams/${gone.id}`, admin.auth, { authKey: admin.authKey })).status).toBe(204);
    const row = (teamId: string, event: string) => db.sql`select detail, ip_hash, user_agent from audit_log where team_id = ${teamId} and event = ${event}`;

    await purgeAudit(db, new Date(Date.now() + 86_400_000));
    // Still within DELETED_EMAIL_DAYS: the live team's rows are whole.
    expect((await row(t.id, "team_invited")).map((r) => r.detail)).toContain("never@example.com");
    expect((await row(t.id, "team_invited")).every((r) => r.ip_hash !== null && r.user_agent !== null)).toBe(true);
    // The deleted team's: nothing left that names or traces anyone.
    const goneRows = await db.sql`select detail, ip_hash, user_agent, event from audit_log where team_id = ${gone.id}`;
    expect(goneRows.length).toBeGreaterThan(0);
    expect(goneRows.filter((r) => String(r.event).startsWith("team_invite")).every((r) => r.detail === null)).toBe(true);
    expect(goneRows.every((r) => r.ip_hash === null && r.user_agent === null)).toBe(true);

    await purgeAudit(db, new Date(Date.now() + (DELETED_EMAIL_DAYS + 1) * 86_400_000));
    expect((await row(t.id, "team_invited")).every((r) => r.detail === null && r.ip_hash === null && r.user_agent === null)).toBe(true);
    // Other details (a role) and who did it stay.
    expect((await row(t.id, "team_role_changed")).map((r) => r.detail)).toEqual(["admin"]);
    expect((await audit(s, admin, t.id)).some((e) => e.actorEmail === "admin@example.com")).toBe(true);
  });

  it("one account holds at most MAX_INVITES_PER_SENDER_TO_ADDRESS open invites to one address", async () => {
    const s = setup(db);
    const admin = await newUser(s, "admin@example.com");
    const t = await makeTeam(s, admin);
    const target = "target@example.com";
    const future = new Date(s.now.t + 86_400_000);
    for (let i = 0; i < MAX_INVITES_PER_SENDER_TO_ADDRESS; i++) {
      const id = v7();
      await db.orm.insert(teams).values({ id });
      await db.orm.insert(teamInvites).values({ teamId: id, email: target, expiresAt: future, invitedBy: admin.userId });
    }
    const r = await invite(s, admin, t.id, target);
    expect(r.status).toBe(400);
    expect(await code(r)).toBe("limit");
    // Expired ones don't count.
    await db.sql`update team_invites set expires_at = ${new Date(s.now.t - 1).toISOString()}::timestamptz where email = ${target}`;
    expect((await invite(s, admin, t.id, target)).status).toBe(204);
  });
});

describe("team audit details and stale invites", () => {
  type Ev = { event: string; actorEmail: string | null; targetEmail?: string | null; detail?: string | null };
  const events = async (s: Setup, u: U, teamId: string) =>
    ((await (await call(s, "GET", `/api/teams/${teamId}/audit`, u.auth)).json()) as { events: Ev[] }).events;

  it("names the member an event is about, the new role, and records withdrawn, declined and notes events", async () => {
    const s = setup(db);
    const admin = await newUser(s, "admin@example.com");
    const t = await makeTeam(s, admin);
    const bob = await fullMember(s, admin, t, "bob@example.com");
    await call(s, "PATCH", `/api/teams/${t.id}/members/${bob.userId}`, admin.auth, { role: "admin" });
    const carol = await fullMember(s, admin, t, "carol@example.com");
    await call(s, "DELETE", `/api/teams/${t.id}/members/${carol.userId}`, admin.auth);

    await invite(s, admin, t.id, "dave@example.com");
    const [inv] = await db.orm.select({ id: teamInvites.id }).from(teamInvites).where(eq(teamInvites.teamId, t.id));
    expect((await call(s, "DELETE", `/api/teams/${t.id}/invites/${inv!.id}`, admin.auth)).status).toBe(204);
    const erin = await newUser(s, "erin@example.com");
    await invite(s, admin, t.id, "erin@example.com");
    const einv = (await listTeams(s, erin)).invites[0]!;
    expect((await call(s, "DELETE", `/api/team-invites/${einv.id}`, erin.auth)).status).toBe(204);
    const notesEnc = await encryptTeamNotes(t.key, t.ref, { removals: [] });
    expect((await call(s, "PUT", `/api/teams/${t.id}/notes`, admin.auth, { notesEnc, keyVersion: 1 })).status).toBe(204);

    const ev = await events(s, admin, t.id);
    const one = (e: string) => ev.find((x) => x.event === e)!;
    expect(one("team_role_changed")).toMatchObject({ targetEmail: "bob@example.com", detail: "admin" });
    expect(one("team_removed")).toMatchObject({ targetEmail: "carol@example.com" });
    expect(ev.filter((x) => x.event === "team_confirmed").map((x) => x.targetEmail).sort()).toEqual(["bob@example.com", "carol@example.com"]);
    expect(one("team_invite_revoked")).toMatchObject({ actorEmail: "admin@example.com", detail: "dave@example.com" });
    expect(one("team_invite_declined")).toMatchObject({ actorEmail: "erin@example.com" });
    expect(one("team_notes_changed")).toMatchObject({ actorEmail: "admin@example.com" });
  });

  it("a team id a deleted team's log still names cannot be taken again", async () => {
    const s = setup(db);
    const admin = await newUser(s, "admin@example.com");
    const old = await makeTeam(s, admin);
    // The team goes; its audit rows stay.
    await db.orm.delete(teams).where(eq(teams.id, old.id));
    const key = createTeamKey();
    const ref = { teamId: old.id, keyVersion: 1 };
    const res = await call(s, "POST", "/api/teams", admin.auth, {
      id: old.id,
      nameEnc: await encryptTeamName(key, ref, "Squatter"),
      wrappedTeamKey: await sealTeamKey(key, admin.keys.publicKey, ref, admin.userId),
      rosterEnc: await encryptTeamRoster(key, ref, { members: [{ userId: admin.userId, publicKey: toB64url(admin.keys.publicKey) }] }),
    });
    expect(res.status).toBe(409);
    expect(await code(res)).toBe("conflict");
  });

  it("open invites an admin sent go when they are made a member, removed, or leave", async () => {
    const s = setup(db);
    const admin = await newUser(s, "admin@example.com");
    const t = await makeTeam(s, admin);
    const openBy = async (u: U) =>
      (await db.orm.select({ id: teamInvites.id }).from(teamInvites).where(eq(teamInvites.invitedBy, u.userId))).length;

    const bob = await fullMember(s, admin, t, "bob@example.com");
    await call(s, "PATCH", `/api/teams/${t.id}/members/${bob.userId}`, admin.auth, { role: "admin" });
    expect((await invite(s, bob, t.id, "x1@example.com")).status).toBe(204);
    expect(await openBy(bob)).toBe(1);
    expect((await call(s, "PATCH", `/api/teams/${t.id}/members/${bob.userId}`, admin.auth, { role: "member" })).status).toBe(204);
    expect(await openBy(bob)).toBe(0);

    await call(s, "PATCH", `/api/teams/${t.id}/members/${bob.userId}`, admin.auth, { role: "admin" });
    expect((await invite(s, bob, t.id, "x2@example.com")).status).toBe(204);
    expect((await call(s, "DELETE", `/api/teams/${t.id}/members/${bob.userId}`, admin.auth)).status).toBe(204);
    expect(await openBy(bob)).toBe(0);

    const carol = await fullMember(s, admin, t, "carol@example.com");
    await call(s, "PATCH", `/api/teams/${t.id}/members/${carol.userId}`, admin.auth, { role: "admin" });
    expect((await invite(s, carol, t.id, "x3@example.com")).status).toBe(204);
    expect((await call(s, "DELETE", `/api/teams/${t.id}/members/${carol.userId}`, carol.auth)).status).toBe(204);
    expect(await openBy(carol)).toBe(0);
    // The remaining admin's own invites stay.
    expect((await invite(s, admin, t.id, "x4@example.com")).status).toBe(204);
    expect(await openBy(admin)).toBe(1);
  });
});
