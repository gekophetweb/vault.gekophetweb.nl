import { ImportError } from "../../errors.js";
import { parseCsv, pick } from "../csv.js";
import type { ImportResult, ParseOptions } from "../types.js";
import { ResultBuilder, buildPayload, parseTotpField, resolveLimits, str, toText } from "../util.js";

/** Bitwarden stores custom fields in one cell as "name: value" lines. */
function parseFields(cell: string | undefined): { name: string; value: string; hidden: boolean }[] {
  const out: { name: string; value: string; hidden: boolean }[] = [];
  for (const line of (cell ?? "").split(/\r?\n/)) {
    const i = line.indexOf(": ");
    if (i > 0) out.push({ name: line.slice(0, i), value: line.slice(i + 2), hidden: false });
  }
  return out;
}

/** Bitwarden CSV export. `login_uri` and `login_totp` hold several newline-separated entries at most. */
export async function parseBitwardenCsv(input: string | Uint8Array, opts?: ParseOptions): Promise<ImportResult> {
  const limits = resolveLimits(opts);
  const { headers, rows } = parseCsv(toText(input, limits), { maxItems: limits.maxItems });
  const lower = headers.map((h) => h.toLowerCase());
  if (!lower.includes("name") || !lower.includes("login_uri")) throw new ImportError("This is not a Bitwarden CSV export");
  const b = new ResultBuilder(limits);
  let skipped = 0;
  for (const row of rows) {
    const type = (pick(row, "type") ?? "login").toLowerCase();
    if (type !== "login" && type !== "note") {
      skipped++;
      continue;
    }
    const name = str(pick(row, "name")) ?? "Untitled";
    const totp = parseTotpField(pick(row, "login_totp"), name, b);
    const folder = str(pick(row, "folder"));
    b.add(
      buildPayload({
        name,
        username: str(pick(row, "login_username")),
        password: str(pick(row, "login_password")),
        urls: (pick(row, "login_uri") ?? "").split(/\r?\n/),
        totp,
        notes: str(pick(row, "notes")),
        fields: parseFields(pick(row, "fields")),
        favorite: pick(row, "favorite") === "1",
      }),
      folder ? b.folder(folder.split("/")) : undefined,
    );
  }
  if (skipped > 0) b.warn(`${skipped} card or identity item(s) skipped: only logins and secure notes are supported`);
  return b.result;
}
