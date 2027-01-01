import { unzipSync } from "fflate";
import { ImportError } from "../../errors.js";
import { fromUtf8 } from "../../crypto/encoding.js";
import type { ImportLimits, ImportResult, ParseOptions } from "../types.js";
import {
  ResultBuilder,
  asArray,
  asObject,
  assertFewParts,
  buildPayload,
  parseTotpField,
  resolveLimits,
  str,
  type ItemDraft,
} from "../util.js";

/**
 * Reads `export.data` out of a 1PUX zip. The central directory is checked first: entry count, the declared
 * uncompressed size of every entry (summed, capped) and of export.data, all before anything is inflated.
 * Only export.data is ever inflated, into a buffer sized by its declared length.
 */
function readExportData(zip: Uint8Array, limits: ImportLimits): Uint8Array {
  let entries = 0;
  let declared = 0;
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(zip, {
      filter: (f) => {
        entries++;
        if (entries > limits.maxZipEntries) throw new ImportError("The archive has too many entries");
        declared += f.originalSize;
        if (declared > limits.maxDecompressedBytes) {
          throw new ImportError("The archive is too large when decompressed (possible zip bomb)");
        }
        return f.name === "export.data";
      },
    });
  } catch (e) {
    if (e instanceof ImportError) throw e;
    throw new ImportError("The file is not a valid 1Password export archive");
  }
  if (entries === 0) throw new ImportError("The file is not a valid 1Password export archive");
  const found = files["export.data"];
  if (!found) throw new ImportError("This 1Password archive has no export.data (is it a .1pux file?)");
  return found;
}

function sectionFieldValue(v: Record<string, unknown>): { kind: "totp" | "text" | "hidden"; value: string } | undefined {
  for (const [k, val] of Object.entries(v)) {
    if (typeof val !== "string" || val === "") continue;
    if (k === "totp") return { kind: "totp", value: val };
    if (k === "concealed") return { kind: "hidden", value: val };
    if (k === "string" || k === "email" || k === "phone" || k === "url" || k === "menu") return { kind: "text", value: val };
  }
  return undefined;
}

/** 1Password .1pux (a zip holding export.data). Each vault becomes a folder; logins (001) and passwords (005) are imported. */
export async function parseOnePassword1pux(input: string | Uint8Array, opts?: ParseOptions): Promise<ImportResult> {
  const limits = resolveLimits(opts);
  if (typeof input === "string") throw new ImportError("A .1pux file is a zip archive; select the file itself");
  if (input.length > limits.maxInputBytes) throw new ImportError("The file is too large to import (over 50 MB)");
  let json: unknown;
  try {
    const data = readExportData(input, limits);
    assertFewParts(data);
    json = JSON.parse(fromUtf8(data));
  } catch (e) {
    if (e instanceof ImportError) throw e;
    throw new ImportError("export.data in this archive is not valid JSON");
  }
  const root = asObject(json);
  if (!root || !Array.isArray(root.accounts)) throw new ImportError("This is not a 1Password export");

  const b = new ResultBuilder(limits);
  let unsupported = 0;
  let inactive = 0;
  for (const acc of root.accounts) {
    for (const vault of asArray(asObject(acc)?.vaults)) {
      const v = asObject(vault);
      const vaultName = str(asObject(v?.attrs)?.name) ?? "Imported";
      for (const entry of asArray(v?.items)) {
        const item = asObject(asObject(entry)?.item);
        if (!item) continue;
        const category = item.categoryUuid;
        if (typeof item.state === "string" && item.state !== "active") {
          inactive++;
          continue;
        }
        if (category !== "001" && category !== "003" && category !== "005") {
          unsupported++;
          continue;
        }
        const overview = asObject(item.overview);
        const details = asObject(item.details);
        const name = str(overview?.title) ?? "Untitled";
        const draft: ItemDraft = { name, notes: str(details?.notesPlain), favorite: item.favIndex !== undefined };
        for (const lf of asArray(details?.loginFields)) {
          const f = asObject(lf);
          if (f?.designation === "username") draft.username ??= str(f.value);
          if (f?.designation === "password") draft.password ??= str(f.value);
        }
        draft.password ??= str(details?.password);
        draft.urls = [...asArray(overview?.urls).map((u) => str(asObject(u)?.url)), str(overview?.url)];
        const fields: NonNullable<ItemDraft["fields"]> = [];
        for (const sec of asArray(details?.sections)) {
          for (const fld of asArray(asObject(sec)?.fields)) {
            const f = asObject(fld);
            const value = asObject(f?.value);
            const parsed = value && sectionFieldValue(value);
            if (!f || !parsed) continue;
            const title = str(f.title) ?? str(f.id) ?? "Field";
            if (parsed.kind === "totp" && !draft.totp) {
              draft.totp = parseTotpField(parsed.value, name, b);
            } else {
              fields.push({ name: title, value: parsed.value, hidden: parsed.kind !== "text" });
            }
          }
        }
        draft.fields = fields;
        b.add(buildPayload(draft), b.folder([vaultName]));
      }
    }
  }
  if (unsupported > 0) b.warn(`${unsupported} item(s) skipped: only logins, secure notes and passwords are supported`);
  if (inactive > 0) b.warn(`${inactive} archived or trashed item(s) skipped`);
  return b.result;
}
