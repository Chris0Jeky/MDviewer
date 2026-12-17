import { cellText, fence } from "./escape";
import { budget, count, type Lens } from "./lens";
import type { Problem, Readable, ReadableOptions } from "./types";

/**
 * `.env`, `.ini`, `.properties` and `.conf` files as readable key/value tables (READABLE_DATA.md,
 * D7). Comments are counted in the overview, sections become headings, and each entry becomes
 * one row of a Key/Value table. Entries whose key looks secret-bearing (a password, secret,
 * token, API/access/private key, auth, credential, cookie, session id and similar) show their
 * value inside a closed `<details>` disclosure, so the value stays masked until clicked. Keys,
 * values, section names and problem messages are escaped with `cellText`, so data cannot create
 * Markdown or HTML structure. Malformed lines are counted and listed with line and column in a
 * Problems section; a file with no valid entry shows the first problem and the raw text.
 * `maxRecords` (default 500 entries) and the value budget bound the tables.
 *
 * `.env` accepts `KEY=value`, optional `export`, quoted values and unquoted ` #` comments.
 * `.properties` follows Java's line continuations (odd trailing backslashes), `=/:/space`
 * separators and escapes (including `\uXXXX`). INI/conf accept `[section]` headings, comments
 * and `=`, `:` or whitespace separators; values stay literal.
 */

const MAX_PROBLEMS = 100;

type Format = "ENV" | "INI" | "Properties" | "Conf" | "Config";

interface Entry { key: string; value: string; line: number }
interface Section { name: string | null; line: number; entries: Entry[] }
interface Parsed {
  format: Format;
  sections: Section[];
  entries: number;
  comments: number;
  problems: Problem[];
}

function formatOf(fileName: string | undefined): Format {
  const extension = /\.([^.\\/]+)$/.exec((fileName ?? "").toLowerCase())?.[1];
  if (extension === "env") return "ENV";
  if (extension === "properties") return "Properties";
  if (extension === "conf") return "Conf";
  if (extension === "ini") return "INI";
  return "Config";
}

/** The first unescaped `=` or `:` in `text`, or -1. */
function separatorIndex(text: string): number {
  for (let index = 0; index < text.length; index++) {
    const char = text.charAt(index);
    if (char === "\\") { index++; continue; }
    if (char === "=" || char === ":") return index;
  }
  return -1;
}

function unescapeKey(text: string): string {
  return text.replace(/\\([:= ])/g, "$1");
}

/** Secret-bearing key names, matched on lower-case tokens (camelCase is split first). */
function isSecretKey(key: string): boolean {
  const normalized = key.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
  const tokens = normalized.split(/[^a-z0-9]+/).filter(Boolean);
  for (const token of tokens) {
    if (token === "pass" || token === "pwd" || token === "auth" || token === "cookie" || token === "cookies"
      || token === "credential" || token === "credentials" || token === "authorization" || token === "bearer"
      || token === "jwt" || token === "csrf" || token === "xsrf" || token === "dsn" || token === "passphrase"
      || token === "authorisation" || token === "sessionid" || token === "apikey" || token === "accesskey"
      || token === "privatekey" || token === "secretkey" || token === "clientsecret") return true;
    if (/(?:pass(?:word|wd|phrase)|secret|token|credential|authorization|cookie|apikey|accesskey|privatekey|sessionid)/.test(token)) return true;
  }
  if (tokens.some((token, index) => token === "session" && tokens[index + 1] === "id")) return true;
  if (tokens.includes("key")) {
    if (tokens.length === 1) return true;
    if (tokens.some(token => token === "api" || token === "access" || token === "private" || token === "secret"
      || token === "auth" || token === "client" || token === "master" || token === "signing" || token === "encryption"
      || token === "encrypt" || token === "hmac" || token === "ssh" || token === "license")) return true;
  }
  return false;
}

type EnvValue = { value: string } | { error: string; column: number };

function unescapeEnvDouble(text: string): string {
  let out = "";
  for (let index = 0; index < text.length; index++) {
    const char = text.charAt(index);
    if (char !== "\\" || index + 1 >= text.length) { out += char; continue; }
    const next = text.charAt(++index);
    if (next === "n") out += "\n";
    else if (next === "r") out += "\r";
    else if (next === "t") out += "\t";
    else if (next === '"' || next === "\\" || next === "$" || next === "'") out += next;
    else out += "\\" + next;
  }
  return out;
}

/** Parse a `.env` value from its trimmed source; `column` is the 1-based column of `raw`. */
function parseEnvValue(raw: string, column: number): EnvValue {
  if (raw === "") return { value: "" };
  const quote = raw.startsWith('"') ? '"' : raw.startsWith("'") ? "'" : "";
  if (!quote) {
    // Unquoted ` # comment` is ignored; `#` inside a value stays.
    for (let index = 0; index < raw.length; index++) {
      const char = raw.charAt(index);
      if (char === "\\") { index++; continue; }
      if (char === "#" && index > 0 && /\s/.test(raw.charAt(index - 1))) return { value: raw.slice(0, index).trimEnd() };
    }
    return { value: raw };
  }
  let close = -1;
  for (let index = 1; index < raw.length; index++) {
    if (quote === '"' && raw.charAt(index) === "\\") { index++; continue; }
    if (raw.charAt(index) === quote) { close = index; break; }
  }
  if (close < 0) return { error: "Unterminated quoted value.", column };
  const after = raw.slice(close + 1);
  const rest = after.trim();
  if (rest !== "" && !rest.startsWith("#")) {
    const leading = after.length - after.trimStart().length;
    return { error: "Unexpected text after quoted value.", column: column + close + 1 + leading };
  }
  const inside = raw.slice(1, close);
  return { value: quote === '"' ? unescapeEnvDouble(inside) : inside };
}

function trailingBackslashes(text: string): number {
  let count = 0;
  for (let index = text.length - 1; index >= 0 && text.charAt(index) === "\\"; index--) count++;
  return count;
}

interface Unescaped { text: string; error?: string }

/** Java `.properties` escapes: `\t`, `\n`, `\r`, `\f`, `\uXXXX` and `\x` for any other char. */
function unescapeProperties(text: string): Unescaped {
  if (!text.includes("\\")) return { text };
  let out = "";
  for (let index = 0; index < text.length; index++) {
    const char = text.charAt(index);
    if (char !== "\\") { out += char; continue; }
    if (index + 1 >= text.length) break;
    const next = text.charAt(++index);
    if (next === "t") out += "\t";
    else if (next === "n") out += "\n";
    else if (next === "r") out += "\r";
    else if (next === "f") out += "\f";
    else if (next === "u") {
      const hex = text.slice(index + 1, index + 5);
      if (!/^[0-9a-fA-F]{4}$/.test(hex)) return { text: out, error: "Invalid \\u escape." };
      out += String.fromCharCode(parseInt(hex, 16));
      index += 4;
    } else out += next;
  }
  return { text: out };
}

function parseConfig(text: string, format: Format): Parsed {
  const source = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const lines = source.split("\n");
  const sections: Section[] = [{ name: null, line: 1, entries: [] }];
  let current = sections[0]!;
  const problems: Problem[] = [];
  let entries = 0;
  let comments = 0;

  const finish = (): Parsed => ({
    format,
    sections: sections.filter(section => section.name !== null || section.entries.length > 0),
    entries, comments, problems,
  });

  if (format === "Properties") {
    let index = 0;
    while (index < lines.length) {
      const startLine = index + 1;
      const firstRaw = lines[index]!;
      const first = firstRaw.replace(/^[ \t\f]+/, "");
      if (first.trim() === "") { index++; continue; }
      if (first.startsWith("#") || first.startsWith("!")) { comments++; index++; continue; }
      const parts: string[] = [];
      let lineText = first;
      let trailing = trailingBackslashes(lineText);
      while (trailing % 2 === 1 && index + 1 < lines.length) {
        parts.push(lineText.slice(0, -1));
        index++;
        lineText = lines[index]!.replace(/^[ \t\f]+/, "");
        trailing = trailingBackslashes(lineText);
      }
      if (trailing % 2 === 1) lineText = lineText.slice(0, -1);
      parts.push(lineText);
      index++;
      const logical = parts.join("");

      let at = 0;
      while (at < logical.length) {
        const char = logical.charAt(at);
        if (char === "\\") { at += 2; continue; }
        if (char === "=" || char === ":" || char === " " || char === "\t" || char === "\f") break;
        at++;
      }
      let keyRaw: string;
      let valueRaw: string;
      if (at >= logical.length) {
        keyRaw = logical;
        valueRaw = "";
      } else {
        keyRaw = logical.slice(0, at);
        while (at < logical.length && /[ \t\f]/.test(logical.charAt(at))) at++;
        if (logical.charAt(at) === "=" || logical.charAt(at) === ":") at++;
        while (at < logical.length && /[ \t\f]/.test(logical.charAt(at))) at++;
        valueRaw = logical.slice(at);
      }
      const column = firstRaw.length - first.length + 1;
      const keyResult = unescapeProperties(keyRaw);
      if (keyResult.error) {
        problems.push({ message: keyResult.error, line: startLine, column });
        continue;
      }
      if (keyResult.text === "") {
        problems.push({ message: "Key name is missing.", line: startLine, column });
        continue;
      }
      const valueResult = unescapeProperties(valueRaw);
      if (valueResult.error) {
        problems.push({ message: valueResult.error, line: startLine, column });
        continue;
      }
      current.entries.push({ key: keyResult.text, value: valueResult.text, line: startLine });
      entries += 1;
    }
    return finish();
  }

  for (const [lineIndex, rawLine] of lines.entries()) {
    const lineNumber = lineIndex + 1;
    const indent = rawLine.length - rawLine.trimStart().length;
    const trimmed = rawLine.trim();
    if (trimmed === "") continue;
    const isComment = format === "ENV"
      ? trimmed.startsWith("#")
      : trimmed.startsWith("#") || trimmed.startsWith(";");
    if (isComment) { comments += 1; continue; }

    if (format !== "ENV" && trimmed.startsWith("[") && trimmed.endsWith("]")) {
      const name = trimmed.slice(1, -1).trim();
      if (!name) {
        problems.push({ message: "Section name is empty.", line: lineNumber, column: indent + 2 });
        continue;
      }
      const section: Section = { name, line: lineNumber, entries: [] };
      sections.push(section);
      current = section;
      continue;
    }

    let body = rawLine.slice(indent);
    let offset = indent;
    if (format === "ENV") {
      const exported = /^export[ \t]+/.exec(body);
      if (exported) {
        offset += exported[0].length;
        body = body.slice(exported[0].length);
      }
      const separator = body.indexOf("=");
      if (separator < 0) {
        problems.push({ message: "Expected KEY=VALUE.", line: lineNumber, column: offset + 1 });
        continue;
      }
      const key = body.slice(0, separator).trim();
      if (!key) {
        problems.push({ message: "Key name is missing.", line: lineNumber, column: offset + 1 });
        continue;
      }
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
        problems.push({ message: `Invalid variable name "${key.slice(0, 80)}".`, line: lineNumber, column: offset + 1 });
        continue;
      }
      let valueAt = separator + 1;
      while (valueAt < body.length && (body.charAt(valueAt) === " " || body.charAt(valueAt) === "\t")) valueAt++;
      const raw = body.slice(valueAt).trimEnd();
      const value = parseEnvValue(raw, offset + valueAt + 1);
      if ("error" in value) {
        problems.push({ message: value.error, line: lineNumber, column: value.column });
        continue;
      }
      current.entries.push({ key, value: value.value, line: lineNumber });
      entries += 1;
      continue;
    }

    const separator = separatorIndex(body);
    let key: string;
    let value: string;
    if (separator >= 0) {
      key = unescapeKey(body.slice(0, separator).trim());
      value = body.slice(separator + 1).trim();
    } else {
      const spaced = /^(\S+)[ \t]+(.*)$/.exec(body.trim());
      if (!spaced) {
        problems.push({
          message: "Expected key = value, key: value or key value.",
          line: lineNumber,
          column: offset + 1,
        });
        continue;
      }
      key = unescapeKey(spaced[1]!);
      value = spaced[2]!.trim();
    }
    if (!key) {
      problems.push({ message: "Key name is missing.", line: lineNumber, column: offset + 1 });
      continue;
    }
    current.entries.push({ key, value, line: lineNumber });
    entries += 1;
  }
  return finish();
}

function valueCell(entry: Entry): string {
  if (entry.value === "") return "(empty)";
  const escaped = cellText(entry.value);
  if (!isSecretKey(entry.key)) return escaped;
  return `<details><summary>Show value</summary>${escaped}</details>`;
}

export function configView(text: string, size: string, lens: Lens, options: ReadableOptions): Readable {
  const format = formatOf(options.fileName);
  const parsed = parseConfig(text, format);

  if (!parsed.entries && parsed.problems.length) {
    const first = parsed.problems[0]!;
    lens.line(`${format} \u00b7 ${size} \u00b7 invalid document`);
    lens.line();
    lens.line(`Line ${first.line}, column ${first.column}: ${cellText(first.message)}`);
    lens.line();
    lens.line(fence(text));
    return { markdown: lens.finish(), problems: parsed.problems, truncated: false, map: lens.map };
  }

  const namedSections = parsed.sections.filter(section => section.name !== null).length;
  const facts = [`${format} \u00b7 ${size}`];
  if (namedSections) facts.push(count(namedSections, "section"));
  facts.push(`${parsed.entries.toLocaleString("en-US")} ${parsed.entries === 1 ? "entry" : "entries"}`);
  if (parsed.comments) facts.push(count(parsed.comments, "comment"));
  if (parsed.problems.length) facts.push(`${parsed.problems.length.toLocaleString("en-US")} not valid`);
  lens.line(facts.join(" \u00b7 "));
  lens.line();

  const maxEntries = budget(options.maxRecords, 500);
  let shown = 0;
  let cut = false;
  for (const section of parsed.sections) {
    if (!section.entries.length) continue;
    if (shown >= maxEntries) { cut = true; break; }
    const rows: string[] = [];
    for (const entry of section.entries) {
      if (shown >= maxEntries || !lens.take(2)) { cut = true; break; }
      shown += 1;
      rows.push(`| ${cellText(entry.key)} | ${valueCell(entry)} |`);
    }
    if (rows.length) {
      if (section.name !== null) {
        lens.line(`## ${cellText(section.name)}`);
        lens.line();
      }
      lens.line("| Key | Value |");
      lens.line("| --- | --- |");
      for (const row of rows) lens.line(row);
      lens.line();
    }
    if (cut) break;
  }
  if (shown < parsed.entries) cut = true;
  if (cut) {
    lens.truncated = true;
    lens.line(`Showing ${shown.toLocaleString("en-US")} of ${parsed.entries.toLocaleString("en-US")} entries.`);
    lens.line();
  }
  if (parsed.problems.length) {
    lens.line("## Problems");
    lens.line();
    for (const problem of parsed.problems.slice(0, MAX_PROBLEMS)) {
      lens.line(`- Line ${problem.line}, column ${problem.column}: ${cellText(problem.message)}`);
    }
    if (parsed.problems.length > MAX_PROBLEMS) {
      lens.line();
      lens.line(`Showing the first ${MAX_PROBLEMS.toLocaleString("en-US")} of ${parsed.problems.length.toLocaleString("en-US")} problems.`);
    }
  }
  return { markdown: lens.finish(), problems: parsed.problems, truncated: lens.truncated, map: lens.map };
}
