import { useId, useState, type FormEvent } from "react";
import { isTeamWarning, vaultLabel, type TeamView, type VaultAccount } from "@vault/vault-client";
import { describeError } from "../errors";
import { folderOptions } from "./FolderTree";

export const MOVE_WARNING =
  "This item will belong to the team. You can copy it back to your vault later, but you can't take it out of the team. Its password history isn't shared with the team: it is deleted.";
/** The warning when the target is one of the user's personal vaults (no one else sees it). */
export const MOVE_WARNING_VAULT =
  "This item will belong to the vault. You can copy it back to My vault later, but you can't move it back.";

/** What the targets are called: "team", "vault" (all personal vaults) or "vault or team" (both). */
export function targetNoun(teams: readonly TeamView[]): string {
  const personal = teams.some((t) => t.kind === "personal");
  const team = teams.some((t) => t.kind !== "personal");
  return personal && team ? "vault or team" : personal ? "vault" : "team";
}

/** What a team says about its key (someone else may read what is saved there), where something is about to go into it. */
export function TeamKeyWarning({ team }: { team: TeamView | null | undefined }) {
  if (!team?.lastError || !isTeamWarning(team.lastError)) return null;
  return (
    <p className="notice notice-warn" role="alert">
      <strong>{vaultLabel(team.name, team.kind === "team")}:</strong> {team.lastError.message}
    </p>
  );
}

/**
 * Moves a personal item into one of the user's teams or personal vaults (and one of its folders).
 * There is no way back out.
 */
export function MoveToTeam({
  account,
  itemId,
  teams,
  blocked = false,
  onBusy,
  onMoved,
  onCancel,
}: {
  account: VaultAccount;
  itemId: string;
  teams: readonly TeamView[];
  /** The editor holds unsaved edits: they would be lost (security review 2026-12-23). */
  blocked?: boolean;
  /** The move started or failed: no typing meanwhile. */
  onBusy?: (busy: boolean) => void;
  onMoved: (teamId: string) => void;
  onCancel: () => void;
}) {
  const id = useId();
  const [teamId, setTeamId] = useState(teams[0]?.id ?? "");
  const [folderId, setFolderId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const team = teams.find((t) => t.id === teamId);
  const personal = team?.kind === "personal";
  const noun = targetNoun(teams);
  let folders: { id: string; label: string }[];
  try {
    folders = team ? folderOptions(team.vault.folders()) : [];
  } catch {
    folders = []; // locked meanwhile
  }

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!team || busy || blocked) return;
    setBusy(true);
    onBusy?.(true);
    setError(null);
    try {
      await account.moveToTeam(itemId, team.id, folderId === "" ? null : folderId);
      onMoved(team.id);
    } catch (err) {
      setError(describeError(err));
      setBusy(false);
      onBusy?.(false);
    }
  };

  return (
    <form className="move-panel" onSubmit={submit} aria-labelledby={`${id}-title`}>
      <h3 id={`${id}-title`}>Move to a {noun}</h3>
      <p className="notice notice-warn">{personal ? MOVE_WARNING_VAULT : MOVE_WARNING}</p>
      <div className="field">
        <label htmlFor={`${id}-team`}>{noun === "team" ? "Team" : noun === "vault" ? "Vault" : "Vault or team"}</label>
        <select
          id={`${id}-team`}
          value={teamId}
          onChange={(e) => {
            setTeamId(e.target.value);
            setFolderId("");
          }}
        >
          {teams.map((t) => (
            <option key={t.id} value={t.id}>
              {vaultLabel(t.name, t.kind === "team")}
            </option>
          ))}
        </select>
      </div>
      <TeamKeyWarning team={team} />
      <div className="field">
        <label htmlFor={`${id}-folder`}>{personal ? "Folder" : "Team folder"}</label>
        <select id={`${id}-folder`} value={folderId} onChange={(e) => setFolderId(e.target.value)}>
          <option value="">No folder</option>
          {folders.map((o) => (
            <option key={o.id} value={o.id}>
              {o.label}
            </option>
          ))}
        </select>
      </div>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      <div className="actions">
        <button type="submit" className="btn btn-primary" disabled={!team || busy || blocked}>
          {busy ? "Moving…" : personal ? "Move to vault" : "Move to team"}
        </button>
        <button type="button" className="btn btn-quiet" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}
