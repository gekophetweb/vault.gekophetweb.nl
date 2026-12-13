import { useState } from "react";
import { AuthShell } from "./AuthShell";

/** Saves the recovery key as a text file. */
export function downloadRecoveryKey(key: string, email: string) {
  const text =
    `Vault recovery key for ${email}\n\n${key}\n\n` +
    "Keep this somewhere safe and offline. With it you can reset your master password.\n" +
    "Anyone who has it and access to your email can take over your vault.\n";
  const url = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = "vault-recovery-key.txt";
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** The recovery key, a download button, and an "I saved it" box that `onDone` waits for. */
export function RecoveryKeyBox({ recoveryKey, email, onDone, doneLabel = "Continue" }: { recoveryKey: string; email: string; onDone: () => void; doneLabel?: string }) {
  const [saved, setSaved] = useState(false);
  return (
    <>
      <code className="recovery-key" data-testid="recovery-key">
        {recoveryKey}
      </code>
      <div className="actions">
        <button type="button" className="btn" onClick={() => downloadRecoveryKey(recoveryKey, email)}>
          Download as text
        </button>
      </div>
      <label className="check check-strong">
        <input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} />I saved my recovery key
        somewhere safe
      </label>
      <button type="button" className="btn btn-primary btn-wide" disabled={!saved} onClick={() => saved && onDone()}>
        {doneLabel}
      </button>
    </>
  );
}

/** A full-page step showing a (new) recovery key, as after sign-up or a recovery. */
export function RecoveryKeyStep({
  recoveryKey,
  email,
  onDone,
  title = "Save your recovery key",
  lead = "If you forget your master password, this key is the only way back into your vault. We can't reset it for you.",
}: {
  recoveryKey: string;
  email: string;
  onDone: () => void;
  title?: string;
  lead?: string;
}) {
  return (
    <AuthShell title={title} lead={lead}>
      <RecoveryKeyBox recoveryKey={recoveryKey} email={email} onDone={onDone} />
    </AuthShell>
  );
}
