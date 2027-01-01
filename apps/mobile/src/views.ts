import type { ItemPayload } from "@vault/core";

// No runtime import from @vault/*: the screens use this module and the Jest screen tests cannot load those packages.
// The filter below is a copy of `filterItems`/`urlHost` of @vault/vault-client; views.test.ts checks they agree.

/** The id of the personal vault (a team vault has its team's id). */
export const PERSONAL = "personal";

/** A copy of `vaultLabel` of @vault/vault-client (see the note above): a team can have any name, "My vault" too. */
export const vaultLabel = (name: string, team: boolean): string => (team ? `Team: ${name}` : name);

/** A copy of `drawn` of @vault/vault-client (see the note above): a name in a list, however long someone made it. */
export const drawn = (name: string): string => (name.length > 150 ? `${name.slice(0, 150).replace(/[\ud800-\udbff]$/, "").trimEnd()}…` : name);

// A copy of `quotedName` of @vault/vault-client (see the note above), and what it needs.
const UNSEEN = /[\u00ad\u061c\u180e\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\ufeff]+/g;
const BLANK = /[\s\u115f\u1160\u2800\u3164\uffa0]+/g;
const STACKED = /^\p{M}+|(?<=\p{M}{4})\p{M}+/gu;
const QUOTES = /["\u00ab\u00bb\u02ba\u02dd\u02ee\u05f4\u201c-\u201f\u2033\u2034\u2036\u2037\u2057\u275d\u275e\u2760\u2e42\u3003\u301d-\u301f\uff02\u{1f676}-\u{1f678}]|['`\u00b4\u2018-\u201b\u2032\u2035\uff07]{2,}/gu;
const quotedName = (name: string): string => {
  const plain = name.slice(0, 2_000).replace(QUOTES, "'").replace(UNSEEN, "").replace(BLANK, " ").trim().replace(STACKED, "");
  return plain.length > 40 ? `${plain.slice(0, 40).replace(/[\ud800-\udbff]$/, "").trimEnd()}…` : plain;
};

/** Copies of `REFUSED_SHOWN` and `discardQuestion` of @vault/vault-client (see the note above). */
export const REFUSED_SHOWN = 20;
export const discardQuestion = (r: { name: string | null }): string =>
  `Discard your version of ${r.name === null ? "this" : `"${quotedName(r.name) || "Untitled"}"`}? This device may have the only good copy of it. It can't be undone.`;

/** One live item of one vault, as the screens use it. */
export type ItemRow = {
  id: string;
  vault: string;
  /** As shown (vaultLabel): a team says it is one. */
  vaultName: string;
  team: boolean;
  folderId: string | null;
  revision: number;
  version: string;
  updatedAt: string;
  payload: ItemPayload;
};

/** The item as a form was opened on it: an edit saves against this snapshot, not against whatever a sync brought later. */
export type EditStart = Pick<ItemRow, "id" | "vault" | "revision" | "version" | "updatedAt" | "folderId" | "payload">;

export type FolderRow = { id: string; name: string; parentId: string | null; vault: string };

/** A copy of `compareNames` of @vault/core (see the note above): only what a person could tell apart, or it takes too long. */
const compared = (name: string): string => name.slice(0, 200).replace(/(\p{M}{4})\p{M}+/gu, "$1");
export const compareNames = (a: string, b: string): number => compared(a).localeCompare(compared(b), undefined, { sensitivity: "base" });

const byName = (a: ItemRow, b: ItemRow) => compareNames(a.payload.name, b.payload.name);
const byFavouriteThenName = (a: ItemRow, b: ItemRow) => Number(b.payload.favorite) - Number(a.payload.favorite) || byName(a, b);

/** The lower-cased host of a URL-ish string, parsed by hand (as @vault/vault-client's `urlHost`). */
export function urlHost(url: string): string {
  // Read like a browser does: tabs and line breaks are dropped, and a backslash counts as a slash (otherwise
  // "https://evil.example\@bank.example" would show bank.example and open evil.example).
  let s = url.replace(/[\t\n\r]/g, "").trim().toLowerCase();
  s = s.replace(/^[a-z][a-z0-9+.-]*:[/\\]{2}/, "");
  // Not by `split`, which is slow for an address with tens of thousands of these (security audit 2026-12-28, fourteenth round).
  const path = s.search(/[/\\?#]/);
  if (path >= 0) s = s.slice(0, path);
  const at = s.lastIndexOf("@");
  if (at >= 0) s = s.slice(at + 1);
  if (s.startsWith("[")) {
    const end = s.indexOf("]");
    return s.slice(1, end >= 0 ? end : undefined);
  }
  return s.replace(/:\d*$/, "");
}

/** What a search looks through of an item, worked out once: a copy of `searchText` of @vault/vault-client. */
const searched = new WeakMap<ItemRow["payload"], string>();
function searchText(p: ItemRow["payload"]): string {
  let text = searched.get(p);
  if (text === undefined) {
    const hosts = p.urls.slice(0, 500).map((u) => urlHost(u.url.slice(0, 2_000)).slice(0, 253));
    text = [p.name, p.username ?? "", ...new Set(hosts)].join("\n").toLowerCase();
    searched.set(p, text);
  }
  return text;
}

function matches(r: ItemRow, q: string): boolean {
  if (q === "") return true;
  return searchText(r.payload).includes(q);
}

/** `folder` and every folder below it. A parent chain that loops back ends where it repeats. */
function folderAndDescendants(folder: string, folders: readonly { id: string; parentId: string | null }[]): Set<string> {
  const parentOf = new Map(folders.map((f) => [f.id, f.parentId]));
  const inside = new Set<string>();
  for (const f of folders) {
    const seen = new Set<string>();
    for (let id: string | null | undefined = f.id; id && !seen.has(id); id = parentOf.get(id)) {
      if (id === folder) {
        inside.add(f.id);
        break;
      }
      seen.add(id);
    }
  }
  return inside;
}

/**
 * The rows to show: matching the query (name, username or URL host, case-insensitive), inside `folder` and its
 * subfolders (null: every folder), favourites first and then by name. The extension's folder tree counts a
 * folder's subfolders in the same way.
 */
export function buildList(
  rows: readonly ItemRow[],
  query: string,
  folder: { vault: string; id: string } | null,
  folders: readonly { id: string; parentId: string | null; vault: string }[],
): ItemRow[] {
  const q = query.trim().toLowerCase();
  const inside = folder === null ? null : folderAndDescendants(folder.id, folders.filter((f) => f.vault === folder.vault));
  return rows
    // By vault too: a member of a team can give a folder there the id of one elsewhere (security review 2026-12-23).
    .filter((r) => (inside === null || (r.vault === folder?.vault && r.folderId !== null && inside.has(r.folderId))) && matches(r, q))
    .sort(byFavouriteThenName);
}

export type FolderOption = { id: string; name: string; depth: number; vault: string };

/** Same order as `compareFolderNames` in @vault/core (kept here: see the note above): `~` names last. */
const byFolderName = (a: { name: string }, b: { name: string }) => {
  const lastA = a.name.startsWith("~");
  const lastB = b.name.startsWith("~");
  if (lastA !== lastB) return lastA ? 1 : -1;
  return compareNames(a.name, b.name);
};

/**
 * The folders as an outline for a picker: each vault's tree in name order, subfolders right after their parent
 * with a deeper `depth`. A folder whose parent is unknown, or whose parent chain loops, counts as a top folder.
 */
export function folderOutline(folders: readonly FolderRow[]): FolderOption[] {
  const out: FolderOption[] = [];
  const vaults = [...new Set(folders.map((f) => f.vault))];
  for (const vault of vaults) {
    const mine = folders.filter((f) => f.vault === vault);
    const known = new Set(mine.map((f) => f.id));
    const children = new Map<string | null, FolderRow[]>();
    for (const f of mine) {
      const parent = f.parentId !== null && known.has(f.parentId) && f.parentId !== f.id ? f.parentId : null;
      const siblings = children.get(parent);
      if (siblings) siblings.push(f);
      else children.set(parent, [f]);
    }
    const seen = new Set<string>();
    // Without recursion: a team member can nest folders until the stack runs out (security review 2026-12-23).
    const below = (parent: string | null, depth: number) => (children.get(parent) ?? []).sort(byFolderName).reverse().map((f) => ({ f, depth }));
    const todo = below(null, 0);
    for (let next = todo.pop(); next; next = todo.pop()) {
      const { f, depth } = next;
      if (seen.has(f.id)) continue;
      seen.add(f.id);
      out.push({ id: f.id, name: f.name, depth, vault });
      for (const c of below(f.id, depth + 1)) todo.push(c);
    }
    // Folders in a loop have no top folder to start from: they are listed on top level.
    for (const f of mine.sort(byFolderName)) {
      if (!seen.has(f.id)) {
        seen.add(f.id);
        out.push({ id: f.id, name: f.name, depth: 0, vault });
      }
    }
  }
  return out;
}

/** What a member sees after typing digits that don't match (the web app's wording). */
export const WRONG_ENTRY = "Those digits don't match. Ask again — you'll be asked for more groups.";
/** A team whose member list differs between the user's devices (design §5.5). */
export const CONFLICT_COPY = "This team's member list doesn't match on your devices — check again with an admin";
/** A team that can't be verified on this phone, with nobody to check with (R37). */
export const UNVERIFIABLE_COPY = "This team's key or member list can't be verified on this device.";

/** Who to check with: the admin's email, or (when the server gave none) an admin of the team. */
export function checkAdminLabel(email: string, teamName: string | null): string {
  return email !== "" ? email : `an admin of ${teamName ?? "this team"}`;
}

/**
 * A confirmed team that waits for the user's check with an admin, as the vault list shows it; or one that can't be
 * verified on this phone ("unverifiable": nobody to check with, `admin` is "").
 */
export type TeamToCheck = { id: string; name: string; trustState: "waiting_check" | "conflict" | "unverifiable"; admin: string };

/** The teams to list (each once, the first entry winning); `names` holds the teams this phone has opened. */
export function awaitingCheckRows(
  awaiting: readonly { id: string; trustState: TeamToCheck["trustState"]; adminEmail?: string }[],
  names: ReadonlyMap<string, string>,
): TeamToCheck[] {
  const seen = new Set<string>();
  const out: TeamToCheck[] = [];
  for (const t of awaiting) {
    if (seen.has(t.id)) continue;
    seen.add(t.id);
    const name = names.get(t.id) ?? null;
    const admin = t.trustState === "unverifiable" ? "" : checkAdminLabel(t.adminEmail ?? "", name);
    out.push({ id: t.id, name: name ?? "A team", trustState: t.trustState, admin });
  }
  return out;
}
