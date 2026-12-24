import { describe, expect, it } from "vitest";
import { newItemPayload } from "@vault/core";
import { awaitingCheckRows, buildItemsView } from "./views";
import type { ItemRow } from "./messages";

let n = 0;
function row(name: string, urls: { url: string; match?: "domain" | "host" | "exact" | "never" }[], favorite = false): ItemRow {
  return {
    id: `id-${++n}`,
    vault: "personal",
    vaultName: "My vault",
    team: false,
    revision: 1,
    version: "v",
    updatedAt: "",
    folderId: null,
    payload: newItemPayload({ name, urls, favorite }),
    match: null,
  };
}
const names = (rows: ItemRow[]) => rows.map((r) => r.payload.name);
const TAB = "https://login.example.com/signin";

describe("buildItemsView", () => {
  it("orders suggestions exact > host > domain", () => {
    const domain = row("A domain", [{ url: "https://example.com/" }]);
    const host = row("B host", [{ url: "https://login.example.com/other", match: "host" }]);
    const exact = row("C exact", [{ url: TAB, match: "exact" }]);
    const view = buildItemsView([domain, host, exact], "", TAB);
    expect(names(view.suggested)).toEqual(["C exact", "B host", "A domain"]);
    expect(view.suggested.map((r) => r.match)).toEqual(["exact", "host", "domain"]);
  });

  it("puts a favourite before a non-favourite of the same match, then by name", () => {
    const a = row("Alpha", [{ url: "https://example.com/" }]);
    const b = row("Beta", [{ url: "https://example.com/" }], true);
    const c = row("charlie", [{ url: "https://example.com/" }]);
    const view = buildItemsView([c, a, b], "", TAB);
    expect(names(view.suggested)).toEqual(["Beta", "Alpha", "charlie"]);
    expect(names(view.items)).toEqual(["Beta", "Alpha", "charlie"]);
  });

  it("suggests the user's own items before a team's, however the team's matches or is marked (security review 2026-12-23, fourth round)", () => {
    const mine = row("Bank", [{ url: "https://example.com/", match: "host" }]);
    const own = row("Bank own", [{ url: "https://login.example.com/", match: "host" }]);
    const planted = { ...row("Bank", [{ url: TAB, match: "exact" }], true), vault: "t1", team: true };
    expect(buildItemsView([planted, mine, own], "", TAB).suggested.map((r) => r.team)).toEqual([false, true]);
  });

  it("suggests nothing for a non-web tab or no tab", () => {
    const a = row("Alpha", [{ url: "https://example.com/" }]);
    expect(buildItemsView([a], "", "chrome://newtab/").suggested).toEqual([]);
    expect(buildItemsView([a], "", "about:blank").suggested).toEqual([]);
    expect(buildItemsView([a], "", null).suggested).toEqual([]);
    expect(buildItemsView([a], "", null).items).toHaveLength(1);
  });

  it("does not suggest a never URL", () => {
    const a = row("Alpha", [{ url: "https://example.com/", match: "never" }]);
    const view = buildItemsView([a], "", TAB);
    expect(view.suggested).toEqual([]);
    expect(view.items).toHaveLength(1);
  });

  it("filters suggested and items by the query", () => {
    const git = row("GitHub", [{ url: "https://github.com/" }]);
    const gitEx = row("Git mirror", [{ url: "https://example.com/" }]);
    const other = row("Other", [{ url: "https://example.com/" }]);
    const view = buildItemsView([git, gitEx, other], "git", TAB);
    expect(names(view.suggested)).toEqual(["Git mirror"]);
    expect(names(view.items)).toEqual(["Git mirror", "GitHub"]);
  });
});

describe("awaitingCheckRows", () => {
  const names = new Map([["t1", "Team Blue"]]);

  it("names the admin to check with: an admin of the team, by its name when known", () => {
    expect(awaitingCheckRows([{ id: "t1", trustState: "waiting_check" }, { id: "t2", trustState: "conflict" }], names)).toEqual([
      { id: "t1", name: "Team Blue", trustState: "waiting_check", admin: "an admin of Team Blue" },
      { id: "t2", name: null, trustState: "conflict", admin: "an admin of this team" },
    ]);
  });

  it("names the admin by email when the account knows it (R38)", () => {
    expect(awaitingCheckRows([{ id: "t1", trustState: "waiting_check", adminEmail: "ann@example.com" }], names)).toEqual([
      { id: "t1", name: "Team Blue", trustState: "waiting_check", admin: "ann@example.com" },
    ]);
  });

  it("lists an unverifiable team with nobody to check with (R37)", () => {
    expect(awaitingCheckRows([{ id: "t1", trustState: "unverifiable" }], names)).toEqual([
      { id: "t1", name: "Team Blue", trustState: "unverifiable", admin: "" },
    ]);
  });

  it("lists a team once, the first entry winning", () => {
    const rows = awaitingCheckRows([{ id: "t1", trustState: "conflict" }, { id: "t1", trustState: "waiting_check" }], names);
    expect(rows.map((r) => [r.id, r.trustState])).toEqual([["t1", "conflict"]]);
  });
});
