import { expect, it } from "vitest";
import { SESSIONS_PER_PAGE } from "@vault/api-client";
import { syncGate } from "../src/security/sync-gate.js";
import { newUser, setup } from "./helpers/auth.js";
import { withTestDb } from "./helpers/db.js";
import { call } from "./helpers/team.js";

// Security review 2026-12-26, tenth round, finding 11: the list of signed-in devices had no limit and wasn't counted: 14,400 sign-ins
// made every answer 4 MB.
const { db } = withTestDb();
type Page = { sessions: { id: string; current: boolean; createdAt: string }[]; more?: boolean };

it("comes in pages, this device first, then the newest, and is counted like a sync", async () => {
  const gate = syncGate(() => new Date());
  const charged: number[] = [];
  const s = setup(db, { syncGate: { ...gate, spend: (u, se, sp, n) => (sp === "sessions" && charged.push(n), gate.spend(u, se, sp, n)) } });
  const u = await newUser(s, "u@example.com");
  const at = new Date(s.now.t).toISOString();
  // Later ones than this device, and several at the same moment.
  await db.sql`insert into sessions (id, user_id, device_name, device_type, refresh_token_hash, created_at, last_seen_at)
    select gen_random_uuid(), ${u.userId}, 'x', 'web', md5(g::text), ${at}::timestamptz + (g / 7) * interval '1 second', ${at}::timestamptz from generate_series(1, 250) g`;
  const get = async (q = "") => {
    const res = await call(s, "GET", `/api/account/sessions${q}`, u.auth);
    expect(res.status).toBe(200);
    const text = await res.text();
    return { size: text.length, ...(JSON.parse(text) as Page) };
  };
  const first = await get();
  expect(first.sessions).toHaveLength(SESSIONS_PER_PAGE);
  expect(first.sessions[0]!.current).toBe(true);
  expect(first.more).toBe(true);
  expect(charged.at(-1)).toBeGreaterThanOrEqual(first.size);

  const all = [...first.sessions];
  for (let page: Page = first; page.more; ) {
    page = await get(`?before=${all.at(-1)!.id}`);
    all.push(...page.sessions);
  }
  expect(new Set(all.map((x) => x.id)).size).toBe(251);
  expect(all).toHaveLength(251);
  const times = all.slice(1).map((x) => Date.parse(x.createdAt));
  expect(times).toEqual([...times].sort((a, b) => b - a));

  expect((await call(s, "GET", "/api/account/sessions?before=x", u.auth)).status).toBe(400);
});

it("another account's session as the place to go on from gives nothing away", async () => {
  const s = setup(db);
  const u = await newUser(s, "u@example.com");
  const v = await newUser(s, "v@example.com");
  const theirs = ((await (await call(s, "GET", "/api/account/sessions", v.auth)).json()) as Page).sessions[0]!.id;
  expect(await (await call(s, "GET", `/api/account/sessions?before=${theirs}`, u.auth)).json()).toEqual({ sessions: [], more: false });
});
