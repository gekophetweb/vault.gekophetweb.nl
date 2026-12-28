import { useState, type FormEvent } from "react";
import { browser } from "wxt/browser";
import { isAllowedServer } from "../../../src/server-url";
import { send, type PopupState } from "../../../src/messages";
import { describeError } from "../errors";
import { RegionSelect } from "../components/RegionSelect";
import { VersionLine } from "../components/VersionLine";
import { Access } from "./Access";
import { KEY_WENT_BACK, OLD_PASSWORD_NEEDED, PASSWORD_PER_SERVER, type KeyChangeAnswer } from "@vault/vault-client";

/** "https://host:port" for an https address (http only for localhost), otherwise null. */
function parseOrigin(input: string): string | null {
  try {
    const u = new URL(input.trim());
    return isAllowedServer(u.origin) ? u.origin : null;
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
  // The vault's encryption key changed in a way the user has to say something about first (the error says what).
  const [question, setQuestion] = useState<string | null>(null);
  const [answer, setAnswer] = useState<KeyChangeAnswer>({});
  // An answer belongs to the account it was asked about.
  const changeEmail = (v: string) => {
    setEmail(v);
    setQuestion(null);
    setAnswer({});
  };
  const [serverInput, setServerInput] = useState(server);

  const fail = (e: unknown) => {
    const code = (e as { code?: string }).code ?? "";
    if (code === KEY_WENT_BACK || code === OLD_PASSWORD_NEEDED) setQuestion(code);
    setError({ code, text: describeError(e) });
  };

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
        await send({ type: "signIn", email: email.trim(), password: pw, ...(question ? { answer } : {}) });
      }
      setPw("");
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  };

  const startOver = async () => {
    setError(null);
    setCode("");
    try {
      await send({ type: "cancelSignIn" });
    } catch (err) {
      fail(err);
    }
  };

  const saveServer = async () => {
    setError(null);
    const origin = parseOrigin(serverInput);
    if (!origin) {
      setError({ code: "", text: "Use an https:// address. http:// is only allowed for localhost." });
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
      {!totpRequired && <RegionSelect state={state} disabled={busy} />}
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
              <input id="si-email" type="email" autoComplete="username" value={email} onChange={(e) => changeEmail(e.target.value)} />
            </div>
            <div className="field">
              <label htmlFor="si-pw">Master password</label>
              <input id="si-pw" type="password" autoComplete="current-password" value={pw} onChange={(e) => setPw(e.target.value)} />
              <p className="hint">{PASSWORD_PER_SERVER}</p>
            </div>
            {question === KEY_WENT_BACK && (
              <label className="check">
                <input type="checkbox" checked={answer.olderKey === true} onChange={(e) => setAnswer({ ...answer, olderKey: e.target.checked })} />
                I restored the server from a backup. Use that key.
              </label>
            )}
            {question === OLD_PASSWORD_NEEDED && (
              <>
                <div className="field">
                  <label htmlFor="si-prev">Master password you used here before</label>
                  <input
                    id="si-prev"
                    type="password"
                    autoComplete="off"
                    value={answer.previousPassword ?? ""}
                    onChange={(e) => setAnswer({ ...answer, previousPassword: e.target.value })}
                  />
                </div>
                <label className="check">
                  <input
                    type="checkbox"
                    checked={answer.discardChanges === true}
                    onChange={(e) => setAnswer({ ...answer, discardChanges: e.target.checked })}
                  />
                  I don't have it. Delete what this device kept from before.
                </label>
              </>
            )}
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
        {totpRequired && (
          <button type="button" className="btn btn-wide" onClick={() => void startOver()}>
            Start over
          </button>
        )}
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
      <VersionLine />
    </main>
  );
}
