import { expect, it } from "vitest";
import { newItemPayload } from "@vault/core";
import type { DecryptedItem } from "@vault/vault-client";
import { sortItems } from "./ItemList";

// Security audit 2026-12-28, thirteenth round, finding 7: a team member's item names of very many combining signs froze the list.
it("item names of very many combining signs don't hold up the list", { timeout: 120_000 }, () => {
  const starts = ["e", "é", "è", "ê", "ë", "ē", "ė", "ę", "ě", "ẽ"];
  const items = Array.from({ length: 30 }, (_, i): DecryptedItem => ({
    id: `i${i}`, folderId: null, revision: 1, updatedAt: "", deletedAt: null, version: "v", payload: newItemPayload({ name: starts[i % 10]! + "\u0f71".repeat(980) + i }),
  }));
  const start = performance.now();
  expect(sortItems(items)).toHaveLength(30);
  expect(performance.now() - start).toBeLessThan(3000);
});
