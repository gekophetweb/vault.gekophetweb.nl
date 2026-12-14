import { useEffect, useId, useState, type FormEvent } from "react";
import { newItemPayload, parseTotpInput, siteOrigin, type ItemPayload, type TotpConfig } from "@vault/core";
import { send, type BuiltOn, type FolderRow, type ItemRow, type VaultOption } from "../../../src/messages";
import { Generator } from "../components/Generator";
import { SecretInput } from "../components/SecretInput";
import { describeError } from "../errors";

type Url = ItemPayload["urls"][number];
type Key = { vault: string; id: string };

const MATCH_RULES: { value: Url["match"]; label: string }[] = [
  { value: "domain", label: "Same domain" },
  { value: "host", label: "Same host" },
  { value: "exact", label: "Exact address" },
  { value: "never", label: "Never" },
];

/** The host without a leading "www." (the default name of an item added from a page). */
function nameFromOrigin(origin: string | null): string {
  if (!origin) return "";
  try {
    return new URL(origin).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

type Draft = {
  name: string;
  username: string;
  password: string;
  urls: Url[];
  totp: TotpConfig | undefined;
  notes: string;
  favorite: boolean;
  vault: string;
  folderId: string | null;
};

function initialDraft(item: ItemRow | null, tabUrl: string | null, vaults: VaultOption[], vaultChoice: string): Draft {
  if (item) {
    const p = item.payload;
    return {
      name: p.name,
      username: p.username ?? "",
      password: p.password ?? "",
      urls: p.urls.map((u) => ({ ...u })),
      totp: p.totp,
      notes: p.notes ?? "",
      favorite: p.favorite,
      vault: item.vault,
      folderId: item.folderId,
    };
  }
  const origin = tabUrl ? siteOrigin(tabUrl) : null;
  return {
    name: nameFromOrigin(origin),
    username: "",
    password: "",
    urls: origin ? [{ url: origin, match: "host" }] : [],
    totp: undefined,
    notes: "",
    favorite: false,
    vault: vaultChoice !== "all" && vaults.some((v) => v.id === vaultChoice) ? vaultChoice : "personal",
    folderId: null,
  };
}

/** Folders as "Parent / Child" labels, in tree order. */
function folderLabels(folders: FolderRow[]): { id: string; label: string }[] {
  const byParent = new Map<string | null, FolderRow[]>();
  const ids = new Set(folders.map((f) => f.id));
  for (const f of folders) {
    const parent = f.parentId !== null && ids.has(f.parentId) ? f.parentId : null;
    byParent.set(parent, [...(byParent.get(parent) ?? []), f]);
  }
  const out: { id: string; label: string }[] = [];
  const walk = (parent: string | null, prefix: string, seen: Set<string>) => {
    for (const f of [...(byParent.get(parent) ?? [])].sort((a, b) => a.name.localeCompare(b.name))) {
      if (seen.has(f.id)) continue;
      out.push({ id: f.id, label: prefix + f.name });
      walk(f.id, `${prefix}${f.name} / `, new Set(seen).add(f.id));
    }
  };
  walk(null, "", new Set());
  return out;
}

/** The version of the item this form was opened on: a change made elsewhere since then becomes a conflict copy. */
const builtOnOf = (r: ItemRow): BuiltOn => ({
  id: r.id,
  revision: r.revision,
  version: r.version,
  updatedAt: r.updatedAt,
  folderId: r.folderId,
  payload: r.payload,
});

const opt = (s: string) => (s === "" ? undefined : s);

/**
 * Add (`target` null) or edit an item. The fields start from the item once, when the form opens;
 * `item` is the live row afterwards, used only to notice that the item is gone; saves carry the
 * opening row as `builtOn`. The password history entry for a changed password
 * is added by the vault client when it saves (it compares with the stored item).
 */
export function ItemForm({
  target,
  item,
  tabUrl,
  vaults,
  vaultChoice,
  onBack,
  onSaved,
}: {
  target: Key | null;
  item: ItemRow | null;
  tabUrl: string | null;
  vaults: VaultOption[];
  vaultChoice: string;
  onBack: () => void;
  onSaved: (saved: Key) => void;
}) {
  const uid = useId();
  const [start] = useState(() => item);
  const [vaultName] = useState(() => item?.vaultName ?? "");
  const [draft, setDraft] = useState<Draft>(() => initialDraft(item, tabUrl, vaults, vaultChoice));
  const [totpInput, setTotpInput] = useState("");
  const [folders, setFolders] = useState<FolderRow[]>([]);
  const [folderError, setFolderError] = useState<string | null>(null);
  const [reveal, setReveal] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const editing = target !== null;
  const unavailable = editing && item === null;
  const set = (patch: Partial<Draft>) => setDraft((d) => ({ ...d, ...patch }));

  useEffect(() => {
    let live = true;
    setFolderError(null);
    send<FolderRow[]>({ type: "folders", vault: draft.vault }).then(
      (f) => live && setFolders(Array.isArray(f) ? f : []),
      (e) => {
        if (!live) return;
        setFolders([]);
        setFolderError(describeError(e));
      },
    );
    return () => {
      live = false;
    };
  }, [draft.vault]);

  const options = folderLabels(folders);
  const folderKnown = draft.folderId === null || options.some((o) => o.id === draft.folderId);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (saving || unavailable) return;
    if (!draft.name.trim()) {
      setError("Give the item a name.");
      return;
    }
    let totp = draft.totp;
    if (totpInput.trim()) {
      try {
        totp = parseTotpInput(totpInput);
      } catch {
        setError("That isn't a valid setup key or otpauth:// link.");
        return;
      }
    }
    // Everything not edited here (custom fields, history, unknown keys) comes from the item as it was
    // when the form opened, the same snapshot the edited fields started from.
    const payload = newItemPayload({
      ...start?.payload,
      name: draft.name.trim(),
      username: opt(draft.username),
      password: opt(draft.password),
      urls: draft.urls.filter((u) => u.url.trim() !== "").map((u) => ({ ...u, url: u.url.trim() })),
      totp,
      notes: opt(draft.notes),
      favorite: draft.favorite,
    });
    setSaving(true);
    setError(null);
    try {
      const saved = await send<string>({ type: "saveItem", id: target?.id ?? null, vault: draft.vault, folderId: draft.folderId, payload, ...(start ? { builtOn: builtOnOf(start) } : {}) });
      onSaved({ vault: draft.vault, id: typeof saved === "string" ? saved : (target?.id ?? "") });
    } catch (err) {
      setError(describeError(err));
      setSaving(false);
    }
  };

  return (
    <main className="screen">
      <header className="detail-head">
        <button type="button" className="link" onClick={onBack}>
          Back
        </button>
        <h1>{editing ? "Edit item" : "Add item"}</h1>
      </header>

      {unavailable && (
        <p className="notice" role="status">
          This item was removed or is unavailable.
        </p>
      )}

      <form onSubmit={submit} noValidate>
        <div className="field">
          <label htmlFor={`${uid}-name`}>Name</label>
          <input id={`${uid}-name`} value={draft.name} maxLength={500} onChange={(e) => set({ name: e.target.value })} />
        </div>

        {editing ? (
          <div className="field">
            <span className="label">Vault</span>
            <span>{vaultName}</span>
          </div>
        ) : (
          <div className="field">
            <label htmlFor={`${uid}-vault`}>Vault</label>
            <select id={`${uid}-vault`} value={draft.vault} onChange={(e) => set({ vault: e.target.value, folderId: null })}>
              {/* Grouped by kind: a team can have any name, "My vault" too. */}
              {[
                { label: "Your vaults", list: vaults.filter((v) => v.kind !== "team") },
                { label: "Teams", list: vaults.filter((v) => v.kind === "team") },
              ]
                .filter((g) => g.list.length > 0)
                .map((g) => (
                  <optgroup key={g.label} label={g.label}>
                    {g.list.map((v) => (
                      <option key={v.id} value={v.id}>
                        {v.kind === "team" ? `Team: ${v.name}` : v.name}
                      </option>
                    ))}
                  </optgroup>
                ))}
            </select>
            {vaults.find((v) => v.id === draft.vault)?.kind === "team" && <span className="hint">Everyone in this team can see it.</span>}
          </div>
        )}

        <div className="field">
          <label htmlFor={`${uid}-folder`}>Folder</label>
          <select id={`${uid}-folder`} value={draft.folderId ?? ""} onChange={(e) => set({ folderId: e.target.value === "" ? null : e.target.value })}>
            <option value="">No folder</option>
            {!folderKnown && <option value={draft.folderId ?? ""}>Current folder</option>}
            {options.map((o) => (
              <option key={o.id} value={o.id}>
                {o.label}
              </option>
            ))}
          </select>
          {folderError && <span className="hint">{folderError}</span>}
        </div>

        <div className="field">
          <label htmlFor={`${uid}-user`}>Username</label>
          <input id={`${uid}-user`} value={draft.username} autoComplete="off" spellCheck={false} onChange={(e) => set({ username: e.target.value })} />
        </div>

        <div className="field">
          <label htmlFor={`${uid}-pw`}>Password</label>
          <div className="input-row">
            <SecretInput id={`${uid}-pw`} className="mono" value={draft.password} reveal={reveal} autoComplete="new-password" onChange={(password) => set({ password })} />
            <button type="button" className="btn btn-small" aria-pressed={reveal} aria-label={reveal ? "Hide password" : "Show password"} onClick={() => setReveal(!reveal)}>
              {reveal ? "Hide" : "Show"}
            </button>
            <button type="button" className="btn btn-small" aria-expanded={generating} onClick={() => setGenerating(!generating)}>
              Generate
            </button>
          </div>
          {generating && (
            <Generator
              onUse={(v) => {
                set({ password: v });
                setGenerating(false);
              }}
            />
          )}
        </div>

        <div className="field">
          <label htmlFor={`${uid}-totp`}>Two-factor secret</label>
          {draft.totp && (
            <p className="hint">
              A secret is saved. Paste a new one to replace it.{" "}
              <button type="button" className="link" aria-label="Remove two-factor secret" onClick={() => set({ totp: undefined })}>
                Remove
              </button>
            </p>
          )}
          <SecretInput id={`${uid}-totp`} className="mono" value={totpInput} placeholder="Setup key or otpauth:// link" onChange={setTotpInput} />
        </div>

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
              <select
                aria-label={`Match rule ${i + 1}`}
                value={u.match}
                onChange={(e) => set({ urls: draft.urls.map((x, j) => (j === i ? { ...x, match: e.target.value as Url["match"] } : x)) })}
              >
                {MATCH_RULES.map((r) => (
                  <option key={r.value} value={r.value}>
                    {r.label}
                  </option>
                ))}
              </select>
              <button type="button" className="btn btn-small" aria-label={`Remove website ${i + 1}`} onClick={() => set({ urls: draft.urls.filter((_, j) => j !== i) })}>
                Remove
              </button>
            </div>
          ))}
          <button type="button" className="btn btn-small" onClick={() => set({ urls: [...draft.urls, { url: "", match: "host" }] })}>
            Add website
          </button>
        </div>

        <div className="field">
          <label htmlFor={`${uid}-notes`}>Notes</label>
          <textarea id={`${uid}-notes`} rows={3} value={draft.notes} onChange={(e) => set({ notes: e.target.value })} />
        </div>

        <label className="check form-check">
          <input type="checkbox" checked={draft.favorite} onChange={(e) => set({ favorite: e.target.checked })} />
          Favourite
        </label>

        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <div className="actions">
          <button type="submit" className="btn btn-primary" disabled={saving || unavailable}>
            {saving ? "Saving…" : "Save"}
          </button>
          <button type="button" className="btn" onClick={onBack}>
            Cancel
          </button>
        </div>
      </form>
    </main>
  );
}
