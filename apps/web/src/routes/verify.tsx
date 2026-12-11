import { useState, type FormEvent } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { ApiError } from "@vault/api-client";
import { AuthShell, FormError } from "../components/AuthShell";
import { SecretInput } from "../components/SecretInput";
import { describeError } from "../errors";
import { useSession } from "../session-context";

const NOT_THIS_SIGNUP =
  "That password doesn't match the sign-up this link belongs to. Check it and try again. If you never set that password, someone else signed up with your address: sign up again, and use the link in the newest email.";

/**
 * /verify?token=…: the email is confirmed only with the master password of the sign-up. The link
 * alone would let someone who re-registered a pending address have its owner confirm their account.
 */
export function VerifyPage() {
  const session = useSession();
  const [params] = useSearchParams();
  const token = params.get("token") ?? "";
  const [email, setEmail] = useState("");
  const [pw, setPw] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [state, setState] = useState<"form" | "done" | "dead">(token ? "form" : "dead");
  const [deadReason, setDeadReason] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setError(null);
    setBusy(true);
    try {
      await session.verifyEmail(token, email.trim(), pw);
      setPw("");
      setState("done");
    } catch (err) {
      if (err instanceof ApiError && err.code === "invalid_credentials") {
        setError(NOT_THIS_SIGNUP);
      } else if (err instanceof ApiError && err.code === "validation") {
        setDeadReason(describeError(err));
        setState("dead");
      } else {
        setError(describeError(err));
      }
    } finally {
      setBusy(false);
    }
  };

  if (state === "dead") {
    return (
      <AuthShell title="This link didn't work">
        <p>{token ? deadReason : "The link is missing its token."}</p>
        <p>
          Links expire after 24 hours and work once. To get a new one, sign up again with the same email address.
        </p>
        <Link className="btn btn-primary btn-wide" to="/login">
          Go to sign in
        </Link>
      </AuthShell>
    );
  }
  if (state === "done") {
    return (
      <AuthShell title="Email confirmed" lead="Your account is active.">
        <Link className="btn btn-primary btn-wide" to="/login">
          Sign in
        </Link>
      </AuthShell>
    );
  }
  return (
    <AuthShell title="Confirm your email" lead="Enter the email and master password you just signed up with.">
      <form onSubmit={submit} noValidate>
        <div className="field">
          <label htmlFor="verify-email">Email</label>
          <input
            id="verify-email"
            type="email"
            autoComplete="username"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            required
          />
        </div>
        <div className="field">
          <label htmlFor="verify-pw">Master password</label>
          <SecretInput id="verify-pw" value={pw} onChange={setPw} autoComplete="current-password" required />
        </div>
        <FormError error={error} />
        <button type="submit" className="btn btn-primary btn-wide" disabled={busy || !email.includes("@") || pw === ""}>
          {busy ? "Confirming…" : "Confirm email"}
        </button>
      </form>
    </AuthShell>
  );
}
