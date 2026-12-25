import { describe, expect, it } from "vitest";
import { v7 as uuid } from "uuid";
import { createRecoveryMaterial, createSignKeys, createUserKeys, encryptTeamItem, generateKey, generateTotp, newItemPayload, rewrapForNewPassword, rotateTeam, signEncryptionKey } from "@vault/core";
import { FAST, PASSWORD, bearer, loginBody, newUser, setup, type Setup } from "./helpers/auth.js";
import { withTestDb } from "./helpers/db.js";
import { call, confirm, fullMember, join, makeTeam, type Team, type U } from "./helpers/team.js";

// Security review 2026-12-25, seventh round: teams.
const { db } = withTestDb();
const enc = (t: string) => `v1.AAAAAAAAAAAAAAAA.${t}`;

/** Runs `during` while another connection holds the row lock of `id` in `table`. */
async function whileLocked(table: "teams" | "users", id: string, during: () => Promise<void>): Promise<void> {
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  let locked!: () => void;
  const ready = new Promise<void>((r) => (locked = r));
  const holder = db.sql.begin(async (sql) => {
    await sql`select 1 from ${sql(table)} where id = ${id} for update`;
    locked();
    await held;
  });
  await ready;
  try {
    await during();
  } finally {
    release();
    await holder;
  }
}

describe("requests of one account that wait for a row lock", () => {
  type W = { s: Setup; u: U; team: Team; member: U; invite: string; sessions: Record<string, string>[] };
  const team = (w: W) => `/api/teams/${w.team.id}`;
  const routes: [string, "teams" | "users", (w: W, i: number) => Response | Promise<Response>][] = [
    ["remove a member", "teams", (w) => call(w.s, "DELETE", `${team(w)}/members/${w.member.userId}`, w.u.auth)],
    ["leave", "teams", (w) => call(w.s, "DELETE", `${team(w)}/members/${w.member.userId}`, w.member.auth)],
    ["revoke an invite", "teams", (w) => call(w.s, "DELETE", `${team(w)}/invites/${w.invite}`, w.u.auth)],
    ["rename the team", "teams", (w) => call(w.s, "PATCH", team(w), w.u.auth, { nameEnc: enc("n"), keyVersion: 1 })],
    ["suspend a member", "teams", (w) => call(w.s, "POST", `${team(w)}/members/${w.member.userId}/suspend`, w.u.auth)],
    // From several sessions: one has few account requests at once (ACCOUNT_UPLOADS_PER_SESSION).
    ["save the space list", "users", (w, i) => call(w.s, "PUT", "/api/account/space-list", w.sessions[i % w.sessions.length]!, { enc: enc("l"), baseRevision: 0, accountKeyVersion: 1 })],
  ];
  it.each(routes)("%s: everybody else still gets a database connection", async (_name, table, request) => {
    const s = setup(db);
    const u = await newUser(s, "mallory@example.com");
    const t = await makeTeam(s, u);
    const member = await fullMember(s, u, t, "member@example.com");
    expect((await call(s, "POST", `/api/teams/${t.id}/invites`, u.auth, { email: "new@example.com" })).status).toBe(204);
    const [inv] = await db.sql`select id from team_invites where team_id = ${t.id}`;
    const sessions: W["sessions"] = [u.auth];
    for (let i = 0; i < 2; i++) sessions.push(bearer(((await (await s.post("/api/auth/login", loginBody(u.authKey, "mallory@example.com"))).json()) as { accessToken: string }).accessToken));
    const w: W = { s, u, team: t, member, invite: inv!.id as string, sessions };
    const victim = await newUser(s, "victim@example.com");
    const sent: Promise<Response>[] = [];
    let answered: number | "waits" = "waits";
    await whileLocked(table, table === "teams" ? t.id : u.userId, async () => {
      for (let i = 0; i < 14; i++) sent.push(Promise.resolve(request(w, i)));
      await new Promise((r) => setTimeout(r, 300));
      answered = await Promise.race([
        Promise.resolve(call(s, "GET", "/api/teams", victim.auth)).then((r) => r.status),
        new Promise<"waits">((r) => setTimeout(() => r("waits"), 2000)),
      ]);
    });
    const statuses = (await Promise.all(sent)).map((r) => r.status);
    expect(answered).toBe(200);
    // Each is still answered once the lock is free, in its turn.
    expect(statuses.every((x) => x < 500)).toBe(true);
    expect(statuses.some((x) => x < 300)).toBe(true);
  });

  it("about someone who isn't in the team, or an invite that isn't there, don't wait for its lock at all", async () => {
    const s = setup(db);
    const u = await newUser(s, "mallory@example.com");
    const t = await makeTeam(s, u);
    await whileLocked("teams", t.id, async () => {
      const both = Promise.all([
        call(s, "DELETE", `/api/teams/${t.id}/members/${uuid()}`, u.auth),
        call(s, "DELETE", `/api/teams/${t.id}/invites/${uuid()}`, u.auth),
      ]).then((r) => r.map((x) => x.status));
      expect(await Promise.race([both, new Promise((r) => setTimeout(() => r("waits"), 2000))])).toEqual([404, 404]);
    });
  });
});

describe("the hourly share of writes to a team", () => {
  it("is each session's own: one that was stolen doesn't use up the owner's", async () => {
    const s = setup(db);
    const u = await newUser(s, "owner@example.com");
    const t = await makeTeam(s, u);
    const res = await s.post("/api/auth/login", loginBody(u.authKey, "owner@example.com"));
    const thief = bearer(((await res.json()) as { accessToken: string }).accessToken);
    const folder = uuid();
    const at = { teamId: t.id, keyVersion: 1, baseRevision: null };
    expect((await call(s, "PUT", `/api/folders/${folder}`, thief, { ...at, parentId: null, nameEnc: enc("f") })).status).toBe(201);
    await db.sql`insert into items (id, team_id, key_version, created_by, folder_id, wrapped_item_key, payload_enc, revision)
      select gen_random_uuid(), ${t.id}::uuid, 1, ${u.userId}::uuid, ${folder}::uuid, ${enc("k")}, ${enc("x".repeat(80_000))}, 1 from generate_series(1, 700)`;
    let last = 200;
    for (let i = 0; i < 12 && last === 200; i++) {
      last = (await call(s, "DELETE", `/api/folders/${folder}`, thief, { teamId: t.id })).status;
      if (last === 200) last = (await call(s, "POST", `/api/folders/${folder}/restore`, thief, { teamId: t.id })).status;
      await db.sql`update items set folder_id = ${folder}::uuid`;
    }
    expect(last).toBe(429);
    const add = (auth: Record<string, string>) => call(s, "PUT", `/api/items/${uuid()}`, auth, { ...at, folderId: null, wrappedItemKey: enc("k"), payloadEnc: enc("p") });
    expect((await add(thief)).status).toBe(429);
    expect((await add(u.auth)).status).toBe(201);
    expect((await call(s, "DELETE", `/api/folders/${folder}`, u.auth, { teamId: t.id })).status).toBe(200);
  }, 60_000);
});

describe("the last admin of a team, outside its allowed networks", () => {
  const EVIL = "203.0.113.7";
  const HOME = "198.51.100.9";
  const at = (u: U, ip: string) => ({ ...u.auth, "cf-connecting-ip": ip });

  /** Mallory allows only their own address, makes the victim an admin and leaves; `puppet` stays. */
  async function trap(s: Setup, leaves = true) {
    const mallory = await newUser(s, "mallory@example.com");
    const t = await makeTeam(s, mallory);
    const victim = await fullMember(s, mallory, t, "victim@example.com");
    const puppet = await newUser(s, "puppet@example.com");
    await join(s, mallory, t.id, puppet, "puppet@example.com");
    const path = `/api/teams/${t.id}`;
    expect((await call(s, "PUT", `${path}/ip-allowlist`, at(mallory, EVIL), { entries: [EVIL], previous: [] })).status).toBe(200);
    expect((await call(s, "PATCH", `${path}/members/${victim.userId}`, at(mallory, EVIL), { role: "admin" })).status).toBe(204);
    if (leaves) expect((await call(s, "DELETE", `${path}/members/${mallory.userId}`, at(mallory, EVIL))).status).toBe(204);
    return { path, victim, puppet, teamId: t.id };
  }
  const teamExists = async (id: string) => (await db.sql`select 1 from teams where id = ${id}`).length === 1;

  it("can delete the team with their password, and then their account", async () => {
    const s = setup(db);
    const { path, victim, teamId } = await trap(s);
    const wrong = Buffer.alloc(32, 9).toString("base64url");
    expect((await call(s, "DELETE", path, at(victim, HOME), { authKey: wrong })).status).toBe(401);
    expect(await teamExists(teamId)).toBe(true);
    // The list keeps everything else of the team closed.
    expect((await call(s, "GET", `${path}/sync`, at(victim, HOME))).status).toBe(403);
    expect((await call(s, "DELETE", path, at(victim, HOME), { authKey: victim.authKey })).status).toBe(204);
    expect(await teamExists(teamId)).toBe(false);
    expect((await call(s, "DELETE", "/api/account", at(victim, HOME), { authKey: victim.authKey })).status).toBe(204);
  });

  it("needs the two-factor code for it as well when it is on", async () => {
    const s = setup(db);
    const { path, victim, teamId } = await trap(s);
    const { secret } = (await (await s.post("/api/account/2fa/setup", { authKey: victim.authKey }, victim.auth)).json()) as { secret: string };
    const code = () => generateTotp({ secret, algorithm: "SHA1", digits: 6, period: 30 }, s.now.t);
    expect((await s.post("/api/account/2fa/enable", { code: await code() }, victim.auth)).status).toBe(204);
    s.now.t += 60_000;
    const login = await s.post("/api/auth/login", loginBody(victim.authKey, "victim@example.com", await code()));
    const v = { ...victim, auth: bearer(((await login.json()) as { accessToken: string }).accessToken) };
    s.now.t += 60_000;
    expect((await call(s, "DELETE", path, at(v, HOME), { authKey: v.authKey })).status).toBe(401);
    expect(await teamExists(teamId)).toBe(true);
    expect((await call(s, "DELETE", path, at(v, HOME), { authKey: v.authKey, totpCode: await code() })).status).toBe(204);
  });

  it("can't while there is another admin, and nor can a member: they can leave", async () => {
    const s = setup(db);
    const { path, victim, puppet, teamId } = await trap(s, false);
    expect((await call(s, "DELETE", path, at(victim, HOME), { authKey: victim.authKey })).status).toBe(403);
    expect((await call(s, "DELETE", path, at(puppet, HOME), { authKey: puppet.authKey })).status).toBe(404);
    expect(await teamExists(teamId)).toBe(true);
    expect((await call(s, "DELETE", `${path}/members/${victim.userId}`, at(victim, HOME))).status).toBe(204);
  });

  it("who is only a member there, is told the network isn't allowed as before", async () => {
    const s = setup(db);
    const mallory = await newUser(s, "mallory@example.com");
    const t = await makeTeam(s, mallory);
    const member = await fullMember(s, mallory, t, "member@example.com");
    expect((await call(s, "PUT", `/api/teams/${t.id}/ip-allowlist`, at(mallory, EVIL), { entries: [EVIL], previous: [] })).status).toBe(200);
    expect((await call(s, "DELETE", `/api/teams/${t.id}`, at(member, HOME), { authKey: member.authKey })).status).toBe(403);
  });
});

describe("a suspended member's account-key change", () => {
  it("doesn't get in the way of the key change that removes them, and still counts when they get access back", async () => {
    const s = setup(db);
    const admin = await newUser(s, "admin@example.com");
    const team = await makeTeam(s, admin);
    const mallory = await newUser(s, "mallory@example.com");
    await join(s, admin, team.id, mallory, "mallory@example.com");
    await confirm(s, admin, team, mallory);
    const itemId = uuid();
    const e = await encryptTeamItem(team.key, team.ref, itemId, newItemPayload({ name: "x" }));
    expect((await call(s, "PUT", `/api/items/${itemId}`, admin.auth, { folderId: null, ...e, baseRevision: null, teamId: team.id, keyVersion: 1 })).status).toBe(201);
    const sign = await createSignKeys(generateKey());
    expect((await call(s, "PUT", "/api/account/sign-key", mallory.auth, { ...sign.upload, keySig: signEncryptionKey(sign.keys, mallory.userId, mallory.keys.publicKey) })).status).toBe(204);
    const suspend = `/api/teams/${team.id}/members/${mallory.userId}/suspend`;
    expect((await call(s, "POST", suspend, admin.auth)).status).toBe(204);

    const row = async () => (await db.sql`select revision, rotation_pending from teams where id = ${team.id}`)[0]!;
    const baseRevision = Number((await row()).revision);
    const { body } = await rotateTeam({
      teamId: team.id, fromVersion: 1, fromKey: team.key, name: "Team", notes: { removals: [] },
      members: [{ userId: admin.userId, publicKey: admin.keys.publicKey }],
      items: [{ id: itemId, payload: newItemPayload({ name: "x" }) }], folders: [],
    });

    // Mallory changes their account key while the admin's device re-encrypts the team.
    const { rotationId } = (await (await call(s, "POST", "/api/account/key-rotation", mallory.auth, {})).json()) as { rotationId: string };
    const key = generateKey();
    const { recoveryKey: _, ...newRecovery } = await createRecoveryMaterial(key);
    const fresh = await createUserKeys(key);
    const [me] = await db.sql`select revision from users where id = ${mallory.userId}`;
    const changed = await call(s, "POST", `/api/account/key-rotation/${rotationId}/commit`, mallory.auth, {
      currentAuthKey: mallory.authKey, accountKeyVersion: 1, revision: Number(me!.revision), ...(await rewrapForNewPassword(key, PASSWORD, FAST)), newRecovery,
      privateKeyEnc: enc("p"), signPrivateKeyEnc: enc("s"), spaceList: null,
      publicKey: fresh.upload.publicKey, keySig: signEncryptionKey(sign.keys, mallory.userId, fresh.keys.publicKey), teamKeys: [],
    });
    expect(changed.status).toBe(204);
    // Their key there is sealed to the old keypair: a key change is owed if the removal is called off.
    expect((await row()).rotation_pending).toBe(true);
    expect(Number((await row()).revision)).toBe(baseRevision);
    // A key change that keeps them was built with their old key: refused as long as they are suspended, and after (the
    // way back raises the revision).
    const keeps = { ...body, baseRevision, members: [...body.members, { userId: mallory.userId, wrappedTeamKey: body.members[0]!.wrappedTeamKey }] };
    expect((await call(s, "POST", `/api/teams/${team.id}/rotate`, admin.auth, keeps)).status).toBe(409);
    const removes = () => call(s, "POST", `/api/teams/${team.id}/rotate`, admin.auth, { ...body, baseRevision, removeUserIds: [mallory.userId] });
    expect((await removes()).status).toBe(200);
    expect((await row()).rotation_pending).toBe(false);
  });

  it("built on the old key, a key change is refused once they got access back", async () => {
    const s = setup(db);
    const admin = await newUser(s, "admin@example.com");
    const team = await makeTeam(s, admin);
    const member = await fullMember(s, admin, team, "member@example.com");
    const suspend = `/api/teams/${team.id}/members/${member.userId}/suspend`;
    expect((await call(s, "POST", suspend, admin.auth)).status).toBe(204);
    const revision = async () => Number((await db.sql`select revision from teams where id = ${team.id}`)[0]!.revision);
    const before = await revision();
    expect((await call(s, "DELETE", suspend, admin.auth)).status).toBe(204);
    expect(await revision()).toBeGreaterThan(before);
  });
});
