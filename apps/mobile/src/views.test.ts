import { describe, expect, it } from "vitest";
import * as core from "@vault/core";
import { newItemPayload } from "@vault/core";
import * as shared from "@vault/vault-client";
import { filterItems, type DecryptedItem } from "@vault/vault-client";
import { REFUSED_SHOWN, buildList, compareNames, discardQuestion, drawn, folderOutline, type ItemRow } from "./views";

let n = 0;
function row(over: Partial<{ name: string; favorite: boolean; username: string; urls: string[]; folderId: string | null }> = {}): ItemRow {
  const id = `i${++n}`;
  return {
    id,
    vault: "personal",
    vaultName: "My vault",
    team: false,
    folderId: over.folderId ?? null,
    revision: 1,
    version: "v",
    updatedAt: "2026-01-01T00:00:00.000Z",
    payload: newItemPayload({
      name: over.name ?? id,
      favorite: over.favorite ?? false,
      ...(over.username ? { username: over.username } : {}),
      urls: (over.urls ?? []).map((url) => ({ url })),
    }),
  };
}
const names = (rows: ItemRow[]) => rows.map((r) => r.payload.name);
const NO_FOLDERS: { id: string; parentId: string | null; vault: string }[] = [];

describe("buildList order", () => {
  it("puts favourites first, then sorts by name ignoring case", () => {
    const rows = [row({ name: "banana" }), row({ name: "Zed", favorite: true }), row({ name: "Apple" }), row({ name: "avocado", favorite: true })];
    expect(names(buildList(rows, "", null, NO_FOLDERS))).toEqual(["avocado", "Zed", "Apple", "banana"]);
  });

  it("does not change the rows it is given", () => {
    const rows = [row({ name: "b" }), row({ name: "a" })];
    buildList(rows, "", null, NO_FOLDERS);
    expect(names(rows)).toEqual(["b", "a"]);
  });
});

describe("buildList query", () => {
  const rows = [
    row({ name: "Bank", username: "jan@example.nl", urls: ["https://login.mybank.example/path"] }),
    row({ name: "Mail", username: "someone", urls: ["mail.example.org:8443/inbox"] }),
    row({ name: "Plain" }),
  ];

  it("matches the name, the username and the URL host, case-insensitively", () => {
    expect(names(buildList(rows, "BAN", null, NO_FOLDERS))).toEqual(["Bank"]);
    expect(names(buildList(rows, "jan@", null, NO_FOLDERS))).toEqual(["Bank"]);
    expect(names(buildList(rows, "mybank", null, NO_FOLDERS))).toEqual(["Bank"]);
    expect(names(buildList(rows, " mail.example.org ", null, NO_FOLDERS))).toEqual(["Mail"]);
  });

  it("does not match the URL path or the port", () => {
    expect(buildList(rows, "inbox", null, NO_FOLDERS)).toEqual([]);
    expect(buildList(rows, "8443", null, NO_FOLDERS)).toEqual([]);
  });

  it("agrees with filterItems of vault-client", () => {
    const asItem = (r: ItemRow): DecryptedItem => ({ id: r.id, folderId: r.folderId, revision: 1, updatedAt: r.updatedAt, deletedAt: null, version: "v", payload: r.payload });
    for (const q of ["", "b", "bank", "example", "mail", "someone", "zzz", "login.mybank"]) {
      const expected = filterItems(rows.map(asItem), q).map((i) => i.id).sort();
      expect(buildList(rows, q, null, NO_FOLDERS).map((r) => r.id).sort()).toEqual(expected);
    }
  });
});

describe("buildList folder", () => {
  const at = (id: string, vault = "personal") => ({ id, vault });

  const folders = [
    { id: "work", parentId: null, vault: "personal" },
    { id: "work-sub", parentId: "work", vault: "personal" },
    { id: "work-deep", parentId: "work-sub", vault: "personal" },
    { id: "home", parentId: null, vault: "personal" },
  ];
  const rows = [
    row({ name: "root" }),
    row({ name: "w", folderId: "work" }),
    row({ name: "ws", folderId: "work-sub" }),
    row({ name: "wd", folderId: "work-deep" }),
    row({ name: "h", folderId: "home" }),
    row({ name: "ghost", folderId: "gone" }),
  ];

  it("null shows every item", () => {
    expect(buildList(rows, "", null, folders)).toHaveLength(6);
  });

  it("a folder includes the items of its subfolders, at any depth", () => {
    expect(names(buildList(rows, "", at("work"), folders))).toEqual(["w", "wd", "ws"]);
    expect(names(buildList(rows, "", at("work-sub"), folders))).toEqual(["wd", "ws"]);
    expect(names(buildList(rows, "", at("home"), folders))).toEqual(["h"]);
  });

  it("combines with the query", () => {
    expect(names(buildList(rows, "ws", at("work"), folders))).toEqual(["ws"]);
  });

  it("goes by vault and id: another team can have a folder with the same id (security review 2026-12-23)", () => {
    const both = [
      { id: "same", parentId: null, vault: "personal" },
      { id: "same", parentId: null, vault: "team1" },
      { id: "below", parentId: "same", vault: "team1" },
    ];
    const r = [row({ name: "mine", folderId: "same" }), { ...row({ name: "theirs", folderId: "same" }), vault: "team1" }, { ...row({ name: "deep", folderId: "below" }), vault: "team1" }];
    expect(names(buildList(r, "", at("same"), both))).toEqual(["mine"]);
    expect(names(buildList(r, "", at("same", "team1"), both))).toEqual(["deep", "theirs"]);
  });

  it("survives a folder loop and an unknown folder", () => {
    const loop = [{ id: "a", parentId: "b", vault: "personal" }, { id: "b", parentId: "a", vault: "personal" }];
    const r = [row({ name: "x", folderId: "a" }), row({ name: "y", folderId: "b" })];
    expect(names(buildList(r, "", at("a"), loop))).toEqual(["x", "y"]);
    expect(buildList(r, "", at("nope"), loop)).toEqual([]);
  });
});

describe("folderOutline", () => {
  const f = (id: string, name: string, parentId: string | null, vault = "personal") => ({ id, name, parentId, vault });

  it("lists subfolders right after their parent, by name, with their depth", () => {
    const out = folderOutline([f("b", "beta", null), f("a2", "Sub b", "a"), f("a", "Alpha", null), f("a1", "sub a", "a"), f("a1x", "deep", "a1")]);
    expect(out.map((o) => [o.name, o.depth])).toEqual([["Alpha", 0], ["sub a", 1], ["deep", 2], ["Sub b", 1], ["beta", 0]]);
  });

  it("lists folders starting with ~ last, at every level", () => {
    const out = folderOutline([f("z", "~Archive", null), f("a", "Work", null), f("s1", "~Old", "a"), f("s2", "Clients", "a")]);
    expect(out.map((o) => o.name)).toEqual(["Work", "Clients", "~Old", "~Archive"]);
  });

  it("20,000 levels don't run out of stack (security review 2026-12-23)", () => {
    const out = folderOutline(Array.from({ length: 20_000 }, (_, i) => f(`f${i}`, `F${i}`, i === 0 ? null : `f${i - 1}`)));
    expect(out).toHaveLength(20_000);
    expect(out[19_999]).toMatchObject({ id: "f19999", depth: 19_999 });
  });

  it("groups by vault, in the order the vaults come", () => {
    const out = folderOutline([f("t", "Ops", null, "team1"), f("p", "Work", null), f("t2", "Admin", null, "team1")]);
    expect(out.map((o) => `${o.vault}:${o.name}`)).toEqual(["team1:Admin", "team1:Ops", "personal:Work"]);
  });

  it("keeps a folder with an unknown parent and a loop on top level", () => {
    const out = folderOutline([f("x", "Orphan", "gone"), f("l1", "Loop1", "l2"), f("l2", "Loop2", "l1"), f("s", "Self", "s")]);
    expect(out.map((o) => o.name).sort()).toEqual(["Loop1", "Loop2", "Orphan", "Self"]);
    expect(out.every((o) => o.depth === 0)).toBe(true);
  });
});

describe("search by URL host", () => {
  it("matches the host a browser opens, not text after a backslash (security review 2026-12-21, finding 5)", () => {
    const rows = [row({ name: "x", urls: ["https://evil.example\\@bank.example/login"] })];
    expect(names(buildList(rows, "evil.example", null, NO_FOLDERS))).toEqual(["x"]);
    expect(names(buildList(rows, "bank", null, NO_FOLDERS))).toEqual([]);
  });
});

it("the texts and limit for refused changes are those of the other apps", () => {
  expect(REFUSED_SHOWN).toBe(shared.REFUSED_SHOWN);
  for (const name of [null, "", "Bank"]) expect(discardQuestion({ name })).toBe(shared.discardQuestion({ name }));
});

it("a name is drawn as in the other apps", () => {
  for (const name of ["Bank", "x".repeat(150), "x".repeat(151), `${"x".repeat(149)}😀😀`]) expect(drawn(name)).toBe(shared.drawn(name));
});

// Security audit 2026-12-28, thirteenth round, finding 7: a team member's names of very many combining signs froze the list.
describe("names in lists", () => {
  const STARTS = ["e", "é", "è", "ê", "ë", "ē", "ė", "ę", "ě", "ẽ"];
  const slow = (i: number) => STARTS[i % 10]! + "\u0f71".repeat(980) + i;

  it("of very many combining signs don't hold up items or folders", { timeout: 120_000 }, () => {
    const rows = Array.from({ length: 30 }, (_, i): ItemRow => ({
      id: `i${i}`, vault: "t", vaultName: "Team: T", team: true, folderId: null, revision: 1, version: "v", updatedAt: "", payload: newItemPayload({ name: slow(i) }),
    }));
    const start = performance.now();
    expect(JSON.stringify(buildList(rows, "", null, []))).toContain("i29");
    expect(folderOutline(rows.map((r) => ({ id: r.id, name: r.payload.name, parentId: null, vault: "t" })))).toHaveLength(30);
    expect(performance.now() - start).toBeLessThan(3000);
  });

  it("are compared as in @vault/core", () => {
    const names = ["Zebra", "éclair", "bank", "Apple", "Ebay", "~old", slow(1), slow(2), "x".repeat(200) + "b", "x".repeat(200) + "a"];
    for (const a of names) for (const b of names) expect(Math.sign(compareNames(a, b))).toBe(Math.sign(core.compareNames(a, b)));
  });
});
