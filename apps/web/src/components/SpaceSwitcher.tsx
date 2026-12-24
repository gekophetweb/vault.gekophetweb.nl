import { useState, type FormEvent } from "react";
import { ALL_SPACES, type SpaceView } from "../session-context";

/**
 * Picks the space the vault shows: My vault, personal vaults, confirmed teams, or All items (every
 * space). Also creates a personal vault (`onCreate`; it rejects with the reason to show).
 */
export function SpaceSwitcher({
  spaces,
  current,
  onSelect,
  onCreate,
}: {
  spaces: readonly SpaceView[];
  current: string;
  onSelect: (spaceId: string) => void;
  onCreate: (name: string) => Promise<void>;
}) {
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const mine = spaces.filter((s) => !s.team);
  const vaults = spaces.filter((s) => s.team?.kind === "personal");
  const teams = spaces.filter((s) => s.team?.kind === "team");
  const option = (s: SpaceView) => (
    <option key={s.id} value={s.id}>
      {s.label}
    </option>
  );

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim() || busy) return;
    setBusy(true);
    try {
      await onCreate(name.trim());
      setName("");
      setCreating(false);
    } catch {
      // The caller shows why; the form stays for another try.
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-switcher">
      <label htmlFor="space-switcher" className="label">
        Space
      </label>
      <select id="space-switcher" value={current} onChange={(e) => onSelect(e.target.value)}>
        {mine.map(option)}
        {vaults.length > 0 && <optgroup label="Vaults">{vaults.map(option)}</optgroup>}
        {teams.length > 0 && <optgroup label="Teams">{teams.map(option)}</optgroup>}
        <option value={ALL_SPACES}>All items</option>
      </select>
      {creating ? (
        <form onSubmit={submit} noValidate>
          <label htmlFor="new-vault-name" className="sr-only">
            Vault name
          </label>
          <input
            id="new-vault-name"
            value={name}
            maxLength={200}
            placeholder="Vault name"
            autoFocus
            onChange={(e) => setName(e.target.value)}
          />
          <div className="actions actions-tight">
            <button type="submit" className="btn btn-small btn-primary" disabled={busy || !name.trim()}>
              Create vault
            </button>
            <button type="button" className="btn btn-small btn-quiet" onClick={() => setCreating(false)}>
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <button type="button" className="btn btn-small btn-quiet" onClick={() => setCreating(true)}>
          New vault
        </button>
      )}
    </div>
  );
}
