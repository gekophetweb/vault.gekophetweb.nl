import { useEffect, useState, type FormEvent } from "react";
import { useNavigate } from "react-router-dom";
import { VaultError } from "@vault/core";
import { USER_KEYS_CHANGED, VaultLockedError } from "@vault/vault-client";
import { AuthShell, FormError } from "../components/AuthShell";
import { RegionLine } from "../components/RegionPicker";
import { SecretInput } from "../components/SecretInput";
import { describeError } from "../errors";
import { useSession, useSessionState } from "../session-context";
import { confirmLogout } from "./shared";

/** Offline unlock with the cached KDF params; also where auto-lock lands. */
export function UnlockPage() {
  const session = useSession();
  const { email, userId } = useSessionState();
  const navigate = useNavigate();
  const [pw, setPw] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(0);

  useEffect(() => {
    if (!userId) return;
    void session.pendingCount().then(setPending, () => {});
  }, [session, userId]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await session.unlock(pw);
      setPw("");
      navigate("/vault", { replace: true });
    } catch (err) {
      // A lock that landed while unlocking wins: stay here, nothing went wrong.
      if (err instanceof VaultLockedError) return;
      // The keys changed on another device: the session signed out; the login page says why.
      if (err instanceof VaultError && err.code === USER_KEYS_CHANGED) {
        navigate("/login", { replace: true });
        return;
      }
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <AuthShell title="Unlock your vault" lead={email ? `Signed in as ${email}.` : undefined}>
      <RegionLine />
      {pending > 0 && (
        <p className="notice" role="status">
          {pending === 1 ? "1 change is" : `${pending} changes are`} waiting to sync.
        </p>
      )}
      <form onSubmit={submit} noValidate>
        <div className="field">
          <label htmlFor="unlock-pw">Master password</label>
          <SecretInput id="unlock-pw" value={pw} onChange={setPw} autoComplete="current-password" autoFocus />
        </div>
        <FormError error={error} />
        <button type="submit" className="btn btn-primary btn-wide" disabled={busy || !pw}>
          {busy ? "Unlocking…" : "Unlock"}
        </button>
      </form>
      <p className="alt">
        <button
          type="button"
          className="link"
          onClick={async () => {
            if (await session.logout(confirmLogout)) navigate("/login", { replace: true });
          }}
        >
          Sign out
        </button>
      </p>
    </AuthShell>
  );
}
