import { ImportError } from "../../errors.js";
import { TotpSecretError } from "../../totp/base32.js";
import type { ImportResult, ParseOptions } from "../types.js";
import {
  ResultBuilder,
  asArray,
  asObject,
  authenticatorItem,
  parseJson,
  resolveLimits,
  str,
  toText,
  totpFromParts,
} from "../util.js";

/** Aegis plain-text JSON export. Encrypted vaults are refused. Only TOTP entries are imported (HOTP, Steam, Yandex are warnings). */
export async function parseAegisJson(input: string | Uint8Array, opts?: ParseOptions): Promise<ImportResult> {
  const limits = resolveLimits(opts);
  const root = asObject(parseJson(toText(input, limits)));
  if (!root || !("db" in root)) throw new ImportError("This is not an Aegis export");
  if (typeof root.db === "string") {
    throw new ImportError("This Aegis export is encrypted. In Aegis, export again without a password (plain-text JSON).");
  }
  const db = asObject(root.db);
  if (!db || !Array.isArray(db.entries)) throw new ImportError("This is not an Aegis export");

  const b = new ResultBuilder(limits);
  const groupNames = new Map<string, string>();
  for (const g of asArray(db.groups)) {
    const go = asObject(g);
    const uuid = str(go?.uuid);
    const name = str(go?.name);
    if (uuid && name) groupNames.set(uuid, name);
  }

  for (const e of db.entries) {
    const entry = asObject(e);
    if (!entry) continue;
    const issuer = str(entry.issuer);
    const label = str(entry.name);
    const shown = issuer ?? label ?? "Unnamed entry";
    const type = typeof entry.type === "string" ? entry.type.toLowerCase() : "totp";
    if (type !== "totp") {
      b.warn(`"${shown}": ${type.toUpperCase()} entry skipped, only standard time-based codes are supported`);
      continue;
    }
    const info = asObject(entry.info);
    try {
      const totp = totpFromParts({
        secret: str(info?.secret) ?? "",
        algorithm: str(info?.algo),
        digits: typeof info?.digits === "number" ? info.digits : undefined,
        period: typeof info?.period === "number" ? info.period : undefined,
        issuer,
        label,
      });
      const firstGroup = asArray(entry.groups).map((g) => (typeof g === "string" ? groupNames.get(g) : undefined)).find(Boolean);
      b.add(
        authenticatorItem(totp, shown, { notes: str(entry.note), favorite: entry.favorite === true }),
        firstGroup ? b.folder([firstGroup]) : undefined,
      );
    } catch (err) {
      if (err instanceof ImportError) throw err;
      b.warn(`"${shown}": skipped (${err instanceof TotpSecretError ? err.message : "invalid entry"})`);
    }
  }
  return b.result;
}
