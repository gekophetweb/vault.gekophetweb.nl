import { ImportError } from "../../errors.js";
import { parseCsv, sniffDelimiter } from "../csv.js";
import type { GenericColumns, ImportResult, ParseOptions } from "../types.js";
import { ResultBuilder, buildPayload, isEmptyDraft, parseTotpField, resolveLimits, str, toText } from "../util.js";

const AUTO: Record<keyof GenericColumns, string[]> = {
  name: ["name", "title"],
  username: ["username", "login", "user", "email"],
  password: ["password"],
  url: ["url", "uri", "website"],
  totp: ["totp", "otp", "2fa"],
  notes: ["notes", "note", "extra"],
  folder: ["folder", "group", "grouping"],
};

const TARGETS = Object.keys(AUTO) as (keyof GenericColumns)[];

/** Maps each target column to a header: from `columnMap` when given, else by common names (case-insensitive). */
function resolveColumns(headers: string[], columnMap?: Record<string, keyof GenericColumns>): Partial<Record<keyof GenericColumns, string>> {
  const out: Partial<Record<keyof GenericColumns, string>> = {};
  if (columnMap) {
    for (const [header, target] of Object.entries(columnMap)) {
      if (TARGETS.includes(target) && headers.includes(header) && out[target] === undefined) out[target] = header;
    }
    return out;
  }
  for (const target of TARGETS) {
    const hit = headers.find((h) => AUTO[target].includes(h.toLowerCase()));
    if (hit !== undefined) out[target] = hit;
  }
  return out;
}

/**
 * Any CSV with a header row. The folder column is a path split on "/" or "\" (nested folders);
 * the url column may hold several URLs on separate lines. Cell values are kept exactly (not trimmed).
 */
export async function parseGenericCsv(input: string | Uint8Array, opts?: ParseOptions): Promise<ImportResult> {
  const limits = resolveLimits(opts);
  const text = toText(input, limits);
  const { headers, rows } = parseCsv(text, { delimiter: sniffDelimiter(text), maxItems: limits.maxItems });
  const cols = resolveColumns(headers, opts?.columnMap);
  if (Object.keys(cols).length === 0) {
    throw new ImportError("No recognisable columns found. Map your columns to name, username, password, url, totp, notes or folder.");
  }
  const cell = (row: Record<string, string>, t: keyof GenericColumns) => {
    const h = cols[t];
    return h === undefined ? undefined : row[h];
  };
  const b = new ResultBuilder(limits);
  for (const row of rows) {
    const urlCell = cell(row, "url");
    const name = str(cell(row, "name"));
    const draft = {
      name,
      username: str(cell(row, "username")),
      password: str(cell(row, "password")),
      urls: urlCell === undefined ? [] : urlCell.split(/\r?\n/),
      notes: str(cell(row, "notes")),
    };
    const totp = parseTotpField(cell(row, "totp"), name ?? "Untitled", b);
    if (isEmptyDraft({ ...draft, totp })) continue;
    b.add(buildPayload({ ...draft, totp }), b.folder((cell(row, "folder") ?? "").split(/[\\/]/)));
  }
  return b.result;
}
