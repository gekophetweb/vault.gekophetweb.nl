// Minimal protobuf encoder for Google Authenticator's MigrationPayload (test code only).
import { base32Decode } from "../../src/index.js";

const enc = new TextEncoder();

function varint(n: number): number[] {
  const out: number[] = [];
  let v = n;
  while (v > 0x7f) {
    out.push((v & 0x7f) | 0x80);
    v = Math.floor(v / 128);
  }
  out.push(v);
  return out;
}
const tag = (field: number, wire: number) => varint((field << 3) | wire);
const lenDelim = (field: number, bytes: Uint8Array) => [...tag(field, 2), ...varint(bytes.length), ...bytes];
const intField = (field: number, n: number) => [...tag(field, 0), ...varint(n)];

export type MigrationEntry = {
  secretBase32: string;
  name: string;
  issuer: string;
  algorithm: 0 | 1 | 2 | 3 | 4;
  digits: 0 | 1 | 2;
  type: 0 | 1 | 2;
  counter?: number;
};

export type BatchFields = { index: number; size: number; id: number };

export function encodeMigrationPayload(entries: MigrationEntry[], batch: BatchFields = { index: 0, size: 1, id: 123456 }): Uint8Array {
  const out: number[] = [];
  for (const e of entries) {
    const body = [
      ...lenDelim(1, base32Decode(e.secretBase32)),
      ...lenDelim(2, enc.encode(e.name)),
      ...lenDelim(3, enc.encode(e.issuer)),
      ...intField(4, e.algorithm),
      ...intField(5, e.digits),
      ...intField(6, e.type),
      ...(e.counter !== undefined ? intField(7, e.counter) : []),
    ];
    out.push(...lenDelim(1, Uint8Array.from(body)));
  }
  out.push(...intField(2, 1), ...intField(3, batch.size), ...intField(4, batch.index), ...intField(5, batch.id));
  return Uint8Array.from(out);
}

/** `otpauth-migration://offline?data=` with standard base64, URL-encoded. */
export function migrationUri(entries: MigrationEntry[], batch?: BatchFields): string {
  const bytes = encodeMigrationPayload(entries, batch);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return "otpauth-migration://offline?data=" + encodeURIComponent(btoa(bin));
}

export const SAMPLE_ENTRIES: MigrationEntry[] = [
  { secretBase32: "JBSWY3DPEHPK3PXP", name: "Café ☕:barista@example.com", issuer: "Café ☕", algorithm: 1, digits: 1, type: 2 },
  { secretBase32: "GEZDGNBVGY3TQOJQ", name: "octocat", issuer: "GitHub", algorithm: 2, digits: 2, type: 2 },
  { secretBase32: "JBSWY3DPEHPK3PXP", name: "me", issuer: "Old", algorithm: 1, digits: 1, type: 1, counter: 3 },
];

/** A migration link around arbitrary bytes (for malformed-payload tests). */
export function uriFromBytes(bytes: number[]): string {
  return "otpauth-migration://offline?data=" + encodeURIComponent(btoa(String.fromCharCode(...bytes)));
}
