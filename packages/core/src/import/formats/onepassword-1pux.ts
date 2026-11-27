import { Unzip, UnzipInflate, UnzipPassThrough } from "fflate";
import { ImportError } from "../../errors.js";
import { fromUtf8 } from "../../crypto/encoding.js";
import type { ImportLimits, ImportResult, ParseOptions } from "../types.js";
import {
  ResultBuilder,
  asArray,
  asObject,
  buildPayload,
  parseTotpField,
  resolveLimits,
  str,
  type ItemDraft,
} from "../util.js";

/** Compressed bytes fed to fflate per step, so a bomb can't expand far past the cap inside one call. */
const PUSH_CHUNK = 16 * 1024;

/**
 * Reads `export.data` out of a 1PUX zip while counting every decompressed byte of every entry
 * (not just the one we keep). Aborts over the byte cap or the entry cap.
 */
function readExportData(zip: Uint8Array, limits: ImportLimits): Uint8Array {
  let total = 0;
  let entries = 0;
  let found: Uint8Array | undefined;
  // Callbacks only record the failure (fflate may swallow or re-route what they throw); it is thrown between pushes.
  let failure: ImportError | undefined;

  const unzip = new Unzip();
  unzip.register(UnzipInflate);
  unzip.register(UnzipPassThrough);
  unzip.onfile = (file) => {
    if (failure) return;
    entries++;
    if (entries > limits.maxZipEntries) {
      failure = new ImportError("The archive has too many entries");
      return;
    }
    const keep = file.name === "export.data";
    const parts: Uint8Array[] = [];
    file.ondata = (err, chunk, final) => {
      if (failure) return;
      if (err) {
        failure = new ImportError("The archive is corrupt");
        return;
      }
      total += chunk.length;
      if (total > limits.maxDecompressedBytes) {
        failure = new ImportError("The archive is too large when decompressed (possible zip bomb)");
        file.terminate();
        return;
      }
      if (keep) parts.push(chunk);
      if (final && keep) {
        const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
        let o = 0;
        for (const p of parts) {
          out.set(p, o);
          o += p.length;
        }
        found = out;
      }
    };
    file.start();
  };

  try {
    for (let i = 0; i < zip.length; i += PUSH_CHUNK) {
      unzip.push(zip.subarray(i, Math.min(i + PUSH_CHUNK, zip.length)), i + PUSH_CHUNK >= zip.length);
      if (failure) throw failure;
    }
  } catch {
    if (failure) throw failure;
    throw new ImportError("The file is not a valid 1Password export archive");
  }
  if (failure) throw failure;
  if (entries === 0) throw new ImportError("The file is not a valid 1Password export archive");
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
    json = JSON.parse(fromUtf8(readExportData(input, limits)));
  } catch (e) {
    if (e instanceof ImportError) throw e;
    throw new ImportError("export.data in this archive is not valid JSON");
  }
  const root = asObject(json);
  if (!root || !Array.isArray(root.accounts)) throw new ImportError("This is not a 1Password export");

  const b = new ResultBuilder(limits);
  let unsupported = 0;
  for (const acc of root.accounts) {
    for (const vault of asArray(asObject(acc)?.vaults)) {
      const v = asObject(vault);
      const vaultName = str(asObject(v?.attrs)?.name) ?? "Imported";
      for (const entry of asArray(v?.items)) {
        const item = asObject(asObject(entry)?.item);
        if (!item) continue;
        const category = item.categoryUuid;
        if (category !== "001" && category !== "005") {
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
  if (unsupported > 0) b.warn(`${unsupported} item(s) skipped: only logins and passwords are supported`);
  return b.result;
}
