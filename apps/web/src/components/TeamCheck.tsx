import { useEffect, useId, useState } from "react";
import type { CheckSession, VaultAccount } from "@vault/vault-client";
import { describeError } from "../errors";
import { SafetyCheck } from "./SafetyCheck";

type Loaded = { session: CheckSession; name: string };

/** Runs `start` once, shows the check it returns, and a Done button after it passed. */
function CheckPanel({
  start,
  onClose,
}: {
  start: () => Promise<{ session: CheckSession; name: string }>;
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
      {loaded && <SafetyCheck session={loaded.session} otherName={loaded.name} onPassed={() => setPassed(true)} />}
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
        return { session: s, name: s.admin.email || `an admin of ${teamName ?? "the team"}` };
      }}
    />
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
