import { useEffect, useId, useState } from "react";
import type { AdminCheckWarning, CheckSession, VaultAccount } from "@vault/vault-client";
import { describeError } from "../errors";
import { SafetyCheck } from "./SafetyCheck";

/** `trusting`: passing makes the other person the admin this account trusts; `warning`: they weren't before. */
type Loaded = {
  session: CheckSession;
  name: string;
  trusting?: boolean;
  warning?: AdminCheckWarning | null;
  /** Run once the check passed (a re-confirm sends its list then); the panel is done only when it went through. */
  commit?: () => Promise<void>;
};

const WARNINGS: Record<AdminCheckWarning, string> = {
  admin_unconfirmed:
    "is the admin you checked with before, but this device can't confirm they are still an admin: they may have been removed. Only go on if another admin told you they still are one.",
  not_admin_before: "wasn't an admin of this team the last time this device checked its member list. Only go on if another admin told you they are one now.",
  never_opened:
    "already did this check with you, but the team never opened after it. The server may have kept something back: once the team opens, compare a recent change with them before you save anything in it.",
  other_admin: "isn't the admin you checked with before. Only go on if you know they are an admin of this team.",
};

/** Runs `start` once, shows the check it returns, and a Done button after it passed. */
function CheckPanel({
  start,
  onClose,
}: {
  start: () => Promise<Loaded>;
  onClose: () => void;
}) {
  const id = useId();
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [passed, setPassed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    start().then(
      (l) => live && setLoaded(l),
      (e: unknown) => live && setError(describeError(e)),
    );
    return () => {
      live = false;
    };
    // `start` is a new closure each render; the check starts once per mount.
  }, []);
  return (
    <div className="panel" aria-labelledby={`${id}-title`} role="group">
      {loaded && <h3 id={`${id}-title`}>Check with {loaded.name}</h3>}
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      {!loaded && !error && <p className="hint">Starting the check…</p>}
      {loaded?.warning && (
        <p className="notice notice-warn" role="alert">
          {loaded.name} {WARNINGS[loaded.warning]}
        </p>
      )}
      {loaded?.trusting && (
        <p>When the number matches, {loaded.name} becomes the admin you trust to say who is in this team.</p>
      )}
      {loaded && (
        <SafetyCheck
          session={loaded.session}
          otherName={loaded.name}
          onPassed={() => {
            if (!loaded.commit) return setPassed(true);
            loaded.commit().then(
              () => setPassed(true),
              (e: unknown) => setError(describeError(e)),
            );
          }}
        />
      )}
      <div className="actions">
        {passed ? (
          <button type="button" className="btn btn-primary" onClick={onClose}>
            Done
          </button>
        ) : (
          <button type="button" className="btn btn-quiet" onClick={onClose}>
            Cancel
          </button>
        )}
      </div>
    </div>
  );
}

/**
 * A member's check with the admin who confirms them, or who signed their team's list (`checkWithAdmin`).
 * The admin's email may be unknown to a plain member: then it is "an admin of <team name>".
 */
export function MemberCheck({
  account,
  teamId,
  teamName,
  onClose,
}: {
  account: VaultAccount;
  teamId: string;
  teamName?: string;
  onClose: () => void;
}) {
  return (
    <CheckPanel
      onClose={onClose}
      start={async () => {
        const s = await account.checkWithAdmin(teamId);
        return { session: s, name: s.admin.email || `an admin of ${teamName ?? "the team"}`, trusting: true, warning: s.warning };
      }}
    />
  );
}

/**
 * The member's side of a re-confirm after their account key changed (`showCodeForReconfirm`): they read out their code
 * to the admin, who runs "Check again" on their device; nothing is kept here, the admin's device adds the new key.
 */
export function MemberReconfirmCheck({
  account,
  teamId,
  admin,
  onClose,
}: {
  account: VaultAccount;
  teamId: string;
  admin: { userId: string; email: string };
  onClose: () => void;
}) {
  return (
    <CheckPanel
      onClose={onClose}
      start={async () => {
        const s = await account.showCodeForReconfirm(teamId, admin.userId);
        return { session: s, name: s.admin.email || admin.email || "an admin" };
      }}
    />
  );
}

/**
 * For a member an admin asks to check the safety number again while nothing waits on the member's side: someone being removed
 * had changed their key in the list (`VaultAccount.membersInDoubt`). Shows their code to the admin they pick.
 */
export function ShowMyCode({ account, teamId }: { account: VaultAccount; teamId: string }) {
  const [admins, setAdmins] = useState<{ userId: string; email: string }[] | null>(null);
  const [admin, setAdmin] = useState<{ userId: string; email: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  if (admin) {
    return (
      <MemberReconfirmCheck
        account={account}
        teamId={teamId}
        admin={admin}
        onClose={() => {
          setAdmin(null);
          setAdmins(null);
        }}
      />
    );
  }
  return (
    <>
      <p className="hint">Only needed when an admin of this team asks you to check the safety number with them again.</p>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      {admins?.length === 0 && <p className="hint">This team has no other admin.</p>}
      <div className="actions">
        {admins && admins.length > 0 ? (
          admins.map((a) => (
            <button key={a.userId} type="button" className="btn" onClick={() => setAdmin(a)}>
              Show my code to {a.email || "an admin"}
            </button>
          ))
        ) : (
          <button
            type="button"
            className="btn"
            onClick={() => {
              setError(null);
              account.reconfirmAdmins(teamId).then(setAdmins, (e: unknown) => setError(describeError(e)));
            }}
          >
            An admin asked me to check
          </button>
        )}
      </div>
    </>
  );
}

/** An admin's check with a member already confirmed (`checkMember`). */
export function AdminMemberCheck({
  account,
  teamId,
  member,
  onClose,
}: {
  account: VaultAccount;
  teamId: string;
  member: { userId: string; email: string };
  onClose: () => void;
}) {
  return (
    <CheckPanel
      onClose={onClose}
      start={async () => ({ session: await account.checkMember(teamId, member.userId), name: member.email })}
    />
  );
}

/** An admin's second check with a member whose account key changed (`reconfirm`): once it passed, their new key goes into the team's list. */
export function AdminReconfirmCheck({
  account,
  teamId,
  member,
  onClose,
}: {
  account: VaultAccount;
  teamId: string;
  member: { userId: string; email: string };
  onClose: () => void;
}) {
  return (
    <CheckPanel
      onClose={onClose}
      start={async () => {
        const s = await account.reconfirm(teamId, member.userId);
        return { session: s, name: member.email, commit: () => s.commit() };
      }}
    />
  );
}
