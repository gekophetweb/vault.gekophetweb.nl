import { ImportError } from "../../errors.js";
import { parseCsv, pick } from "../csv.js";
import type { ImportResult, ParseOptions } from "../types.js";
import { ResultBuilder, buildPayload, hostOf, isEmptyDraft, resolveLimits, str, toText, type ItemDraft } from "../util.js";

/**
 * Chrome / Edge (name, url, username, password, note) and Firefox (url, username, password, httpRealm, ...)
 * password CSVs. Rows without a name are named after the URL's host. No folders.
 */
export async function parseBrowserCsv(input: string | Uint8Array, opts?: ParseOptions): Promise<ImportResult> {
  const limits = resolveLimits(opts);
  const { headers, rows } = parseCsv(toText(input, limits), { maxItems: limits.maxItems });
  const lower = headers.map((h) => h.toLowerCase());
  if (!lower.includes("url") || !lower.includes("password")) throw new ImportError("This is not a browser password CSV export");
  const b = new ResultBuilder(limits);
  for (const row of rows) {
    const url = pick(row, "url")?.trim();
    const draft: ItemDraft = {
      name: str(pick(row, "name")) ?? (url ? hostOf(url) : undefined),
      username: str(pick(row, "username")),
      password: str(pick(row, "password")),
      urls: [url],
      notes: str(pick(row, "note", "notes")),
    };
    if (!isEmptyDraft({ ...draft, name: undefined })) b.add(buildPayload(draft));
  }
  return b.result;
}
