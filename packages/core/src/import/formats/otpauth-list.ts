import { ImportError } from "../../errors.js";
import { TotpSecretError } from "../../totp/base32.js";
import { parseOtpauthUri } from "../../totp/otpauth.js";
import type { ImportResult, ParseOptions } from "../types.js";
import { ResultBuilder, authenticatorItem, resolveLimits, toText } from "../util.js";

/** A text file with one otpauth:// URI per line (blank lines ignored). */
export async function parseOtpauthList(input: string | Uint8Array, opts?: ParseOptions): Promise<ImportResult> {
  const limits = resolveLimits(opts);
  const lines = toText(input, limits)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== "");
  const b = new ResultBuilder(limits);
  let seen = 0;
  lines.forEach((line, i) => {
    if (!/^otpauth:\/\//i.test(line)) {
      b.warn(`Line ${i + 1} skipped: not an otpauth:// URI`);
      return;
    }
    seen++;
    try {
      b.add(authenticatorItem(parseOtpauthUri(line), `Account ${seen}`));
    } catch (e) {
      if (e instanceof ImportError) throw e;
      const why = e instanceof TotpSecretError ? e.message : "invalid entry";
      b.warn(`Line ${i + 1} skipped (${why})`);
    }
  });
  if (seen === 0) throw new ImportError("No otpauth:// URIs found in this file");
  return b.result;
}
