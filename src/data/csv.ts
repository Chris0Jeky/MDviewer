import type { JsonValue } from "./json";
import type { Problem } from "./types";

/** `rows` counts every data row; `value` holds only the first `keep` of them. */
export interface CsvResult { value: Extract<JsonValue, { kind: "array" }>; rows: number; columns: number; keys: string[]; problems: Problem[] }

/** Excel's own first line, `sep=;`: it names the delimiter and is not a record. */
const DECLARED = /^(?:"sep=([^"\r\n])"|sep=([^"\r\n]))(?:\r\n?|\n|$)/i;
const CANDIDATES = [",", ";", "\t"]; // the first wins a tie, so a comma file stays one
const SAMPLE = 65_536;

/**
 * The delimiter: the one `sep=` declares, a tab for a `.tsv` name, else read from the start of the
 * file. Only a delimiter in the header (outside quotes) counts. Where the header holds several, the
 * one most records use as often as the header does wins. In that count a comma or semicolon before a space
 * is weak evidence and a lone comma between digits none: Excel writes `1,20;High St, Paris` unquoted
 * where the decimal mark is a comma. A title above the table holds no delimiter: see `belowTitle`.
 */
export function csvDelimiter(text: string, fileName = ""): string {
  const declared = DECLARED.exec(text.slice(0, 16));
  if (declared) return (declared[1] ?? declared[2])!;
  if (/\.tsv$/i.test(fileName)) return "\t";
  const records: Evidence[] = [];
  const blank = (): Evidence => ({ at: 0, counts: [0, 0, 0], weights: [0, 0, 0] });
  const sample = text.slice(0, SAMPLE);
  let record = blank(), start = 0, fieldStart = true, quoted = false, commas = 0;
  for (let at = 0; at < sample.length; at++) {
    const c = sample[at]!;
    if (quoted) {
      if (c === '"') { if (sample[at + 1] === '"') at++; else quoted = false; }
    } else if (c === "\r" || c === "\n") {
      if (at > start) records.push(record);
      record = blank(); record.at = start = at + 1; fieldStart = true; commas = 0;
    } else if (c === '"' && fieldStart) { quoted = true; fieldStart = false; }
    else {
      const index = CANDIDATES.indexOf(c);
      fieldStart = index >= 0;
      if (index < 0) continue;
      commas = c === "," ? commas + 1 : 0;
      const decimal = commas === 1 && /\d/.test(sample[at - 1] ?? "") && /\d/.test(sample[at + 1] ?? "");
      record.counts[index]!++;
      record.weights[index] = Math.max(record.weights[index]!, decimal ? 0 : sample[at + 1] === " " ? 1 : 2);
    }
  }
  // A last record the sample cuts short says nothing, unless it is all there is.
  if (start < sample.length && (text.length <= SAMPLE || !records.length)) records.push(record);
  const header = records[0]?.counts ?? [];
  let best = 0, bestScore = -1;
  for (const index of CANDIDATES.keys()) {
    if (!header[index]) continue;
    const score = records.reduce((sum, r) => r.counts[index] === header[index] ? sum + r.weights[index]! : sum, 0);
    if (score > bestScore) { best = index; bestScore = score; }
  }
  // One that no later record holds came from a title or a comment above the table.
  if (records.length > 1 && !records.some((r, i) => i && r.counts[best])) best = 0;
  return CANDIDATES[best || belowTitle(sample, records)]!;
}

/** One record of the sample: where it starts, and per candidate how often it holds it and the best evidence there. */
interface Evidence { at: number; counts: number[]; weights: number[] }

/** A field that is a number, an amount or a date: digits and no letters. */
const FIGURE = /^[^\p{L}\d]*\d[^\p{L}]*$/u;

/**
 * The candidate that makes a table of the records below a title (`Sales 2024`, then `Month;Sales`), else the
 * comma, 0. A text column can hold semicolons too, so a table needs all of: the same number of them in at least
 * two records and four of five from the first on (lines without one at the end are notes, unless commas make a
 * table of them: then the others are facts about it); no comma that may be the delimiter up to there; and a blank
 * line above it, or a column of figures under a name (in three records if there are only two columns). A tab needs
 * neither of the last two: text rarely holds one in every line.
 */
function belowTitle(sample: string, records: readonly Evidence[]): number {
  for (const index of [2, 1]) {
    const often = new Map<number, number>();
    for (const r of records.slice(1)) if (r.weights[index] === 2) often.set(r.counts[index]!, (often.get(r.counts[index]!) ?? 0) + 1);
    const [count, same] = [...often].reduce((most, one) => one[1] > most[1] ? one : most, [0, 0]);
    if (same < 2) continue;
    const first = records.findIndex((r, i) => i > 0 && r.counts[index] === count);
    let last = records.length - 1;
    while (!records[last]!.counts[index]) last--;
    if (same * 5 < (last - first + 1) * 4) continue;
    const head = records[first]!;
    const commas = records.slice(0, first + 1).some(r => r.weights[0] === 2)
      || (head.weights[0]! > 0 && records.slice(first + 1).some(r => r.weights[0]! > 0 && r.counts[0] === head.counts[0]));
    const below = records.some((r, i) => i > first && !r.counts[index] && r.weights[0] === 2 && records[i + 1]?.counts[0] === r.counts[0]);
    if (commas || below) continue;
    if (index === 2 || /(?:\r\n|\n|\r(?!\n))(?:\r\n?|\n)$/.test(sample.slice(Math.max(0, head.at - 4), head.at))) return index;
    if (count === 1 && same < 3) continue;
    const { keys, value } = parseCsv(sample.slice(head.at), CANDIDATES[index], 20);
    const cells = value.items.flatMap(item => item.kind === "object" ? [item.entries.slice(0, count + 1).map(e => e.value)] : []);
    const figures = keys.slice(0, count + 1).some((key, column) => {
      const below = cells.map(row => row[column]).flatMap(cell => cell?.kind === "string" && cell.value ? [cell.value] : []);
      return /\p{L}/u.test(key) && below.length > 0 && below.every(cell => FIGURE.test(cell));
    });
    if (figures) return index;
  }
  return 0;
}

/**
 * RFC 4180 fields, with all three common record terminators. No scalar coercion. Only the header
 * and the first `keep` data rows are kept as cells; later rows are scanned and counted, so a huge
 * file costs time but not an object per cell. A `sep=` line and empty lines are not records; line
 * numbers stay those of the file.
 */
export function parseCsv(text: string, delimiter = ",", keep = Infinity): CsvResult {
  type Cell = Extract<JsonValue, { kind: "string" }>;
  const rows: Cell[][] = [];
  let seen = 0, widest = 0; // all records, the header included, and the longest of the data rows
  const problems: Problem[] = [];
  let at = 0, line = 1, column = 1;
  function next(): string {
    const c = text[at++]!;
    if (c === "\r") { line++; column = 1; }
    else if (c === "\n") { if (text[at - 2] !== "\r") line++; column = 1; }
    else column++;
    return c;
  }
  function atSeparator(): boolean {
    const c = text[at];
    return c === delimiter || c === "\r" || c === "\n";
  }
  const skip = DECLARED.exec(text.slice(0, 16))?.[0].length ?? 0;
  while (at < skip) next();
  while (at < text.length) {
    if (text[at] === "\r" || text[at] === "\n") { next(); continue; }
    // Once the display budget is spent, count and validate in place. A single
    // off-screen record can itself be huge; do not build its strings or cell objects.
    const row: Cell[] | undefined = seen <= keep ? [] : undefined;
    let width = 0;
    while (true) {
      const fieldLine = line, fieldColumn = column;
      let value = "";
      if (text[at] === '"') {
        next();
        const start = at;
        let closed = false, escaped = false;
        while (at < text.length) {
          if (next() !== '"') continue;
          if (text[at] === '"') { next(); escaped = true; }
          else { closed = true; break; }
        }
        if (row) {
          value = text.slice(start, closed ? at - 1 : at);
          if (escaped) value = value.replace(/""/g, '"');
        }
        if (!closed) problems.push({ line: fieldLine, column: fieldColumn, message: "Unterminated quoted field" });
        if (at < text.length && !atSeparator()) {
          problems.push({ line, column, message: "Unexpected text after a quoted field" });
          const suffix = at;
          while (at < text.length && !atSeparator()) next();
          if (row) value += text.slice(suffix, at);
        }
      } else {
        const start = at;
        let quoted = false; // one problem per field, however many stray quotes it holds
        while (at < text.length && !atSeparator()) {
          if (text[at] === '"' && !quoted) { quoted = true; problems.push({ line, column, message: "Quote in an unquoted field" }); }
          next();
        }
        if (row) value = text.slice(start, at);
      }
      width++;
      row?.push({ line: fieldLine, column: fieldColumn, kind: "string", value });
      if (text[at] !== delimiter) break;
      next();
    }
    if (row) rows.push(row); // the header is seen 0
    if (seen++ > 0) widest = Math.max(widest, width);
    if (text[at] === "\r") { next(); if (text[at] === "\n") next(); }
    else if (text[at] === "\n") next();
  }
  const header = rows.shift() ?? [];
  const columns = Math.max(widest, header.length);
  // Reserve names globally: literal headers such as "x (2)" or "column 3" must not collide.
  const used = new Set<string>();
  const nextSuffix = new Map<string, number>(); // per base name, so many duplicates stay linear
  const keys = Array.from({ length: columns }, (_, index) => {
    const base = header[index]?.value || `column ${index + 1}`;
    let key = base, suffix = nextSuffix.get(base) ?? 2;
    while (used.has(key)) key = `${base} (${suffix++})`;
    nextSuffix.set(base, suffix);
    used.add(key);
    return key;
  });
  const items = rows.map(row => ({
    kind: "object" as const, line: row[0]!.line, column: row[0]!.column,
    entries: row.map((value, index): { key: string; value: JsonValue } => ({ key: keys[index]!, value })),
  }));
  // A header column no row reaches would vanish from the table. Name it once, as a blank
  // cell on the first record (not on every row: a ragged file stays linear in its size).
  const reached = widest;
  if (items[0] && reached < keys.length) {
    const { line, column } = items[0];
    for (const key of keys.slice(reached)) items[0].entries.push({ key, value: { line, column, kind: "literal", raw: "" } });
  }
  return {
    value: { kind: "array", line: 1, column: 1, items },
    rows: Math.max(0, seen - 1), columns, keys, problems,
  };
}
