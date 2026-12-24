import { connect, type AddressInfo, type Socket } from "node:net";
import { serve } from "@hono/node-server";
import { rewrapForNewPassword } from "@vault/core";
import { Hono } from "hono";
import { afterEach, describe, expect, it } from "vitest";
import type { AuthEnv } from "../src/auth/middleware.js";
import { ACCOUNT_UPLOADS_PER_ACCOUNT, ACCOUNT_UPLOADS_PER_SESSION, AUTH_UPLOADS_PER_NETWORK, UPLOADS_PER_ACCOUNT, UPLOADS_PER_SESSION, accountUploads, signedInUploads } from "../src/security/uploads.js";
import { FAST, bearer, loginBody, newUser, setup, type Setup } from "./helpers/auth.js";
import { withTestDb } from "./helpers/db.js";
import { call, makeTeam } from "./helpers/team.js";

// Security review 2026-12-23, fourth round.
const { db } = withTestDb();
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const many = { limit: 1000, windowMs: 3_600_000 };

/** A body that sends `first` (nothing when empty) and then waits; `finish` sends `rest` and ends it. */
function waiting(first: string, rest = "") {
  let finish: () => void = () => undefined;
  const gate = new Promise<void>((r) => (finish = r));
  const parts = [first, rest].map((p) => new TextEncoder().encode(p));
  let step = 0;
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(ctl) {
        step++;
        if (step === 1 && parts[0]!.length > 0) return ctl.enqueue(parts[0]!);
        await gate;
        if (parts[1]!.length > 0) ctl.enqueue(parts[1]!);
        ctl.close();
      },
    },
    { highWaterMark: 0 },
  );
  return { body, finish };
}
const streamed = (body: ReadableStream, method: string, headers: Record<string, string> = {}) =>
  ({ method, headers: { "content-type": "application/json", ...headers }, body, duplex: "half" }) as RequestInit;

const signIn = async (s: Setup, authKey: string, email: string) =>
  bearer(((await (await s.post("/api/auth/login", loginBody(authKey, email))).json()) as { accessToken: string }).accessToken);

describe("uploads", () => {
  const open: { sockets: Socket[]; close: (() => void)[] } = { sockets: [], close: [] };
  afterEach(() => {
    for (const k of open.sockets.splice(0)) k.destroy();
    for (const f of open.close.splice(0)) f();
  });

  /** The app on a real port. */
  async function listen(s: Setup) {
    const server = serve({ fetch: s.app.fetch, port: 0 });
    open.close.push(() => server.close());
    await pause(50);
    const port = (server.address() as AddressInfo).port;
    const send = (text: string) => {
      const k = connect(port, "127.0.0.1");
      k.on("error", () => undefined);
      open.sockets.push(k);
      k.write(text);
      return k;
    };
    return { url: `http://127.0.0.1:${port}`, send };
  }
  const head = (method: string, path: string, headers: Record<string, string>) =>
    `${method} ${path} HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\n${Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join("")}\r\n`;

  it("that only state a length keep nobody else from changing an account", async () => {
    const s = setup(db, { rateLimits: { register: many, login: many } });
    const victim = await newUser(s, "victim@example.com");
    const { url, send } = await listen(s);
    const path = "/api/account/key-rotation/x/commit";
    for (const name of ["x", "y"]) {
      const u = await newUser(s, `${name}@example.com`);
      const sessions = [u.auth, await signIn(s, u.authKey, `${name}@example.com`), await signIn(s, u.authKey, `${name}@example.com`)];
      for (const auth of sessions) {
        for (let i = 0; i < ACCOUNT_UPLOADS_PER_SESSION; i++) send(head("POST", path, { ...auth, "Content-Length": "4194304" }));
      }
    }
    await pause(500);
    const res = await fetch(url + path, { method: "POST", headers: { ...victim.auth, "content-type": "application/json" }, body: "{}" });
    expect(res.status).toBe(400);
  });

  it("of connections that are gone give their places back at once", async () => {
    const s = setup(db);
    const u = await newUser(s, "a@example.com");
    const { url, send } = await listen(s);
    for (const [path, places] of [["/api/items/", UPLOADS_PER_SESSION], ["/api/account/space-list", ACCOUNT_UPLOADS_PER_SESSION]] as const) {
      const target = path.endsWith("/") ? path + crypto.randomUUID() : path;
      const put = async () => (await fetch(url + target, { method: "PUT", headers: { ...u.auth, "content-type": "application/json" }, body: "{}" })).status;
      const held = Array.from({ length: places }, () => send(head("PUT", target, { ...u.auth, "Content-Length": "60000" }) + "{"));
      await pause(400);
      expect([path, await put()]).toEqual([path, 429]);
      for (const k of held) k.destroy();
      await pause(400);
      expect([path, await put()]).toEqual([path, 400]);
    }
  });

  it("don't keep a request without a body out", async () => {
    const s = setup(db);
    const u = await newUser(s, "a@example.com");
    await signIn(s, u.authKey, "a@example.com");
    const list = (await (await call(s, "GET", "/api/account/sessions", u.auth)).json()) as { sessions: { id: string; current: boolean }[] };
    const { url, send } = await listen(s);
    for (let i = 0; i < ACCOUNT_UPLOADS_PER_SESSION; i++) send(head("PUT", "/api/account/space-list", { ...u.auth, "Content-Length": "524288" }) + "{");
    await pause(300);
    const res = await fetch(`${url}/api/account/sessions/${list.sessions.find((x) => !x.current)!.id}`, { method: "DELETE", headers: u.auth });
    expect(res.status).toBe(204);
  });

  it("of the account that holds the most give way when the memory for them is full", async () => {
    const app = new Hono<AuthEnv>();
    app.use("*", async (c, next) => {
      c.set("userId", c.req.header("x-user")!);
      c.set("sessionId", c.req.header("x-user")!);
      await next();
    });
    app.use("*", accountUploads(1000)(900, (c) => c.json({}, 413)));
    app.post("/", async (c) => c.json({ got: (await c.req.text()).length }));
    const big = [waiting("x".repeat(500)), waiting("x".repeat(400))];
    const held = big.map((b) => Promise.resolve(app.request("/", streamed(b.body, "POST", { "x-user": "big" }))));
    await pause(50);
    const small = await app.request("/", { method: "POST", headers: { "x-user": "small" }, body: "y".repeat(200) });
    expect(small.status).toBe(200);
    expect(await small.json()).toEqual({ got: 200 });
    expect((await held[0]!).status).toBe(429);
    // Only what was needed.
    big[1]!.finish();
    expect((await held[1]!).status).toBe(200);
    // Its bytes are free again: as much as fits goes in once more.
    const again = await app.request("/", { method: "POST", headers: { "x-user": "big" }, body: "z".repeat(900) });
    expect(again.status).toBe(200);
  });

  it("still count per account", async () => {
    const app = new Hono<AuthEnv>();
    app.use("*", async (c, next) => {
      c.set("userId", "u");
      c.set("sessionId", c.req.header("x-session")!);
      await next();
    });
    app.use("*", accountUploads()(900, (c) => c.json({}, 413)));
    app.post("/", (c) => c.body(null, 204));
    const held = Array.from({ length: ACCOUNT_UPLOADS_PER_ACCOUNT }, (_, i) => {
      const w = waiting("x");
      return { w, res: Promise.resolve(app.request("/", streamed(w.body, "POST", { "x-session": `s${i}` }))) };
    });
    await pause(50);
    const post = () => app.request("/", { method: "POST", headers: { "x-session": "new" }, body: "x" });
    expect((await post()).status).toBe(429);
    for (const h of held) h.w.finish();
    for (const h of held) expect((await h.res).status).toBe(204);
    expect((await post()).status).toBe(204);
  });

  it("to the sign-in routes that never end are few per network, and are cut off", async () => {
    const s = setup(db, { rateLimits: { prelogin: many } });
    const from = (ip: string) => ({ "cf-connecting-ip": ip });
    const send = (ip: string) => Promise.resolve(s.app.request("/api/auth/prelogin", streamed(waiting("{").body, "POST", from(ip))));
    const started = Date.now();
    const held = Array.from({ length: AUTH_UPLOADS_PER_NETWORK }, () => send("203.0.113.5"));
    await pause(100);
    const more = await Promise.race([send("203.0.113.5"), pause(2_000)]);
    expect((more as Response | undefined)?.status).toBe(429);
    // Another network signs in as usual.
    expect((await s.post("/api/auth/prelogin", { email: "a@example.com" }, from("203.0.113.6"))).status).toBe(200);
    for (const r of await Promise.all(held)) expect(r.status).toBe(408);
    expect(Date.now() - started).toBeLessThan(9_000);
    expect((await s.post("/api/auth/prelogin", { email: "a@example.com" }, from("203.0.113.5"))).status).toBe(200);
  }, 15_000);
});

describe("vault, team and feedback uploads", () => {
  const paths: [string, string][] = [
    ["PUT", `/api/items/${crypto.randomUUID()}`],
    ["PUT", `/api/folders/${crypto.randomUUID()}`],
    ["POST", "/api/audit/export"],
    ["POST", "/api/teams"],
    ["POST", `/api/teams/${crypto.randomUUID()}/invites`],
    ["POST", `/api/team-invites/${crypto.randomUUID()}/accept`],
    ["POST", "/api/feedback"],
  ];

  it("that never end are few per session and per account, on all these routes together", async () => {
    const s = setup(db, { rateLimits: { register: many, login: many, feedbackCreate: many } });
    const u = await newUser(s, "a@example.com");
    const other = await newUser(s, "b@example.com");
    const held: { w: ReturnType<typeof waiting>; res: Promise<Response> }[] = [];
    const hold = async (auth: Record<string, string>, n: number) => {
      for (let i = 0; i < n; i++) {
        const [method, path] = paths[i % paths.length]!;
        const w = waiting("{", "}");
        held.push({ w, res: Promise.resolve(s.app.request(path, streamed(w.body, method, auth))) });
      }
      await pause(300);
    };
    // Reaches the route, which refuses the empty body: not kept out.
    const status = async (auth: Record<string, string>, [method, path]: [string, string]) =>
      ((await Promise.race([s.app.request(path, { method, headers: { "content-type": "application/json", ...auth }, body: "{}" }), pause(3_000)])) as Response | undefined)?.status;
    await hold(u.auth, UPLOADS_PER_SESSION);
    for (const p of paths) expect([p[1], await status(u.auth, p)]).toEqual([p[1], 429]);
    // Reading, and signing in elsewhere, go on.
    expect((await call(s, "GET", "/api/sync", u.auth)).status).toBe(200);
    const second = await signIn(s, u.authKey, "a@example.com");
    expect(await status(second, paths[0]!)).toBe(400);
    for (let n = UPLOADS_PER_SESSION; n < UPLOADS_PER_ACCOUNT; n += UPLOADS_PER_SESSION) await hold(await signIn(s, u.authKey, "a@example.com"), UPLOADS_PER_SESSION);
    expect(await status(second, paths[0]!)).toBe(429);
    expect(await status(other.auth, paths[0]!)).toBe(400);
    for (const h of held) h.w.finish();
    for (const h of held) expect((await h.res).status).not.toBe(429);
    expect(await status(second, paths[0]!)).toBe(400);
  }, 20_000);

  it("share one memory limit, whatever the size a route allows", async () => {
    const app = new Hono<AuthEnv>();
    app.use("*", async (c, next) => {
      c.set("userId", c.req.header("x-user")!);
      c.set("sessionId", c.req.header("x-user")!);
      await next();
    });
    const uploads = signedInUploads(1000);
    app.use("/large", uploads(900, (c) => c.json({}, 413)));
    app.use("/small", uploads(300, (c) => c.json({}, 413)));
    app.post("*", (c) => c.body(null, 204));
    const large = waiting("x".repeat(850));
    const held = Promise.resolve(app.request("/large", streamed(large.body, "POST", { "x-user": "big" })));
    await pause(50);
    expect((await app.request("/small", { method: "POST", headers: { "x-user": "small" }, body: "y".repeat(301) })).status).toBe(413);
    expect((await app.request("/small", { method: "POST", headers: { "x-user": "small" }, body: "y".repeat(200) })).status).toBe(204);
    expect((await held).status).toBe(429);
  });

  it("of one account can't fill the memory while they are handled", async () => {
    const app = new Hono<AuthEnv>();
    app.use("*", async (c, next) => {
      c.set("userId", c.req.header("x-user")!);
      c.set("sessionId", c.req.header("x-user")!);
      await next();
    });
    app.use("*", signedInUploads(1000)(900, (c) => c.json({}, 413)));
    let handled: () => void = () => undefined;
    const gate = new Promise<void>((r) => (handled = r));
    app.post("/", async (c) => {
      if (c.req.header("x-user") === "big") await gate;
      return c.body(null, 204);
    });
    const post = (user: string, size: number) => Promise.resolve(app.request("/", { method: "POST", headers: { "x-user": user }, body: "x".repeat(size) }));
    // Arrived in full, so nothing of them can be cut off any more.
    const held = Array.from({ length: 10 }, () => post("big", 100));
    await pause(100);
    expect((await post("small", 100)).status).toBe(204);
    handled();
    const answers = (await Promise.all(held)).map((r) => r.status);
    expect(answers).toContain(204);
    expect(answers).toContain(429);
    // Alone, one as large as the route allows still goes in.
    expect((await post("big", 900)).status).toBe(204);
  });

  it("over a slow connection still arrive", async () => {
    const s = setup(db);
    const u = await newUser(s, "a@example.com");
    const w = waiting('{"type":"bug","title":"slow",', '"body":"b"}');
    const res = Promise.resolve(s.app.request("/api/feedback", streamed(w.body, "POST", { ...u.auth, "content-length": "40" })));
    await pause(7_500);
    w.finish();
    expect((await res).status).toBe(201);
  }, 15_000);
});

describe("a session signed out while its request arrives", () => {
  it("writes no feedback, declines no invite and logs no export", async () => {
    const s = setup(db);
    const u = await newUser(s, "owner@example.com");
    const admin = await newUser(s, "admin@example.com");
    const team = await makeTeam(s, admin);
    expect((await call(s, "POST", `/api/teams/${team.id}/invites`, admin.auth, { email: "owner@example.com" })).status).toBe(204);
    const invite = (await db.sql`select id from team_invites`)[0]!.id as string;
    const thread = (await (await call(s, "POST", "/api/feedback", u.auth, { type: "bug", title: "t", body: "b" })).json()) as { id: string };
    await db.sql`update users set is_operator = true where id = ${u.userId}`;
    const requests: [string, string, unknown][] = [
      ["POST", "/api/feedback", { type: "bug", title: "late", body: "late" }],
      ["POST", `/api/feedback/${thread.id}/messages`, { body: "late" }],
      ["PATCH", `/api/admin/feedback/${thread.id}`, { status: "planned" }],
      ["POST", `/api/admin/feedback/${thread.id}/messages`, { body: "late" }],
      ["DELETE", `/api/team-invites/${invite}`, {}],
      ["POST", "/api/audit/export", { kind: "plain" }],
      ["POST", "/api/audit/export", { kind: "plain", teamId: team.id }],
    ];
    const state = async () => ({
      threads: await db.sql`select id, status from feedback_threads`,
      messages: await db.sql`select id from feedback_messages`,
      invites: await db.sql`select id from team_invites`,
      log: await db.sql`select event from audit_log where event like '%export%' or event = 'team_invite_declined'`,
    });
    const before = await state();
    const mails = s.mailer.sent.length;
    const sent = requests.map(([method, path, body]) => {
      const json = JSON.stringify(body);
      const w = waiting(json.slice(0, -1), json.slice(-1));
      return { path: `${method} ${path}`, w, res: Promise.resolve(s.app.request(path, streamed(w.body, method, u.auth))) };
    });
    await pause(500);
    await db.sql`update sessions set revoked_at = now() where user_id = ${u.userId}`;
    for (const r of sent) {
      r.w.finish();
      // An admin check may answer first (this user is no admin of the team).
      expect(r.path.includes("audit/export") ? [401, 404] : [401], r.path).toContain((await r.res).status);
    }
    expect(await state()).toEqual(before);
    expect(s.mailer.sent).toHaveLength(mails);
  });
});

describe("account changes", () => {
  it("of a stolen session don't use up the owner's", async () => {
    const s = setup(db, { rateLimits: { accountChange: { limit: 3, windowMs: 3_600_000 } } });
    const u = await newUser(s, "owner@example.com");
    const stolen = await signIn(s, u.authKey, "owner@example.com");
    const junk: number[] = [];
    for (let i = 0; i < 4; i++) junk.push((await s.post("/api/account/password", {}, stolen)).status);
    expect(junk).toEqual([400, 400, 400, 429]);
    const m = await rewrapForNewPassword(crypto.getRandomValues(new Uint8Array(32)), "a new password", FAST);
    expect((await s.post("/api/account/password", { currentAuthKey: u.authKey, ...m }, u.auth)).status).toBe(204);
  });

  it("stay limited per account, however many sessions it has", async () => {
    const s = setup(db, { rateLimits: { accountChange: { limit: 2, windowMs: 3_600_000 }, login: many } });
    const u = await newUser(s, "owner@example.com");
    const answers: number[] = [];
    for (let i = 0; i < 4; i++) {
      const auth = await signIn(s, u.authKey, "owner@example.com");
      for (let j = 0; j < 2; j++) answers.push((await s.post("/api/account/password", {}, auth)).status);
    }
    expect(answers).toEqual([400, 400, 400, 400, 400, 400, 429, 429]);
  });
});
