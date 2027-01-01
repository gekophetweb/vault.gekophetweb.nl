import { VaultError, type ItemPayload, type TotpConfig } from "@vault/core";
import { ITEM_TOO_LARGE, quotedName, type DecryptedItem, type Vault } from "@vault/vault-client";

/** Where one imported authenticator account goes: a new item, nowhere, or onto an item that exists. */
export type LinkChoice = { kind: "new" } | { kind: "skip" } | { kind: "link"; itemId: string };

export type LinkRow = {
  /** The account as the importer made it (name, username, totp). */
  payload: ItemPayload;
  choice: LinkChoice;
  /** The user agreed to overwrite the two-factor code the chosen item already has. */
  replace: boolean;
};

/** Lowercase letters and digits only: "Café ☕" and "cafe" do not match, "GitHub, Inc." and "github inc" do. */
const norm = (s: string | undefined) => (s ?? "").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

const hostLabels = (url: string): string[] => {
  // The end is searched for, not split at: an address can hold tens of thousands of "?" (security audit 2026-12-28, fourteenth round).
  const rest = url.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "");
  const end = rest.search(/[/?#:]/);
  const host = (end < 0 ? rest : rest.slice(0, end)).replace(/^[^@]*@/, "");
  // No host is longer, and each of its parts would be compared.
  return host.length > 253 ? [] : host.toLowerCase().split(".").map(norm);
};

/**
 * What of an item is compared, worked out once: of a name the start, and of the addresses the first 500. Someone in a team
 * can make a name very long, or an item with thousands of addresses, and then each choice took seconds (security audit 2026-12-31, sixteenth round).
 */
type Compared = { name: string; labels: ReadonlySet<string> };
const compared = new WeakMap<ItemPayload, Compared>();
function comparedOf(p: ItemPayload): Compared {
  let c = compared.get(p);
  if (!c) {
    c = { name: norm(p.name.slice(0, 200)), labels: new Set(p.urls.slice(0, 500).flatMap((u) => hostLabels(u.url.slice(0, 2_000)))) };
    compared.set(p, c);
  }
  return c;
}

/** Items the user can pick: not in the trash, not a conflict copy. */
export const linkableItems = (items: readonly DecryptedItem[]) => items.filter((i) => i.deletedAt === null && !i.conflictOf);

/** True when the item looks like it is for the account's service: by name, or by a label of one of its URLs' hosts. */
export function sameService(account: ItemPayload, item: DecryptedItem): boolean {
  const service = norm((account.totp?.issuer ?? account.name).slice(0, 200));
  if (service.length < 2) return false;
  const { name, labels } = comparedOf(item.payload);
  if (name === service) return true;
  if (service.length >= 4 && name.length >= 4 && (name.includes(service) || service.includes(name))) return true;
  return labels.has(service);
}

const sameSecret = (a: TotpConfig | undefined, b: TotpConfig | undefined) =>
  !!a && !!b && a.secret.replace(/=/g, "").toUpperCase() === b.secret.replace(/=/g, "").toUpperCase();

const sameUser = (a: string | undefined, b: string | undefined) => !!a && !!b && a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * The choice to start with for one account. An item that already holds this very secret means it is in the vault:
 * skip. Otherwise one item for the same service and the same username (or, without usernames, the only item for the
 * service) that has no two-factor code yet gets it. Anything less clear-cut creates a new item; `taken` are items
 * already suggested for another account.
 */
export function suggestChoice(account: ItemPayload, items: readonly DecryptedItem[], taken: ReadonlySet<string> = new Set()): LinkChoice {
  const live = linkableItems(items);
  if (live.some((i) => sameSecret(i.payload.totp, account.totp))) return { kind: "skip" };
  const candidates = live.filter((i) => !taken.has(i.id) && !i.payload.totp && sameService(account, i));
  const byUser = candidates.filter((i) => sameUser(i.payload.username, account.username));
  if (byUser.length === 1) return { kind: "link", itemId: byUser[0]!.id };
  if (byUser.length === 0 && candidates.length === 1) {
    const only = candidates[0]!;
    if (!account.username || !only.payload.username) return { kind: "link", itemId: only.id };
  }
  return { kind: "new" };
}

/** A row per account with its suggested choice; one item is never suggested for two accounts. */
export function suggestRows(accounts: ItemPayload[], items: readonly DecryptedItem[]): LinkRow[] {
  const taken = new Set<string>();
  return accounts.map((payload) => {
    const choice = suggestChoice(payload, items, taken);
    if (choice.kind === "link") taken.add(choice.itemId);
    return { payload, choice, replace: false };
  });
}

/** Per row, what stops the import (null when the row is fine). */
export function rowProblems(rows: LinkRow[], items: readonly DecryptedItem[]): (string | null)[] {
  const byId = new Map(linkableItems(items).map((i) => [i.id, i]));
  const firstUse = new Map<string, number>();
  return rows.map((r, n) => {
    if (r.choice.kind !== "link") return null;
    const item = byId.get(r.choice.itemId);
    if (!item) return "That item is no longer in the vault. Choose another.";
    const earlier = firstUse.get(item.id);
    if (earlier !== undefined) return `"${quotedName(item.payload.name)}" is already chosen for "${quotedName(rows[earlier]!.payload.name)}". Choose another item.`;
    firstUse.set(item.id, n);
    if (item.payload.totp && !sameSecret(item.payload.totp, r.payload.totp) && !r.replace) {
      return `"${quotedName(item.payload.name)}" already has a two-factor code. Tick the box to replace it, or choose another item.`;
    }
    return null;
  });
}

export type LinkOutcome = {
  created: number;
  linked: number;
  /** Rows the vault refused (failed payload validation); the run went on without them. */
  skipped: string[];
  /** Ids of the items created or changed, to find the ones the server later refuses. */
  ids: string[];
};

type LinkVault = Pick<Vault, "saveItem"> & { batch?: Vault["batch"] };

/**
 * Saves the rows: "new" ones as new items at the top level, "link" ones by putting the account's two-factor code on
 * the chosen item (built on the item as it was shown, so a change made elsewhere meanwhile becomes a conflict copy
 * instead of being overwritten). Check `rowProblems` first; rows whose item is gone are skipped and reported.
 */
export async function runLink(vault: LinkVault, rows: LinkRow[], items: readonly DecryptedItem[]): Promise<LinkOutcome> {
  const byId = new Map(linkableItems(items).map((i) => [i.id, i]));
  const out: LinkOutcome = { created: 0, linked: 0, skipped: [], ids: [] };
  const run = async () => {
    for (const r of rows) {
      const { choice } = r;
      try {
        if (choice.kind === "new") {
          out.ids.push(await vault.saveItem(null, r.payload, null));
          out.created++;
        } else if (choice.kind === "link") {
          const item = byId.get(choice.itemId);
          if (!item) {
            out.skipped.push(`"${r.payload.name}" was skipped because the item chosen for it is gone.`);
            continue;
          }
          out.ids.push(await vault.saveItem(item.id, { ...item.payload, totp: r.payload.totp }, item.folderId, { builtOn: item }));
          out.linked++;
        }
      } catch (e) {
        if (!(e instanceof VaultError && (e.code === "invalid_payload" || e.code === ITEM_TOO_LARGE))) throw e;
        const why = e.code === ITEM_TOO_LARGE ? "the item would become too large" : "its data is not valid";
        out.skipped.push(`"${r.payload.name || "Untitled"}" was skipped because ${why}.`);
      }
    }
  };
  await (vault.batch ? vault.batch(run) : run());
  return out;
}
