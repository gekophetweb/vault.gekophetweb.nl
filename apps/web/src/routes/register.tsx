import { useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { AuthShell, FormError } from "../components/AuthShell";
import { RegionPicker } from "../components/RegionPicker";
import { Generator } from "../components/Generator";
import { RevealToggle } from "../components/RevealToggle";
import { SecretInput } from "../components/SecretInput";
import { StrengthMeter, strengthOk } from "../components/StrengthMeter";
import { RecoveryKeyStep } from "../components/RecoveryKeyStep";
import { describeError } from "../errors";
import { PASSWORD_PER_SERVER } from "@vault/vault-client";
import { useSession } from "../session-context";

type Step = { kind: "form" } | { kind: "key"; recoveryKey: string; email: string } | { kind: "done"; email: string };

export function RegisterPage() {
  const session = useSession();
  const [step, setStep] = useState<Step>({ kind: "form" });
  const [email, setEmail] = useState("");
  const [pw, setPw] = useState("");
  const [pw2, setPw2] = useState("");
  const [reveal, setReveal] = useState(false);
  const [reveal2, setReveal2] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (step.kind === "key") {
    return (
      <RecoveryKeyStep
        recoveryKey={step.recoveryKey}
        email={step.email}
        onDone={() => setStep({ kind: "done", email: step.email })}
      />
    );
  }
  if (step.kind === "done") {
    return (
      <AuthShell title="Check your email" lead={`We sent a confirmation link to ${step.email}.`}>
        <p>Open the link and enter your master password to activate your account.</p>
        <p className="hint">
          Nothing there? Check your spam folder. You can sign up again for a new link, but an address only gets a few of these emails a day.
        </p>
        <Link className="btn btn-primary btn-wide" to="/login">
          Go to sign in
        </Link>
      </AuthShell>
    );
  }

  const strong = strengthOk(pw);
  const match = pw === pw2;
  const canSubmit = !busy && email.includes("@") && strong && match;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!canSubmit) return;
    setBusy(true);
    setError(null);
    try {
      const { recoveryKey } = await session.register(email.trim(), pw);
      setPw("");
      setPw2("");
      setStep({ kind: "key", recoveryKey, email: email.trim() });
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <AuthShell
      title="Create your vault"
      lead="Your master password encrypts everything on this device. We never see it and can't recover it."
    >
      <form onSubmit={submit} noValidate>
        <RegionPicker storageNote />
        <div className="field">
          <label htmlFor="reg-email">Email</label>
          <input
            id="reg-email"
            type="email"
            autoComplete="email"
            required
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
        </div>
        <div className="field">
          <label htmlFor="reg-pw">Master password</label>
          <div className="input-row">
            <SecretInput id="reg-pw" value={pw} onChange={setPw} reveal={reveal} autoComplete="new-password" required />
            <RevealToggle reveal={reveal} onToggle={() => setReveal(!reveal)} />
            <button
              type="button"
              className="btn btn-quiet"
              aria-expanded={generating}
              onClick={() => setGenerating(!generating)}
            >
              Generate
            </button>
          </div>
          {generating && (
            <Generator
              initialMode="passphrase"
              onUse={(v) => {
                setPw(v);
                setPw2(v);
                setReveal(true); // a password you didn't type has to be seen to be written down
                setGenerating(false);
              }}
            />
          )}
          <StrengthMeter password={pw} />
          <p className="hint">{PASSWORD_PER_SERVER}</p>
        </div>
        <div className="field">
          <label htmlFor="reg-pw2">Repeat master password</label>
          <div className="input-row">
            <SecretInput id="reg-pw2" value={pw2} onChange={setPw2} reveal={reveal2} autoComplete="new-password" required />
            <RevealToggle reveal={reveal2} onToggle={() => setReveal2(!reveal2)} />
          </div>
          {pw2 && !match && <p className="field-error">The passwords don't match.</p>}
        </div>
        <FormError error={error} />
        <button type="submit" className="btn btn-primary btn-wide" disabled={!canSubmit}>
          {busy ? "Creating your vault…" : "Create account"}
        </button>
      </form>
      <p className="alt">
        Already have an account? <Link to="/login">Sign in</Link>
      </p>
    </AuthShell>
  );
}
