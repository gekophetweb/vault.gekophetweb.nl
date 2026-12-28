import { XMLParser, XMLValidator } from "fast-xml-parser";
import { ImportError } from "../../errors.js";
import type { ImportResult, ParseOptions } from "../types.js";
import {
  ResultBuilder,
  asArray,
  asObject,
  buildPayload,
  parseTotpField,
  resolveLimits,
  toText,
  type ItemDraft,
} from "../util.js";

type Node = Record<string, unknown>;

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: false,
  // DTDs are rejected before parsing, so only the five predefined entities occur; limits are generous but finite.
  processEntities: {
    enabled: true,
    maxEntitySize: 1000,
    maxEntityCount: 10,
    maxExpansionDepth: 1,
    maxTotalExpansions: 5_000_000,
    maxExpandedLength: 50 * 1024 * 1024,
  },
  isArray: (name) => name === "Group" || name === "Entry" || name === "String",
});

/** Text of a tag that may carry attributes (then it parses to { "#text": ..., "@_x": ... }). */
function text(v: unknown): string {
  if (typeof v === "string") return v;
  const o = asObject(v);
  return typeof o?.["#text"] === "string" ? o["#text"] : "";
}

function isProtected(v: unknown): boolean {
  const o = asObject(v);
  return o?.["@_ProtectInMemory"] === "True" || o?.["@_Protected"] === "True";
}

const STANDARD = new Set([
  "title", "username", "password", "url", "notes", "otp", "totp seed", "totp settings",
  "timeotp-secret-base32", "timeotp-length", "timeotp-period", "timeotp-algorithm",
]);
const EXTRA_URL = /^(kp2a_url(_\d+)?|url_?\d+)$/i;

/** KeePassXC's older "key=SECRET&step=30&size=6" otp attribute, or a KeeTrayTOTP seed, as something parseTotpInput accepts. */
function totpInput(entry: Map<string, { value: string }>): string | undefined {
  const otp = entry.get("otp")?.value.trim();
  if (otp) {
    if (/^key=/i.test(otp)) {
      const q = new Map(otp.split("&").map((p) => [p.slice(0, p.indexOf("=")).toLowerCase(), p.slice(p.indexOf("=") + 1)]));
      return `otpauth://totp/x?secret=${q.get("key") ?? ""}&period=${q.get("step") ?? "30"}&digits=${q.get("size") ?? "6"}`;
    }
    return otp;
  }
  const timeSecret = entry.get("timeotp-secret-base32")?.value.trim();
  if (timeSecret) {
    const alg = (entry.get("timeotp-algorithm")?.value ?? "").replace(/^hmac-?/i, "").replace(/-/g, "") || "SHA1";
    return `otpauth://totp/x?secret=${timeSecret}&period=${entry.get("timeotp-period")?.value || "30"}&digits=${entry.get("timeotp-length")?.value || "6"}&algorithm=${alg}`;
  }
  const seed = entry.get("totp seed")?.value.trim();
  if (!seed) return undefined;
  const [period, digits] = (entry.get("totp settings")?.value ?? "").split(";");
  return `otpauth://totp/x?secret=${seed}&period=${period || "30"}&digits=${digits || "6"}`;
}

function countEntries(group: Node): number {
  return asArray(group.Entry).length + asArray(group.Group).reduce<number>((n, g) => n + countEntries(asObject(g) ?? {}), 0);
}

/** KeePass 2.x / KeePassXC XML export. Nested groups become nested folders; the root group and Recycle Bin are skipped. */
export async function parseKeepassXml(input: string | Uint8Array, opts?: ParseOptions): Promise<ImportResult> {
  const limits = resolveLimits(opts);
  const xml = toText(input, limits);
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw new ImportError("DTDs are not allowed in this file");
  if (XMLValidator.validate(xml) !== true) throw new ImportError("The file is not valid XML");
  let doc: Node;
  try {
    doc = parser.parse(xml) as Node;
  } catch {
    throw new ImportError("The file is not valid XML");
  }
  const file = asObject(doc.KeePassFile);
  const rootNode = asObject(file?.Root);
  if (!file || !rootNode) throw new ImportError("This is not a KeePass XML export");
  const recycleUuid = text(asObject(file.Meta)?.RecycleBinUUID).trim();
  const hasRecycleUuid = recycleUuid !== "" && recycleUuid !== "AAAAAAAAAAAAAAAAAAAAAA==";

  const b = new ResultBuilder(limits);

  // By the folder's id: looking up a long path for each entry took seconds (security audit 2026-12-28, thirteenth round).
  const visit = (group: Node, folder: string | undefined): void => {
    for (const rawEntry of asArray(group.Entry)) {
      const strings = new Map<string, { value: string; hidden: boolean }>();
      const extraUrls: string[] = [];
      for (const s of asArray(asObject(rawEntry)?.String)) {
        const so = asObject(s);
        const key = text(so?.Key);
        if (!key) continue;
        strings.set(key.toLowerCase(), { value: text(so?.Value), hidden: isProtected(so?.Value) });
        if (EXTRA_URL.test(key)) extraUrls.push(text(so?.Value));
      }
      const get = (k: string) => strings.get(k)?.value;
      const name = get("title") || "Untitled";
      const draft: ItemDraft = {
        name,
        username: get("username"),
        password: get("password"),
        urls: [get("url"), ...extraUrls],
        notes: get("notes"),
        totp: parseTotpField(totpInput(strings), name, b),
        fields: asArray(asObject(rawEntry)?.String).flatMap((s) => {
          const so = asObject(s);
          const key = text(so?.Key);
          if (!key || STANDARD.has(key.toLowerCase()) || EXTRA_URL.test(key)) return [];
          const value = text(so?.Value);
          return value === "" ? [] : [{ name: key, value, hidden: isProtected(so?.Value) }];
        }),
      };
      b.add(buildPayload(draft), folder);
    }
    for (const sub of asArray(group.Group)) {
      const g = asObject(sub);
      if (!g) continue;
      const gname = text(g.Name);
      const isBin = hasRecycleUuid ? text(g.UUID).trim() === recycleUuid : gname === "Recycle Bin";
      if (isBin) {
        b.warn(`Recycle Bin skipped (${countEntries(g)} deleted item(s) not imported)`);
        continue;
      }
      visit(g, b.folderIn(folder, gname || "Unnamed"));
    }
  };

  try {
    for (const rootGroup of asArray(rootNode.Group)) {
      const g = asObject(rootGroup);
      if (g) visit(g, undefined);
    }
  } catch (e) {
    if (e instanceof RangeError) throw new ImportError("The file is nested too deeply");
    throw e;
  }
  return b.result;
}
