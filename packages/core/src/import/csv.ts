import Papa from "papaparse";
import { ImportError } from "../errors.js";

export type CsvTable = { headers: string[]; rows: Record<string, string>[] };

/**
 * Parses CSV text: BOM stripped, CRLF or LF, quoted commas and newlines kept exactly, blank lines skipped.
 * Header names are trimmed; a duplicate header keeps its first column.
 */
export function parseCsv(text: string, opts: { delimiter?: string; maxItems?: number } = {}): CsvTable {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const res = Papa.parse<string[]>(src, {
    delimiter: opts.delimiter ?? ",",
    skipEmptyLines: true,
    header: false,
    // stop early on huge files: the header, maxItems rows, and one more so the cap check still fires
    ...(opts.maxItems !== undefined ? { preview: opts.maxItems + 2 } : {}),
  });
  if (res.errors.some((e) => e.type === "Quotes")) throw new ImportError("The file is not valid CSV (unbalanced quotes)");
  const [head, ...body] = res.data;
  if (!head) throw new ImportError("The CSV file is empty");
  const headers = head.map((h) => h.trim());
  const rows = body.map((cells) => {
    const row: Record<string, string> = {};
    headers.forEach((h, i) => {
      if (h !== "" && !(h in row)) row[h] = cells[i] ?? "";
    });
    return row;
  });
  return { headers, rows };
}

/** Guesses `,` `;` tab or `|` from the header line. */
export function sniffDelimiter(text: string): string {
  const first = (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text).split(/\r?\n/, 1)[0] ?? "";
  let best = ",";
  let bestN = 0;
  for (const d of [",", ";", "\t", "|"]) {
    const n = first.split(d).length - 1;
    if (n > bestN) {
      best = d;
      bestN = n;
    }
  }
  return best;
}

/** Case-insensitive column lookup; the first matching name wins. */
export function pick(row: Record<string, string>, ...names: string[]): string | undefined {
  const lower = new Map<string, string>();
  for (const key of Object.keys(row)) if (!lower.has(key.toLowerCase())) lower.set(key.toLowerCase(), key);
  for (const n of names) {
    const k = lower.get(n);
    if (k !== undefined) return row[k];
  }
  return undefined;
}
