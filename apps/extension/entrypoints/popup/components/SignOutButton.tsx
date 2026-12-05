import { useState } from "react";
import { send } from "../../../src/messages";
import { describeError } from "../errors";

type Phase = { kind: "idle" } | { kind: "busy" } | { kind: "ask"; pending: number } | { kind: "error"; text: string };

/**
 * Signs out, but first asks when changes have not synced yet: signing out removes this browser's
 * copy together with its waiting writes. The question is drawn inside the popup: window.confirm is
 * not dependable in a Firefox toolbar popup (the panel can close when the dialog takes focus).
 */
export function SignOutButton({ className }: { className: string }) {
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });

  const signOut = async () => {
    setPhase({ kind: "busy" });
    try {
      await send({ type: "signOut" });
      setPhase({ kind: "idle" });
    } catch (err) {
      setPhase({ kind: "error", text: describeError(err) });
    }
  };

  const start = async () => {
    if (phase.kind === "busy") return;
    setPhase({ kind: "busy" });
    try {
      const pending = await send<number>({ type: "pendingCount" });
      if (typeof pending === "number" && pending > 0) setPhase({ kind: "ask", pending });
      else await signOut();
    } catch (err) {
      setPhase({ kind: "error", text: describeError(err) });
    }
  };

  if (phase.kind === "ask") {
    const what = phase.pending === 1 ? "1 change has" : `${phase.pending} changes have`;
    return (
      <div className="confirm-ask" role="alertdialog" aria-label="Sign out with unsynced changes?">
        <p>{what} not synced yet and will be lost if you sign out. Sign out anyway?</p>
        <button type="button" className="btn btn-small btn-danger" onClick={() => void signOut()}>
          Sign out anyway
        </button>
        <button type="button" className="btn btn-small" autoFocus onClick={() => setPhase({ kind: "idle" })}>
          Cancel
        </button>
      </div>
    );
  }

  return (
    <>
      <button type="button" className={className} disabled={phase.kind === "busy"} onClick={() => void start()}>
        Sign out
      </button>
      {phase.kind === "error" && (
        <p className="form-error" role="alert">
          Could not sign out: {phase.text}
        </p>
      )}
    </>
  );
}
