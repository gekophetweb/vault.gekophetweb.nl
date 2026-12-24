import { useEffect, useState } from "react";
import { vaultLabel } from "@vault/vault-client";
import { send, type PopupState } from "../../../src/messages";
import { DeviceVouchNotice } from "./DeviceVouch";

const NAMELESS_TEAM = "A team (name hidden until its key is trusted)";
const CHECK_AGAIN_EXPLANATION =
  "This device drops its copy of the team and waits for the key your account trusts. Changes to this team on this device that haven't synced yet are discarded.";

/**
 * Check again takes the key that matches the account's anchor. If another device's reset made a wrong key
 * the anchor, that is the wrong key, and this device's reset is refused: shown with every check again.
 */
const CHECK_AGAIN_CAUTION =
  "If you believe this device has the right key, don't check again here: checking again takes the key your account now trusts.";

/**
 * "All vaults", every vault the user can see, the teams that still need "I know this team", and the
 * teams whose key this browser holds and the account doesn't trust ("Check again on this device").
 * After a change it asks for the state again itself (`onStateChanged`); the select shows the pick at
 * once instead of waiting for that answer.
 */
export function VaultSwitcher({ state, onStateChanged }: { state: PopupState; onStateChanged?: () => void }) {
  const [picked, setPicked] = useState<string | null>(null);
  const [reviewing, setReviewing] = useState(false);
  // The background's answer wins once it arrives.
  useEffect(() => setPicked(null), [state.vaultChoice]);
  const waiting = state.teamsToConfirm.length + state.teamsToCheck.length;
  // Once nothing waits any more, a later arrival starts again at the banner.
  useEffect(() => {
    if (waiting === 0) setReviewing(false);
  }, [waiting]);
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
      {vaultLabel(v.name, v.kind === "team")}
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
          {personal.length > 0 && <optgroup label="Vaults">{personal.map(option)}</optgroup>}
          {teams.length > 0 && <optgroup label="Teams">{teams.map(option)}</optgroup>}
        </select>
      </div>
      {waiting > 0 && !reviewing && (
        <p className="teams-banner" role="status">
          <span>
            {waiting} {waiting === 1 ? "team needs" : "teams need"} your OK on this device
          </span>
          <button type="button" className="btn btn-small" onClick={() => setReviewing(true)}>
            Review
          </button>
        </p>
      )}
      {state.deviceUnvouched && <DeviceVouchNotice onStateChanged={onStateChanged} />}
      {state.teamsAwaitingCheck.length > 0 && (
        <section className="teams-confirm" aria-labelledby="teams-awaiting-h">
          <h2 id="teams-awaiting-h" className="section-title">
            Teams waiting for your check
          </h2>
          <ul className="plain-list">
            {state.teamsAwaitingCheck.map((t) => (
              <li key={t.id} className="team-row">
                <span>{t.name ?? "A team"}</span>
                {t.trustState === "unverifiable" ? (
                  // Nobody to check with (R37): nothing to do here.
                  <span className="hint">This team&apos;s key or member list can&apos;t be verified on this device.</span>
                ) : t.trustState === "conflict" ? (
                  <span className="hint">This team&apos;s member list doesn&apos;t match on your devices — check again with an admin</span>
                ) : (
                  <span className="hint">Waiting for your check with {t.admin}</span>
                )}
                {/* The check itself is in the web app (and on the phone): the extension only points there. */}
                {t.trustState !== "unverifiable" && (
                  <a href={`${state.server}/teams`} target="_blank" rel="noreferrer">
                    Open the web app to check with {t.admin}
                  </a>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
      {state.teamsAwaitingReconfirm.length > 0 && (
        <section className="teams-confirm" aria-labelledby="teams-reconfirm-h">
          <h2 id="teams-reconfirm-h" className="section-title">
            Teams waiting for an admin
          </h2>
          <ul className="plain-list">
            {state.teamsAwaitingReconfirm.map((t) => (
              <li key={t.id} className="team-row">
                <span>{t.name ?? "A team"}</span>
                <span className="hint">Waiting for an admin to check your new key</span>
                {/* The admin checks again on their device while you show your code: in the web app (and on the phone). */}
                <a href={`${state.server}/teams`} target="_blank" rel="noreferrer">
                  Open the web app to check with an admin
                </a>
              </li>
            ))}
          </ul>
        </section>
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
      {state.teamsToCheck.length > 0 && reviewing && (
        <section className="teams-confirm" aria-labelledby="teams-check-h">
          <h2 id="teams-check-h" className="section-title">
            Teams to check again
          </h2>
          <p className="hint">{CHECK_AGAIN_EXPLANATION}</p>
          <p className="hint">{CHECK_AGAIN_CAUTION}</p>
          <ul className="plain-list">
            {state.teamsToCheck.map((t) => (
              <li key={t.id} className="team-row">
                <span>{t.name ?? NAMELESS_TEAM}</span>
                <button type="button" className="btn btn-small" onClick={() => then(send({ type: "checkTeamAgain", teamId: t.id }))}>
                  Check again on this device
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}
