import { ImportError } from "../../errors.js";
import { parseCsv, pick } from "../csv.js";
import type { ImportResult, ParseOptions } from "../types.js";
import { ResultBuilder, buildPayload, isEmptyDraft, parseTotpField, resolveLimits, str, toText, type ItemDraft } from "../util.js";

/** 1Password CSV export (Title, Website/Url, Username, Password, OTPAuth, Notes, ...). No folders. */
export async function parseOnePasswordCsv(input: string | Uint8Array, opts?: ParseOptions): Promise<ImportResult> {
  const limits = resolveLimits(opts);
  const { headers, rows } = parseCsv(toText(input, limits), { maxItems: limits.maxItems });
  if (!headers.some((h) => h.toLowerCase() === "title")) throw new ImportError("This is not a 1Password CSV export");
  const b = new ResultBuilder(limits);
  for (const row of rows) {
    const name = str(pick(row, "title")) ?? "Untitled";
    const draft: ItemDraft = {
      name,
      username: str(pick(row, "username")),
      password: str(pick(row, "password")),
      urls: [pick(row, "website", "url")],
      totp: parseTotpField(pick(row, "otpauth", "otp", "one-time password"), name, b),
      notes: str(pick(row, "notes")),
      favorite: pick(row, "favorite")?.toLowerCase() === "true",
    };
    if (!isEmptyDraft({ ...draft, name: undefined })) b.add(buildPayload(draft));
  }
  return b.result;
}
