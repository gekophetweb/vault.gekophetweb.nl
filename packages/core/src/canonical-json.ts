import { utf8 } from "./crypto/encoding.js";

function canonical(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) throw new TypeError("canonicalJson: only safe integers are allowed");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (typeof value === "object") {
    const o = value as Record<string, unknown>;
    const keys = Object.keys(o).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(",")}}`;
  }
  throw new TypeError("canonicalJson: unsupported value");
}

/**
 * Deterministic bytes for signing; other platforms must reproduce them exactly.
 * - Output is the raw UTF-8 encoding of the text (no BOM); non-ASCII characters are not escaped.
 * - Strings are written as JavaScript `JSON.stringify` writes them: escapes only for `"`, `\\`, the control
 *   characters U+0000-U+001F (`\b \t \n \f \r` short forms, others `\u00xx` lower-case hex) and lone surrogates.
 * - Objects: keys sorted by UTF-16 code unit, written as `{"k":v,...}`; no whitespace anywhere.
 * - Arrays keep their order. Booleans and null as JSON.
 * - Numbers must be safe integers (no fractions, exponents, -0 output other than "0", NaN or Infinity).
 * - `undefined`, functions, symbols and bigint are refused with a TypeError (never silently dropped).
 */
export function canonicalJson(value: unknown): Uint8Array {
  return utf8(canonical(value));
}
