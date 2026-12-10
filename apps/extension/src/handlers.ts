import { browser } from "wxt/browser";
import { ApiError } from "@vault/api-client";
import { VaultError } from "@vault/core";
import type { Vault } from "@vault/vault-client";
import { broadcastChanged } from "./changes";
import { scheduleClipboardClear } from "./clipboard";
import { fillTab } from "./fill-handler";
import type { FolderRow, ItemRow, ItemsView, PopupState, Request, Response, VaultOption } from "./messages";
import type { ExtensionSession } from "./session";
import { local } from "./storage/stores";
import { buildItemsView } from "./views";

export const PERSONAL = "personal";
export const PERSONAL_NAME = "My vault";

type Sender = { id?: string; tab?: unknown };

const fail = (code: string, message: string): Response<never> => ({ ok: false, code, message });

/** Only VaultError / ApiError carry a code worth showing; anything else is a plain "error" without detail. */
function failure(e: unknown): Response<never> {
  if ((e instanceof VaultError || e instanceof ApiError) && typeof e.code === "string") return fail(e.code, e.message);
  console.warn("Request failed", e instanceof Error ? e.name : typeof e);
  return fail("error", "Something went wrong");
}

type Spaces = { options: VaultOption[]; vaults: Map<string, Vault> };

/** My vault, personal vaults by name, then teams; spaces that are unverified are left out until acknowledged. */
function spaces(session: ExtensionSession): Spaces {
  const options: VaultOption[] = [];
  const vaults = new Map<string, Vault>();
  const account = session.account();
  if (!account) return { options, vaults };
  options.push({ id: PERSONAL, name: PERSONAL_NAME, kind: "main" });
  vaults.set(PERSONAL, account.personal);
  const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);
  const groups = [
    { kind: "personal", list: [...account.personalVaults()].sort(byName) },
    { kind: "team", list: [...account.realTeams()].sort(byName) },
  ] as const;
  for (const { kind, list } of groups) {
    for (const t of list) {
      if (t.unverified) continue;
      options.push({ id: t.id, name: t.name, kind });
      vaults.set(t.id, t.vault);
    }
  }
  return { options, vaults };
}

function vaultOf(session: ExtensionSession, id: string): Vault {
  if (!session.account()) throw new VaultError("locked", "The vault is locked");
  const v = spaces(session).vaults.get(id);
  if (!v) throw new VaultError("unknown_vault", "That vault is not available");
  return v;
}

async function popupState(session: ExtensionSession): Promise<PopupState> {
  const account = session.account();
  const { options, vaults } = spaces(session);
  const teamsToConfirm: PopupState["teamsToConfirm"] = [];
  let pending = 0;
  let lastError: string | null = null;
  if (account) {
    for (const t of account.teams()) if (t.unverified) teamsToConfirm.push({ id: t.id, name: t.name });
    for (const id of account.rejoinedTeams()) if (!teamsToConfirm.some((t) => t.id === id)) teamsToConfirm.push({ id, name: null });
    for (const v of vaults.values()) {
      const st = v.status();
      pending += st.pending;
      lastError ??= st.lastError?.message ?? null;
    }
    // A team whose key failed the anchor check has no vault here: say so (reviewing and resetting is on the web app).
    if (account.mismatchedTeams().length > 0) {
      lastError ??= "A team's key doesn't match the one your account trusts. Open the web app to review it.";
    }
  }
  return {
    ...session.state(),
    autoLockMinutes: await local.getAutoLockMinutes(),
    vaultChoice: await local.getVaultChoice(),
    vaults: options,
    teamsToConfirm,
    status: { pending, lastError },
  };
}

async function items(session: ExtensionSession, query: string, tabUrl: string | null): Promise<ItemsView> {
  if (!session.account()) throw new VaultError("locked", "The vault is locked");
  const { options, vaults } = spaces(session);
  const choice = await local.getVaultChoice();
  // A choice that is gone (team left, not acknowledged) falls back to everything.
  const chosen = choice !== "all" && vaults.has(choice) ? [choice] : options.map((o) => o.id);
  const rows: ItemRow[] = [];
  for (const id of chosen) {
    const name = options.find((o) => o.id === id)!.name;
    for (const i of vaults.get(id)!.items()) {
      if (i.deletedAt !== null) continue;
      rows.push({ id: i.id, vault: id, vaultName: name, folderId: i.folderId, revision: i.revision, version: i.version, updatedAt: i.updatedAt, payload: i.payload, match: null });
    }
  }
  return buildItemsView(rows, query, tabUrl);
}

function folders(session: ExtensionSession, vault: string): FolderRow[] {
  return vaultOf(session, vault)
    .folders()
    .filter((f) => f.deletedAt === null)
    .map((f) => ({ id: f.id, name: f.name, parentId: f.parentId }));
}

async function run(session: ExtensionSession, req: Request): Promise<unknown> {
  switch (req.type) {
    case "state":
      return popupState(session);
    case "signIn":
      return session.signIn(req.email, req.password);
    case "submitTotp":
      return session.submitTotp(req.code);
    case "cancelSignIn":
      return session.cancelSignIn();
    case "unlock":
      return session.unlock(req.password);
    case "lock":
      return session.lock();
    case "pendingCount":
      return session.pendingCount();
    case "signOut":
      return session.signOut();
    case "setServer":
      return session.setServer(req.origin);
    case "regions":
      return session.regions();
    case "setAutoLock":
      return session.setAutoLockMinutes(req.minutes);
    case "setVaultChoice":
      // Storage has no listener: without this broadcast the popup keeps its old state, so the
      // select snaps back and the list never changes.
      await local.setVaultChoice(req.choice);
      broadcastChanged();
      return;
    case "acknowledgeTeam": {
      const account = session.account();
      if (!account) throw new VaultError("locked", "The vault is locked");
      const offered = new Set([...account.teams().filter((t) => t.unverified).map((t) => t.id), ...account.rejoinedTeams()]);
      if (!offered.has(req.teamId)) throw new VaultError("unknown_team", "That team is not waiting for confirmation");
      return account.acknowledgeTeam(req.teamId);
    }
    case "items":
      return items(session, req.query, req.tabUrl);
    case "folders":
      return folders(session, req.vault);
    case "saveItem": {
      if (req.builtOn && req.builtOn.id !== req.id) throw new VaultError("invalid_argument", "builtOn is a different item");
      const vault = vaultOf(session, req.vault);
      const id = req.builtOn
        ? await vault.saveItem(req.id, req.payload, req.folderId, { builtOn: { ...req.builtOn, deletedAt: null } })
        : await vault.saveItem(req.id, req.payload, req.folderId);
      session.syncSoon();
      return id;
    }
    case "deleteItem":
      await vaultOf(session, req.vault).deleteItem(req.id);
      session.syncSoon();
      return;
    case "fill": {
      const item = vaultOf(session, req.vault).items().find((i) => i.id === req.id && i.deletedAt === null);
      if (!item) throw new VaultError("unknown_item", "That item no longer exists");
      return fillTab(item.payload, req);
    }
    case "copied":
      return scheduleClipboardClear();
    default:
      throw new VaultError("bad_request", "Unknown request");
  }
}

/** Answers one popup request. Only the extension's own pages may ask (spec §6). */
export async function handle(session: ExtensionSession, req: Request, sender: Sender): Promise<Response<unknown>> {
  // A popup opened as a tab (sender.tab set) is refused on purpose.
  if (sender.id !== browser.runtime.id || sender.tab) return fail("forbidden", "Not allowed");
  try {
    await session.ready;
    if (req.type !== "state") await session.touch();
    return { ok: true, value: (await run(session, req)) ?? null };
  } catch (e) {
    return failure(e);
  }
}
