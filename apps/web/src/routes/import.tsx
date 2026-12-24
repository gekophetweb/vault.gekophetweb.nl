import { useEffect, useRef, useState, type ChangeEvent } from "react";
import { Link } from "react-router-dom";
import {
  DEFAULT_KDF,
  DecryptError,
  IMPORTERS,
  importEncrypted,
  parseCsvHeaders,
  inspectEncryptedExport,
  type GenericColumns,
  type ImportFormatId,
  type ImportResult,
} from "@vault/core";
import { LinkAccounts } from "../components/LinkAccounts";
import { MigrationScan } from "../components/MigrationScan";
import { SecretInput } from "../components/SecretInput";
import { TeamKeyWarning } from "../components/MoveToTeam";
import { describeError } from "../errors";
import {
  TARGET_FIELDS,
  exportDataToImport,
  guessColumnMap,
  isVaultExport,
  quotaProblem,
  readImportFile,
  runImport,
  type ImportOutcome,
  type ImportProgress,
} from "../import-flow";
import { PERSONAL, useSession, useSpaceParam, useSpaces, type SpaceView } from "../session-context";
import { rowProblems, runLink, suggestRows, type LinkRow } from "../totp-link";

const VAULT_EXPORT = "vault-export";
type FormatChoice = ImportFormatId | typeof VAULT_EXPORT;
const MAX_WARNINGS_SHOWN = 200;

type Stage =
  | { s: "pick" }
  | { s: "map"; text: string; headers: string[]; map: Record<string, keyof GenericColumns> }
  | { s: "password"; text: string; memoryKiB: number }
  | { s: "preview"; result: ImportResult }
  /** Google Authenticator: each account goes to a new item, nowhere, or onto an existing item. */
  | { s: "link"; rows: LinkRow[]; warnings: string[] }
  | { s: "linking" }
  | { s: "running"; result: ImportResult }
  | { s: "syncing"; outcome: ImportOutcome }
  | { s: "done"; outcome: ImportOutcome; rejected: number; unsynced: boolean };

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const mb = (kib: number) => Math.round(kib / 1024);
/** How many of the items hold earlier passwords. */
const withHistory = (r: ImportResult) => r.items.filter((i) => i.payload.passwordHistory.length > 0).length;

export function ImportPage() {
  const session = useSession();
  const spaces = useSpaces();
  const [target, setTarget] = useState(useSpaceParam());
  // The space the import writes into, settled when the file is chosen. One that goes stops the import, instead of turning
  // it into one of My vault, and one that comes back takes nothing over (security review 2026-12-23, fourth round).
  const [into, setInto] = useState<SpaceView | null>(null);
  const [format, setFormat] = useState<FormatChoice>(VAULT_EXPORT);
  const [stage, setStage] = useState<Stage>({ s: "pick" });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [exportPw, setExportPw] = useState("");
  const [progress, setProgress] = useState<ImportProgress>({ done: 0, total: 0, folders: 0, items: 0 });
  const abort = useRef<AbortController | null>(null);
  // Leaving the page stops the import; what is already created stays.
  useEffect(() => () => abort.current?.abort(), []);
  /** The file being read: a read that isn't it any more (the vault went, the user went back) shows nothing. */
  const job = useRef<object | null>(null);
  const live = spaces?.find((s) => s.id === (into?.id ?? target)) ?? null;
  // Once it saves, what is saved stays where it is, whatever happens to the vault: the result still names it.
  const saves = stage.s === "running" || stage.s === "linking" || stage.s === "syncing" || stage.s === "done";
  const view = live ?? (saves ? into : null);
  const gone = spaces !== null && view === null;
  const label = useRef("The vault in this link");
  if (view) label.current = view.label;
  useEffect(() => {
    if (!gone) return;
    job.current = null;
    setInto(null);
    setTarget(PERSONAL);
    setExportPw("");
    setBusy(false);
    setStage({ s: "pick" });
    setError(`${label.current} isn't available on this device any more, so nothing was imported. Choose again where to import.`);
  }, [gone]);
  if (!view) return null;
  /** Others see what is imported here. */
  const shared = view.team?.kind === "team";

  /** Starts reading a file for the vault that is chosen now. */
  const begin = (): object => {
    setInto(view);
    return (job.current = {});
  };

  const parse = async (mine: object | null, input: string | Uint8Array, columnMap?: Record<string, keyof GenericColumns>) => {
    if (format === VAULT_EXPORT) throw new Error("not a parser");
    const result = await IMPORTERS[format].parse(input, columnMap ? { columnMap } : undefined);
    if (job.current !== mine) return;
    if (format === "google-authenticator") {
      setStage({ s: "link", rows: suggestRows(result.items.map((i) => i.payload), view.items), warnings: result.warnings });
    } else {
      setStage({ s: "preview", result });
    }
  };

  /** Reading failed: the vault can be chosen again too. */
  const failed = (mine: object, err: unknown) => {
    if (job.current !== mine) return;
    setInto(null);
    setError(describeError(err));
  };

  const fromLinks = async (links: string[]) => {
    setError(null);
    setBusy(true);
    const mine = begin();
    try {
      await parse(mine, links.join("\n"));
    } catch (err) {
      failed(mine, err);
    } finally {
      if (job.current === mine) setBusy(false);
    }
  };

  const onFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    if (!f) return;
    setError(null);
    setBusy(true);
    const mine = begin();
    try {
      const input = await readImportFile(format, f);
      if (job.current !== mine) return;
      if (typeof input === "string" && (format === VAULT_EXPORT || isVaultExport(input))) {
        // Throws ImportError for a file that isn't one, or whose KDF settings are out of range.
        const { kdf } = inspectEncryptedExport(input);
        setExportPw("");
        setStage({ s: "password", text: input, memoryKiB: kdf.memoryKiB });
      } else if (format === "generic-csv" && typeof input === "string") {
        const headers = await parseCsvHeaders(input);
        if (job.current !== mine) return;
        setStage({ s: "map", text: input, headers, map: guessColumnMap(headers) });
      } else if (format === VAULT_EXPORT) {
        throw new Error("That is not a vault export file.");
      } else {
        await parse(mine, input);
      }
    } catch (err) {
      failed(mine, err);
    } finally {
      if (job.current === mine) setBusy(false);
      e.target.value = ""; // the same file can be chosen again
    }
  };

  const open = async (e: React.FormEvent, text: string) => {
    e.preventDefault();
    if (busy) return;
    setError(null);
    setBusy(true);
    const mine = job.current;
    try {
      const data = await importEncrypted(text, exportPw);
      if (job.current !== mine) return;
      setExportPw("");
      setStage({ s: "preview", result: exportDataToImport(data) });
    } catch (err) {
      if (job.current !== mine) return;
      setError(
        err instanceof DecryptError ? "Wrong export password, or the file was changed after it was exported." : describeError(err),
      );
    } finally {
      if (job.current === mine) setBusy(false);
    }
  };

  const start = async (result: ImportResult) => {
    setError(null);
    const ctl = new AbortController();
    abort.current = ctl;
    setProgress({ done: 0, total: result.folders.length + result.items.length, folders: 0, items: 0 });
    setStage({ s: "running", result });
    let outcome: ImportOutcome = { folders: 0, items: 0, totalItems: result.items.length, cancelled: false, skipped: [], ids: [] };
    try {
      outcome = await runImport(view.vault, result, {
        shared,
        signal: ctl.signal,
        onProgress: (p) => {
          outcome = { ...outcome, folders: p.folders, items: p.items };
          setProgress(p);
        },
      });
    } catch (err) {
      outcome = { ...outcome, cancelled: true };
      setError(`${describeError(err)} It stopped after ${plural(outcome.items, "item")}; they stay in ${view.label}.`);
    } finally {
      abort.current = null;
    }
    await finish(outcome);
  };

  const startLink = async (rows: LinkRow[]) => {
    setError(null);
    setStage({ s: "linking" });
    let outcome: ImportOutcome = {
      folders: 0,
      items: 0,
      totalItems: rows.filter((r) => r.choice.kind === "new").length,
      cancelled: false,
      skipped: [],
      ids: [],
      linked: 0,
    };
    try {
      const r = await runLink(view.vault, rows, view.items);
      outcome = { ...outcome, items: r.created, linked: r.linked, skipped: r.skipped, ids: r.ids };
    } catch (err) {
      outcome = { ...outcome, cancelled: true };
      setError(`${describeError(err)} Nothing more was saved.`);
    }
    await finish(outcome);
  };

  const finish = async (outcome: ImportOutcome) => {
    // Wait for the sync: the server may refuse some of what was queued (quota, validation).
    setStage({ s: "syncing", outcome });
    await session.syncAndWait();
    const created = new Set(outcome.ids);
    const rejected = view.vault.rejected().filter((r) => created.has(r.id)).length;
    const st = view.vault.status();
    setStage({ s: "done", outcome, rejected, unsynced: st.pending > 0 || (st.lastError !== null && st.rejected === 0) });
  };

  const reset = () => {
    job.current = null;
    setInto(null);
    setBusy(false);
    setStage({ s: "pick" });
    setError(null);
    setExportPw("");
  };

  return (
    <section className="page">
      <h1>Import</h1>
      <p className="lead">
        Bring passwords and authenticator codes from another app. The file is read in this browser; nothing is sent
        anywhere until it is encrypted and saved to your vault.
      </p>

      {stage.s === "pick" && (
        <div>
          <div className="field">
            <label htmlFor="import-target">Import into</label>
            <select id="import-target" value={view.id} disabled={busy} onChange={(e) => setTarget(e.target.value)}>
              {(spaces ?? []).map((s) => (
                <option key={s.id} value={s.id}>
                  {s.label}
                </option>
              ))}
            </select>
            {shared && <p className="hint">Everyone in {view.label} will see what you import here.</p>}
            <TeamKeyWarning team={view.team} />
          </div>
          <div className="field">
            <label htmlFor="import-format">Format</label>
            <select
              id="import-format"
              value={format}
              onChange={(e) => {
                setFormat(e.target.value as FormatChoice);
                setError(null);
              }}
            >
              <option value={VAULT_EXPORT}>Vault export (encrypted .json)</option>
              {(Object.entries(IMPORTERS) as [ImportFormatId, (typeof IMPORTERS)[ImportFormatId]][]).map(([id, imp]) => (
                <option key={id} value={id}>
                  {imp.label}
                </option>
              ))}
            </select>
          </div>
          {format === "google-authenticator" && <MigrationScan disabled={busy} onContinue={(links) => void fromLinks(links)} />}
          <div className="field">
            <label htmlFor="import-file">{format === "google-authenticator" ? "Or a text file with the export links" : "File"}</label>
            <input
              id="import-file"
              key={format}
              type="file"
              accept={format === VAULT_EXPORT ? ".json,application/json" : IMPORTERS[format].accept}
              disabled={busy}
              onChange={onFile}
            />
            {busy && <p className="hint">Reading the file…</p>}
          </div>
        </div>
      )}

      {stage.s === "map" && (
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            setError(null);
            setBusy(true);
            const mine = job.current;
            try {
              await parse(mine, stage.text, stage.map);
            } catch (err) {
              if (job.current === mine) setError(describeError(err));
            } finally {
              if (job.current === mine) setBusy(false);
            }
          }}
        >
          <p className="hint">Choose what each column of your file holds. Columns set to &quot;Don&apos;t import&quot; are skipped.</p>
          <ul className="map-list">
            {stage.headers.map((h) => (
              <li key={h}>
                <span className="mono">{h}</span>
                <select
                  aria-label={`Column ${h}`}
                  value={stage.map[h] ?? ""}
                  onChange={(e) => {
                    const target = e.target.value as keyof GenericColumns | "";
                    // One column per field: choosing a field moves it away from any other column.
                    const next = Object.fromEntries(
                      Object.entries(stage.map).filter(([k, t]) => k !== h && t !== target),
                    ) as Record<string, keyof GenericColumns>;
                    if (target) next[h] = target;
                    setStage({ ...stage, map: next });
                  }}
                >
                  <option value="">Don&apos;t import</option>
                  {TARGET_FIELDS.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.label}
                    </option>
                  ))}
                </select>
              </li>
            ))}
          </ul>
          <div className="actions">
            <button type="submit" className="btn btn-primary" disabled={busy}>
              Continue
            </button>
            <button type="button" className="btn btn-quiet" onClick={reset}>
              Back
            </button>
          </div>
        </form>
      )}

      {stage.s === "password" && (
        <form onSubmit={(e) => open(e, stage.text)}>
          <p>This is an encrypted vault export. Enter the export password you chose when you made it.</p>
          {stage.memoryKiB > DEFAULT_KDF.memoryKiB && (
            <p className="notice notice-warn">
              This file needs {mb(stage.memoryKiB)} MB of memory to open. A phone or an old computer may run out.
            </p>
          )}
          <div className="field">
            <label htmlFor="import-export-pw">Export password</label>
            <SecretInput id="import-export-pw" value={exportPw} onChange={setExportPw} autoComplete="off" />
          </div>
          <div className="actions">
            <button type="submit" className="btn btn-primary" disabled={busy || exportPw === ""}>
              {busy ? "Opening…" : "Open file"}
            </button>
            <button type="button" className="btn btn-quiet" onClick={reset}>
              Back
            </button>
          </div>
        </form>
      )}

      {stage.s === "preview" && (
        <div>
          {(() => {
            const problem = quotaProblem(
              { items: view.items.length + view.unsupported.length, folders: view.folders.length },
              stage.result,
            );
            return problem ? (
              <p className="form-error" role="alert">
                {problem}
              </p>
            ) : null;
          })()}
          <p className="preview-count">
            {plural(stage.result.items.length, "item")}, {plural(stage.result.folders.length, "folder")},{" "}
            {plural(stage.result.warnings.length, "warning")}
          </p>
          {shared && withHistory(stage.result) > 0 && (
            <p className="hint">
              Earlier passwords (in {plural(withHistory(stage.result), "item")}) are left out: teammates get the current ones only.
            </p>
          )}
          {stage.result.warnings.length > 0 && (
            <ul className="warn-list" aria-label="Warnings">
              {stage.result.warnings.slice(0, MAX_WARNINGS_SHOWN).map((w, i) => (
                <li key={i}>{w}</li>
              ))}
              {stage.result.warnings.length > MAX_WARNINGS_SHOWN && (
                <li>…and {stage.result.warnings.length - MAX_WARNINGS_SHOWN} more.</li>
              )}
            </ul>
          )}
          <div className="actions">
            <button
              type="button"
              className="btn btn-primary"
              disabled={
                (stage.result.items.length === 0 && stage.result.folders.length === 0) ||
                quotaProblem(
                  { items: view.items.length + view.unsupported.length, folders: view.folders.length },
                  stage.result,
                ) !== null
              }
              onClick={() => start(stage.result)}
            >
              Import into {view.label}
            </button>
            <button type="button" className="btn btn-quiet" onClick={reset}>
              Cancel
            </button>
          </div>
        </div>
      )}

      {stage.s === "link" &&
        (() => {
          const { rows } = stage;
          const fresh = rows.filter((r) => r.choice.kind === "new");
          const quota = quotaProblem(
            { items: view.items.length + view.unsupported.length, folders: view.folders.length },
            { folders: [], items: fresh.map((r) => ({ payload: r.payload })), warnings: [] },
          );
          const blocked = rowProblems(rows, view.items).some((p) => p !== null);
          const linked = rows.filter((r) => r.choice.kind === "link").length;
          return (
            <div>
              {quota && (
                <p className="form-error" role="alert">
                  {quota}
                </p>
              )}
              <p className="preview-count">
                {plural(rows.length, "account")} found. Choose for each one whether it becomes a new item or its code
                is added to an item you already have.
              </p>
              {rows.length > 0 && (
                <LinkAccounts rows={rows} items={view.items} onChange={(next) => setStage({ ...stage, rows: next })} />
              )}
              {stage.warnings.length > 0 && (
                <ul className="warn-list" aria-label="Warnings">
                  {stage.warnings.slice(0, MAX_WARNINGS_SHOWN).map((w, i) => (
                    <li key={i}>{w}</li>
                  ))}
                </ul>
              )}
              <p className="hint">
                {plural(fresh.length, "new item")}, {plural(linked, "code")} added to existing items,{" "}
                {plural(rows.length - fresh.length - linked, "account")} left out.
              </p>
              <div className="actions">
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={blocked || quota !== null || fresh.length + linked === 0}
                  onClick={() => startLink(rows)}
                >
                  Import into {view.label}
                </button>
                <button type="button" className="btn btn-quiet" onClick={reset}>
                  Cancel
                </button>
              </div>
            </div>
          );
        })()}

      {stage.s === "linking" && (
        <p className="notice" role="status">
          Saving…
        </p>
      )}

      {stage.s === "running" && (
        <div>
          <label htmlFor="import-progress" className="label">
            Importing {progress.done} of {progress.total}
          </label>
          <progress id="import-progress" max={progress.total} value={progress.done} />
          <div className="actions">
            <button type="button" className="btn" onClick={() => abort.current?.abort()}>
              Stop
            </button>
          </div>
        </div>
      )}

      {stage.s === "syncing" && (
        <p className="notice" role="status">
          Saved on this device. Syncing with the server…
        </p>
      )}

      {stage.s === "done" && (
        <div>
          <p className="notice" role="status">
            {stage.outcome.linked !== undefined
              ? `Added ${plural(stage.outcome.linked, "two-factor code")} to existing items and created ${plural(stage.outcome.items, "new item")} in ${view.label}.`
              : stage.outcome.cancelled
              ? `Import stopped. ${stage.outcome.items} of ${plural(stage.outcome.totalItems, "item")} were imported and stay in ${view.label}.`
              : `Imported ${plural(stage.outcome.items, "item")} and ${plural(stage.outcome.folders, "folder")} into ${view.label}.`}
          </p>
          <p role="status">
            {stage.unsynced
              ? `${stage.outcome.items + stage.outcome.folders} saved on this device; not yet uploaded (offline or sync problem).`
              : `${stage.outcome.items + stage.outcome.folders} imported, ${stage.rejected} rejected by the server.`}
            {!stage.unsynced && stage.rejected > 0 && (
              <>
                {" "}
                <Link to={`/vault?rejected=1${view.team ? `&space=${encodeURIComponent(view.id)}` : ""}`}>
                  Review the refused changes
                </Link>
              </>
            )}
          </p>
          {stage.outcome.skipped.length > 0 && (
            <ul className="warn-list" aria-label="Skipped items">
              {stage.outcome.skipped.map((w, i) => (
                <li key={i}>{w}</li>
              ))}
            </ul>
          )}
          <div className="actions">
            <button type="button" className="btn" onClick={reset}>
              Import another file
            </button>
          </div>
        </div>
      )}

      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
