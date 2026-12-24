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
 * Suggestions (matching items: the user's own before those of teams, then strongest first, favourites first among
 * equals, then by name; the match and the star of a team's item are its members' to set, and would put it first) and the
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
    .sort((a, b) => Number(a.team) - Number(b.team) || MATCH_RANK[b.match!] - MATCH_RANK[a.match!] || byFavouriteThenName(a, b));
  return { suggested, items: [...shown].sort(byFavouriteThenName) };
}

/**
 * A confirmed team that waits for the user's check with an admin, as the popup lists it; or one that can't be
 * verified on this device ("unverifiable": nobody to check with, `admin` is "").
 */
export type AwaitingCheckRow = { id: string; name: string | null; trustState: "waiting_check" | "conflict" | "unverifiable"; admin: string };

/**
 * The teams waiting for a check (design §5.4–§5.5) with who to check with. A team is listed once. `names`
 * maps the teams this browser has opened; a closed team has no name here. The admin is named by email once the
 * account fetched it (R38), else by the team ("an admin of <team>").
 */
export function awaitingCheckRows(
  awaiting: readonly { id: string; trustState: AwaitingCheckRow["trustState"]; adminEmail?: string }[],
  names: ReadonlyMap<string, string>,
): AwaitingCheckRow[] {
  const seen = new Set<string>();
  const out: AwaitingCheckRow[] = [];
  for (const t of awaiting) {
    if (seen.has(t.id)) continue;
    seen.add(t.id);
    const name = names.get(t.id) ?? null;
    const admin = t.trustState === "unverifiable" ? "" : (t.adminEmail ?? `an admin of ${name ?? "this team"}`);
    out.push({ id: t.id, name, trustState: t.trustState, admin });
  }
  return out;
}
