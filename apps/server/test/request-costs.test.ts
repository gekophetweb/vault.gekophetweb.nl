import { describe, expect, it } from "vitest";
import { v7 as uuid } from "uuid";
import { feedbackMessages } from "../src/db/schema.js";
import { WRITES_AT_ONCE, WRITES_WAITING, syncGate } from "../src/security/sync-gate.js";
import { newUser, setup } from "./helpers/auth.js";
import { withTestDb } from "./helpers/db.js";
import { call, makeTeam } from "./helpers/team.js";

// What one account, or nobody at all, can make the server do or hold with cheap requests (security review 2026-12-23).
const { db } = withTestDb();

/** A body that sends `first` and then nothing more. `read`: how many bytes were taken from it. */
function unfinished(first: string, pieces = 1) {
  const seen = { read: 0 };
  let sent = 0;
  const piece = new TextEncoder().encode(first);
  const body = new ReadableStream<Uint8Array>(
    {
      pull(ctl) {
        if (sent >= pieces) return new Promise(() => undefined);
        sent++;
        seen.read += piece.byteLength;
        ctl.enqueue(piece);
      },
    },
    { highWaterMark: 0 },
  );
  return { body, seen };
}

describe("account uploads", () => {
  it("nothing of a body without a stated length is read before the sign-in check", async () => {
    const s = setup(db);
    for (const path of ["/api/account/key-rotation/x/commit", "/api/account/password"]) {
      const { body, seen } = unfinished("x".repeat(1000), 5);
      const res = await Promise.race([
        s.app.request(path, { method: "POST", headers: { "content-type": "application/json" }, body, duplex: "half" } as RequestInit),
        new Promise<null>((r) => setTimeout(() => r(null), 2_000)),
      ]);
      expect(res?.status, path).toBe(401);
      expect(seen.read, path).toBe(0);
    }
  });
});

describe("team key change uploads", () => {
  it("a small one that never ends gives its place back soon", async () => {
    const s = setup(db);
    const admin = await newUser(s, "admin@example.com");
    const team = await makeTeam(s, admin);
    const { body } = unfinished("x".repeat(999));
    const started = Date.now();
    const res = await Promise.race([
      s.app.request(`/api/teams/${team.id}/rotate`, {
        method: "POST",
        headers: { "content-type": "application/json", "content-length": "1000", ...admin.auth },
        body,
        duplex: "half",
      } as RequestInit),
      new Promise<null>((r) => setTimeout(() => r(null), 9_000)),
    ]);
    expect(res?.status).toBe(408);
    expect(Date.now() - started).toBeLessThan(8_000);
  });
});

describe("feedback conversations", () => {
  it("reading one is limited per account", async () => {
    const s = setup(db, { rateLimits: { feedbackRead: { limit: 2, windowMs: 60_000 } } });
    const u = await newUser(s, "a@example.com");
    const { id } = (await (await call(s, "POST", "/api/feedback", u.auth, { type: "bug", title: "t", body: "b" })).json()) as { id: string };
    const read = async (n: number) => (await call(s, "GET", `/api/feedback/${id}`, { ...u.auth, "cf-connecting-ip": `198.51.100.${n}` })).status;
    expect([await read(1), await read(2), await read(3)]).toEqual([200, 200, 429]);
  });

  it("one takes 200 000 characters of its user in all", async () => {
    const s = setup(db);
    const u = await newUser(s, "a@example.com");
    const { id } = (await (await call(s, "POST", "/api/feedback", u.auth, { type: "bug", title: "t", body: "b" })).json()) as { id: string };
    await db.orm.insert(feedbackMessages).values(Array.from({ length: 19 }, () => ({ threadId: id, author: "user" as const, body: "x".repeat(10_000), createdAt: new Date(s.now.t) })));
    const reply = (n: number) => call(s, "POST", `/api/feedback/${id}/messages`, u.auth, { body: "x".repeat(n) });
    expect((await reply(9_999)).status).toBe(201);
    const full = await reply(1);
    expect(full.status).toBe(400);
    expect(((await full.json()) as { code: string }).code).toBe("limit");
  });
});

describe("writes to a vault", () => {
  it("an account has a few at once; the rest wait without a database connection, and too many are refused", async () => {
    const gate = syncGate(() => new Date());
    const s = setup(db, { syncGate: gate });
    const u = await newUser(s, "a@example.com");
    const other = await newUser(s, "b@example.com");
    const put = (who: typeof u) =>
      call(s, "PUT", `/api/items/${uuid()}`, who.auth, { baseRevision: null, folderId: null, accountKeyVersion: 1, wrappedItemKey: "v1.AAAAAAAAAAAAAAAA.xx", payloadEnc: "v1.AAAAAAAAAAAAAAAA.xx" });
    const turns = await Promise.all(Array.from({ length: WRITES_AT_ONCE }, () => gate.enterWrite(u.userId)));
    let done = false;
    const waits = Promise.resolve(put(u)).then((r: Response) => ((done = true), r));
    expect((await put(other)).status).toBe(201);
    await new Promise((r) => setTimeout(r, 200));
    expect(done).toBe(false);
    // The queue is full: refused at once.
    const queued = Array.from({ length: WRITES_WAITING - 1 }, () => gate.enterWrite(u.userId));
    expect((await put(u)).status).toBe(429);
    for (const t of turns) t!();
    expect((await waits).status).toBe(201);
    for (const q of queued) (await q)!();
    expect((await put(u)).status).toBe(201);
  });
});

describe("a team's member lists", () => {
  it("come in pages of a limited size, count towards a limit, and wait their turn", async () => {
    const spent: [string | null, number][] = [];
    const max = { bytes: Number.POSITIVE_INFINITY, full: false };
    const real = syncGate(() => new Date());
    const s = setup(db, {
      syncGate: {
        ...real,
        enter: async (id) => (max.full ? null : real.enter(id)),
        spend: (_u, _s, space, bytes) => (bytes > max.bytes ? false : (spent.push([space, bytes]), true)),
      },
    });
    const admin = await newUser(s, "admin@example.com");
    const team = await makeTeam(s, admin);
    const size = 90_000;
    await db.sql`insert into team_rosters (team_id, seq, key_version, roster_enc) select ${team.id}::uuid, n, 1, ${"v1.AAAAAAAAAAAAAAAA." + "x".repeat(size)} from generate_series(1, 20) n`;
    const page = (since: number) => call(s, "GET", `/api/teams/${team.id}/rosters?since=${since}`, admin.auth);
    const seqs: number[] = [];
    for (let more = true; more; ) {
      const res = await page(seqs.at(-1) ?? 0);
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text.length).toBeLessThan(600_000);
      const got = JSON.parse(text) as { rosters: { seq: number }[]; more: boolean };
      seqs.push(...got.rosters.map((r) => r.seq));
      more = got.more;
    }
    expect(seqs).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    expect(spent.filter(([space]) => space === `${team.id}:rosters`).reduce((n, [, b]) => n + b, 0)).toBeGreaterThan(20 * size);
    max.bytes = 1000;
    expect((await page(0)).status).toBe(429);
    max.bytes = Number.POSITIVE_INFINITY;
    max.full = true;
    expect((await page(0)).status).toBe(429);
  });
});
