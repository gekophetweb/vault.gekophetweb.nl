import { browser } from "wxt/browser";
import type { ItemPayload, UrlMatch } from "@vault/core";
import type { KeyChangeAnswer, RefusedRow } from "@vault/vault-client";
import type { SessionState } from "./session";
import type { VaultChoice } from "./storage/stores";
import type { AwaitingCheckRow } from "./views";

export type { RefusedRow };

/** Popup -> background requests (spec §6). */
export type Request =
  | { type: "state" }
  | { type: "signIn"; email: string; password: string; answer?: KeyChangeAnswer }
  | { type: "submitTotp"; code: string }
  | { type: "cancelSignIn" }
  | { type: "dismissNotice" }
  | { type: "unlock"; password: string }
  | { type: "lock" }
  | { type: "signOut" }
  | { type: "pendingCount" }
  | { type: "setServer"; origin: string }
  | { type: "regions" }
  | { type: "setAutoLock"; minutes: number }
  | { type: "setVaultChoice"; choice: VaultChoice }
  | { type: "acknowledgeTeam"; teamId: string }
  | { type: "checkTeamAgain"; teamId: string }
  | { type: "vouchDevice" }
  | { type: "renameVault"; id: string; name: string }
  | { type: "deleteVault"; id: string; password: string; totpCode?: string }
  | { type: "items"; query: string; tabUrl: string | null }
  | { type: "item"; vault: string; id: string }
  | { type: "folders"; vault: string }
  | { type: "saveItem"; id: string | null; vault: string; folderId: string | null; payload: ItemPayload; builtOn?: BuiltOn }
  | { type: "deleteItem"; id: string; vault: string }
  | { type: "saveRefused"; id: string; vault: string }
  | { type: "discardRefused"; id: string; vault: string }
  | { type: "fill"; id: string; vault: string; tabId: number; confirmed: boolean; site?: string }
  | { type: "copied" }
  | { type: "activity" };

/**
 * Requests the popup also sends by itself (after a "changed" broadcast, or on opening): they read, so they don't
 * count as use of the extension. Otherwise an open popup would keep the vault from ever locking. The popup sends
 * "activity" for the user's own input.
 */
export const PASSIVE_REQUESTS: ReadonlySet<Request["type"]> = new Set(["state", "items", "item", "folders", "pendingCount", "regions"]);

export const REQUEST_TYPES: ReadonlySet<string> = new Set<Request["type"]>([
  "state", "signIn", "submitTotp", "cancelSignIn", "dismissNotice", "unlock", "lock", "signOut", "pendingCount", "setServer", "regions", "setAutoLock",
  "setVaultChoice", "acknowledgeTeam", "checkTeamAgain", "vouchDevice", "renameVault", "deleteVault", "items", "item", "folders", "saveItem", "deleteItem", "saveRefused", "discardRefused", "fill", "copied", "activity",
]);

export function isRequest(m: unknown): m is Request {
  return typeof m === "object" && m !== null && REQUEST_TYPES.has((m as { type?: unknown }).type as string);
}

export type Response<T> = { ok: true; value: T } | { ok: false; code: string; message: string };

/** Background -> popup broadcast: something changed, ask again. */
export type Broadcast = { type: "changed" };

/**
 * `id` is "personal" or a space id; `name` is "My vault" or the space name.
 * `kind`: "main" is My vault, "personal" an extra personal vault, "team" a real team.
 */
/** `ownName`: its name without what `shownName` adds, for a rename; absent when that is `name`. */
export type VaultOption = { id: string; name: string; ownName?: string; kind: "main" | "personal" | "team" };

export type PopupState = SessionState & {
  /** The version of the background that answers (APP_VERSION); missing up to 0.1.45. The popup only reads the rest when it is its own. */
  version: string;
  autoLockMinutes: number;
  vaultChoice: VaultChoice;
  vaults: VaultOption[];
  /** Unverified spaces of any kind (with their name) and teams that were dropped and listed again (no name). */
  teamsToConfirm: { id: string; name: string | null }[];
  /**
   * Teams whose key this browser holds and the account doesn't trust, that "Check again on this device"
   * applies to (MismatchedTeam.canCheckAgain); `name` null when the key held doesn't open it.
   */
  teamsToCheck: { id: string; name: string | null }[];
  /**
   * Teams waiting for the user's safety-number check with an admin, or in conflict (signed member lists
   * on; empty otherwise). The check itself is in the web app and on the phone.
   */
  teamsAwaitingCheck: AwaitingCheckRow[];
  /**
   * Teams that still name the user's former signing key after an account-key change, until an admin checks the new
   * one (signed member lists on; empty otherwise). Nothing to do here: the admins do the check.
   */
  teamsAwaitingReconfirm: { id: string; name: string | null }[];
  /**
   * This browser waits for another of the user's devices to confirm what it sees of the account (fresh-device rollback
   * design): its teams stay closed until then, or until the user says they have no other device (`vouchDevice`).
   */
  deviceUnvouched: boolean;
  /** The items and folders the server refused a change of, the first REFUSED_SHOWN of them; `more`: how many are left out. */
  refused: { changes: RefusedRow[]; more: number };
  /** `warnings`: what each vault says about the copies or the key the server sent, by vault name; never hidden by `lastError`. `rejected`: changes the server refused. */
  status: { pending: number; rejected: number; lastError: string | null; warnings: string[] };
};

/** The version of an item an edit was made from; a save on top of a newer one becomes a conflict copy. */
export type BuiltOn = { id: string; revision: number; version: string; updatedAt: string; folderId: string | null; payload: ItemPayload };

/** An item in full, as the background answers "item" (null: it is gone). */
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
  match: UrlMatch | null;
};
/**
 * What the list shows of an item. Not the item itself: with every payload in it, the message could pass the 64 MiB a
 * browser allows, and one team member with a few hundred full items left the popup without any list (security review
 * 2026-12-25, eighth round). `password` and `totp`: whether there is one to copy.
 */
export type ListRow = Pick<ItemRow, "id" | "vault" | "vaultName" | "team" | "folderId" | "match"> & {
  name: string;
  username: string;
  password: boolean;
  totp: boolean;
};
/** `more`: how many items that fit the search are left out of `items`. */
export type ItemsView = { suggested: ListRow[]; items: ListRow[]; more: number };
export type FolderRow = { id: string; name: string; parentId: string | null };

export type FillResult =
  | { filled: true }
  | { filled: false; reason: "needs_confirm"; itemSite: string; tabSite: string }
  | { filled: false; reason: "no_form" | "not_web" | "wrong_site" };

export class PopupError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "PopupError";
  }
}

/** Sends a request to the background; throws `PopupError` when it answers `ok: false`. */
export async function send<T>(req: Request): Promise<T> {
  const res = (await browser.runtime.sendMessage(req)) as Response<T> | undefined;
  if (!res) throw new PopupError("no_response", "The extension did not answer");
  if (!res.ok) throw new PopupError(res.code, res.message);
  return res.value;
}
