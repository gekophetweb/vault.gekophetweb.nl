import { toOtpauthUri } from "../totp/otpauth.js";
import type { ExportData } from "./vault-export.js";

const HEADER = ["folder", "name", "username", "password", "url", "totp", "notes"];

/** RFC 4180 quoting only (no formula defusing): quote when a cell has a comma, quote, CR/LF or edge whitespace. */
const cell = (v: string): string => (/[",\r\n]|^\s|\s$/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);

/**
 * Plain, UNENCRYPTED CSV with the columns `folder,name,username,password,url,totp,notes`.
 * `folder` is the full path joined with "/", `url` joins several URLs with newlines, `totp` is an otpauth:// URI.
 *
 * Values are written exactly as stored: they are NOT escaped against spreadsheet formula injection
 * (a value starting with `=`, `+`, `-` or `@` stays as is), because round-trip fidelity matters more here.
 * Opening this file in Excel or Sheets can therefore run a formula planted in an item, and the file holds
 * every password in clear text. The UI MUST warn the user before offering plain export (and say to
 * import it elsewhere as text, not to open it in a spreadsheet).
 */
export function exportCsv(data: ExportData): string {
  const byId = new Map(data.folders.map((f) => [f.id, f]));
  const pathOf = (id: string | null): string => {
    const names: string[] = [];
    const seen = new Set<string>();
    for (let cur = id ? byId.get(id) : undefined; cur && !seen.has(cur.id); cur = cur.parentId ? byId.get(cur.parentId) : undefined) {
      seen.add(cur.id);
      names.unshift(cur.name);
    }
    return names.join("/");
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
