import { createHash } from "node:crypto";
import { decode, sign } from "hono/jwt";
import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_KDF,
  createAccount,
  deriveLoginKeys,
  deriveRecoveryAuth,
  fromB64url,
  openAccountKey,
  rewrapForNewPassword,
  unlockAccount,
  type KdfParams,
} from "@vault/core";
import { createApp } from "../src/app.js";
import { SIGNUP_MAILS_PER_DAY, SIGNUP_MAILS_PER_NETWORK, purgeSignups } from "../src/auth/routes.js";
import { MemoryMailer } from "../src/mail/mailer.js";
import { testConfig } from "./helpers/config.js";
import { withTestDb } from "./helpers/db.js";

const FAST: KdfParams = { alg: "argon2id", memoryKiB: 1024, iterations: 1, parallelism: 1 };
const PASSWORD = "correct horse battery staple";
const EMAIL = "Alice@Example.com";

const { db } = withTestDb();

function setup(now = { t: Date.parse("2026-01-01T00:00:00Z") }) {
  const mailer = new MemoryMailer();
  // FAST and its successor stand in for the KDF settings the apps have shipped.
  const config = testConfig({ kdfMin: { memoryKiB: 1024, iterations: 1 }, shippedKdfs: [FAST, { ...FAST, iterations: 2 }] });
  const app = createApp({ config, db, mailer, clock: () => new Date(now.t) });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    app.request(path, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  return { app, mailer, post, now };
}

async function makeAccount(email = EMAIL, password = PASSWORD, kdf: KdfParams = FAST) {
  const acct = await createAccount(password, kdf);
  const recoveryAuth = await deriveRecoveryAuth(acct.secrets.recoveryKey);
  return { acct, body: { email, ...acct.registration, recoveryAuth } };
}

const tokenFrom = (text: string): string => {
  const m = /verify\?token=([A-Za-z0-9_-]+)/.exec(text);
  if (!m) throw new Error("no token in mail");
  return m[1]!;
};

async function registerAndVerify(s: ReturnType<typeof setup>, email = EMAIL) {
  const made = await makeAccount(email);
  const reg = await s.post("/api/auth/register", made.body);
  expect(reg.status).toBe(201);
  const token = tokenFrom(s.mailer.sent.at(-1)!.text);
  expect((await s.post("/api/auth/verify-email", { token, authKey: made.acct.registration.authKey })).status).toBe(204);
  return { ...made, token };
}

const loginBody = (authKey: string, email = EMAIL) => ({
  email,
  authKey,
  deviceName: "test browser",
  deviceType: "web",
});

describe("auth: register, verify, prelogin, login", () => {
  it("full flow: login returns tokens and the wrapped key, which the password opens", async () => {
    const s = setup();
    const { acct } = await registerAndVerify(s);

    const pre = await s.post("/api/auth/prelogin", { email: EMAIL });
    expect(pre.status).toBe(200);
    const { kdf, salt } = (await pre.json()) as { kdf: KdfParams; salt: string };
    expect(kdf).toEqual(FAST);
    expect(salt).toBe(acct.registration.salt);

    const keys = await deriveLoginKeys(PASSWORD, salt, kdf);
    const res = await s.post("/api/auth/login", loginBody(keys.authKey));
    expect(res.status).toBe(200);
    const out = (await res.json()) as {
      accessToken: string;
      refreshToken: string;
      wrappedAccountKey: string;
      userId: string;
    };
    expect(out.wrappedAccountKey).toBe(acct.registration.wrappedAccountKey);
    expect(out.accessToken.length).toBeGreaterThan(20);
    expect(out.refreshToken.length).toBeGreaterThan(20);
    expect(await openAccountKey(keys.wrapKey, out.wrappedAccountKey)).toEqual(acct.secrets.accountKey);
    const un = await unlockAccount(PASSWORD, salt, kdf, out.wrappedAccountKey);
    expect(un.accountKey).toEqual(acct.secrets.accountKey);

    const { payload } = decode(out.accessToken);
    expect(payload.sub).toBe(out.userId);
    expect(typeof payload.sid).toBe("string");
    expect(payload.exp).toBe(Math.floor(s.now.t / 1000) + 15 * 60);
  });

  it("never stores the raw authKey, recoveryAuth or tokens", async () => {
    const s = setup();
    const { acct, body, token } = await registerAndVerify(s);
    const [user] = await db.sql`select * from users`;
    expect(user!.auth_hash).toMatch(/^\$argon2id\$/);
    expect(user!.recovery_auth_hash).toMatch(/^\$argon2id\$/);
    expect(user!.auth_hash).not.toContain(acct.registration.authKey);
    expect(user!.recovery_auth_hash).not.toContain(body.recoveryAuth);
    expect(user!.email).toBe("alice@example.com");
    const [et] = await db.sql`select * from email_tokens`;
    expect(et!.token_hash).toBe(createHash("sha256").update(fromB64url(token)).digest("hex"));
    expect(et!.token_hash).not.toBe(token);
    expect(et!.purpose).toBe("verify");

    const login = await s.post("/api/auth/login", loginBody(acct.registration.authKey));
    const { refreshToken } = (await login.json()) as { refreshToken: string };
    const [sess] = await db.sql`select * from sessions`;
    expect(sess!.refresh_token_hash).not.toBe(refreshToken);
    expect(sess!.refresh_token_hash).toBe(
      createHash("sha256").update(fromB64url(refreshToken.split(".")[1]!)).digest("hex"),
    );
    expect(refreshToken.split(".")[0]).toBe(sess!.id);
  });

  it("wrong authKey -> 401 invalid_credentials and login_failed is audited", async () => {
    const s = setup();
    await registerAndVerify(s);
    const res = await s.post("/api/auth/login", loginBody("d3JvbmcK"), { "cf-connecting-ip": "203.0.113.9" });
    expect(res.status).toBe(401);
    expect(((await res.json()) as { code: string }).code).toBe("invalid_credentials");
    // Written without holding up the answer.
    await vi.waitFor(async () => expect(await db.sql`select 1 from audit_log where event = 'login_failed'`).toHaveLength(1));
    const rows = await db.sql`select * from audit_log where event = 'login_failed'`;
    expect(rows[0]!.ip_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(rows[0]!.ip_hash).not.toContain("203.0.113.9");
  });

  it("unknown email -> the same 401 invalid_credentials", async () => {
    const s = setup();
    const res = await s.post("/api/auth/login", loginBody("d3JvbmcK", "nobody@x.com"));
    expect(res.status).toBe(401);
    expect(((await res.json()) as { code: string }).code).toBe("invalid_credentials");
  });

  it("successful login is audited", async () => {
    const s = setup();
    const { acct } = await registerAndVerify(s);
    await s.post("/api/auth/login", loginBody(acct.registration.authKey));
    expect(await db.sql`select 1 from audit_log where event = 'login'`).toHaveLength(1);
  });

  it("prelogin for an unknown email is stable per email and differs between emails", async () => {
    const s = setup();
    const get = async (email: string) =>
      (await (await s.post("/api/auth/prelogin", { email })).json()) as { kdf: KdfParams; salt: string };
    const a1 = await get("nobody@x.com");
    const a2 = await get("Nobody@X.com");
    const b = await get("nobody2@x.com");
    expect(a1.kdf).toEqual(DEFAULT_KDF);
    expect(a1.salt).toBe(a2.salt);
    expect(a1.salt).not.toBe(b.salt);
    expect(fromB64url(a1.salt)).toHaveLength(16);
  });

  it("prelogin for an unknown email answers the KDF most accounts have, not the built-in default (security review)", async () => {
    const s = setup();
    // FAST stands in for accounts made before a default bump: the bumped default would set unknown emails apart.
    await registerAndVerify(s);
    const pre = (await (await s.post("/api/auth/prelogin", { email: "nobody@x.com" })).json()) as { kdf: KdfParams };
    expect(pre.kdf).toEqual(FAST);
    // Refreshed now and then, not per request (a count of all accounts each time would be a cheap load to cause).
    await db.sql`update users set kdf_params = ${JSON.stringify({ ...FAST, iterations: 2 })}::jsonb`;
    const soon = (await (await s.post("/api/auth/prelogin", { email: "nobody@x.com" })).json()) as { kdf: KdfParams };
    expect(soon.kdf).toEqual(FAST);
    s.now.t += 3_600_000 + 1000;
    const later = (await (await s.post("/api/auth/prelogin", { email: "nobody@x.com" })).json()) as { kdf: KdfParams };
    expect(later.kdf).toEqual({ ...FAST, iterations: 2 });
  });

  it("prelogin never answers an unknown email with a KDF no app has shipped, however many accounts have it", async () => {
    const s = setup();
    await registerAndVerify(s);
    // Someone confirms more accounts than there are real ones, on settings of their own, to make the real ones stand out.
    for (const email of ["m1@evil.example", "m2@evil.example", "m3@evil.example"]) {
      const { acct, body } = await makeAccount(email, PASSWORD, { ...FAST, memoryKiB: 1025 });
      expect((await s.post("/api/auth/register", body)).status).toBe(201);
      const token = tokenFrom(s.mailer.sent.at(-1)!.text);
      expect((await s.post("/api/auth/verify-email", { token, authKey: acct.registration.authKey })).status).toBe(204);
    }
    const kdfOf = async (email: string) => ((await (await s.post("/api/auth/prelogin", { email })).json()) as { kdf: KdfParams }).kdf;
    expect(await kdfOf("nobody@x.com")).toEqual(await kdfOf(EMAIL));
  });

  it("an unconfirmed sign-up answers like an unknown email: prelogin and login don't tell if it had an account", async () => {
    const s = setup();
    const pre = async () => (await s.post("/api/auth/prelogin", { email: EMAIL })).json();
    const unknown = await pre();
    const { acct, body } = await makeAccount();
    await s.post("/api/auth/register", body);
    expect(await pre()).toEqual(unknown);
    const res = await s.post("/api/auth/login", loginBody(acct.registration.authKey));
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ code: "invalid_credentials", message: "Invalid email or password" });
    expect(await db.sql`select 1 from audit_log`).toHaveLength(0);
  });

  it("unverified account with a wrong password still gets invalid_credentials", async () => {
    const s = setup();
    const { body } = await makeAccount();
    await s.post("/api/auth/register", body);
    const res = await s.post("/api/auth/login", loginBody("d3JvbmcK"));
    expect(res.status).toBe(401);
  });

  it("duplicate registration returns 201, creates no second user and mails an 'already have an account' notice", async () => {
    const s = setup();
    await registerAndVerify(s);
    const again = await makeAccount();
    const res = await s.post("/api/auth/register", again.body);
    expect(res.status).toBe(201);
    expect(await db.sql`select 1 from users`).toHaveLength(1);
    const last = s.mailer.sent.at(-1)!;
    expect(last.to).toBe("alice@example.com");
    expect(last.text).toMatch(/already have an account/i);
    expect(last.text).not.toMatch(/verify\?token=/);
  });

  it("re-registering an unverified email gives a second link with its own credentials; the first one confirmed wins", async () => {
    const s = setup();
    const first = await makeAccount();
    expect((await s.post("/api/auth/register", first.body)).status).toBe(201);
    const oldToken = tokenFrom(s.mailer.sent.at(-1)!.text);
    const second = await makeAccount(EMAIL, "another password entirely");
    const res = await s.post("/api/auth/register", second.body);
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({});
    expect(await db.sql`select 1 from users`).toHaveLength(1);
    const newToken = tokenFrom(s.mailer.sent.at(-1)!.text);
    expect(newToken).not.toBe(oldToken);
    const secondKey = second.acct.registration.authKey;
    // Each link belongs to its own sign-up: the old one doesn't take the second key, and stays usable until then.
    expect((await s.post("/api/auth/verify-email", { token: oldToken, authKey: secondKey })).status).toBe(401);
    expect((await s.post("/api/auth/verify-email", { token: newToken, authKey: secondKey })).status).toBe(204);
    // Confirmed: the other sign-up's link is void.
    expect((await s.post("/api/auth/verify-email", { token: oldToken, authKey: first.acct.registration.authKey })).status).toBe(400);
    expect((await s.post("/api/auth/login", loginBody(first.acct.registration.authKey))).status).toBe(401);
    const ok = await s.post("/api/auth/login", loginBody(second.acct.registration.authKey));
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { wrappedAccountKey: string }).wrappedAccountKey).toBe(
      second.acct.registration.wrappedAccountKey,
    );
  });

  it("register still returns 201 when the mailer throws, and can be repeated to get a new link", async () => {
    const s = setup();
    const failing = { send: async () => { throw new Error("smtp down"); } };
    const app = createApp({
      config: testConfig({ kdfMin: { memoryKiB: 1024, iterations: 1 } }),
      db,
      mailer: failing,
      clock: () => new Date(s.now.t),
    });
    const { body } = await makeAccount();
    const post = () =>
      app.request("/api/auth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    expect((await post()).status).toBe(201);
    expect((await post()).status).toBe(201);
    expect(await db.sql`select 1 from users`).toHaveLength(1);
  });

  it("verify-email for an already-verified account is refused with 400 and changes nothing", async () => {
    const s = setup();
    const { token, acct } = await registerAndVerify(s);
    const [before] = await db.sql`select email_verified_at from users`;
    expect((await s.post("/api/auth/verify-email", { token, authKey: acct.registration.authKey })).status).toBe(400);
    const [after] = await db.sql`select email_verified_at from users`;
    expect(after!.email_verified_at).toEqual(before!.email_verified_at);
  });

  it("rejects KDF params below the configured minimum", async () => {
    const s = setup();
    const { body } = await makeAccount();
    const res = await s.post("/api/auth/register", { ...body, kdf: { ...FAST, memoryKiB: 512 } });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe("validation");
    expect(await db.sql`select 1 from users`).toHaveLength(0);
  });

  it("rejects malformed bodies and short salts with 400 validation", async () => {
    const s = setup();
    const { body } = await makeAccount();
    for (const bad of [{}, { ...body, email: "nope" }, { ...body, recoveryAuth: undefined }, { ...body, salt: "AAAA" }]) {
      const res = await s.post("/api/auth/register", bad);
      expect(res.status).toBe(400);
      expect(((await res.json()) as { code: string }).code).toBe("validation");
    }
    const send = (headers: Record<string, string>) => s.app.request("/api/auth/login", { method: "POST", headers, body: "not json" });
    expect((await send({ "content-type": "application/json" })).status).toBe(400);
    // Not said to be JSON: refused before it is read (sixth-round.test.ts).
    expect((await send({})).status).toBe(415);
  });

  it("verification token is single-use, expires after 24h, and unknown tokens fail", async () => {
    const s = setup();
    const { token, acct } = await registerAndVerify(s);
    const authKey = acct.registration.authKey;
    expect((await s.post("/api/auth/verify-email", { token, authKey })).status).toBe(400);
    expect((await s.post("/api/auth/verify-email", { token: "bogus", authKey })).status).toBe(400);

    const s2 = setup();
    const bob = await makeAccount("bob@example.com");
    await s2.post("/api/auth/register", bob.body);
    const t2 = tokenFrom(s2.mailer.sent.at(-1)!.text);
    s2.now.t += 24 * 3600 * 1000 + 1000;
    expect((await s2.post("/api/auth/verify-email", { token: t2, authKey: bob.acct.registration.authKey })).status).toBe(400);
  });

  it("verify-email needs the login key of the sign-up: a wrong key is 401 and leaves the link usable", async () => {
    const s = setup();
    const made = await makeAccount();
    await s.post("/api/auth/register", made.body);
    const token = tokenFrom(s.mailer.sent.at(-1)!.text);
    expect((await s.post("/api/auth/verify-email", { token })).status).toBe(400);
    const wrong = await s.post("/api/auth/verify-email", { token, authKey: "d3JvbmcK" });
    expect(wrong.status).toBe(401);
    expect(((await wrong.json()) as { code: string }).code).toBe("invalid_credentials");
    const [u] = await db.sql`select email_verified_at from users`;
    expect(u!.email_verified_at).toBeNull();
    expect((await s.post("/api/auth/verify-email", { token, authKey: made.acct.registration.authKey })).status).toBe(204);
  });

  it("wrong passwords for one link are counted from every network: past five it is locked for a while (sixth review)", async () => {
    const s = setup();
    const made = await makeAccount();
    await s.post("/api/auth/register", made.body);
    const token = tokenFrom(s.mailer.sent.at(-1)!.text);
    for (let i = 0; i < 5; i++) {
      const r = await s.post("/api/auth/verify-email", { token, authKey: "d3JvbmcK" }, { "cf-connecting-ip": `198.51.${i}.9` });
      expect(r.status).toBe(401);
    }
    const locked = await s.post("/api/auth/verify-email", { token, authKey: made.acct.registration.authKey }, { "cf-connecting-ip": "198.51.20.9" });
    expect(locked.status).toBe(423);
    s.now.t += 3_600_000;
    expect((await s.post("/api/auth/verify-email", { token, authKey: made.acct.registration.authKey })).status).toBe(204);
  });

  it("a victim can't confirm a sign-up a squatter put over theirs", async () => {
    const s = setup();
    const victim = await makeAccount();
    await s.post("/api/auth/register", victim.body);
    const squatter = await makeAccount(EMAIL, "the squatter's own password");
    await s.post("/api/auth/register", squatter.body);
    const squatterLink = tokenFrom(s.mailer.sent.at(-1)!.text);
    // The victim opens the newest mail and types their own password.
    const res = await s.post("/api/auth/verify-email", { token: squatterLink, authKey: victim.acct.registration.authKey });
    expect(res.status).toBe(401);
    const [u] = await db.sql`select email_verified_at from users`;
    expect(u!.email_verified_at).toBeNull();
    // The victim's own link still works with their own password; the squatter's is void after that.
    const victimLink = tokenFrom(s.mailer.sent.at(-2)!.text);
    expect((await s.post("/api/auth/verify-email", { token: victimLink, authKey: victim.acct.registration.authKey })).status).toBe(204);
    expect((await s.post("/api/auth/verify-email", { token: squatterLink, authKey: squatter.acct.registration.authKey })).status).toBe(400);
    expect((await s.post("/api/auth/login", loginBody(victim.acct.registration.authKey))).status).toBe(200);
  });

  it("a second sign-up can be confirmed as the app does it: with the settings its own link gives", async () => {
    const s = setup();
    await s.post("/api/auth/register", (await makeAccount(EMAIL, "someone who signed up first")).body);
    const owner = await makeAccount();
    await s.post("/api/auth/register", owner.body);
    const token = tokenFrom(s.mailer.sent.at(-1)!.text);
    const params = await s.post("/api/auth/verify-email/params", { token });
    expect(params.status).toBe(200);
    const { kdf, salt } = (await params.json()) as { kdf: KdfParams; salt: string };
    const { authKey } = await deriveLoginKeys(PASSWORD, salt, kdf);
    expect((await s.post("/api/auth/verify-email", { token, authKey })).status).toBe(204);
    expect((await s.post("/api/auth/login", loginBody(authKey))).status).toBe(200);
    // Used: the link tells nothing any more, and neither does one that never was.
    expect((await s.post("/api/auth/verify-email/params", { token })).status).toBe(400);
    expect((await s.post("/api/auth/verify-email/params", { token: "bogus" })).status).toBe(400);
    // Nobody's wrapped keys stay behind on the links.
    expect(await db.sql`select 1 from email_tokens where pending is not null or used_at is null`).toHaveLength(0);
  });

  it("an address gets a limited number of sign-up mails a day; the owner's link keeps working", async () => {
    const s = setup();
    const owner = await makeAccount();
    await s.post("/api/auth/register", owner.body);
    const ownerLink = tokenFrom(s.mailer.sent.at(-1)!.text);
    const squatter = await makeAccount(EMAIL, "the squatter's own password");
    const from = (ip: string) => s.post("/api/auth/register", squatter.body, { "cf-connecting-ip": ip });
    // One network: its own share, then a refusal that says so, without a mail.
    for (let i = 0; i < SIGNUP_MAILS_PER_NETWORK; i++) expect((await from("198.51.100.1")).status).toBe(201);
    expect(s.mailer.sent).toHaveLength(1 + SIGNUP_MAILS_PER_NETWORK);
    s.now.t += 2 * 3600_000; // past the route's own hourly limit
    const over = await from("198.51.100.1");
    expect([over.status, (await over.json()).code]).toEqual([429, "mail_limit"]);
    expect(s.mailer.sent).toHaveLength(1 + SIGNUP_MAILS_PER_NETWORK);
    // Many networks: the address' share; IPv6 counts by /48.
    for (let i = 0; i < 2; i++) expect((await from(`2001:db8:1:${i}::1`)).status).toBe(201);
    for (let i = 2; i < SIGNUP_MAILS_PER_DAY - SIGNUP_MAILS_PER_NETWORK - 1; i++) expect((await from(`203.0.113.${i + 1}`)).status).toBe(201);
    expect(s.mailer.sent).toHaveLength(SIGNUP_MAILS_PER_DAY);
    // Past it, a network that has had none gets one more; one that had one doesn't.
    expect((await from("203.0.113.3")).status).toBe(429);
    expect((await from("192.0.2.200")).status).toBe(201);
    expect(s.mailer.sent).toHaveLength(SIGNUP_MAILS_PER_DAY + 1);
    expect((await s.post("/api/auth/verify-email", { token: ownerLink, authKey: owner.acct.registration.authKey })).status).toBe(204);
    // "You already have an account" counts the same.
    expect((await from("203.0.113.4")).status).toBe(429);
    s.now.t += 24 * 3600_000;
    expect((await from("192.0.2.1")).status).toBe(201);
    expect(s.mailer.sent.at(-1)!.text).toMatch(/already have an account/i);
  });

  it("two sign-ups of one address at the same moment both get a link", async () => {
    const s = setup();
    const [a, b] = [await makeAccount(), await makeAccount(EMAIL, "another password entirely")];
    const res = await Promise.all([s.post("/api/auth/register", a.body), s.post("/api/auth/register", b.body)]);
    expect(res.map((r) => r.status)).toEqual([201, 201]);
    expect(s.mailer.sent).toHaveLength(2);
    expect(await db.sql`select 1 from users`).toHaveLength(1);
  });

  it("the daily clean-up drops used and expired links and sign-ups nobody confirmed, not accounts or open links", async () => {
    const s = setup();
    await registerAndVerify(s, "kept@example.com");
    await s.post("/api/auth/register", (await makeAccount("gone@example.com")).body);
    s.now.t += 23 * 3600_000;
    const open = await makeAccount("open@example.com");
    await s.post("/api/auth/register", open.body);
    const link = tokenFrom(s.mailer.sent.at(-1)!.text);
    s.now.t += 2 * 3600_000;
    await purgeSignups(db, new Date(s.now.t));
    expect((await db.sql`select email from users order by email`).map((u) => u.email)).toEqual(["kept@example.com", "open@example.com"]);
    expect(await db.sql`select 1 from email_tokens`).toHaveLength(1);
    expect((await s.post("/api/auth/verify-email", { token: link, authKey: open.acct.registration.authKey })).status).toBe(204);
  });
});

describe("auth: a sign-in from a new network (tenth review)", () => {
  it("mails the owner, but not at the first sign-in nor again from that network", async () => {
    const s = setup();
    const { acct } = await registerAndVerify(s);
    const login = (ip: string, deviceName = "test browser") =>
      s.post("/api/auth/login", { email: EMAIL, authKey: acct.registration.authKey, deviceName, deviceType: "web" }, { "cf-connecting-ip": ip });
    const mails = () => s.mailer.sent.filter((m) => m.subject === "New sign-in to your vault");
    expect((await login("198.51.100.1")).status).toBe(200);
    expect(mails()).toHaveLength(0); // the account's first sign-in
    expect((await login("198.51.100.1")).status).toBe(200);
    expect(mails()).toHaveLength(0); // a network it signs in from
    expect((await login("203.0.113.9", "Evil\nSubject: x\u202e")).status).toBe(200);
    expect(mails()).toHaveLength(1);
    expect(mails()[0]!.to.toLowerCase()).toBe(EMAIL.toLowerCase());
    // Nothing the client wrote itself (fifteenth round).
    expect(mails()[0]!.text).toContain("with the web app");
    expect(mails()[0]!.text).not.toContain("Evil");
    expect((await login("203.0.113.9")).status).toBe(200);
    expect(mails()).toHaveLength(1);
    // A wrong password mails nothing.
    const bad = await s.post("/api/auth/login", { email: EMAIL, authKey: acct.registration.authKey.replace(/^./, (c) => (c === "A" ? "B" : "A")), deviceName: "x", deviceType: "web" }, { "cf-connecting-ip": "192.0.2.50" });
    expect(bad.status).toBe(401);
    expect(mails()).toHaveLength(1);
  });
});

describe("auth: a sign-in racing a password change", () => {
  it("never leaves a session of the old password behind", async () => {
    const s = setup();
    const { acct } = await registerAndVerify(s);
    const old = loginBody(acct.registration.authKey);
    const { accessToken, refreshToken } = (await (await s.post("/api/auth/login", old)).json()) as { accessToken: string; refreshToken: string };
    expect(refreshToken).toBeTruthy();
    const next = await rewrapForNewPassword(acct.secrets.accountKey, "a whole new password", FAST);
    const [change, ...logins] = await Promise.all([
      s.post("/api/account/password", { currentAuthKey: acct.registration.authKey, ...next }, { authorization: `Bearer ${accessToken}` }),
      ...Array.from({ length: 3 }, () => s.post("/api/auth/login", old)),
    ]);
    expect(change!.status).toBe(204);
    expect(logins.every((r) => [200, 401, 409].includes(r.status))).toBe(true);
    const [live] = await db.sql`select count(*)::int as n from sessions where revoked_at is null`;
    expect(live!.n).toBe(1);
  });
});

describe("auth: refresh, logout, requireAuth", () => {
  async function loggedIn(s = setup()) {
    const { acct } = await registerAndVerify(s);
    const res = await s.post("/api/auth/login", loginBody(acct.registration.authKey));
    const tokens = (await res.json()) as { accessToken: string; refreshToken: string };
    return { s, acct, ...tokens };
  }
  const bearer = (t: string) => ({ authorization: `Bearer ${t}` });

  it("refresh rotates: the new pair works, the old refresh token does not", async () => {
    const { s, refreshToken } = await loggedIn();
    const r1 = await s.post("/api/auth/refresh", { refreshToken });
    expect(r1.status).toBe(200);
    const pair = (await r1.json()) as { accessToken: string; refreshToken: string };
    expect(pair.refreshToken).not.toBe(refreshToken);
    const r2 = await s.post("/api/auth/refresh", { refreshToken: pair.refreshToken });
    expect(r2.status).toBe(200);
    const old = await s.post("/api/auth/refresh", { refreshToken });
    expect(old.status).toBe(401);
  });

  type Pair = { accessToken: string; refreshToken: string };
  const refresh = async (s: ReturnType<typeof setup>, refreshToken: string) => {
    const res = await s.post("/api/auth/refresh", { refreshToken });
    const body = (await res.json()) as Pair & { code?: string };
    return { status: res.status, pair: res.status === 200 ? body : undefined, code: body.code };
  };
  const revokedAt = async () => (await db.sql`select revoked_at from sessions`)[0]!.revoked_at;

  it("rotating twice and then presenting the second token revokes the session", async () => {
    const { s, accessToken, refreshToken: t1 } = await loggedIn();
    const t2 = (await refresh(s, t1)).pair!;
    const t3 = (await refresh(s, t2.refreshToken)).pair!;
    s.now.t += 60_000;
    expect((await refresh(s, t2.refreshToken)).status).toBe(401);
    expect(await revokedAt()).not.toBeNull();
    expect((await refresh(s, t3.refreshToken)).status).toBe(401);
    expect((await s.post("/api/auth/logout", {}, bearer(accessToken))).status).toBe(401);
    expect(await db.sql`select 1 from audit_log where event = 'session_revoked'`).toHaveLength(1);
  });

  it("a token older than the previous one revokes the session: a thief can't rotate twice to hide the reuse (security review 2026-12-21, finding 8)", async () => {
    const { s, refreshToken: t1 } = await loggedIn();
    const t2 = (await refresh(s, t1)).pair!;
    const t3 = (await refresh(s, t2.refreshToken)).pair!;
    s.now.t += 60_000;
    expect((await refresh(s, t1)).status).toBe(401);
    expect(await revokedAt()).not.toBeNull();
    expect((await refresh(s, t3.refreshToken)).status).toBe(401);
    expect(await db.sql`select 1 from audit_log where event = 'session_revoked'`).toHaveLength(1);
  });

  it("a secret the server never made is refused without revoking, whatever its length (only the session id is known)", async () => {
    const { s, refreshToken: t1 } = await loggedIn();
    const sid = t1.slice(0, t1.indexOf("."));
    const secret = t1.slice(t1.indexOf(".") + 1);
    for (const guess of [secret.replace(/^./, (c) => (c === "A" ? "B" : "A")), "A".repeat(43), "A".repeat(secret.length)]) {
      expect((await refresh(s, `${sid}.${guess}`)).status).toBe(401);
    }
    expect(await revokedAt()).toBeNull();
    expect((await refresh(s, t1)).status).toBe(200);
  });

  it("the previous token within 10s is answered 409 refresh_superseded without revoking the session", async () => {
    const { s, refreshToken: t1 } = await loggedIn();
    const t2 = (await refresh(s, t1)).pair!;
    s.now.t += 9_000;
    const again = await refresh(s, t1);
    expect(again.status).toBe(409);
    expect(again.code).toBe("refresh_superseded");
    expect(await revokedAt()).toBeNull();
    expect((await refresh(s, t2.refreshToken)).status).toBe(200);
  });

  it("the previous token after the grace window revokes the session", async () => {
    const { s, refreshToken: t1 } = await loggedIn();
    const t2 = (await refresh(s, t1)).pair!;
    s.now.t += 11_000;
    expect((await refresh(s, t1)).status).toBe(401);
    expect(await revokedAt()).not.toBeNull();
    expect((await refresh(s, t2.refreshToken)).status).toBe(401);
  });

  it("two concurrent refreshes with the same token: exactly one wins and the session survives", async () => {
    const { s, refreshToken } = await loggedIn();
    const [a, b] = await Promise.all([refresh(s, refreshToken), refresh(s, refreshToken)]);
    // The loser either lost the rotation race or presented the just-replaced token: superseded either way.
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect((a.pair ? b : a).code).toBe("refresh_superseded");
    expect(await revokedAt()).toBeNull();
    const winner = (a.pair ?? b.pair)!;
    expect((await refresh(s, winner.refreshToken)).status).toBe(200);
  });

  it("malformed tokens and unknown session ids -> 401", async () => {
    const { s, refreshToken } = await loggedIn();
    const secret = refreshToken.split(".")[1]!;
    for (const t of [secret, ".", "x." + secret, "00000000-0000-7000-8000-000000000000." + secret]) {
      expect((await refresh(s, t)).status).toBe(401);
    }
    expect(await revokedAt()).toBeNull();
  });

  it("a wrong secret for an existing session is refused but does not sign that device out", async () => {
    // The session id is in every access token (expired ones too): knowing it must not be enough to revoke.
    const { s, refreshToken } = await loggedIn();
    const id = refreshToken.split(".")[0]!;
    expect((await refresh(s, id + ".AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA")).status).toBe(401);
    expect(await revokedAt()).toBeNull();
    expect(await db.sql`select 1 from audit_log where event = 'session_revoked'`).toHaveLength(0);
    expect((await refresh(s, refreshToken)).status).toBe(200);
  });

  it("rejects access tokens signed with another algorithm or alg none", async () => {
    const { s, accessToken } = await loggedIn();
    const payload = decode(accessToken).payload as Record<string, unknown>;
    const hs512 = await sign(payload as never, "j".repeat(40), "HS512");
    expect((await s.post("/api/auth/logout", {}, bearer(hs512))).status).toBe(401);
    const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const none = `${b64({ alg: "none", typ: "JWT" })}.${b64(payload)}.`;
    expect((await s.post("/api/auth/logout", {}, bearer(none))).status).toBe(401);
  });

  it("requireAuth rejects a session older than 30 days even with a fresh JWT", async () => {
    const { s, accessToken } = await loggedIn();
    await db.sql`update sessions set created_at = created_at - interval '31 days'`;
    expect((await s.post("/api/auth/logout", {}, bearer(accessToken))).status).toBe(401);
  });

  it("garbage refresh tokens -> 401; sessions expire 30 days after creation", async () => {
    const { s, refreshToken } = await loggedIn();
    expect((await s.post("/api/auth/refresh", { refreshToken: "nope" })).status).toBe(401);
    s.now.t += 30 * 24 * 3600 * 1000 + 1000;
    expect((await s.post("/api/auth/refresh", { refreshToken })).status).toBe(401);
  });

  it("logout revokes the session: refresh and access token stop working", async () => {
    const { s, accessToken, refreshToken } = await loggedIn();
    expect((await s.post("/api/auth/logout", {}, bearer(accessToken))).status).toBe(204);
    expect((await s.post("/api/auth/refresh", { refreshToken })).status).toBe(401);
    const again = await s.post("/api/auth/logout", {}, bearer(accessToken));
    expect(again.status).toBe(401);
    expect(((await again.json()) as { code: string }).code).toBe("unauthorized");
  });

  it("requireAuth rejects missing, malformed, tampered and expired tokens", async () => {
    const { s, accessToken } = await loggedIn();
    expect((await s.post("/api/auth/logout", {})).status).toBe(401);
    expect((await s.post("/api/auth/logout", {}, { authorization: "Bearer junk" })).status).toBe(401);
    expect((await s.post("/api/auth/logout", {}, bearer(accessToken + "x"))).status).toBe(401);
    s.now.t += 16 * 60 * 1000;
    const res = await s.post("/api/auth/logout", {}, bearer(accessToken));
    expect(res.status).toBe(401);
    expect(((await res.json()) as { code: string }).code).toBe("unauthorized");
  });
});
