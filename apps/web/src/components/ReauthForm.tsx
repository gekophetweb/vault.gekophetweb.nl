import { useId, useState, type FormEvent, type ReactNode } from "react";
import { ApiError } from "@vault/api-client";
import { describeError } from "../errors";
import { useSession } from "../session-context";
import { MasterPasswordField } from "./MasterPasswordField";

/**
 * Asks for the master password (and the two-factor code, once the server wants one) before `action`. The password is
 * checked on this device first; the server gets the key made from it.
 */
export function ReauthForm({
  label,
  busyLabel = "Working…",
  action,
  onCancel,
  children,
}: {
  label: string;
  busyLabel?: string;
  /** `accountKey` is wiped once it is done. */
  action: (auth: { authKey: string; totpCode?: string }, accountKey: Uint8Array) => Promise<void>;
  onCancel?: () => void;
  children?: ReactNode;
}) {
  const session = useSession();
  const id = useId();
  const [pw, setPw] = useState("");
  const [code, setCode] = useState("");
  const [needCode, setNeedCode] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ok = pw !== "" && (!needCode || code !== "") && !busy;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!ok) return;
    setBusy(true);
    setError(null);
    try {
      const { authKey, accountKey } = await session.confirmPassword(pw);
      try {
        await action({ authKey, ...(needCode ? { totpCode: code } : {}) }, accountKey);
      } finally {
        accountKey.fill(0);
      }
      setPw("");
      setCode("");
    } catch (err) {
      if (err instanceof ApiError && err.code === "totp_required") setNeedCode(true);
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit} noValidate>
      {children}
      <MasterPasswordField value={pw} onChange={setPw} />
      {needCode && (
        <div className="field">
          <label htmlFor={id}>Code from your authenticator app</label>
          <input
            id={id}
            className="mono code-input"
            inputMode="numeric"
            autoComplete="one-time-code"
            maxLength={10}
            value={code}
            onChange={(e) => setCode(e.target.value.replace(/\s/g, ""))}
          />
        </div>
      )}
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      <div className="actions">
        <button type="submit" className="btn btn-danger" disabled={!ok}>
          {busy ? busyLabel : label}
        </button>
        {onCancel && (
          <button type="button" className="btn btn-quiet" onClick={onCancel}>
            Cancel
          </button>
        )}
      </div>
    </form>
  );
}
