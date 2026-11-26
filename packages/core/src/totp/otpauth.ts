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

export function parseOtpauthUri(uri: string): TotpConfig {
  let url: URL;
  try {
    url = new URL(uri.trim());
  } catch {
    throw new TotpSecretError("Invalid otpauth URI");
  }
  if (url.protocol.toLowerCase() !== "otpauth:") throw new TotpSecretError("Not an otpauth URI");
  const type = url.hostname.toLowerCase();
  if (type === "hotp") throw new TotpSecretError("HOTP not supported");
  if (type !== "totp") throw new TotpSecretError("Unsupported otpauth type");

  const params = url.searchParams;
  const rawSecret = params.get("secret");
  if (!rawSecret) throw new TotpSecretError("otpauth URI has no secret");
  const secret = normalizeBase32(rawSecret);

  let algorithm: TotpConfig["algorithm"] = "SHA1";
  const algParam = params.get("algorithm");
  if (algParam !== null) {
    const a = algParam.toUpperCase();
    if (a !== "SHA1" && a !== "SHA256" && a !== "SHA512") {
      throw new TotpSecretError("Unsupported algorithm");
    }
    algorithm = a;
  }

  let digits: TotpConfig["digits"] = 6;
  const digitsParam = params.get("digits");
  if (digitsParam !== null) {
    if (digitsParam !== "6" && digitsParam !== "7" && digitsParam !== "8") {
      throw new TotpSecretError("Unsupported digits");
    }
    digits = Number(digitsParam) as TotpConfig["digits"];
  }

  let period = 30;
  const periodParam = params.get("period");
  if (periodParam !== null) {
    const p = Number(periodParam);
    if (!/^\d+$/.test(periodParam) || !Number.isSafeInteger(p) || p <= 0 || p > 86400) {
      throw new TotpSecretError("Invalid period");
    }
    period = p;
  }

  const { issuer: labelIssuer, label } = splitLabel(url.pathname.replace(/^\//, ""));
  const issuerParam = params.get("issuer")?.trim();
  const issuer = issuerParam ? issuerParam : labelIssuer;

  const cfg: TotpConfig = { secret, algorithm, digits, period };
  if (issuer) cfg.issuer = issuer;
  if (label) cfg.label = label;
  return cfg;
}

export function toOtpauthUri(cfg: TotpConfig): string {
  const label = encodeURIComponent(cfg.label ?? "");
  const path = cfg.issuer
    ? `${encodeURIComponent(cfg.issuer)}:${label}`
    : (cfg.label ?? "").includes(":")
      ? `:${label}`
      : label;
  const q = [`secret=${cfg.secret}`];
  if (cfg.issuer) q.push(`issuer=${encodeURIComponent(cfg.issuer)}`);
  q.push(`algorithm=${cfg.algorithm}`, `digits=${cfg.digits}`, `period=${cfg.period}`);
  return `otpauth://totp/${path}?${q.join("&")}`;
}

export function parseTotpInput(input: string): TotpConfig {
  const s = input.trim();
  if (s.toLowerCase().startsWith("otpauth:")) return parseOtpauthUri(s);
  return { secret: normalizeBase32(s), algorithm: "SHA1", digits: 6, period: 30 };
}
