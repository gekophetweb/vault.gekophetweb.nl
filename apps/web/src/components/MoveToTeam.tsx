import { useId, useState, type FormEvent } from "react";
import type { TeamView, VaultAccount } from "@vault/vault-client";
import { describeError } from "../errors";
import { folderOptions } from "./FolderTree";

export const MOVE_WARNING =
  "This item will belong to the team. You can copy it back to your vault later, but you can't take it out of the team.";

/** Moves a personal item into one of the user's teams (and one of its folders). There is no way back out. */
export function MoveToTeam({
  account,
  itemId,
  teams,
  onMoved,
  onCancel,
}: {
  account: VaultAccount;
  itemId: string;
  teams: readonly TeamView[];
  onMoved: (teamId: string) => void;
  onCancel: () => void;
}) {
  const id = useId();
  const [teamId, setTeamId] = useState(teams[0]?.id ?? "");
  const [folderId, setFolderId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const team = teams.find((t) => t.id === teamId);
  let folders: { id: string; label: string }[] = [];
  try {
    folders = team ? folderOptions(team.vault.folders()) : [];
  } catch {
    folders = []; // locked meanwhile
  }

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!team || busy) return;
    setBusy(true);
    setError(null);
    try {
      await account.moveToTeam(itemId, team.id, folderId === "" ? null : folderId);
      onMoved(team.id);
    } catch (err) {
      setError(describeError(err));
      setBusy(false);
    }
  };

  return (
    <form className="move-panel" onSubmit={submit} aria-labelledby={`${id}-title`}>
      <h3 id={`${id}-title`}>Move to a team</h3>
      <p className="notice notice-warn">{MOVE_WARNING}</p>
      <div className="field">
        <label htmlFor={`${id}-team`}>Team</label>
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
              {t.name}
            </option>
          ))}
        </select>
      </div>
      <div className="field">
        <label htmlFor={`${id}-folder`}>Team folder</label>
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
        <button type="submit" className="btn btn-primary" disabled={!team || busy}>
          {busy ? "Moving…" : "Move to team"}
        </button>
        <button type="button" className="btn btn-quiet" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}
