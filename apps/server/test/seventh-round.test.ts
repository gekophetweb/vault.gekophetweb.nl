import { describe, expect, it } from "vitest";
import { v7 as uuid } from "uuid";
import { MAX_ITEMS_PER_USER } from "@vault/api-client";
import { createRecoveryMaterial, generateTotp } from "@vault/core";
import { SESSION_WRONG_SECRETS } from "../src/security/guard.js";
import { EMAIL, bearer, loginBody, newUser, registerAndVerify, setup, type Setup } from "./helpers/auth.js";
import { withTestDb } from "./helpers/db.js";
import { call, makeTeam } from "./helpers/team.js";

// Security review 2026-12-25, seventh round: sign-in and accounts.
const { db } = withTestDb();
const OWNER = "owner@example.com";
const enc = "v1.AAAAAAAAAAAAAAAA.xx";
const net = (ip: string) => ({ "cf-connecting-ip": ip });
const codeOf = async (res: Response) => `${res.status} ${((await res.json().catch(() => ({}))) as { code?: string }).code ?? ""}`;
const mails = (s: Setup, subject: string) => s.mailer.sent.filter((m) => m.subject === subject);

const signIn = async (s: Setup, authKey: string, totpCode?: string) => {
  const res = await s.post("/api/auth/login", loginBody(authKey, OWNER, totpCode));
  expect(res.status).toBe(200);
  const t = (await res.json()) as { accessToken: string; signOutToken: string };
  return { auth: bearer(t.accessToken), id: t.signOutToken.split(".")[0]! };
};
const works = async (s: Setup, auth: Record<string, string>) => (await call(s, "GET", "/api/account/sessions", auth)).status === 200;

describe("ending another session", () => {
  /** A session that was stolen, and one the owner starts a minute later. */
  const stolen = async (s: Setup) => {
    const u = await newUser(s, OWNER);
    const thief = await signIn(s, u.authKey);
    s.now.t += 60_000;
    return { u, thief, owner: await signIn(s, u.authKey) };
  };
  const end = (s: Setup, auth: Record<string, string>, id: string) => call(s, "DELETE", `/api/account/sessions/${id}`, auth);
  const endWith = (s: Setup, auth: Record<string, string>, id: string, body: unknown) => call(s, "POST", `/api/account/sessions/${id}/revoke`, auth, body);

  it("that started later needs the password, so a stolen session can't keep the owner out", async () => {
    const s = setup(db);
    const { thief, owner } = await stolen(s);
    expect(await codeOf(await end(s, thief.auth, owner.id))).toBe("403 password_required");
    expect(await works(s, owner.auth)).toBe(true);
    // The owner, who signed in last, ends the stolen one without more.
    expect((await end(s, owner.auth, thief.id)).status).toBe(204);
    expect(await works(s, thief.auth)).toBe(false);
  });

  it("that started later works with the password, and not with a wrong one", async () => {
    const s = setup(db);
    const { u, thief: older, owner: newer } = await stolen(s);
    const wrong = Buffer.alloc(32, 9).toString("base64url");
    expect(await codeOf(await endWith(s, older.auth, newer.id, { authKey: wrong }))).toBe("401 invalid_credentials");
    expect(await works(s, newer.auth)).toBe(true);
    expect((await endWith(s, older.auth, newer.id, { authKey: u.authKey })).status).toBe(204);
    expect(await works(s, newer.auth)).toBe(false);
    expect((await endWith(s, older.auth, newer.id, { authKey: u.authKey })).status).toBe(404);
  });

  it("that started later needs the two-factor code as well when it is on", async () => {
    const s = setup(db);
    const u = await newUser(s, OWNER);
    const setupRes = await s.post("/api/account/2fa/setup", { authKey: u.authKey }, u.auth);
    const { secret } = (await setupRes.json()) as { secret: string };
    const code = () => generateTotp({ secret, algorithm: "SHA1", digits: 6, period: 30 }, s.now.t);
    expect((await s.post("/api/account/2fa/enable", { code: await code() }, u.auth)).status).toBe(204);
    s.now.t += 60_000;
    const older = await signIn(s, u.authKey, await code());
    s.now.t += 60_000;
    const newer = await signIn(s, u.authKey, await code());
    s.now.t += 60_000;
    expect(await codeOf(await endWith(s, older.auth, newer.id, { authKey: u.authKey }))).toBe("401 totp_required");
    expect((await endWith(s, older.auth, newer.id, { authKey: u.authKey, totpCode: await code() })).status).toBe(204);
  });

  it("of someone else's account is not found, with or without the password", async () => {
    const s = setup(db);
    const { u, owner } = await stolen(s);
    const other = await newUser(s, "other@example.com");
    const { sessions } = (await (await call(s, "GET", "/api/account/sessions", other.auth)).json()) as { sessions: { id: string }[] };
    expect((await end(s, owner.auth, sessions[0]!.id)).status).toBe(404);
    expect((await endWith(s, owner.auth, sessions[0]!.id, { authKey: u.authKey })).status).toBe(404);
    expect(await works(s, other.auth)).toBe(true);
  });
});

describe("the mail about a sign-in from a new network", () => {
  it("still goes out after a sign-in there with a control character in the device name", async () => {
    const s = setup(db);
    const { authKey } = await registerAndVerify(s);
    expect((await s.post("/api/auth/login", loginBody(authKey), net("198.51.100.1"))).status).toBe(200);
    const first = await s.post("/api/auth/login", { ...loginBody(authKey), deviceName: "Pixel\u0000 9\u202e" }, net("203.0.113.9"));
    expect((await s.post("/api/auth/login", loginBody(authKey), net("203.0.113.9"))).status).toBe(200);
    expect(mails(s, "New sign-in to your vault")).toHaveLength(1);
    // Such a name is stored as one plain line.
    expect(first.status).toBe(200);
    const names = await db.sql`select device_name as n from sessions order by created_at, id`;
    expect(names.map((r) => r.n as string)).toContain("Pixel 9");
  });

  it("goes out for the next sign-in when the first one could not be stored", async () => {
    const s = setup(db);
    const { authKey } = await registerAndVerify(s);
    expect((await s.post("/api/auth/login", loginBody(authKey), net("198.51.100.1"))).status).toBe(200);
    await db.sql.unsafe("alter table sessions add constraint refuse_probe check (device_name <> 'probe')");
    try {
      expect((await s.post("/api/auth/login", { ...loginBody(authKey), deviceName: "probe" }, net("203.0.113.9"))).status).toBe(500);
    } finally {
      await db.sql.unsafe("alter table sessions drop constraint refuse_probe");
    }
    expect((await s.post("/api/auth/login", loginBody(authKey), net("203.0.113.9"))).status).toBe(200);
    expect(mails(s, "New sign-in to your vault").map((m) => m.to)).toEqual([EMAIL.toLowerCase()]);
  });
});

describe("wrong master passwords in one session", () => {
  let n = 0;
  const wrong = () => Buffer.from(String(n++).padStart(32, "0")).toString("base64url");
  /** Each try from another network, over the routes that ask for the password. */
  const from = (auth: Record<string, string>) => ({ ...auth, ...net(`2001:db8:77:${(n % 65_536).toString(16)}::1`) });
  const MAIL = "A device was signed out of your vault";

  it("end that session after a few, tell the owner once, and leave the other sessions alone", async () => {
    const s = setup(db);
    const u = await newUser(s, OWNER);
    const thief = await signIn(s, u.authKey);
    const team = await makeTeam(s, { ...u, auth: thief.auth });
    const { recoveryKey: _, ...rec } = await createRecoveryMaterial(new Uint8Array(32).fill(5));
    const routes = [
      () => s.post("/api/account/recovery-key", { currentAuthKey: wrong(), ...rec }, from(thief.auth)),
      () => s.post("/api/account/2fa/setup", { authKey: wrong() }, from(thief.auth)),
      () => call(s, "DELETE", `/api/teams/${team.id}`, from(thief.auth), { authKey: wrong() }),
    ];
    let checked = 0;
    for (let i = 0; i < 40; i++) if ((await codeOf(await routes[i % 3]!())) === "401 invalid_credentials") checked++;
    expect(checked).toBe(SESSION_WRONG_SECRETS);
    expect(await works(s, thief.auth)).toBe(false);
    expect(mails(s, MAIL).map((m) => m.to)).toEqual([OWNER]);
    expect(await works(s, u.auth)).toBe(true);
    expect((await s.post("/api/account/2fa/setup", { authKey: u.authKey }, u.auth)).status).toBe(200);
  });

  it("sent many at once aren't checked more often", async () => {
    const s = setup(db);
    const u = await newUser(s, OWNER);
    const thief = await signIn(s, u.authKey);
    let checked = 0;
    // Only a few are hashed at a time (the rest is answered 429), so in a few waves.
    for (let wave = 0; wave < 8 && (await works(s, thief.auth)); wave++) {
      s.now.t += 61_000;
      const all = await Promise.all(Array.from({ length: 20 }, async () => codeOf(await s.post("/api/account/2fa/setup", { authKey: wrong() }, from(thief.auth)))));
      checked += all.filter((x) => x === "401 invalid_credentials").length;
    }
    expect(await works(s, thief.auth)).toBe(false);
    expect(checked).toBeGreaterThan(0);
    expect(checked).toBeLessThanOrEqual(SESSION_WRONG_SECRETS);
    expect(mails(s, MAIL)).toHaveLength(1);
  });

  it("aren't forgotten by requests that check no password", async () => {
    const s = setup(db);
    const u = await newUser(s, OWNER);
    const thief = await signIn(s, u.authKey);
    let checked = 0;
    for (let i = 0; i < 14; i++) {
      if ((await codeOf(await s.post("/api/account/2fa/setup", { authKey: wrong() }, from(thief.auth)))) === "401 invalid_credentials") checked++;
      // "Start setup first": no failure, and no password either.
      await s.post("/api/account/2fa/enable", { code: "000000" }, from(thief.auth));
    }
    expect(checked).toBe(SESSION_WRONG_SECRETS);
  });

  it("a few typos cost the owner nothing", async () => {
    const s = setup(db);
    const u = await newUser(s, OWNER);
    for (let i = 0; i < 4; i++) expect((await s.post("/api/account/2fa/setup", { authKey: wrong() }, u.auth)).status).toBe(401);
    expect((await s.post("/api/account/2fa/setup", { authKey: u.authKey }, u.auth)).status).toBe(200);
    expect(await works(s, u.auth)).toBe(true);
    expect(mails(s, MAIL)).toHaveLength(0);
  });
});

describe("a personal vault filled with junk", () => {
  const add = (s: Setup, auth: Record<string, string>, id = uuid(), body: object = {}) =>
    call(s, "PUT", `/api/items/${id}`, auth, { baseRevision: null, folderId: null, wrappedItemKey: enc, payloadEnc: enc, accountKeyVersion: 1, ...body });
  const empty = (s: Setup, auth: Record<string, string>, body: unknown) => call(s, "POST", "/api/account/empty-trash", auth, body);
  type Sync = { revision: number; epoch: string; reset: boolean; items: { id: string }[]; folders: { id: string }[] };
  const sync = async (s: Setup, auth: Record<string, string>, q = "") => (await (await call(s, "GET", `/api/sync${q}`, auth)).json()) as Sync;

  it("is emptied with the password: the trash, and the items and folders the owner names", async () => {
    const s = setup(db);
    const u = await newUser(s, OWNER);
    const [keep, junk, folder, junkFolder] = [uuid(), uuid(), uuid(), uuid()];
    for (const id of [folder, junkFolder]) expect((await call(s, "PUT", `/api/folders/${id}`, u.auth, { parentId: null, nameEnc: enc, baseRevision: null, accountKeyVersion: 1 })).status).toBe(201);
    expect((await add(s, u.auth, keep, { folderId: junkFolder })).status).toBe(201);
    expect((await add(s, u.auth, junk)).status).toBe(201);
    await db.sql`insert into items (id, user_id, wrapped_item_key, payload_enc, revision, deleted_at)
      select gen_random_uuid(), ${u.userId}::uuid, ${enc}, ${enc}, 1, now() from generate_series(1, ${MAX_ITEMS_PER_USER - 2})`;
    expect(await codeOf(await add(s, u.auth))).toBe("400 validation");
    const before = await sync(s, u.auth);

    // Not with a session alone, or a wrong password: a thief could destroy what the owner wants back.
    expect((await empty(s, u.auth, {})).status).toBe(400);
    expect((await empty(s, u.auth, { authKey: Buffer.alloc(32, 9).toString("base64url") })).status).toBe(401);
    expect(await codeOf(await add(s, u.auth))).toBe("400 validation");

    const res = await empty(s, u.auth, { authKey: u.authKey, itemIds: [junk], folderIds: [junkFolder] });
    expect(await res.json()).toEqual({ removed: MAX_ITEMS_PER_USER });
    expect((await add(s, u.auth)).status).toBe(201);
    // Every device hears of it: a later sync starts over instead of sending what changed.
    const after = await sync(s, u.auth, `?since=${before.revision}&epoch=${before.epoch}`);
    expect(after.reset).toBe(true);
    expect(after.items.map((i) => i.id)).toContain(keep);
    expect(after.items.map((i) => i.id)).not.toContain(junk);
    expect(after.folders.map((f) => f.id)).toEqual([folder]);
    expect((after.items.find((i) => i.id === keep) as { folderId?: string | null }).folderId).toBeNull();
  });

  it("deletes no named items for a device that has not heard of a new account key: it can't open any of them", async () => {
    const s = setup(db);
    const u = await newUser(s, OWNER);
    const good = uuid();
    expect((await add(s, u.auth, good)).status).toBe(201);
    await db.sql`update users set account_key_version = 2`;
    expect(await codeOf(await empty(s, u.auth, { authKey: u.authKey, itemIds: [good], accountKeyVersion: 1 }))).toBe("409 account_key_changed");
    expect(await codeOf(await empty(s, u.auth, { authKey: u.authKey, itemIds: [good] }))).toBe("426 upgrade_required");
    expect((await sync(s, u.auth)).items.map((i) => i.id)).toEqual([good]);
    expect((await empty(s, u.auth, { authKey: u.authKey, itemIds: [good], accountKeyVersion: 2 })).status).toBe(200);
    expect((await sync(s, u.auth)).items).toEqual([]);
  });

  it("leaves teams and other people's vaults alone, whatever ids are named", async () => {
    const s = setup(db);
    const u = await newUser(s, OWNER);
    const other = await newUser(s, "other@example.com");
    const team = await makeTeam(s, u);
    const [mine, theirs, trashed] = [uuid(), uuid(), uuid()];
    for (const id of [mine, trashed]) expect((await add(s, u.auth, id, { teamId: team.id, keyVersion: 1, accountKeyVersion: undefined })).status).toBe(201);
    expect((await call(s, "DELETE", `/api/items/${trashed}`, u.auth, { teamId: team.id })).status).toBe(200);
    expect((await add(s, other.auth, theirs)).status).toBe(201);
    const res = await empty(s, u.auth, { authKey: u.authKey, itemIds: [mine, theirs, trashed] });
    expect(await res.json()).toEqual({ removed: 0 });
    expect(Number((await db.sql`select count(*) as n from items`)[0]!.n)).toBe(3);
  });
});
