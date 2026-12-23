import { describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { v7 } from "uuid";
import { newUser, setup, type Setup } from "./helpers/auth.js";
import { withTestDb } from "./helpers/db.js";
import { feedbackEvents, feedbackMessages, feedbackThreads } from "../src/db/schema.js";

const { db } = withTestDb();

type U = Awaited<ReturnType<typeof newUser>>;
const call = (s: Setup, method: string, path: string, h: Record<string, string>, body?: unknown) =>
  s.app.request(path, {
    method,
    headers: { "content-type": "application/json", ...h },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
/** A decoded response body, as loose as the tests need. */
type Body = { id: string; status: string; kind: string; count: number; threads: Body[]; entries: Body[]; [k: string]: unknown };
const code = async (r: Response) => ((await r.json()) as { code: string }).code;

const BIG = { feedbackCreate: { limit: 1000, windowMs: 3_600_000 }, feedbackMessage: { limit: 1000, windowMs: 3_600_000 } };
const ctx = { client: "web", appVersion: "1.2.3", userAgent: "Mozilla/5.0 test" };

const create = (s: Setup, u: U, over: Record<string, unknown> = {}) =>
  call(s, "POST", "/api/feedback", u.auth, { type: "bug", title: "It broke", body: "Details here", ...over });
async function createOk(s: Setup, u: U, over: Record<string, unknown> = {}) {
  const res = await create(s, u, over);
  expect(res.status).toBe(201);
  return (await res.json()) as Body;
}
const list = async (s: Setup, u: U, qs = "") => {
  const res = await call(s, "GET", `/api/feedback${qs}`, u.auth);
  expect(res.status).toBe(200);
  return (await res.json()) as { threads: { id: string; type: string; status: string; unread: boolean }[]; hiddenClosed: number };
};
const setStatus = (id: string, status: string) =>
  db.orm.update(feedbackThreads).set({ status }).where(eq(feedbackThreads.id, id));
const counts = async () => {
  const [t] = await db.orm.select({ n: sql<number>`count(*)::int` }).from(feedbackThreads);
  const [m] = await db.orm.select({ n: sql<number>`count(*)::int` }).from(feedbackMessages);
  return { threads: t!.n, messages: m!.n };
};

describe("feedback: create and read", () => {
  it("creates a bug with context: 201, status new, first entry is the user's message", async () => {
    const s = setup(db, { rateLimits: BIG });
    const u = await newUser(s, "a@example.com");
    const t = await createOk(s, u, { context: ctx });
    expect(t).toMatchObject({ type: "bug", title: "It broke", status: "new", unread: false, context: ctx, duplicateOf: null, duplicateOfVisible: false });
    expect(t.entries).toHaveLength(1);
    expect(t.entries[0]).toMatchObject({ kind: "message", author: "user", body: "Details here" });
    const got = await call(s, "GET", `/api/feedback/${t.id}`, u.auth);
    expect(got.status).toBe(200);
    expect(((await got.json()) as { context: unknown }).context).toEqual(ctx);
  });

  it("drops the context of a feature request", async () => {
    const s = setup(db, { rateLimits: BIG });
    const u = await newUser(s, "a@example.com");
    const t = await createOk(s, u, { type: "feature", context: ctx });
    expect(t.context).toBeNull();
    const [row] = await db.orm.select().from(feedbackThreads).where(eq(feedbackThreads.id, t.id));
    expect(row!.context).toBeNull();
  });

  it("lists my threads with unread false; another user sees nothing and gets 404", async () => {
    const s = setup(db, { rateLimits: BIG });
    const a = await newUser(s, "a@example.com");
    const b = await newUser(s, "b@example.com");
    const t = await createOk(s, a);
    const mine = await list(s, a);
    expect(mine.threads).toHaveLength(1);
    expect(mine.threads[0]).toMatchObject({ id: t.id, unread: false });
    expect((await list(s, b)).threads).toEqual([]);
    expect((await call(s, "GET", `/api/feedback/${t.id}`, b.auth)).status).toBe(404);
    const reply = await call(s, "POST", `/api/feedback/${t.id}/messages`, b.auth, { body: "hi" });
    expect(reply.status).toBe(404);
    expect(await code(reply)).toBe("not_found");
    expect((await counts()).messages).toBe(1);
  });

  it("answers 404 for a non-UUID id and 401 without a session", async () => {
    const s = setup(db, { rateLimits: BIG });
    const a = await newUser(s, "a@example.com");
    const r = await call(s, "GET", "/api/feedback/not-a-uuid", a.auth);
    expect(r.status).toBe(404);
    expect(await code(r)).toBe("not_found");
    expect((await call(s, "GET", `/api/feedback/${v7()}`, a.auth)).status).toBe(404);
    expect((await call(s, "GET", "/api/feedback", {})).status).toBe(401);
  });
});

describe("feedback: validation", () => {
  it("refuses a blank title or body, and an over-long title, writing nothing", async () => {
    const s = setup(db, { rateLimits: BIG });
    const u = await newUser(s, "a@example.com");
    for (const over of [{ title: "   " }, { body: "\n\t " }, { title: "x".repeat(201) }, { body: "x".repeat(10_001) }, { type: "idea" }]) {
      const r = await create(s, u, over);
      expect(r.status).toBe(400);
      expect(await code(r)).toBe("validation");
    }
    expect(await counts()).toEqual({ threads: 0, messages: 0 });
    // trimmed, and exactly at the limit, is fine
    const t = await createOk(s, u, { title: `  ${"x".repeat(200)}  `, body: " ok " });
    expect(t.title).toBe("x".repeat(200));
    expect(t.entries[0]?.body).toBe("ok");
  });

  it("refuses a blank reply, writing nothing", async () => {
    const s = setup(db, { rateLimits: BIG });
    const u = await newUser(s, "a@example.com");
    const t = await createOk(s, u);
    const r = await call(s, "POST", `/api/feedback/${t.id}/messages`, u.auth, { body: " \n " });
    expect(r.status).toBe(400);
    expect((await counts()).messages).toBe(1);
  });
});

describe("feedback: limits and replies", () => {
  it("allows 20 open threads, then 409 too_many_open until one is closed", async () => {
    const s = setup(db, { rateLimits: BIG });
    const u = await newUser(s, "a@example.com");
    const ids: string[] = [];
    for (let i = 0; i < 20; i++) ids.push((await createOk(s, u, { title: `t${i}` })).id);
    const r = await create(s, u);
    expect(r.status).toBe(409);
    expect(await code(r)).toBe("too_many_open");
    expect((await counts()).threads).toBe(20);
    await setStatus(ids[0]!, "done");
    await createOk(s, u);
    // another user is not affected
    const b = await newUser(s, "b@example.com");
    await createOk(s, b);
  });

  it("a reply is 201 and bumps last_message_at", async () => {
    const s = setup(db, { rateLimits: BIG });
    const u = await newUser(s, "a@example.com");
    const t = await createOk(s, u);
    s.now.t += 60_000;
    const r = await call(s, "POST", `/api/feedback/${t.id}/messages`, u.auth, { body: "  more info " });
    expect(r.status).toBe(201);
    expect(await r.json()).toMatchObject({ kind: "message", author: "user", body: "more info" });
    const [row] = await db.orm.select().from(feedbackThreads).where(eq(feedbackThreads.id, t.id));
    expect(row!.lastMessageAt.getTime()).toBe(s.now.t);
    expect(row!.createdAt.getTime()).toBe(s.now.t - 60_000);
    const got = (await (await call(s, "GET", `/api/feedback/${t.id}`, u.auth)).json()) as { entries: { body: string }[] };
    expect(got.entries.map((e) => e.body)).toEqual(["Details here", "more info"]);
  });

  it.each(["done", "wont_do", "duplicate"])("a reply on a %s thread is 409 thread_closed, writing nothing", async (status) => {
    const s = setup(db, { rateLimits: BIG });
    const u = await newUser(s, "a@example.com");
    const t = await createOk(s, u);
    await setStatus(t.id, status);
    const r = await call(s, "POST", `/api/feedback/${t.id}/messages`, u.auth, { body: "still there?" });
    expect(r.status).toBe(409);
    expect(await code(r)).toBe("thread_closed");
    expect((await counts()).messages).toBe(1);
  });

  it("the 11th create within an hour from one IP is 429", async () => {
    const s = setup(db);
    const u = await newUser(s, "a@example.com");
    for (let i = 0; i < 10; i++) await createOk(s, u, { title: `t${i}` });
    const r = await create(s, u);
    expect(r.status).toBe(429);
    expect(await code(r)).toBe("rate_limited");
  });

  it("the 61st reply within an hour from one IP is 429", async () => {
    const s = setup(db);
    const u = await newUser(s, "a@example.com");
    const t = await createOk(s, u);
    for (let i = 0; i < 60; i++) {
      expect((await call(s, "POST", `/api/feedback/${t.id}/messages`, u.auth, { body: "x" })).status).toBe(201);
    }
    expect((await call(s, "POST", `/api/feedback/${t.id}/messages`, u.auth, { body: "x" })).status).toBe(429);
  });
});

describe("feedback: list filters", () => {
  it("hides closed threads by default and counts them", async () => {
    const s = setup(db, { rateLimits: BIG });
    const u = await newUser(s, "a@example.com");
    const bug = await createOk(s, u, { title: "open bug" });
    const feat = await createOk(s, u, { type: "feature", title: "open feature" });
    const closed = await createOk(s, u, { title: "closed bug" });
    await setStatus(closed.id, "done");

    const def = await list(s, u);
    expect(def.threads.map((t) => t.id).sort()).toEqual([bug.id, feat.id].sort());
    expect(def.hiddenClosed).toBe(1);

    const all = await list(s, u, "?closed=true");
    expect(all.threads).toHaveLength(3);
    expect(all.hiddenClosed).toBe(0);

    const done = await list(s, u, "?status=done");
    expect(done.threads.map((t) => t.id)).toEqual([closed.id]);

    const features = await list(s, u, "?type=feature");
    expect(features.threads.map((t) => t.id)).toEqual([feat.id]);

    const multi = await list(s, u, "?status=new&status=done");
    expect(multi.threads).toHaveLength(3);

    const bad = await call(s, "GET", "/api/feedback?status=bogus", u.auth);
    expect(bad.status).toBe(400);
    expect(await code(bad)).toBe("validation");
    expect((await call(s, "GET", "/api/feedback?type=idea", u.auth)).status).toBe(400);
    expect((await call(s, "GET", "/api/feedback?closed=maybe", u.auth)).status).toBe(400);
  });

  it("orders by newest activity first", async () => {
    const s = setup(db, { rateLimits: BIG });
    const u = await newUser(s, "a@example.com");
    const first = await createOk(s, u, { title: "first" });
    s.now.t += 1000;
    const second = await createOk(s, u, { title: "second" });
    expect((await list(s, u)).threads.map((t) => t.id)).toEqual([second.id, first.id]);
    s.now.t += 1000;
    await call(s, "POST", `/api/feedback/${first.id}/messages`, u.auth, { body: "bump" });
    expect((await list(s, u)).threads.map((t) => t.id)).toEqual([first.id, second.id]);
  });
});

describe("feedback: unread", () => {
  it("a closed thread with a newer operator message stays listed as unread until opened", async () => {
    const s = setup(db, { rateLimits: BIG });
    const u = await newUser(s, "a@example.com");
    const t = await createOk(s, u);
    const closedAt = new Date(s.now.t + 1000);
    await db.orm.insert(feedbackMessages).values({ threadId: t.id, author: "operator", authorUserId: null, body: "fixed it", createdAt: closedAt });
    await db.orm.update(feedbackThreads).set({ status: "done", lastMessageAt: closedAt }).where(eq(feedbackThreads.id, t.id));

    const def = await list(s, u);
    expect(def.threads).toHaveLength(1);
    expect(def.threads[0]).toMatchObject({ id: t.id, unread: true });
    expect(def.hiddenClosed).toBe(0);
    const c1 = await call(s, "GET", "/api/feedback/unread-count", u.auth);
    expect(c1.status).toBe(200);
    expect(await c1.json()).toEqual({ count: 1 });

    s.now.t += 5000;
    const got = await call(s, "GET", `/api/feedback/${t.id}`, u.auth);
    expect(((await got.json()) as { unread: boolean }).unread).toBe(false);
    const after = await list(s, u);
    expect(after.threads).toEqual([]);
    expect(after.hiddenClosed).toBe(1);
    expect(await (await call(s, "GET", "/api/feedback/unread-count", u.auth)).json()).toEqual({ count: 0 });
  });

  it("a status event also makes the thread unread for the user", async () => {
    const s = setup(db, { rateLimits: BIG });
    const u = await newUser(s, "a@example.com");
    const t = await createOk(s, u);
    await db.orm.insert(feedbackEvents).values({ threadId: t.id, fromStatus: "new", toStatus: "planned", byUserId: null, createdAt: new Date(s.now.t + 1000) });
    await setStatus(t.id, "planned");
    expect((await list(s, u)).threads[0]).toMatchObject({ unread: true });
    s.now.t += 5000;
    const got = (await (await call(s, "GET", `/api/feedback/${t.id}`, u.auth)).json()) as { entries: { kind: string }[] };
    expect(got.entries.map((e) => e.kind)).toEqual(["message", "status"]);
    expect(await (await call(s, "GET", "/api/feedback/unread-count", u.auth)).json()).toEqual({ count: 0 });
  });

  it("the user's own messages are never unread; another user's count is separate", async () => {
    const s = setup(db, { rateLimits: BIG });
    const a = await newUser(s, "a@example.com");
    const b = await newUser(s, "b@example.com");
    const t = await createOk(s, a);
    s.now.t += 1000;
    await call(s, "POST", `/api/feedback/${t.id}/messages`, a.auth, { body: "again" });
    expect(await (await call(s, "GET", "/api/feedback/unread-count", a.auth)).json()).toEqual({ count: 0 });
    expect(await (await call(s, "GET", "/api/feedback/unread-count", b.auth)).json()).toEqual({ count: 0 });
  });
});

describe("feedback: duplicates", () => {
  it("shows the original only when it is also the caller's", async () => {
    const s = setup(db, { rateLimits: BIG });
    const a = await newUser(s, "a@example.com");
    const b = await newUser(s, "b@example.com");
    const orig = await createOk(s, a, { title: "orig" });
    const dupOwn = await createOk(s, a, { title: "dup own" });
    const dupOther = await createOk(s, b, { title: "dup other" });
    await db.orm.update(feedbackThreads).set({ status: "duplicate", duplicateOf: orig.id }).where(eq(feedbackThreads.id, dupOwn.id));
    await db.orm.update(feedbackThreads).set({ status: "duplicate", duplicateOf: orig.id }).where(eq(feedbackThreads.id, dupOther.id));
    const own = (await (await call(s, "GET", `/api/feedback/${dupOwn.id}`, a.auth)).json()) as Record<string, unknown>;
    expect(own).toMatchObject({ duplicateOf: orig.id, duplicateOfVisible: true });
    const other = (await (await call(s, "GET", `/api/feedback/${dupOther.id}`, b.auth)).json()) as Record<string, unknown>;
    expect(other).toMatchObject({ duplicateOf: null, duplicateOfVisible: false, status: "duplicate" });
  });
});

describe("feedback: account deletion", () => {
  it("removes the user's threads, messages and events", async () => {
    const s = setup(db, { rateLimits: BIG });
    const u = await newUser(s, "a@example.com");
    const t = await createOk(s, u);
    await db.orm.insert(feedbackEvents).values({ threadId: t.id, fromStatus: "new", toStatus: "planned", byUserId: null, createdAt: new Date(s.now.t) });
    const res = await call(s, "DELETE", "/api/account", u.auth, { authKey: u.authKey });
    expect(res.status).toBe(204);
    expect(await counts()).toEqual({ threads: 0, messages: 0 });
    const [e] = await db.orm.select({ n: sql<number>`count(*)::int` }).from(feedbackEvents);
    expect(e!.n).toBe(0);
  });
});

describe("feedback: how much one account can write (security review 2026-12-23)", () => {
  it("a conversation takes 200 messages of its user, then answers limit; an operator's don't count", async () => {
    const s = setup(db, { rateLimits: BIG });
    const u = await newUser(s, "a@example.com");
    const t = await createOk(s, u);
    const row = (author: "user" | "operator") => ({ threadId: t.id, author, body: "x", createdAt: new Date(s.now.t) });
    await db.orm.insert(feedbackMessages).values([...Array.from({ length: 198 }, () => row("user")), ...Array.from({ length: 5 }, () => row("operator"))]);
    const reply = () => call(s, "POST", `/api/feedback/${t.id}/messages`, u.auth, { body: "more" });
    expect((await reply()).status).toBe(201);
    const full = await reply();
    expect(full.status).toBe(400);
    expect(await code(full)).toBe("limit");
    expect((await counts()).messages).toBe(205);
    // Another conversation still works.
    await createOk(s, u);
  });

  it("new conversations and replies are limited per account too, whatever address they come from", async () => {
    const two = { limit: 2, windowMs: 3_600_000 };
    const s = setup(db, { rateLimits: { feedbackCreate: two, feedbackMessage: two } });
    const u = await newUser(s, "a@example.com");
    const from = (i: number) => ({ ...u.auth, "cf-connecting-ip": `198.51.100.${i}` });
    const body = { type: "bug", title: "t", body: "b" };
    const made = await Promise.all([1, 2].map((i) => call(s, "POST", "/api/feedback", from(i), body)));
    expect(made.map((r) => r.status)).toEqual([201, 201]);
    const { id } = (await made[0]!.json()) as Body;
    expect((await call(s, "POST", "/api/feedback", from(3), body)).status).toBe(429);
    const replies: number[] = [];
    for (const i of [1, 2, 3]) replies.push((await call(s, "POST", `/api/feedback/${id}/messages`, from(i), { body: "x" })).status);
    expect(replies).toEqual([201, 201, 429]);
    const other = await newUser(s, "b@example.com");
    expect((await call(s, "POST", "/api/feedback", { ...other.auth, "cf-connecting-ip": "198.51.100.9" }, body)).status).toBe(201);
  });
});
