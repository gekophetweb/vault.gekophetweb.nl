import { toOtpauthUri } from "../totp/otpauth.js";
import type { ExportData } from "./vault-export.js";

const HEADER = ["folder", "name", "username", "password", "url", "totp", "notes"];

/** RFC 4180 quoting: quote when a cell has a comma, quote, CR/LF or edge whitespace. */
const quote = (v: string): string => (/[",\r\n]|^\s|\s$/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);

/** A cell a spreadsheet would read as a formula (OWASP's list): it starts with `=`, `+`, `-`, `@`, a tab or a CR. */
const FORMULA_START = /^[=+\-@\t\r]/;

/**
 * The start of a cell with a formula in it, where the file is read with another separator than ours: Excel splits a CSV
 * on `;` in many countries. A quote in the middle of a line protects nothing then, so a line break inside a value starts
 * a row, and a quote may open the cell. Spaces and quotes before the formula are counted with it.
 */
const FORMULA_INSIDE = /(^|[;\t\r\n])(?=[^\S\t\r\n]*(?:"[^\S\t\r\n]*)*[=+\-@])/g;

/**
 * The value with a `'` in front of everything a spreadsheet would read as a formula, so it shows as text: at its start,
 * and after a `;`, tab or line break in it (security review 2026-12-23).
 */
export const defuseFormula = (v: string): string => {
  const inside = v.replace(FORMULA_INSIDE, "$1'");
  return FORMULA_START.test(inside) ? `'${inside}` : inside;
};

/** The longest folder path written, in characters. Every row repeats it, so another member's deep folders added up. */
const MAX_PATH = 1000;

export type CsvExportOptions = {
  /**
   * Prefix every cell that would start a formula with `'` (see `defuseFormula`). For a team export: its items were
   * written by other members, any of whom could have planted a formula for the admin who opens the file. The values
   * are then not exact any more (a password starting with `-` gets a `'` in front, and so does each line of the notes that starts with one).
   */
  defuseFormulas?: boolean;
};

/**
 * Plain, UNENCRYPTED CSV with the columns `folder,name,username,password,url,totp,notes`.
 * `folder` is the full path joined with "/" (past MAX_PATH characters: "…/" and the folders nearest to the item), `url` joins several URLs with newlines, `totp` is an otpauth:// URI.
 *
 * Values are written exactly as stored unless `defuseFormulas` is set: by default they are NOT escaped against
 * spreadsheet formula injection (a value starting with `=`, `+`, `-` or `@` stays as is), because round-trip
 * fidelity matters for one's own items. Opening such a file in Excel or Sheets can run a formula planted in an item,
 * and the file holds every password in clear text. The UI MUST warn the user before offering plain export (and say
 * to import it elsewhere as text, not to open it in a spreadsheet); a team export sets `defuseFormulas`.
 */
export function exportCsv(data: ExportData, opts: CsvExportOptions = {}): string {
  const cell = opts.defuseFormulas ? (v: string) => quote(defuseFormula(v)) : quote;
  const byId = new Map(data.folders.map((f) => [f.id, f]));
  const paths = new Map<string, string>();
  const pathOf = (id: string | null): string => {
    if (!id) return "";
    const known = paths.get(id);
    if (known !== undefined) return known;
    const names: string[] = [];
    let length = 0;
    const seen = new Set<string>();
    for (let cur = byId.get(id); cur && !seen.has(cur.id); cur = cur.parentId ? byId.get(cur.parentId) : undefined) {
      seen.add(cur.id);
      length += cur.name.length + 1;
      if (length > MAX_PATH) {
        // One name that is too long by itself is cut; else the path stops at the folders that fit.
        names.push(...(names.length === 0 ? [cur.name.slice(0, MAX_PATH)] : []), "…");
        break;
      }
      names.push(cur.name);
    }
    const path = names.reverse().join("/");
    paths.set(id, path);
    return path;
  };
  const rows = data.items.map(({ folderId, payload: p }) => [
    pathOf(folderId),
    p.name,
    p.username ?? "",
    p.password ?? "",
    p.urls.map((u) => u.url).join("\n"),
    p.totp ? toOtpauthUri(p.totp) : "",
    p.notes ?? "",
  ]);
  return [HEADER, ...rows].map((r) => r.map(cell).join(",")).join("\n");
}
