import { browser } from "wxt/browser";
import { ApiError, plainServerMessage } from "@vault/api-client";
import { VaultError, compareNames } from "@vault/core";
import { CLOSED_TEAM_NAME, REFUSED_SHOWN, SIGN_KEY_NOT_OURS_WARNING, drawn, isTeamWarning, shownName, teamWarnings, unfinishedRemoval, vaultLabel, type DecryptedItem, type RefusedRow, type Vault } from "@vault/vault-client";
import { broadcastChanged } from "./changes";
import { scheduleClipboardClear } from "./clipboard";
import { fillTab } from "./fill-handler";
import { PASSIVE_REQUESTS, type FolderRow, type ItemRow, type ItemsView, type PopupState, type Request, type Response, type VaultOption } from "./messages";
import type { ExtensionSession } from "./session";
import { local } from "./storage/stores";
import { APP_VERSION } from "./version";
import { awaitingCheckRows, buildItemsView, listView } from "./views";

export const PERSONAL = "personal";
export const PERSONAL_NAME = "My vault";

type Sender = { id?: string; tab?: unknown };

const fail = (code: string, message: string): Response<never> => ({ ok: false, code, message });

/** The server's own wording as the popup may show it (see plainServerMessage, shared with the other apps). */
export const serverMessage = plainServerMessage;

/** Only VaultError / ApiError carry a code worth showing; anything else is a plain "error" without detail. */
function failure(e: unknown): Response<never> {
  if (e instanceof ApiError && typeof e.code === "string") return fail(e.code, e.serverBody ? serverMessage(e.message) : e.message);
  if (e instanceof VaultError && typeof e.code === "string") return fail(e.code, e.message);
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
  const byName = (a: { name: string }, b: { name: string }) => compareNames(a.name, b.name);
  const groups = [
    { kind: "personal", list: [...account.personalVaults()].sort(byName) },
    { kind: "team", list: [...account.realTeams()].sort(byName) },
  ] as const;
  for (const { kind, list } of groups) {
    for (const t of list) {
      if (t.unverified) continue;
      options.push({ id: t.id, name: shownName(t), ...(t.since ? { ownName: t.name } : {}), kind });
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

/** The open account, once `id` is one of its extra personal vaults (not My vault, not a team). */
function personalVaultOf(session: ExtensionSession, id: string): NonNullable<ReturnType<ExtensionSession["account"]>> {
  const account = session.account();
  if (!account) throw new VaultError("locked", "The vault is locked");
  if (!account.personalVaults().some((v) => v.id === id && !v.unverified)) throw new VaultError("unknown_vault", "That vault is not available");
  return account;
}

/**
 * A team whose key doesn't match the anchor, with no key held here (a first key refused) or a key held
 * from before a reset anchor: the reset is on the web app and the phone, and signing out wipes this
 * browser's team state (keys, trust and mismatches), so the next sign-in checks the team's key afresh.
 */
export const MISMATCH_MESSAGE =
  "A team's key doesn't match the one your account trusts, so it stays closed here. Signing out of the extension and in again drops this browser's copy of the team; resetting the team's trusted key is done in the web app.";

/**
 * A key held here from before the real anchor that it fails (`heldKeyMismatch && !canCheckAgain`): the
 * anchor itself may be the forged one. Signing in again would take whatever the server offers next, so
 * that isn't advised. The reset in the web app or on the phone keeps the key of the device it runs on
 * (not this browser's), so it is done on a device that has the right key; when only this browser has
 * it, the message says plainly that it can't become the trusted key. A key taken here after the anchor
 * (`canCheckAgain`) is offered "Check again on this device" in the popup instead.
 */
export const HELD_KEY_MISMATCH_MESSAGE =
  "Another of your devices trusts a different key for a team, so it stays closed here. If this browser has the right key, reset the team's trusted key in the web app or on your phone, on a device that has the right key too. The extension can't make its own key the trusted one, so if only this browser has the right key, it can't become the trusted key.";

async function popupState(session: ExtensionSession): Promise<PopupState> {
  const account = session.account();
  const { options, vaults } = spaces(session);
  const teamsToConfirm: PopupState["teamsToConfirm"] = [];
  const teamsToCheck: PopupState["teamsToCheck"] = [];
  let teamsAwaitingCheck: PopupState["teamsAwaitingCheck"] = [];
  let teamsAwaitingReconfirm: PopupState["teamsAwaitingReconfirm"] = [];
  let pending = 0;
  let rejected = 0;
  let lastError: string | null = null;
  const refused: RefusedRow[] = [];
  const warnings: string[] = [];
  /** Teams say they are one here too: a warning about a team named "My vault" isn't about the user's own. */
  const label = (id: string): string => {
    const o = options.find((x) => x.id === id);
    return o ? vaultLabel(o.name, o.kind === "team") : "A vault";
  };
  if (account) {
    if (account.signKeyNotOurs()) warnings.push(SIGN_KEY_NOT_OURS_WARNING);
    for (const t of account.teams()) if (t.unverified) teamsToConfirm.push({ id: t.id, name: shownName(t) });
    for (const id of account.rejoinedTeams()) if (!teamsToConfirm.some((t) => t.id === id)) teamsToConfirm.push({ id, name: null });
    for (const [id, v] of vaults) {
      const st = v.status();
      pending += st.pending;
      rejected += st.rejected;
      if (st.rejected > 0) for (const r of v.refused()) refused.push({ ...r, vault: id, vaultName: label(id) });
      if (st.warning) warnings.push(`${label(id)}: ${st.warning.message}`);
      // The warning is in `lastError` too while nothing else is.
      if (!st.warning || st.lastError?.code !== st.warning.code) lastError ??= st.lastError?.message ?? null;
    }
    // What a team says about the key this browser holds for it (refused, not checked yet, or another
    // of the user's devices trusting a different key).
    for (const t of account.teams()) if (!t.unverified) for (const w of teamWarnings(t)) warnings.push(`${label(t.id)}: ${w}`);
    for (const t of account.closedWarnings()) warnings.push(`${CLOSED_TEAM_NAME}: ${t.message}`);
    // Then anything else a team reports (a key change that failed), and a removal the user started that isn't finished.
    for (const t of account.teams()) if (!t.unverified && t.lastError && !isTeamWarning(t.lastError)) lastError ??= t.lastError.message;
    for (const t of account.teams()) if (t.role === "admin" && t.rotationPending) lastError ??= unfinishedRemoval(shownName(t));
    // A team whose key failed the anchor check has no vault here: offered "Check again on this device"
    // when that applies, otherwise said what to do.
    for (const t of account.mismatchedTeamDetails()) {
      if (t.canCheckAgain) teamsToCheck.push({ id: t.id, name: t.name });
      else {
        const message = t.heldKeyMismatch ? HELD_KEY_MISMATCH_MESSAGE : MISMATCH_MESSAGE;
        if (!warnings.includes(message)) warnings.push(message);
      }
    }
  }
  // The server sent an older (or unreadable) list of the user's teams, or their devices disagree about a team's key.
  const listError = account?.spaceListError();
  if (listError?.code === "network") lastError ??= listError.message;
  else if (listError) warnings.push(listError.message);
  if (account?.signedRosters) {
    // Release B only: closed teams (no vault here), then the open ones that keep their old key until the check.
    const names = new Map(account.teams().map((t) => [t.id, shownName(t)] as const));
    const open = account
      .teams()
      .flatMap((t) =>
        t.trustState === "waiting_check" || t.trustState === "unverifiable" ? [{ id: t.id, trustState: t.trustState, adminEmail: t.checkAdminEmail }] : [],
      );
    teamsAwaitingCheck = awaitingCheckRows([...account.teamsAwaitingCheck(), ...open], names);
    teamsAwaitingReconfirm = account.teamsAwaitingReconfirm().map((id) => ({ id, name: names.get(id) ?? null }));
  }
  // A browser waiting to be confirmed by another device: its closed teams wait for that, not for a check.
  const deviceUnvouched = account?.deviceUnvouched() ?? false;
  if (deviceUnvouched) teamsAwaitingCheck = teamsAwaitingCheck.filter((t) => t.trustState !== "unverifiable");
  return {
    ...session.state(),
    version: APP_VERSION,
    autoLockMinutes: await local.getAutoLockMinutes(),
    vaultChoice: await local.getVaultChoice(),
    vaults: options,
    teamsToConfirm,
    teamsToCheck,
    teamsAwaitingCheck,
    teamsAwaitingReconfirm,
    deviceUnvouched,
    refused: { changes: refused.slice(0, REFUSED_SHOWN), more: Math.max(0, refused.length - REFUSED_SHOWN) },
    status: { pending, rejected, lastError, warnings },
  };
}

const itemRow = (i: DecryptedItem, { id: vault, name, kind }: VaultOption): ItemRow => {
  const team = kind === "team";
  return { id: i.id, vault, vaultName: vaultLabel(name, team), team, folderId: i.folderId, revision: i.revision, version: i.version, updatedAt: i.updatedAt, payload: i.payload, match: null };
};

/** One item in full, for its details, the form or a copy; null when it (or its vault) is gone. */
function item(session: ExtensionSession, vault: string, id: string): ItemRow | null {
  if (!session.account()) throw new VaultError("locked", "The vault is locked");
  const { options, vaults } = spaces(session);
  const found = vaults.get(vault)?.items().find((i) => i.id === id && i.deletedAt === null);
  return found ? itemRow(found, options.find((o) => o.id === vault)!) : null;
}

async function items(session: ExtensionSession, query: string, tabUrl: string | null): Promise<ItemsView> {
  if (!session.account()) throw new VaultError("locked", "The vault is locked");
  const { options, vaults } = spaces(session);
  const choice = await local.getVaultChoice();
  // A choice that is gone (team left, not acknowledged) falls back to everything.
  const chosen = choice !== "all" && vaults.has(choice) ? [choice] : options.map((o) => o.id);
  const rows: ItemRow[] = [];
  for (const id of chosen) {
    const option = options.find((o) => o.id === id)!;
    for (const i of vaults.get(id)!.items()) if (i.deletedAt === null) rows.push(itemRow(i, option));
  }
  return listView(buildItemsView(rows, query, tabUrl));
}

function folders(session: ExtensionSession, vault: string): FolderRow[] {
  return vaultOf(session, vault)
    .folders()
    .filter((f) => f.deletedAt === null)
    // Only to draw and to choose from: the popup renames no folders.
    .map((f) => ({ id: f.id, name: drawn(f.name), parentId: f.parentId }));
}

async function run(session: ExtensionSession, req: Request): Promise<unknown> {
  switch (req.type) {
    case "state":
      return popupState(session);
    case "signIn":
      return session.signIn(req.email, req.password, req.answer);
    case "submitTotp":
      return session.submitTotp(req.code);
    case "cancelSignIn":
      return session.cancelSignIn();
    case "dismissNotice":
      return session.dismissNotice();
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
    case "checkTeamAgain": {
      // Drops only what this browser holds of the team; no password, nothing written to the synced list.
      const account = session.account();
      if (!account) throw new VaultError("locked", "The vault is locked");
      if (!account.mismatchedTeamDetails().some((t) => t.id === req.teamId && t.canCheckAgain)) {
        throw new VaultError("unknown_team", "That team's key is not in question");
      }
      return account.checkTeamAgain(req.teamId);
    }
    case "vouchDevice": {
      // The user has no other device to confirm this browser (the popup warned first).
      const account = session.account();
      if (!account) throw new VaultError("locked", "The vault is locked");
      if (!account.deviceUnvouched()) throw new VaultError("not_waiting", "This browser isn't waiting to be confirmed");
      return account.vouchThisDevice();
    }
    case "renameVault": {
      const name = req.name.trim();
      if (name === "") throw new VaultError("invalid_argument", "Give the vault a name");
      await personalVaultOf(session, req.id).rename(req.id, name);
      return;
    }
    case "deleteVault": {
      // The password is checked here first: only the derived auth key goes to the server.
      const account = personalVaultOf(session, req.id);
      const authKey = await session.confirmPassword(req.password);
      await account.deleteTeam(req.id, authKey, req.totpCode || undefined);
      if ((await local.getVaultChoice()) === req.id) await local.setVaultChoice("all");
      broadcastChanged();
      return;
    }
    case "items":
      return items(session, req.query, req.tabUrl);
    case "item":
      return item(session, req.vault, req.id);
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
    case "saveRefused":
      await vaultOf(session, req.vault).saveRefused(req.id);
      session.syncSoon();
      return;
    case "discardRefused":
      return vaultOf(session, req.vault).discardRejected(req.id);
    case "fill": {
      const item = vaultOf(session, req.vault).items().find((i) => i.id === req.id && i.deletedAt === null);
      if (!item) throw new VaultError("unknown_item", "That item no longer exists");
      return fillTab(item.payload, req);
    }
    case "copied":
      return scheduleClipboardClear();
    case "activity":
      return null;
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
    // A read isn't activity, but it doesn't get items after the deadline either: the alarm can be late (after a sleep).
    if (PASSIVE_REQUESTS.has(req.type)) await session.lockIfLate();
    else await session.touch();
    return { ok: true, value: (await run(session, req)) ?? null };
  } catch (e) {
    return failure(e);
  }
}
