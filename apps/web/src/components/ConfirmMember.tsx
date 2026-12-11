import { useEffect, useId, useState } from "react";
import type { VaultAccount } from "@vault/vault-client";
import { describeError } from "../errors";
import { SafetyCheck } from "./SafetyCheck";

type Pending = Awaited<ReturnType<VaultAccount["confirm"]>>;

/**
 * Confirming a member who accepted an invite: shows the fingerprint of the public key the server
 * gave for them, to compare with what they see on their own device, then seals the team key to it.
 */
export function ConfirmMember({
  account,
  teamId,
  member,
  onDone,
  onCancel,
}: {
  account: VaultAccount;
  teamId: string;
  member: { userId: string; email: string };
  onDone: () => void;
  onCancel: () => void;
}) {
  const id = useId();
  const [pending, setPending] = useState<Pending | null>(null);
  const [busy, setBusy] = useState(false);
  const [passed, setPassed] = useState(false);
  const signed = account.signedRosters;
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    account.confirm(teamId, member.userId).then(
      (p) => live && setPending(p),
      (e: unknown) => live && setError(describeError(e)),
    );
    return () => {
      live = false;
    };
  }, [account, teamId, member.userId]);

  const confirm = async () => {
    if (!pending || busy || (signed && !passed)) return;
    setBusy(true);
    setError(null);
    try {
      await pending.commit();
      onDone();
    } catch (e) {
      setError(describeError(e));
      setBusy(false);
    }
  };

  return (
    <div className="panel" role="dialog" aria-modal="true" aria-labelledby={`${id}-title`}>
      <div className="panel-head">
        <h2 id={`${id}-title`}>Confirm {member.email}</h2>
      </div>
      {signed ? (
        pending && <SafetyCheck session={pending} otherName={member.email} admin onPassed={() => setPassed(true)} />
      ) : (
        <>
          <p>
            Compare this code with the one {member.email} sees under Settings → Security. If they match, nobody can read the
            team&apos;s items in their place.
          </p>
          <p>
            <code className="mono fingerprint">{pending?.fingerprint ?? "…"}</code>
          </p>
          <p className="hint">Ask them over a call or in person, not in the channel the invite went through.</p>
        </>
      )}
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      <div className="actions">
        <button type="button" className="btn btn-primary" disabled={!pending || busy || (signed && !passed)} onClick={confirm}>
          {busy ? "Confirming…" : signed ? "Confirm" : "They match, confirm"}
        </button>
        <button type="button" className="btn btn-quiet" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}
