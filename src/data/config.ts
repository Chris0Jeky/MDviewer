import { cellText, fence } from "./escape";
import { budget, count, type Lens } from "./lens";
import { splitLines } from "./lines";
import type { Problem, Readable, ReadableOptions } from "./types";

/**
 * `.env`, `.ini`, `.properties` and `.conf` files as readable key/value tables (READABLE_DATA.md,
 * D7). Comments are counted in the overview, sections become headings, and each entry becomes
 * one row of a Key/Value table. Entries whose key looks secret-bearing (a password, secret,
 * token, API/access/private key, auth, credential, cookie, session id and similar) show their
 * value inside a closed `<details>` disclosure, so the value stays masked until clicked. Keys,
 * values, section names and problem messages are escaped with `cellText`, so data cannot create
 * Markdown or HTML structure. Malformed lines are counted (the first 100 problems kept) and listed
 * with line and column in a Problems section; a file with no valid entry shows the first problem
 * and the raw text with secret-looking values redacted. `maxRecords` (default 500 entries) and the
 * value budget bound stored entries and tables.
 *
 * `.env` accepts `KEY=value`, optional `export`, quoted values (including multiline quotes) and
 * unquoted ` #` comments. `.properties` follows Java's line continuations (odd trailing
 * backslashes), `=/:/space` separators and escapes (including `\uXXXX`). INI/conf accept
 * `[section]` headings, comments and `=`, `:` or whitespace separators (`splitIniLine`); values stay
 * literal and go on in the lines indented below them (`continues`) or, in `.conf`, after a final `\`.
 * Values holding a secret of their own (URL userinfo, a webhook path, a connection-string
 * password; see `secretSpans`) are masked too. Problem messages never quote the line. Every
 * scan over keys and values is linear, so a long key or value cannot stall the reader.
 *
 * An nginx or Apache `.conf` file is a program, not a table: it is shown as code, without its comments
 * and with every value the table would mask, and more, replaced by `<redacted>` (`blockLines`).
 */

const MAX_PROBLEMS = 100;

type Format = "ENV" | "INI" | "Properties" | "Conf" | "Config";

/**
 * `more` holds the further lines of an INI/conf value, joined by `glue` (a line break if absent), and `last` the
 * newest line of all that is not empty. The line of `more` at `hidden` and all after it are masked; -1 masks the whole value.
 */
interface Entry { key: string; value: string; line: number; more?: string[]; last?: string; hidden?: number; glue?: string }
interface Section { name: string | null; line: number; entries: Entry[] }
interface Parsed {
  format: Format;
  sections: Section[];
  entries: number;
  comments: number;
  namedSections: number;
  problems: Problem[];
  problemCount: number;
  /** Whether some line has a key and a value, also if it is read as something else (`[vault] ; keys`). */
  pairs: boolean;
}

function formatOf(fileName: string | undefined): Format {
  const extension = /\.([^.\\/]+)$/.exec((fileName ?? "").toLowerCase())?.[1];
  if (extension === "env") return "ENV";
  if (extension === "properties") return "Properties";
  if (extension === "conf") return "Conf";
  if (extension === "ini") return "INI";
  return "Config";
}

function unescapeKey(text: string): string {
  return text.replace(/\\([:= ])/g, "$1");
}

const SECRET_TOKENS = new Set([
  "pass", "pwd", "passwd", "password", "passphrase", "passcode",
  "secret", "token", "credential", "credentials", "auth", "authorization", "authorisation",
  "cookie", "cookies", "bearer", "jwt", "csrf", "xsrf", "dsn",
  "sessionid", "apikey", "accesskey", "privatekey", "secretkey", "clientsecret",
  "requirepass", "masterauth", "psk", "pat", "webhook",
]);
/** `*_KEY` names whose other tokens describe public or structural keys, not secret material. */
const SAFE_KEY_QUALIFIERS = new Set([
  "public", "sort", "primary", "foreign", "partition", "group", "cache", "lookup", "routing",
  "shard", "label", "display", "map", "menu", "shortcut", "name", "type", "id", "format",
  "length", "size", "description", "comment",
]);

const isUpper = (char: string): boolean => char >= "A" && char <= "Z";
const isLowerOrDigit = (char: string): boolean => (char >= "a" && char <= "z") || (char >= "0" && char <= "9");

/**
 * `apiKey` → `api_Key`, `HTTPToken` → `HTTP_Token`, in one pass: a regex over an uppercase run
 * (`/([A-Z]+)([A-Z][a-z])/`) backtracks quadratically on a long key.
 */
function splitCamel(key: string): string {
  let out = "";
  for (let index = 0; index < key.length; index++) {
    const char = key.charAt(index);
    if (index > 0 && isUpper(char)) {
      const before = key.charAt(index - 1);
      const after = key.charAt(index + 1);
      if (isLowerOrDigit(before) || (isUpper(before) && after >= "a" && after <= "z")) out += "_";
    }
    out += char;
  }
  return out;
}

/** Secret-bearing key names, matched on lower-case tokens (camelCase is split first). */
function isSecretKey(key: string): boolean {
  const normalized = splitCamel(key).toLowerCase();
  const tokens = normalized.split(/[^a-z0-9]+/).filter(Boolean);
  if (tokens.some((token, index) => token === "session" && tokens[index + 1] === "id")) return true;
  for (const token of tokens) {
    if (SECRET_TOKENS.has(token)) return true;
    if (/(?:password|passwd|passphrase|credential|authorization|authorisation)/.test(token)) return true;
    if (/(?:password|passwd|passphrase|secret)$/.test(token)) return true;
    if (/^(?:access|refresh|auth|api|id|session|bearer|oauth|csrf|xsrf|reset|verify|verification|invite|magic|app|secret|client|personal|private)token$/.test(token)) return true;
    if (/^(?:api|access|private|secret|client|session|signing|encryption|encrypt|hmac|ssh|license|master|app|ssl|tls)key$/.test(token)) return true;
  }
  if (tokens.includes("key")) {
    const others = tokens.filter(token => token !== "key");
    if (others.length === 0) return true;
    if (others.every(token => SAFE_KEY_QUALIFIERS.has(token))) return false;
    return true;
  }
  return false;
}

/** Names of lists of secrets (`api_keys`, `tokens`): on one line they are as often a count or a list of names. */
/** Names that a secret can have besides those of `isSecretKey`, looked at only where text goes on over several lines. */
const MORE_SECRETS = /^-*(?:auth-?keys?|pw|pin|root-?pw|user-?pass|store-?pass|key-?pass|creds|logins|passes|seed|mnemonic)$|(?:recovery|backup)[\s_-]?codes?$/i;
const isSecretList = (key: string): boolean => MORE_SECRETS.test(key) || isSecretKey(splitCamel(key).toLowerCase().replace(/(?<=[a-rt-z])s(?![a-z0-9])/g, ""));

const isSpace = (char: string): boolean => /\s/u.test(char);
const isSchemeChar = (char: string): boolean =>
  (char >= "a" && char <= "z") || (char >= "A" && char <= "Z") || (char >= "0" && char <= "9") || char === "+" || char === "." || char === "-";
const isLetter = (char: string): boolean => (char >= "a" && char <= "z") || (char >= "A" && char <= "Z");

/** `word` (lower-case ASCII) at `at`, ignoring ASCII case. */
function wordAt(text: string, at: number, word: string): boolean {
  if (at + word.length > text.length) return false;
  for (let index = 0; index < word.length; index++) {
    if (text.charAt(at + index).toLowerCase() !== word.charAt(index)) return false;
  }
  return true;
}

/** Where a webhook URL's secret path starts, after one of these hosts and paths. */
const WEBHOOK_PREFIXES = ["hooks.slack.com/", "discord.com/api/webhooks/", "discordapp.com/api/webhooks/"];
/** Connection-string fields whose value is a password (`Server=x;Password=y`). */
const CONNECTION_PASSWORDS = ["password", "pwd"];

/**
 * Spans of `text` that hold secrets inside a value, sorted and disjoint: the userinfo of a URL
 * (`scheme://user:pass@host`, up to the last `@` before the host, so a password holding `/`, `?`,
 * `#` or `@` is covered), the path of a Slack or Discord webhook, and a connection-string
 * `Password=`/`Pwd=` field. Every scan moves forward or stays inside one `://` segment, so the
 * work is linear in the text (regexes over a long run without `://` backtracked quadratically).
 */
function secretSpans(text: string): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  // URL userinfo. Each "://" owns the text up to the next "://" or whitespace.
  let scheme = text.indexOf("://");
  while (scheme >= 0) {
    const next = text.indexOf("://", scheme + 3);
    let run = scheme;
    while (run > 0 && isSchemeChar(text.charAt(run - 1))) run--;
    while (run < scheme && !isLetter(text.charAt(run))) run++;
    if (run < scheme) {
      const start = scheme + 3;
      let end = start;
      let at = -1;
      let firstStop = -1;
      let firstColon = -1;
      const limit = next < 0 ? text.length : next;
      while (end < limit && !isSpace(text.charAt(end))) {
        const char = text.charAt(end);
        if (char === "@") at = end;
        else if (char === ":" && firstColon < 0) firstColon = end;
        else if ((char === "/" || char === "?" || char === "#") && firstStop < 0) firstStop = end;
        end++;
      }
      // A `/`, `?` or `#` before any `:` starts the path: an `@` after it is in the path or
      // query (`host/a?mail=x@y`), not userinfo.
      const userinfo = at > start && (firstStop < 0 || firstStop > at || (firstColon >= 0 && firstColon < firstStop));
      if (userinfo) spans.push([start, at]);
    }
    scheme = next;
  }
  scan: for (let index = 0; index < text.length; index++) {
    for (const prefix of WEBHOOK_PREFIXES) {
      if (!wordAt(text, index, prefix)) continue;
      const start = index + prefix.length;
      let end = start;
      while (end < text.length && !isSpace(text.charAt(end)) && text.charAt(end) !== '"' && text.charAt(end) !== "'") end++;
      if (end > start) spans.push([start, end]);
      index = end;
      continue scan;
    }
    const before = index === 0 ? " " : text.charAt(index - 1);
    if (!(isSpace(before) || before === ";" || before === '"' || before === "'")) continue;
    for (const field of CONNECTION_PASSWORDS) {
      if (!wordAt(text, index, field)) continue;
      let equals = index + field.length;
      while (equals < text.length && (text.charAt(equals) === " " || text.charAt(equals) === "\t")) equals++;
      if (text.charAt(equals) !== "=") continue;
      let start = equals + 1;
      while (start < text.length && (text.charAt(start) === " " || text.charAt(start) === "\t")) start++;
      let end = start;
      while (end < text.length && text.charAt(end) !== ";" && text.charAt(end) !== "\n") end++;
      if (end > start) spans.push([start, end]);
      index = end;
      continue scan;
    }
  }
  spans.sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const span of spans) {
    const last = merged[merged.length - 1];
    if (last && span[0] <= last[1]) last[1] = Math.max(last[1], span[1]);
    else merged.push([span[0], span[1]]);
  }
  return merged;
}

/** A value that holds a secret of its own (URL userinfo, a webhook path, a connection-string password, a PEM private key). */
function hasValueSecret(value: string): boolean {
  return value.includes("PRIVATE KEY") || secretSpans(value).length > 0;
}

/** Mask the secrets `secretSpans` finds in raw text. */
function maskValueSecrets(text: string): string {
  const spans = secretSpans(text);
  if (!spans.length) return text;
  let out = "";
  let at = 0;
  for (const [start, end] of spans) {
    out += `${text.slice(at, start)}<redacted>`;
    at = end;
  }
  return out + text.slice(at);
}

type EnvValue = { value: string } | { error: string; column: number; lineDelta?: number };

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

/** Index of the closing quote of a `.env` quoted value, or -1 when it continues past `raw`. */
function envQuoteClose(raw: string, quote: string, start = 1): number {
  for (let index = start; index < raw.length; index++) {
    if (quote === '"' && raw.charAt(index) === "\\") { index++; continue; }
    if (raw.charAt(index) === quote) return index;
  }
  return -1;
}

/**
 * A continuation line that starts a new assignment ends an unterminated quoted value instead of
 * being swallowed by it; base64 padding lines (`abc=`, `abc==`) are not assignments.
 */
function looksLikeEnvAssignment(line: string): boolean {
  const match = /^[ \t]*(?:export[ \t]+)?[A-Za-z_][A-Za-z0-9_]*[ \t]*=(?!=)(.*)$/.exec(line);
  if (!match) return false;
  const rest = match[1]!.trimStart();
  return rest !== "" && !/^=+\s*$/.test(rest);
}

/** Parse a `.env` value from its trimmed source; `column` is the 1-based column of `raw`. */
function parseEnvValue(raw: string, column: number, spacedAfterEquals = false): EnvValue {
  if (raw === "") return { value: "" };
  if (raw.startsWith("#")) return spacedAfterEquals ? { value: "" } : { value: raw };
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
  const close = envQuoteClose(raw, quote);
  if (close < 0) return { error: "Unterminated quoted value.", column };
  const after = raw.slice(close + 1);
  const rest = after.trim();
  if (rest !== "" && !rest.startsWith("#")) {
    const leading = after.length - after.trimStart().length;
    const offset = close + 1 + leading;
    const prefix = raw.slice(0, offset);
    const newline = prefix.lastIndexOf("\n");
    if (newline < 0) return { error: "Unexpected text after quoted value.", column: column + offset };
    const lineDelta = prefix.split("\n").length - 1;
    return { error: "Unexpected text after quoted value.", column: offset - newline, lineDelta };
  }
  const inside = raw.slice(1, close);
  return { value: quote === '"' ? unescapeEnvDouble(inside) : inside };
}

function trailingBackslashes(text: string): number {
  let count = 0;
  for (let index = text.length - 1; index >= 0 && text.charAt(index) === "\\"; index--) count++;
  return count;
}

/** Whether a line carries an unescaped closing quote when scanned from a fresh state. */
function lineHasClosingQuote(line: string, quote: string): boolean {
  if (quote === "'") return line.includes("'");
  for (let index = 0; index < line.length; index++) {
    const char = line.charAt(index);
    if (char === "\\") { index++; continue; }
    if (char === '"') return true;
  }
  return false;
}

interface EnvLineInfo {
  assignments: Uint8Array;
  closingDouble: Uint8Array;
  closingSingle: Uint8Array;
}

/** Per-file assignment and suffix quote flags, built once so multiline values stay linear. */
function envLineInfo(lines: readonly string[]): EnvLineInfo {
  const assignments = new Uint8Array(lines.length);
  const ownQuoted = new Uint8Array(lines.length);
  const closingDouble = new Uint8Array(lines.length + 1);
  const closingSingle = new Uint8Array(lines.length + 1);
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    if (looksLikeEnvAssignment(line)) assignments[index] = 1;
    if (startsQuotedValue(line)) ownQuoted[index] = 1;
  }
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index]!;
    // A line that starts its own quoted assignment is not a closing line for an earlier value.
    const canClose = ownQuoted[index] === 0;
    closingDouble[index] = closingDouble[index + 1] !== 0 || (canClose && lineHasClosingQuote(line, '"')) ? 1 : 0;
    closingSingle[index] = closingSingle[index + 1] !== 0 || (canClose && lineHasClosingQuote(line, "'")) ? 1 : 0;
  }
  return { assignments, closingDouble, closingSingle };
}

/** A line that starts its own quoted value (`KEY="...`), rather than closing an open value. */
function startsQuotedValue(line: string): boolean {
  const match = /^[ \t]*(?:export[ \t]+)?[A-Za-z_][A-Za-z0-9_]*[ \t]*=[ \t]*/.exec(line);
  if (!match) return false;
  const next = line.charAt(match[0].length);
  return next === '"' || next === "'";
}

/**
 * Collect a quoted `.env` value across physical lines in one linear pass. An assignment-looking
 * line inside the value is content (shell scripts do this) when a later non-assignment line
 * closes the quote; when that line itself closes the quote it is accepted; otherwise it starts
 * the next entry, so an unterminated value does not swallow later keys (base64 padding lines
 * such as `abc==` are not assignments).
 */
function collectEnvQuoted(lines: readonly string[], info: EnvLineInfo, start: number, first: string, quote: string): { text: string; next: number } {
  let escaped = false;
  let closed = false;
  const scan = (text: string, from: number): void => {
    for (let index = from; index < text.length; index++) {
      const char = text.charAt(index);
      if (quote === '"') {
        if (escaped) { escaped = false; continue; }
        if (char === "\\") { escaped = true; continue; }
      }
      if (char === quote) { closed = true; return; }
    }
  };
  scan(first, 1);
  const parts = [first];
  if (closed) return { text: first, next: start };
  const closingLater = quote === '"' ? info.closingDouble : info.closingSingle;
  let index = start;
  while (index < lines.length) {
    const line = lines[index]!;
    if (info.assignments[index] !== 0) {
      const ownClose = !startsQuotedValue(line) && lineHasClosingQuote(line, quote);
      if (!ownClose) {
        if (closingLater[index + 1] === 0) break;
        if (quote === '"' && escaped) escaped = false;
        parts.push(line);
        index++;
        continue;
      }
      if (quote === '"' && escaped) escaped = false;
      scan(line, 0);
      parts.push(line);
      index++;
      if (closed) return { text: parts.join("\n"), next: index };
      continue;
    }
    // A trailing backslash inside double quotes consumes the appended newline.
    if (quote === '"' && escaped) escaped = false;
    scan(line, 0);
    parts.push(line);
    index++;
    if (closed) return { text: parts.join("\n"), next: index };
  }
  return { text: parts.join("\n"), next: index };
}

interface Unescaped { text: string; error?: string; errorOffset?: number }

/** Java `.properties` escapes: `\t`, `\n`, `\r`, `\f`, `\uXXXX` and `\x` for any other char. */
function unescapeProperties(text: string): Unescaped {
  if (!text.includes("\\")) return { text };
  let out = "";
  for (let index = 0; index < text.length; index++) {
    const char = text.charAt(index);
    if (char !== "\\") { out += char; continue; }
    if (index + 1 >= text.length) break;
    const backslash = index;
    const next = text.charAt(++index);
    if (next === "t") out += "\t";
    else if (next === "n") out += "\n";
    else if (next === "r") out += "\r";
    else if (next === "f") out += "\f";
    else if (next === "u") {
      const hex = text.slice(index + 1, index + 5);
      if (!/^[0-9a-fA-F]{4}$/.test(hex)) return { text: out, error: "Invalid \\u escape.", errorOffset: backslash };
      out += String.fromCharCode(parseInt(hex, 16));
      index += 4;
    } else out += next;
  }
  return { text: out };
}

/** `at` is where the value starts, before any space; `separator` is empty where whitespace parts key and value. */
interface Split { keyRaw: string; valueRaw: string; at: number; separator: "=" | ":" | "" }

/** Split a line at its first unescaped separator: `=`, `:`, or whitespace (whitespace around `=`/`:` is absorbed). */
function splitFirst(body: string): Split | null {
  let at = 0;
  while (at < body.length) {
    const char = body.charAt(at);
    if (char === "\\") { at += 2; continue; }
    if (char === "=" || char === ":" || char === " " || char === "\t" || char === "\f") break;
    at++;
  }
  if (at >= body.length) return null;
  const separator = body.charAt(at);
  if (separator === "=" || separator === ":") {
    return { keyRaw: body.slice(0, at), valueRaw: body.slice(at + 1).trim(), at: at + 1, separator };
  }
  let next = at;
  while (next < body.length && (body.charAt(next) === " " || body.charAt(next) === "\t" || body.charAt(next) === "\f")) next++;
  if (next >= body.length) return null;
  const spaced = body.charAt(next);
  if (spaced === "=" || spaced === ":") {
    return { keyRaw: body.slice(0, at), valueRaw: body.slice(next + 1).trim(), at: next + 1, separator: spaced };
  }
  return { keyRaw: body.slice(0, at), valueRaw: body.slice(next).trim(), at: next, separator: "" };
}

/** Plain words, which can be a key: no option (`--mode`), quote, path or expression among them. */
const KEY_WORDS = /^(?!.*[ \t]-[^ \t])[\p{L}\p{N}_@+*][\p{L}\p{N}_.:@+* \t-]*$/u;

/**
 * Split an INI/conf line. A key may hold spaces (`server string = Samba`): in an INI file the first `=` or `:`
 * ends it, and whitespace only where there is neither. A `.conf` file may part key and value by whitespace
 * alone (`HostName x`, `args --mode=prod`), so there only an `=` with a space beside it, after plain words, does.
 * In an INI file too the first word is the key of `time 12:30`, `path C:\x` and the hosts of an Ansible inventory
 * (`node1 ansible_host=10.0.0.1 ip=10.0.0.2`).
 * Where the first word names a secret or a longer key would take in a part of one (`token abc==`), the first word
 * stays the key and all the rest its value, which is masked.
 */
function splitIniLine(body: string, format: Format): Split | null {
  const first = splitFirst(body);
  if (!first || first.separator) return first;
  let at = first.at;
  while (at < body.length && body.charAt(at) !== "=" && !(format !== "Conf" && body.charAt(at) === ":")) at += body.charAt(at) === "\\" ? 2 : 1;
  if (at >= body.length) return first;
  const keyRaw = body.slice(0, at);
  if (format === "Conf") {
    if (!/[ \t]/.test(body.charAt(at - 1) + body.charAt(at + 1)) || /[=~>]/.test(body.charAt(at + 1)) || !KEY_WORDS.test(keyRaw)) return first;
  } else if (!/\s/.test(body.charAt(at - 1) + (body.charAt(at + 1) || " "))
    && (body.charAt(at) === ":" || /_[^\s_]*$/.test(keyRaw.slice(-100)) || /\s[\w.-]+=/.test(body.slice(at)))) return first;
  if (isSecretKey(unescapeKey(first.keyRaw)) || secretSpans(body).some(([start]) => start <= at)) return first;
  return { keyRaw, valueRaw: body.slice(at + 1).trim(), at: at + 1, separator: body.charAt(at) as "=" | ":" };
}

/**
 * The name of a section heading, which a comment may follow (`[mysqld]  # server`), or null for any other line,
 * such as the key of `[a] = 1`. A name can hold a `]`.
 */
function sectionHeading(line: string): { name: string; comment: boolean } | null {
  if (!line.startsWith("[")) return null;
  const isKey = (name: string): boolean => /\]\s*=/.test(name);
  const noted = /^\[([^]*?)\](?:\s+[#;]|;)([^]*)$/.exec(line);
  // The last `]` of `[b] ; see [c]` belongs to the comment, that of `[branch "x] ; y"]` to the name.
  if (noted && !isKey(noted[1]!) && (!line.endsWith("]") || noted[2]!.includes("["))) return { name: noted[1]!.trim(), comment: true };
  return line.endsWith("]") && !isKey(line) ? { name: line.slice(1, -1).trim(), comment: false } : null;
}

/**
 * A line that is a pair, `key = value` with this separator, unlike `--cov=src`, `black==22` or `url://x`: whether a
 * space stands beside its separator. The key may be one of PHP-FPM's (`env[PATH]`).
 */
function pairOf(text: string, separator: string): { spaced: boolean } | null {
  const at = text.indexOf(separator);
  if (at < 0 || /^(?:[=:~>]|\/\/)/.test(text.slice(at + 1, at + 3))) return null;
  const key = text.slice(0, at);
  if (!KEY_WORDS.test(key) && !/^[\w.-]+\[[\w.:-]*\]\s*$/.test(key)) return null;
  return { spaced: /\s/.test(text.charAt(at - 1) + text.charAt(at + 1)) };
}

/**
 * Whether a `.conf` line's final `\` ends a Windows folder and joins no line: `root = C:\www\`, and also
 * `path = data\` where the next line is a key with a value, written the same way.
 */
function endsInFolder(body: string, lines: readonly string[], at: number): boolean {
  const split = splitFirst(body);
  if (!split || /\s\\$/.test(body.slice(-2))) return false;
  if (/^["']?(?:[A-Za-z]:|\\)\\/.test(split.valueRaw)) return true;
  if (/[/=]/.test(split.valueRaw) || (!split.separator && /\s/.test(split.valueRaw))) return false;
  let next = at;
  while (/^\s*[#;]/.test(lines[next] ?? "")) next++;
  const line = (lines[next] ?? "").trim();
  const pair = splitFirst(line);
  if (!pair?.valueRaw) return false;
  return split.separator ? pairOf(line, split.separator) !== null : pair.separator === "" && /^[A-Za-z]/.test(line);
}

/**
 * The pieces of a `.conf` line that a final `\` carries over the lines from `at`, as in a systemd unit: comment
 * lines between are skipped (`secret`: one of them names a secret that may follow), an empty line ends it, and so
 * does a heading, which the `\` was not meant to hide.
 */
function joinLines(body: string, lines: readonly string[], at: number): { pieces: string[]; next: number; comments: number; secret: boolean } {
  const pieces: string[] = [];
  let secret = false;
  let comments = 0;
  let piece = body;
  let next = at;
  for (;;) {
    const goesOn = trailingBackslashes(piece) % 2 === 1;
    const text = (goesOn ? piece.slice(0, -1) : piece).trim();
    if (text) pieces.push(text);
    if (!goesOn) break;
    while (/^\s*[#;]/.test(lines[next] ?? "")) {
      comments++;
      secret ||= secretNameAt(lines[next]!, lines[next]!.length);
      next++;
    }
    if (next >= lines.length || sectionHeading(lines[next]!.trim())) break;
    piece = lines[next++]!.trimStart();
  }
  return { pieces, next, comments, secret };
}

/**
 * The entry whose value the next lines may continue: the whitespace before its key, its separator (and whether a
 * space stands beside it), its first line, that line as a pair of its own (`setenv = A = 1`), and the whitespace
 * before the newest further line.
 */
interface Open {
  entry: Entry; indent: string; separator: string; spaced: boolean; value: string; pair: { spaced: boolean } | null;
  deeper?: string; blanks: number; secretKey?: boolean;
}

/**
 * Whether a line is more of the open value, as Python's configparser reads it: it is indented more than the
 * key above. Hand-indented files (smb.conf, .gitconfig) put keys and headings there too, so after a value on the
 * key's own line a heading, or a pair with the same separator, stands for itself. Not so where that value is a pair
 * too (`setenv = A = 1`; a tight `A=1` counts only before a comma), or for a pair in line with further lines, unless
 * it is written as the key is, with or without spaces. A `.conf` file has other uses for indentation (nested
 * blocks, YAML): there only a key with `=` goes on, and not after an opening bracket.
 */
function continues(line: string, open: Open, format: Format): boolean {
  const indent = line.slice(0, line.length - line.trimStart().length);
  if (indent.length <= open.indent.length || (!open.value && !indent.startsWith(open.indent))) return false;
  if (open.separator !== "=" && (open.separator !== ":" || format === "Conf")) return false;
  const text = line.trim();
  if ((open.value || open.blanks) && sectionHeading(text)) return false;
  if (!open.value) return true;
  const end = open.value.charAt(open.value.length - 1);
  if (format === "Conf" && "[{(".includes(end)) return false;
  const pair = pairOf(text, open.separator);
  if (!pair) return true;
  // The padding of base64, not a key, where a secret goes on.
  if (/^[^\s=]+=$/.test(text) && (open.entry.hidden !== undefined || asksForSecret(open.entry.last ?? "", text)
    || (open.secretKey ??= isSecretKey(open.entry.key)))) return true;
  const alike = pair.spaced === open.spaced;
  if (open.pair) return !alike || (open.pair.spaced === pair.spaced && (pair.spaced || end === ","));
  return open.deeper === indent && (!alike || open.separator === ":");
}

/** Endings of ordinary package and module names (`google-auth`, `app.cookies`), which ask for no value. */
const PACKAGE_WORDS = new Set(["auth", "jwt", "cookie", "cookies", "csrf", "webhook", "webhooks", "credentials"]);

/** Whether the name in `text` that ends before `end`, or before the punctuation there, asks for a secret: `--api-key`, `db_password:`. */
function secretNameAt(text: string, end: number): boolean {
  const isName = (index: number): boolean => /[\w.-]/.test(text.charAt(index));
  while (end > 0 && !/\w/.test(text.charAt(end - 1))) end--;
  let start = end;
  while (start > 0 && isName(start - 1)) start--;
  const name = text.slice(start, end);
  if (name.startsWith("-")) return isSecretList(name);
  const before = text.charAt(start - 1);
  if (before === "/" || before === "$" || (text.charAt(end) === "}" && text.slice(0, start).includes("{"))) return false; // a path, `$TOKEN`, `{env:TOKEN}`
  const words = splitCamel(name).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const last = words[words.length - 1] ?? "";
  if (words.length < 2) return isSecretList(last) || (last === "id" && /\bsession\s+$/i.test(text.slice(Math.max(0, start - 20), start)));
  return !PACKAGE_WORDS.has(last) && isSecretList(/^(?:keys?|id)$/.test(last) ? name : last);
}

/** Keys whose value lists names, not secrets: of variables (tox's `passenv`), or of the parts of Python's logging (`[loggers]`, `keys =`). */
const listsNames = (key: string, section: string | null): boolean =>
  key === "keys" ? /^(?:loggers|handlers|formatters)$/.test(section ?? "") : /^passenv$/i.test(key);

/** The key of a line, with its spaces in any format. */
const keyOf = (line: string): string => splitIniLine(line, "INI")?.keyRaw ?? "";

/** A pinned package whose name asks for no value: `google-auth>=2.0`. */
function isRequirement(line: string): boolean {
  const name = /^([\w.-]+)(?:\[[\w.,-]*\])?\s*(?:[<>]=?|[~!=]=)\s*\d[\d.*]*(?:$|\s*[,;])/.exec(line)?.[1];
  return !!name && !secretNameAt(name.replace(/[_-]v?\d+$|[_-](?:prod|dev|test|live)$/i, ""), name.length);
}

/**
 * Whether `next` may be the secret that the line before it asks for: that line ends in a secret's name (`app --token`),
 * unless `next` is an option itself. A lone word may also be the rest of a secret: after `--token abc`, in open quotes,
 * or in a URL that is cut before its `@` or its secret path.
 */
function asksForSecret(line: string, next: string): boolean {
  if (!line || /^(?:--[a-z][a-z-]*|-[A-Za-z])(?:[\s=]|$)/.test(next)) return false;
  if (secretNameAt(line, line.length)) return true;
  if (isRequirement(line)) return false;
  if (splitFirst(next)?.keyRaw) return false;
  if (/^\S+$/.test(next) && (/(?:^|\s)-[pPaAwW][\s\\]*$/.test(line.slice(-20)) || (/^[#;]/.test(line) && /\s/.test(line) && namesSecret(line)))) return true;
  let at = line.length;
  while (at > 0 && /[\s\\"']/.test(line.charAt(at - 1))) at--;
  if (hasValueSecret(line.slice(Math.max(0, at - 200), at) + next)) return true;
  while (at > 0 && !/[\s=:]/.test(line.charAt(at - 1))) at--;
  if (secretNameAt(line, at) || isSecretList(keyOf(line))) return true;
  if (next.includes("@") && /:[^\s@]*$/.test(line.slice(-200))) return true;
  const open = (quote: string): boolean => line.split(quote).length % 2 === 0;
  return (open('"') || open("'")) && redactSecretSegments(line).text !== line;
}

const SECRET_SECTION = /^(?:secrets?|tokens?|passwords?|credentials|api[ _-]?keys?)$/i;

/** Whether any word of a comment names a secret: `# password for the live shop`. */
const namesSecret = (comment: string): boolean => [...comment.matchAll(/[\w-]+/g)].some(([word]) => !PACKAGE_WORDS.has(word.toLowerCase()) && isSecretList(word));

/** A line such as `api_keys = a,` whose list goes on. */
const opensSecretList = (line: string): boolean => /[,\\]/.test(line.slice(-1)) && isSecretList(keyOf(line));

/** A lone word like the common tokens: letters among digits, a UUID, or 20 characters of both cases with digits. */
const LOOKS_RANDOM = /^["']?(?:(?=\D*\d\D*\d)(?=[^A-Za-z]*[A-Za-z])[A-Za-z0-9]{12,}|[\dA-Fa-f]{8}(?:-[\dA-Fa-f]{4}){3}-[\dA-Fa-f]{12}|(?=\D*\d)(?=[^A-Z]*[A-Z])(?=[^a-z]*[a-z])[\w-]{20,})["']?,?$/;

/**
 * Whether a further line of a value would be masked as an entry, names a secret that the next line holds, or is a
 * lone word that looks random. A lone word was never shown before (a problem does not quote its line).
 */
function holdsSecret(line: string, format: Format): boolean {
  if (isRequirement(line)) return false;
  if (!splitFirst(line)?.keyRaw && redactSecretSegments(line).text !== line) return true; // `= x token=abc` was a problem too
  const split = splitIniLine(line.replace(/^[=:\s]+/, ""), format);
  if (split) return isSecretKey(unescapeKey(split.keyRaw)) || opensSecretList(line) || hasValueSecret(line) || hasValueSecret(split.valueRaw);
  if (/^-p(?!\d{1,5}(?::|$))\S{3,}$/.test(line)) return true; // `mysqldump … -pPASSWORD`
  if (LOOKS_RANDOM.test(line)) return true;
  return hasValueSecret(line) || (!line.startsWith("-") && secretNameAt(line, line.length))
    || (line.match(/[A-Za-z0-9+]{20,}/g) ?? []).some(run => /[A-Za-z]/.test(run)
      && (run.replace(/\D/g, "").length > 2 || (run.length > 31 && /[A-Z]/.test(run) && /[a-z]/.test(run) && /\d/.test(run))));
}

/** Whether a value of words, such as the variables of an Ansible host, sets a secret (`ansible_password=x`), not its file. */
function setsSecret(value: string): boolean {
  return [...value.matchAll(/(?<![\w.-])[\w.-]+(?==\S)/g)].some(([name]) => isSecretKey(name) && !/_(?:file|path)$/i.test(name));
}

function parseConfig(text: string, format: Format, maxEntries: number): Parsed {
  const source = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const lines = source.split("\n");
  const sections: Section[] = [];
  let current: Section = { name: null, line: 1, entries: [] };
  let currentStored = false;
  const problems: Problem[] = [];
  let problemCount = 0;
  let entries = 0;
  let storedEntries = 0;
  let comments = 0;
  let namedSections = 0;

  const addProblem = (message: string, line: number, column: number): void => {
    problemCount += 1;
    if (problems.length < MAX_PROBLEMS) problems.push({ message, line, column });
  };
  let inKey = false; // after the BEGIN line of a PEM private key, where base64's `=` can look like a pair
  const pemLine = (line: string): void => {
    if (line.includes("PRIVATE KEY")) inKey = line.includes("BEGIN ") && !line.includes("END ");
    else if (inKey) inKey = /^(?:[^\s=]+=*["',;]?(?:\s*\\)?$|Proc-Type:|DEK-Info:)/.test(line);
  };
  const addEntry = (key: string, value: string, line: number): Entry => {
    entries += 1;
    const entry: Entry = { key, value, line };
    if (inKey) entry.hidden = -1;
    if (storedEntries >= maxEntries) return entry;
    if (!currentStored) {
      sections.push(current);
      currentStored = true;
    }
    current.entries.push(entry);
    storedEntries += 1;
    return entry;
  };
  const addMore = (entry: Entry, line: string): void => {
    entry.more ??= [];
    if (line && entry.hidden === undefined && !(/^\w+,?$/.test(line) && listsNames(entry.key, current.name))
      && (asksForSecret(entry.last ?? "", line) || holdsSecret(line, format) || (/^\S+$/.test(line) && SECRET_SECTION.test(current.name ?? "")))) {
      entry.hidden = line.includes("PRIVATE KEY") && line.includes("END ") ? -1 : entry.more.length;
    }
    entry.more.push(line);
    if (line) entry.last = line;
  };
  const finish = (): Parsed => ({
    format, sections, entries, comments, namedSections, problems, problemCount,
    pairs: entries > 0 || (format !== "ENV" && format !== "Properties" && lines.some(line => {
      const text = line.trim();
      return !/^[#;]/.test(text) && !(text.startsWith("[") && text.endsWith("]")) && !!splitFirst(line.trimStart())?.keyRaw;
    })),
  });

  if (format === "Properties") {
    let index = 0;
    while (index < lines.length) {
      const startLine = index + 1;
      const firstRaw = lines[index]!;
      const first = firstRaw.replace(/^[ \t\f]+/, "");
      if (first.trim() === "") { index++; continue; }
      if (first.startsWith("#") || first.startsWith("!")) { comments++; index++; continue; }
      const pieces: Array<{ line: number; column: number; text: string }> = [];
      let physical = startLine;
      let lineText = first;
      let indent = firstRaw.length - first.length;
      let trailing = trailingBackslashes(lineText);
      while (trailing % 2 === 1 && index + 1 < lines.length) {
        pieces.push({ line: physical, column: indent + 1, text: lineText.slice(0, -1) });
        index++;
        physical = index + 1;
        const nextRaw = lines[index]!;
        lineText = nextRaw.replace(/^[ \t\f]+/, "");
        indent = nextRaw.length - lineText.length;
        trailing = trailingBackslashes(lineText);
      }
      if (trailing % 2 === 1) lineText = lineText.slice(0, -1);
      pieces.push({ line: physical, column: indent + 1, text: lineText });
      index++;
      const logical = pieces.map(piece => piece.text).join("");
      const locate = (offset: number): { line: number; column: number } => {
        let start = 0;
        for (let pieceIndex = 0; pieceIndex < pieces.length; pieceIndex++) {
          const piece = pieces[pieceIndex]!;
          const end = start + piece.text.length;
          if (offset < end || pieceIndex === pieces.length - 1) {
            return { line: piece.line, column: piece.column + Math.max(0, Math.min(offset - start, piece.text.length)) };
          }
          start = end;
        }
        return { line: startLine, column: firstRaw.length - first.length + 1 };
      };

      let at = 0;
      while (at < logical.length) {
        const char = logical.charAt(at);
        if (char === "\\") { at += 2; continue; }
        if (char === "=" || char === ":" || char === " " || char === "\t" || char === "\f") break;
        at++;
      }
      let keyRaw: string;
      let valueRaw: string;
      let valueStart = 0;
      if (at >= logical.length) {
        keyRaw = logical;
        valueRaw = "";
      } else {
        keyRaw = logical.slice(0, at);
        while (at < logical.length && /[ \t\f]/.test(logical.charAt(at))) at++;
        if (logical.charAt(at) === "=" || logical.charAt(at) === ":") at++;
        while (at < logical.length && /[ \t\f]/.test(logical.charAt(at))) at++;
        valueStart = at;
        valueRaw = logical.slice(at);
      }
      const column = firstRaw.length - first.length + 1;
      const keyResult = unescapeProperties(keyRaw);
      if (keyResult.error) {
        const place = locate(keyResult.errorOffset ?? 0);
        addProblem(keyResult.error, place.line, place.column);
        continue;
      }
      if (keyResult.text === "") {
        addProblem("Key name is missing.", startLine, column);
        continue;
      }
      const valueResult = unescapeProperties(valueRaw);
      if (valueResult.error) {
        const place = locate(valueStart + (valueResult.errorOffset ?? 0));
        addProblem(valueResult.error, place.line, place.column);
        continue;
      }
      addEntry(keyResult.text, valueResult.text, startLine);
    }
    return finish();
  }

  let lineIndex = 0;
  let envInfoCache: EnvLineInfo | null = null;
  let open: Open | null = null;
  let before = ""; // the last line that is not empty or a comment
  while (lineIndex < lines.length) {
    const rawLine = lines[lineIndex]!;
    const lineNumber = lineIndex + 1;
    const lineBefore = before;
    lineIndex++;
    const indent = rawLine.length - rawLine.trimStart().length;
    const trimmed = rawLine.trim();
    if (trimmed === "") { if (open) open.blanks++; continue; }
    const isComment = format === "ENV"
      ? trimmed.startsWith("#")
      : trimmed.startsWith("#") || trimmed.startsWith(";");
    if (isComment) {
      comments += 1;
      if (open && (secretNameAt(trimmed, trimmed.length) || namesSecret(trimmed))) open.entry.last = trimmed; // `# the API token` above it
      continue;
    }
    before = trimmed;
    if (format !== "ENV") pemLine(trimmed);

    if (open && continues(rawLine, open, format)) {
      if (open.value || open.entry.more) for (; open.blanks; open.blanks--) addMore(open.entry, "");
      addMore(open.entry, trimmed);
      open.deeper = rawLine.slice(0, indent);
      open.blanks = 0;
      continue;
    }
    open = null;

    const heading = format === "ENV" ? null : sectionHeading(trimmed);
    if (heading) {
      const { name } = heading;
      if (heading.comment) comments += 1;
      if (!name) {
        addProblem("Section name is empty.", lineNumber, indent + 2);
        continue;
      }
      namedSections += 1;
      current = { name, line: lineNumber, entries: [] };
      currentStored = false;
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
        addProblem("Expected KEY=VALUE.", lineNumber, offset + 1);
        continue;
      }
      const key = body.slice(0, separator).trim();
      if (!key) {
        addProblem("Key name is missing.", lineNumber, offset + 1);
        continue;
      }
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
        // Not echoed: everything before the first `=` may hold a secret (`API_TOKEN: abc=`).
        addProblem("Invalid variable name: use letters, digits and underscores, not starting with a digit.", lineNumber, offset + 1);
        continue;
      }
      let valueAt = separator + 1;
      let spaced = false;
      while (valueAt < body.length && (body.charAt(valueAt) === " " || body.charAt(valueAt) === "\t")) {
        valueAt++;
        spaced = true;
      }
      let raw = body.slice(valueAt);
      const quote = raw.startsWith('"') ? '"' : raw.startsWith("'") ? "'" : "";
      if (quote && envQuoteClose(raw, quote) < 0) {
        envInfoCache ??= envLineInfo(lines);
        const collected = collectEnvQuoted(lines, envInfoCache, lineIndex, raw, quote);
        raw = collected.text;
        lineIndex = collected.next;
      }
      const value = parseEnvValue(raw.trimEnd(), offset + valueAt + 1, spaced);
      if ("error" in value) {
        addProblem(value.error, lineNumber + (value.lineDelta ?? 0), value.column);
        continue;
      }
      addEntry(key, value.value, lineNumber);
      continue;
    }

    let pieces: string[] = []; // of a value that a final `\` carries over the next lines
    let cutSecret = false; // one of those lines cuts a secret in two, or joins one to a key that stood alone
    if (format === "Conf" && trailingBackslashes(body) % 2 === 1 && !body.startsWith("[") && splitFirst(body) && !endsInFolder(body, lines, lineIndex)) {
      const joined = joinLines(body, lines, lineIndex);
      lineIndex = joined.next;
      before = lines[lineIndex - 1]!.trim();
      comments += joined.comments;
      joined.pieces.forEach(pemLine);
      if (joined.pieces.length) {
        pieces = joined.pieces;
        cutSecret = joined.secret || secretNameAt(lineBefore, lineBefore.length) || opensSecretList(lineBefore) || hasValueSecret(pieces.join("")) || (hasValueSecret(pieces.join(" ")) && !pieces.some(hasValueSecret));
        body = pieces.shift()!;
        if (pieces.length && !splitFirst(body)) {
          cutSecret ||= holdsSecret(pieces[0]!, format);
          body += ` ${pieces.shift()!}`;
        }
      }
    }

    const split = splitIniLine(body, format);
    if (!split) {
      addProblem("Expected key = value, key: value or key value.", lineNumber, offset + 1);
      continue;
    }
    const key = unescapeKey(split.keyRaw.trim());
    if (!key) {
      addProblem("Key name is missing.", lineNumber, offset + 1);
      continue;
    }
    const entry = addEntry(key, split.valueRaw, lineNumber);
    entry.last = body;
    if (cutSecret || (format !== "Conf" && !split.separator && setsSecret(split.valueRaw))) entry.hidden = -1;
    if (pieces.length) {
      entry.glue = " ";
      for (const piece of pieces) addMore(entry, piece);
    } else if (!key.startsWith("[")) { // `[a]: # b` is a heading gone wrong
      open = {
        entry, indent: rawLine.slice(0, indent), separator: split.separator, value: split.valueRaw, blanks: 0,
        spaced: /\s/.test(body.charAt(split.at - 2) + body.charAt(split.at)), pair: split.separator ? pairOf(split.valueRaw, split.separator) : null,
      };
    }
  }
  return finish();
}

interface RedactedLine { text: string; quote?: string }

function unclosedEnvQuote(rest: string): string | undefined {
  if (!rest.startsWith('"') && !rest.startsWith("'")) return undefined;
  const quote = rest.charAt(0);
  return envQuoteClose(rest, quote) < 0 ? quote : undefined;
}

/**
 * Redact any secret-looking key/value segment in a raw line: the key token before `=`, `:` or
 * whitespace is checked with `isSecretKey` anywhere in the line (comments and malformed keys
 * included), and a value that continues an unclosed quote is reported so later lines follow.
 * The line is read raw (so a quote or `\` is seen as written) and only the output is masked
 * with `maskValueSecrets`.
 */
function redactSecretSegments(line: string): RedactedLine {
  // Take the whole non-space key token before `=`, `:` or whitespace so quoted, parenthesised
  // or punctuated malformed keys (`"PASSWORD"=`, `(PASSWORD)=`, `PASSWORD! =`) still match;
  // isSecretKey normalises the token by splitting on punctuation. A forward scan: a regex over
  // a long token with no separator backtracked quadratically.
  const isKeyChar = (char: string): boolean => !isSpace(char) && char !== ":" && char !== "=";
  const isBlank = (char: string): boolean => char === " " || char === "\t";
  // Value secrets (URL userinfo, webhook paths, connection-string passwords) are found on the
  // whole raw line first, and no key token may start or end inside one: a password fragment
  // such as `hunter2-token=` would otherwise read as a "token" key and cut the line before the
  // `@`, so the URL masking of the kept prefix never saw a complete URL.
  const spans = secretSpans(line);
  let spanIndex = 0;
  let at = 0;
  while (at < line.length) {
    if (!isKeyChar(line.charAt(at))) { at++; continue; }
    const start = at;
    while (at < line.length && isKeyChar(line.charAt(at))) at++;
    while (spanIndex < spans.length && spans[spanIndex]![1] <= start) spanIndex++;
    const span = spans[spanIndex];
    if (span && span[0] < at) {
      // A secret-looking key inside or across a span (`.../services/x;TOKEN="..."`, where the
      // webhook path stops at the quote) still owns the value after the span: redact from the
      // span's start to the end of the line rather than skipping past it.
      if (isSecretKey(line.slice(start, at))) {
        let after = at;
        while (after < line.length && isBlank(line.charAt(after))) after++;
        if (line.charAt(after) === "=" || line.charAt(after) === ":") {
          after++;
          while (after < line.length && isBlank(line.charAt(after))) after++;
        }
        const text = `${maskValueSecrets(line.slice(0, span[0]))}<redacted>`;
        const quote = unclosedEnvQuote(line.slice(after));
        return quote ? { text, quote } : { text };
      }
      at = Math.max(at, span[1]);
      continue;
    }
    const token = line.slice(start, at);
    // The separator: `[ \t]*[=:][ \t]*`, or else `[ \t]+`.
    let after = at;
    while (after < line.length && isBlank(line.charAt(after))) after++;
    if (line.charAt(after) === "=" || line.charAt(after) === ":") {
      after++;
      while (after < line.length && isBlank(line.charAt(after))) after++;
    } else if (after === at) {
      continue;
    }
    if (!isSecretKey(token)) { at = after; continue; }
    const rest = line.slice(after);
    if (rest.trim() === "") break;
    const text = `${maskValueSecrets(line.slice(0, after))}<redacted>`;
    const quote = unclosedEnvQuote(rest);
    return quote ? { text, quote } : { text };
  }
  return { text: maskValueSecrets(line) };
}

/** One logical line of an INI, conf or properties file (properties continuations joined). */
function redactStructuredFallbackLine(line: string, format: Format): string {
  const leading = /^[ \t\f]*/.exec(line)![0];
  const body = line.slice(leading.length);
  if (!body) return line;
  if (body.startsWith("#") || body.startsWith(";") || body.startsWith("!")) return redactSecretSegments(line).text;
  if (body.startsWith("[") && body.trimEnd().endsWith("]")) return redactSecretSegments(line).text;
  const split = format === "Properties" ? splitFirst(body) : splitIniLine(body, format);
  if (!split) return maskValueSecrets(line);
  const key = format === "Properties" ? unescapeProperties(split.keyRaw).text : unescapeKey(split.keyRaw.trim());
  if (isSecretKey(key)) {
    const space = /^[ \t\f]*/.exec(body.slice(split.at))![0];
    const front = body.slice(0, split.at);
    // A key of several words can hold a secret name before its last word, which hides all that follows it.
    const words = splitFirst(body)!.at < split.at;
    return `${leading}${words ? redactSecretSegments(`${front}${space}<redacted>`).text : `${maskValueSecrets(front)}${space}<redacted>`}`;
  }
  return redactSecretSegments(line).text;
}

/**
 * Physical lines grouped into `.properties` logical lines: a line ending in an odd number of
 * backslashes continues on the next, whose leading whitespace is dropped (as Java reads it).
 */
function propertiesLogicalLines(lines: readonly string[]): Array<{ text: string; count: number }> {
  const groups: Array<{ text: string; count: number }> = [];
  for (let index = 0; index < lines.length; index++) {
    let current = lines[index]!;
    const parts: string[] = [];
    let count = 1;
    // A comment line never continues. Parity is checked on each physical line (as the parser
    // does) and the pieces are joined once: re-slicing and rescanning the joined text was
    // quadratic in the number of continued lines.
    const comment = /^[ \t\f]*[#!]/.test(current);
    while (!comment && trailingBackslashes(current) % 2 === 1 && index + 1 < lines.length) {
      parts.push(current.slice(0, -1));
      index++;
      count++;
      current = lines[index]!.replace(/^[ \t\f]+/, "");
    }
    parts.push(current);
    groups.push({ text: parts.join(""), count });
  }
  return groups;
}

/** Raw text for an invalid document, with secret-looking values and quoted continuations redacted. */
function redactFallback(text: string, format: Format): string {
  const lines = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  if (format === "Properties") {
    // Keys are tested on the joined line, so `pass\` + `word=…` is still a password.
    let at = 0;
    for (const group of propertiesLogicalLines(lines)) {
      const physical = lines.slice(at, at + group.count);
      at += group.count;
      const redacted = redactStructuredFallbackLine(group.text, format);
      if (group.count === 1) {
        out.push(redacted);
      } else if (redacted !== group.text) {
        // Anything masked on the joined line (a continued secret key, or a URL password split
        // across lines) is shown from the joined line: masking the physical lines one by one
        // would miss what only the join reveals.
        out.push(redacted);
        for (let index = 1; index < group.count; index++) out.push("[redacted]");
      } else {
        for (const line of physical) out.push(maskValueSecrets(line));
      }
    }
    return out.join("\n");
  }
  let activeQuote: string | null = null;
  for (const line of lines) {
    if (activeQuote) {
      out.push("[redacted]");
      if (envQuoteClose(line, activeQuote, 0) >= 0) activeQuote = null;
      continue;
    }
    if (format !== "ENV") {
      out.push(redactStructuredFallbackLine(line, format));
      continue;
    }
    const redacted = redactSecretSegments(line);
    out.push(redacted.text);
    if (redacted.quote) activeQuote = redacted.quote;
  }
  return out.join("\n");
}

/** The value as a cell, cut after `max` lines if it has several. */
function valueCell(entry: Entry, section: string | null, max: number): string {
  const more = entry.more ?? [];
  if (entry.value === "" && !more.length) return "(empty)";
  const lines = entry.value === "" ? more : [entry.value, ...more];
  const secret = isSecretKey(entry.key) || hasValueSecret(entry.value) || (more.length > 0 && isSecretList(entry.key) && !listsNames(entry.key, section));
  // How many lines to show before the first that is masked.
  let shown = secret ? 0 : lines.length;
  if (entry.hidden !== undefined) shown = Math.min(shown, Math.max(0, lines.length - more.length + entry.hidden));
  const cell = (from: number, to: number): string => cellText(lines.slice(from, Math.min(to, max)).join(entry.glue ?? "\n"));
  if (shown >= Math.min(lines.length, max)) return cell(0, max);
  const front = shown ? `${cell(0, shown)}${entry.glue ?? "<br>"}` : "";
  return `${front}<details><summary>Show value</summary>${cell(shown, max)}</details>`;
}

const isCommentLine = (line: string): boolean => /^\s*(?:#|;[^])/.test(line);
/** Where a comment starts after code: any `#` that starts a word, in quotes too, as the quotes may be the comment's. */
const TRAILING_COMMENT = /[\s;{}]#/;
const codePart = (line: string): string => line.slice(0, (TRAILING_COMMENT.exec(line)?.index ?? line.length) + 1).trimEnd();

const NGINX_BLOCK = /^\s*(?:(?:http|server|events|stream|mail)\s*\{$|(?:location|upstream|map|geo)\s)/;
/** A block's name with its `{` on the next line. */
const NGINX_NAME = /^(?:http|server|events|stream|mail|types)$/;
const APACHE_SECTION = /^\s*<(?:VirtualHost|(?:Directory|Files|Location|Proxy)(?:Match)?|If(?:Module|Define|Version)?|Limit(?:Except)?|Require(?:All|Any|None)|Macro)\b.*>$/i;

/**
 * The fence language of an nginx or Apache file, or undefined for anything else, which stays a table: other
 * formats with blocks (HOCON, OpenVPN, BIND) have secrets in forms that `blockLines` does not follow.
 */
function blockLanguage(lines: readonly string[]): string | undefined {
  const code = lines.filter(line => !isCommentLine(line)).map(codePart).filter(Boolean);
  if (/^\s*<(?:\?xml|!)/i.test(code[0] ?? "")) return undefined; // XML, such as D-Bus's session.conf with its <limit>
  if (code.some(line => APACHE_SECTION.test(line)) && code.some(line => /^\s*<\/\w+>$/.test(line))) return "";
  // In nginx, a `{` on a line of its own belongs to the open statement before it.
  const joined = code.join("\n").replace(/([^;{}])\n\s*\{(?=\n|$)/g, "$1 {").split("\n");
  const statements = joined.filter(line => line.endsWith(";")).length;
  const others = joined.filter(line => !/[;{}]$/.test(line)).length;
  return statements > others && joined.some(line => line.endsWith("{") && NGINX_BLOCK.test(line)) ? "nginx" : undefined;
}

/**
 * The lines as code that shows no word the table would not: comments are left out, and `<redacted>` stands
 * for each value the table masks, for what follows a secret-looking word to the end of its statement, and
 * for a line without a key and a value (a problem in the table, which never quotes it) unless it is a brace,
 * a tag or a plain directive.
 */
function blockLines(lines: readonly string[], nginx: boolean): { shown: string[]; comments: number; redacted: boolean } {
  const shown: string[] = [];
  let comments = 0;
  let redacted = false;
  let quote: string | undefined; // the open quote of a secret
  let open = false; // the statement goes on from the line before,
  let secret = false; // which had a secret-looking word
  for (const [index, line] of lines.entries()) {
    if (!quote && isCommentLine(line)) { comments++; continue; }
    const code = codePart(line);
    const body = code.trim();
    if (!body) { shown.push(""); continue; }
    const indent = code.slice(0, code.length - body.length);
    const end = /[;{}]$/.exec(body)?.[0] ?? "";
    const front = end ? body.slice(0, -1).trimEnd() : body;
    if (!open || body.startsWith("}")) open = secret = false;
    const whole = splitFirst(line.trim());
    let text = front;
    if (quote) {
      if (envQuoteClose(line, quote, 0) >= 0) quote = undefined;
      text = "<redacted>";
    } else if (secret) {
      text = "<redacted>";
    } else if (!splitFirst(body)?.keyRaw.trim() || (body.startsWith("[") && (body.endsWith("]") || line.trimEnd().endsWith("]")))) {
      const block = nginx && !open && NGINX_NAME.test(body) && lines[index + 1]?.trim() === "{";
      if (!block && !(open ? /^[;{}]+$/ : /^(?:[;{}()]+|<\/?[A-Za-z]+>|[a-z_]+[;{])$/).test(body)) text = "<redacted>";
    } else if (whole && hasValueSecret(whole.valueRaw)) {
      text = `${maskValueSecrets(whole.keyRaw)} <redacted>`;
      secret = true;
    } else {
      text = redactStructuredFallbackLine(front, "Conf");
      // `redactSecretSegments` ends no key at a form feed; the table does.
      if (!text.endsWith("<redacted>") && whole && isSecretKey(whole.keyRaw)) text = `${maskValueSecrets(whole.keyRaw)} <redacted>`;
      secret = text !== front;
      if (secret) quote = redactSecretSegments(front).quote;
    }
    const last = /([\w.-]+)\s*\\?$/.exec(front.slice(-200))?.[1];
    if (last && isSecretKey(last)) secret = true;
    open = !!quote || (nginx ? !end : body.endsWith("\\"));
    if (text === front) text = code;
    else { redacted = true; text = `${indent}${text}${end === ";" || !end ? end : ` ${end}`}`; }
    if (code.length < line.trimEnd().length) { comments++; text += " # <not shown>"; }
    shown.push(text);
  }
  return { shown, comments, redacted };
}

function blockView(text: string, size: string, language: string, lens: Lens, options: ReadableOptions): Readable {
  const lines = splitLines(text.replace(/^\uFEFF/, ""));
  const max = budget(options.maxLines, 20000);
  const { shown, comments, redacted } = blockLines(lines, language === "nginx");
  lens.line(`Conf \u00b7 ${size} \u00b7 ${count(lines.length, "line")}${comments ? ` \u00b7 ${count(comments, "comment")} not shown (see Edit)` : ""}`); lens.line();
  if (redacted) {
    lens.line(`Values that look secret, or stand alone on a line, are shown as ${cellText("<redacted>")}. Edit shows them.`); lens.line();
  }
  lens.line(fence(shown.slice(0, max).join("\n"), language));
  lens.truncated = shown.length > max;
  if (lens.truncated) {
    lens.line();
    lens.line(`Showing ${max.toLocaleString("en-US")} of ${shown.length.toLocaleString("en-US")} lines.`);
  }
  return { markdown: lens.finish(), problems: [], truncated: lens.truncated, map: lens.map };
}

export function configView(text: string, size: string, lens: Lens, options: ReadableOptions): Readable {
  const format = formatOf(options.fileName);
  const language = format === "Conf" ? blockLanguage(splitLines(text)) : undefined;
  if (language !== undefined) return blockView(text, size, language, lens, options);
  const maxEntries = budget(options.maxRecords, 500);
  const maxValueEntries = Math.floor(budget(options.maxValues, 20000) / 2);
  const parsed = parseConfig(text, format, Math.min(maxEntries, maxValueEntries));

  // Its raw text would show lines that a file with pairs only counts as problems.
  if (!parsed.pairs && parsed.problemCount) {
    const first = parsed.problems[0]!;
    lens.line(`${format} \u00b7 ${size} \u00b7 invalid document`);
    lens.line();
    lens.line(`Line ${first.line}, column ${first.column}: ${cellText(first.message)}`);
    lens.line();
    lens.line(fence(redactFallback(text, format)));
    return { markdown: lens.finish(), problems: parsed.problems, truncated: false, map: lens.map };
  }

  const facts = [`${format} \u00b7 ${size}`];
  if (parsed.namedSections) facts.push(count(parsed.namedSections, "section"));
  facts.push(`${parsed.entries.toLocaleString("en-US")} ${parsed.entries === 1 ? "entry" : "entries"}`);
  if (parsed.comments) facts.push(count(parsed.comments, "comment"));
  if (parsed.problemCount) facts.push(`${parsed.problemCount.toLocaleString("en-US")} not valid`);
  lens.line(facts.join(" \u00b7 "));
  lens.line();

  let shown = 0;
  let cut = false;
  const maxLines = budget(options.maxLines, 20000);
  let shownLines = 0; // of the values with several lines
  let allLines = 0;
  for (const section of parsed.sections) {
    if (!section.entries.length) continue;
    if (shown >= maxEntries) { cut = true; break; }
    const rows: string[] = [];
    for (const entry of section.entries) {
      if (shown >= maxEntries || !lens.take(2)) { cut = true; break; }
      shown += 1;
      const size = entry.more ? entry.more.length + (entry.value ? 1 : 0) : 0;
      const part = Math.min(size, Math.max(1, maxLines - shownLines));
      shownLines += part;
      allLines += size;
      rows.push(`| ${cellText(entry.key)} | ${valueCell(entry, section.name, part || 1)} |`);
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
  if (shownLines < allLines) {
    lens.truncated = true;
    lens.line(`Showing ${shownLines.toLocaleString("en-US")} of ${allLines.toLocaleString("en-US")} lines of values with several lines.`);
    lens.line();
  }
  if (shown < parsed.entries) cut = true;
  if (cut) {
    lens.truncated = true;
    lens.line(`Showing ${shown.toLocaleString("en-US")} of ${parsed.entries.toLocaleString("en-US")} entries.`);
    lens.line();
  }
  if (parsed.problemCount) {
    lens.line("## Problems");
    lens.line();
    for (const problem of parsed.problems) {
      lens.line(`- Line ${problem.line}, column ${problem.column}: ${cellText(problem.message)}`);
    }
    if (parsed.problemCount > parsed.problems.length) {
      lens.line();
      lens.line(`Showing the first ${parsed.problems.length.toLocaleString("en-US")} of ${parsed.problemCount.toLocaleString("en-US")} problems.`);
    }
  }
  return { markdown: lens.finish(), problems: parsed.problems, truncated: lens.truncated, map: lens.map };
}
