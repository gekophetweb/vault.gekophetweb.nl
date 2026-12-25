import { useEffect, useState, type ReactNode } from "react";
import { browser } from "wxt/browser";
import { send, type FolderRow, type ItemRow } from "../../../src/messages";
import { CopyButton } from "../components/CopyButton";
import { FillControl } from "../components/FillControl";
import { TotpCode } from "../components/TotpCode";
import { describeError } from "../errors";
import { webUrl } from "../web-url";

function Field({ label, children, copy }: { label: string; children: ReactNode; copy?: { label: string; value: string } }) {
  return (
    <div className="detail-field">
      <span className="detail-label">{label}</span>
      <div className="detail-value">
        <span className="detail-text">{children}</span>
        {copy && <CopyButton label={copy.label} value={() => copy.value} />}
      </div>
    </div>
  );
}

/** A secret shown as dots until the user asks to see it. */
function Secret({ label, copyLabel, value }: { label: string; copyLabel: string; value: string }) {
  const [shown, setShown] = useState(false);
  return (
    <Field label={label} copy={{ label: copyLabel, value }}>
      <span className="mono-text">{shown ? value : "••••••••"}</span>{" "}
      <button type="button" className="link" onClick={() => setShown((s) => !s)}>
        {shown ? `Hide ${label.toLowerCase()}` : `Show ${label.toLowerCase()}`}
      </button>
    </Field>
  );
}

export function ItemDetail({
  row,
  tabUrl,
  tabId,
  onBack,
  onEdit,
  now,
}: {
  row: ItemRow;
  /** Null when the current tab is not a web page. */
  tabUrl: string | null;
  tabId: number | undefined;
  onBack: () => void;
  onEdit: () => void;
  now?: () => number;
}) {
  const { payload } = row;
  const [folder, setFolder] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!row.folderId) return;
    let live = true;
    send<FolderRow[]>({ type: "folders", vault: row.vault }).then(
      (folders) => {
        if (live && Array.isArray(folders)) setFolder(folders.find((f) => f.id === row.folderId)?.name ?? null);
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [row.folderId, row.vault]);

  const openUrl = payload.urls[0] ? webUrl(payload.urls[0].url) : null;
  async function remove() {
    try {
      await send({ type: "deleteItem", id: row.id, vault: row.vault });
      onBack();
    } catch (e) {
      setError(describeError(e));
    }
  }

  return (
    <main className="screen">
      <button type="button" className="link" onClick={onBack}>
        Back
      </button>
      <h1>{payload.name}</h1>
      <div className="detail-actions">
        {tabUrl !== null && tabId !== undefined && <FillControl row={{ id: row.id, vault: row.vault, name: payload.name }} tabId={tabId} />}
        {openUrl && (
          <button
            type="button"
            className="btn btn-small"
            aria-describedby="open-host"
            onClick={() => void browser.tabs.create({ url: openUrl })}
          >
            Open
          </button>
        )}
        <button type="button" className="btn btn-small" onClick={onEdit}>
          Edit
        </button>
        <button type="button" className="btn btn-small btn-danger" onClick={() => setConfirmDelete(true)}>
          Delete
        </button>
      </div>
      {/* The host as the browser reads it: the address below is shown as it was typed, by whoever shared the item. */}
      {openUrl && (
        <p id="open-host" className="hint">
          Opens {new URL(openUrl).hostname}
        </p>
      )}
      {confirmDelete && (
        <div className="fill-ask" role="alertdialog" aria-label="Delete item">
          <p>Move this item to the trash?</p>
          <button type="button" className="btn btn-small btn-danger" onClick={() => void remove()}>
            Move to trash
          </button>
          <button type="button" className="btn btn-small" onClick={() => setConfirmDelete(false)}>
            Cancel
          </button>
        </div>
      )}
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      <Field label="Vault">{row.vaultName}</Field>
      {folder && <Field label="Folder">{folder}</Field>}
      {payload.username && (
        <Field label="Username" copy={{ label: "Copy username", value: payload.username }}>
          {payload.username}
        </Field>
      )}
      {payload.password && <Secret label="Password" copyLabel="Copy password" value={payload.password} />}
      {payload.totp && (
        <div className="detail-field">
          <span className="detail-label">One-time code</span>
          <TotpCode config={payload.totp} now={now} />
        </div>
      )}
      {payload.urls.length > 0 && (
        <Field label="Websites">
          {payload.urls.map((u, i) => (
            <span key={i} className="detail-url">
              {u.url}
            </span>
          ))}
        </Field>
      )}
      {payload.notes && <Field label="Notes">{payload.notes}</Field>}
      {payload.fields.map((f, i) =>
        f.hidden ? (
          <Secret key={i} label={f.name} copyLabel={`Copy ${f.name}`} value={f.value} />
        ) : (
          <Field key={i} label={f.name} copy={{ label: `Copy ${f.name}`, value: f.value }}>
            {f.value}
          </Field>
        ),
      )}
    </main>
  );
}
