import { describe, expect, it } from "vitest";
import { createSignKeys, encryptTeamRoster, fromB64url, rotateTeam, sealTeamKey, signEncryptionKey, toB64url } from "@vault/core";
import { setup, type Setup } from "./helpers/auth.js";
import { withTestDb } from "./helpers/db.js";
import { call, confirmBody, join, makeTeam, type Team, type U } from "./helpers/team.js";
import { createAccount, deriveRecoveryAuth } from "@vault/core";
import { FAST, PASSWORD, bearer, loginBody, registerAndVerify } from "./helpers/auth.js";

import { ROSTER_PAGE } from "../src/teams/members.js";

const { db } = withTestDb();
const json = async <T>(r: Response) => (await r.json()) as T;
type Rosters = { rosters: { seq: number; keyVersion: number; rosterEnc: string }[] };

async function user(s: Setup, email: string) {
  const reg = await registerAndVerify(s, email);
  const res = await s.post("/api/auth/login", loginBody(reg.authKey, email));
  const body = (await res.json()) as { accessToken: string; userId: string };
  return { auth: bearer(body.accessToken), userId: body.userId, keys: reg.keys, authKey: reg.authKey, email, accountKey: reg.acct.secrets.accountKey };
}
async function putSignKey(s: Setup, u: Awaited<ReturnType<typeof user>>) {
  const { keys, upload } = await createSignKeys(u.accountKey);
  const r = await call(s, "PUT", "/api/account/sign-key", u.auth, { ...upload, keySig: signEncryptionKey(keys, u.userId, u.keys.publicKey) });
  expect(r.status).toBe(204);
  return upload.signPublicKey;
}
const roster = (t: Team, seq: number) => encryptTeamRoster(t.key, t.ref, { members: [{ userId: `seq-${seq}`, publicKey: "x" }] });
const rosters = (s: Setup, u: U, t: Team, since: number | string) => call(s, "GET", `/api/teams/${t.id}/rosters?since=${since}`, u.auth);
const dto = async (s: Setup, u: U, t: Team) =>
  (await json<{ teams: { id: string; rosterSeq?: number | null }[] }>(await call(s, "GET", "/api/teams", u.auth))).teams.find((x) => x.id === t.id)!;

/** An admin with a signed team (roster seq 1). */
async function signedTeam(s: Setup) {
  const admin = await user(s, "admin@example.com");
  const id = crypto.randomUUID();
  const ref = { teamId: id, keyVersion: 1 };
  const t = await makeTeamSigned(s, admin, id, ref);
  return { admin, t };
}
async function makeTeamSigned(s: Setup, admin: U, id: string, ref: { teamId: string; keyVersion: number }): Promise<Team> {
  const { createTeamKey, encryptTeamName } = await import("@vault/core");
  const key = createTeamKey();
  const t: Team = { id, key, ref };
  const res = await call(s, "POST", "/api/teams", admin.auth, {
    id,
    nameEnc: await encryptTeamName(key, ref, "Team"),
    wrappedTeamKey: await sealTeamKey(key, admin.keys.publicKey, ref, admin.userId),
    rosterEnc: await roster(t, 1),
    rosterSeq: 1,
  });
  expect(res.status).toBe(201);
  return t;
}
async function accepted(s: Setup, admin: U, t: Team, email: string) {
  const u = await user(s, email);
  await join(s, admin, t.id, u, email);
  return u;
}
async function signedConfirm(s: Setup, admin: U, t: Team, u: U, seq: number) {
  const pk = await call(s, "GET", `/api/teams/${t.id}/members/${u.userId}/public-key`, admin.auth);
  const { publicKey } = await json<{ publicKey: string }>(pk);
  const b = await confirmBody(s, admin, t, u.userId, fromB64url(publicKey));
  return call(s, "POST", `/api/teams/${t.id}/members/${u.userId}/confirm`, admin.auth, { ...b, rosterEnc: await roster(t, seq), rosterSeq: seq });
}

describe("signed member list chain", () => {
  it("is handed out a page at a time; role changes are limited per account", async () => {
    const s = setup(db, { rateLimits: { roleChange: { limit: 2, windowMs: 3_600_000 } } });
    const { admin, t } = await signedTeam(s);
    const list = await roster(t, 2);
    await db.sql`insert into team_rosters (team_id, seq, key_version, roster_enc) select ${t.id}::uuid, n, 1, ${list} from generate_series(2, 60) n`;
    type Page = Rosters & { more: boolean };
    const one = await json<Page>(await rosters(s, admin, t, 0));
    expect([one.rosters.length, one.more]).toEqual([ROSTER_PAGE, true]);
    const two = await json<Page>(await rosters(s, admin, t, ROSTER_PAGE));
    expect([two.rosters.map((r) => r.seq).at(-1), two.more]).toEqual([60, false]);
    const patch = () => call(s, "PATCH", `/api/teams/${t.id}/members/${admin.userId}`, admin.auth, { role: "admin" });
    await patch();
    await patch();
    expect((await patch()).status).toBe(429);
  });

  it("create with rosterSeq 1 stores the chain; any other seq is refused", async () => {
    const s = setup(db);
    const { admin, t } = await signedTeam(s);
    expect((await dto(s, admin, t)).rosterSeq).toBe(1);
    const got = await json<Rosters>(await rosters(s, admin, t, 0));
    expect(got.rosters.map((r) => [r.seq, r.keyVersion])).toEqual([[1, 1]]);

    const id = crypto.randomUUID();
    const ref = { teamId: id, keyVersion: 1 };
    const key = t.key;
    const bad = await call(s, "POST", "/api/teams", admin.auth, {
      id,
      nameEnc: (await (await import("@vault/core")).encryptTeamName(key, ref, "T")),
      wrappedTeamKey: await sealTeamKey(key, admin.keys.publicKey, ref, admin.userId),
      rosterEnc: await roster({ id, key, ref }, 2),
      rosterSeq: 2,
    });
    expect(bad.status).toBe(409);
    // An unsigned team has no seq.
    const plain = await makeTeam(s, admin);
    expect((await dto(s, admin, plain)).rosterSeq ?? null).toBeNull();
  });

  it("confirm: seq must be exactly the next one; a skipped seq changes nothing", async () => {
    const s = setup(db);
    const { admin, t } = await signedTeam(s);
    const bob = await accepted(s, admin, t, "bob@example.com");
    expect((await signedConfirm(s, admin, t, bob, 3)).status).toBe(409);
    expect((await dto(s, admin, t)).rosterSeq).toBe(1);
    const [m] = await db.sql`select status from team_members where user_id = ${bob.userId}`;
    expect(m!.status).toBe("accepted");
    expect((await signedConfirm(s, admin, t, bob, 2)).status).toBe(204);
    expect((await dto(s, admin, t)).rosterSeq).toBe(2);
    const carol = await accepted(s, admin, t, "carol@example.com");
    expect((await signedConfirm(s, admin, t, carol, 2)).status).toBe(409);
  });

  it("two confirms racing for the same seq: one wins, one 409", async () => {
    const s = setup(db);
    const { admin, t } = await signedTeam(s);
    const bob = await accepted(s, admin, t, "bob@example.com");
    const carol = await accepted(s, admin, t, "carol@example.com");
    const rs = await Promise.all([signedConfirm(s, admin, t, bob, 2), signedConfirm(s, admin, t, carol, 2)]);
    expect(rs.map((r) => r.status).sort()).toEqual([204, 409]);
    expect((await dto(s, admin, t)).rosterSeq).toBe(2);
  });

  it("rosters are served since a seq, oldest first, to confirmed members only, and survive rotations", async () => {
    const s = setup(db);
    const { admin, t } = await signedTeam(s);
    const bob = await accepted(s, admin, t, "bob@example.com");
    expect((await rosters(s, bob, t, 0)).status).toBe(404);
    expect((await signedConfirm(s, admin, t, bob, 2)).status).toBe(204);
    const mkRotate = async (from: Team, seq: number, extra: object = {}) => {
      const view = await json<{ members: { userId: string; status: string; publicKey: string | null }[] }>(
        await call(s, "GET", `/api/teams/${t.id}/members`, admin.auth),
      );
      const members = view.members.filter((m) => m.status === "confirmed" && !((extra as { removeUserIds?: string[] }).removeUserIds ?? []).includes(m.userId)).map((m) => ({ userId: m.userId, publicKey: fromB64url(m.publicKey!) }));
      const base = (await json<{ revision: number }>(await call(s, "GET", `/api/teams/${t.id}/sync`, admin.auth))).revision;
      const { teamKey, body } = await rotateTeam({ teamId: t.id, fromVersion: from.ref.keyVersion, fromKey: from.key, name: "Team", notes: { removals: [] }, members, items: [], folders: [] });
      const next: Team = { id: t.id, key: teamKey, ref: { teamId: t.id, keyVersion: body.keyVersion } };
      return { next, body: { ...body, baseRevision: base, rosterEnc: await roster(next, seq), rosterSeq: seq, ...extra } };
    };
    const one = await mkRotate(t, 4);
    expect((await call(s, "POST", `/api/teams/${t.id}/rotate`, admin.auth, one.body)).status).toBe(409);
    const ok = await mkRotate(t, 3);
    expect((await call(s, "POST", `/api/teams/${t.id}/rotate`, admin.auth, ok.body)).status).toBe(200);
    const got = await json<Rosters>(await rosters(s, bob, t, 0));
    expect(got.rosters.map((r) => [r.seq, r.keyVersion])).toEqual([[1, 1], [2, 1], [3, 2]]);
    expect((await json<Rosters>(await rosters(s, bob, t, 2))).rosters.map((r) => r.seq)).toEqual([3]);
    expect((await dto(s, admin, t)).rosterSeq).toBe(3);
    expect((await rosters(s, admin, t, "x")).status).toBe(400);
    expect((await rosters(s, admin, t, -1)).status).toBe(400);
    const out = await user(s, "out@example.com");
    expect((await rosters(s, out, t, 0)).status).toBe(404);
  });

  it("role change with a list applies both; a stale seq applies neither; seq without list is 400", async () => {
    const s = setup(db);
    const { admin, t } = await signedTeam(s);
    const bob = await accepted(s, admin, t, "bob@example.com");
    expect((await signedConfirm(s, admin, t, bob, 2)).status).toBe(204);
    const patch = (body: unknown) => call(s, "PATCH", `/api/teams/${t.id}/members/${bob.userId}`, admin.auth, body);
    expect((await patch({ role: "admin", rosterSeq: 3 })).status).toBe(400);
    // R27: the list's key version goes with it.
    expect((await patch({ role: "admin", rosterSeq: 3, rosterEnc: await roster(t, 3) })).status).toBe(400);
    expect((await patch({ role: "admin", rosterSeq: 5, rosterEnc: await roster(t, 5), keyVersion: 1 })).status).toBe(409);
    const [m1] = await db.sql`select role from team_members where user_id = ${bob.userId}`;
    expect(m1!.role).toBe("member");
    expect((await patch({ role: "admin", rosterSeq: 3, rosterEnc: await roster(t, 3), keyVersion: 1 })).status).toBe(204);
    const [m2] = await db.sql`select role from team_members where user_id = ${bob.userId}`;
    expect(m2!.role).toBe("admin");
    expect((await dto(s, admin, t)).rosterSeq).toBe(3);
    const rs = await json<Rosters>(await rosters(s, admin, t, 2));
    expect(rs.rosters.map((r) => [r.seq, r.keyVersion])).toEqual([[3, 1]]);
  });

  it("a legacy rotation between the draft and the first signed list: the list at the old key version is 409, nothing stored (R27)", async () => {
    const s = setup(db);
    const admin = await user(s, "admin@example.com");
    const t = await makeTeam(s, admin);
    const bob = await accepted(s, admin, t, "bob@example.com");
    expect((await call(s, "POST", `/api/teams/${t.id}/members/${bob.userId}/confirm`, admin.auth, await confirmBody(s, admin, t, bob.userId, bob.keys.publicKey))).status).toBe(204);
    // Another admin's (older) app rotates the still-unsigned team.
    const { teamKey, body } = await rotateTeam({ teamId: t.id, fromVersion: 1, fromKey: t.key, name: "Team", notes: { removals: [] }, members: [{ userId: admin.userId, publicKey: admin.keys.publicKey }, { userId: bob.userId, publicKey: bob.keys.publicKey }], items: [], folders: [] });
    const base = (await json<{ revision: number }>(await call(s, "GET", `/api/teams/${t.id}/sync`, admin.auth))).revision;
    expect((await call(s, "POST", `/api/teams/${t.id}/rotate`, admin.auth, { ...body, baseRevision: base })).status).toBe(200);
    // seq 1 signed under the key version the draft was made at.
    const self = (b: unknown) => call(s, "PATCH", `/api/teams/${t.id}/members/${admin.userId}`, admin.auth, b);
    const stale = await self({ role: "admin", rosterSeq: 1, rosterEnc: await roster(t, 1), keyVersion: 1 });
    expect(stale.status).toBe(409);
    expect((await json<{ code: string }>(stale)).code).toBe("conflict");
    expect((await dto(s, admin, t)).rosterSeq ?? null).toBeNull();
    expect((await json<Rosters>(await rosters(s, admin, t, 0))).rosters).toEqual([]);
    // Built again at the new key version, it goes in, stored at that version.
    const v2: Team = { id: t.id, key: teamKey, ref: { teamId: t.id, keyVersion: 2 } };
    expect((await self({ role: "admin", rosterSeq: 1, rosterEnc: await roster(v2, 1), keyVersion: 2 })).status).toBe(204);
    expect((await json<Rosters>(await rosters(s, admin, t, 0))).rosters.map((r) => [r.seq, r.keyVersion])).toEqual([[1, 2]]);
  });

  it("a signed confirm built before a rotation (old key version) is 409 and stores nothing (R27)", async () => {
    const s = setup(db);
    const { admin, t } = await signedTeam(s);
    const bob = await accepted(s, admin, t, "bob@example.com");
    const confirmAtV1 = async () => {
      const b = await confirmBody(s, admin, t, bob.userId, bob.keys.publicKey);
      return { ...b, rosterEnc: await roster(t, 3), rosterSeq: 3 };
    };
    const late = await confirmAtV1();
    const { teamKey, body } = await rotateTeam({ teamId: t.id, fromVersion: 1, fromKey: t.key, name: "Team", notes: { removals: [] }, members: [{ userId: admin.userId, publicKey: admin.keys.publicKey }], items: [], folders: [] });
    void teamKey;
    const base = (await json<{ revision: number }>(await call(s, "GET", `/api/teams/${t.id}/sync`, admin.auth))).revision;
    const next: Team = { id: t.id, key: teamKey, ref: { teamId: t.id, keyVersion: 2 } };
    expect((await call(s, "POST", `/api/teams/${t.id}/rotate`, admin.auth, { ...body, baseRevision: base, rosterEnc: await roster(next, 2), rosterSeq: 2 })).status).toBe(200);
    const res = await call(s, "POST", `/api/teams/${t.id}/members/${bob.userId}/confirm`, admin.auth, late);
    expect(res.status).toBe(409);
    expect((await dto(s, admin, t)).rosterSeq).toBe(2);
    expect((await json<Rosters>(await rosters(s, admin, t, 0))).rosters.map((r) => [r.seq, r.keyVersion])).toEqual([[1, 1], [2, 2]]);
    const [m] = await db.sql`select status from team_members where user_id = ${bob.userId}`;
    expect(m!.status).toBe("accepted");
  });

  it("rotate with removeUserIds removes and re-keys in one transaction, with audit and mail", async () => {
    const s = setup(db);
    const { admin, t } = await signedTeam(s);
    const bob = await accepted(s, admin, t, "bob@example.com");
    expect((await signedConfirm(s, admin, t, bob, 2)).status).toBe(204);
    const base = async () => (await json<{ revision: number }>(await call(s, "GET", `/api/teams/${t.id}/sync`, admin.auth))).revision;
    const build = async (members: U[], extra: object) => {
      const { teamKey, body } = await rotateTeam({
        teamId: t.id, fromVersion: 1, fromKey: t.key, name: "Team", notes: { removals: [] },
        members: members.map((u) => ({ userId: u.userId, publicKey: u.keys.publicKey })), items: [], folders: [],
      });
      const next: Team = { id: t.id, key: teamKey, ref: { teamId: t.id, keyVersion: 2 } };
      return { ...body, baseRevision: await base(), rosterEnc: await roster(next, 3), rosterSeq: 3, ...extra };
    };
    // Members not covering the remaining set: conflict, bob stays.
    expect((await call(s, "POST", `/api/teams/${t.id}/rotate`, admin.auth, await build([admin, bob], { removeUserIds: [bob.userId] }))).status).toBe(409);
    const [still] = await db.sql`select count(*)::int as n from team_members where user_id = ${bob.userId}`;
    expect(still!.n).toBe(1);
    const r = await call(s, "POST", `/api/teams/${t.id}/rotate`, admin.auth, await build([admin], { removeUserIds: [bob.userId] }));
    expect(r.status).toBe(200);
    const gone = await db.sql`select 1 from team_members where user_id = ${bob.userId}`;
    expect(gone.length).toBe(0);
    expect((await dto(s, admin, t)).rosterSeq).toBe(3);
    expect((await call(s, "GET", `/api/teams/${t.id}/sync`, bob.auth)).status).toBe(404);
    const audit = await db.sql`select user_id from audit_log where team_id = ${t.id} and event = 'team_removed'`;
    expect(audit.length).toBe(1);
    expect(s.mailer.sent.filter((m) => m.to === "bob@example.com").length).toBeGreaterThan(0);
    expect(s.mailer.sent.at(-1)!.to).toBe("bob@example.com");
  });

  it("a rotation may replace the lists at its seq only when every one was appended by a member it removes", async () => {
    const s = setup(db);
    const { admin, t } = await signedTeam(s);
    const bob = await accepted(s, admin, t, "bob@example.com");
    expect((await signedConfirm(s, admin, t, bob, 2)).status).toBe(204);
    const patch = (body: unknown) => call(s, "PATCH", `/api/teams/${t.id}/members/${bob.userId}`, admin.auth, body);
    expect((await patch({ role: "admin", rosterSeq: 3, rosterEnc: await roster(t, 3), keyVersion: 1 })).status).toBe(204);
    // Bob, an admin now, appends list 4 (confirming carol): one nobody else could check.
    const carol = await accepted(s, admin, t, "carol@example.com");
    expect((await signedConfirm(s, bob, t, carol, 4)).status).toBe(204);
    const [row] = await db.sql`select appended_by from team_rosters where team_id = ${t.id} and seq = 4`;
    expect(row!.appended_by).toBe(bob.userId);
    const base = async () => (await json<{ revision: number }>(await call(s, "GET", `/api/teams/${t.id}/sync`, admin.auth))).revision;
    const build = async (members: U[], removeUserIds: string[], seq: number) => {
      const { teamKey, body } = await rotateTeam({
        teamId: t.id, fromVersion: 1, fromKey: t.key, name: "Team", notes: { removals: [] },
        members: members.map((u) => ({ userId: u.userId, publicKey: u.keys.publicKey })), items: [], folders: [],
      });
      const next: Team = { id: t.id, key: teamKey, ref: { teamId: t.id, keyVersion: 2 } };
      return { ...body, baseRevision: await base(), rosterEnc: await roster(next, seq), rosterSeq: seq, removeUserIds };
    };
    const rotate = async (body: object) => call(s, "POST", `/api/teams/${t.id}/rotate`, admin.auth, body);
    // Removing someone else: bob's list stays, so seq 4 is taken.
    expect((await rotate(await build([admin, bob], [carol.userId], 4))).status).toBe(409);
    // The admin's own list (3) is never replaced, even with bob removed.
    expect((await rotate(await build([admin, carol], [bob.userId], 3))).status).toBe(409);
    // Removing bob: his list 4 is replaced.
    expect((await rotate(await build([admin, carol], [bob.userId], 4))).status).toBe(200);
    const rs = await json<Rosters>(await rosters(s, admin, t, 3));
    expect(rs.rosters.map((r) => [r.seq, r.keyVersion])).toEqual([[4, 2]]);
    const [now] = await db.sql`select appended_by from team_rosters where team_id = ${t.id} and seq = 4`;
    expect(now!.appended_by).toBe(admin.userId);
  });

  it("lists by an admin who left may be replaced too, and a removal of someone already gone doesn't stop the rotation", async () => {
    const s = setup(db);
    const { admin, t } = await signedTeam(s);
    const bob = await accepted(s, admin, t, "bob@example.com");
    expect((await signedConfirm(s, admin, t, bob, 2)).status).toBe(204);
    const patch = (body: unknown) => call(s, "PATCH", `/api/teams/${t.id}/members/${bob.userId}`, admin.auth, body);
    expect((await patch({ role: "admin", rosterSeq: 3, rosterEnc: await roster(t, 3), keyVersion: 1 })).status).toBe(204);
    const carol = await accepted(s, admin, t, "carol@example.com");
    expect((await signedConfirm(s, bob, t, carol, 4)).status).toBe(204);
    // Bob leaves after appending list 4: nobody can remove him any more.
    expect((await call(s, "DELETE", `/api/teams/${t.id}/members/${bob.userId}`, bob.auth)).status).toBe(204);
    const base = (await json<{ revision: number }>(await call(s, "GET", `/api/teams/${t.id}/sync`, admin.auth))).revision;
    const { teamKey, body } = await rotateTeam({
      teamId: t.id, fromVersion: 1, fromKey: t.key, name: "Team", notes: { removals: [] },
      members: [admin, carol].map((u) => ({ userId: u.userId, publicKey: u.keys.publicKey })), items: [], folders: [],
    });
    const next: Team = { id: t.id, key: teamKey, ref: { teamId: t.id, keyVersion: 2 } };
    const r = await call(s, "POST", `/api/teams/${t.id}/rotate`, admin.auth, {
      ...body, baseRevision: base, rosterEnc: await roster(next, 4), rosterSeq: 4, removeUserIds: [bob.userId],
    });
    expect(r.status).toBe(200);
    const [now] = await db.sql`select appended_by from team_rosters where team_id = ${t.id} and seq = 4`;
    expect(now!.appended_by).toBe(admin.userId);
  });

  it("rotate that removes the caller is refused up front with 400", async () => {
    const s = setup(db);
    const { admin, t } = await signedTeam(s);
    const bob = await accepted(s, admin, t, "bob@example.com");
    expect((await signedConfirm(s, admin, t, bob, 2)).status).toBe(204);
    const { body } = await rotateTeam({ teamId: t.id, fromVersion: 1, fromKey: t.key, name: "Team", notes: { removals: [] }, members: [{ userId: bob.userId, publicKey: bob.keys.publicKey }], items: [], folders: [] });
    const base = (await json<{ revision: number }>(await call(s, "GET", `/api/teams/${t.id}/sync`, admin.auth))).revision;
    const r = await call(s, "POST", `/api/teams/${t.id}/rotate`, admin.auth, { ...body, baseRevision: base, removeUserIds: [admin.userId] });
    expect(r.status).toBe(400);
    expect((await json<{ code: string }>(r)).code).toBe("validation");
    const [n] = await db.sql`select count(*)::int as n from team_members where team_id = ${t.id}`;
    expect(n!.n).toBe(2);
  });

  it("DELETE on a signed team (flag on): an invited or accepted member is a plain removal (204); a confirmed one is 426", async () => {
    const s = setup(db);
    const { admin, t } = await signedTeam(s);
    const bob = await accepted(s, admin, t, "bob@example.com");
    const carol = await accepted(s, admin, t, "carol@example.com");
    s.config.requireSignedRosters = true;
    expect((await signedConfirm(s, admin, t, bob, 2)).status).toBe(204);
    // Not in any signed list: removing them changes no list.
    expect((await call(s, "DELETE", `/api/teams/${t.id}/members/${carol.userId}`, admin.auth)).status).toBe(204);
    const refused = await call(s, "DELETE", `/api/teams/${t.id}/members/${bob.userId}`, admin.auth);
    expect(refused.status).toBe(426);
    expect((await json<{ code: string }>(refused)).code).toBe("upgrade_required");
    const rows = await db.sql`select user_id, status from team_members where team_id = ${t.id} order by status`;
    expect(rows.map((r) => r.user_id)).not.toContain(carol.userId);
    expect(rows.find((r) => r.user_id === bob.userId)?.status).toBe("confirmed");
  });

  it("426 only when the flag is on, the team has a signed list and the request is unsigned; create never", async () => {
    const s = setup(db);
    const { admin, t } = await signedTeam(s);
    const bob = await accepted(s, admin, t, "bob@example.com");
    const carol = await accepted(s, admin, t, "carol@example.com");
    const unsignedConfirm = async (u: U) =>
      call(s, "POST", `/api/teams/${t.id}/members/${u.userId}/confirm`, admin.auth,
        await confirmBody(s, admin, t, u.userId, u.keys.publicKey));
    const plain = await makeTeam(s, admin);
    const dan = await accepted(s, admin, plain, "dan@example.com");
    s.config.requireSignedRosters = true;
    const refused = await unsignedConfirm(bob);
    expect(refused.status).toBe(426);
    expect((await json<{ code: string }>(refused)).code).toBe("upgrade_required");
    expect((await signedConfirm(s, admin, t, bob, 2)).status).toBe(204);
    expect((await call(s, "PATCH", `/api/teams/${t.id}/members/${bob.userId}`, admin.auth, { role: "admin" })).status).toBe(426);
    // Removing a confirmed member (one in the signed list) goes through rotate.
    expect((await call(s, "DELETE", `/api/teams/${t.id}/members/${bob.userId}`, admin.auth)).status).toBe(426);
    // Leaving is never refused.
    expect((await call(s, "DELETE", `/api/teams/${t.id}/members/${carol.userId}`, carol.auth)).status).toBe(204);
    // Rotate without a seq.
    const { teamKey, body } = await rotateTeam({ teamId: t.id, fromVersion: 1, fromKey: t.key, name: "Team", notes: { removals: [] }, members: [{ userId: admin.userId, publicKey: admin.keys.publicKey }, { userId: bob.userId, publicKey: bob.keys.publicKey }], items: [], folders: [] });
    void teamKey;
    const base = (await json<{ revision: number }>(await call(s, "GET", `/api/teams/${t.id}/sync`, admin.auth))).revision;
    expect((await call(s, "POST", `/api/teams/${t.id}/rotate`, admin.auth, { ...body, baseRevision: base })).status).toBe(426);
    // An unsigned create is allowed (R40a): the new team has no signed list, like any team before an admin signs
    // one (an app of the release before signing can still make a team; it never had a list to downgrade).
    const id = crypto.randomUUID();
    const ref = { teamId: id, keyVersion: 1 };
    const noSeq = await call(s, "POST", "/api/teams", admin.auth, {
      id, nameEnc: await (await import("@vault/core")).encryptTeamName(t.key, ref, "T"),
      wrappedTeamKey: await sealTeamKey(t.key, admin.keys.publicKey, ref, admin.userId),
      rosterEnc: await roster({ id, key: t.key, ref }, 1),
    });
    expect(noSeq.status).toBe(201);
    expect((await json<Rosters>(await rosters(s, admin, { ...t, id }, 0))).rosters).toEqual([]);
    // An unsigned team is never refused.
    expect((await call(s, "POST", `/api/teams/${plain.id}/members/${dan.userId}/confirm`, admin.auth, await confirmBody(s, admin, plain, dan.userId, dan.keys.publicKey))).status).toBe(204);
  });

  it("flag off: an unsigned confirm on a signed team is still refused; role change and rotate apply but leave the chain alone", async () => {
    const s = setup(db);
    s.config.requireSignedRosters = false;
    const { admin, t } = await signedTeam(s);
    const bob = await accepted(s, admin, t, "bob@example.com");
    const chain = async () => (await json<Rosters>(await rosters(s, admin, t, 0))).rosters.map((r) => r.seq);
    // A confirm gives the key: without a signed list naming them, the admins' apps could neither remove them nor
    // change the key again, so it is refused whatever the flag says.
    const res = await call(s, "POST", `/api/teams/${t.id}/members/${bob.userId}/confirm`, admin.auth, await confirmBody(s, admin, t, bob.userId, bob.keys.publicKey));
    expect(res.status).toBe(426);
    const [before] = await db.sql`select status from team_members where user_id = ${bob.userId}`;
    expect(before!.status).toBe("accepted");
    expect((await signedConfirm(s, admin, t, bob, 2)).status).toBe(204);
    expect(await chain()).toEqual([1, 2]);

    expect((await call(s, "PATCH", `/api/teams/${t.id}/members/${bob.userId}`, admin.auth, { role: "admin" })).status).toBe(204);
    const [r] = await db.sql`select role from team_members where user_id = ${bob.userId}`;
    expect(r!.role).toBe("admin");
    expect((await dto(s, admin, t)).rosterSeq).toBe(2);
    expect(await chain()).toEqual([1, 2]);

    const { body } = await rotateTeam({ teamId: t.id, fromVersion: 1, fromKey: t.key, name: "Team", notes: { removals: [] }, members: [{ userId: admin.userId, publicKey: admin.keys.publicKey }, { userId: bob.userId, publicKey: bob.keys.publicKey }], items: [], folders: [] });
    const base = (await json<{ revision: number }>(await call(s, "GET", `/api/teams/${t.id}/sync`, admin.auth))).revision;
    expect((await call(s, "POST", `/api/teams/${t.id}/rotate`, admin.auth, { ...body, baseRevision: base })).status).toBe(200);
    const [k] = await db.sql`select key_version from teams where id = ${t.id}`;
    expect(k!.key_version).toBe(2);
    expect((await dto(s, admin, t)).rosterSeq).toBe(2);
    expect(await chain()).toEqual([1, 2]);
  });

  it("confirming-admin: the accepted member sees the admin who fetched their key; others get 404", async () => {
    const s = setup(db);
    const { admin, t } = await signedTeam(s);
    const adminSign = await putSignKey(s, admin);
    const bob = await accepted(s, admin, t, "bob@example.com");
    const ca = (u: U) => call(s, "GET", `/api/teams/${t.id}/confirming-admin`, u.auth);
    expect((await ca(bob)).status).toBe(404); // nobody fetched yet
    expect((await call(s, "GET", `/api/teams/${t.id}/members/${bob.userId}/public-key`, admin.auth)).status).toBe(200);
    const r = await ca(bob);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ userId: admin.userId, email: "admin@example.com", signPublicKey: adminSign });
    expect((await ca(await user(s, "out@example.com"))).status).toBe(404);
    expect((await ca(admin)).status).toBe(404); // confirmed
    expect((await signedConfirm(s, admin, t, bob, 2)).status).toBe(204);
    expect((await ca(bob)).status).toBe(404); // now confirmed
  });

  it("confirming-admin names the list the admin's code is tied to, and asks an app that can't use it to update (L6)", async () => {
    const s = setup(db);
    const { admin, t } = await signedTeam(s);
    const adminSign = await putSignKey(s, admin);
    const bob = await accepted(s, admin, t, "bob@example.com");
    const key = (q: string) => call(s, "GET", `/api/teams/${t.id}/members/${bob.userId}/public-key${q}`, admin.auth);
    const ca = (q: string) => call(s, "GET", `/api/teams/${t.id}/confirming-admin${q}`, bob.auth);
    const me = { userId: admin.userId, email: "admin@example.com", signPublicKey: adminSign };
    expect(await (await key("?listSeq=1")).json()).toMatchObject({ publicKey: toB64url(bob.keys.publicKey), listSeq: 1 });
    expect(await (await ca("?list=1")).json()).toEqual({ ...me, listSeq: 1 });
    const old = await ca("");
    expect(old.status).toBe(426);
    expect((await json<{ code: string }>(old)).code).toBe("upgrade_required");
    for (const bad of ["0", "-1", "1.5", "x", "", "99999999999999999999"]) expect((await key(`?listSeq=${bad}`)).status).toBe(400);
    expect(await (await ca("?list=1")).json()).toEqual({ ...me, listSeq: 1 });
    // An admin's older app names no list: none is left over from another check.
    expect(await (await key("")).json()).not.toHaveProperty("listSeq");
    expect(await (await ca("?list=1")).json()).toEqual(me);
    expect(await (await ca("")).json()).toEqual(me);
  });

  it("admins: a confirmed member gets the team's admins (user id and email); anyone else gets 404 (R38)", async () => {
    const s = setup(db);
    const { admin, t } = await signedTeam(s);
    const bob = await accepted(s, admin, t, "bob@example.com");
    const carol = await accepted(s, admin, t, "carol@example.com");
    const admins = (u: U, id = t.id) => call(s, "GET", `/api/teams/${id}/admins`, u.auth);
    expect((await admins(bob)).status).toBe(404); // accepted, not confirmed
    expect((await signedConfirm(s, admin, t, bob, 2)).status).toBe(204);
    const r = await admins(bob);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ admins: [{ userId: admin.userId, email: "admin@example.com" }] });
    // Every confirmed admin, the caller included; accepted members and plain members never.
    expect((await call(s, "PATCH", `/api/teams/${t.id}/members/${bob.userId}`, admin.auth, { role: "admin", rosterEnc: await roster(t, 3), rosterSeq: 3, keyVersion: 1 })).status).toBe(204);
    expect(await (await admins(admin)).json()).toEqual({
      admins: [
        { userId: admin.userId, email: "admin@example.com" },
        { userId: bob.userId, email: "bob@example.com" },
      ],
    });
    expect((await admins(carol)).status).toBe(404);
    expect((await admins(await user(s, "out@example.com"))).status).toBe(404);
    expect((await admins(bob, crypto.randomUUID())).status).toBe(404);
    expect((await admins(bob, "not-a-uuid")).status).toBe(404);
  });

  it("confirming-admin is 409 no_keys when that admin has no sign key (not the 404 of a confirmation not opened)", async () => {
    const s = setup(db);
    const { admin, t } = await signedTeam(s);
    const bob = await accepted(s, admin, t, "bob@example.com");
    await call(s, "GET", `/api/teams/${t.id}/members/${bob.userId}/public-key`, admin.auth);
    const r = await call(s, "GET", `/api/teams/${t.id}/confirming-admin`, bob.auth);
    expect(r.status).toBe(409);
    expect((await json<{ code: string }>(r)).code).toBe("no_keys");
  });
});
void createAccount; void deriveRecoveryAuth; void FAST; void PASSWORD; void toB64url;
