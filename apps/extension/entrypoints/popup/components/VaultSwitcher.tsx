import { useEffect, useState } from "react";
import { send, type PopupState } from "../../../src/messages";

/**
 * "All vaults", every vault the user can see, and the teams that still need "I know this team".
 * After a change it asks for the state again itself (`onStateChanged`); the select shows the pick at
 * once instead of waiting for that answer.
 */
export function VaultSwitcher({ state, onStateChanged }: { state: PopupState; onStateChanged?: () => void }) {
  const [picked, setPicked] = useState<string | null>(null);
  const [reviewing, setReviewing] = useState(false);
  // The background's answer wins once it arrives.
  useEffect(() => setPicked(null), [state.vaultChoice]);
  // Once nothing waits any more, a later arrival starts again at the banner.
  useEffect(() => {
    if (state.teamsToConfirm.length === 0) setReviewing(false);
  }, [state.teamsToConfirm.length]);
  const then = (p: Promise<unknown>) =>
    void p.then(
      () => onStateChanged?.(),
      () => {
        setPicked(null);
        onStateChanged?.();
      },
    );
  const option = (v: PopupState["vaults"][number]) => (
    <option key={v.id} value={v.id}>
      {v.name}
    </option>
  );
  const personal = state.vaults.filter((v) => v.kind === "personal");
  const teams = state.vaults.filter((v) => v.kind === "team");
  return (
    <>
      <div className="vault-switcher">
        <label htmlFor="vault-switcher" className="sr-only">
          Vault
        </label>
        <select
          id="vault-switcher"
          value={picked ?? state.vaultChoice}
          onChange={(e) => {
            setPicked(e.target.value);
            then(send({ type: "setVaultChoice", choice: e.target.value }));
          }}
        >
          <option value="all">All vaults</option>
          {state.vaults.filter((v) => v.kind === "main").map(option)}
          {personal.length > 0 && <optgroup label="Personal vaults">{personal.map(option)}</optgroup>}
          {teams.length > 0 && <optgroup label="Teams">{teams.map(option)}</optgroup>}
        </select>
      </div>
      {state.teamsToConfirm.length > 0 && !reviewing && (
        <p className="teams-banner" role="status">
          <span>
            {state.teamsToConfirm.length} {state.teamsToConfirm.length === 1 ? "team needs" : "teams need"} your OK on this device
          </span>
          <button type="button" className="btn btn-small" onClick={() => setReviewing(true)}>
            Review
          </button>
        </p>
      )}
      {state.teamsToConfirm.length > 0 && reviewing && (
        <section className="teams-confirm" aria-labelledby="teams-confirm-h">
          <h2 id="teams-confirm-h" className="section-title">
            Teams to confirm
          </h2>
          <ul className="plain-list">
            {state.teamsToConfirm.map((t) => (
              <li key={t.id} className="team-row">
                <span>{t.name ?? "A team you were in before"}</span>
                <button type="button" className="btn btn-small" onClick={() => then(send({ type: "acknowledgeTeam", teamId: t.id }))}>
                  I know this team
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}
