import { useEffect, useRef, useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { ApiError } from "@vault/api-client";
import { AuthShell, FormError } from "../components/AuthShell";
import { RegionPicker } from "../components/RegionPicker";
import { SecretInput } from "../components/SecretInput";
import { StrengthMeter, strengthOk } from "../components/StrengthMeter";
import { describeError } from "../errors";
import type { RecoveryState } from "../session";
import { useSession } from "../session-context";

/** Forgotten master password: recovery key → new master password (→ TOTP code if 2FA is on). */
export function RecoverPage() {
  const session = useSession();
  const [step, setStep] = useState<"key" | "password" | "done">("key");
  const [email, setEmail] = useState(() => session.lastUser()?.email ?? "");
  const [key, setKey] = useState("");
  const [pw, setPw] = useState("");
  const [pw2, setPw2] = useState("");
  const [code, setCode] = useState("");
  const [needCode, setNeedCode] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const rec = useRef<RecoveryState | null>(null);

  useEffect(
    () => () => {
      rec.current?.accountKey.fill(0);
    },
    [],
  );

  const checkKey = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      rec.current = await session.startRecovery(email.trim(), key);
      setKey("");
      setStep("password");
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  const canSet = !busy && strengthOk(pw) && pw === pw2 && (!needCode || code.trim() !== "");
  const setPassword = async (e: FormEvent) => {
    e.preventDefault();
    if (!canSet || !rec.current) return;
    setBusy(true);
    setError(null);
    try {
      await session.finishRecovery(rec.current, pw, needCode ? code.trim() : undefined);
      setPw("");
      setPw2("");
      setStep("done");
    } catch (err) {
      if (err instanceof ApiError && err.code === "totp_required") setNeedCode(true);
      else setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  if (step === "done") {
    return (
      <AuthShell title="Master password changed" lead="Sign in with your new master password.">
        <p>Your other devices were signed out. Your recovery key stays the same.</p>
        <Link className="btn btn-primary btn-wide" to="/login">
          Go to sign in
        </Link>
      </AuthShell>
    );
  }

  if (step === "password") {
    return (
      <AuthShell title="Choose a new master password" lead="Your recovery key checked out.">
        <form onSubmit={setPassword} noValidate>
          <div className="field">
            <label htmlFor="rec-pw">New master password</label>
            <SecretInput id="rec-pw" value={pw} onChange={setPw} autoComplete="new-password" disabled={needCode} />
            <StrengthMeter password={pw} />
          </div>
          <div className="field">
            <label htmlFor="rec-pw2">Repeat new master password</label>
            <SecretInput id="rec-pw2" value={pw2} onChange={setPw2} autoComplete="new-password" disabled={needCode} />
            {pw2 && pw !== pw2 && <p className="field-error">The passwords don't match.</p>}
          </div>
          {needCode && (
            <div className="field">
              <label htmlFor="rec-code">Code from your authenticator app</label>
              <input
                id="rec-code"
                className="mono code-input"
                inputMode="numeric"
                autoComplete="one-time-code"
                autoFocus
                maxLength={10}
                value={code}
                onChange={(e) => setCode(e.target.value.replace(/\s/g, ""))}
              />
            </div>
          )}
          <FormError error={error} />
          <button type="submit" className="btn btn-primary btn-wide" disabled={!canSet}>
            {busy ? "Saving…" : "Set new master password"}
          </button>
        </form>
      </AuthShell>
    );
  }

  return (
    <AuthShell
      title="Recover your vault"
      lead="Enter the recovery key you saved when you created your account."
    >
      <form onSubmit={checkKey} noValidate>
        <RegionPicker />
        <div className="field">
          <label htmlFor="rec-email">Email</label>
          <input
            id="rec-email"
            type="email"
            autoComplete="username"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
        </div>
        <div className="field">
          <label htmlFor="rec-key">Recovery key</label>
          <SecretInput
            id="rec-key"
            className="mono"
            reveal
            value={key}
            onChange={setKey}
            placeholder="XXXX-XXXX-XXXX-…"
          />
        </div>
        <FormError error={error} />
        <button type="submit" className="btn btn-primary btn-wide" disabled={busy || !key || !email}>
          {busy ? "Checking…" : "Continue"}
        </button>
      </form>
      <p className="alt">
        <Link to="/login">Back to sign in</Link>
      </p>
    </AuthShell>
  );
}
