import { useEffect, useRef, useState, type FormEvent } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { ApiError } from "@vault/api-client";
import { AuthShell, FormError } from "../components/AuthShell";
import { KeyChangeQuestion, keyQuestionOf, type KeyQuestion } from "../components/KeyChangeQuestion";
import { RegionPicker } from "../components/RegionPicker";
import { SecretInput } from "../components/SecretInput";
import { describeError } from "../errors";
import { LOGIN_ATTEMPT_TTL_MS, LOGIN_EXPIRED_MESSAGE, type KeyChangeAnswer } from "@vault/vault-client";
import type { LoginAttempt } from "../session";
import { useSession } from "../session-context";

/** Wipes the keys of an attempt that won't be sent (again). */
function wipeAttempt(attempt: { current: LoginAttempt | null }): void {
  attempt.current?.wrapKey.fill(0);
  for (const k of attempt.current?.oldWrapKeys ?? []) k.fill(0);
  attempt.current = null;
}

export function LoginPage() {
  const session = useSession();
  const navigate = useNavigate();
  const notice = (useLocation().state as { notice?: string } | null)?.notice ?? session.signInNotice() ?? undefined;
  const [email, setEmail] = useState(() => session.lastUser()?.email ?? "");
  const [pw, setPw] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState<null | "keys" | "server">(null);
  const [error, setError] = useState<string | null>(null);
  // Kept between the first submit and the TOTP resubmit so Argon2 runs only once.
  const attempt = useRef<LoginAttempt | null>(null);
  const [needCode, setNeedCode] = useState(false);
  // The vault's encryption key changed in a way the user has to say something about first.
  const [question, setQuestion] = useState<KeyQuestion | null>(null);
  const [answer, setAnswer] = useState<KeyChangeAnswer>({});
  const codeRef = useRef<HTMLInputElement>(null);
  const resetAttempt = () => wipeAttempt(attempt);

  useEffect(() => {
    if (needCode) codeRef.current?.focus();
  }, [needCode]);
  // A 2FA step left open: its keys are wiped when it expires, not when someone next types a code.
  useEffect(() => {
    if (!needCode) return;
    const timer = setTimeout(() => {
      wipeAttempt(attempt);
      setNeedCode(false);
      setCode("");
      // The master password doesn't wait in the form for whoever comes to this screen next.
      setPw("");
      setError(LOGIN_EXPIRED_MESSAGE);
    }, LOGIN_ATTEMPT_TTL_MS);
    return () => clearTimeout(timer);
  }, [needCode]);
  // Leaving the page ends the sign-in, also one the server hasn't answered yet.
  useEffect(
    () => () => {
      wipeAttempt(attempt);
      session.cancelLogin();
    },
    [session],
  );

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setError(null);
    try {
      if (!attempt.current) {
        setBusy("keys");
        attempt.current = await session.prepareLogin(email.trim(), pw, ...(question ? [answer] : []));
      }
      setBusy("server");
      await session.completeLogin(attempt.current, needCode ? code.trim() : undefined);
      setPw("");
      attempt.current = null; // completeLogin wiped its wrap key
      navigate("/vault", { replace: true });
    } catch (err) {
      if (err instanceof ApiError && err.code === "totp_required") {
        setNeedCode(true);
      } else {
        if (!(err instanceof ApiError && err.code === "totp_invalid")) {
          // Anything but a wrong code: start over (the password may be wrong).
          resetAttempt();
          setNeedCode(false);
          setCode("");
          const q = keyQuestionOf(err);
          if (q) setQuestion(q);
        }
        setError(describeError(err));
      }
    } finally {
      setBusy(null);
    }
  };

  return (
    <AuthShell title={needCode ? "Two-step verification" : "Sign in"}>
      <form onSubmit={submit} noValidate>
        {!needCode ? (
          <>
            <RegionPicker />
            <div className="field">
              <label htmlFor="login-email">Email</label>
              <input
                id="login-email"
                type="email"
                autoComplete="username"
                value={email}
                onChange={(e) => {
                  setEmail(e.target.value);
                  // An answer belongs to the account it was asked about.
                  setQuestion(null);
                  setAnswer({});
                }}
                required
              />
            </div>
            <div className="field">
              <label htmlFor="login-pw">Master password</label>
              <SecretInput id="login-pw" value={pw} onChange={setPw} autoComplete="current-password" required />
            </div>
            {question && <KeyChangeQuestion question={question} answer={answer} onChange={setAnswer} />}
          </>
        ) : (
          <div className="field">
            <label htmlFor="login-code">Code from your authenticator app</label>
            <input
              id="login-code"
              ref={codeRef}
              className="mono code-input"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={10}
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/\s/g, ""))}
            />
          </div>
        )}
        {notice && (
          <p className="notice" role="status">
            {notice}
          </p>
        )}
        <FormError error={error} />
        <button type="submit" className="btn btn-primary btn-wide" disabled={busy !== null}>
          {busy === "keys" ? "Deriving your keys…" : busy === "server" ? "Signing in…" : needCode ? "Verify" : "Sign in"}
        </button>
        {needCode && (
          <button
            type="button"
            className="btn btn-quiet btn-wide"
            onClick={() => {
              resetAttempt();
              setNeedCode(false);
              setCode("");
              setError(null);
            }}
          >
            Back
          </button>
        )}
      </form>
      <p className="alt">
        New here? <Link to="/register">Create an account</Link>
        <br />
        Forgot your master password? <Link to="/recover">Use your recovery key</Link>
      </p>
    </AuthShell>
  );
}
