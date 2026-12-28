import { useState } from "react";
import { send } from "../../../src/messages";

/**
 * This browser waits for another of the user's devices to confirm what it sees of the account (fresh-device rollback
 * design): its teams stay closed until then. "I have no other device" warns first, then vouches for this browser.
 */
export function DeviceVouchNotice({ onStateChanged }: { onStateChanged?: () => void }) {
  const [warning, setWarning] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const vouch = async () => {
    setBusy(true);
    setError(null);
    try {
      await send({ type: "vouchDevice" });
      setWarning(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
      onStateChanged?.();
    }
  };
  return (
    <section className="teams-confirm" aria-labelledby="device-vouch-h">
      <h2 id="device-vouch-h" className="section-title">
        Confirm this browser
      </h2>
      <p className="hint">
        Your teams stay closed here until another of your devices confirms this browser. Open the vault in the web app
        or on your phone where you&apos;re already signed in. The app there has to be up to date.
      </p>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      {!warning ? (
        <button type="button" className="btn btn-small" onClick={() => setWarning(true)}>
          I have no other device
        </button>
      ) : (
        <div role="alertdialog" aria-labelledby="device-vouch-warning">
          <p id="device-vouch-warning" className="hint">
            Only continue if you aren&apos;t signed in anywhere else. Without another device, this browser can&apos;t tell
            whether the server shows it your teams as they are now, or as they were before, for example before someone
            was removed.
          </p>
          <button type="button" className="btn btn-small" disabled={busy} onClick={() => void vouch()}>
            I have no other device, open my teams
          </button>{" "}
          <button type="button" className="btn btn-small" disabled={busy} onClick={() => setWarning(false)}>
            Cancel
          </button>
        </div>
      )}
    </section>
  );
}
