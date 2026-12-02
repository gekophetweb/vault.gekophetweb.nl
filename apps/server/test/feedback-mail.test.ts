import { describe, expect, it, vi } from "vitest";
import { bearer, loginBody, newUser, setup, type Setup } from "./helpers/auth.js";
import { withTestDb } from "./helpers/db.js";
import { setOperator } from "../src/db/operator.js";
import { subjectSafe } from "../src/mail/feedback-mails.js";

describe("subjectSafe", () => {
  it("collapses control and format characters (bidi, zero-width) to a space", () => {
    expect(subjectSafe("a‮b​c\r\nd")).toBe("a b c d");
  });

  it("cuts at 120 code points without splitting a surrogate pair", () => {
    const long = "😀".repeat(130);
    const out = subjectSafe(long);
    expect(Array.from(out)).toHaveLength(120);
    expect(out).toBe(`${"😀".repeat(119)}…`);
    expect(out).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    expect(subjectSafe("x".repeat(120))).toBe("x".repeat(120));
  });
});

const { db } = withTestDb();

type U = Awaited<ReturnType<typeof newUser>>;
const call = (s: Setup, method: string, path: string, h: Record<string, string>, body?: unknown) =>
  s.app.request(path, {
    method,
    headers: { "content-type": "application/json", ...h },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

const BIG = { feedbackCreate: { limit: 1000, windowMs: 3_600_000 }, feedbackMessage: { limit: 1000, windowMs: 3_600_000 } };
const MIN = 60_000;

async function world() {
  const s = setup(db, { rateLimits: BIG });
  const alice = await newUser(s, "alice@example.com");
  const op = await newUser(s, "op@example.com");
  expect(await setOperator(db, "op@example.com", true)).toBe("granted");
  s.mailer.sent.length = 0;
  return { s, alice, op };
}

async function create(s: Setup, u: U, over: Record<string, unknown> = {}) {
  const res = await call(s, "POST", "/api/feedback", u.auth, { type: "bug", title: "It broke", body: "SECRET-BODY-1", ...over });
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string };
}
const opReply = (s: Setup, op: U, id: string, body = "SECRET-REPLY") =>
  call(s, "POST", `/api/admin/feedback/${id}/messages`, op.auth, { body });
const userReply = (s: Setup, u: U, id: string, body = "SECRET-USER-REPLY") =>
  call(s, "POST", `/api/feedback/${id}/messages`, u.auth, { body });
const patch = (s: Setup, op: U, id: string, body: unknown) => call(s, "PATCH", `/api/admin/feedback/${id}`, op.auth, body);

describe("feedback mails", () => {
  it("mails every operator about new feedback and not the user", async () => {
    const { s, alice } = await world();
    const op2 = await newUser(s, "op2@example.com");
    expect(await setOperator(db, "op2@example.com", true)).toBe("granted");
    expect(op2.userId).toBeTruthy();
    s.mailer.sent.length = 0;
    const t = await create(s, alice, { title: "Crash on save" });
    const to = s.mailer.sent.map((m) => m.to).sort();
    expect(to).toEqual(["op2@example.com", "op@example.com"]);
    for (const m of s.mailer.sent) {
      expect(m.text).toContain(`/admin/feedback/${t.id}`);
      expect(m.text).toContain("alice@example.com");
      expect(m.text).not.toContain("SECRET-BODY-1");
    }
  });

  it("throttles operator replies to the user: 5 min none, 11 min one", async () => {
    const { s, alice, op } = await world();
    const t = await create(s, alice);
    s.mailer.sent.length = 0;
    expect((await opReply(s, op, t.id)).status).toBe(201);
    expect(s.mailer.sent).toHaveLength(1);
    const m = s.mailer.sent[0]!;
    expect(m.to).toBe("alice@example.com");
    expect(m.subject).toBe("Reply to your feedback: It broke");
    expect(m.text).toContain(`/feedback/${t.id}`);
    expect(m.text).not.toContain("SECRET-REPLY");
    s.now.t += 5 * MIN;
    await opReply(s, op, t.id);
    expect(s.mailer.sent).toHaveLength(1);
    s.now.t += 6 * MIN;
    await opReply(s, op, t.id);
    expect(s.mailer.sent).toHaveLength(2);
  });

  it("sends one combined mail for status plus body, and a status mail for status alone", async () => {
    const { s, alice, op } = await world();
    const t = await create(s, alice);
    s.mailer.sent.length = 0;
    expect((await patch(s, op, t.id, { status: "planned", body: "SECRET-REPLY" })).status).toBe(200);
    expect(s.mailer.sent).toHaveLength(1);
    expect(s.mailer.sent[0]!.subject).toBe("Reply to your feedback: It broke");
    expect(s.mailer.sent[0]!.text).toContain("Planned");
    expect(s.mailer.sent[0]!.text).not.toContain("SECRET-REPLY");
    s.now.t += 11 * MIN;
    expect((await patch(s, op, t.id, { status: "done" })).status).toBe(200);
    expect(s.mailer.sent).toHaveLength(2);
    expect(s.mailer.sent[1]!.subject).toBe("Your feedback is now: Done");
    expect(s.mailer.sent[1]!.to).toBe("alice@example.com");
  });

  it("does not mail when nothing changed", async () => {
    const { s, alice, op } = await world();
    const t = await create(s, alice);
    s.mailer.sent.length = 0;
    await patch(s, op, t.id, { status: "new" });
    expect(s.mailer.sent).toHaveLength(0);
  });

  it("mails operators about a user reply, throttled", async () => {
    const { s, alice, op } = await world();
    const t = await create(s, alice);
    s.mailer.sent.length = 0;
    await userReply(s, alice, t.id);
    expect(s.mailer.sent).toHaveLength(0); // the create mail was just sent
    s.now.t += 11 * MIN;
    await userReply(s, alice, t.id);
    expect(s.mailer.sent).toHaveLength(1);
    expect(s.mailer.sent[0]!.to).toBe("op@example.com");
    expect(s.mailer.sent[0]!.text).toContain(`/admin/feedback/${t.id}`);
    expect(s.mailer.sent[0]!.text).not.toContain("SECRET-USER-REPLY");
    expect(op.userId).toBeTruthy();
  });

  it("never mails the actor about their own thread; the other operator still gets mail", async () => {
    const { s, op } = await world();
    const t = await create(s, op);
    expect(s.mailer.sent).toHaveLength(0); // sole operator is the actor
    await opReply(s, op, t.id);
    expect(s.mailer.sent).toHaveLength(0); // owner is the actor
    const op2 = await newUser(s, "op2@example.com");
    expect(await setOperator(db, "op2@example.com", true)).toBe("granted");
    s.mailer.sent.length = 0;
    s.now.t += 11 * MIN;
    await userReply(s, op, t.id);
    expect(s.mailer.sent.map((m) => m.to)).toEqual(["op2@example.com"]);
    expect(op2.userId).toBeTruthy();
  });

  it("strips line breaks from the subject", async () => {
    const { s, alice, op } = await world();
    const t = await create(s, alice, { title: "Crash\r\nBcc: x@y.z" });
    s.mailer.sent.length = 0;
    await opReply(s, op, t.id);
    const subject = s.mailer.sent[0]!.subject;
    expect(subject).not.toMatch(/[\r\n]/);
    expect(subject).toBe("Reply to your feedback: Crash Bcc: x@y.z");
  });

  it("still answers 201 when the mailer throws", async () => {
    const { s, alice } = await world();
    s.mailer.send = async () => {
      throw new Error("smtp down");
    };
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const res = await call(s, "POST", "/api/feedback", alice.auth, { type: "bug", title: "T", body: "B" });
      expect(res.status).toBe(201);
      expect(spy).toHaveBeenCalled();
      expect(JSON.stringify(spy.mock.calls)).not.toContain("smtp down");
    } finally {
      spy.mockRestore();
    }
  });

  it("keeps the throttle across app instances", async () => {
    const { s, alice, op } = await world();
    const t = await create(s, alice);
    s.mailer.sent.length = 0;
    await opReply(s, op, t.id);
    expect(s.mailer.sent).toHaveLength(1);
    const s2 = setup(db, { rateLimits: BIG, now: s.now.t + 5 * MIN });
    const lr = await s2.post("/api/auth/login", loginBody(op.authKey, "op@example.com"));
    expect(lr.status).toBe(200);
    const op2 = { ...op, auth: bearer(((await lr.json()) as { accessToken: string }).accessToken) };
    expect((await opReply(s2, op2, t.id)).status).toBe(201);
    expect(s2.mailer.sent).toHaveLength(0);
    s2.now.t += 6 * MIN;
    await opReply(s2, op2, t.id);
    expect(s2.mailer.sent).toHaveLength(1);
  });
});
