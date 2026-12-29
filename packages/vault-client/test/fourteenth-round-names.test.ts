import { describe, expect, it } from "vitest";
import { generateKey } from "@vault/core";
import { MemoryStorage, VaultAccount, shownName, teamWarnings } from "../src/index.js";
import { FakeServer, autoVouchNewDevices } from "./fake-api.js";
import { A, B, C, EMAIL, readOut } from "./team-world.js";

/* Security audit 2026-12-28, fourteenth round, findings 4 and 5: B, admin of "Contractors", makes it look like A's team "Family". */

const DAY = 86_400_000;
const LOOK_ALIKE = "F\u0430mily"; // with the Cyrillic letter that looks like an a

async function twoTeams() {
  autoVouchNewDevices(true);
  const server = new FakeServer();
  const keys: Record<string, Uint8Array> = { [A]: generateKey(), [B]: generateKey(), [C]: generateKey() };
  const now = { t: Date.UTC(2026, 11, 1) };
  const storage = new MemoryStorage();
  const open = (u: string, s = new MemoryStorage()) =>
    VaultAccount.open({ signedRosters: true, rotateSignKey: true, api: server.client(u), storage: s, userId: u, accountKey: keys[u]!, userKeys: server.user(u).keys, now: () => new Date(now.t) });
  for (const u of [A, B, C]) server.addUser(u, EMAIL[u]!);
  const a = await open(A, storage);
  const b = await open(B);
  const c = await open(C);
  const family = await a.createTeam("Family");
  now.t = Date.UTC(2026, 11, 12);
  const contractors = await b.createTeam("Contractors");

  const join = async (x: VaultAccount, u: string) => {
    await b.invite(contractors, EMAIL[u]!);
    await x.acceptInvite((await x.invites())[0]!.id);
    const check = await b.confirm(contractors, u);
    const mine = await x.checkWithAdmin(contractors);
    expect(await mine.submit(readOut(mine, check))).toBe(true);
    expect(await check.submit(readOut(check, mine))).toBe(true);
    await check.commit();
    await x.sync();
  };
  await join(a, A);
  await join(c, C);
  const t = server.team(contractors);
  const warnings = (x: VaultAccount) => teamWarnings(x.team(contractors)!);
  return { server, open, storage, now, a, b, c, family, contractors, join, t, warnings };
}
const said = [expect.stringContaining("“Contractors”")];

describe("teams that only look the same (finding 4)", () => {
  it("every team says since when the user has it, as soon as there are two; a team on its own doesn't", async () => {
    const w = await twoTeams();
    expect(w.a.teams().map(shownName).sort()).toEqual(["Contractors (since 2026-12-12)", "Family (since 2026-12-01)"]);
    expect(w.c.teams().map(shownName)).toEqual(["Contractors"]);
    // The user names their own vaults: those only say it next to one that looks the same.
    await w.a.createVault("Hobby");
    expect(w.a.personalVaults().map(shownName)).toEqual(["Hobby"]);
  });

  it.each([
    ["turned around with a direction sign", "\u202eylimaF", "ylimaF (since 2026-12-12)"],
    ["with blank signs after it", `Family${"\u2800\u3000 ".repeat(50)}`, "Family (since 2026-12-12)"],
    ["with lines after it", "Family\n\n\n\n", "Family (since 2026-12-12)"],
    ["very long", `Family ${"x".repeat(500)}`, `Family ${"x".repeat(33)}… (since 2026-12-12)`],
    ["cut in the middle of a sign", `${"x".repeat(39)}😀😀`, `${"x".repeat(39)}… (since 2026-12-12)`],
  ])("a name %s can't hide the date", (_, name, shown) => {
    expect(shownName({ name, since: "2026-12-12" })).toBe(shown);
  });

  it("a name is shown as it is without a date, and one with signs of more than one part stays whole", () => {
    expect(shownName({ name: " Fa\u200bmily " })).toBe(" Fa\u200bmily ");
    expect(shownName({ name: "👨‍👩‍👧 Home", since: "2026-12-12" })).toBe("👨‍👩‍👧 Home (since 2026-12-12)");
  });
});

describe("a rename nobody is told about (finding 5)", () => {
  it.each(["", " ", "\u200b", "\u2800"])("by a name that shows nothing (%j), and the real one a week later", async (blank) => {
    const w = await twoTeams();
    await w.b.rename(w.contractors, blank);
    await w.a.sync();
    expect(w.warnings(w.a)).toEqual(said);
    w.now.t += 8 * DAY;
    await w.a.sync();
    await w.b.rename(w.contractors, LOOK_ALIKE);
    await w.a.sync();
    expect(w.warnings(w.a)).toEqual(said);
  });

  it("by a name that doesn't open, and the user's app restarts before the real one", async () => {
    const w = await twoTeams();
    w.t.nameEnc = w.server.team(w.family).nameEnc;
    await w.a.sync();
    w.a.close();
    await w.a.written();
    const again = await w.open(A, w.storage);
    await again.sync();
    await w.b.rename(w.contractors, LOOK_ALIKE);
    await again.sync();
    expect(again.team(w.contractors)!.name).toBe(LOOK_ALIKE);
    expect(w.warnings(again)).toEqual(said);
  });

  it("while the user isn't in the team: removed, and invited again to the renamed team, which has a new key by then", async () => {
    const w = await twoTeams();
    await w.b.remove(w.contractors, A);
    await w.a.sync();
    expect(w.a.team(w.contractors)).toBeUndefined();
    await w.b.rename(w.contractors, LOOK_ALIKE);
    await w.join(w.a, A);
    if (w.a.rejoinedTeams().length > 0) await w.a.acknowledgeTeam(w.contractors);
    await w.a.sync();
    expect(w.a.team(w.contractors)!).toMatchObject({ name: LOOK_ALIKE, keyVersion: 2 });
    expect(w.warnings(w.a)).toEqual(said);
  });

  it.each([
    ["", false],
    [", and the user's app restarts meanwhile", true],
  ])("while the user has no access for a while%s", async (_, restart) => {
    const w = await twoTeams();
    w.t.members.get(A)!.suspended = true;
    await w.a.sync();
    expect(w.a.team(w.contractors)).toBeUndefined();
    let a = w.a;
    if (restart) {
      a.close();
      await a.written();
      a = await w.open(A, w.storage);
      await a.sync();
    }
    await w.b.rename(w.contractors, LOOK_ALIKE);
    w.t.members.get(A)!.suspended = false;
    await a.sync();
    if (a.rejoinedTeams().length > 0) await a.acknowledgeTeam(w.contractors);
    await a.sync();
    expect(a.team(w.contractors)!.name).toBe(LOOK_ALIKE);
    expect(w.warnings(a)).toEqual(said);
  });

  it("a notice that is already there stays when the user has no access for a while", async () => {
    const w = await twoTeams();
    await w.b.rename(w.contractors, LOOK_ALIKE);
    await w.a.sync();
    w.t.members.get(A)!.suspended = true;
    await w.a.sync();
    w.t.members.get(A)!.suspended = false;
    await w.a.sync();
    if (w.a.rejoinedTeams().length > 0) await w.a.acknowledgeTeam(w.contractors);
    await w.a.sync();
    expect(w.warnings(w.a)).toEqual(said);
  });

  it("control: access back under the same name, and a new key alone, say nothing", async () => {
    const w = await twoTeams();
    w.t.members.get(A)!.suspended = true;
    await w.a.sync();
    w.t.members.get(A)!.suspended = false;
    await w.a.sync();
    if (w.a.rejoinedTeams().length > 0) await w.a.acknowledgeTeam(w.contractors);
    await w.b.remove(w.contractors, C);
    await w.a.sync();
    expect(w.t.space.keyVersion).toBe(2);
    expect(w.a.team(w.contractors)!.name).toBe("Contractors");
    expect(w.warnings(w.a)).toEqual([]);
  });
});
