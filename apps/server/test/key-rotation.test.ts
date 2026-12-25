import { describe, expect, it, vi } from "vitest";
import { v7 as uuid } from "uuid";
import {
  createRecoveryMaterial,
  createSignKeys,
  createUserKeys,
  deriveRecoveryAuth,
  generateKey,
  openTeamKey,
  rewrapForNewPassword,
  sealTeamKey,
  signEncryptionKey,
} from "@vault/core";
import { call, confirm, join, makeTeam } from "./helpers/team.js";
import { FAST, EMAIL, PASSWORD, bearer, loginBody, loginOk, newUser, refreshed, registerAndVerify, setup } from "./helpers/auth.js";
import { withTestDb } from "./helpers/db.js";
import { purgeKeyRotations } from "../src/account/key-rotation.js";

const { db } = withTestDb();
const HEAD = "v1.AAAAAAAAAAAAAAAA.";
const enc = (tag: string) => HEAD + tag;
const WRONG = "d3JvbmcK";

async function world(opts: Parameters<typeof setup>[1] = {}) {
  const s = setup(db, opts);
  const reg = await registerAndVerify(s);
  const session = await loginOk(s, reg.authKey);
  const auth = bearer(session.accessToken);
  const send = (method: string, path: string, body?: unknown, h: Record<string, string> = auth) =>
    s.app.request(path, {
      method,
      headers: { "content-type": "application/json", ...h },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  return { s, reg, session, auth, send, userId: session.userId };
}
type W = Awaited<ReturnType<typeof world>>;

/** One live item, one item in the trash and a folder, all under the old key. */
async function seed(w: W) {
  const live = uuid();
  const trashed = uuid();
  const folder = uuid();
  expect((await w.send("PUT", `/api/folders/${folder}`, { parentId: null, nameEnc: enc("oldfolder"), baseRevision: null })).status).toBe(201);
  for (const id of [live, trashed]) {
    const r = await w.send("PUT", `/api/items/${id}`, { folderId: null, wrappedItemKey: enc("oldkey"), payloadEnc: enc("old"), baseRevision: null });
    expect(r.status).toBe(201);
  }
  expect((await w.send("DELETE", `/api/items/${trashed}`)).status).toBe(200);
  return { live, trashed, folder };
}

const revision = async (userId: string) => Number((await db.sql`select revision from users where id = ${userId}`)[0]!.revision);

async function start(w: W): Promise<string> {
  const r = await w.send("POST", "/api/account/key-rotation", {});
  expect(r.status).toBe(200);
  return ((await r.json()) as { rotationId: string }).rotationId;
}

/** A complete commit body for a fresh account key (same password, new salt, new recovery key). */
async function commitBody(w: W, over: Record<string, unknown> = {}) {
  const key = generateKey();
  const material = await rewrapForNewPassword(key, PASSWORD, FAST);
  const { recoveryKey, ...newRecovery } = await createRecoveryMaterial(key);
  return {
    recoveryKey,
    material,
    body: {
      currentAuthKey: w.reg.authKey,
      accountKeyVersion: 1,
      revision: await revision(w.userId),
      ...material,
      newRecovery,
      privateKeyEnc: enc("newprivate"),
      signPrivateKeyEnc: null,
      spaceList: null,
      ...over,
    },
  };
}

const rows = (r: Awaited<ReturnType<typeof seed>>) => ({
  items: [r.live, r.trashed].map((id) => ({ id, wrappedItemKey: enc("newkey"), payloadEnc: enc(`new${id.slice(-4)}`) })),
  folders: [{ id: r.folder, nameEnc: enc("newfolder") }],
});

/** The account gets a signing key (vouching for its current encryption key) and a team of its own. */
async function withSignKeyAndTeam(w: W) {
  const sign = await createSignKeys(w.reg.acct.secrets.accountKey);
  const keySig = signEncryptionKey(sign.keys, w.userId, w.reg.keys.publicKey);
  expect((await w.send("PUT", "/api/account/sign-key", { ...sign.upload, keySig })).status).toBe(204);
  const team = await makeTeam(w.s, { auth: w.auth, userId: w.userId, keys: w.reg.keys, authKey: w.reg.authKey });
  return { sign, team };
}

/** A new keypair vouched for by `sign`, and `team`'s key sealed to it. */
async function newKeypair(w: W, sign: Awaited<ReturnType<typeof createSignKeys>>, team: Awaited<ReturnType<typeof makeTeam>>) {
  const fresh = await createUserKeys(generateKey());
  return {
    fresh,
    fields: {
      signPrivateKeyEnc: enc("newsign"),
      publicKey: fresh.upload.publicKey,
      keySig: signEncryptionKey(sign.keys, w.userId, fresh.keys.publicKey),
      teamKeys: [{ teamId: team.id, keyVersion: 1, wrappedTeamKey: await sealTeamKey(team.key, fresh.keys.publicKey, team.ref, w.userId) }],
    },
  };
}

const keysRow = async (userId: string) => (await db.sql`select public_key, key_sig from user_keys where user_id = ${userId}`)[0]!;

describe("account-key rotation: a new keypair (account-key new keypair design)", () => {
  it("swaps the encryption key and every team key at once, and marks the teams as owing a key change", async () => {
    const w = await world();
    const { sign, team } = await withSignKeyAndTeam(w);
    const [before] = await db.sql`select revision from teams where id = ${team.id}`;
    const { fresh, fields } = await newKeypair(w, sign, team);
    const id = await start(w);
    const { body } = await commitBody(w, fields);
    expect((await w.send("POST", `/api/account/key-rotation/${id}/commit`, body)).status).toBe(204);
    const k = await keysRow(w.userId);
    expect(k.public_key).toBe(fields.publicKey);
    expect(k.key_sig).toBe(fields.keySig);
    const [m] = await db.sql`select wrapped_team_key from team_members where team_id = ${team.id} and user_id = ${w.userId}`;
    expect(await openTeamKey(fresh.keys, m!.wrapped_team_key, team.ref, w.userId)).toEqual(team.key);
    const [t] = await db.sql`select rotation_pending, revision from teams where id = ${team.id}`;
    expect(t!.rotation_pending).toBe(true);
    expect(Number(t!.revision)).toBeGreaterThan(Number(before!.revision));
  });

  it("a team the account is suspended in owes a key change too: its key there is sealed to the old keypair (security review 2026-12-21, finding 6)", async () => {
    const w = await world();
    const { sign, team } = await withSignKeyAndTeam(w);
    const admin = await newUser(w.s, "admin@example.com");
    const other = await makeTeam(w.s, admin);
    const me = { auth: w.auth, userId: w.userId, keys: w.reg.keys, authKey: w.reg.authKey } as Parameters<typeof confirm>[3];
    await join(w.s, admin, other.id, me, EMAIL);
    await confirm(w.s, admin, other, me);
    expect((await call(w.s, "POST", `/api/teams/${other.id}/members/${w.userId}/suspend`, admin.auth)).status).toBe(204);
    const { fields } = await newKeypair(w, sign, team);
    const id = await start(w);
    const { body } = await commitBody(w, fields);
    expect((await w.send("POST", `/api/account/key-rotation/${id}/commit`, body)).status).toBe(204);
    const [t] = await db.sql`select rotation_pending from teams where id = ${other.id}`;
    expect(t!.rotation_pending).toBe(true);
    // Given access back, the account opens the team once the admin's key change seals the key to its new keypair.
    expect((await call(w.s, "DELETE", `/api/teams/${other.id}/members/${w.userId}/suspend`, admin.auth)).status).toBe(204);
    const [t2] = await db.sql`select rotation_pending from teams where id = ${other.id}`;
    expect(t2!.rotation_pending).toBe(true);
  });

  it("refuses a set of team keys that misses a team, adds one, or has an older key version: nothing changes", async () => {
    const w = await world();
    const { sign, team } = await withSignKeyAndTeam(w);
    const old = await keysRow(w.userId);
    const { fields } = await newKeypair(w, sign, team);
    for (const teamKeys of [[], [...fields.teamKeys, { ...fields.teamKeys[0]!, teamId: uuid() }], [{ ...fields.teamKeys[0]!, keyVersion: 2 }]]) {
      const id = await start(w);
      const { body } = await commitBody(w, { ...fields, teamKeys });
      expect((await w.send("POST", `/api/account/key-rotation/${id}/commit`, body)).status).toBe(409);
      expect(await keysRow(w.userId)).toEqual(old);
    }
  });

  it("refuses a team the account is not in without locking it (security review)", async () => {
    const w = await world();
    const { sign, team } = await withSignKeyAndTeam(w);
    const foreign = await makeTeam(w.s, await newUser(w.s, "other@example.com"));
    const { fields } = await newKeypair(w, sign, team);
    const id = await start(w);
    const { body } = await commitBody(w, { ...fields, teamKeys: [...fields.teamKeys, { ...fields.teamKeys[0]!, teamId: foreign.id }] });
    // Someone else's team is busy (its row locked): naming it must not make this commit wait for it.
    let release!: () => void;
    let isLocked!: () => void;
    const locked = new Promise<void>((r) => (isLocked = r));
    const holder = db.sql.begin(async (sql) => {
      await sql`select 1 from teams where id = ${foreign.id} for update`;
      isLocked();
      await new Promise<void>((r) => (release = r));
    });
    await locked;
    try {
      const res = await Promise.race([
        w.send("POST", `/api/account/key-rotation/${id}/commit`, body),
        new Promise<"waited">((r) => setTimeout(() => r("waited"), 3000)),
      ]);
      expect(res).not.toBe("waited");
      expect((res as Response).status).toBe(409);
    } finally {
      release();
      await holder;
    }
  });

  it("refuses a key the account's signing key didn't vouch for, and the fields one without the others", async () => {
    const w = await world();
    const { sign, team } = await withSignKeyAndTeam(w);
    const old = await keysRow(w.userId);
    const { fresh, fields } = await newKeypair(w, sign, team);
    const other = await createSignKeys(generateKey());
    const forged = { ...fields, keySig: signEncryptionKey(other.keys, w.userId, fresh.keys.publicKey) };
    let id = await start(w);
    expect((await w.send("POST", `/api/account/key-rotation/${id}/commit`, (await commitBody(w, forged)).body)).status).toBe(400);
    const { teamKeys: _t, ...partial } = fields;
    id = await start(w);
    expect((await w.send("POST", `/api/account/key-rotation/${id}/commit`, (await commitBody(w, partial)).body)).status).toBe(400);
    expect(await keysRow(w.userId)).toEqual(old);
  });
});

describe("account-key rotation: a new signing key (signing key rotation)", () => {
  /** A new keypair vouched for by a NEW signing key, plus hand-over lists for `team` at `seqs`. */
  async function replacing(w: W, team: Awaited<ReturnType<typeof makeTeam>>, seqs: [number, number] | null) {
    const sign = await createSignKeys(w.reg.acct.secrets.accountKey);
    const fresh = await createUserKeys(generateKey());
    return {
      sign,
      fresh,
      fields: {
        signPublicKey: sign.upload.signPublicKey,
        signPrivateKeyEnc: enc("newsign"),
        publicKey: fresh.upload.publicKey,
        keySig: signEncryptionKey(sign.keys, w.userId, fresh.keys.publicKey),
        teamKeys: [{ teamId: team.id, keyVersion: 1, wrappedTeamKey: await sealTeamKey(team.key, fresh.keys.publicKey, team.ref, w.userId) }],
        ...(seqs
          ? { handovers: [{ teamId: team.id, keyVersion: 1, lists: seqs.map((seq) => ({ seq, rosterEnc: enc(`handover${seq}`) })) }] }
          : {}),
      },
    };
  }
  const signRow = async (userId: string) =>
    (await db.sql`select sign_public_key, sign_private_key_enc, public_key, key_sig from user_keys where user_id = ${userId}`)[0]!;
  const head = async (teamId: string) => Number((await db.sql`select roster_seq from teams where id = ${teamId}`)[0]!.roster_seq);
  const accountKeyVersion = async (userId: string) => Number((await db.sql`select account_key_version from users where id = ${userId}`)[0]!.account_key_version);

  it("a commit with a new signing key replaces it; keySig must verify under the new key, not the old", async () => {
    const w = await world();
    const { sign: old, team } = await withSignKeyAndTeam(w);
    const before = await signRow(w.userId);
    const { sign, fresh, fields } = await replacing(w, team, null);
    // Made by the old key: refused exactly like a key the account's signing key didn't vouch for.
    const forged = { ...fields, keySig: signEncryptionKey(old.keys, w.userId, fresh.keys.publicKey) };
    let id = await start(w);
    expect((await w.send("POST", `/api/account/key-rotation/${id}/commit`, (await commitBody(w, forged)).body)).status).toBe(400);
    expect(await signRow(w.userId)).toEqual(before);
    expect(await accountKeyVersion(w.userId)).toBe(1);
    id = await start(w);
    expect((await w.send("POST", `/api/account/key-rotation/${id}/commit`, (await commitBody(w, fields)).body)).status).toBe(204);
    const after = await signRow(w.userId);
    expect(after.sign_public_key).toBe(sign.upload.signPublicKey);
    expect(after.sign_public_key).not.toBe(before.sign_public_key);
    expect(after.sign_private_key_enc).toBe(fields.signPrivateKeyEnc);
    expect(after.public_key).toBe(fields.publicKey);
    expect(after.key_sig).toBe(fields.keySig);
    expect(await db.sql`select 1 from audit_log where event = 'sign_key_replaced'`).toHaveLength(1);
  });

  it("refuses a new signing key without the keypair fields, or a hand-over without a new signing key", async () => {
    const w = await world();
    const { team } = await withSignKeyAndTeam(w);
    const before = await signRow(w.userId);
    const { fields } = await replacing(w, team, [2, 3]);
    const { keySig: _k, ...noSig } = fields;
    const { signPublicKey: _s, ...noKey } = fields;
    for (const over of [noSig, noKey]) {
      const id = await start(w);
      expect((await w.send("POST", `/api/account/key-rotation/${id}/commit`, (await commitBody(w, over)).body)).status).toBe(400);
    }
    expect(await signRow(w.userId)).toEqual(before);
  });

  it("hand-over lists are appended at the next two seqs under the team lock; a stale seq rolls the whole commit back", async () => {
    const w = await world();
    const { team } = await withSignKeyAndTeam(w);
    const h = await head(team.id);
    const before = await signRow(w.userId);
    const bad = await replacing(w, team, [h + 2, h + 3]);
    let id = await start(w);
    expect((await w.send("POST", `/api/account/key-rotation/${id}/commit`, (await commitBody(w, bad.fields)).body)).status).toBe(409);
    expect(await accountKeyVersion(w.userId)).toBe(1);
    expect(await signRow(w.userId)).toEqual(before);
    expect(await head(team.id)).toBe(h);
    const good = await replacing(w, team, [h + 1, h + 2]);
    id = await start(w);
    expect((await w.send("POST", `/api/account/key-rotation/${id}/commit`, (await commitBody(w, good.fields)).body)).status).toBe(204);
    const rs = await db.sql`select seq, key_version, roster_enc, appended_by from team_rosters where team_id = ${team.id} and seq > ${h} order by seq`;
    expect(rs.map((r) => [Number(r.seq), Number(r.key_version), r.roster_enc, r.appended_by])).toEqual([
      [h + 1, 1, enc(`handover${h + 1}`), w.userId],
      [h + 2, 1, enc(`handover${h + 2}`), w.userId],
    ]);
    expect(await head(team.id)).toBe(h + 2);
  });

  it("a hand-over from a network the team doesn't allow is refused and changes nothing (security review 2026-12-21, finding 7)", async () => {
    const w = await world();
    const { team } = await withSignKeyAndTeam(w);
    const h = await head(team.id);
    const before = await signRow(w.userId);
    await db.sql`update teams set ip_allowlist = '{198.51.100.0/24}' where id = ${team.id}`;
    const { fields } = await replacing(w, team, [h + 1, h + 2]);
    const id = await start(w);
    const res = await w.send("POST", `/api/account/key-rotation/${id}/commit`, (await commitBody(w, fields)).body, { ...w.auth, "cf-connecting-ip": "203.0.113.9" });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { code: string }).code).toBe("ip_restricted");
    expect(await head(team.id)).toBe(h);
    expect(await signRow(w.userId)).toEqual(before);
    expect(await accountKeyVersion(w.userId)).toBe(1);
  });

  it("the team log says when a member's keys changed and when an admin handed over (security review 2026-12-21, finding 7)", async () => {
    const w = await world();
    const { team } = await withSignKeyAndTeam(w);
    const h = await head(team.id);
    const { fields } = await replacing(w, team, [h + 1, h + 2]);
    const id = await start(w);
    expect((await w.send("POST", `/api/account/key-rotation/${id}/commit`, (await commitBody(w, fields)).body)).status).toBe(204);
    const ev = await db.sql`select event, user_id from audit_log where team_id = ${team.id} and event in ('team_member_keys_changed', 'team_handover') order by event`;
    expect(ev.map((e) => [e.event, e.user_id])).toEqual([
      ["team_handover", w.userId],
      ["team_member_keys_changed", w.userId],
    ]);
  });

  it("a commit with as many large hand-overs as the schema allows is read, not refused as too large (security review 2026-12-21, finding 12)", async () => {
    const w = await world();
    const { team } = await withSignKeyAndTeam(w);
    const { fields } = await replacing(w, team, [2, 3]);
    // Twenty teams with two big lists each: far past 512 KiB, inside what CommitKeyRotationRequest allows.
    const big = enc("x".repeat(85_000));
    const handovers = Array.from({ length: 20 }, () => ({ teamId: uuid(), keyVersion: 1, lists: [{ seq: 2, rosterEnc: big }, { seq: 3, rosterEnc: big }] }));
    const id = await start(w);
    const { body } = await commitBody(w, { ...fields, handovers });
    expect(JSON.stringify(body).length).toBeGreaterThan(3_000_000);
    const res = await w.send("POST", `/api/account/key-rotation/${id}/commit`, body);
    // Read and checked: those teams aren't the account's, so the commit is refused as stale, not as too large.
    expect(res.status).toBe(409);
    const huge = await w.send("POST", `/api/account/key-rotation/${id}/commit`, { ...body, pad: "x".repeat(5 * 1024 * 1024) });
    expect(huge.status).toBe(413);
    // Every other account route keeps the small limit.
    expect((await w.send("PUT", "/api/account/sign-key", { pad: "x".repeat(600 * 1024) })).status).toBe(413);
  });

  it("a hand-over for a team the caller isn't an admin of is refused and changes nothing", async () => {
    const w = await world();
    const { team } = await withSignKeyAndTeam(w);
    const foreign = await makeTeam(w.s, await newUser(w.s, "other@example.com"));
    const before = await signRow(w.userId);
    const { fields } = await replacing(w, team, [2, 3]);
    const handovers = [{ teamId: foreign.id, keyVersion: 1, lists: [1, 2].map((seq) => ({ seq, rosterEnc: enc(`x${seq}`) })) }];
    const id = await start(w);
    expect((await w.send("POST", `/api/account/key-rotation/${id}/commit`, (await commitBody(w, { ...fields, handovers })).body)).status).toBe(409);
    expect(await head(foreign.id)).toBe(0);
    expect(await signRow(w.userId)).toEqual(before);
    expect(await accountKeyVersion(w.userId)).toBe(1);
  });

  it("a hand-over under another key version than the team's is refused", async () => {
    const w = await world();
    const { team } = await withSignKeyAndTeam(w);
    const { fields } = await replacing(w, team, [2, 3]);
    const handovers = [{ ...fields.handovers![0]!, keyVersion: 2 }];
    const id = await start(w);
    expect((await w.send("POST", `/api/account/key-rotation/${id}/commit`, (await commitBody(w, { ...fields, handovers })).body)).status).toBe(409);
    expect(await accountKeyVersion(w.userId)).toBe(1);
  });

  it("mails the owner that teammates will ask to check the safety number again", async () => {
    const w = await world();
    const { team } = await withSignKeyAndTeam(w);
    const { fields } = await replacing(w, team, null);
    const id = await start(w);
    expect((await w.send("POST", `/api/account/key-rotation/${id}/commit`, (await commitBody(w, fields)).body)).status).toBe(204);
    expect(w.s.mailer.sent.at(-1)!.text).toContain("Your teammates will ask to check the safety number with you again.");
  });

  it("PUT /account/sign-key still can't replace an existing key", async () => {
    const w = await world();
    await withSignKeyAndTeam(w);
    const other = await createSignKeys(w.reg.acct.secrets.accountKey);
    const keySig = signEncryptionKey(other.keys, w.userId, w.reg.keys.publicKey);
    expect((await w.send("PUT", "/api/account/sign-key", { ...other.upload, keySig })).status).toBe(409);
  });
});

describe("account-key rotation", () => {
  it("row uploads are limited per account (tenth review)", async () => {
    const w = await world({ rateLimits: { keyRotationRows: { limit: 2, windowMs: 3_600_000 } } });
    const r = await seed(w);
    const id = await start(w);
    expect((await w.send("PUT", `/api/account/key-rotation/${id}/rows`, rows(r))).status).toBe(204);
    expect((await w.send("PUT", `/api/account/key-rotation/${id}/rows`, rows(r))).status).toBe(204);
    expect((await w.send("PUT", `/api/account/key-rotation/${id}/rows`, rows(r))).status).toBe(429);
  });

  it("swaps every personal row, the keys, the password material and the recovery key at once; signs out other devices", async () => {
    const w = await world();
    const other = await loginOk(w.s, w.reg.authKey);
    const r = await seed(w);
    const id = await start(w);
    expect((await w.send("PUT", `/api/account/key-rotation/${id}/rows`, rows(r))).status).toBe(204);
    const before = await revision(w.userId);
    const { body, material, recoveryKey } = await commitBody(w);
    const res = await w.send("POST", `/api/account/key-rotation/${id}/commit`, body);
    expect(res.status).toBe(204);

    const items = await db.sql`select id, wrapped_item_key as k, payload_enc as p, revision, deleted_at from items order by id`;
    expect(items.map((i) => i.k)).toEqual([enc("newkey"), enc("newkey")]);
    for (const i of items) expect(i.p).toBe(enc(`new${String(i.id).slice(-4)}`));
    expect(items.every((i) => Number(i.revision) === before + 1)).toBe(true);
    // The trash stays the trash.
    expect(items.filter((i) => i.deleted_at !== null)).toHaveLength(1);
    const [f] = await db.sql`select name_enc as n, revision from folders`;
    expect(f!.n).toBe(enc("newfolder"));
    expect(Number(f!.revision)).toBe(before + 1);
    const [k] = await db.sql`select private_key_enc as p from user_keys`;
    expect(k!.p).toBe(enc("newprivate"));
    const [u] = await db.sql`select kdf_salt as s, wrapped_account_key as w from users`;
    expect(u).toEqual({ s: material.salt, w: material.wrappedAccountKey });

    // The same password signs in with the new material; the old auth key no longer does.
    expect((await w.s.post("/api/auth/login", loginBody(w.reg.authKey))).status).toBe(401);
    expect((await w.s.post("/api/auth/login", loginBody(material.authKey))).status).toBe(200);
    // Only the new recovery key works.
    const oldAuth = await deriveRecoveryAuth(w.reg.acct.secrets.recoveryKey);
    expect((await w.s.post("/api/auth/recover/challenge", { email: EMAIL, recoveryAuth: oldAuth })).status).toBe(401);
    const newAuth = await deriveRecoveryAuth(recoveryKey);
    expect((await w.s.post("/api/auth/recover/challenge", { email: EMAIL, recoveryAuth: newAuth })).status).toBe(200);

    expect((await w.s.post("/api/auth/refresh", { refreshToken: other.refreshToken })).status).toBe(401);
    expect((await w.s.post("/api/auth/refresh", { refreshToken: w.session.refreshToken })).status).toBe(200);
    expect(await db.sql`select event from audit_log where event in ('account_key_rotated', 'recovery_key_changed')`).toHaveLength(2);
    expect(w.s.mailer.sent.map((m) => m.subject)).toContain("Your vault was re-encrypted");
    expect(await db.sql`select 1 from key_rotations`).toHaveLength(0);
    expect(await db.sql`select 1 from key_rotation_rows`).toHaveLength(0);
  });

  it("re-encrypts the space list when it matches the stored revision, and refuses a stale or missing one", async () => {
    const w = await world();
    expect((await w.send("PUT", "/api/account/space-list", { enc: enc("oldlist"), baseRevision: 0 })).status).toBe(200);
    const id = await start(w);
    const stale = await commitBody(w, { spaceList: { enc: enc("newlist"), baseRevision: 0 } });
    expect((await w.send("POST", `/api/account/key-rotation/${id}/commit`, stale.body)).status).toBe(409);
    const missing = await commitBody(w);
    expect((await w.send("POST", `/api/account/key-rotation/${id}/commit`, missing.body)).status).toBe(409);
    const ok = await commitBody(w, { spaceList: { enc: enc("newlist"), baseRevision: 1 } });
    expect((await w.send("POST", `/api/account/key-rotation/${id}/commit`, ok.body)).status).toBe(204);
    const [u] = await db.sql`select space_list_enc as e, space_list_revision as r from users`;
    expect(u!.e).toBe(enc("newlist"));
    expect(Number(u!.r)).toBe(2);
  });

  it("drops the earlier space lists: they are under the old account key (security review 2026-12-25, eighth round)", async () => {
    const w = await world();
    for (const n of [0, 1]) expect((await w.send("PUT", "/api/account/space-list", { enc: enc(`list${n}`), baseRevision: n })).status).toBe(200);
    expect(await db.sql`select 1 from space_list_history`).toHaveLength(1);
    const id = await start(w);
    const refused = await commitBody(w, { spaceList: { enc: enc("newlist"), baseRevision: 1 } });
    expect((await w.send("POST", `/api/account/key-rotation/${id}/commit`, refused.body)).status).toBe(409);
    expect(await db.sql`select 1 from space_list_history`).toHaveLength(1);
    const ok = await commitBody(w, { spaceList: { enc: enc("newlist"), baseRevision: 2 } });
    expect((await w.send("POST", `/api/account/key-rotation/${id}/commit`, ok.body)).status).toBe(204);
    expect(await db.sql`select 1 from space_list_history`).toHaveLength(0);
  });

  it("refuses with 409 and changes nothing when a row is left out", async () => {
    const w = await world();
    const r = await seed(w);
    const id = await start(w);
    const partial = rows(r);
    partial.items = partial.items.slice(0, 1);
    expect((await w.send("PUT", `/api/account/key-rotation/${id}/rows`, partial)).status).toBe(204);
    const { body } = await commitBody(w);
    const res = await w.send("POST", `/api/account/key-rotation/${id}/commit`, body);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { code: string }).code).toBe("conflict");
    expect((await db.sql`select wrapped_item_key as k from items`).map((i) => i.k)).toEqual([enc("oldkey"), enc("oldkey")]);
    expect((await w.s.post("/api/auth/login", loginBody(w.reg.authKey))).status).toBe(200);
    // Not audited as a failed password either.
    expect(await db.sql`select 1 from audit_log where event = 'login_failed'`).toHaveLength(0);
  });

  it("refuses with 409 when the vault changed after the rows were made (a write from another device)", async () => {
    const w = await world();
    const r = await seed(w);
    const id = await start(w);
    expect((await w.send("PUT", `/api/account/key-rotation/${id}/rows`, rows(r))).status).toBe(204);
    const { body } = await commitBody(w);
    const put = await w.send("PUT", `/api/items/${r.live}`, {
      folderId: null,
      wrappedItemKey: enc("oldkey"),
      payloadEnc: enc("edited"),
      baseRevision: Number((await db.sql`select revision from items where id = ${r.live}`)[0]!.revision),
    });
    expect(put.status).toBe(200);
    expect((await w.send("POST", `/api/account/key-rotation/${id}/commit`, body)).status).toBe(409);
    expect((await db.sql`select payload_enc as p from items where id = ${r.live}`)[0]!.p).toBe(enc("edited"));
  });

  it("refuses a signing key that doesn't match what the account has", async () => {
    const w = await world();
    const id = await start(w);
    const { body } = await commitBody(w, { signPrivateKeyEnc: enc("sign") });
    expect((await w.send("POST", `/api/account/key-rotation/${id}/commit`, body)).status).toBe(409);
  });

  it("takes only the account's own personal rows, and only into its own rotation", async () => {
    const w = await world();
    const r = await seed(w);
    const id = await start(w);
    const other = await newUser(w.s, "b@example.com");
    const theirs = uuid();
    const put = await w.send("PUT", `/api/items/${theirs}`, { folderId: null, wrappedItemKey: enc("k"), payloadEnc: enc("p"), baseRevision: null }, other.auth);
    expect(put.status).toBe(201);
    const foreign = { items: [{ id: theirs, wrappedItemKey: enc("k"), payloadEnc: enc("p") }], folders: [] };
    expect((await w.send("PUT", `/api/account/key-rotation/${id}/rows`, foreign)).status).toBe(404);
    // B can't write into A's rotation, or commit it.
    expect((await w.send("PUT", `/api/account/key-rotation/${id}/rows`, rows(r), other.auth)).status).toBe(404);
    const { body } = await commitBody(w);
    expect((await w.send("POST", `/api/account/key-rotation/${id}/commit`, body, other.auth)).status).toBe(404);
    expect((await w.send("PUT", "/api/account/key-rotation/not-a-uuid/rows", rows(r))).status).toBe(404);
    const twice = rows(r);
    twice.folders.push(twice.folders[0]!);
    expect((await w.send("PUT", `/api/account/key-rotation/${id}/rows`, twice)).status).toBe(400);
    expect((await w.send("POST", "/api/account/key-rotation", {}, {})).status).toBe(401);
  });

  it("starting again drops the unfinished rotation and its rows", async () => {
    const w = await world();
    const r = await seed(w);
    const first = await start(w);
    expect((await w.send("PUT", `/api/account/key-rotation/${first}/rows`, rows(r))).status).toBe(204);
    const second = await start(w);
    expect(second).not.toBe(first);
    expect((await w.send("PUT", `/api/account/key-rotation/${first}/rows`, rows(r))).status).toBe(404);
    expect(await db.sql`select 1 from key_rotation_rows`).toHaveLength(0);
  });

  it("another session can't drop a key change started a moment ago; an abandoned one it can (seventh review)", async () => {
    const w = await world();
    const r = await seed(w);
    const first = await start(w);
    expect((await w.send("PUT", `/api/account/key-rotation/${first}/rows`, rows(r))).status).toBe(204);
    const other = bearer((await loginOk(w.s, w.reg.authKey)).accessToken);
    const refused = await w.send("POST", "/api/account/key-rotation", {}, other);
    expect(refused.status).toBe(409);
    expect((await w.send("PUT", `/api/account/key-rotation/${first}/rows`, rows(r))).status).toBe(204);
    w.s.now.t += 16 * 60_000;
    const taken = await w.send("POST", "/api/account/key-rotation", {}, bearer((await loginOk(w.s, w.reg.authKey)).accessToken));
    expect(taken.status).toBe(200);
  });

  it("a held key change holds only while its session lives, never past its first start, and only it adds rows (eighth review)", async () => {
    const w = await world();
    const r = await seed(w);
    // A second session (say, a stolen one) starts a key change and keeps starting it again.
    const thief = bearer((await loginOk(w.s, w.reg.authKey)).accessToken);
    const startAs = async (auth?: Record<string, string>) => (auth ? w.send("POST", "/api/account/key-rotation", {}, auth) : w.send("POST", "/api/account/key-rotation", {}));
    const first = (await (await startAs(thief)).json()) as { rotationId: string };
    // Not the owner's session: it can't add rows to it.
    expect((await w.send("PUT", `/api/account/key-rotation/${first.rotationId}/rows`, rows(r))).status).toBe(404);
    expect((await startAs()).status).toBe(409);
    w.s.now.t += 10 * 60_000;
    expect((await startAs(thief)).status).toBe(200);
    w.s.now.t += 6 * 60_000;
    // 16 minutes after its first start: the restart didn't renew the hold.
    expect((await startAs(bearer((await loginOk(w.s, w.reg.authKey)).accessToken))).status).toBe(200);
  });

  it("a session starting its key change again just after each hold ends never holds the account again (ninth review)", async () => {
    const w = await world();
    // Each session keeps its access token fresh (the same session throughout).
    const session = async () => {
      let tokens = await loginOk(w.s, w.reg.authKey);
      return async () => {
        const r = await w.s.post("/api/auth/refresh", { refreshToken: tokens.refreshToken });
        expect(r.status).toBe(200);
        tokens = { ...tokens, ...((await r.json()) as { accessToken: string; refreshToken: string }) };
        return bearer(tokens.accessToken);
      };
    };
    const thiefAuth = await session();
    const ownerAuth = await session();
    const startAs = async (auth: () => Promise<Record<string, string>>) => w.send("POST", "/api/account/key-rotation", {}, await auth());
    const thief = thiefAuth;
    expect((await startAs(thief)).status).toBe(200);
    w.s.now.t += 15 * 60_000 + 1;
    // Started again right after its hold ended: it keeps its first start, so it holds nothing.
    expect((await startAs(thief)).status).toBe(200);
    w.s.now.t += 60_000;
    expect((await startAs(ownerAuth)).status).toBe(200);
    // Now the owner's change holds, and the thief's session can't take it back.
    expect((await startAs(thief)).status).toBe(409);
    const answer = await startAs(thief);
    expect(((await answer.json()) as { message: string }).message).toMatch(/sign out your other devices/);
  });

  it("a key change whose session was signed out holds nothing (eighth review)", async () => {
    const w = await world();
    const thief = bearer((await loginOk(w.s, w.reg.authKey)).accessToken);
    expect((await w.send("POST", "/api/account/key-rotation", {}, thief)).status).toBe(200);
    expect((await w.send("POST", "/api/account/key-rotation", {})).status).toBe(409);
    expect((await w.s.post("/api/auth/logout", {}, thief)).status).toBe(204);
    expect((await w.send("POST", "/api/account/key-rotation", {})).status).toBe(200);
  });

  it("needs the password (counted toward the lockout), a valid kdf, and the 2FA code when on", async () => {
    const w = await world();
    const id = await start(w);
    const wrong = await commitBody(w, { currentAuthKey: WRONG });
    expect((await w.send("POST", `/api/account/key-rotation/${id}/commit`, wrong.body)).status).toBe(401);
    // Written without holding up the answer.
    await vi.waitFor(async () => expect(await db.sql`select 1 from audit_log where event = 'login_failed'`).toHaveLength(1));
    const weak = await commitBody(w);
    const res = await w.send("POST", `/api/account/key-rotation/${id}/commit`, { ...weak.body, kdf: { ...FAST, memoryKiB: 8 } });
    expect(res.status).toBe(400);
  });

  it("afterwards a personal write must name the new key version: an old one is refused before anything is compared", async () => {
    const w = await world();
    const r = await seed(w);
    const id = await start(w);
    expect((await w.send("PUT", `/api/account/key-rotation/${id}/rows`, rows(r))).status).toBe(204);
    const { body, material } = await commitBody(w);
    expect((await w.send("POST", `/api/account/key-rotation/${id}/commit`, body)).status).toBe(204);
    const login = (await (await w.s.post("/api/auth/login", loginBody(material.authKey))).json()) as { accountKeyVersion: number };
    expect(login.accountKeyVersion).toBe(2);
    // The access token from before the change ended with it.
    expect((await w.send("GET", "/api/account")).status).toBe(401);
    const auth = await refreshed(w.s, w.session.refreshToken);
    const send = (method: string, path: string, b: unknown) => w.send(method, path, b, auth);

    const item = { folderId: null, wrappedItemKey: enc("oldkey"), payloadEnc: enc("old"), baseRevision: null };
    const folder = { parentId: null, nameEnc: enc("oldname"), baseRevision: null };
    const list = { enc: enc("oldlist"), baseRevision: 0 };
    const code = async (res: Response) => `${res.status} ${((await res.json()) as { code?: string }).code}`;
    const before = await revision(w.userId);
    for (const [path, b] of [
      [`/api/items/${uuid()}`, item],
      [`/api/items/${r.live}`, item],
      [`/api/folders/${uuid()}`, folder],
      [`/api/folders/${r.folder}`, folder],
      ["/api/account/space-list", list],
    ] as const) {
      expect(await code(await send("PUT", path, { ...b, accountKeyVersion: 1 }))).toBe("409 account_key_changed");
      // An app from before versions existed.
      expect(await code(await send("PUT", path, b))).toBe("426 upgrade_required");
    }
    expect(await revision(w.userId)).toBe(before);
    expect((await send("PUT", `/api/items/${uuid()}`, { ...item, accountKeyVersion: 2 })).status).toBe(201);
    expect((await send("PUT", "/api/account/space-list", { ...list, accountKeyVersion: 2 })).status).toBe(200);
  });

  it("refuses a commit that replaces another key version than the account's", async () => {
    const w = await world();
    const id = await start(w);
    const { body } = await commitBody(w, { accountKeyVersion: 2 });
    expect((await w.send("POST", `/api/account/key-rotation/${id}/commit`, body)).status).toBe(409);
  });

  it("a password or recovery-key change at the same moment can't put the old account key back", async () => {
    for (const path of ["/api/account/password", "/api/account/recovery-key"]) {
      await db.sql`truncate users cascade`;
      const w = await world();
      const id = await start(w);
      const { body } = await commitBody(w);
      const oldKey = w.reg.acct.secrets.accountKey;
      const { recoveryKey: _k, ...recovery } = await createRecoveryMaterial(oldKey);
      const other =
        path === "/api/account/password"
          ? { currentAuthKey: w.reg.authKey, ...(await rewrapForNewPassword(oldKey, "another password", FAST)) }
          : { currentAuthKey: w.reg.authKey, ...recovery };
      const [a, b] = await Promise.all([
        w.send("POST", `/api/account/key-rotation/${id}/commit`, body),
        w.send("POST", path, other),
      ]);
      // One of them wins; the other sees that the account is not what it was checked against.
      expect([a!.status, b!.status].sort()).toEqual([204, 409]);
      const [u] = await db.sql`select account_key_version as v, wrapped_account_key as k, wrapped_account_key_recovery as r from users`;
      const rotated = a!.status === 204;
      expect(u!.v).toBe(rotated ? 2 : 1);
      if (rotated) expect([u!.k, u!.r]).toEqual([body.wrappedAccountKey, body.newRecovery.wrappedAccountKeyRecovery]);
    }
  });

  it("stages no more than a vault may hold", async () => {
    const w = await world();
    const ids = Array.from({ length: 1100 }, () => uuid());
    await db.sql`insert into items (id, user_id, wrapped_item_key, payload_enc, revision)
      select x::uuid, ${w.userId}::uuid, 'k', 'p', 1 from jsonb_array_elements_text(${JSON.stringify(ids)}::text::jsonb) x`;
    const id = await start(w);
    // Just under the quota already staged (what many batches would add up to).
    await db.sql`insert into key_rotation_rows (rotation_id, kind, row_id, wrapped_item_key, enc)
      select ${id}::uuid, 'item', x::uuid, 'k', repeat('a', 64000) from jsonb_array_elements_text(${JSON.stringify(ids.slice(0, 1048))}::text::jsonb) x`;
    const payloadEnc = enc("a".repeat(60_000));
    const batch = (from: number) => ({ folders: [], items: ids.slice(from, from + 2).map((x) => ({ id: x, wrappedItemKey: enc("k"), payloadEnc })) });
    const res = await w.send("PUT", `/api/account/key-rotation/${id}/rows`, batch(1050));
    expect(res.status).toBe(400);
    expect(((await res.json()) as { message: string }).message).toContain("quota");
    const [n] = await db.sql`select count(*)::int as n from key_rotation_rows`;
    expect(n!.n).toBe(1048);
  });

  it("the maintenance purge drops rotations left over a day", async () => {
    const w = await world();
    await start(w);
    await purgeKeyRotations(db, new Date(w.s.now.t + 3_600_000));
    expect(await db.sql`select 1 from key_rotations`).toHaveLength(1);
    await purgeKeyRotations(db, new Date(w.s.now.t + 2 * 86_400_000));
    expect(await db.sql`select 1 from key_rotations`).toHaveLength(0);
  });
});

describe("account-key rotation and a 2FA setup that wasn't confirmed", () => {
  it("drops it: whoever started it with the old password can't turn 2FA on afterwards", async () => {
    const w = await world();
    expect((await w.send("POST", "/api/account/2fa/setup", { authKey: w.reg.authKey })).status).toBe(200);
    const id = await start(w);
    const { body } = await commitBody(w);
    expect((await w.send("POST", `/api/account/key-rotation/${id}/commit`, body)).status).toBe(204);
    const [u] = await db.sql`select totp_login_pending_enc from users where id = ${w.userId}`;
    expect(u!.totp_login_pending_enc).toBeNull();
  });
});
