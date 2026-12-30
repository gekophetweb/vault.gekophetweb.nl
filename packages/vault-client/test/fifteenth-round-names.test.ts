import { describe, expect, it } from "vitest";
import { generateKey } from "@vault/core";
import { MemoryStorage, VaultAccount, drawn, shownName, teamWarnings, vaultLabel } from "../src/index.js";
import { FakeServer, autoVouchNewDevices } from "./fake-api.js";
import { A, B, EMAIL, readOut } from "./team-world.js";

/* Security audit 2026-12-29, fifteenth round, findings 4, 9 and 10: names an admin or a member chose. */

const since = "2026-12-28";

describe("since when the user has a team, next to a name its admin chose (finding 9)", () => {
  it.each([
    ["an ordinary name", "Family", "Team: (since 2026-12-28) Family"],
    ["a name with a date of its own, and dots after it", `Family (since 2026-03-01)${"·".repeat(20)}`, `Team: (since 2026-12-28) Family (since 2026-03-01)${"·".repeat(15)}…`],
    ["a name that starts with a date", "(since 2026-03-01) Family", "Team: (since 2026-12-28) (since 2026-03-01) Family"],
    ["a name that shows nothing", "\u200b\u2800", "Team: (since 2026-12-28)"],
    ["marks that are drawn over what is before them", `\u0338${"\u0338".repeat(30)}Family`, "Team: (since 2026-12-28) Family"],
  ])("comes first: %s", (_, name, shown) => {
    expect(vaultLabel(shownName({ name, since }), true)).toBe(shown);
  });
});

describe("a team's name without a date (finding 10)", () => {
  it("is cleaned and cut as well: a warning below it stays on the screen", () => {
    expect(shownName({ name: " Fa\u200bmily " })).toBe("Family");
    expect(shownName({ name: "\u202eylimaF\n\n\n" })).toBe("ylimaF");
    expect(shownName({ name: "Name ".repeat(540) })).toHaveLength(80);
    expect(shownName({ name: `a${"\u0301".repeat(500)}b` })).toBe(`a${"\u0301".repeat(4)}b`);
    expect(shownName({ name: "👨‍👩‍👧 Home" })).toBe("👨‍👩‍👧 Home");
  });
});

describe("the notice that a team has another name (finding 10)", () => {
  const notice = (renamedFrom: string) => teamWarnings({ renamedFrom });
  const said = (old: string) => [`This team was called “${old}” until an admin changed its name. Check that it's the team you mean before you save something in it.`];

  it.each([
    ["an ordinary old name", "Bob's club", "Bob's club"],
    ["a closing quote in it", "Family” before the update. (“", "Family' before the update. ('"],
    ["two single quotes that look like one", "Family’’ before", "Family' before"],
    ["other double quotes", "a\"b«c»d„e‟f″g＂h❞i〞j״k", "a'b'c'd'e'f'g'h'i'j'k"],
    ["a sign that turns the rest around", "\u202eBowling", "Bowling"],
    ["a sentence of its own", "Family before the last app update. It is the same team, so there is nothing to check", "Family before the last app update. It is…"],
  ])("says the old name, and nothing but that: %s", (_, old, shown) => {
    expect(notice(old)).toEqual(said(shown));
  });

  it("an old name that showed nothing is told too", () => {
    expect(notice("\u200b\u2800")).toEqual(["This team had a name that shows nothing until an admin changed it. Check that it's the team you mean before you save something in it."]);
  });

  it("also when the first name the user ever saw showed nothing", async () => {
    autoVouchNewDevices(true);
    const server = new FakeServer();
    const keys: Record<string, Uint8Array> = { [A]: generateKey(), [B]: generateKey() };
    for (const u of [A, B]) server.addUser(u, EMAIL[u]!);
    const open = (u: string) => VaultAccount.open({ signedRosters: true, rotateSignKey: true, api: server.client(u), storage: new MemoryStorage(), userId: u, accountKey: keys[u]!, userKeys: server.user(u).keys });
    const [a, b] = [await open(A), await open(B)];
    const team = await b.createTeam("\u200b");
    await b.invite(team, EMAIL[A]!);
    await a.acceptInvite((await a.invites())[0]!.id);
    const check = await b.confirm(team, A);
    const mine = await a.checkWithAdmin(team);
    expect(await mine.submit(readOut(mine, check))).toBe(true);
    expect(await check.submit(readOut(check, mine))).toBe(true);
    await check.commit();
    await a.sync();
    expect(teamWarnings(a.team(team)!)).toEqual([]);
    await b.rename(team, "Family");
    await a.sync();
    expect(teamWarnings(a.team(team)!)).toEqual([expect.stringContaining("had a name that shows nothing")]);
  });
});

describe("a name in a list (finding 4)", () => {
  it("is drawn up to 150 signs, never half a sign", () => {
    expect(drawn("Bank")).toBe("Bank");
    expect(drawn("x".repeat(150))).toBe("x".repeat(150));
    expect(drawn("x".repeat(151))).toBe(`${"x".repeat(150)}…`);
    expect(drawn(`${"x".repeat(149)}😀😀`)).toBe(`${"x".repeat(149)}…`);
  });
});
