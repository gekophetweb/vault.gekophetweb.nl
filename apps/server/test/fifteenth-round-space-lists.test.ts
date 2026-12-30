import { describe, expect, it } from "vitest";
import { FIRST_CHARS_OF_DAY, FIRST_OF_DAY, LONGEST_OF_DAY, MORE_OF_DAY, SPACE_LISTS_CHARS } from "../src/account/space-lists.js";
import { bearer, loginBody, newUser, setup } from "./helpers/auth.js";
import { withTestDb } from "./helpers/db.js";
import { call } from "./helpers/team.js";

// Security audit 2026-12-29, fifteenth round, finding 14: on a day with five changes, a copy of the session of the owner's own device
// pushed the list with the key of their new vault out of the history, by saving junk a second later.
const { db } = withTestDb();
const OWNER = "owner@example.com";
const HOUR = 3_600_000;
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
    return ((await (await call(s, "GET", "/api/account/space-lists", auth)).json()) as { lists: { enc: string }[] }).lists.map((l) => l.enc);
  };
  const later = (ms: number) => void (s.now.t += ms);
  return { s, u, put, kept, later };
}

describe("the vault list of a busy day, with the owner's own session copied (finding 14)", () => {
  it.each([5, 12, 40])("the newest one stays after %i other changes, though it was only there for a second", async (others) => {
    const w = await world();
    for (let i = 0; i < others; i++) {
      await w.put(`edit${i}`);
      w.later(5000);
    }
    await w.put("with-the-new-vault");
    w.later(1000);
    for (let i = 0; i < 3; i++) {
      await w.put(`junk${i}`);
      w.later(2 * MINUTE);
    }
    expect(await w.kept()).toContain(list("with-the-new-vault"));
  });

  it("control: what is kept of a day has an end, in lists and in characters", async () => {
    const w = await world();
    for (let i = 0; i < MORE_OF_DAY + 20; i++) {
      await w.put(`n${i}`);
      w.later(1000);
    }
    expect((await w.kept()).length).toBeLessThanOrEqual(MORE_OF_DAY + LONGEST_OF_DAY + 1);
    const big = await db.sql`select coalesce(sum(octet_length(enc)), 0)::int as n from space_list_history`;
    w.later(24 * HOUR);
    const auth = bearer(((await (await w.s.post("/api/auth/login", loginBody(w.u.authKey, OWNER))).json()) as { accessToken: string }).accessToken);
    w.u.auth = auth;
    const LARGE = 33_000;
    for (let i = 0; i < 12; i++) {
      await w.put(`large${i}`, LARGE);
      w.later(1000);
    }
    const [now] = await db.sql`select sum(octet_length(enc))::int as n from space_list_history`;
    const ofDay = Number(now!.n) - Number(big[0]!.n);
    // 35 days of those still fit in what one session may keep, so none is ever left out for its size.
    expect(35 * ofDay).toBeLessThanOrEqual(SPACE_LISTS_CHARS);
    expect(ofDay).toBeLessThanOrEqual(Math.max(FIRST_CHARS_OF_DAY, FIRST_OF_DAY * (LARGE + 100)) + (LONGEST_OF_DAY + 1) * (LARGE + 100));
  });
});
