import { describe, expect, it } from "vitest";
import { v7 as uuid } from "uuid";
import { FIRST_OF_DAY, LONGEST_OF_DAY, SPACE_LISTS_CHARS, SPACE_LISTS_KEPT_MS, SPACE_LISTS_PAGE_CHARS, keepSpaceList, purgeSpaceLists } from "../src/account/space-lists.js";
import { bearer, loginBody, newUser, setup, type Setup } from "./helpers/auth.js";
import { withTestDb } from "./helpers/db.js";
import { call } from "./helpers/team.js";

// Security review 2026-12-25, eighth round: what a stolen session (no password) could do to the account.
const { db } = withTestDb();
const OWNER = "owner@example.com";
const enc = "v1.AAAAAAAAAAAAAAAA.xx";
const list = (text: string, chars = 40) => `v1.AAAAAAAAAAAAAAAA.${text}${"A".repeat(chars)}`;
type Auth = Record<string, string>;
type Lists = { lists: { enc: string; revision: number; replacedAt: string }[]; more: boolean };

const signIn = async (s: Setup, authKey: string) => {
  const res = await s.post("/api/auth/login", loginBody(authKey, OWNER));
  expect(res.status).toBe(200);
  return bearer(((await res.json()) as { accessToken: string }).accessToken);
};

describe("earlier space lists", () => {
  let revision = 0;
  const put = async (s: Setup, auth: Auth, text: string, chars?: number) => {
    const res = await call(s, "PUT", "/api/account/space-list", auth, { enc: list(text, chars), baseRevision: revision, accountKeyVersion: 1 });
    expect(res.status).toBe(200);
    revision = ((await res.json()) as { revision: number }).revision;
  };
  const page = async (s: Setup, auth: Auth, before?: number) => {
    const res = await call(s, "GET", `/api/account/space-lists${before === undefined ? "" : `?before=${before}`}`, auth);
    expect(res.status).toBe(200);
    return (await res.json()) as Lists;
  };
  const start = async () => {
    revision = 0;
    const s = setup(db);
    const u = await newUser(s, OWNER);
    return { s, u };
  };

  it("the one a stolen session replaced stays, however many it puts after it", async () => {
    const { s, u } = await start();
    await put(s, u.auth, "good");
    s.now.t += 5 * 60_000;
    for (let i = 0; i < 40; i++) {
      await put(s, u.auth, `junk${i}`);
      s.now.t += 1000;
    }
    const { lists, more } = await page(s, u.auth);
    expect(more).toBe(false);
    expect(lists.at(-1)!.enc).toBe(list("good"));
    expect(lists.length).toBeLessThanOrEqual(FIRST_OF_DAY + LONGEST_OF_DAY);
    expect(lists.map((l) => l.revision)).toEqual(lists.map((l) => l.revision).sort((a, b) => b - a));
  });

  it("the last one of a busy day stays too when it stood for a while, and it all goes after 35 days", async () => {
    const { s, u } = await start();
    for (let i = 0; i < 10; i++) {
      await put(s, u.auth, `edit${i}`);
      s.now.t += 60_000;
    }
    s.now.t += 3 * 3_600_000;
    const thief = await signIn(s, u.authKey);
    for (let i = 0; i < 20; i++) {
      await put(s, thief, `junk${i}`);
      s.now.t += 1000;
    }
    const kept = async () => (await page(s, thief)).lists.map((l) => l.enc);
    expect(await kept()).toContain(list("edit9"));
    expect(await kept()).toContain(list("edit0"));
    await purgeSpaceLists(db, new Date(s.now.t + SPACE_LISTS_KEPT_MS - 86_400_000));
    expect(await kept()).toContain(list("edit9"));
    await purgeSpaceLists(db, new Date(s.now.t + SPACE_LISTS_KEPT_MS + 1000));
    expect(await kept()).toEqual([]);
  });

  it("over the total, the largest go first; an answer has a size too and the rest comes in the next", async () => {
    const { s, u } = await start();
    await put(s, u.auth, "good");
    const day = 86_400_000;
    const row = async (n: number, days: number) =>
      db.sql`insert into space_list_history (user_id, revision, enc, account_key_version, replaced_at)
        select ${u.userId}, ${n}, ${list("big", 255 * 1024)}, 1, ${new Date(s.now.t + days * day).toISOString()}::timestamptz`;
    await put(s, u.auth, "junk");
    for (let i = 0; i < 33; i++) await row(100 + i, 1 + Math.floor(i / 4));
    await db.orm.transaction((tx) => keepSpaceList(tx, u.userId, new Date(s.now.t)));
    const [total] = await db.sql`select sum(octet_length(enc))::int as n from space_list_history where user_id = ${u.userId}`;
    expect(total!.n).toBeLessThanOrEqual(SPACE_LISTS_CHARS);
    let before: number | undefined;
    const seen: string[] = [];
    for (;;) {
      const p = await page(s, u.auth, before);
      expect(p.lists.reduce((n, l) => n + l.enc.length, 0)).toBeLessThanOrEqual(SPACE_LISTS_PAGE_CHARS);
      seen.push(...p.lists.map((l) => l.enc));
      if (!p.more) break;
      before = p.lists.at(-1)!.revision;
    }
    expect(seen).toContain(list("good"));
    expect(seen.length).toBeGreaterThan(20);
  });

  it("are the account's own, and nothing is kept of a refused write", async () => {
    const { s, u } = await start();
    await put(s, u.auth, "one");
    await put(s, u.auth, "two");
    const res = await call(s, "PUT", "/api/account/space-list", u.auth, { enc: list("late"), baseRevision: 1, accountKeyVersion: 1 });
    expect(res.status).toBe(409);
    expect((await page(s, u.auth)).lists.map((l) => l.enc)).toEqual([list("one")]);
    const other = await newUser(s, "other@example.com");
    expect(await page(s, other.auth)).toEqual({ lists: [], more: false });
    expect((await call(s, "GET", "/api/account/space-lists", {})).status).toBe(401);
    expect((await call(s, "GET", "/api/account/space-lists?before=x", u.auth)).status).toBe(400);
    // Under another account key they open for nobody who should.
    await db.sql`update users set account_key_version = 2 where id = ${u.userId}`;
    expect((await page(s, u.auth)).lists).toEqual([]);
  });
});
