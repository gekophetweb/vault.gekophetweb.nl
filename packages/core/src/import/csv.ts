import Papa from "papaparse";
import { ImportError } from "../errors.js";

/**
 * Lines that are read for each row that fits, as blank ones count too. Beyond that the file is refused: it was cut off there
 * without a word, and lost its last logins (security audit 2026-12-29, fifteenth round).
 */
const LINES_PER_ROW = 3;

/** Most columns a CSV may have: every row gets a value for each (security review 2026-12-23). */
const MAX_COLUMNS = 1_000;

/**
 * `src` with one kind of line end outside quotes: of CRLF and LF together, the parser splits on one only, and hid the other
 * rows in a cell, without a word (security audit 2026-12-31, sixteenth round). A lone CR among them stays as it is: it may be part of a
 * value, and where it ended a row, the row before has too many cells (below). Nothing in quotes is touched.
 */
function oneLineEnd(src: string, delimiter: string): { text: string; newline: "\n" | "\r" } {
  if (!src.includes("\r")) return { text: src, newline: "\n" };
  const parts: string[] = [];
  let from = 0;
  let lf = false;
  let start = true; // of a cell: only there a quote opens one
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    if (start && c === '"') {
      // To the quote that closes it: followed by a delimiter or a line end, after spaces at most, as the parser has it.
      for (;;) {
        i = src.indexOf('"', i + 1);
        if (i === -1) break;
        if (src[i + 1] === '"') {
          i++;
          continue;
        }
        let j = i + 1;
        while (src[j] === " " && delimiter !== " ") j++;
        const next = src[j];
        if (next === undefined || next === delimiter || next === "\n" || next === "\r") break;
      }
      if (i === -1) break;
      start = false;
    } else if (c === "\n") {
      lf = true;
      start = true;
    } else if (c === "\r") {
      if (src[i + 1] === "\n") {
        parts.push(src.slice(from, i));
        from = i + 1;
      }
      start = true;
    } else start = c === delimiter;
  }
  parts.push(src.slice(from));
  return { text: parts.join(""), newline: lf ? "\n" : "\r" };
}

export type CsvTable = { headers: string[]; rows: Record<string, string>[] };

/**
 * Parses CSV text: BOM stripped, CRLF or LF (or both), quoted commas and newlines kept exactly, blank lines skipped.
 * A row with more values than the header has columns is an error, as something is then in the wrong place.
 * With `maxItems`, more rows than that is an error. `onlyHeader`: the rows aren't all read.
 * Header names are trimmed; a repeated header keeps its name for the first column and becomes "name (2)", "name (3)" ... for the others, so every column has a unique key.
 */
export function parseCsv(text: string, opts: { delimiter?: string; maxItems?: number; onlyHeader?: boolean } = {}): CsvTable {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const delimiter = opts.delimiter ?? ",";
  const { text: lines, newline } = oneLineEnd(src, delimiter);
  const res = Papa.parse<string[]>(lines, {
    delimiter,
    newline,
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
  const rows = body.map((cells, n) => {
    // Empty ones at the end are only delimiters too many.
    if (cells.length > head.length && cells.slice(head.length).some((c) => c.trim() !== "")) {
      throw new ImportError(`Row ${n + 2} of this CSV has more values than the first row has columns, so it can't be read safely. Nothing was imported.`);
    }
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
  const first = (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text).split(/[\r\n]/, 1)[0] ?? "";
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
