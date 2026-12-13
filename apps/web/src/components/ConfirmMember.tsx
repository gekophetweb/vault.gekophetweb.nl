import { useEffect, useId, useMemo, useState } from "react";
import type { VaultAccount } from "@vault/vault-client";
import { describeError } from "../errors";
import { SafetyCheck } from "./SafetyCheck";

type Pending = Awaited<ReturnType<VaultAccount["confirm"]>>;

/** How many of the fingerprint's 8 groups the admin types (release A): 64 bits, picked at random each time. */
export const FINGERPRINT_ASK = 4;

/** `count` distinct group indexes out of `of`, ascending, picked with `crypto.getRandomValues`. */
function pickGroups(count: number, of: number): number[] {
  const all = Array.from({ length: of }, (_, i) => i);
  const r = new Uint32Array(of);
  globalThis.crypto.getRandomValues(r);
  for (let i = of - 1; i > 0; i--) {
    const j = r[i]! % (i + 1);
    [all[i], all[j]] = [all[j]!, all[i]!];
  }
  return all.slice(0, count).sort((a, b) => a - b);
}

const norm = (s: string) => s.replace(/\s/g, "").toLowerCase();

/**
 * Confirming a member who accepted an invite, then sealing the team key to the public key the server gave for
 * them. With signed lists on, the safety-number check (`SafetyCheck`). Without (release A), the admin types a few
 * groups of the key fingerprint that the member reads out from their own device: this screen never shows the
 * fingerprint, so the groups can't be copied from it, and Confirm stays off until they match.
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
  const ask = useMemo(() => pickGroups(FINGERPRINT_ASK, 8), []);
  const [typed, setTyped] = useState<string[]>(() => ask.map(() => ""));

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

  const groups = pending?.fingerprint.split(" ") ?? [];
  const filled = typed.every((t) => norm(t).length === 4);
  const fingerprintMatches = groups.length === 8 && ask.every((g, i) => norm(typed[i] ?? "") === groups[g]);
  const ok = signed ? passed : fingerprintMatches;

  const confirm = async () => {
    if (!pending || busy || !ok) return;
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
            Ask {member.email} to read you these groups of their key fingerprint, under Settings → Security, and type
            them. If they match, nobody can read the team&apos;s items in their place.
          </p>
          {ask.map((g, i) => (
            <div className="field" key={g}>
              <label htmlFor={`${id}-fp-${g}`}>Group {g + 1}</label>
              <input
                id={`${id}-fp-${g}`}
                className="mono"
                autoComplete="off"
                spellCheck={false}
                maxLength={9}
                value={typed[i] ?? ""}
                onChange={(e) => setTyped((t) => t.map((v, j) => (j === i ? e.target.value : v)))}
              />
            </div>
          ))}
          {filled && pending && !fingerprintMatches && (
            <p className="form-error" role="alert">
              Those groups don&apos;t match. Check them again; if they still differ, don&apos;t confirm: remove them and
              invite them again.
            </p>
          )}
          <p className="hint">Ask them over a call or in person, not in the channel the invite went through.</p>
        </>
      )}
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      <div className="actions">
        <button type="button" className="btn btn-primary" disabled={!pending || busy || !ok} onClick={confirm}>
          {busy ? "Confirming…" : "Confirm"}
        </button>
        <button type="button" className="btn btn-quiet" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}
