import { describe, expect, it } from "vitest";
import type { FolderRow, VaultOption } from "../../../src/messages";
import { render } from "@testing-library/react";
import type { ListRow } from "../../../src/messages";
import { buildTree, folderLabels, FolderTree } from "./FolderTree";

const vault = { id: "personal", name: "My vault", kind: "main" } as VaultOption;
const folder = (id: string, name: string, parentId: string | null) => ({ id, name, parentId }) as FolderRow;

describe("buildTree", () => {
  it("puts folders starting with ~ last, at every level", () => {
    const root = buildTree(vault, [folder("z", "~Archive", null), folder("a", "Work", null), folder("b", "~Old", "a"), folder("c", "Clients", "a")], []);
    expect(root.children.map((n) => n.name)).toEqual(["Work", "~Archive"]);
    expect(root.children[0]!.children.map((n) => n.name)).toEqual(["Clients", "~Old"]);
  });

  // A member of a team can nest folders without end (security review 2026-12-23).
  const chain = (n: number) => Array.from({ length: n }, (_, i) => folder(`f${i}`, `F${i}`, i === 0 ? null : `f${i - 1}`));
  const deepest = (n: number) => ({ id: "x", vault: "personal", folderId: `f${n - 1}` }) as unknown as ListRow;

  it("5,000 levels build and count, and get labels for the picker, without running out of stack", () => {
    const root = buildTree(vault, chain(5000), [deepest(5000)]);
    expect(root.children[0]!.count).toBe(1);
    const labels = folderLabels(chain(5000));
    expect(labels).toHaveLength(5000);
    expect(Math.max(...labels.map((l) => l.label.length))).toBeLessThan(500);
  });

  it("a search that opens everything draws no deeper than 50 levels", () => {
    const { container, getByText } = render(
      <FolderTree vaults={[vault]} folders={{ personal: chain(300) }} rows={[deepest(300)]} searching renderRow={(r) => <li key={r.id}>the item</li>} />,
    );
    expect(getByText("the item")).toBeTruthy();
    let depth = 0;
    for (let e: Element | null | undefined = container.querySelector("li:not(.tree-group)")?.closest("ul"); e; e = e.parentElement?.closest("ul")) depth++;
    expect(depth).toBeLessThanOrEqual(51);
  });

  it("the picker's labels name the folders above, and a loop doesn't hide them", () => {
    expect(folderLabels([folder("b", "Clients", "a"), folder("a", "Work", null)]).map((l) => l.label)).toEqual(["Work", "Work / Clients"]);
  });
});
