import { useEffect, useState } from "react";
import type { VaultAccount } from "@vault/vault-client";
import { describeError } from "../errors";

/** Re-renders on every account change; true while this device waits to be confirmed by another one. */
export function useDeviceUnvouched(account: VaultAccount | null): boolean {
  const [unvouched, setUnvouched] = useState(() => account?.deviceUnvouched() ?? false);
  useEffect(() => {
    if (!account) return;
    setUnvouched(account.deviceUnvouched());
    return account.subscribe(() => setUnvouched(account.deviceUnvouched()));
  }, [account]);
  return unvouched;
}

/**
 * A new device waits until another of the user's devices confirms what it sees of the account (fresh-device rollback
 * design): until then its teams stay closed. "I have no other device" warns first, then vouches for this device.
 */
export function DeviceVouchBanner({ account }: { account: VaultAccount }) {
  const unvouched = useDeviceUnvouched(account);
  const [warning, setWarning] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!unvouched) return null;

  const vouch = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await account.vouchThisDevice();
      setWarning(false);
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="settings-block" aria-labelledby="device-vouch-title">
      <h2 id="device-vouch-title">Confirm this device</h2>
      <p className="notice notice-warn" role="status">
        Your teams stay closed on this device until another of your devices confirms it. Open the vault on a phone,
        browser or extension where you&apos;re already signed in; this device opens your teams after its next sync.
        The app there has to be up to date.
      </p>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      {!warning ? (
        <div className="actions actions-tight">
          <button type="button" className="btn btn-small" onClick={() => setWarning(true)}>
            I have no other device
          </button>
        </div>
      ) : (
        <div role="alertdialog" aria-labelledby="device-vouch-warning">
          <p id="device-vouch-warning" className="notice notice-danger">
            Only continue if you aren&apos;t signed in anywhere else. Without another device, this one can&apos;t tell
            whether the server shows it your teams as they are now, or as they were before, for example before someone
            was removed. If you have another device, open the vault there instead.
          </p>
          <div className="actions actions-tight">
            <button type="button" className="btn btn-small btn-danger" disabled={busy} onClick={() => void vouch()}>
              I have no other device, open my teams
            </button>
            <button type="button" className="btn btn-small btn-quiet" disabled={busy} onClick={() => setWarning(false)}>
              Cancel
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
