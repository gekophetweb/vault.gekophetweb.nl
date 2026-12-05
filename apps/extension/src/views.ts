import { MATCH_RANK, matchItem, siteOrigin } from "@vault/core";
import { filterItems, type DecryptedItem } from "@vault/vault-client";
import type { ItemRow, ItemsView } from "./messages";

const byName = (a: ItemRow, b: ItemRow) => a.payload.name.localeCompare(b.payload.name, undefined, { sensitivity: "base" });
const byFavouriteThenName = (a: ItemRow, b: ItemRow) =>
  Number(b.payload.favorite) - Number(a.payload.favorite) || byName(a, b);

/** Adapts a row to what `filterItems` reads, so search keeps one definition. */
function asItem(r: ItemRow): DecryptedItem {
  return { id: r.id, folderId: r.folderId, revision: r.revision, updatedAt: r.updatedAt, deletedAt: null, version: r.version, payload: r.payload };
}

/**
 * Suggestions (matching items, strongest first, favourites first among equals, then by name) and the
 * full list (favourites first, then by name). `rows` are live items of the chosen vaults; `query`
 * filters both. Only web pages get suggestions.
 */
export function buildItemsView(rows: readonly ItemRow[], query: string, tabUrl: string | null): ItemsView {
  const web = tabUrl !== null && siteOrigin(tabUrl) !== null;
  const withMatch = rows.map((r) => ({ ...r, match: web ? matchItem(tabUrl, r.payload.urls) : null }));
  const rowOf = new Map<DecryptedItem, ItemRow>(withMatch.map((r) => [asItem(r), r]));
  const shown = filterItems([...rowOf.keys()], query).map((i) => rowOf.get(i)!);
  const suggested = shown
    .filter((r) => r.match !== null)
    .sort((a, b) => MATCH_RANK[b.match!] - MATCH_RANK[a.match!] || byFavouriteThenName(a, b));
  return { suggested, items: [...shown].sort(byFavouriteThenName) };
}
