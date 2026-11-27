import type { ExportData, GenericColumns, ImportFormatId, ImportResult } from "@vault/core";
import type { Vault } from "@vault/vault-client";

/** Formats that are binary files (a zip); everything else is read as text. */
const BINARY_FORMATS: ReadonlySet<string> = new Set<ImportFormatId>(["1password-1pux"]);

export const isBinaryFormat = (id: string): boolean => BINARY_FORMATS.has(id);

/** FileReader instead of Blob.text(): it exists in every browser and in the jsdom test environment. */
function read<T extends string | ArrayBuffer>(file: Blob, how: "readAsText" | "readAsArrayBuffer"): Promise<T> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result as T);
    r.onerror = () => reject(new Error("Could not read that file."));
    r[how](file);
  });
}

/** The file's contents in the shape the format's parser wants: bytes for binary formats, text otherwise. */
export async function readImportFile(formatId: string, file: Blob): Promise<string | Uint8Array> {
  if (isBinaryFormat(formatId)) return new Uint8Array(await read<ArrayBuffer>(file, "readAsArrayBuffer"));
  return read<string>(file, "readAsText");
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

/** The header row of a CSV text (delimiter sniffed like the importer does; quotes honoured). */
export function csvHeaders(text: string): string[] {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const firstLine = src.split(/\r?\n/, 1)[0] ?? "";
  let delimiter = ",";
  let best = 0;
  for (const d of [",", ";", "\t", "|"]) {
    const n = firstLine.split(d).length - 1;
    if (n > best) {
      delimiter = d;
      best = n;
    }
  }
  const out: string[] = [];
  let cur = "";
  let quoted = false;
  for (let i = 0; i < firstLine.length; i++) {
    const ch = firstLine[i]!;
    if (quoted) {
      if (ch === '"' && firstLine[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === delimiter) {
      out.push(cur.trim());
      cur = "";
    } else cur += ch;
  }
  out.push(cur.trim());
  return out.filter((h) => h !== "");
}

/** header -> target, guessed from common names; each target is used by at most one header. */
export function guessColumnMap(headers: string[]): Record<string, keyof GenericColumns> {
  const map: Record<string, keyof GenericColumns> = {};
  for (const t of Object.keys(GUESS) as (keyof GenericColumns)[]) {
    const hit = headers.find((h) => GUESS[t].includes(h.toLowerCase()) && !(h in map));
    if (hit !== undefined) map[hit] = t;
  }
  return map;
}

// ---- writing into the vault ----

export type ImportProgress = { done: number; total: number; folders: number; items: number };
export type ImportOutcome = { folders: number; items: number; totalItems: number; cancelled: boolean };

export const YIELD_EVERY = 50;
const tick = () => new Promise<void>((r) => setTimeout(r, 0));

/**
 * Creates the folders (parents first), then the items, through the vault. Items whose folder is
 * unknown go to the top level. Yields to the event loop every 50 items. When `signal` aborts, what
 * is already created stays, and the outcome says how many items made it.
 */
export async function runImport(
  vault: Pick<Vault, "saveFolder" | "saveItem">,
  result: ImportResult,
  o: { signal?: AbortSignal; onProgress?: (p: ImportProgress) => void } = {},
): Promise<ImportOutcome> {
  const total = result.folders.length + result.items.length;
  const outcome: ImportOutcome = { folders: 0, items: 0, totalItems: result.items.length, cancelled: false };
  let done = 0;
  const step = async () => {
    done++;
    o.onProgress?.({ done, total, folders: outcome.folders, items: outcome.items });
    if (done % YIELD_EVERY === 0) await tick();
  };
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
    if (o.signal?.aborted) return;
    const parentId = p !== undefined ? (ids.get(p) ?? null) : null;
    ids.set(tempId, await vault.saveFolder(null, f.name, parentId));
    state.set(tempId, "done");
    outcome.folders++;
    await step();
  };
  for (const f of result.folders) {
    if (o.signal?.aborted) break;
    await create(f.tempId);
  }
  for (const it of result.items) {
    if (o.signal?.aborted) break;
    const folderId = it.folderTempId !== undefined ? (ids.get(it.folderTempId) ?? null) : null;
    await vault.saveItem(null, it.payload, folderId);
    outcome.items++;
    await step();
  }
  outcome.cancelled = !!o.signal?.aborted && outcome.items < result.items.length;
  return outcome;
}
