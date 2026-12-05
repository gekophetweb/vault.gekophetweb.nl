import { useState, type FormEvent } from "react";
import { browser } from "wxt/browser";
import { send, type PopupState } from "../../../src/messages";
import { describeError } from "../errors";
import { Access } from "./Access";

/** "https://host:port" for an http(s) address, otherwise null. */
function parseOrigin(input: string): string | null {
  try {
    const u = new URL(input.trim());
    return u.protocol === "http:" || u.protocol === "https:" ? u.origin : null;
  } catch {
    return null;
  }
}

export function SignIn({ state }: { state: PopupState }) {
  const { server, notice, totpRequired } = state;
  const [email, setEmail] = useState("");
  const [pw, setPw] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ code: string; text: string } | null>(null);
  const [serverInput, setServerInput] = useState(server);

  const fail = (e: unknown) => setError({ code: (e as { code?: string }).code ?? "", text: describeError(e) });

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      if (totpRequired) {
        await send({ type: "submitTotp", code: code.trim() });
        setCode("");
      } else {
        await send({ type: "signIn", email: email.trim(), password: pw });
      }
      setPw("");
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  };

  const saveServer = async () => {
    setError(null);
    const origin = parseOrigin(serverInput);
    if (!origin) {
      setError({ code: "", text: "Enter an address that starts with http:// or https://." });
      return;
    }
    try {
      // First await in the click handler: the permission prompt needs the user gesture.
      const ok = await browser.permissions.request({ origins: [`${origin}/*`] });
      if (!ok) {
        setError({ code: "", text: "The browser did not give the extension access to that address." });
        return;
      }
      await send({ type: "setServer", origin });
      setServerInput(origin);
    } catch (err) {
      fail(err);
    }
  };

  return (
    <main className="screen">
      <h1>{totpRequired ? "Two-step verification" : "Sign in"}</h1>
      <form onSubmit={submit} noValidate>
        {totpRequired ? (
          <div className="field">
            <label htmlFor="si-code">2FA code</label>
            <input
              id="si-code"
              className="mono"
              inputMode="numeric"
              autoComplete="one-time-code"
              autoFocus
              maxLength={10}
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/\s/g, ""))}
            />
          </div>
        ) : (
          <>
            <div className="field">
              <label htmlFor="si-email">Email</label>
              <input id="si-email" type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} />
            </div>
            <div className="field">
              <label htmlFor="si-pw">Master password</label>
              <input id="si-pw" type="password" autoComplete="current-password" value={pw} onChange={(e) => setPw(e.target.value)} />
            </div>
          </>
        )}
        {notice && (
          <p className="notice" role="status">
            {notice}
          </p>
        )}
        {error && (
          <p className="form-error" role="alert">
            {error.text}
            {error.code === "email_unverified" && (
              <>
                {" "}
                <a href={`${server}/login`} target="_blank" rel="noreferrer">
                  Open the web app
                </a>
              </>
            )}
          </p>
        )}
        <Access server={server} />
        <button type="submit" className="btn btn-primary btn-wide" disabled={busy}>
          {busy ? "Signing in…" : totpRequired ? "Verify" : "Sign in"}
        </button>
      </form>
      <p className="alt">
        <a href={`${server}/register`} target="_blank" rel="noreferrer">
          Create an account
        </a>
        <br />
        <a href={`${server}/recover`} target="_blank" rel="noreferrer">
          Forgot password
        </a>
      </p>
      <details className="advanced">
        <summary>Advanced</summary>
        <div className="field">
          <label htmlFor="si-server">Server address</label>
          <input id="si-server" type="url" value={serverInput} onChange={(e) => setServerInput(e.target.value)} />
        </div>
        <button type="button" className="btn btn-wide" onClick={() => void saveServer()}>
          Save server
        </button>
      </details>
    </main>
  );
}
