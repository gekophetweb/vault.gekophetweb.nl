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

/** 2FAS backup (.2fas, plain JSON). Password-protected backups are refused. Only TOTP services are imported. */
export async function parseTwoFas(input: string | Uint8Array, opts?: ParseOptions): Promise<ImportResult> {
  const limits = resolveLimits(opts);
  const root = asObject(parseJson(toText(input, limits)));
  if (!root || !("services" in root || "servicesEncrypted" in root)) throw new ImportError("This is not a 2FAS backup");
  if (typeof root.servicesEncrypted === "string" && root.servicesEncrypted !== "") {
    throw new ImportError("This 2FAS backup is encrypted with a password. In 2FAS, export a backup without a password.");
  }
  if (!Array.isArray(root.services)) throw new ImportError("This is not a 2FAS backup");

  const b = new ResultBuilder(limits);
  const groupNames = new Map<string, string>();
  for (const g of asArray(root.groups)) {
    const go = asObject(g);
    const id = str(go?.id);
    const name = str(go?.name);
    if (id && name) groupNames.set(id, name);
  }

  for (const s of root.services) {
    const svc = asObject(s);
    if (!svc) continue;
    const otp = asObject(svc.otp);
    const issuer = str(otp?.issuer) ?? str(svc.name);
    const label = str(otp?.account) ?? str(otp?.label);
    const shown = str(svc.name) ?? issuer ?? "Unnamed entry";
    const tokenType = (str(otp?.tokenType) ?? "TOTP").toUpperCase();
    if (tokenType !== "TOTP") {
      b.warn(`"${shown}": ${tokenType} entry skipped, only standard time-based codes are supported`);
      continue;
    }
    try {
      const totp = totpFromParts({
        secret: str(svc.secret) ?? "",
        algorithm: str(otp?.algorithm),
        digits: typeof otp?.digits === "number" ? otp.digits : undefined,
        period: typeof otp?.period === "number" ? otp.period : undefined,
        issuer,
        label,
      });
      const groupId = str(svc.groupId);
      const group = groupId ? groupNames.get(groupId) : undefined;
      b.add({ ...authenticatorItem(totp, shown), name: shown }, group ? b.folder([group]) : undefined);
    } catch (err) {
      if (err instanceof ImportError) throw err;
      b.warn(`"${shown}": skipped (${err instanceof TotpSecretError ? err.message : "invalid entry"})`);
    }
  }
  return b.result;
}
