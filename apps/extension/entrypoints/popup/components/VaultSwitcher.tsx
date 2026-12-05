import { useEffect, useState } from "react";
import { send, type PopupState } from "../../../src/messages";

/**
 * "All vaults", every vault the user can see, and the teams that still need "I know this team".
 * After a change it asks for the state again itself (`onStateChanged`); the select shows the pick at
 * once instead of waiting for that answer.
 */
export function VaultSwitcher({ state, onStateChanged }: { state: PopupState; onStateChanged?: () => void }) {
  const [picked, setPicked] = useState<string | null>(null);
  // The background's answer wins once it arrives.
  useEffect(() => setPicked(null), [state.vaultChoice]);
  const then = (p: Promise<unknown>) =>
    void p.then(
      () => onStateChanged?.(),
      () => {
        setPicked(null);
        onStateChanged?.();
      },
    );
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
          {state.vaults.map((v) => (
            <option key={v.id} value={v.id}>
              {v.name}
            </option>
          ))}
        </select>
      </div>
      {state.teamsToConfirm.length > 0 && (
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
