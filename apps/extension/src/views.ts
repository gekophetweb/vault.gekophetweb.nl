import { MATCH_RANK, matchItem, siteOrigin } from "@vault/core";
import { filterItems, type DecryptedItem } from "@vault/vault-client";
import type { ItemRow, ItemsView, ListRow } from "./messages";

const byName = (a: ItemRow, b: ItemRow) => a.payload.name.localeCompare(b.payload.name, undefined, { sensitivity: "base" });
const byFavouriteThenName = (a: ItemRow, b: ItemRow) =>
  Number(b.payload.favorite) - Number(a.payload.favorite) || byName(a, b);

type FullView = { suggested: ItemRow[]; items: ItemRow[] };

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
export function buildItemsView(rows: readonly ItemRow[], query: string, tabUrl: string | null): FullView {
  const web = tabUrl !== null && siteOrigin(tabUrl) !== null;
  const withMatch = rows.map((r) => ({ ...r, match: web ? matchItem(tabUrl, r.payload.urls) : null }));
  const rowOf = new Map<DecryptedItem, ItemRow>(withMatch.map((r) => [asItem(r), r]));
  const shown = filterItems([...rowOf.keys()], query).map((i) => rowOf.get(i)!);
  const suggested = shown
    .filter((r) => r.match !== null)
    .sort((a, b) => Number(a.team) - Number(b.team) || MATCH_RANK[b.match!] - MATCH_RANK[a.match!] || byFavouriteThenName(a, b));
  return { suggested, items: [...shown].sort(byFavouriteThenName) };
}

/** Rows in one list, and the characters of a name in it: together they keep it far below 64 MiB, whatever is in the items. */
export const MAX_LIST_ROWS = 10_000;
const MAX_SUGGESTED = 1_000;
const MAX_SHOWN_CHARS = 150;

const cut = (s: string): string => (s.length > MAX_SHOWN_CHARS ? `${s.slice(0, MAX_SHOWN_CHARS).replace(/[\ud800-\udbff]$/, "")}…` : s);

const listRow = ({ id, vault, vaultName, team, folderId, match, payload: p }: ItemRow): ListRow => ({
  id,
  vault,
  vaultName: cut(vaultName),
  team,
  folderId,
  match,
  name: cut(p.name),
  username: cut(p.username ?? ""),
  password: !!p.password,
  totp: !!p.totp,
});

/**
 * `view` as it goes to the popup (see ListRow). Over MAX_LIST_ROWS, items of teams are left out before the user's own:
 * other people decide how many there are. The search, done on the items in full, still finds each of them.
 */
export function listView(view: FullView): ItemsView {
  let items = view.items;
  if (items.length > MAX_LIST_ROWS) {
    const kept = new Set([...items.filter((r) => !r.team), ...items.filter((r) => r.team)].slice(0, MAX_LIST_ROWS));
    items = items.filter((r) => kept.has(r));
  }
  return { suggested: view.suggested.slice(0, MAX_SUGGESTED).map(listRow), items: items.map(listRow), more: view.items.length - items.length };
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
