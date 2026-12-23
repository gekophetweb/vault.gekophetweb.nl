import { useId, useState } from "react";
import { ApiError } from "@vault/api-client";
import { exportCsv, exportEncrypted, exportPlainJson } from "@vault/core";
import { MasterPasswordField } from "../components/MasterPasswordField";
import { SecretInput } from "../components/SecretInput";
import { StrengthMeter, strengthOk } from "../components/StrengthMeter";
import { describeError } from "../errors";
import { downloadFile, exportFileName, collectExport, type Download } from "../export-flow";
import { useSession, useSpaceParam, useSpaces } from "../session-context";

type Kind = "encrypted" | "json" | "csv";

export function ExportPage({ download = downloadFile }: { download?: Download }) {
  const session = useSession();
  const spaces = useSpaces();
  const spaceParam = useSpaceParam();
  const [what, setWhat] = useState<"personal" | "team">("personal");
  const [kind, setKind] = useState<Kind>("encrypted");
  const [pw, setPw] = useState("");
  const [pw2, setPw2] = useState("");
  const [master, setMaster] = useState("");
  const [busy, setBusy] = useState<null | "keys" | "file">(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const id = useId();
  const clearSecrets = () => {
    setPw("");
    setPw2("");
    setMaster("");
  };
  const changeKind = (k: Kind) => {
    clearSecrets();
    setError(null);
    setDone(null);
    setKind(k);
  };
  /** Like a format change: typed passwords never carry over to another vault's export. */
  const changeWhat = (w: "personal" | "team") => {
    clearSecrets();
    setError(null);
    setDone(null);
    setWhat(w);
  };
  const personal = spaces?.[0];
  if (!spaces || !personal) return null;
  // Only an admin may export a team (the server records it on the team's log), and only from that team.
  const adminTeam = spaces.find((s) => s.id === spaceParam && s.team?.role === "admin") ?? null;
  const view = what === "team" && adminTeam ? adminTeam : personal;
  const teamId = view.team?.id;

  const mismatch = pw2 !== "" && pw !== pw2;
  const strongEnough = strengthOk(pw);
  const canEncrypt = strongEnough && pw === pw2;
  const canPlain = master !== "";

  /** The audit entry is best effort: a failure must never block or undo the export. */
  const record = async (k: "encrypted" | "plain") => {
    try {
      await session.api.recordExport({ kind: k, ...(teamId ? { teamId } : {}) });
    } catch {
      // Offline or the server is down: the file was already saved.
    }
  };

  const run = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setError(null);
    setDone(null);
    try {
      if (kind === "encrypted") {
        setBusy("keys");
        const text = await exportEncrypted(collectExport(view.vault), pw);
        download(exportFileName("json"), text, "application/json");
        setPw("");
        setPw2("");
        setDone("Export downloaded. You need the export password to open it again; it can't be recovered.");
        void record("encrypted");
      } else {
        setBusy("keys");
        // Checked on this device first: a wrong password never reaches the network.
        const { accountKey } = await session.confirmPassword(master);
        accountKey.fill(0);
        // A plain file must not leave while the session is dead or the server can't be told.
        try {
          await session.api.getAccount();
        } catch (e) {
          if (e instanceof ApiError && e.code === "unauthorized") throw new Error("Your session ended — sign in again", { cause: e });
          if (e instanceof ApiError && e.code === "network") throw new Error("Plain export needs a connection", { cause: e });
          throw e;
        }
        setBusy("file");
        const data = collectExport(view.vault);
        if (kind === "json") download(exportFileName("json"), exportPlainJson(data), "application/json");
        // A team's items come from every member: a formula one of them planted mustn't run for the admin.
        else download(exportFileName("csv"), exportCsv(data, { defuseFormulas: teamId !== undefined }), "text/csv");
        setMaster("");
        setDone("Export downloaded. It is not encrypted: store it safely and delete it when you are done.");
        void record("plain");
      }
    } catch (err) {
      clearSecrets();
      setError(describeError(err));
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="page">
      <h1>Export</h1>
      <p className="lead">
        Download your items and folders. Items in the trash are not included. Conflict copies are.
      </p>
      {view.unsupported.length > 0 && (
        <p className="notice notice-warn">
          {view.unsupported.length} {view.unsupported.length === 1 ? "item" : "items"} created by a newer app version
          can&apos;t be exported here. Update the app to export {view.unsupported.length === 1 ? "it" : "them"}.
        </p>
      )}
      <form onSubmit={run} noValidate>
        {adminTeam && (
          <fieldset className="field">
            <legend className="label">What to export</legend>
            <label className="check">
              <input type="radio" name={`${id}-what`} checked={what === "personal"} onChange={() => changeWhat("personal")} />
              My vault
            </label>
            <label className="check">
              <input type="radio" name={`${id}-what`} checked={what === "team"} onChange={() => changeWhat("team")} />
              {adminTeam.team?.kind === "personal" ? "Export this vault" : "Export this team"}
            </label>
            {what === "team" &&
              (adminTeam.team?.kind === "personal" ? (
                <p className="hint">Every item and folder of {adminTeam.name}.</p>
              ) : (
                <p className="hint">Every item and folder of {adminTeam.name}. The export is recorded on the team&apos;s activity log.</p>
              ))}
          </fieldset>
        )}
        <fieldset className="field">
          <legend className="label">Format</legend>
          <label className="check">
            <input type="radio" name={id} checked={kind === "encrypted"} onChange={() => changeKind("encrypted" as Kind)} />
            Encrypted file (recommended)
          </label>
          <label className="check">
            <input type="radio" name={id} checked={kind === "json"} onChange={() => changeKind("json" as Kind)} />
            Plain JSON
          </label>
          <label className="check">
            <input type="radio" name={id} checked={kind === "csv"} onChange={() => changeKind("csv" as Kind)} />
            Plain CSV
          </label>
        </fieldset>

        {kind === "encrypted" ? (
          <>
            <p className="hint">
              The file is encrypted with a password you choose here. It can differ from your master password. Anyone
              with the file and that password can read everything in it.
            </p>
            <div className="field">
              <label htmlFor={`${id}-pw`}>Export password</label>
              <SecretInput id={`${id}-pw`} value={pw} onChange={setPw} autoComplete="new-password" />
              <StrengthMeter password={pw} />
              {pw !== "" && !strongEnough && <p className="field-error">Choose a stronger password: at least four random words, or a long mix of characters.</p>}
            </div>
            <div className="field">
              <label htmlFor={`${id}-pw2`}>Repeat export password</label>
              <SecretInput id={`${id}-pw2`} value={pw2} onChange={setPw2} autoComplete="new-password" />
              {mismatch && <p className="field-error">The passwords don&apos;t match.</p>}
            </div>
          </>
        ) : (
          <>
            <div className="notice notice-danger">
              <p>
                <strong>This file is not encrypted.</strong> Everyone who gets it can read every password in it.
              </p>
              <p>
                {kind === "csv"
                  ? teamId
                    ? "Every member of this team wrote items in it, so a formula one of them hid could run when the file is opened in a spreadsheet. Where a value, or a part of it after a ; or a line break, starts with =, +, - or @, it gets a ' in front so a spreadsheet shows it as text: remove it from such a password when you import the file elsewhere. Still, import it as a file and don't open it in Excel or Sheets."
                    : "A CSV file opened in a spreadsheet can run formulas hidden in your items. Import it into another password manager as a file, and don't open it in Excel or Sheets."
                  : "Store it somewhere safe and delete it as soon as you no longer need it."}
              </p>
            </div>
            <MasterPasswordField
              value={master}
              onChange={setMaster}
              hint="Enter your master password to confirm it's you."
            />
          </>
        )}

        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        {done && (
          <p className="notice" role="status">
            {done}
          </p>
        )}
        <div className="actions">
          {kind === "encrypted" ? (
            <button type="submit" className="btn btn-primary" disabled={!canEncrypt || busy !== null}>
              {busy ? "Encrypting…" : "Download encrypted export"}
            </button>
          ) : (
            <button type="submit" className="btn btn-primary danger-solid" disabled={!canPlain || busy !== null}>
              {busy ? "Checking…" : "Download unencrypted file"}
            </button>
          )}
        </div>
      </form>
    </section>
  );
}
