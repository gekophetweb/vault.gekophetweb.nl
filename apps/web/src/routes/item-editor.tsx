import { useId, useMemo, useRef, useState, type FormEvent } from "react";
import { Link, useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { newItemPayload, parseTotpInput, type ItemPayload, type TotpConfig } from "@vault/core";
import { CONFLICT_FIELD, type DecryptedItem } from "@vault/vault-client";
import { CopyButton } from "../components/CopyButton";
import { folderOptions } from "../components/FolderTree";
import { itemPath } from "../components/ItemList";
import { MoveToTeam, targetNoun } from "../components/MoveToTeam";
import { PasswordField } from "../components/PasswordField";
import { QrScanner } from "../components/QrScanner";
import { SecretInput } from "../components/SecretInput";
import { TotpCode } from "../components/TotpCode";
import { describeError } from "../errors";
import { decodeQrImage, totpFromQrText } from "../qr";
import { ALL_SPACES, ITEM_SPACE, PERSONAL, spaceSearch, useSession, useSpaceParam, useSpaces, type SpaceView } from "../session-context";

type Url = ItemPayload["urls"][number];
type Field = ItemPayload["fields"][number];

type Draft = {
  name: string;
  username: string;
  password: string;
  urls: Url[];
  totp: TotpConfig | undefined;
  notes: string;
  fields: Field[];
  favorite: boolean;
  folderId: string | null;
};

/** The field that marks a conflict copy. One that marks nothing stays in the form: a member could fill the item with it. */
const conflictMark = (item: DecryptedItem | null) =>
  item?.conflictOf === undefined ? undefined : item.payload.fields.find((f) => f.name === CONFLICT_FIELD);

function toDraft(item: DecryptedItem | null, folderId: string | null): Draft {
  const p = item?.payload;
  return {
    name: p?.name ?? "",
    username: p?.username ?? "",
    password: p?.password ?? "",
    urls: p ? p.urls.map((u) => ({ ...u })) : [],
    totp: p?.totp,
    notes: p?.notes ?? "",
    fields: p ? p.fields.filter((f) => f !== conflictMark(item)).map((f) => ({ ...f })) : [],
    favorite: p?.favorite ?? false,
    folderId: item ? item.folderId : folderId,
  };
}

/** The payload to save: the edited fields on top of the stored payload (unknown keys survive). */
function toPayload(d: Draft, item: DecryptedItem | null): ItemPayload {
  const base = item?.payload;
  const mark = conflictMark(item);
  const opt = (s: string) => (s === "" ? undefined : s);
  return newItemPayload({
    ...base,
    name: d.name.trim(),
    username: opt(d.username),
    password: opt(d.password),
    urls: d.urls.filter((u) => u.url.trim() !== "").map((u) => ({ ...u, url: u.url.trim() })),
    totp: d.totp,
    notes: opt(d.notes),
    fields: [...(mark ? [mark] : []), ...d.fields.filter((f) => f.name.trim() !== "" || f.value !== "")],
    favorite: d.favorite,
  });
}

/** What can be done with an item this app can't open: into the trash and back (security audit 2026-12-28, thirteenth round). */
function UnopenedItem({ view, item }: { view: SpaceView; item: SpaceView["unsupported"][number] }) {
  const session = useSession();
  const [error, setError] = useState<string | null>(null);
  const act = async (what: (id: string) => Promise<void>) => {
    setError(null);
    try {
      await what(item.id);
      session.noteWrite();
    } catch (e) {
      setError(describeError(e));
    }
  };
  return (
    <>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      <p>
        {item.deletedAt === null ? (
          <button type="button" className="btn btn-quiet danger" onClick={() => void act((i) => view.vault.deleteItem(i))}>
            Move to trash
          </button>
        ) : (
          <>
            It is in the trash.{" "}
            <button type="button" className="btn btn-small" onClick={() => void act((i) => view.vault.restoreItem(i))}>
              Restore
            </button>
          </>
        )}
      </p>
    </>
  );
}

function TotpEditor({ value, onChange }: { value: TotpConfig | undefined; onChange: (v: TotpConfig | undefined) => void }) {
  const id = useId();
  const fileRef = useRef<HTMLInputElement>(null);
  const [editing, setEditing] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [reading, setReading] = useState(false);
  const [input, setInput] = useState("");
  const [error, setError] = useState<string | null>(null);

  const accept = (config: TotpConfig) => {
    onChange(config);
    setError(null);
    setInput("");
    setScanning(false);
    setEditing(false);
  };

  const apply = () => {
    if (!input.trim()) {
      setError(null);
      return;
    }
    try {
      accept(parseTotpInput(input));
    } catch {
      setError("That isn't a valid setup key or otpauth:// link.");
    }
  };

  const fromQrText = (text: string) => {
    const r = totpFromQrText(text);
    if (r.ok) accept(r.config);
    else {
      setScanning(false);
      setError(r.error);
    }
  };

  const fromImage = async (blob: Blob) => {
    setReading(true);
    setError(null);
    try {
      const text = await decodeQrImage(blob);
      if (text) fromQrText(text);
      else setError("No QR code was found in that image. Try a sharper or tighter crop.");
    } catch {
      setError("That image couldn't be read.");
    } finally {
      setReading(false);
    }
  };

  if (value && !editing) {
    return (
      <div className="field">
        <span className="label">Two-factor code</span>
        <TotpCode config={value} />
        <div className="actions actions-tight">
          <button type="button" className="btn btn-small btn-quiet" onClick={() => setEditing(true)}>
            Replace secret
          </button>
          <button type="button" className="btn btn-small btn-quiet danger" onClick={() => onChange(undefined)}>
            Remove
          </button>
        </div>
      </div>
    );
  }
  return (
    <div className="field">
      <label htmlFor={id}>Two-factor secret</label>
      <div className="input-row">
        <SecretInput
          id={id}
          className="mono"
          value={input}
          onChange={setInput}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              apply();
            }
          }}
          onPaste={(e) => {
            const image = [...e.clipboardData.files].find((f) => f.type.startsWith("image/"));
            if (image) {
              e.preventDefault();
              void fromImage(image);
            }
          }}
          placeholder="Setup key or otpauth:// link"
        />
        <button type="button" className="btn" disabled={!input.trim()} onClick={apply}>
          Add
        </button>
      </div>
      <div className="actions actions-tight">
        <button
          type="button"
          className="btn btn-small"
          aria-pressed={scanning}
          onClick={() => {
            setError(null);
            setScanning((s) => !s);
          }}
        >
          {scanning ? "Stop scanning" : "Scan QR code"}
        </button>
        <button type="button" className="btn btn-small" disabled={reading} onClick={() => fileRef.current?.click()}>
          {reading ? "Reading image…" : "Upload QR image"}
        </button>
        <input
          ref={fileRef}
          type="file"
          accept="image/*"
          hidden
          aria-label="QR code image"
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (file) void fromImage(file);
          }}
        />
      </div>
      {scanning && <QrScanner onScan={fromQrText} />}
      {error ? (
        <p className="field-error" role="alert">
          {error}
        </p>
      ) : (
        !scanning && (
          <p className="hint">
            Scan the site&apos;s QR code, upload or paste a screenshot of it, or paste the text key shown next to it.
            Codes are generated on this device.
          </p>
        )
      )}
      {value && (
        <button
          type="button"
          className="btn btn-small btn-quiet"
          onClick={() => {
            setScanning(false);
            setEditing(false);
          }}
        >
          Keep the current secret
        </button>
      )}
    </div>
  );
}

function History({ entries }: { entries: ItemPayload["passwordHistory"] }) {
  const [shown, setShown] = useState<number | null>(null);
  if (entries.length === 0) return null;
  return (
    <details className="history">
      <summary>Password history ({entries.length})</summary>
      <ul>
        {entries.map((h, i) => (
          <li key={`${h.changedAt}-${i}`}>
            <span className="mono">{shown === i ? h.password : "••••••••••"}</span>
            <span className="hint">until {new Date(h.changedAt).toLocaleString()}</span>
            <button type="button" className="btn btn-small btn-quiet" onClick={() => setShown(shown === i ? null : i)}>
              {shown === i ? "Hide" : "Show"}
            </button>
            <CopyButton className="btn-small" label="Copy old password" value={() => h.password} />
          </li>
        ))}
      </ul>
    </details>
  );
}

export function ItemEditorRoute() {
  const { id } = useParams();
  const [params] = useSearchParams();
  const space = params.get(ITEM_SPACE) ?? params.get("space") ?? "";
  return <ItemEditor key={`${space}:${id ?? "new"}`} id={id ?? null} />;
}

/**
 * The space an item lives in: the one its link names (`inParam` under All items, else `?space=`), and no other. A member
 * of another team can give an item there the same id: falling back to it once the item goes from its own space would put
 * what the user types into that team (security review 2026-12-23). Under All items a link that names none finds the item
 * wherever it is. A new item goes to the `?space=` team, else to the personal vault; the editor settles on it at the start.
 */
function ownerOf(spaces: readonly SpaceView[] | null, id: string | null, spaceParam: string, inParam: string | null): SpaceView | null {
  if (!spaces) return null;
  if (id) {
    const holds = (s: SpaceView) => s.items.some((i) => i.id === id) || s.unsupported.some((u) => u.id === id);
    const named = spaceParam === ALL_SPACES ? inParam : spaceParam;
    return (named === null ? spaces.find(holds) : spaces.find((s) => s.id === named)) ?? null;
  }
  return spaces.find((s) => s.id === spaceParam) ?? spaces[0] ?? null;
}

function ItemEditor({ id }: { id: string | null }) {
  const session = useSession();
  const spaces = useSpaces();
  const spaceParam = useSpaceParam();
  const [params] = useSearchParams();
  // Settled once the item is found: from then on it is the one in that space, also when the link names none. A new item
  // stays with the space its draft started in: when a team went, it would be saved to My vault, and the other way round
  // when one came back (security review 2026-12-23, fourth round).
  const [opened, setOpened] = useState<string | null>(null);
  const [label, setLabel] = useState<string | null>(null);
  const view = opened === null ? ownerOf(spaces, id, spaceParam, params.get(ITEM_SPACE)) : (spaces?.find((s) => s.id === opened) ?? null);
  if (view && opened === null) {
    setOpened(view.id);
    setLabel(view.label);
  }
  const navigate = useNavigate();
  const location = useLocation();
  const item = (id && view?.items.find((i) => i.id === id)) || null;
  const filterFolder = params.get("folder");
  const startFolder =
    filterFolder && view?.folders.some((f) => f.id === filterFolder && f.deletedAt === null) ? filterFolder : null;
  const [draft, setDraft] = useState<Draft>(() => toDraft(item, startFolder));
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState<Draft>(() => toDraft(item, startFolder));
  // The version of the item this draft was built from. Saves pass it as `builtOn`, so a change
  // made elsewhere while the editor was open becomes a conflict copy instead of being overwritten.
  const [start, setStart] = useState<DecryptedItem | null>(item);
  const options = useMemo(() => folderOptions(view?.folders ?? []), [view?.folders]);
  const uid = useId();
  const [moving, setMoving] = useState(false);
  const [moveBusy, setMoveBusy] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  const [copying, setCopying] = useState(false);
  const copyBusy = useRef(false); // a double click must make one copy (state lags a render)

  if (!spaces) return null;
  const teams = spaces.flatMap((s) => (s.team ? [s.team] : []));
  const account = session.account;

  if (!view && !id) {
    return (
      <section className="detail">
        <h2>New item</h2>
        <p role="alert">
          {label ?? "The vault of this new item"} isn&apos;t available on this device any more, so it can&apos;t be saved there. What you typed
          comes back when it does, as long as you stay on this page.
        </p>
        <Link to="/vault">Back to the list</Link>
      </section>
    );
  }

  if (!view || (id && !item)) {
    const unsupported = view?.unsupported.find((u) => u.id === id);
    return (
      <section className="detail">
        <h2>{unsupported ? "This item can't be opened here" : "Item not found"}</h2>
        <p>
          {unsupported?.reason === "unsupported_payload"
            ? "It was created by a newer version of the app. Update the app to view or edit it. It stays in your vault unchanged."
            : unsupported
              ? "It could not be decrypted on this device. It stays in your vault unchanged."
              : "It may have been deleted on another device."}
        </p>
        {view && unsupported && <UnopenedItem view={view} item={unsupported} />}
        <Link to={{ pathname: "/vault", search: location.search }}>Back to the list</Link>
      </section>
    );
  }

  const vault = view.vault;
  const set = (patch: Partial<Draft>) => setDraft((d) => ({ ...d, ...patch }));
  const dirty = JSON.stringify(draft) !== JSON.stringify(saved);
  const inTrash = item?.deletedAt != null;
  const rejection = item?.localOnly ? vault.rejected().find((r) => r.id === item.id) : undefined;
  const changedElsewhere = !!(item && start && item.version !== start.version);
  const current = (itemId: string) => vault.items().find((i) => i.id === itemId) ?? null;

  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (!draft.name.trim()) {
      setError("Give the item a name.");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const newId = await vault.saveItem(
        id,
        toPayload(draft, item),
        draft.folderId,
        start ? { builtOn: start } : {},
      );
      session.noteWrite();
      setSaved(draft);
      setStart(current(newId));
      if (!id) {
        // A link to a team that is gone made the item in My vault: kept, that team would be looked in for it.
        const search = new URLSearchParams(location.search);
        if (view.id === PERSONAL && spaceParam !== ALL_SPACES) search.delete("space");
        navigate({ pathname: itemPath(newId), search: search.toString() }, { replace: true });
      }
    } catch (err) {
      setError(describeError(err));
    } finally {
      setSaving(false);
    }
  };

  const moveTo = async (folderId: string | null) => {
    if (!item) {
      set({ folderId });
      return;
    }
    // A move saves the stored payload as it is now; the draft keeps its own base unless it was current.
    const draftWasCurrent = start?.version === item.version;
    try {
      await vault.saveItem(item.id, item.payload, folderId);
      session.noteWrite();
      if (draftWasCurrent) setStart(current(item.id));
      setDraft((d) => ({ ...d, folderId }));
      setSaved((s) => ({ ...s, folderId }));
    } catch (err) {
      setError(describeError(err));
    }
  };

  const trash = async () => {
    if (!item) return;
    try {
      await vault.deleteItem(item.id);
      session.noteWrite();
      navigate({ pathname: "/vault", search: location.search });
    } catch (err) {
      setError(describeError(err));
    }
  };

  const restore = async () => {
    if (!item) return;
    try {
      await vault.restoreItem(item.id);
      session.noteWrite();
    } catch (err) {
      setError(describeError(err));
    }
  };

  return (
    <section className="detail" aria-labelledby={`${uid}-title`}>
      <div className="detail-head">
        <Link className="back" to={{ pathname: "/vault", search: location.search }}>
          ‹ All items
        </Link>
        <h2 id={`${uid}-title`}>{id ? draft.name || "Untitled" : "New item"}</h2>
        <button
          type="button"
          className={`btn btn-icon btn-quiet star ${draft.favorite ? "on" : ""}`}
          aria-pressed={draft.favorite}
          aria-label="Favourite"
          onClick={() => set({ favorite: !draft.favorite })}
        >
          {draft.favorite ? "★" : "☆"}
        </button>
      </div>

      {changedElsewhere && (
        <p className="notice notice-warn" role="status">
          This item was changed on another device. Saving will keep both versions.
        </p>
      )}
      {item?.conflictOf && (
        <p className="notice notice-warn">
          This is a conflict copy. It keeps your edit that clashed with a change made on another device.{" "}
          <Link to={{ pathname: itemPath(item.conflictOf), search: location.search }}>Open the original</Link>
        </p>
      )}
      {rejection && (
        <p className="notice notice-danger">
          Not synced: the server refused this change ({rejection.message}). Edit and save it again, or discard it from the
          sync status.
        </p>
      )}
      {inTrash && (
        <p className="notice">
          This item is in the trash.{" "}
          <button type="button" className="link" onClick={restore}>
            Restore it
          </button>
        </p>
      )}

      {item && !inTrash && account && (
        <div className="item-share">
          {view.id === PERSONAL ? (
            teams.length > 0 &&
            !moving && (
              <button type="button" className="btn btn-small" disabled={dirty} onClick={() => setMoving(true)}>
                Move to {targetNoun(teams)}…
              </button>
            )
          ) : (
            <button
              type="button"
              className="btn btn-small"
              disabled={copying}
              onClick={async () => {
                if (copyBusy.current) return;
                copyBusy.current = true;
                setCopying(true);
                setError(null);
                try {
                  setCopied(await account.copyToPersonal(item.id, view.id));
                  session.noteWrite();
                } catch (err) {
                  setError(describeError(err));
                } finally {
                  copyBusy.current = false;
                  setCopying(false);
                }
              }}
            >
              Copy to my vault
            </button>
          )}
          {view.id === PERSONAL && dirty && teams.length > 0 && (
            <span className="hint">Save or discard your changes before moving the item.</span>
          )}
          {copied && (
            <p className="notice" role="status">
              <span>Copied to your vault.</span> <Link to={{ pathname: itemPath(copied), search: "" }}>Open the copy</Link>
            </p>
          )}
          {moving && (
            <MoveToTeam
              account={account}
              itemId={item.id}
              teams={teams}
              blocked={dirty}
              onBusy={setMoveBusy}
              onCancel={() => setMoving(false)}
              onMoved={(teamId) => {
                setMoving(false);
                setMoveBusy(false);
                session.noteWrite();
                const moved = spaces.find((s) => s.id === teamId)?.vault.items().find((i) => i.id === item.id) ?? null;
                if (moved) setStart(moved);
                navigate({ pathname: itemPath(item.id), search: spaceSearch(teamId) }, { replace: true });
              }}
            />
          )}
        </div>
      )}

      <form onSubmit={save} className="editor" noValidate>
        <fieldset disabled={inTrash || moveBusy}>
          <div className="field">
            <span className="label">Vault</span>
            <span>{view.label}</span>
            {view.team?.kind === "team" && <p className="hint">Everyone in this team can see it.</p>}
          </div>
          <div className="field">
            <label htmlFor={`${uid}-name`}>Name</label>
            <input id={`${uid}-name`} value={draft.name} onChange={(e) => set({ name: e.target.value })} maxLength={500} />
          </div>
          <div className="field">
            <label htmlFor={`${uid}-folder`}>{item ? "Move to" : "Folder"}</label>
            <select
              id={`${uid}-folder`}
              value={draft.folderId ?? ""}
              onChange={(e) => void moveTo(e.target.value === "" ? null : e.target.value)}
            >
              <option value="">No folder</option>
              {options.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.label}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor={`${uid}-user`}>Username</label>
            <div className="input-row">
              <input
                id={`${uid}-user`}
                value={draft.username}
                autoComplete="off"
                spellCheck={false}
                onChange={(e) => set({ username: e.target.value })}
              />
              <CopyButton label="Copy username" value={() => draft.username} />
            </div>
          </div>
          <PasswordField label="Password" value={draft.password} onChange={(password) => set({ password })} />

          <TotpEditor value={draft.totp} onChange={(totp) => set({ totp })} />

          <div className="field">
            <span className="label">Websites</span>
            {draft.urls.map((u, i) => (
              <div className="input-row" key={i}>
                <input
                  aria-label={`Website ${i + 1}`}
                  value={u.url}
                  inputMode="url"
                  spellCheck={false}
                  placeholder="https://example.com"
                  onChange={(e) => set({ urls: draft.urls.map((x, j) => (j === i ? { ...x, url: e.target.value } : x)) })}
                />
                <button
                  type="button"
                  className="btn btn-quiet"
                  aria-label={`Remove website ${i + 1}`}
                  onClick={() => set({ urls: draft.urls.filter((_, j) => j !== i) })}
                >
                  Remove
                </button>
              </div>
            ))}
            <button
              type="button"
              className="btn btn-small btn-quiet"
              onClick={() => set({ urls: [...draft.urls, { url: "", match: "host" }] })}
            >
              Add website
            </button>
          </div>

          <div className="field">
            <label htmlFor={`${uid}-notes`}>Notes</label>
            <textarea id={`${uid}-notes`} rows={4} value={draft.notes} onChange={(e) => set({ notes: e.target.value })} />
          </div>

          <div className="field">
            <span className="label">Custom fields</span>
            {draft.fields.map((f, i) => {
              const patch = (p: Partial<Field>) =>
                set({ fields: draft.fields.map((x, j) => (j === i ? { ...x, ...p } : x)) });
              return (
                <div className="custom-field" key={i}>
                  <input aria-label={`Field ${i + 1} name`} placeholder="Name" value={f.name} onChange={(e) => patch({ name: e.target.value })} />
                  {f.hidden ? (
                    <SecretInput aria-label={`Field ${i + 1} value`} placeholder="Value" value={f.value} onChange={(value) => patch({ value })} />
                  ) : (
                    <input aria-label={`Field ${i + 1} value`} placeholder="Value" value={f.value} onChange={(e) => patch({ value: e.target.value })} />
                  )}
                  <label className="check">
                    <input type="checkbox" checked={f.hidden} onChange={(e) => patch({ hidden: e.target.checked })} />
                    Hidden
                  </label>
                  <CopyButton className="btn-small" label={`Copy field ${i + 1}`} value={() => f.value} />
                  <button
                    type="button"
                    className="btn btn-small btn-quiet"
                    aria-label={`Remove field ${i + 1}`}
                    onClick={() => set({ fields: draft.fields.filter((_, j) => j !== i) })}
                  >
                    Remove
                  </button>
                </div>
              );
            })}
            <button
              type="button"
              className="btn btn-small btn-quiet"
              onClick={() => set({ fields: [...draft.fields, { name: "", value: "", hidden: false }] })}
            >
              Add field
            </button>
          </div>

          {item && <History entries={item.payload.passwordHistory} />}
        </fieldset>

        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        {!inTrash && (
          <div className="editor-bar">
            <button type="submit" className="btn btn-primary" disabled={saving || (!!id && !dirty)}>
              {saving ? "Saving…" : id ? "Save changes" : "Save item"}
            </button>
            {(dirty || changedElsewhere) && id && (
              <button
                type="button"
                className="btn btn-quiet"
                onClick={() => {
                  // Start over from the item as it is now (including changes made elsewhere).
                  const fresh = toDraft(item, startFolder);
                  setDraft(fresh);
                  setSaved(fresh);
                  setStart(item);
                }}
              >
                Discard changes
              </button>
            )}
            {item && (
              <button type="button" className="btn btn-quiet danger push" onClick={trash}>
                Move to trash
              </button>
            )}
          </div>
        )}
      </form>
    </section>
  );
}
