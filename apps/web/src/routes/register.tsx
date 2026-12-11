import { useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { AuthShell, FormError } from "../components/AuthShell";
import { RegionPicker } from "../components/RegionPicker";
import { Generator } from "../components/Generator";
import { RevealToggle } from "../components/RevealToggle";
import { SecretInput } from "../components/SecretInput";
import { StrengthMeter, strengthOk } from "../components/StrengthMeter";
import { describeError } from "../errors";
import { useSession } from "../session-context";

type Step = { kind: "form" } | { kind: "key"; recoveryKey: string; email: string } | { kind: "done"; email: string };

function downloadRecoveryKey(key: string, email: string) {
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

function RecoveryKeyStep({ recoveryKey, email, onDone }: { recoveryKey: string; email: string; onDone: () => void }) {
  const [saved, setSaved] = useState(false);
  return (
    <AuthShell
      title="Save your recovery key"
      lead="If you forget your master password, this key is the only way back into your vault. We can't reset it for you."
    >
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
        Continue
      </button>
    </AuthShell>
  );
}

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
        <p>Open the link and enter your email and master password to activate your account.</p>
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
