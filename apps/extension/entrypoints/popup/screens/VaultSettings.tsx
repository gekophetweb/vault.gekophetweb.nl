import { useRef, useState, type FormEvent } from "react";
import { PopupError, send, type PopupState } from "../../../src/messages";
import { describeError } from "../errors";

/**
 * Rename or delete one of the user's extra personal vaults (not My vault, not a team: teams are managed in the web
 * app). Deleting asks for the master password (checked in this browser) and, when the account has 2FA, the code.
 */
export function VaultSettings({ state, id, onBack }: { state: PopupState; id: string; onBack: () => void }) {
  const vault = state.vaults.find((v) => v.id === id && v.kind === "personal");
  const [name, setName] = useState<string | null>(null);
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [needCode, setNeedCode] = useState(false);
  const [busy, setBusy] = useState<"rename" | "delete" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const working = useRef(false);

  if (!vault) {
    return (
      <main className="screen">
        <button type="button" className="link" onClick={onBack}>
          Back
        </button>
        <p className="lead">This vault is no longer available.</p>
      </main>
    );
  }

  const shown = name ?? vault.ownName ?? vault.name;
  const guarded = async (kind: "rename" | "delete", fn: () => Promise<void>) => {
    if (working.current) return;
    working.current = true;
    setBusy(kind);
    setError(null);
    setSaved(false);
    try {
      await fn();
    } catch (e) {
      if (e instanceof PopupError && e.code === "totp_required") setNeedCode(true);
      setError(describeError(e));
    } finally {
      working.current = false;
      setBusy(null);
    }
  };
  const rename = (e: FormEvent) => {
    e.preventDefault();
    void guarded("rename", async () => {
      await send({ type: "renameVault", id: vault.id, name: shown.trim() });
      setName(null);
      setSaved(true);
    });
  };
  const remove = (e: FormEvent) => {
    e.preventDefault();
    void guarded("delete", async () => {
      await send({ type: "deleteVault", id: vault.id, password, ...(needCode ? { totpCode: code.trim() } : {}) });
      setPassword("");
      onBack();
    });
  };
  const trimmed = shown.trim();

  return (
    <main className="screen">
      <button type="button" className="link" onClick={onBack}>
        Back
      </button>
      <h1>{vault.name}</h1>
      <p className="lead">A vault only you can open.</p>
      <form onSubmit={rename} noValidate>
        <div className="field">
          <label htmlFor="vs-name">Name</label>
          <input id="vs-name" type="text" maxLength={200} value={shown} onChange={(e) => setName(e.target.value)} />
        </div>
        {saved && (
          <p className="hint" role="status">
            Name saved.
          </p>
        )}
        <button type="submit" className="btn btn-primary btn-wide" disabled={trimmed === "" || trimmed === (vault.ownName ?? vault.name) || busy !== null}>
          {busy === "rename" ? "Saving…" : "Save name"}
        </button>
      </form>
      <form onSubmit={remove} noValidate>
        <h2 className="section-title">Delete vault</h2>
        <p className="hint">This deletes {vault.name} and every item in it. It can&apos;t be undone.</p>
        <div className="field">
          <label htmlFor="vs-pw">Master password</label>
          <input id="vs-pw" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
        </div>
        {needCode && (
          <div className="field">
            <label htmlFor="vs-code">Code from your authenticator app</label>
            <input
              id="vs-code"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={10}
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/\s/g, ""))}
            />
          </div>
        )}
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <button type="submit" className="btn btn-wide" disabled={password === "" || (needCode && code === "") || busy !== null}>
          {busy === "delete" ? "Deleting…" : "Delete vault"}
        </button>
      </form>
    </main>
  );
}
