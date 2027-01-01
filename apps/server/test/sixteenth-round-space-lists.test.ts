import { describe, expect, it } from "vitest";
import { bearer, loginBody, newUser, setup } from "./helpers/auth.js";
import { withTestDb } from "./helpers/db.js";
import { call } from "./helpers/team.js";

// Security audit 2026-12-31, sixteenth round, finding 12: one long vault list used up the characters of a day, and of the 60 lists
// that are kept for it only 4 were left.
const { db } = withTestDb();
const OWNER = "owner@example.com";
const MINUTE = 60_000;
const list = (text: string, chars = 40) => `v1.AAAAAAAAAAAAAAAA.${text}${"A".repeat(chars)}`;

async function world() {
  const s = setup(db);
  const u = await newUser(s, OWNER);
  let revision = 0;
  const put = async (text: string, chars?: number) => {
    const r = await call(s, "PUT", "/api/account/space-list", u.auth, { enc: list(text, chars), baseRevision: revision, accountKeyVersion: 1 });
    expect(r.status).toBe(200);
    revision = ((await r.json()) as { revision: number }).revision;
  };
  const kept = async () => {
    const auth = bearer(((await (await s.post("/api/auth/login", loginBody(u.authKey, OWNER))).json()) as { accessToken: string }).accessToken);
    const out: string[] = [];
    for (let before = "", more = true; more; ) {
      const r = (await (await call(s, "GET", `/api/account/space-lists${before}`, auth)).json()) as { lists: { enc: string; revision: number }[]; more: boolean };
      out.push(...r.lists.map((l) => l.enc));
      more = r.more;
      before = `?before=${r.lists.at(-1)!.revision}`;
    }
    return out;
  };
  return { s, u, put, kept, later: (ms: number) => void (s.now.t += ms) };
}

describe("the newest vault list, with a copy of the owner's session", () => {
  it.each([
    ["the thief's lists are small", 40],
    ["the first of the thief's lists has 131,100 characters", 131_100],
  ])("is kept: %s", async (_, first) => {
    const w = await world();
    let thief = 0;
    const junk = async (chars?: number) => {
      await w.put(`junk${thief++}`, chars);
      w.later(MINUTE);
    };
    // The owner's list from before; the thief puts junk over it, and the owner's app puts its own back.
    await w.put("before");
    w.later(MINUTE);
    await junk(first);
    // An ordinary day: the owner's app writes its list four times.
    for (let i = 0; i < 4; i++) {
      await w.put(`edit${i}`);
      w.later(MINUTE);
    }
    await w.put("with-the-new-vault");
    w.later(1000);
    await junk();
    await junk();
    expect(await w.kept()).toContain(list("with-the-new-vault"));
  });
});
