import { ImportError } from "../../errors.js";
import type { ImportResult, ParseOptions } from "../types.js";
import {
  ResultBuilder,
  asArray,
  asObject,
  buildPayload,
  parseJson,
  parseTotpField,
  resolveLimits,
  str,
  toText,
} from "../util.js";

/** Bitwarden unencrypted JSON export: login (1) and secure note (2) items; cards and identities are skipped. */
export async function parseBitwardenJson(input: string | Uint8Array, opts?: ParseOptions): Promise<ImportResult> {
  const limits = resolveLimits(opts);
  const root = asObject(parseJson(toText(input, limits)));
  if (!root || !Array.isArray(root.items)) throw new ImportError("This is not a Bitwarden JSON export");
  if (root.encrypted === true) {
    throw new ImportError("This Bitwarden export is encrypted. Export it again as an unencrypted .json file.");
  }
  const b = new ResultBuilder(limits);
  const folderById = new Map<string, string>();
  for (const f of asArray(root.folders)) {
    const fo = asObject(f);
    const id = str(fo?.id);
    const name = str(fo?.name);
    if (id && name) {
      const t = b.folder(name.split("/")); // Bitwarden nests folders as "Parent/Child"
      if (t) folderById.set(id, t);
    }
  }
  let skipped = 0;
  for (const raw of root.items) {
    const it = asObject(raw);
    if (!it) continue;
    const type = it.type;
    if (type !== 1 && type !== 2) {
      skipped++;
      continue;
    }
    const name = str(it.name) ?? "Untitled";
    const login = asObject(it.login);
    const urls = asArray(login?.uris).map((u) => str(asObject(u)?.uri));
    const fields = asArray(it.fields).flatMap((f) => {
      const fo = asObject(f);
      const fname = str(fo?.name);
      if (!fo || !fname || typeof fo.value !== "string") return [];
      return [{ name: fname, value: fo.value, hidden: fo.type === 1 }];
    });
    const totp = parseTotpField(str(login?.totp), name, b);
    const folderId = str(it.folderId);
    b.add(
      buildPayload({
        name,
        username: str(login?.username),
        password: str(login?.password),
        urls,
        totp,
        notes: str(it.notes),
        fields,
        favorite: it.favorite === true,
      }),
      folderId ? folderById.get(folderId) : undefined,
    );
  }
  if (skipped > 0) b.warn(`${skipped} card or identity item(s) skipped: only logins and secure notes are supported`);
  return b.result;
}
