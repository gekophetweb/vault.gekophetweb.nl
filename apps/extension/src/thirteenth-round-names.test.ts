import { describe, expect, it } from "vitest";
import { newItemPayload } from "@vault/core";
import { folderLabels } from "../entrypoints/popup/components/FolderTree";
import type { ItemRow } from "./messages";
import { buildItemsView } from "./views";

// Security audit 2026-12-28, thirteenth round, finding 7: a team member's item names of very many combining signs froze the list.
const STARTS = ["e", "é", "è", "ê", "ë", "ē", "ė", "ę", "ě", "ẽ"];
const slow = (i: number) => STARTS[i % 10]! + "\u0f71".repeat(980) + i;

describe("names of very many combining signs", () => {
  it("don't hold up the list of items", { timeout: 120_000 }, () => {
    const rows = Array.from({ length: 30 }, (_, i): ItemRow => ({
      id: `i${i}`, vault: "t", vaultName: "Team: T", team: true, folderId: null, revision: 1, version: "v", updatedAt: "", match: null, payload: newItemPayload({ name: slow(i) }),
    }));
    const start = performance.now();
    expect(buildItemsView(rows, "", null).items).toHaveLength(30);
    expect(performance.now() - start).toBeLessThan(3000);
  });

  it("don't hold up the folder menu, which keeps its order", { timeout: 120_000 }, () => {
    const folder = (id: string, name: string, parentId: string | null = null) => ({ id, name, parentId, vault: "t" });
    const start = performance.now();
    expect(folderLabels(Array.from({ length: 30 }, (_, i) => folder(`f${i}`, slow(i))))).toHaveLength(30);
    expect(performance.now() - start).toBeLessThan(3000);
    expect(folderLabels([folder("b", "Work"), folder("a", "Bank"), folder("c", "Cards", "a")]).map((f) => f.label)).toEqual(["Bank", "Bank / Cards", "Work"]);
  });
});
