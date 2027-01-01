import { VaultError, compareNames, generateTotp, secondsRemaining, type TotpConfig } from "@vault/core";
import { CLOSED_TEAM_NAME, SIGN_KEY_NOT_OURS_WARNING, drawn, isTeamWarning, quotedName, shownName, teamWarnings, unfinishedRemoval, type RefusedChange, type RefusedRow } from "@vault/vault-client";
import type { VaultChoice } from "./platform/settings";
import { payloadFromValues, type ItemFormValues } from "./item-form";
import { PERSONAL, awaitingCheckRows, checkAdminLabel, type EditStart, type FolderRow, type ItemRow, type TeamToCheck, vaultLabel } from "./views";

export { PERSONAL };
export type { RefusedRow };

export const PERSONAL_NAME = "My vault";
export const REJOINED_TEAM_NAME = "A team you were in before";
export const NAMELESS_MISMATCHED_TEAM = "A team (name hidden until its key is trusted)";

/** What VaultData reads of a Vault (@vault/vault-client): the real class fits, a fake does in tests. */
export type VaultLike = {
  items(): readonly {
    id: string;
    folderId: string | null;
    revision: number;
    updatedAt: string;
    deletedAt: string | null;
    version: string;
    payload: ItemRow["payload"];
  }[];
  folders(): readonly { id: string; name: string; parentId: string | null; deletedAt: string | null }[];
  status(): {
    pending: number;
    rejected: number;
    syncing: boolean;
    lastError: { code?: string; message: string } | null;
    warning?: { code: string; message: string } | null;
  };
  refused(): RefusedChange[];
  saveRefused(id: string): Promise<void>;
  discardRejected(id: string): Promise<void>;
  deleteItem(id: string): Promise<void>;
  saveItem(
    id: string | null,
    payload: ItemRow["payload"],
    folderId: string | null,
    opts?: { builtOn?: { id: string; folderId: string | null; revision: number; updatedAt: string; deletedAt: null; version: string; payload: ItemRow["payload"] } },
  ): Promise<string>;
  subscribe(fn: () => void): () => void;
};

/** What VaultData reads of a VaultAccount. */
type SpaceView = {
  id: string;
  name: string;
  unverified: boolean;
  kind: "team" | "personal";
  vault: VaultLike;
  /** The team's own error (TeamView.lastError): a key refused, a key that couldn't be checked, a warning. */
  lastError?: { code: string; message: string } | null;
  /** People removed here who are members again (TeamView.removedBack). */
  removedBack?: readonly string[];
  /** For one with the same name as another, what an admin can't choose, and the name it had a short while ago (TeamView). */
  since?: string;
  renamedFrom?: string;
  /** A member's key was put there by someone who left (TeamView.keysLeftBehind). */
  keysLeftBehind?: true;
  /** How this phone trusts the team's member list (signed lists on). */
  trustState?: string;
  /** The admin to check with, by email, when the account knows it (R38). */
  checkAdminEmail?: string;
  role?: "admin" | "member";
  /** A removal this admin started isn't finished: the key hasn't changed yet. */
  rotationPending?: boolean;
};

/** What VaultData reads of a safety-number check (vault-client's CheckSession). */
export type CheckSessionLike = {
  readonly groups: readonly string[];
  readonly ask: readonly number[];
  readonly qr: string;
  submit(typed: readonly string[]): Promise<boolean>;
  submitQr(payload: string): Promise<boolean>;
};
/**
 * A member's check with an admin, with who that admin is. `ask` follows the session (a miss asks for more groups).
 * `reconfirm`: the member's side of a re-confirm after their key change (the admin adds the new key; nothing is
 * trusted here on a pass).
 */
export type TeamCheck = CheckSessionLike & { readonly adminLabel: string; readonly warning: string | null; readonly reconfirm?: boolean };
const CHECK_WARNINGS = {
  admin_unconfirmed:
    "is the admin you checked with before, but this phone can't confirm they are still an admin: they may have been removed. Only go on if another admin told you they still are one.",
  not_admin_before: "wasn't an admin of this team the last time this phone checked its member list. Only go on if another admin told you they are one now.",
  never_opened:
    "already did this check with you, but the team never opened after it. The server may have kept something back: once the team opens, compare a recent change with them before you save anything in it.",
  other_admin: "isn't the admin you checked with before. Only go on if you know they are an admin of this team.",
} as const;
export type AccountLike = {
  personal: VaultLike;
  signKeyNotOurs(): boolean;
  closedWarnings(): readonly { id: string; message: string }[];
  spaceListError?(): { code: string; message: string } | null;
  /** Every team space (personal vaults included); only the UI splits them by `kind`. */
  teams(): readonly SpaceView[];
  personalVaults(): readonly SpaceView[];
  realTeams(): readonly SpaceView[];
  signedRosters: boolean;
  teamsAwaitingCheck(): readonly { id: string; trustState: "waiting_check" | "conflict" | "unverifiable"; adminEmail?: string }[];
  teamsAwaitingReconfirm(): string[];
  reconfirmAdmins(teamId: string): Promise<{ userId: string; email: string }[]>;
  showCodeForReconfirm(teamId: string, adminUserId: string): Promise<CheckSessionLike & { admin: { userId: string; email: string } }>;
  checkWithAdmin(teamId: string): Promise<
    CheckSessionLike & { admin: { userId: string; email: string }; warning: keyof typeof CHECK_WARNINGS | null }
  >;
  createVault(name: string): Promise<string>;
  createTeam(name: string): Promise<string>;
  rename(teamId: string, name: string): Promise<void>;
  deleteTeam(teamId: string, authKey: string, totpCode?: string): Promise<void>;
  rejoinedTeams(): string[];
  acknowledgeTeam(teamId: string): Promise<void>;
  mismatchedTeams(): string[];
  mismatchedTeamDetails(): readonly {
    id: string;
    name: string | null;
    role: string;
    memberCount: number | null;
    canCheckAgain: boolean;
    heldKeyMismatch: boolean;
  }[];
  checkTeamAgain(teamId: string): Promise<void>;
  resetTeamAnchor(teamId: string): Promise<void>;
  deviceUnvouched(): boolean;
  vouchThisDevice(): Promise<void>;
  subscribe(fn: () => void): () => void;
};

/** "mine" is My vault, "vault" a personal vault, "team" a team. */
/** `ownName`: its name without what `shownName` adds, for a rename; absent when that is `name`. */
export type VaultOption = { id: string; name: string; ownName?: string; kind: "mine" | "vault" | "team" };
export type TeamToConfirm = { id: string; name: string; rejoined: boolean };
/**
 * A team whose key doesn't match the anchor: its name, or a stand-in with what the server says of it (`hint`).
 * `heldKeyMismatch`: this phone holds a key another of the user's devices doesn't trust (MismatchedTeam).
 */
export type MismatchedTeamRow = { id: string; name: string; hint: string | null; canCheckAgain: boolean; heldKeyMismatch: boolean };
/**
 * `warnings`: what each vault says about the copies or the key the server sent, by vault name; never hidden by `error`.
 * `syncing`: any vault is syncing now. `offline`: any of them couldn't reach the server last time, whatever `error` shows.
 */
export type SyncStatus = { pending: number; error: string | null; rejected: number; warnings: string[]; syncing: boolean; offline: boolean };

/**
 * The vault screens' view of the open account (ported from the extension's handlers.ts): the rows and folders
 * of the chosen vaults, the teams waiting for "I know this team", deleting, and the sync status. The account is
 * looked up on every call (it is gone while locked), so nothing here outlives a lock.
 */
export class VaultData {
  constructor(private readonly account: () => AccountLike | null) {}

  /**
   * My vault, then personal vaults by name, then teams by name (as on the web); the ones that are unverified are
   * left out (an unverified space is not used until acknowledged).
   */
  private spaces(): Map<string, { name: string; ownName?: string; kind: VaultOption["kind"]; vault: VaultLike }> {
    const out = new Map<string, { name: string; ownName?: string; kind: VaultOption["kind"]; vault: VaultLike }>();
    const account = this.account();
    if (!account) return out;
    out.set(PERSONAL, { name: PERSONAL_NAME, kind: "mine", vault: account.personal });
    const byName = (a: SpaceView, b: SpaceView) => compareNames(a.name, b.name);
    for (const [list, kind] of [[account.personalVaults(), "vault"], [account.realTeams(), "team"]] as const) {
      for (const t of [...list].sort(byName)) if (!t.unverified) out.set(t.id, { name: shownName(t), ...(t.since ? { ownName: t.name } : {}), kind, vault: t.vault });
    }
    return out;
  }

  vaultOptions(): VaultOption[] {
    return [...this.spaces()].map(([id, s]) => ({ id, name: s.name, ...(s.ownName ? { ownName: s.ownName } : {}), kind: s.kind }));
  }

  private open(): AccountLike {
    const account = this.account();
    if (!account) throw new VaultError("locked", "The vault is locked");
    return account;
  }

  /** A new personal vault; resolves to its id. Throws the server's `limit` error at 20 teams and vaults. */
  async createVault(name: string): Promise<string> {
    return this.open().createVault(name);
  }

  async createTeam(name: string): Promise<string> {
    return this.open().createTeam(name);
  }

  async renameSpace(id: string, name: string): Promise<void> {
    return this.open().rename(id, name);
  }

  /** `authKey` proves the master password to the server; `totpCode` is for accounts with 2FA. */
  async deleteSpace(id: string, authKey: string, totpCode?: string): Promise<void> {
    return this.open().deleteTeam(id, authKey, totpCode);
  }

  /** The vaults a choice stands for. A choice that is gone (team left, not acknowledged) falls back to everything. */
  private chosen(choice: VaultChoice): [string, { name: string; ownName?: string; kind: VaultOption["kind"]; vault: VaultLike }][] {
    const spaces = this.spaces();
    const one = choice !== "all" ? spaces.get(choice) : undefined;
    return one ? [[choice, one]] : [...spaces];
  }

  rows(choice: VaultChoice): ItemRow[] {
    const rows: ItemRow[] = [];
    for (const [id, s] of this.chosen(choice)) {
      for (const i of s.vault.items()) {
        if (i.deletedAt !== null) continue;
        rows.push({ id: i.id, vault: id, vaultName: vaultLabel(s.name, s.kind === "team"), team: s.kind === "team", folderId: i.folderId, revision: i.revision, version: i.version, updatedAt: i.updatedAt, payload: i.payload });
      }
    }
    return rows;
  }

  /** One live item, or null (deleted meanwhile, or the vault is gone). */
  item(vault: string, id: string): ItemRow | null {
    const s = this.spaces().get(vault);
    const i = s?.vault.items().find((x) => x.id === id && x.deletedAt === null);
    if (!s || !i) return null;
    return { id: i.id, vault, vaultName: vaultLabel(s.name, s.kind === "team"), team: s.kind === "team", folderId: i.folderId, revision: i.revision, version: i.version, updatedAt: i.updatedAt, payload: i.payload };
  }

  folders(choice: VaultChoice): FolderRow[] {
    const out: FolderRow[] = [];
    for (const [id, s] of this.chosen(choice)) {
      for (const f of s.vault.folders()) if (f.deletedAt === null) out.push({ id: f.id, name: drawn(f.name), parentId: f.parentId, vault: id });
    }
    return out;
  }

  /** The vaults a new item can go into: personal and every verified team (members and admins may both write). */
  writableVaults(): VaultOption[] {
    return this.vaultOptions();
  }

  /**
   * Creates an item (no `start`) or saves an edit of one. An edit is built on the snapshot the form opened on
   * (`start`, as in the extension): the fields the form has no field for come from it, and its revision and version
   * go along, so a change that landed meanwhile (a sync, another device) turns this save into a conflict copy
   * instead of an overwrite. The caller syncs soon after.
   */
  async saveItem(values: ItemFormValues, start?: EditStart): Promise<string> {
    if (!this.account()) throw new VaultError("locked", "The vault is locked");
    const s = this.spaces().get(start ? start.vault : values.vault);
    if (!s) throw new VaultError("unknown_vault", "That vault is not available");
    if (!start) return s.vault.saveItem(null, payloadFromValues(values), values.folderId);
    // Existence only: an item removed or trashed meanwhile is not saved again (the vault would recreate it).
    if (!this.item(start.vault, start.id)) throw new VaultError("unknown_item", "That item no longer exists");
    const builtOn = { id: start.id, folderId: start.folderId, revision: start.revision, updatedAt: start.updatedAt, deletedAt: null, version: start.version, payload: start.payload };
    return s.vault.saveItem(start.id, payloadFromValues(values, start.payload), values.folderId, { builtOn });
  }

  /** Unverified teams, and teams that were dropped from this phone and are listed again (their name is not trusted). */
  teamsToConfirm(): TeamToConfirm[] {
    const account = this.account();
    if (!account) return [];
    const out: TeamToConfirm[] = account.teams().filter((t) => t.unverified).map((t) => ({ id: t.id, name: shownName(t), rejoined: false }));
    const seen = new Set(out.map((t) => t.id));
    for (const id of account.rejoinedTeams()) if (!seen.has(id)) out.push({ id, name: REJOINED_TEAM_NAME, rejoined: true });
    return out;
  }

  async acknowledgeTeam(teamId: string): Promise<void> {
    const account = this.account();
    if (!account) throw new VaultError("locked", "The vault is locked");
    const offered = new Set([...account.teams().filter((t) => t.unverified).map((t) => t.id), ...account.rejoinedTeams()]);
    if (!offered.has(teamId)) throw new VaultError("unknown_team", "That team is not waiting for confirmation");
    await account.acknowledgeTeam(teamId);
  }

  /**
   * Teams waiting for the user's check with an admin, or in conflict (signed member lists on, design §5.4–§5.5):
   * closed ones first, then open ones that keep their old key until the check. Empty while signed lists are off.
   */
  teamsToCheck(): TeamToCheck[] {
    const account = this.account();
    if (!account?.signedRosters) return [];
    const teams = account.teams();
    const open = teams.flatMap((t) =>
      t.trustState === "waiting_check" || t.trustState === "unverifiable"
        ? [{ id: t.id, trustState: t.trustState as "waiting_check" | "unverifiable", adminEmail: t.checkAdminEmail }]
        : [],
    );
    const rows = awaitingCheckRows([...account.teamsAwaitingCheck(), ...open], new Map(teams.map((t) => [t.id, shownName(t)] as const)));
    // A phone waiting to be confirmed by another device: its closed teams wait for that (`deviceUnvouched`), not a check.
    return account.deviceUnvouched() ? rows.filter((t) => t.trustState !== "unverifiable") : rows;
  }

  /**
   * Teams that still name the user's former signing key after an account-key change, until an admin checks the new
   * one (signed member lists on; empty otherwise). The admin checks again on their device while the user shows their
   * code here (`startReconfirmCheck`).
   */
  teamsAwaitingReconfirm(): { id: string; name: string }[] {
    const account = this.account();
    if (!account?.signedRosters) return [];
    const names = new Map(account.teams().map((t) => [t.id, shownName(t)] as const));
    return account.teamsAwaitingReconfirm().map((id) => ({ id, name: names.get(id) ?? "A team" }));
  }

  /** A team's name inside a sentence: an admin chose it, and can put more in it than a name (security audit 2026-12-31, sixteenth round). */
  private teamName(teamId: string): string | null {
    const name = this.account()?.teams().find((t) => t.id === teamId)?.name;
    return name === undefined ? null : quotedName(name);
  }

  /** The admins of a team `teamsAwaitingReconfirm` lists who can check the user's new key, labelled as `checkAdminLabel`. */
  async reconfirmAdmins(teamId: string): Promise<{ userId: string; label: string }[]> {
    const account = this.account();
    if (!account?.signedRosters) return [];
    const name = this.teamName(teamId);
    return (await account.reconfirmAdmins(teamId)).map((a) => ({ userId: a.userId, label: checkAdminLabel(a.email, name) }));
  }

  /** Starts the member's side of a re-confirm with `adminUserId`, for a team `teamsAwaitingReconfirm` lists. */
  async startReconfirmCheck(teamId: string, adminUserId: string): Promise<TeamCheck> {
    const account = this.account();
    if (!account) throw new VaultError("locked", "The vault is locked");
    if (!this.teamsAwaitingReconfirm().some((t) => t.id === teamId)) {
      throw new VaultError("unknown_team", "That team is not waiting for an admin to check your new key");
    }
    const s = await account.showCodeForReconfirm(teamId, adminUserId);
    return {
      adminLabel: checkAdminLabel(s.admin.email, this.teamName(teamId)),
      warning: null,
      reconfirm: true,
      groups: s.groups,
      get ask() {
        return s.ask;
      },
      qr: s.qr,
      submit: (typed) => s.submit(typed),
      submitQr: (payload) => s.submitQr(payload),
    };
  }

  /**
   * True while this phone waits for another of the user's devices to confirm what it sees of the account
   * (fresh-device rollback design): its teams stay closed until then.
   */
  deviceUnvouched(): boolean {
    return this.account()?.deviceUnvouched() ?? false;
  }

  /** The user has no other device to confirm this phone: its teams open (the screen warned first). */
  async vouchDevice(): Promise<void> {
    const account = this.account();
    if (!account) throw new VaultError("locked", "The vault is locked");
    if (!account.deviceUnvouched()) throw new VaultError("not_waiting", "This phone isn't waiting to be confirmed");
    await account.vouchThisDevice();
  }

  /** Starts the member's safety-number check with an admin of a team that `teamsToCheck` lists. */
  async startTeamCheck(teamId: string): Promise<TeamCheck> {
    const account = this.account();
    if (!account) throw new VaultError("locked", "The vault is locked");
    // An unverifiable team has nobody to check with (R37).
    if (!this.teamsToCheck().some((t) => t.id === teamId && t.trustState !== "unverifiable")) {
      throw new VaultError("unknown_team", "That team is not waiting for a check");
    }
    const s = await account.checkWithAdmin(teamId);
    const adminLabel = checkAdminLabel(s.admin.email, this.teamName(teamId));
    return {
      adminLabel,
      warning: s.warning ? `${adminLabel} ${CHECK_WARNINGS[s.warning]}` : null,
      groups: s.groups,
      get ask() {
        return s.ask;
      },
      qr: s.qr,
      submit: (typed) => s.submit(typed),
      submitQr: (payload) => s.submitQr(payload),
    };
  }

  /**
   * Teams whose key doesn't match the one this account trusts (no vault here). Named when the key this phone holds
   * still opens the name; otherwise a stand-in, with the role and member count the server lists (not encrypted) so
   * nameless rows can be told apart. They are not in `teamsToConfirm`: confirming them would not help, they need
   * `resetTeamAnchor`.
   */
  mismatchedTeams(): MismatchedTeamRow[] {
    return (this.account()?.mismatchedTeamDetails() ?? []).map((t) => {
      const { canCheckAgain, heldKeyMismatch } = t;
      if (t.name !== null) return { id: t.id, name: shownName({ name: t.name }), hint: null, canCheckAgain, heldKeyMismatch };
      const role = t.role === "admin" ? "Admin" : "Member";
      const count = t.memberCount !== null ? ` · ${t.memberCount} ${t.memberCount === 1 ? "member" : "members"}` : "";
      return { id: t.id, name: NAMELESS_MISMATCHED_TEAM, hint: role + count, canCheckAgain, heldKeyMismatch };
    });
  }

  /**
   * Drops what this phone holds of a mismatched team and waits for the key the account trusts. No password, nothing
   * written to the synced list. Only for a team that `mismatchedTeams` says can be checked again.
   */
  async checkTeamAgain(teamId: string): Promise<void> {
    const account = this.account();
    if (!account) throw new VaultError("locked", "The vault is locked");
    if (!account.mismatchedTeamDetails().some((t) => t.id === teamId && t.canCheckAgain)) {
      throw new VaultError("unknown_team", "That team's key is not in question");
    }
    await account.checkTeamAgain(teamId);
  }

  /**
   * Resets a mismatched team's trusted key: a key held here becomes the trusted one, otherwise the next key the
   * server offers is trusted. The caller checks the master password first.
   */
  async resetTeamAnchor(teamId: string): Promise<void> {
    const account = this.account();
    if (!account) throw new VaultError("locked", "The vault is locked");
    if (!account.mismatchedTeams().includes(teamId)) throw new VaultError("unknown_team", "That team's key is not in question");
    await account.resetTeamAnchor(teamId);
  }

  /** Moves the item to the trash. The caller syncs soon afterwards. */
  async deleteItem(vault: string, id: string): Promise<void> {
    await this.usable(vault).deleteItem(id);
  }

  /** The items and folders the server refused a change of, in every vault. */
  refusedChanges(): RefusedRow[] {
    if (!this.account()) return [];
    return [...this.spaces()].flatMap(([vault, s]) => s.vault.refused().map((r) => ({ ...r, vault, vaultName: vaultLabel(s.name, s.kind === "team") })));
  }

  /** Saves one of them again, as it is shown. The caller syncs soon afterwards. */
  async saveRefused(vault: string, id: string): Promise<void> {
    await this.usable(vault).saveRefused(id);
  }

  /** Drops one of them: the item is as the server has it again. */
  async discardRefused(vault: string, id: string): Promise<void> {
    await this.usable(vault).discardRejected(id);
  }

  private usable(vault: string): VaultLike {
    if (!this.account()) throw new VaultError("locked", "The vault is locked");
    const s = this.spaces().get(vault);
    if (!s) throw new VaultError("unknown_vault", "That vault is not available");
    return s.vault;
  }

  syncStatus(): SyncStatus {
    let pending = 0;
    let rejected = 0;
    let error: string | null = null;
    let syncing = false;
    let offline = false;
    const warnings: string[] = [];
    if (this.account()?.signKeyNotOurs()) warnings.push(SIGN_KEY_NOT_OURS_WARNING);
    for (const s of this.spaces().values()) {
      const st = s.vault.status();
      pending += st.pending;
      rejected += st.rejected;
      syncing ||= st.syncing;
      offline ||= st.lastError?.code === "network";
      if (st.warning) warnings.push(`${vaultLabel(s.name, s.kind === "team")}: ${st.warning.message}`);
      // The warning is in `lastError` too while nothing else is.
      if (!st.warning || st.lastError?.code !== st.warning.code) error ??= st.lastError?.message ?? null;
    }
    // Then what a team says about the key this phone holds for it (a key refused or not checked yet, or
    // another of the user's devices trusting a different key).
    for (const t of this.account()?.teams() ?? []) {
      if (!t.unverified) for (const w of teamWarnings(t)) warnings.push(`${vaultLabel(shownName(t), t.kind === "team")}: ${w}`);
    }
    for (const t of this.account()?.closedWarnings() ?? []) warnings.push(`${CLOSED_TEAM_NAME}: ${t.message}`);
    // Then anything else a team reports (a key change that failed), and a removal the user started that isn't finished.
    for (const t of this.account()?.teams() ?? []) if (!t.unverified && t.lastError && !isTeamWarning(t.lastError)) error ??= t.lastError.message;
    for (const t of this.account()?.teams() ?? []) if (t.role === "admin" && t.rotationPending) error ??= unfinishedRemoval(shownName(t));
    // The server sent an older (or unreadable) list of the user's teams, or their devices disagree about a team's key.
    const listError = this.account()?.spaceListError?.();
    if (listError?.code === "network") {
      error ??= listError.message;
      offline = true;
    }
    else if (listError) warnings.push(listError.message);
    return { pending, error, rejected, warnings, syncing, offline };
  }

  /**
   * Calls `fn` when any vault's items change or the team list does. Follows the teams that come and go. Bound to
   * the account open now: a screen subscribes again after a lock and unlock.
   */
  subscribe(fn: () => void): () => void {
    const account = this.account();
    if (!account) return () => undefined;
    let offVaults: (() => void)[] = [];
    const attach = () => {
      for (const off of offVaults) off();
      offVaults = [account.personal, ...account.teams().map((t) => t.vault)].map((v) => v.subscribe(fn));
    };
    attach();
    const offAccount = account.subscribe(() => {
      attach();
      fn();
    });
    return () => {
      offAccount();
      for (const off of offVaults) off();
      offVaults = [];
    };
  }
}

/** The current one-time code and the seconds it has left. */
export async function totpNow(config: TotpConfig, nowMs: number): Promise<{ code: string; remaining: number }> {
  return { code: await generateTotp(config, nowMs), remaining: secondsRemaining(config, nowMs) };
}
