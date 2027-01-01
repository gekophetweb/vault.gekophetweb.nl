import { useCallback, useEffect, useState } from "react";
import { shownName, type OwnVaultToAccept, type TeamThatDoesntOpen, type VaultAccount } from "@vault/vault-client";
import { describeError } from "../errors";
import { Block } from "../routes/settings-security";
import { ReauthForm } from "./ReauthForm";

export type ClosedTeams = { broken: TeamThatDoesntOpen[]; own: OwnVaultToAccept[] };
const NONE: ClosedTeams = { broken: [], own: [] };

/** The teams whose key doesn't open, and the user's own vaults their list lost; none while offline. */
export function useClosedTeams(account: VaultAccount | null): ClosedTeams & { reload: () => Promise<void> } {
  const [closed, setClosed] = useState<ClosedTeams>(NONE);
  const reload = useCallback(async () => {
    if (!account) return;
    const [broken, own] = await Promise.all([account.teamsThatDontOpen().catch(() => []), account.ownVaultsToAccept().catch(() => [])]);
    setClosed({ broken, own });
  }, [account]);
  useEffect(() => {
    void reload();
    if (!account) return;
    // What the device knows of its own is looked at again with every change; the server is only asked on opening the page.
    return account.subscribe(() => {
      void account.ownVaultsToAccept().then(
        (own) => setClosed((c) => (c.own.length === 0 && own.length === 0 ? c : { ...c, own })),
        () => undefined,
      );
    });
  }, [account, reload]);
  return { ...closed, reload };
}

const made = (at: string | null) => (at ? `Made on ${new Date(at).toLocaleDateString()}. ` : "");

/** Teams nobody can open with the key the server has for this user: deleted (its only admin) or left here. */
export function TeamsThatDontOpen({ account, teams, onDone }: { account: VaultAccount; teams: readonly TeamThatDoesntOpen[]; onDone: () => Promise<void> }) {
  const [deleting, setDeleting] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const leave = async (id: string) => {
    if (busy || !window.confirm("Leave this team? If you do know it, ask its admin first: only an admin can invite you again.")) return;
    setBusy(true);
    setError(null);
    try {
      await account.leave(id);
      await onDone();
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };
  if (teams.length === 0) return null;
  return (
    <Block title="Teams that don't open">
      <p className="notice notice-warn">
        Your key doesn&apos;t open the key of {teams.length === 1 ? "this team" : "these teams"}, on any device. You can&apos;t re-encrypt your vault while{" "}
        {teams.length === 1 ? "it is" : "they are"} here. If you didn&apos;t make {teams.length === 1 ? "it" : "them"}, someone may have been signed in to your
        account: change your master password and sign out your other devices.
      </p>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      <ul className="device-list">
        {teams.map((t, i) => (
          <li key={t.id}>
            <div>
              <strong>A team without a readable name</strong>
              <span className="hint">
                {made(t.createdAt)}You are {t.role === "admin" ? "an admin" : "a member"}.{" "}
                {t.memberCount === null ? "" : `${t.memberCount} ${t.memberCount === 1 ? "member" : "members"}.`}
              </span>
              {t.way === "leave" && <span className="hint">If you know this team, ask an admin to remove you and invite you again.</span>}
              {t.way === null && <span className="hint">Its admins can&apos;t be fetched now. Open this page again later.</span>}
              {deleting === t.id && (
                <ReauthForm
                  label="Delete this team"
                  busyLabel="Deleting…"
                  onCancel={() => setDeleting(null)}
                  action={async (auth) => {
                    await account.deleteTeam(t.id, auth.authKey, auth.totpCode);
                    setDeleting(null);
                    await onDone();
                  }}
                >
                  <p className="notice notice-danger">This deletes the team and everything in it, for all its members. It can&apos;t be undone.</p>
                </ReauthForm>
              )}
            </div>
            {deleting !== t.id && t.way !== null && (
              <div className="actions actions-tight">
                <button
                  type="button"
                  className="btn btn-small btn-quiet danger"
                  aria-label={`${t.way === "delete" ? "Delete" : "Leave"} team ${i + 1} that doesn't open`}
                  disabled={busy}
                  onClick={() => (t.way === "delete" ? setDeleting(t.id) : void leave(t.id))}
                >
                  {t.way === "delete" ? "Delete" : "Leave"}
                </button>
              </div>
            )}
          </li>
        ))}
      </ul>
    </Block>
  );
}

/** The user's own vaults the account's list no longer knows: opened only when they say so, after a warning. */
export function OwnVaultsToAccept({ account, vaults, onDone }: { account: VaultAccount; vaults: readonly OwnVaultToAccept[]; onDone: () => Promise<void> }) {
  const [asking, setAsking] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const accept = async (id: string) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await account.acceptOwnVault(id);
      setAsking(null);
      await onDone();
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };
  if (vaults.length === 0) return null;
  return (
    <Block title="Vaults to confirm">
      <p className="hint">
        Only you are in {vaults.length === 1 ? "this vault" : "these vaults"}, but your account&apos;s list of teams and vaults doesn&apos;t know{" "}
        {vaults.length === 1 ? "it" : "them"} any more. If you have another device where you can still open your vaults, open it there first: that puts the list
        back.
      </p>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      <ul className="device-list">
        {vaults.map((v) => (
          <li key={v.id}>
            <div>
              <strong>{shownName({ name: v.name }) || "Untitled"}</strong>
              {v.createdAt && <span className="hint">{made(v.createdAt)}</span>}
              {asking === v.id && (
                <div role="alertdialog" aria-labelledby={`own-${v.id}`}>
                  <p id={`own-${v.id}`} className="notice notice-danger">
                    Only continue if you made this vault yourself. This device can&apos;t tell: whoever runs the server, or someone who was signed in to your account, could have made it up, with a name you
                    know, and would then read everything you save in it. Once it is open, check that the items you expect are there before you save anything.
                  </p>
                  <div className="actions actions-tight">
                    <button type="button" className="btn btn-small btn-danger" disabled={busy} onClick={() => void accept(v.id)}>
                      I made this vault, open it
                    </button>
                    <button type="button" className="btn btn-small btn-quiet" disabled={busy} onClick={() => setAsking(null)}>
                      Cancel
                    </button>
                  </div>
                </div>
              )}
            </div>
            {asking !== v.id && (
              <div className="actions actions-tight">
                <button type="button" className="btn btn-small" aria-label={`This is my vault: ${shownName({ name: v.name }) || "Untitled"}`} onClick={() => setAsking(v.id)}>
                  This is my vault
                </button>
              </div>
            )}
          </li>
        ))}
      </ul>
    </Block>
  );
}
