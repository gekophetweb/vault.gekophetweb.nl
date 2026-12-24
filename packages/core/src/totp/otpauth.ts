import { normalizeBase32, TotpSecretError } from "./base32.js";
import type { TotpConfig } from "./schema.js";

function decodeLabelPart(v: string): string {
  try {
    return decodeURIComponent(v);
  } catch {
    throw new TotpSecretError("Invalid otpauth label");
  }
}

/**
 * Splits a raw (still percent-encoded) otpauth path into issuer and label.
 * Prefers a literal ":" (our own output encodes ":" inside parts as %3A);
 * otherwise falls back to a decoded ":" (some apps emit Issuer%3Aaccount).
 * An empty issuer prefix means no issuer.
 */
function splitLabel(rawPath: string): { issuer?: string; label?: string } {
  let issuer: string;
  let label: string;
  const rawColon = rawPath.indexOf(":");
  if (rawColon >= 0) {
    issuer = decodeLabelPart(rawPath.slice(0, rawColon)).trim();
    label = decodeLabelPart(rawPath.slice(rawColon + 1)).trim();
  } else {
    const path = decodeLabelPart(rawPath);
    const colon = path.indexOf(":");
    issuer = colon >= 0 ? path.slice(0, colon).trim() : "";
    label = (colon >= 0 ? path.slice(colon + 1) : path).trim();
  }
  return { ...(issuer ? { issuer } : {}), ...(label ? { label } : {}) };
}

function decodeQueryPart(v: string): string {
  try {
    return decodeURIComponent(v.replace(/\+/g, " "));
  } catch {
    throw new TotpSecretError("Invalid otpauth query encoding");
  }
}

/** Hand parser (no WHATWG URL in core): the first occurrence of a parameter wins. */
function parseQuery(query: string): Map<string, string> {
  const params = new Map<string, string>();
  for (const pair of query.split("&")) {
    if (pair === "") continue;
    const eq = pair.indexOf("=");
    const name = decodeQueryPart(eq >= 0 ? pair.slice(0, eq) : pair);
    const value = eq >= 0 ? decodeQueryPart(pair.slice(eq + 1)) : "";
    if (!params.has(name)) params.set(name, value);
  }
  return params;
}

export function parseOtpauthUri(uri: string): TotpConfig {
  const trimmed = uri.trim();
  const scheme = /^otpauth:\/\//i.exec(trimmed);
  if (!scheme) throw new TotpSecretError("Not an otpauth URI");
  let rest = trimmed.slice(scheme[0].length);
  const hash = rest.indexOf("#");
  if (hash >= 0) rest = rest.slice(0, hash);
  const qIdx = rest.indexOf("?");
  const beforeQuery = qIdx >= 0 ? rest.slice(0, qIdx) : rest;
  const query = qIdx >= 0 ? rest.slice(qIdx + 1) : "";
  const slash = beforeQuery.indexOf("/");
  const type = (slash >= 0 ? beforeQuery.slice(0, slash) : beforeQuery).toLowerCase();
  const rawPath = slash >= 0 ? beforeQuery.slice(slash + 1) : "";
  if (type === "hotp") throw new TotpSecretError("HOTP not supported");
  if (type !== "totp") throw new TotpSecretError("Unsupported otpauth type");

  const params = parseQuery(query);
  const rawSecret = params.get("secret");
  if (!rawSecret) throw new TotpSecretError("otpauth URI has no secret");
  const secret = normalizeBase32(rawSecret);

  let algorithm: TotpConfig["algorithm"] = "SHA1";
  const algParam = params.get("algorithm");
  if (algParam !== undefined) {
    const a = algParam.toUpperCase();
    if (a !== "SHA1" && a !== "SHA256" && a !== "SHA512") {
      throw new TotpSecretError("Unsupported algorithm");
    }
    algorithm = a;
  }

  let digits: TotpConfig["digits"] = 6;
  const digitsParam = params.get("digits");
  if (digitsParam !== undefined) {
    if (digitsParam !== "6" && digitsParam !== "7" && digitsParam !== "8") {
      throw new TotpSecretError("Unsupported digits");
    }
    digits = Number(digitsParam) as TotpConfig["digits"];
  }

  let period = 30;
  const periodParam = params.get("period");
  if (periodParam !== undefined) {
    const p = Number(periodParam);
    if (!/^\d+$/.test(periodParam) || !Number.isSafeInteger(p) || p <= 0 || p > 86400) {
      throw new TotpSecretError("Invalid period");
    }
    period = p;
  }

  const { issuer: labelIssuer, label } = splitLabel(rawPath);
  const issuerParam = params.get("issuer")?.trim();
  const issuer = issuerParam ? issuerParam : labelIssuer;

  const cfg: TotpConfig = { secret, algorithm, digits, period };
  if (issuer) cfg.issuer = issuer;
  if (label) cfg.label = label;
  return cfg;
}

/**
 * encodeURIComponent, with half of a surrogate pair as U+FFFD: it throws on one, and an item another member made with it
 * stopped a whole team's CSV export (security review 2026-12-24, fifth round). Not toWellFormed: Hermes may lack it.
 */
const enc = (s: string): string =>
  encodeURIComponent(s.replace(/[\ud800-\udbff][\udc00-\udfff]|[\ud800-\udfff]/g, (m) => (m.length === 2 ? m : "\ufffd")));

export function toOtpauthUri(cfg: TotpConfig): string {
  const label = enc(cfg.label ?? "");
  const path = cfg.issuer
    ? `${enc(cfg.issuer)}:${label}`
    : (cfg.label ?? "").includes(":")
      ? `:${label}`
      : label;
  const q = [`secret=${cfg.secret}`];
  if (cfg.issuer) q.push(`issuer=${enc(cfg.issuer)}`);
  q.push(`algorithm=${cfg.algorithm}`, `digits=${cfg.digits}`, `period=${cfg.period}`);
  return `otpauth://totp/${path}?${q.join("&")}`;
}

export function parseTotpInput(input: string): TotpConfig {
  const s = input.trim();
  if (s.toLowerCase().startsWith("otpauth:")) return parseOtpauthUri(s);
  return { secret: normalizeBase32(s), algorithm: "SHA1", digits: 6, period: 30 };
}
