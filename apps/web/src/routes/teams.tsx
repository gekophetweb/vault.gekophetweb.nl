import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Link, useNavigate } from "react-router-dom";
import type { InviteForMeDto } from "@vault/api-client";
import { TEAM_KEY_UNTRUSTED, shownName, type MismatchedTeam as MismatchedTeamInfo, type VaultAccount } from "@vault/vault-client";
import { MemberCheck, MemberReconfirmCheck } from "../components/TeamCheck";
import { OwnVaultsToAccept, TeamsThatDontOpen, useClosedTeams } from "../components/ClosedTeams";
import { DeviceVouchBanner } from "../components/DeviceVouch";
import { MasterPasswordField } from "../components/MasterPasswordField";
import { describeError, describeSpaceError } from "../errors";
import { spaceSearch, useAccount, useSession, useTeams } from "../session-context";
import { Block } from "./settings-security";

export const roleLabel = (role: string) => (role === "admin" ? "Admin" : "Member");

export const NAMELESS_MISMATCHED_TEAM = "A team (name hidden until its key is trusted)";

/** What the server says of a team (not encrypted): tells nameless rows apart. */
const teamHint = (t: MismatchedTeamInfo) =>
  `${roleLabel(t.role)}${t.memberCount !== null ? ` · ${t.memberCount} ${t.memberCount === 1 ? "member" : "members"}` : ""}`;

/**
 * A team whose key doesn't match the anchor: named when the key this device holds still opens its name,
 * otherwise listed by what the server says of it. Resetting (spec §5.5) makes the key this device holds the
 * account's trusted key, or, with none held here, takes the key the server offers next on trust; either way
 * it grants trust, so it asks for the master password. A device that took its key after the anchor
 * (`canCheckAgain`) holds the suspect key: it is offered only "Check again on this device".
 */
function MismatchedTeam({ account, team, onDone }: { account: VaultAccount; team: MismatchedTeamInfo; onDone: () => void }) {
  const session = useSession();
  const [pw, setPw] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const checkAgain = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await account.checkTeamAgain(team.id);
      onDone();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!pw || busy) return;
    setBusy(true);
    setError(null);
    try {
      const { accountKey } = await session.confirmPassword(pw);
      accountKey.fill(0);
      await account.resetTeamAnchor(team.id);
      setPw("");
      onDone();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <li>
      <div>
        <strong>{team.name ?? NAMELESS_MISMATCHED_TEAM}</strong>
        {team.name === null && <span className="hint">{teamHint(team)}</span>}
        {team.canCheckAgain ? (
          <>
            <p className="notice">
              This device drops its copy of the team and waits for the key your account trusts. Changes to this team on this
              device that haven&apos;t synced yet are discarded.
            </p>
            {error && (
              <p className="form-error" role="alert">
                {error}
              </p>
            )}
            <button type="button" className="btn" onClick={() => void checkAgain()} disabled={busy}>
              Check again on this device
            </button>
            <p className="notice">
              If you believe this device has the right key, don&apos;t check again here: checking again takes the key your
              account now trusts.
            </p>
          </>
        ) : (
          <>
            {team.heldKeyMismatch && (
              <p className="notice">
                Another of your devices trusts a different key for this team. If this device has the right key, reset the
                trusted key here.
              </p>
            )}
            {team.heldKeyMismatch ? (
              <p className="notice notice-warn">
                Only do this if you&apos;re sure the key on this device is the right one: your account will trust it from then
                on, and your devices that hold a different key close this team. This device keeps its key and its copy of the
                team; it takes no key from the server. If you aren&apos;t sure, don&apos;t reset here. A key that&apos;s wrong
                can&apos;t open the items your team already had: if your other device shows them, that one has the right key.
              </p>
            ) : (
              <p className="notice notice-warn">
                Only do this if you&apos;re sure the team is genuine: this device will accept the next key the server offers
                and trust it from then on. Changes to this team on this device that haven&apos;t synced yet are discarded.
              </p>
            )}
            <form onSubmit={submit} noValidate>
              <MasterPasswordField value={pw} onChange={setPw} hint="Enter your master password to confirm it's you." />
              {error && (
                <p className="form-error" role="alert">
                  {error}
                </p>
              )}
              <button type="submit" className="btn btn-danger" disabled={busy || !pw}>
                Reset trusted key
              </button>
            </form>
          </>
        )}
      </div>
    </li>
  );
}

/**
 * A team whose list still names this account's old signing key (after its key change): one "Check with" per admin,
 * who re-confirms the new key on their device while this one shows its code (`showCodeForReconfirm`).
 */
function ReconfirmWait({
  account,
  teamId,
  name,
  disabled,
  onCheck,
}: {
  account: VaultAccount;
  teamId: string;
  name: string | undefined;
  disabled: boolean;
  onCheck: (admin: { userId: string; email: string }) => void;
}) {
  const [admins, setAdmins] = useState<{ userId: string; email: string }[]>([]);
  useEffect(() => {
    let live = true;
    account.reconfirmAdmins(teamId).then(
      (a) => live && setAdmins(a),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [account, teamId]);
  return (
    <li>
      <div>
        <strong>{name ?? "A team"}</strong>
        <span className="hint">Waiting for an admin to check your new key</span>
        {admins.length > 0 && <span className="hint">Ask an admin to check again with you, then start the check here.</span>}
      </div>
      {admins.length > 0 && (
        <div className="actions actions-tight">
          {admins.map((a) => (
            <button key={a.userId} type="button" className="btn btn-small btn-primary" disabled={disabled} onClick={() => onCheck(a)}>
              Check with {a.email || `an admin of ${name ?? "this team"}`}
            </button>
          ))}
        </div>
      )}
    </li>
  );
}

/** My teams, invites addressed to me, teams waiting for an admin to confirm me, and creating a team. */
export function TeamsPage() {
  const account = useAccount();
  const teams = useTeams();
  const navigate = useNavigate();
  const closedTeams = useClosedTeams(account);
  const [invites, setInvites] = useState<InviteForMeDto[] | null>(null);
  const [waiting, setWaiting] = useState<string[]>([]);
  const [rejoined, setRejoined] = useState<string[]>([]);
  const [mismatched, setMismatched] = useState<MismatchedTeamInfo[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [checking, setChecking] = useState<string | null>(null);
  const [reconfirming, setReconfirming] = useState<{ teamId: string; admin: { userId: string; email: string } } | null>(null);

  const load = useCallback(async () => {
    if (!account) return;
    try {
      setInvites(await account.invites()); // also refreshes the team list
      setWaiting(account.waitingTeams());
      setRejoined(account.rejoinedTeams());
      setMismatched(account.mismatchedTeamDetails());
      setError(null);
    } catch (e) {
      setError(describeError(e));
    }
  }, [account]);
  useEffect(() => {
    void load();
  }, [load]);
  useEffect(
    () =>
      account?.subscribe(() => {
        setWaiting(account.waitingTeams());
        setRejoined(account.rejoinedTeams());
        setMismatched(account.mismatchedTeamDetails());
      }),
    [account],
  );

  if (!account) return null;
  // A team that showed up already confirmed, without an invite seen here, is set apart (TeamView.unverified).
  // Personal vaults are no teams: they live in the space switcher and /vaults/:id/settings.
  const verified = teams.filter((t) => t.kind === "team" && !t.unverified);
  // The approval list is everything the banner counts: unverified spaces of any kind (a personal vault
  // added without this device seeing it created is unverified too).
  const unverified = teams.filter((t) => t.unverified);

  // Signed member lists (release B): teams closed for a check with an admin, and those that keep their old key
  // until the check. Nothing of this shows while signed lists are off.
  const signed = account.signedRosters;
  // No check can open these: they have a block of their own.
  const apart = new Set([...closedTeams.broken, ...closedTeams.own].map((t) => t.id));
  const closed = signed ? account.teamsAwaitingCheck() : [];
  const awaiting = signed
    ? [
        ...closed.flatMap((t) => (t.trustState === "unverifiable" ? [] : [{ id: t.id, trustState: t.trustState, adminEmail: t.adminEmail, removable: t.canRemove ? t.handoverAdmin : undefined, removableEmail: t.handoverAdminEmail }])),
        ...teams
          .filter((t) => t.trustState === "waiting_check")
          .map((t) => ({ id: t.id, trustState: "waiting_check" as const, adminEmail: t.checkAdminEmail, removable: undefined, removableEmail: undefined })),
      ].filter((t, i, all) => all.findIndex((x) => x.id === t.id) === i && !apart.has(t.id))
    : [];
  // Teams this device can't verify, with nobody to check with (R37): listed, nothing to do.
  // On a device waiting to be confirmed (DeviceVouchBanner) its closed teams wait for that, not for a check.
  const unverifiable =
    signed && !account.deviceUnvouched()
      ? [...closed.filter((t) => t.trustState === "unverifiable").map((t) => t.id), ...teams.filter((t) => t.trustState === "unverifiable").map((t) => t.id)].filter(
          (id, i, all) => all.indexOf(id) === i && !apart.has(id),
        )
      : [];
  const nameOf = (id: string) => {
    const t = teams.find((x) => x.id === id);
    return t && shownName(t);
  };
  // After this account's key change: teams whose list still names the old signing key until an admin checks the new one.
  const reconfirmWait = signed ? account.teamsAwaitingReconfirm() : [];

  const act = async (fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await fn();
      await load();
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };

  const create = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      const id = await account.createTeam(name.trim());
      setName("");
      navigate(`/teams/${id}/settings`);
    } catch (err) {
      setError(describeSpaceError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="page">
      <h1>Teams</h1>
      {account?.signKeyNotOurs() && (
        <p className="form-error" role="alert">
          The signing key on your account isn&apos;t yours, so you can&apos;t change teams. Don&apos;t save anything in
          one before you replace the key under{" "}
          <Link to="/vault/settings">Settings</Link>, in the Security block.
        </p>
      )}
      <p className="lead">
        Share passwords with the people you work with. Team items are encrypted with a key only the team&apos;s members
        hold.
      </p>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}

      <DeviceVouchBanner account={account} />
      <OwnVaultsToAccept account={account} vaults={closedTeams.own} onDone={closedTeams.reload} />
      <TeamsThatDontOpen account={account} teams={closedTeams.broken} onDone={closedTeams.reload} />

      {checking && (
        <Block title="Safety-number check">
          <MemberCheck
            account={account}
            teamId={checking}
            teamName={nameOf(checking)}
            onClose={() => {
              setChecking(null);
              void load();
            }}
          />
        </Block>
      )}

      {signed && awaiting.length > 0 && (
        <Block title="Teams waiting for your check">
          <ul className="device-list">
            {awaiting.map((t) => {
              const name = nameOf(t.id);
              // By email once the account fetched the team's admins (R38).
              const admin = t.adminEmail ?? `an admin of ${name ?? "this team"}`;
              // Who changed their key isn't always who to check with.
              const changed = t.removableEmail ?? "the admin who changed their key";
              return (
                <li key={t.id}>
                  <div>
                    <strong>{name ?? "A team"}</strong>
                    {t.trustState === "conflict" ? (
                      <p className="notice notice-danger">
                        This team&apos;s member list doesn&apos;t match on your devices — check again with an admin
                      </p>
                    ) : (
                      <>
                        <span className="hint">Waiting for your check with {admin}</span>
                        <span className="hint">Checking takes a minute and makes sure nobody can read the team in your place.</span>
                        {t.removable && (
                          <span className="hint">
                            {t.removableEmail ?? "An admin"} changed their own key in this team. If you don&apos;t expect that, you can remove them instead: the
                            team then opens again without them.
                          </span>
                        )}
                      </>
                    )}
                  </div>
                  <div className="actions actions-tight">
                    <button type="button" className="btn btn-small btn-primary" disabled={checking !== null} onClick={() => setChecking(t.id)}>
                      {t.trustState === "conflict" ? "Check again" : "Check with an admin"}
                    </button>
                    {t.removable && (
                      <button
                        type="button"
                        className="btn btn-small btn-quiet danger"
                        aria-label={`Remove ${changed}`}
                        disabled={busy || checking !== null}
                        onClick={() => {
                          const who = t.removable!;
                          if (!window.confirm(`Remove ${changed} from ${name ?? "this team"}?`)) return;
                          void act(() => account.remove(t.id, who, t.removableEmail ? { emails: new Map([[who, t.removableEmail]]) } : {}));
                        }}
                      >
                        Remove
                      </button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </Block>
      )}

      {reconfirming && (
        <Block title="Safety-number check">
          <MemberReconfirmCheck
            account={account}
            teamId={reconfirming.teamId}
            admin={reconfirming.admin}
            onClose={() => {
              setReconfirming(null);
              void load();
            }}
          />
        </Block>
      )}

      {reconfirmWait.length > 0 && (
        <Block title="Teams waiting for an admin">
          <ul className="device-list">
            {reconfirmWait.map((id) => (
              <ReconfirmWait
                key={id}
                account={account}
                teamId={id}
                name={nameOf(id)}
                disabled={reconfirming !== null}
                onCheck={(admin) => setReconfirming({ teamId: id, admin })}
              />
            ))}
          </ul>
        </Block>
      )}

      {signed && unverifiable.length > 0 && (
        <Block title="Teams that can't be verified here">
          <ul className="device-list">
            {unverifiable.map((id) => (
              <li key={id}>
                <div>
                  <strong>{nameOf(id) ?? "A team"}</strong>
                  <p className="notice notice-warn">This team&apos;s key or member list can&apos;t be verified on this device.</p>
                </div>
              </li>
            ))}
          </ul>
        </Block>
      )}

      {invites && invites.length > 0 && (
        <Block title="Invites">
          <ul className="device-list">
            {invites.map((i) => (
              <li key={i.id}>
                <div>
                  <span>
                    {i.inviterEmail ?? "Someone"} invited you to a team. You&apos;ll see its name once an admin confirms
                    you.
                  </span>
                  <span className="hint">Open until {new Date(i.expiresAt).toLocaleDateString()}.</span>
                </div>
                <div className="actions actions-tight">
                  <button type="button" className="btn btn-small btn-primary" disabled={busy} onClick={() => act(() => account.acceptInvite(i.id))}>
                    Accept
                  </button>
                  <button type="button" className="btn btn-small btn-quiet" disabled={busy} onClick={() => act(() => account.declineInvite(i.id))}>
                    Decline
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </Block>
      )}

      {rejoined.length > 0 && (
        <Block title="Teams you were in before">
          <p className="notice notice-warn">
            You were removed from these teams, or left them, on this device, and they list you again. If an admin
            re-invited you, say you know the team to open it. If you don&apos;t expect this, leave it: anything you put in
            it could be read by whoever added you.
          </p>
          <ul className="device-list">
            {rejoined.map((id) => (
              <li key={id}>
                <div>
                  <strong>A team you were in before</strong>
                  <span className="hint">Its name shows once you open it</span>
                </div>
                <div className="actions actions-tight">
                  <button type="button" className="btn btn-small" disabled={busy} onClick={() => act(() => account.acknowledgeTeam(id))}>
                    I know this team
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </Block>
      )}

      {mismatched.length > 0 && (
        <Block title="Teams with a key you don't trust">
          <p className="notice notice-danger">This team&apos;s key doesn&apos;t match the one your account trusts.</p>
          <ul className="device-list">
            {mismatched.map((t) => (
              <MismatchedTeam key={t.id} account={account} team={t} onDone={() => void load()} />
            ))}
          </ul>
        </Block>
      )}

      {waiting.length > 0 && (
        <Block title="Joining">
          <ul className="device-list">
            {waiting.map((id) => (
              <li key={id}>
                <div>
                  <strong>A team</strong>
                  <span className="hint">Waiting for an admin to confirm you</span>
                  {signed && <span className="hint">When they confirm you, you both check a number over a call. Start it here.</span>}
                </div>
                {signed && (
                  <div className="actions actions-tight">
                    <button type="button" className="btn btn-small btn-primary" disabled={checking !== null} onClick={() => setChecking(id)}>
                      Check with an admin
                    </button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        </Block>
      )}

      {unverified.length > 0 && (
        <Block title="Added without an invite you accepted">
          <p className="hint">
            This device never saw an invite to these teams. If you don&apos;t know a team, don&apos;t use it: anything
            you put in it could be read by whoever added you. Its items stay out of your vault until you say you know it.
          </p>
          <ul className="device-list">
            {unverified.map((t) => (
              <li key={t.id}>
                <div>
                  <strong>{shownName(t)}</strong>
                  <span className="hint">
                    {roleLabel(t.role)}. {t.memberCount} {t.memberCount === 1 ? "member" : "members"}.
                  </span>
                </div>
                <div className="actions actions-tight">
                  <button
                    type="button"
                    className="btn btn-small"
                    disabled={busy}
                    onClick={() => act(() => account.acknowledgeTeam(t.id))}
                  >
                    I know this team
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </Block>
      )}

      <Block title="Your teams">
        {verified.length === 0 ? (
          <p className="hint">You are not in a team yet. Create one, or accept an invite.</p>
        ) : (
          <ul className="device-list">
            {verified.map((t) => (
              <li key={t.id}>
                <div>
                  <strong>{shownName(t)}</strong>
                  <span className="hint">
                    {roleLabel(t.role)}. {t.memberCount} {t.memberCount === 1 ? "member" : "members"}.
                  </span>
                  {t.lastError?.code === TEAM_KEY_UNTRUSTED && (
                    <p className="notice notice-warn" role="status">
                      {t.lastError.message}
                    </p>
                  )}
                  {t.ipRestricted && (
                    <p className="notice notice-warn" role="status">
                      Only usable from approved networks. You're not on one right now.
                    </p>
                  )}
                </div>
                <div className="actions actions-tight">
                  <Link className="btn btn-small" to={{ pathname: "/vault", search: spaceSearch(t.id) }}>
                    Open
                  </Link>
                  <Link className="btn btn-small btn-quiet" to={`/teams/${t.id}/settings`} aria-label={`Settings for ${shownName(t)}`}>
                    Settings
                  </Link>
                </div>
              </li>
            ))}
          </ul>
        )}
      </Block>

      <Block title="Create a team">
        <form onSubmit={create} noValidate>
          <div className="field">
            <label htmlFor="team-name">Team name</label>
            <input id="team-name" value={name} maxLength={200} onChange={(e) => setName(e.target.value)} />
            <p className="hint">Only the team&apos;s members can read its name. You become its admin.</p>
          </div>
          <button type="submit" className="btn btn-primary" disabled={busy || !name.trim()}>
            Create team
          </button>
        </form>
      </Block>
    </section>
  );
}
