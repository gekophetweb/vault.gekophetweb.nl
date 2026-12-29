import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from "react";
import { Link, Navigate, useNavigate, useParams } from "react-router-dom";
import { ApiError } from "@vault/api-client";
import { VaultError } from "@vault/core";
import { CHECK_REQUIRED, DEPARTURE_UNCONFIRMED, REMOVED_MEMBER_BACK, TEAM_KEY_UNTRUSTED, shownName, type FirstListDraft, type TeamView, type VaultAccount } from "@vault/vault-client";
import { ConfirmMember } from "../components/ConfirmMember";
import { AdminMemberCheck, AdminReconfirmCheck, ShowMyCode } from "../components/TeamCheck";
import { InvitesBlock, PasswordsToChange } from "../components/TeamAdmin";
import { MasterPasswordField } from "../components/MasterPasswordField";
import { ReauthForm } from "../components/ReauthForm";
import { describeError } from "../errors";
import { useAccount, useSession, useSessionState, useTeams, useVaultView } from "../session-context";
import { Block } from "./settings-security";
import { roleLabel } from "./teams";

type Members = Awaited<ReturnType<VaultAccount["members"]>>;
type AuditEvent = { id?: string; event: string; actorEmail: string | null; targetEmail?: string | null; detail?: string | null; createdAt: string };

const EVENT_LABELS: Record<string, string> = {
  team_created: "Team created",
  team_renamed: "Team renamed",
  team_ip_allowlist_changed: "Allowed networks changed",
  team_invited: "Member invited",
  team_invite_revoked: "Invite withdrawn",
  team_invite_declined: "Invite declined",
  team_notes_changed: "Notes changed",
  team_accepted: "Invite accepted",
  team_confirmed: "Member confirmed",
  team_role_changed: "Role changed",
  team_removed: "Member removed",
  team_suspended: "Member's access stopped",
  team_restored: "Member's access given back",
  team_trash_emptied: "Trash emptied",
  team_left: "Member left",
  team_rotated: "Team key changed",
  team_reconfirmed: "Member's new keys confirmed",
  team_member_keys_changed: "Member changed their keys",
  team_handover: "Admin handed over to their new signing key",
  team_export_encrypted: "Encrypted export",
  team_export_plain: "Unencrypted export",
  team_deleted: "Team deleted",
};

export const Alert = ({ error }: { error: string | null }) =>
  error ? (
    <p className="form-error" role="alert">
      {error}
    </p>
  ) : null;

/** `/teams/:id/settings`: members for everyone; invites, roles, removal, rename, log and deletion for admins. */
export function TeamSettingsPage() {
  const { id } = useParams();
  const teams = useTeams();
  const team = teams.find((t) => t.id === id);
  if (!team) {
    return (
      <section className="page">
        <h1>Team not found</h1>
        <p>You may have left this team, or it was deleted.</p>
        <Link to="/teams">Back to teams</Link>
      </section>
    );
  }
  // A personal vault has no members or invites: its own settings page.
  if (team.kind === "personal") return <Navigate to={`/vaults/${encodeURIComponent(team.id)}/settings`} replace />;
  return <TeamSettings key={team.id} team={team} />;
}

function TeamSettings({ team }: { team: TeamView }) {
  const account = useAccount()!;
  const { userId, email: myEmail } = useSessionState();
  const navigate = useNavigate();
  const admin = team.role === "admin";
  const [members, setMembers] = useState<Members | null>(null);
  const [mine, setMine] = useState<readonly string[]>([]);
  /** Members whose account key changed: this admin checks them again (`reconfirm`). */
  const [toReconfirm, setToReconfirm] = useState<readonly string[]>([]);
  const [reconfirming, setReconfirming] = useState<{ userId: string; email: string } | null>(null);
  /** After this admin's own key change (a hand-over): members whose devices wait for a check with them again. */
  const [toRecheck, setToRecheck] = useState<readonly string[]>([]);
  const [checkingMember, setCheckingMember] = useState<{ userId: string; email: string } | null>(null);
  /** Members of the signed list the server says left: the key change waits until this admin confirms. */
  const [departures, setDepartures] = useState<readonly { userId: string; email: string }[]>([]);
  /** Members of the signed list the server doesn't show (user ids): they may still have the team key. */
  const [hidden, setHidden] = useState<readonly string[]>([]);
  const [confirming, setConfirming] = useState<{ userId: string; email: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  /** The newest `load`: one that a later one overtook shows nothing more, so rows and warnings are of one answer. */
  const loads = useRef(0);

  const load = useCallback(async () => {
    const mine = ++loads.current;
    const current = () => loads.current === mine;
    let view: Members | null = null;
    try {
      view = await account.members(team.id);
      if (current()) setMembers(view);
    } catch (e) {
      if (current()) setError(describeError(e));
    }
    if (!account.signedRosters || !current()) return;
    // A failure is said, not skipped: a server could fail just one of these requests to keep its warning away.
    const check = async <T,>(find: Promise<T>, show: (found: T) => void) => {
      try {
        const found = await find;
        if (current()) show(found);
      } catch (e) {
        if (current()) setError(describeError(e));
      }
    };
    // The members whose check is with this admin (R38). Shown only; nothing else depends on it.
    await check(account.membersAwaitingMyCheck(team.id), setMine);
    // Empty while signing-key rotation is off.
    await check(account.membersToRecheckAfterHandover(team.id), setToRecheck);
    // About the very answer the rows come from: asked for again, a server could leave a member out of the rows and have
    // them in the answer the warning is made from. Without one, the rows and warnings shown stay as they are.
    if (!view) return;
    await check(account.membersToReconfirm(team.id, view), setToReconfirm);
    await check(account.departuresToConfirm(team.id, view), setDepartures);
    await check(account.hiddenMembers(team.id, view), setHidden);
  }, [account, team.id]);
  // Also after a new error: a key change stopped for a member's check (MEMBER_CHECK_NEEDED) makes them one to check with.
  useEffect(() => {
    void load();
  }, [load, team.keyVersion, team.memberCount, team.lastError?.code, team.lastError?.at]);

  const act = async (fn: () => Promise<void>): Promise<boolean> => {
    if (busy) return false;
    setBusy(true);
    setError(null);
    try {
      await fn();
      return true;
    } catch (e) {
      setError(describeError(e));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const leave = async () => {
    if (!window.confirm(`Leave ${shownName(team)}? Its items are removed from your devices. An admin has to invite you again.`)) return;
    if (await act(() => account.leave(team.id))) navigate("/teams", { replace: true });
  };

  // Signed lists on: the confirmed members of a signed team whose check is with this admin (the one who signed the
  // first list holding them, as their own device works it out) are offered it (R38).
  const canCheck = admin && account.signedRosters && team.trustState === "trusted";
  /** Those of `toReconfirm` whose listed key someone being removed put there. */
  const inDoubt = account.membersInDoubt(team.id);
  const isMe = (m: Members["members"][number]) => (m.userId ? m.userId === userId : m.email === myEmail);
  // A signed team's roles are the ones in the list this device trusts (the server's may differ, design §5.6.2).
  const listed = account.listedRoles(team.id);
  const roleOf = (m: Members["members"][number]) => (m.userId ? listed?.get(m.userId) : undefined) ?? m.role;

  return (
    <section className="page">
      <p>
        <Link to="/teams">‹ Teams</Link>
      </p>
      <h1>{shownName(team)}</h1>
      <p className="lead">
        You are {admin ? "an admin" : "a member"} of this team. {team.memberCount}{" "}
        {team.memberCount === 1 ? "member" : "members"}.
      </p>
      {team.ipRestricted && <IpRestrictedNotice />}
      {team.rotationPending && (
        <p className="notice notice-warn" role="status">
          {admin
            ? "Someone lost access: the team key is being changed. Keep this app open until it is done."
            : "Someone lost access: an admin's app is changing the team key."}
        </p>
      )}
      {team.removedBack.length > 0 && (
        <div className="notice notice-warn" role="alert">
          <p>
            Someone you removed is a member now:{" "}
            {team.removedBack.map((u) => members?.members.find((m) => m.userId === u)?.email ?? u).join(", ")}. If no admin
            invited them again, remove them.
          </p>
          <button type="button" className="btn btn-quiet" disabled={busy} onClick={() => void act(() => account.dismissRemovedBack(team.id))}>
            An admin invited them again
          </button>
        </div>
      )}
      {hidden.length > 0 && (
        <div className="notice notice-danger" role="alert">
          <p>
            The server doesn&apos;t show {hidden.length} {hidden.length === 1 ? "person" : "people"} in this team&apos;s signed member
            list. They may still be able to read the team&apos;s items, even if you removed them. Ask your team who is missing
            below. If they shouldn&apos;t have access, remove them here.
          </p>
          <button
            type="button"
            className="btn danger"
            disabled={busy}
            onClick={() => {
              if (!window.confirm(`Remove everyone the server doesn't show from ${shownName(team)}? The team key is changed without them.`)) return;
              void act(async () => {
                await account.confirmDepartures(team.id, hidden.map((userId) => ({ userId, email: "" })));
                await load();
              });
            }}
          >
            Remove them and change the team key
          </button>
        </div>
      )}
      {departures.length > 0 && (
        <div className="notice notice-warn" role="alert">
          <p>
            <strong>{departures.map((d) => d.email || d.userId).join(", ")}</strong>{" "}
            {departures.length === 1 ? "has" : "have"} left the team, the server says. Only you can take someone out of the
            team's signed member list, so the team key is changed once you confirm. If they didn't leave, don't confirm: ask
            them first.
          </p>
          <button
            type="button"
            className="btn"
            disabled={busy}
            onClick={() =>
              void act(async () => {
                await account.confirmDepartures(team.id, departures);
                await load();
              })
            }
          >
            Confirm removal
          </button>
        </div>
      )}
      {team.lastError &&
        team.lastError.code !== REMOVED_MEMBER_BACK &&
        !(team.lastError.code === DEPARTURE_UNCONFIRMED && departures.length > 0) &&
        (team.lastError.code === TEAM_KEY_UNTRUSTED ? (
          // About the key this device holds (not a rotation): a key it refused, or a warning about another device.
          <p className="notice notice-warn">{team.lastError.message}</p>
        ) : (
          <p className="notice notice-danger">The team key could not be changed: {team.lastError.message}</p>
        ))}
      <Alert error={error} />

      <Block title="Members">
        {canCheck && toRecheck.length > 0 && (
          <div className="notice notice-warn" role="status">
            <p>
              <strong>Members need to check with you again</strong>
            </p>
            <p>
              You changed your account key. Until each of them checks the safety number with you once more, their devices
              keep the team key they hold and take nothing new. Use &ldquo;Check with&rdquo; next to each one.
            </p>
          </div>
        )}
        {!members ? (
          <p className="hint">Loading…</p>
        ) : (
          <ul className="device-list">
            {members.members.map((m) => (
              <li key={m.userId ?? m.email}>
                <div>
                  <strong>{m.email}</strong>
                  {admin && !isMe(m) && m.status === "confirmed" ? null : <span className="hint">{roleLabel(roleOf(m))}</span>}
                  {m.suspended && <span className="hint">Can't open this team any more, but isn't fully removed yet.</span>}
                  {m.status === "accepted" && <span className="hint">Accepted the invite. Waiting to be confirmed.</span>}
                  {m.userId && toReconfirm.includes(m.userId) && (
                    <span className="hint">
                      {inDoubt.includes(m.userId)
                        ? "Someone you are removing, or who has left, changed their key in the member list — check the safety number again. To show their code, they open this team's page in the web app. If it doesn't match, remove them too."
                        : "New account key — check the safety number again"}
                    </span>
                  )}
                  {canCheck && m.userId && toRecheck.includes(m.userId) && <span className="hint">Needs to check with you again</span>}
                </div>
                {admin && !isMe(m) && m.userId && (
                  <div className="actions actions-tight">
                    {m.status === "accepted" ? (
                      <button
                        type="button"
                        className="btn btn-small btn-primary"
                        aria-label={`Confirm ${m.email}`}
                        onClick={() => setConfirming({ userId: m.userId!, email: m.email })}
                      >
                        Confirm
                      </button>
                    ) : m.suspended ? (
                      <button
                        type="button"
                        className="btn btn-small"
                        aria-label={`Give ${m.email} access back`}
                        disabled={busy}
                        onClick={() =>
                          void act(async () => {
                            await account.giveAccessBack(team.id, m.userId!);
                            await load();
                          })
                        }
                      >
                        Give access back
                      </button>
                    ) : (
                      <select
                        aria-label={`Role of ${m.email}`}
                        value={roleOf(m)}
                        disabled={busy}
                        onChange={(e) => {
                          const role = e.target.value === "admin" ? "admin" : "member";
                          void act(async () => {
                            try {
                              await account.setRole(team.id, m.userId!, role);
                            } catch (err) {
                              // An admin of a signed team must be someone checked first (R35): open that check.
                              if (err instanceof VaultError && err.code === CHECK_REQUIRED) setCheckingMember({ userId: m.userId!, email: m.email });
                              throw err;
                            }
                            await load();
                          });
                        }}
                      >
                        <option value="member">Member</option>
                        <option value="admin">Admin</option>
                      </select>
                    )}
                    {canCheck && m.status === "confirmed" && !m.suspended && toReconfirm.includes(m.userId) && (
                      <button
                        type="button"
                        className="btn btn-small"
                        aria-label={`Check again with ${m.email}`}
                        disabled={busy || reconfirming !== null}
                        onClick={() => setReconfirming({ userId: m.userId!, email: m.email })}
                      >
                        Check again
                      </button>
                    )}
                    {canCheck && m.status === "confirmed" && !m.suspended && mine.includes(m.userId) && (
                      <button
                        type="button"
                        className="btn btn-small"
                        aria-label={`Check with ${m.email}`}
                        disabled={busy || checkingMember !== null}
                        onClick={() => setCheckingMember({ userId: m.userId!, email: m.email })}
                      >
                        Check with {m.email}
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn-small btn-quiet danger"
                      aria-label={m.suspended ? `Finish removing ${m.email}` : `Remove ${m.email}`}
                      disabled={busy}
                      onClick={() => {
                        // A key change stops at everyone whose removal isn't finished: those are finished with this one.
                        const along = members.members.filter((x) => x.suspended && x.userId && x.userId !== m.userId);
                        const also = along.length > 0 ? ` This also finishes removing ${along.map((x) => x.email).join(", ")}.` : "";
                        if ((!m.suspended || also) && !window.confirm(`${m.suspended ? "Finish removing" : "Remove"} ${m.email} from ${shownName(team)}?${also}`)) return;
                        void act(async () => {
                          try {
                            await account.remove(team.id, m.userId!, {
                              alongWith: along.map((x) => x.userId!),
                              emails: new Map([m, ...along].map((x) => [x.userId!, x.email])),
                              view: members,
                            });
                          } finally {
                            // Also when it failed: their access may have been stopped.
                            await load();
                          }
                        });
                      }}
                    >
                      {m.suspended ? "Finish removing" : "Remove"}
                    </button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
        <button type="button" className="btn danger" disabled={busy} onClick={leave}>
          Leave team
        </button>
      </Block>

      {checkingMember && (
        <Block title="Safety-number check">
          <AdminMemberCheck
            key={checkingMember.userId}
            account={account}
            teamId={team.id}
            member={checkingMember}
            onClose={() => setCheckingMember(null)}
          />
        </Block>
      )}

      {reconfirming && (
        <Block title="Safety-number check">
          <AdminReconfirmCheck
            key={reconfirming.userId}
            account={account}
            teamId={team.id}
            member={reconfirming}
            onClose={() => {
              setReconfirming(null);
              void load();
            }}
          />
        </Block>
      )}

      {account.signedRosters && account.rotateSignKey && team.trustState === "trusted" && (
        <Block title="Show your safety number">
          <ShowMyCode account={account} teamId={team.id} />
        </Block>
      )}

      {admin && account.signedRosters && team.trustState === "legacy" && (
        <SignFirstListBlock account={account} team={team} members={members} onSigned={load} />
      )}

      {admin && members && (
        <>
          <InvitesBlock account={account} team={team} members={members} onChanged={load} />
          <PasswordsToChange account={account} team={team} pending={members.pendingRemovals ?? []} />
          <RenameBlock account={account} team={team} />
          <IpAllowlistBlock teamId={team.id} />
          <TrashBlock account={account} team={team} />
          <ActivityBlock teamId={team.id} />
          <DeleteTeamBlock account={account} team={team} />
        </>
      )}

      {confirming && (
        <ConfirmMember
          key={confirming.userId}
          account={account}
          teamId={team.id}
          member={confirming}
          onCancel={() => setConfirming(null)}
          onDone={() => {
            setConfirming(null);
            void load();
          }}
        />
      )}
    </section>
  );
}

const BLOCKED_REASON = {
  no_sign_key: "Hasn't updated and unlocked the app yet. Ask them to open it, then try again.",
  key_unsigned: "Their key can't be vouched for; it may have been swapped. Remove them and invite them again.",
} as const;

/** An existing team gets its first signed member list from an admin (design §5.6.2). */
function SignFirstListBlock({
  account,
  team,
  members,
  onSigned,
}: {
  account: VaultAccount;
  team: TeamView;
  members: Members | null;
  onSigned: () => Promise<void>;
}) {
  const [draft, setDraft] = useState<FirstListDraft | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    account.firstListDraft(team.id).then(
      (d) => live && setDraft(d),
      (e: unknown) => live && setError(describeError(e)),
    );
    return () => {
      live = false;
    };
  }, [account, team.id, team.keyVersion, team.memberCount]);
  const emailOf = (userId: string) => members?.members.find((m) => m.userId === userId)?.email;
  const sign = async () => {
    if (busy || !draft) return;
    setBusy(true);
    setError(null);
    try {
      // The draft shown is the one signed: if the team changed since, it is refused and shown again (R36).
      await account.signFirstList(team.id, draft);
      await onSigned();
    } catch (e) {
      setError(describeError(e));
      // Show what would be signed now (the list may have changed).
      account.firstListDraft(team.id).then(setDraft, () => undefined);
    } finally {
      setBusy(false);
    }
  };
  const listId = useId();
  return (
    <Block title="Sign this team's member list">
      <p>
        Sign the list of who is in this team and their roles, so every device can tell a genuine member list from one the
        server made up. Afterwards each member checks a number with you once.
      </p>
      {draft && draft.listed.length > 0 && (
        <>
          <p className="hint" id={listId}>
            Members on the signed list
          </p>
          <ul className="device-list" aria-labelledby={listId}>
            {draft.listed.map((m) => (
              <li key={m.userId}>
                <div>
                  <strong>{m.email || emailOf(m.userId) || "A member"}</strong>
                  <span className="hint">{roleLabel(m.role)}</span>
                  {m.adminOnServer && <span className="hint">Admin on the server — check with them, then make them admin.</span>}
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
      {draft && draft.blocked.length > 0 && (
        <>
          <p className="notice notice-warn">These members stop you from signing yet:</p>
          <ul className="device-list">
            {draft.blocked.map((b) => (
              <li key={b.userId}>
                <div>
                  <strong>{b.email || emailOf(b.userId) || "A member"}</strong>
                  <span className="hint">{BLOCKED_REASON[b.reason]}</span>
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
      <Alert error={error} />
      <button type="button" className="btn btn-primary" disabled={busy || !draft || draft.blocked.length > 0} onClick={() => void sign()}>
        {busy ? "Signing…" : "Sign member list"}
      </button>
    </Block>
  );
}

/** Renames a team, or a personal vault (`vault`). */
export function RenameBlock({ account, team, vault = false }: { account: VaultAccount; team: TeamView; vault?: boolean }) {
  const id = useId();
  const [name, setName] = useState(team.name);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      await account.rename(team.id, name.trim());
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Block title={vault ? "Vault name" : "Team name"}>
      <form onSubmit={submit} noValidate>
        <div className="field">
          <label htmlFor={`${id}-name`}>Name</label>
          <input id={`${id}-name`} value={name} maxLength={200} onChange={(e) => setName(e.target.value)} />
          <p className="hint">Encrypted: the server never sees it.</p>
        </div>
        <Alert error={error} />
        <button type="submit" className="btn" disabled={busy || !name.trim() || name.trim() === team.name}>
          Rename
        </button>
      </form>
    </Block>
  );
}

/** Shown wherever a team is used from outside its IP allowlist (the server refuses it there). */
function IpRestrictedNotice() {
  return (
    <p className="notice notice-warn" role="status">
      This team can only be used from approved networks. You're not on one right now.
    </p>
  );
}

/** The networks the team may be used from (admins, who are held to it too). Empty: any network. */
function IpAllowlistBlock({ teamId }: { teamId: string }) {
  const session = useSession();
  const account = useAccount();
  const id = useId();
  const [text, setText] = useState("");
  const [yourIp, setYourIp] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // The list as last read from the server: a save over another admin's newer one is refused (409).
  // Nothing is typed or saved before that: it would replace a list the admin never saw (security review 2026-12-23).
  const [loaded, setLoaded] = useState<string[] | null>(null);
  const [tries, setTries] = useState(0);
  const show = (r: { entries: string[]; yourIp: string | null }) => {
    setText(r.entries.join("\n"));
    setYourIp(r.yourIp);
    setLoaded(r.entries);
  };
  useEffect(() => {
    let live = true;
    session.api.teamIpAllowlist(teamId).then(
      (r) => live && show(r),
      (e: unknown) => live && setError(describeError(e)),
    );
    return () => {
      live = false;
    };
  }, [session, teamId, tries]);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || !loaded) return;
    setBusy(true);
    setError(null);
    const entries = text.split("\n").map((l) => l.trim()).filter(Boolean);
    try {
      show(await session.api.setTeamIpAllowlist(teamId, { entries, previous: loaded }, account?.signTeamChange));
    } catch (err) {
      // The answer names the line that is wrong: the user's own words, without the comment.
      setError(describeError(err, entries.flatMap((l) => [l, l.split("#")[0]!.trim(), l.split("#")[0]!.trim().toLowerCase()])));
      // Another admin saved first: show their list, so the next save is a decision about it.
      if (err instanceof ApiError && err.code === "conflict") {
        const now = await session.api.teamIpAllowlist(teamId).catch(() => null);
        if (now) show(now);
      }
    } finally {
      setBusy(false);
    }
  };
  return (
    <Block title="Allowed networks">
      <form onSubmit={submit} noValidate>
        <div className="field">
          <label htmlFor={`${id}-ips`}>IP addresses, ranges and host names, one per line</label>
          <textarea id={`${id}-ips`} rows={4} value={text} disabled={!loaded} spellCheck={false} onChange={(e) => setText(e.target.value)} />
          <p className="hint">
            Leave empty to allow any network. Your current IP: {yourIp ?? "unknown"}
          </p>
          <p className="hint">
            Add a comment after #, for example 203.0.113.10 # Office. Comments aren&apos;t encrypted: whoever runs the server
            can read them.
          </p>
          <p className="hint">
            A host name allows the addresses it points to, checked about once a minute. Only use one your organization
            controls: whoever manages its DNS decides who gets in.
          </p>
          <p className="hint">
            Admins are held to this list too, and nobody in the team can change it from outside it. Add both your IPv4 and
            IPv6 address or range if your network has both, and avoid relying on an address that changes (most home
            connections). If every admin is locked out, the server's operator has to clear the list.
          </p>
        </div>
        <Alert error={error} />
        {!loaded && error && (
          <button
            type="button"
            className="btn"
            onClick={() => {
              setError(null);
              setTries((n) => n + 1);
            }}
          >
            Try again
          </button>
        )}
        <button type="submit" className="btn" disabled={busy || !loaded}>
          Save
        </button>
      </form>
    </Block>
  );
}

/** Deletes the team's trash for good (admins): until then every member can still read what is in it. */
function TrashBlock({ account, team }: { account: VaultAccount; team: TeamView }) {
  const view = useVaultView(team.id);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const count = view?.items.filter((i) => i.deletedAt !== null).length ?? 0;
  const items = count === 1 ? "1 item" : `${count} items`;
  const [withClosed, setWithClosed] = useState(false);
  const closed = account.undecryptable(team.id);
  const some = (n: number, what: string) => (n === 0 ? [] : [`${n} ${what}${n === 1 ? "" : "s"}`]);
  const those = [...some(closed.itemIds.length, "item"), ...some(closed.folderIds.length, "folder")].join(" and ");
  const empty = async () => {
    if (busy || !window.confirm(`Delete everything in the trash of ${shownName(team)} (${items}) for good? This can't be undone.`)) return;
    setBusy(true);
    setError(null);
    try {
      await account.emptyTrash(team.id);
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Block title="Trash">
      <p className="hint">
        {count === 0 ? "The trash is empty." : `${items} in the trash. Members can still open and restore them until they are deleted for good.`}
      </p>
      {those !== "" && (
        <div className="field">
          <label className="check">
            <input type="checkbox" checked={withClosed} onChange={(e) => setWithClosed(e.target.checked)} /> Also delete {those} that can&apos;t be opened
          </label>
          <p className="hint">
            The team&apos;s key doesn&apos;t open {those.startsWith("1 ") && !those.includes(" and ") ? "it" : "them"}: damaged, or put there by someone who had a member&apos;s session but not the key. They count towards the team&apos;s
            limits. They can also be the team&apos;s own items that were overwritten, and a member&apos;s device may still have the good copies: let everyone
            open the team and sync first. This can&apos;t be undone.
          </p>
        </div>
      )}
      {those !== "" && withClosed ? (
        <ReauthForm
          label="Delete for good"
          busyLabel="Deleting…"
          action={async (auth) => {
            await account.emptyTrash(team.id, auth, closed);
            setWithClosed(false);
          }}
        >
          <p className="hint">{count === 0 ? `This deletes ${those} for good.` : `This deletes everything in the trash (${items}) and ${those} that can't be opened for good.`}</p>
        </ReauthForm>
      ) : (
        <>
          <Alert error={error} />
          <button type="button" className="btn danger" disabled={busy || count === 0} onClick={() => void empty()}>
            {busy ? "Emptying…" : "Empty trash"}
          </button>
        </>
      )}
    </Block>
  );
}

function ActivityBlock({ teamId }: { teamId: string }) {
  const session = useSession();
  const [events, setEvents] = useState<AuditEvent[] | null>(null);
  const [more, setMore] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    session.api.teamAudit(teamId).then(
      (r) => {
        if (!live) return;
        setEvents(r.events);
        setMore(r.more === true);
      },
      (e: unknown) => live && setError(describeError(e)),
    );
    return () => {
      live = false;
    };
  }, [session, teamId]);
  const last = events?.at(-1)?.id;
  const older = async () => {
    if (busy || !last) return;
    setBusy(true);
    setError(null);
    try {
      const r = await session.api.teamAudit(teamId, last);
      setEvents((cur) => [...(cur ?? []), ...r.events]);
      setMore(r.more === true);
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Block title="Activity">
      <Alert error={error} />
      {events && events.length === 0 && <p className="hint">Nothing yet.</p>}
      {events && events.length > 0 && (
        <ul className="device-list">
          {events.map((e, i) => (
            <li key={`${e.createdAt}-${i}`}>
              <div>
                <strong>
                  {EVENT_LABELS[e.event] ?? e.event}
                  {(e.targetEmail || e.detail) && `: ${[e.targetEmail, e.detail].filter(Boolean).join(", ")}`}
                </strong>
                <span className="hint">
                  {e.actorEmail ?? (e.event === "team_invite_dropped" ? "Automatically" : "A deleted account")}, {new Date(e.createdAt).toLocaleString()}
                </span>
              </div>
            </li>
          ))}
        </ul>
      )}
      {more && last && (
        <button type="button" className="btn btn-quiet" disabled={busy} onClick={() => void older()}>
          Show older
        </button>
      )}
    </Block>
  );
}

/** Deletes a team, or a personal vault (`vault`), after the master password (and TOTP code when needed). */
export function DeleteTeamBlock({ account, team, vault = false }: { account: VaultAccount; team: TeamView; vault?: boolean }) {
  const session = useSession();
  const navigate = useNavigate();
  const id = useId();
  const [pw, setPw] = useState("");
  const [code, setCode] = useState("");
  const [needCode, setNeedCode] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!pw || busy) return;
    setBusy(true);
    setError(null);
    try {
      // Checked on this device first; only the derived auth key goes to the server.
      const { authKey, accountKey } = await session.confirmPassword(pw);
      accountKey.fill(0);
      await account.deleteTeam(team.id, authKey, needCode ? code.trim() : undefined);
      navigate(vault ? "/vault" : "/teams", { replace: true });
    } catch (err) {
      if (err instanceof ApiError && err.code === "totp_required") setNeedCode(true);
      setError(describeError(err));
      setBusy(false);
    }
  };
  return (
    <Block title={vault ? "Delete vault" : "Delete team"}>
      <p className="notice notice-danger">
        {vault
          ? `This deletes ${shownName(team)} and every item in it. It can't be undone.`
          : `This deletes ${shownName(team)} and every item in it for all its members. It can't be undone.`}
      </p>
      <form onSubmit={submit} noValidate>
        <MasterPasswordField value={pw} onChange={setPw} hint="Enter your master password to confirm it's you." />
        {needCode && (
          <div className="field">
            <label htmlFor={`${id}-code`}>Code from your authenticator app</label>
            <input
              id={`${id}-code`}
              className="mono code-input"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={10}
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/\s/g, ""))}
            />
          </div>
        )}
        <Alert error={error} />
        <button type="submit" className="btn btn-danger" disabled={busy || !pw || (needCode && !code)}>
          {busy ? "Deleting…" : vault ? "Delete vault" : "Delete team"}
        </button>
      </form>
    </Block>
  );
}
