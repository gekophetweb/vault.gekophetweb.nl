import { useState, type FormEvent } from "react";
import { send, type PopupState } from "../../../src/messages";
import { describeError } from "../errors";
import { confirmedSignOut } from "../sign-out";
import { Access } from "./Access";

export function Unlock({ state }: { state: PopupState }) {
  const [pw, setPw] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await send({ type: "unlock", password: pw });
      setPw("");
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="screen">
      <h1>Unlock your vault</h1>
      {state.email && <p className="lead">Signed in as {state.email}.</p>}
      <form onSubmit={submit} noValidate>
        <div className="field">
          <label htmlFor="un-pw">Master password</label>
          <input id="un-pw" type="password" autoComplete="current-password" autoFocus value={pw} onChange={(e) => setPw(e.target.value)} />
        </div>
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <Access server={state.server} />
        <button type="submit" className="btn btn-primary btn-wide" disabled={busy || !pw}>
          {busy ? "Unlocking…" : "Unlock"}
        </button>
      </form>
      <p className="alt">
        <button type="button" className="link" onClick={() => void confirmedSignOut().catch(() => undefined)}>
          Sign out
        </button>
      </p>
    </main>
  );
}
