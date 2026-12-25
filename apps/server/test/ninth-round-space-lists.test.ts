import { describe, expect, it } from "vitest";
import { FIRST_OF_DAY } from "../src/account/space-lists.js";
import { bearer, loginBody, newUser, setup, type Setup } from "./helpers/auth.js";
import { withTestDb } from "./helpers/db.js";
import { call } from "./helpers/team.js";

// Security review 2026-12-25, ninth round, finding 12: the places a day has in the history of space lists were shared, so one
// stolen session could take them all from the owner's real lists.
const { db } = withTestDb();
const OWNER = "owner@example.com";
const HOUR = 3_600_000;
const list = (text: string) => `v1.AAAAAAAAAAAAAAAA.${text}${"A".repeat(40)}`;
type Auth = Record<string, string>;

const world = async () => {
  const s = setup(db);
  const u = await newUser(s, OWNER);
  // The thief's session: copied from a device, no password.
  const res = await s.post("/api/auth/login", loginBody(u.authKey, OWNER));
  const thief = bearer(((await res.json()) as { accessToken: string }).accessToken);
  let revision = 0;
  const put = async (auth: Auth, text: string) => {
    const r = await call(s, "PUT", "/api/account/space-list", auth, { enc: list(text), baseRevision: revision, accountKeyVersion: 1 });
    expect(r.status).toBe(200);
    revision = ((await r.json()) as { revision: number }).revision;
  };
  const kept = async (auth: Auth) => ((await (await call(s, "GET", "/api/account/space-lists", auth)).json()) as { lists: { enc: string }[] }).lists.map((l) => l.enc);
  return { s, u, thief, put, kept };
};
/** Access tokens last 15 minutes: a new one of the same account (which one doesn't matter to the server's history). */
const fresh = async (s: Setup, authKey: string) => bearer(((await (await s.post("/api/auth/login", loginBody(authKey, OWNER))).json()) as { accessToken: string }).accessToken);

describe("space list history", () => {
  it("keeps a list made on a day a stolen session wrote many", async () => {
    const { s, u, put, kept } = await world();
    await put(u.auth, "teams-of-yesterday");
    s.now.t += 24 * HOUR; // 00:00 UTC the next day
    const t = await fresh(s, u.authKey);
    // Five quick writes: the real list and three of junk take the FIRST_OF_DAY places. The last one stands for the night.
    for (let i = 0; i <= FIRST_OF_DAY; i++) {
      await put(t, `junk${i}`);
      s.now.t += 1000;
    }
    s.now.t += 8 * HOUR;
    // 08:00: the owner's web app repairs the list (replacing junk that stood for 8 hours: a LONGEST_OF_DAY place).
    let o = await fresh(s, u.authKey);
    await put(o, "teams-of-yesterday-again");
    // 08:30: the owner makes a vault (or joins a team); its key anchor is only in this list. Later they sign out: the browser forgets it.
    s.now.t += HOUR / 2;
    o = await fresh(s, u.authKey);
    await put(o, "with-the-new-vault");
    s.now.t += 5 * HOUR; // it even stands for five hours
    await put(await fresh(s, u.authKey), "junk-last");
    const lists = await kept(await fresh(s, u.authKey));
    expect(lists).toContain(list("teams-of-yesterday"));
    expect(lists).toContain(list("with-the-new-vault"));
  });

  it("keeps a real list when junk stood longer the same day", async () => {
    const { s, u, put, kept } = await world();
    // A busy first day (a few vaults and teams made): no thief yet.
    for (let i = 0; i < 6; i++) {
      await put(u.auth, `edit${i}`);
      s.now.t += 60_000;
    }
    await put(u.auth, "real");
    s.now.t += 2 * HOUR;
    const t = await fresh(s, u.authKey);
    await put(t, "junk0");
    expect(await kept(t)).toContain(list("real")); // the design: "the last list of a busy day isn't lost to a burst after it"
    s.now.t += 3 * HOUR;
    const later = await fresh(s, u.authKey);
    await put(later, "junk1"); // one more request, three hours later
    expect(await kept(later)).toContain(list("real"));
  });
});
