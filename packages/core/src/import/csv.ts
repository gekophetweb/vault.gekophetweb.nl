import Papa from "papaparse";
import { ImportError } from "../errors.js";

/**
 * Lines that are read for each row that fits, as blank ones count too. Beyond that the file is refused: it was cut off there
 * without a word, and lost its last logins (security audit 2026-12-29, fifteenth round).
 */
const LINES_PER_ROW = 3;

/** Most columns a CSV may have: every row gets a value for each (security review 2026-12-23). */
const MAX_COLUMNS = 1_000;

export type CsvTable = { headers: string[]; rows: Record<string, string>[] };

/**
 * Parses CSV text: BOM stripped, CRLF or LF, quoted commas and newlines kept exactly, blank lines skipped.
 * With `maxItems`, more rows than that is an error. `onlyHeader`: the rows aren't all read.
 * Header names are trimmed; a repeated header keeps its name for the first column and becomes "name (2)", "name (3)" ... for the others, so every column has a unique key.
 */
export function parseCsv(text: string, opts: { delimiter?: string; maxItems?: number; onlyHeader?: boolean } = {}): CsvTable {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const res = Papa.parse<string[]>(src, {
    delimiter: opts.delimiter ?? ",",
    skipEmptyLines: true,
    header: false,
    // Stops early on huge files: past what is refused below.
    ...(opts.onlyHeader ? { preview: 3 } : opts.maxItems !== undefined ? { preview: (opts.maxItems + 1) * LINES_PER_ROW + 1 } : {}),
  });
  if (res.errors.some((e) => e.type === "Quotes")) throw new ImportError("The file is not valid CSV (unbalanced quotes)");
  const [head, ...body] = res.data;
  if (!head) throw new ImportError("The CSV file is empty");
  if (!opts.onlyHeader && opts.maxItems !== undefined && (body.length > opts.maxItems || res.meta.truncated)) {
    throw new ImportError(`Too many items: an import can hold at most ${opts.maxItems} items, and this CSV has more rows. Import it in parts.`);
  }
  if (head.length > MAX_COLUMNS) throw new ImportError(`Too many columns: a CSV can have at most ${MAX_COLUMNS}`);
  const seen = new Map<string, number>();
  const headers = head.map((raw) => {
    const h = raw.trim();
    if (h === "") return h;
    const n = (seen.get(h) ?? 0) + 1;
    seen.set(h, n);
    return n === 1 ? h : `${h} (${n})`;
  });
  // The rows share one lookup by name: they have the same columns.
  const names = new Map<string, string>();
  for (const h of headers) if (h !== "" && !names.has(h.toLowerCase())) names.set(h.toLowerCase(), h);
  const rows = body.map((cells) => {
    const row: Record<string, string> = {};
    columnNames.set(row, names);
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

/** The columns of a parsed row by lower-case name. */
const columnNames = new WeakMap<object, ReadonlyMap<string, string>>();

/** Case-insensitive column lookup in a row of `parseCsv`; the first matching name wins. */
export function pick(row: Record<string, string>, ...names: string[]): string | undefined {
  const lower = columnNames.get(row) ?? new Map(Object.keys(row).reverse().map((key) => [key.toLowerCase(), key]));
  for (const n of names) {
    const k = lower.get(n);
    if (k !== undefined) return row[k];
  }
  return undefined;
}

/** The non-empty, unique column names of a CSV text (for a column-mapping screen); reads only the first rows. */
export function csvHeaderNames(text: string): string[] {
  return parseCsv(text, { delimiter: sniffDelimiter(text), onlyHeader: true }).headers.filter((h) => h !== "");
}
