import { describe, expect, it } from "vitest";
import type { FolderRow, VaultOption } from "../../../src/messages";
import { buildTree } from "./FolderTree";

const vault = { id: "personal", name: "My vault", kind: "main" } as VaultOption;
const folder = (id: string, name: string, parentId: string | null) => ({ id, name, parentId }) as FolderRow;

describe("buildTree", () => {
  it("puts folders starting with ~ last, at every level", () => {
    const root = buildTree(vault, [folder("z", "~Archive", null), folder("a", "Work", null), folder("b", "~Old", "a"), folder("c", "Clients", "a")], []);
    expect(root.children.map((n) => n.name)).toEqual(["Work", "~Archive"]);
    expect(root.children[0]!.children.map((n) => n.name)).toEqual(["Clients", "~Old"]);
  });
});
