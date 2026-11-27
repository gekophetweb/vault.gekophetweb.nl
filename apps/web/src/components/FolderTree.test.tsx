import { describe, expect, it } from "vitest";
import type { DecryptedFolder } from "@vault/vault-client";
import { buildTree, folderOptions } from "./FolderTree";

const folder = (id: string, name: string, parentId: string | null, deletedAt: string | null = null): DecryptedFolder => ({
  id,
  name,
  parentId,
  revision: 1,
  version: id,
  updatedAt: "2026-11-27T00:00:00Z",
  deletedAt,
});

describe("buildTree", () => {
  it("nests folders under their parents and sorts by name", () => {
    const tree = buildTree([folder("a", "Work", null), folder("b", "Clients", "a"), folder("c", "Admin", "a"), folder("d", "Home", null)]);
    expect(tree.map((n) => n.name)).toEqual(["Home", "Work"]);
    expect(tree[1]!.children.map((n) => n.name)).toEqual(["Admin", "Clients"]);
    expect(tree[1]!.children[0]!.depth).toBe(1);
  });

  it("puts folders whose parent is gone at the top level", () => {
    const tree = buildTree([folder("a", "Gone", null, "2026-11-01T00:00:00Z"), folder("b", "Orphan", "a")]);
    expect(tree.map((n) => n.name)).toEqual(["Orphan"]);
  });

  it("attaches folders in a parent cycle to the root instead of dropping them", () => {
    const folders = [folder("a", "Loop A", "b"), folder("b", "Loop B", "a"), folder("c", "Self", "c"), folder("d", "Plain", null)];
    const tree = buildTree(folders);
    const all = folderOptions(folders).map((o) => o.label.trim());
    expect(all.sort()).toEqual(["Loop A", "Loop B", "Plain", "Self"]);
    expect(tree.map((n) => n.name)).toContain("Self");
    expect(tree.map((n) => n.name)).toContain("Plain");
    // Each folder appears exactly once.
    expect(new Set(all).size).toBe(4);
  });
});
