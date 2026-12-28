import { describe, expect, it } from "vitest";
import { generateKey } from "@vault/core";
import { MemoryStorage, VaultAccount, shownName, teamWarnings } from "../src/index.js";
import { FakeServer, autoVouchNewDevices } from "./fake-api.js";
import { A, B, EMAIL, readOut } from "./team-world.js";

/* Security audit 2026-12-28, thirteenth round, finding 6: an admin gives their team the name of another team of the user. */

const DAY = 86_400_000;

async function twoTeams() {
  autoVouchNewDevices(true);
  const server = new FakeServer();
  const keys = { [A]: generateKey(), [B]: generateKey() };
  const now = { t: Date.UTC(2026, 11, 1) };
  const storage = new MemoryStorage();
  const open = (u: string, s = new MemoryStorage()) =>
    VaultAccount.open({ signedRosters: true, rotateSignKey: true, api: server.client(u), storage: s, userId: u, accountKey: keys[u]!, userKeys: server.user(u).keys, now: () => new Date(now.t) });
  for (const u of [A, B]) server.addUser(u, EMAIL[u]!);
  const a = await open(A, storage);
  const b = await open(B);
  const family = await a.createTeam("Family");
  now.t = Date.UTC(2026, 11, 12);
  const contractors = await b.createTeam("Contractors");
  await b.invite(contractors, EMAIL[A]!);
  await a.acceptInvite((await a.invites())[0]!.id);
  const check = await b.confirm(contractors, A);
  const mine = await a.checkWithAdmin(contractors);
  expect(await mine.submit(readOut(mine, check))).toBe(true);
  expect(await check.submit(readOut(check, mine))).toBe(true);
  await check.commit();
  await a.sync();
  expect(a.team(contractors)?.name).toBe("Contractors");
  const shown = (x: VaultAccount) => Object.fromEntries(x.teams().map((t) => [t.id, shownName(t)]));
  return { server, open, storage, now, a, b, family, contractors, shown };
}

describe("a team that gets the name of another one", () => {
  it("both say since when the user has them; teams with a name of their own don't", async () => {
    const w = await twoTeams();
    expect(w.shown(w.a)).toEqual({ [w.family]: "Family", [w.contractors]: "Contractors" });
    // Also when it only looks the same: another case, and signs that don't show.
    for (const name of ["Family", " fam\u200bily", "F\u00adamily\u2060"]) {
      await w.b.rename(w.contractors, name);
      await w.a.sync();
      expect(w.shown(w.a)).toEqual({ [w.family]: "Family (since 2026-12-01)", [w.contractors]: `${name} (since 2026-12-12)` });
      expect(w.a.team(w.contractors)!.name).toBe(name);
    }
  });

  it("two the user has since the same day are still told apart", async () => {
    const w = await twoTeams();
    const other = await w.a.createTeam("Contractors");
    const names = Object.values(w.shown(w.a)).filter((n) => n.startsWith("Contractors"));
    expect(names).toHaveLength(2);
    expect(new Set(names).size).toBe(2);
    for (const n of names) expect(n).toMatch(/^Contractors \(since 2026-12-12, [0-9a-f]{4}\)$/);
    void other;
  });

  it("the new name is said for a week, also after a restart, and stays with the first name the user knew", async () => {
    const w = await twoTeams();
    await w.b.rename(w.contractors, "Step one");
    await w.a.sync();
    await w.b.rename(w.contractors, "Family");
    await w.a.sync();
    const said = [expect.stringContaining("“Contractors”")];
    expect(teamWarnings(w.a.team(w.contractors)!)).toEqual(said);
    expect(teamWarnings(w.a.team(w.family)!)).toEqual([]);
    w.a.close();
    const again = await w.open(A, w.storage);
    await again.sync();
    expect(teamWarnings(again.team(w.contractors)!)).toEqual(said);
    // After a key change the old name is still readable.
    await w.b.sync();
    w.now.t += 8 * DAY;
    await again.sync();
    expect(teamWarnings(again.team(w.contractors)!)).toEqual([]);
  });

  it("a change back, and one made on this device, say nothing", async () => {
    const w = await twoTeams();
    await w.b.rename(w.contractors, "Oops");
    await w.a.sync();
    await w.b.rename(w.contractors, "Contractors");
    await w.a.sync();
    expect(teamWarnings(w.a.team(w.contractors)!)).toEqual([]);
    await w.a.rename(w.family, "Home");
    await w.a.sync();
    expect(teamWarnings(w.a.team(w.family)!)).toEqual([]);
  });
});
