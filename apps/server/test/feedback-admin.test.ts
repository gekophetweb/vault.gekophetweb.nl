import { describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { v7 } from "uuid";
import { newUser, setup, type Setup } from "./helpers/auth.js";
import { withTestDb } from "./helpers/db.js";
import { feedbackEvents, feedbackMessages, feedbackThreads } from "../src/db/schema.js";
import { setOperator } from "../src/db/operator.js";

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
const json = async (r: Response) => (await r.json()) as Body;

const BIG = { feedbackCreate: { limit: 1000, windowMs: 3_600_000 }, feedbackMessage: { limit: 1000, windowMs: 3_600_000 } };

/** Two ordinary users and one operator, on a fresh app. */
async function world() {
  const s = setup(db, { rateLimits: BIG });
  const alice = await newUser(s, "alice@example.com");
  const bob = await newUser(s, "bob@example.com");
  const op = await newUser(s, "op@example.com");
  expect(await setOperator(db, "op@example.com", true)).toBe("granted");
  return { s, alice, bob, op };
}
const tick = (s: Setup, ms = 1000) => void (s.now.t += ms);

async function create(s: Setup, u: U, over: Record<string, unknown> = {}) {
  const res = await call(s, "POST", "/api/feedback", u.auth, { type: "bug", title: "It broke", body: "Details here", ...over });
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string };
}
const userGet = async (s: Setup, u: U, id: string) => json(await call(s, "GET", `/api/feedback/${id}`, u.auth));
const adminGet = async (s: Setup, op: U, id: string) => {
  const r = await call(s, "GET", `/api/admin/feedback/${id}`, op.auth);
  expect(r.status).toBe(200);
  return json(r);
};
const adminList = async (s: Setup, op: U, qs = "") => {
  const r = await call(s, "GET", `/api/admin/feedback${qs}`, op.auth);
  expect(r.status).toBe(200);
  return (await r.json()) as { threads: Body[]; nextCursor: string | null };
};
const unreadCount = async (s: Setup, op: U) => ((await json(await call(s, "GET", "/api/admin/feedback/unread-count", op.auth))).count as number);
const patch = (s: Setup, op: U, id: string, body: unknown) => call(s, "PATCH", `/api/admin/feedback/${id}`, op.auth, body);
const eventCount = async (id: string) => {
  const [r] = await db.orm.select({ n: sql<number>`count(*)::int` }).from(feedbackEvents).where(eq(feedbackEvents.threadId, id));
  return r!.n;
};
const messageCount = async (id: string) => {
  const [r] = await db.orm.select({ n: sql<number>`count(*)::int` }).from(feedbackMessages).where(eq(feedbackMessages.threadId, id));
  return r!.n;
};

describe("feedback admin: access", () => {
  it("answers 404 to a normal user on all routes, and 401 without a session", async () => {
    const { s, alice } = await world();
    const t = await create(s, alice);
    const routes: [string, string, unknown?][] = [
      ["GET", "/api/admin/feedback"],
      ["GET", `/api/admin/feedback/${t.id}`],
      ["POST", `/api/admin/feedback/${t.id}/messages`, { body: "hi" }],
      ["PATCH", `/api/admin/feedback/${t.id}`, { status: "planned" }],
      ["GET", "/api/admin/feedback/unread-count"],
    ];
    for (const [m, p, b] of routes) {
      const r = await call(s, m, p, alice.auth, b);
      expect(r.status, `${m} ${p}`).toBe(404);
      expect(await code(r)).toBe("not_found");
    }
    expect((await call(s, "GET", "/api/admin/feedback", {})).status).toBe(401);
    expect(await eventCount(t.id)).toBe(0);
    expect(await messageCount(t.id)).toBe(1);
  });
});

describe("feedback admin: list", () => {
  it("lists threads of two users with userEmail and filters by type, status and unread", async () => {
    const { s, alice, bob, op } = await world();
    const a = await create(s, alice, { type: "bug", title: "A bug" });
    tick(s);
    const b = await create(s, bob, { type: "feature", title: "A feature" });
    const all = await adminList(s, op);
    expect(all.threads.map((t) => [t.id, t.userEmail])).toEqual([
      [b.id, "bob@example.com"],
      [a.id, "alice@example.com"],
    ]);
    expect(all.nextCursor).toBeNull();

    expect((await adminList(s, op, "?type=bug")).threads.map((t) => t.id)).toEqual([a.id]);
    expect((await adminList(s, op, "?type=feature")).threads.map((t) => t.id)).toEqual([b.id]);

    tick(s);
    expect((await patch(s, op, a.id, { status: "planned" })).status).toBe(200);
    expect((await adminList(s, op, "?status=planned")).threads.map((t) => t.id)).toEqual([a.id]);
    expect((await adminList(s, op, "?status=planned&status=new")).threads).toHaveLength(2);

    // Opening a thread reads it.
    await adminGet(s, op, b.id);
    expect((await adminList(s, op, "?unread=true")).threads.map((t) => t.id)).toEqual([a.id]);
    expect((await adminList(s, op, "?unread=false")).threads.map((t) => t.id)).toEqual([b.id]);

    expect((await call(s, "GET", "/api/admin/feedback?type=nope", op.auth)).status).toBe(400);
    expect((await call(s, "GET", "/api/admin/feedback?status=nope", op.auth)).status).toBe(400);
    expect((await call(s, "GET", "/api/admin/feedback?unread=maybe", op.auth)).status).toBe(400);
    expect((await call(s, "GET", "/api/admin/feedback?cursor=%21%21", op.auth)).status).toBe(400);
  });

  it("includes closed threads", async () => {
    const { s, alice, op } = await world();
    const a = await create(s, alice);
    tick(s);
    expect((await patch(s, op, a.id, { status: "wont_do" })).status).toBe(200);
    expect((await adminList(s, op)).threads.map((t) => t.status)).toEqual(["wont_do"]);
  });

  it("pages 50 at a time with an opaque cursor", async () => {
    const { s, alice, op } = await world();
    const rows = Array.from({ length: 51 }, (_, i) => ({
      userId: alice.userId,
      type: "bug",
      title: `T${i}`,
      createdAt: new Date(s.now.t + i * 1000),
      lastMessageAt: new Date(s.now.t + i * 1000),
    }));
    await db.orm.insert(feedbackThreads).values(rows);
    const p1 = await adminList(s, op);
    expect(p1.threads).toHaveLength(50);
    expect(p1.nextCursor).toEqual(expect.any(String));
    expect(p1.threads[0]!.title).toBe("T50");
    const p2 = await adminList(s, op, `?cursor=${encodeURIComponent(p1.nextCursor!)}`);
    expect(p2.threads.map((t) => t.title)).toEqual(["T0"]);
    expect(p2.nextCursor).toBeNull();
  });

  it("does not skip threads that share a timestamp across a page boundary", async () => {
    const { s, alice, op } = await world();
    const at = new Date(s.now.t);
    await db.orm
      .insert(feedbackThreads)
      .values(Array.from({ length: 53 }, (_, i) => ({ userId: alice.userId, type: "bug", title: `S${i}`, createdAt: at, lastMessageAt: at })));
    const p1 = await adminList(s, op);
    const p2 = await adminList(s, op, `?cursor=${encodeURIComponent(p1.nextCursor!)}`);
    expect(p2.threads).toHaveLength(3);
    expect(new Set([...p1.threads, ...p2.threads].map((t) => t.id)).size).toBe(53);
  });
});

describe("feedback admin: unread", () => {
  it("is unread for the operator until opened, and a user reply makes it unread again", async () => {
    const { s, alice, op } = await world();
    const t = await create(s, alice);
    expect((await adminList(s, op)).threads[0]!.unread).toBe(true);
    expect(await unreadCount(s, op)).toBe(1);

    tick(s);
    const got = await adminGet(s, op, t.id);
    expect(got).toMatchObject({ unread: false, userEmail: "alice@example.com", duplicateOfVisible: true });
    expect(got.entries).toHaveLength(1);
    expect((await adminList(s, op)).threads[0]!.unread).toBe(false);
    expect(await unreadCount(s, op)).toBe(0);

    tick(s);
    expect((await call(s, "POST", `/api/feedback/${t.id}/messages`, alice.auth, { body: "more" })).status).toBe(201);
    expect((await adminList(s, op)).threads[0]!.unread).toBe(true);
    expect(await unreadCount(s, op)).toBe(1);
    await adminGet(s, op, t.id);
    expect(await unreadCount(s, op)).toBe(0);
  });

  it("answers 404 for an unknown or malformed id", async () => {
    const { s, op } = await world();
    for (const id of [v7(), "not-a-uuid"]) {
      expect((await call(s, "GET", `/api/admin/feedback/${id}`, op.auth)).status).toBe(404);
      expect((await call(s, "POST", `/api/admin/feedback/${id}/messages`, op.auth, { body: "x" })).status).toBe(404);
      expect((await patch(s, op, id, { status: "planned" })).status).toBe(404);
    }
  });
});

describe("feedback admin: reply and status", () => {
  it("replies with 201, bumps last_message_at, reads for the operator, and unreads for the user", async () => {
    const { s, alice, op } = await world();
    const t = await create(s, alice);
    const created = s.now.t;
    tick(s);
    const r = await call(s, "POST", `/api/admin/feedback/${t.id}/messages`, op.auth, { body: "  Thanks  " });
    expect(r.status).toBe(201);
    expect(await json(r)).toMatchObject({ kind: "message", author: "operator", body: "Thanks" });
    const [row] = await db.orm.select().from(feedbackThreads).where(eq(feedbackThreads.id, t.id));
    expect(row!.lastMessageAt.getTime()).toBe(created + 1000);
    expect(row!.operatorReadAt!.getTime()).toBe(created + 1000);
    expect((await userGet(s, alice, t.id)).entries).toHaveLength(2);
    expect((await call(s, "POST", `/api/admin/feedback/${t.id}/messages`, op.auth, { body: "   " })).status).toBe(400);
  });

  it("writes one status event on a change, shows it to the user as unread, and none for the same status", async () => {
    const { s, alice, op } = await world();
    const t = await create(s, alice);
    tick(s);
    const r = await patch(s, op, t.id, { status: "planned" });
    expect(r.status).toBe(200);
    expect(await json(r)).toMatchObject({ status: "planned", userEmail: "alice@example.com" });
    expect(await eventCount(t.id)).toBe(1);

    const list = await json(await call(s, "GET", "/api/feedback", alice.auth));
    expect(list.threads[0]).toMatchObject({ status: "planned", unread: true });
    const mine = await userGet(s, alice, t.id);
    expect(mine.entries.map((e) => e.kind)).toEqual(["message", "status"]);
    expect(mine.entries[1]).toMatchObject({ from: "new", to: "planned" });

    tick(s);
    expect((await patch(s, op, t.id, { status: "planned" })).status).toBe(200);
    expect(await eventCount(t.id)).toBe(1);
  });

  it("writes the event and the message together on done + body", async () => {
    const { s, alice, op } = await world();
    const t = await create(s, alice);
    tick(s);
    const r = await patch(s, op, t.id, { status: "done", body: "Fixed" });
    expect(r.status).toBe(200);
    const out = await json(r);
    expect(out.status).toBe("done");
    expect(out.entries.map((e) => e.kind).sort()).toEqual(["message", "message", "status"]);
    expect(await eventCount(t.id)).toBe(1);
    expect(await messageCount(t.id)).toBe(2);
  });

  it("writes neither the event nor the message when the message insert fails", async () => {
    const { s, alice, op } = await world();
    const t = await create(s, alice);
    await db.sql.unsafe(`
      create or replace function feedback_test_fail() returns trigger as $$
      begin
        if new.author = 'operator' then raise exception 'forced failure'; end if;
        return new;
      end $$ language plpgsql;
      create trigger feedback_test_fail before insert on feedback_messages
        for each row execute function feedback_test_fail();
    `);
    try {
      tick(s);
      const r = await patch(s, op, t.id, { status: "done", body: "Fixed" });
      expect(r.status).toBe(500);
    } finally {
      await db.sql.unsafe("drop trigger feedback_test_fail on feedback_messages; drop function feedback_test_fail();");
    }
    expect(await eventCount(t.id)).toBe(0);
    expect(await messageCount(t.id)).toBe(1);
    const [row] = await db.orm.select().from(feedbackThreads).where(eq(feedbackThreads.id, t.id));
    expect(row!.status).toBe("new");
  });

  it("refuses a bad duplicateOf with 400 and leaves the status alone", async () => {
    const { s, alice, bob, op } = await world();
    const a = await create(s, alice);
    const b = await create(s, bob);
    const bad: unknown[] = [
      { status: "duplicate", duplicateOf: a.id }, // its own id (patched below on a)
      { status: "duplicate", duplicateOf: v7() }, // missing
      { status: "planned", duplicateOf: b.id }, // wrong status
      { status: "duplicate" }, // no target
      { status: "duplicate", duplicateOf: "nope" },
    ];
    for (const body of bad) {
      const r = await patch(s, op, a.id, body);
      expect(r.status, JSON.stringify(body)).toBe(400);
      expect(await code(r)).toBe("validation");
    }
    expect((await adminGet(s, op, a.id)).status).toBe("new");
    expect(await eventCount(a.id)).toBe(0);
  });

  it("handles a duplicate of another user's thread and of the owner's own, and clears it again", async () => {
    const { s, alice, bob, op } = await world();
    const a1 = await create(s, alice, { title: "first" });
    const a2 = await create(s, alice, { title: "second" });
    const b1 = await create(s, bob, { title: "other" });

    tick(s);
    let r = await patch(s, op, a2.id, { status: "duplicate", duplicateOf: b1.id });
    expect(r.status).toBe(200);
    expect(await json(r)).toMatchObject({ status: "duplicate", duplicateOf: b1.id, duplicateOfVisible: true });
    expect(await userGet(s, alice, a2.id)).toMatchObject({ status: "duplicate", duplicateOf: null, duplicateOfVisible: false });

    tick(s);
    r = await patch(s, op, a2.id, { status: "duplicate", duplicateOf: a1.id });
    expect(r.status).toBe(200);
    expect(await eventCount(a2.id)).toBe(1);
    expect(await userGet(s, alice, a2.id)).toMatchObject({ duplicateOf: a1.id, duplicateOfVisible: true });

    tick(s);
    r = await patch(s, op, a2.id, { status: "planned" });
    expect(await json(r)).toMatchObject({ status: "planned", duplicateOf: null });
    const [row] = await db.orm.select().from(feedbackThreads).where(eq(feedbackThreads.id, a2.id));
    expect(row!.duplicateOf).toBeNull();
  });

  it("lets the operator reply on a closed thread while the user is refused until it is reopened", async () => {
    const { s, alice, op } = await world();
    const t = await create(s, alice);
    tick(s);
    expect((await patch(s, op, t.id, { status: "done" })).status).toBe(200);
    tick(s);
    expect((await call(s, "POST", `/api/admin/feedback/${t.id}/messages`, op.auth, { body: "One more thing" })).status).toBe(201);
    const refused = await call(s, "POST", `/api/feedback/${t.id}/messages`, alice.auth, { body: "hello?" });
    expect(refused.status).toBe(409);
    expect(await code(refused)).toBe("thread_closed");

    tick(s);
    expect((await patch(s, op, t.id, { status: "under_review" })).status).toBe(200);
    expect((await call(s, "POST", `/api/feedback/${t.id}/messages`, alice.auth, { body: "hello?" })).status).toBe(201);
  });
});
