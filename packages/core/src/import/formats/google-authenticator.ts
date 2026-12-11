import { fromUtf8 } from "../../crypto/encoding.js";
import { ImportError } from "../../errors.js";
import { base32Encode, TotpSecretError } from "../../totp/base32.js";
import type { ImportResult, ParseOptions } from "../types.js";
import { ResultBuilder, authenticatorItem, fromBase64, resolveLimits, toText, totpFromParts } from "../util.js";

const PREFIX = "otpauth-migration://";

/** Minimal protobuf reader: varints, length-delimited fields; other wire types are skipped. */
class Reader {
  private pos = 0;
  constructor(private readonly buf: Uint8Array) {}

  get done(): boolean {
    return this.pos >= this.buf.length;
  }

  varint(): number {
    let result = 0;
    let scale = 1;
    for (let i = 0; i < 10; i++) {
      const byte = this.buf[this.pos++];
      if (byte === undefined) throw new ImportError("The migration data is truncated");
      result += (byte & 0x7f) * scale;
      if ((byte & 0x80) === 0) return result;
      scale *= 128;
    }
    throw new ImportError("The migration data is corrupt");
  }

  bytes(): Uint8Array {
    const len = this.varint();
    if (this.pos + len > this.buf.length) throw new ImportError("The migration data is truncated");
    const out = this.buf.subarray(this.pos, this.pos + len);
    this.pos += len;
    return out;
  }

  skip(wire: number): void {
    if (wire === 0) this.varint();
    else if (wire === 2) this.bytes();
    else if (wire === 1) this.advance(8);
    else if (wire === 5) this.advance(4);
    else throw new ImportError("The migration data is corrupt");
  }

  private advance(n: number): void {
    if (this.pos + n > this.buf.length) throw new ImportError("The migration data is truncated");
    this.pos += n;
  }

  field(): { no: number; wire: number } {
    const tag = this.varint();
    return { no: Math.floor(tag / 8), wire: tag % 8 };
  }
}

type OtpParameters = { secret: Uint8Array; name: string; issuer: string; algorithm: number; digits: number; type: number };

function decodeParameters(buf: Uint8Array): OtpParameters {
  const p: OtpParameters = { secret: new Uint8Array(0), name: "", issuer: "", algorithm: 0, digits: 0, type: 0 };
  const r = new Reader(buf);
  while (!r.done) {
    const { no, wire } = r.field();
    if (no === 1 && wire === 2) p.secret = r.bytes();
    else if (no === 2 && wire === 2) p.name = fromUtf8(r.bytes());
    else if (no === 3 && wire === 2) p.issuer = fromUtf8(r.bytes());
    else if (no === 4 && wire === 0) p.algorithm = r.varint();
    else if (no === 5 && wire === 0) p.digits = r.varint();
    else if (no === 6 && wire === 0) p.type = r.varint();
    else r.skip(wire);
  }
  return p;
}

/** MigrationPayload.otp_parameters (field 1, repeated). */
function decodePayload(buf: Uint8Array): OtpParameters[] {
  const out: OtpParameters[] = [];
  const r = new Reader(buf);
  while (!r.done) {
    const { no, wire } = r.field();
    if (no === 1 && wire === 2) out.push(decodeParameters(r.bytes()));
    else r.skip(wire);
  }
  return out;
}

function dataParam(line: string): string {
  const q = line.indexOf("?");
  for (const pair of (q >= 0 ? line.slice(q + 1) : "").split("&")) {
    if (pair.startsWith("data=")) {
      // standard base64 may carry a raw "+": decodeURIComponent keeps it (it is not form-encoding)
      try {
        return decodeURIComponent(pair.slice(5));
      } catch {
        throw new ImportError("The migration link is malformed");
      }
    }
  }
  throw new ImportError("The migration link has no data");
}

/** Where one QR code sits in a multi-code export: `index` counts from 0, `id` is the same for every code of one export. */
export type MigrationBatch = { index: number; size: number; id: number };

/**
 * The batch fields of a Google Authenticator export link (MigrationPayload fields 3, 4 and 5), so a scanner can say
 * "2 of 3 scanned". Null when the text is not a readable migration link; a link without batch fields counts as 1 of 1.
 */
export function readMigrationBatch(link: string): MigrationBatch | null {
  const s = link.trim();
  if (!s.startsWith(PREFIX)) return null;
  try {
    const bytes = fromBase64(dataParam(s));
    if (!bytes) return null;
    const batch: MigrationBatch = { index: 0, size: 1, id: 0 };
    const r = new Reader(bytes);
    while (!r.done) {
      const { no, wire } = r.field();
      if (no === 3 && wire === 0) batch.size = Math.max(1, r.varint());
      else if (no === 4 && wire === 0) batch.index = r.varint();
      else if (no === 5 && wire === 0) batch.id = r.varint();
      else r.skip(wire);
    }
    return batch.index < batch.size ? batch : { ...batch, size: batch.index + 1 };
  } catch {
    return null;
  }
}

const ALGORITHMS: Record<number, string | undefined> = { 0: "SHA1", 1: "SHA1", 2: "SHA256", 3: "SHA512" };

/** Google Authenticator "Export accounts" links: otpauth-migration://offline?data=... (one per line). */
export async function parseGoogleAuthenticator(input: string | Uint8Array, opts?: ParseOptions): Promise<ImportResult> {
  const limits = resolveLimits(opts);
  const lines = toText(input, limits)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== "");
  if (lines.length === 0 || !lines.some((l) => l.startsWith(PREFIX))) {
    throw new ImportError("No otpauth-migration:// link found. Paste the text of the QR code from Google Authenticator's export.");
  }
  const b = new ResultBuilder(limits);
  for (const line of lines) {
    if (!line.startsWith(PREFIX)) {
      b.warn("A line that is not an otpauth-migration:// link was skipped");
      continue;
    }
    let params: OtpParameters[];
    try {
      const bytes = fromBase64(dataParam(line));
      if (!bytes) throw new ImportError("The migration link holds invalid data");
      params = decodePayload(bytes);
    } catch (e) {
      if (e instanceof ImportError) throw e;
      throw new ImportError("The migration link holds invalid data");
    }
    for (const p of params) {
      // `name` is usually "Issuer:account"; keep only the account part when the prefix is the issuer.
      let issuer = p.issuer.trim();
      let account = p.name.trim();
      const colon = account.indexOf(":");
      if (colon > 0) {
        const prefix = account.slice(0, colon).trim();
        if (issuer === "") issuer = prefix;
        if (prefix === issuer) account = account.slice(colon + 1).trim();
      }
      const shown = issuer || account || "Unnamed entry";
      if (p.type !== 2) {
        b.warn(`"${shown}": ${p.type === 1 ? "HOTP (counter-based)" : "unknown"} entry skipped, only time-based codes are supported`);
        continue;
      }
      const algorithm = ALGORITHMS[p.algorithm];
      if (!algorithm) {
        b.warn(`"${shown}": skipped (unsupported hash algorithm)`);
        continue;
      }
      if (p.digits > 2) {
        b.warn(`"${shown}": skipped (unsupported number of digits)`);
        continue;
      }
      try {
        const totp = totpFromParts({
          secret: base32Encode(p.secret),
          algorithm,
          digits: p.digits === 2 ? 8 : 6,
          period: 30,
          issuer,
          label: account,
        });
        b.add(authenticatorItem(totp, shown));
      } catch (e) {
        if (e instanceof ImportError) throw e;
        b.warn(`"${shown}": skipped (${e instanceof TotpSecretError ? e.message : "invalid entry"})`);
      }
    }
  }
  return b.result;
}
