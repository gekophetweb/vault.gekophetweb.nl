import { ImportError, VaultError, type ExportData, type GenericColumns, type ImportFormatId, type ImportResult } from "@vault/core";
import { ITEM_TOO_LARGE, type Vault } from "@vault/vault-client";
// The server's per-user caps (rows that are not purged yet, trash included).
import { MAX_FOLDERS_PER_USER, MAX_ITEMS_PER_USER } from "@vault/api-client";

/** Formats that are binary files (a zip); everything else is read as text. */
const BINARY_FORMATS: ReadonlySet<string> = new Set<ImportFormatId>(["1password-1pux"]);

export const isBinaryFormat = (id: string): boolean => BINARY_FORMATS.has(id);

/** FileReader instead of Blob.arrayBuffer(): it exists in every browser and in the jsdom test environment. */
function read(file: Blob): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(new Uint8Array(r.result as ArrayBuffer));
    r.onerror = () => reject(new Error("Could not read that file."));
    r.readAsArrayBuffer(file);
  });
}

/**
 * The text of a file in UTF-8, or in UTF-16 with its mark at the start. Anything else is refused: read as text, every letter
 * such as é became "\ufffd", also in passwords, without a word (security audit 2026-12-31, sixteenth round).
 */
function textOf(bytes: Uint8Array): string {
  const [a, b] = bytes;
  const encoding = a === 0xff && b === 0xfe ? "utf-16le" : a === 0xfe && b === 0xff ? "utf-16be" : "utf-8";
  try {
    return new TextDecoder(encoding, { fatal: true }).decode(bytes);
  } catch {
    throw new ImportError(
      'This file isn\'t saved as UTF-8, so letters such as é would change, also in passwords. Nothing was imported. Save it as UTF-8 first (in Excel: "CSV UTF-8"), and choose that file.',
    );
  }
}

/** The file's contents in the shape the format's parser wants: bytes for binary formats, text otherwise. */
export async function readImportFile(formatId: string, file: Blob): Promise<string | Uint8Array> {
  const bytes = await read(file);
  return isBinaryFormat(formatId) ? bytes : textOf(bytes);
}

/** True when the text is a vault encrypted export (its envelope says so). */
export function isVaultExport(text: string): boolean {
  if (!text.includes("vault-export")) return false;
  try {
    const v = JSON.parse(text) as unknown;
    return typeof v === "object" && v !== null && (v as { format?: unknown }).format === "vault-export";
  } catch {
    return false;
  }
}

/** An export's folders and items as an import result (ids become temp ids; new ids are made on import). */
export function exportDataToImport(data: ExportData): ImportResult {
  return {
    folders: data.folders.map((f) => ({
      tempId: f.id,
      name: f.name,
      ...(f.parentId !== null ? { parentTempId: f.parentId } : {}),
    })),
    items: data.items.map((i) => ({
      ...(i.folderId !== null ? { folderTempId: i.folderId } : {}),
      payload: i.payload,
    })),
    warnings: [],
  };
}

// ---- generic CSV column mapping ----

export const TARGET_FIELDS: { id: keyof GenericColumns; label: string }[] = [
  { id: "name", label: "Name" },
  { id: "username", label: "Username" },
  { id: "password", label: "Password" },
  { id: "url", label: "URL" },
  { id: "totp", label: "One-time password (TOTP)" },
  { id: "notes", label: "Notes" },
  { id: "folder", label: "Folder" },
];

const GUESS: Record<keyof GenericColumns, string[]> = {
  name: ["name", "title"],
  username: ["username", "login", "user", "email"],
  password: ["password"],
  url: ["url", "uri", "website"],
  totp: ["totp", "otp", "2fa"],
  notes: ["notes", "note", "extra"],
  folder: ["folder", "group", "grouping"],
};

/** header -> target, guessed from common names; each target is used by at most one header. */
export function guessColumnMap(headers: string[]): Record<string, keyof GenericColumns> {
  const map: Record<string, keyof GenericColumns> = {};
  for (const t of Object.keys(GUESS) as (keyof GenericColumns)[]) {
    const hit = headers.find((h) => GUESS[t].includes(h.toLowerCase()) && !(h in map));
    if (hit !== undefined) map[hit] = t;
  }
  return map;
}

// ---- limits ----


/** A message when the import would go over the server's limits, else null. */
export function quotaProblem(existing: { items: number; folders: number }, result: ImportResult): string | null {
  const n = (v: number) => v.toLocaleString("en-US");
  const parts: string[] = [];
  const items = existing.items + result.items.length;
  const folders = existing.folders + result.folders.length;
  if (items > MAX_ITEMS_PER_USER) {
    parts.push(
      `An account can hold ${n(MAX_ITEMS_PER_USER)} items. You have ${n(existing.items)} (including the trash) and this file adds ${n(result.items.length)}, which makes ${n(items)}.`,
    );
  }
  if (folders > MAX_FOLDERS_PER_USER) {
    parts.push(
      `An account can hold ${n(MAX_FOLDERS_PER_USER)} folders. You have ${n(existing.folders)} and this file adds ${n(result.folders.length)}, which makes ${n(folders)}.`,
    );
  }
  return parts.length ? `${parts.join(" ")} Remove some items first, or import a smaller file.` : null;
}

// ---- writing into the vault ----

export type ImportProgress = { done: number; total: number; folders: number; items: number };
export type ImportOutcome = {
  folders: number;
  items: number;
  totalItems: number;
  cancelled: boolean;
  /** Items the vault refused to encrypt (failed payload validation); the run went on without them. */
  skipped: string[];
  /** Ids of every folder and item created, to find the ones the server later refuses. */
  ids: string[];
  /** Google Authenticator import: items that got a two-factor code added (`items` counts the new ones). */
  linked?: number;
};

export const CHUNK = 50;
const tick = () => new Promise<void>((r) => setTimeout(r, 0));

type ImportVault = Pick<Vault, "saveFolder" | "saveItem"> & { batch?: Vault["batch"] };

/**
 * Creates the folders (parents first), then the items, through the vault, in chunks of 50 inside
 * `vault.batch` (one save per chunk instead of per write) with a yield to the event loop between
 * chunks. Items whose folder is unknown go to the top level; an item that fails payload validation
 * is skipped and reported. `shared`: the vault is a team's, so earlier passwords stay out, as when an item is moved
 * there (security review 2026-12-24, sixth round). When `signal` aborts, what is created stays and the outcome says how many.
 */
export async function runImport(
  vault: ImportVault,
  result: ImportResult,
  o: { shared?: boolean; signal?: AbortSignal; onProgress?: (p: ImportProgress) => void } = {},
): Promise<ImportOutcome> {
  const total = result.folders.length + result.items.length;
  const outcome: ImportOutcome = { folders: 0, items: 0, totalItems: result.items.length, cancelled: false, skipped: [], ids: [] };
  const batch = <T,>(fn: () => Promise<T>): Promise<T> => (vault.batch ? vault.batch(fn) : fn());
  let done = 0;
  const step = () => {
    done++;
    o.onProgress?.({ done, total, folders: outcome.folders, items: outcome.items });
  };
  const aborted = () => !!o.signal?.aborted;

  const ids = new Map<string, string>();
  const byTemp = new Map(result.folders.map((f) => [f.tempId, f]));
  const state = new Map<string, "busy" | "done">();
  const create = async (tempId: string): Promise<void> => {
    if (state.has(tempId)) return;
    state.set(tempId, "busy");
    const f = byTemp.get(tempId)!;
    // A parent that is missing, or part of a cycle, is dropped: the folder goes to the top level.
    const p = f.parentTempId;
    if (p !== undefined && p !== tempId && byTemp.has(p) && state.get(p) !== "busy") await create(p);
    if (aborted()) return;
    const parentId = p !== undefined ? (ids.get(p) ?? null) : null;
    const id = await vault.saveFolder(null, f.name, parentId);
    ids.set(tempId, id);
    outcome.ids.push(id);
    state.set(tempId, "done");
    outcome.folders++;
    step();
  };
  if (result.folders.length > 0) {
    await batch(async () => {
      for (const f of result.folders) {
        if (aborted()) break;
        await create(f.tempId);
      }
    });
  }

  for (let i = 0; i < result.items.length && !aborted(); i += CHUNK) {
    if (i > 0) await tick();
    await batch(async () => {
      for (const it of result.items.slice(i, i + CHUNK)) {
        if (aborted()) break;
        const folderId = it.folderTempId !== undefined ? (ids.get(it.folderTempId) ?? null) : null;
        try {
          outcome.ids.push(await vault.saveItem(null, o.shared ? { ...it.payload, passwordHistory: [] } : it.payload, folderId));
          outcome.items++;
        } catch (e) {
          if (!(e instanceof VaultError && (e.code === "invalid_payload" || e.code === ITEM_TOO_LARGE))) throw e;
          const why = e.code === ITEM_TOO_LARGE ? "it is too large for one item" : "its data is not valid";
          outcome.skipped.push(`"${it.payload?.name || "Untitled"}" was skipped because ${why}.`);
        }
        step();
      }
    });
  }
  outcome.cancelled = aborted() && outcome.items + outcome.skipped.length < result.items.length;
  return outcome;
}
