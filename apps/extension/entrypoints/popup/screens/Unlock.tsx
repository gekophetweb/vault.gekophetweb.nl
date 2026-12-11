import { useState, type FormEvent } from "react";
import { send, type PopupState } from "../../../src/messages";
import { describeError } from "../errors";
import { SignOutButton } from "../components/SignOutButton";
import { VersionLine } from "../components/VersionLine";
import { RegionLine } from "../components/RegionSelect";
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
      <RegionLine server={state.server} />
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
      <div className="alt">
        <SignOutButton className="link" />
      </div>
      <VersionLine />
    </main>
  );
}
