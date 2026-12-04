import { ImportError } from "../../errors.js";
import { parseCsv, pick } from "../csv.js";
import type { ImportResult, ParseOptions } from "../types.js";
import { ResultBuilder, buildPayload, parseTotpField, resolveLimits, str, toText } from "../util.js";

/** LastPass CSV export: url, username, password, totp, extra, name, grouping, fav. Secure notes use url "http://sn". */
export async function parseLastPassCsv(input: string | Uint8Array, opts?: ParseOptions): Promise<ImportResult> {
  const limits = resolveLimits(opts);
  const { headers, rows } = parseCsv(toText(input, limits), { maxItems: limits.maxItems });
  const lower = headers.map((h) => h.toLowerCase());
  if (!lower.includes("grouping") || !lower.includes("extra")) throw new ImportError("This is not a LastPass CSV export");
  const b = new ResultBuilder(limits);
  for (const row of rows) {
    const name = str(pick(row, "name")) ?? "Untitled";
    const url = pick(row, "url")?.trim();
    const isNote = url === "http://sn";
    const path = (pick(row, "grouping") ?? "").split(/[\\/]/);
    b.add(
      buildPayload({
        name,
        username: str(pick(row, "username")),
        password: str(pick(row, "password")),
        urls: isNote ? [] : [url],
        totp: parseTotpField(pick(row, "totp"), name, b),
        notes: str(pick(row, "extra")),
        favorite: pick(row, "fav") === "1",
      }),
      b.folder(path),
    );
  }
  return b.result;
}
