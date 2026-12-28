import { useEffect, useRef, useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { ApiError } from "@vault/api-client";
import { PASSWORD_PER_SERVER } from "@vault/vault-client";
import { AuthShell, FormError } from "../components/AuthShell";
import { RegionPicker } from "../components/RegionPicker";
import { SecretInput } from "../components/SecretInput";
import { RecoveryKeyStep } from "../components/RecoveryKeyStep";
import { StrengthMeter, strengthOk } from "../components/StrengthMeter";
import { describeError } from "../errors";
import { RECOVERY_EXPIRED_MESSAGE, RECOVERY_TTL_MS, wipeRecovery, type RecoveryState } from "../session";
import { useSession } from "../session-context";

/** Forgotten master password: recovery key → new master password (→ TOTP code if 2FA is on). */
export function RecoverPage() {
  const session = useSession();
  const [step, setStep] = useState<"key" | "password" | "newKey" | "done">("key");
  const [newKey, setNewKey] = useState("");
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
      if (rec.current) wipeRecovery(rec.current);
    },
    [],
  );
  // A recovery left open at the new password step ends (ninth review): its keys are wiped, and the form starts over.
  useEffect(() => {
    if (step !== "password") return;
    const timer = setTimeout(() => {
      if (rec.current) wipeRecovery(rec.current);
      rec.current = null;
      setPw("");
      setPw2("");
      setCode("");
      setNeedCode(false);
      setStep("key");
      setError(RECOVERY_EXPIRED_MESSAGE);
    }, RECOVERY_TTL_MS);
    return () => clearTimeout(timer);
  }, [step]);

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
      // A recovery key that didn't work doesn't wait in the form either (ninth review).
      setKey("");
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  // At the code step the new password's keys are already made (and kept in the recovery): the form lets go of the
  // password itself, so it doesn't sit in memory while the user finds their authenticator.
  const canSet = !busy && (needCode ? code.trim() !== "" : strengthOk(pw) && pw === pw2);
  const setPassword = async (e: FormEvent) => {
    e.preventDefault();
    if (!canSet || !rec.current) return;
    const r = rec.current;
    setBusy(true);
    setError(null);
    try {
      const { recoveryKey } = await session.finishRecovery(r, needCode ? null : pw, needCode ? code.trim() : undefined);
      setPw("");
      setPw2("");
      setNewKey(recoveryKey);
      setStep("newKey");
    } catch (err) {
      if (err instanceof ApiError && err.code === "totp_required") {
        setPw("");
        setPw2("");
        setNeedCode(true);
      } else {
        // The kept keys were dropped (any failure but a wrong code or a lost reply): ask for the password again.
        if (needCode && !r.rewrap) {
          setNeedCode(false);
          setCode("");
        }
        setError(describeError(err));
      }
    } finally {
      setBusy(false);
    }
  };

  if (step === "newKey") {
    return (
      <RecoveryKeyStep
        recoveryKey={newKey}
        email={email.trim()}
        title="Save your new recovery key"
        lead="Your master password is changed, and you have a new recovery key: the one you just used no longer works."
        onDone={() => {
          session.recoveredKeySaved(email);
          setNewKey("");
          setStep("done");
        }}
      />
    );
  }

  if (step === "done") {
    return (
      <AuthShell title="Master password changed" lead="Sign in with your new master password.">
        <p>Your other devices were signed out. Your old recovery key no longer works; use the new one you saved.</p>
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
          {!needCode && (
            <>
              <div className="field">
                <label htmlFor="rec-pw">New master password</label>
                <SecretInput id="rec-pw" value={pw} onChange={setPw} autoComplete="new-password" />
                <StrengthMeter password={pw} />
                <p className="hint">{PASSWORD_PER_SERVER}</p>
              </div>
              <div className="field">
                <label htmlFor="rec-pw2">Repeat new master password</label>
                <SecretInput id="rec-pw2" value={pw2} onChange={setPw2} autoComplete="new-password" />
                {pw2 && pw !== pw2 && <p className="field-error">The passwords don't match.</p>}
              </div>
            </>
          )}
          {needCode && <p>Two-step verification is on for this account. Enter a code to finish setting your new master password.</p>}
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
