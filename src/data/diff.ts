import { cellText, fence } from "./escape";
import { budget, count, type Lens } from "./lens";
import { splitLines } from "./lines";
import type { Readable, ReadableOptions } from "./types";

/**
 * A unified diff or git patch as a readable document (READABLE_DATA.md, D7). Pure and linear:
 * one pass parses `diff --git` sections and plain `---`/`+++` sections, counts additions,
 * removals and binary files, and keeps each file's raw patch lines for one fenced ```diff
 * block. Overview stats and per-file counts describe the whole file; the display budget
 * (`maxLines`, default 20,000) bounds the raw patch lines shown across sections and closes
 * any fence it cuts, with an explicit count. A patch with more than 10,000 sections keeps
 * whole-file stats and shows the first 10,000 with a stated note; content-free stub sections
 * (repeated or alternating bare `diff --git` / `---` headers, junk lines) fold into one so
 * hostile input cannot allocate a section per line. Malformed input is shown, never dropped or
 * allowed to escape the fence; headings and paths pass through the same cell escaping as
 * every other data value.
 *
 * `git format-patch`, `git show` and `git log -p` put commits around the patches. Each one becomes a
 * heading with its subject, who wrote it and when, and its message, before the files it changed.
 */

interface Hunk {
  oldLeft: number;
  newLeft: number;
  unknown: boolean;
}

interface FileSection {
  lines: string[];
  git: boolean;
  headerPhase: boolean;
  binaryPatch: boolean;
  hasHunk: boolean;
  hunk: Hunk | null;
  added: number;
  removed: number;
  binary: boolean;
  newFile: boolean;
  deleted: boolean;
  oldIsNull: boolean;
  newIsNull: boolean;
  unrecognized: boolean;
  /** A commit's own lines, up to its first file; no file section. */
  commit?: true;
  gitOld?: string;
  gitNew?: string;
  headerOld?: string;
  headerNew?: string;
  renameFrom?: string;
  renameTo?: string;
  copyFrom?: string;
  copyTo?: string;
}

function newSection(git: boolean, unrecognized = false): FileSection {
  return {
    lines: [], git, headerPhase: git, binaryPatch: false, hasHunk: false, hunk: null,
    added: 0, removed: 0, binary: false, newFile: false, deleted: false,
    oldIsNull: false, newIsNull: false, unrecognized,
  };
}

const PATH_ESCAPE_BYTES: Record<string, number> = {
  n: 0x0a, t: 0x09, r: 0x0d, a: 0x07, b: 0x08, f: 0x0c, v: 0x0b, "\\": 0x5c, '"': 0x22,
};

/**
 * Git's C-style quoted path prefix, e.g. `"a/odd\tname"`; null if the quote is unterminated.
 * Octal escapes are raw bytes, decoded together with the literal bytes as UTF-8, so Git's
 * `"b/caf\303\251.txt"` becomes `b/café.txt`.
 */
function parseQuotedPrefix(text: string): { value: string; end: number } | null {
  if (text[0] !== '"') return null;
  const encoder = new TextEncoder();
  const bytes: number[] = [];
  let literalStart = 1;
  const append = (chunk: string): void => { for (const byte of encoder.encode(chunk)) bytes.push(byte); };
  const flush = (upTo: number): void => { if (upTo > literalStart) append(text.slice(literalStart, upTo)); };
  for (let i = 1; i < text.length; i++) {
    const c = text[i]!;
    if (c === '"') {
      flush(i);
      return { value: new TextDecoder("utf-8", { ignoreBOM: true }).decode(new Uint8Array(bytes)), end: i + 1 };
    }
    if (c !== "\\") continue;
    flush(i);
    i += 1;
    if (i >= text.length) return null;
    const escaped = text[i]!;
    if (escaped >= "0" && escaped <= "7") {
      let octal = escaped;
      for (let k = 0; k < 2 && i + 1 < text.length && text[i + 1]! >= "0" && text[i + 1]! <= "7"; k++) {
        i += 1;
        octal += text[i]!;
      }
      bytes.push(parseInt(octal, 8) & 0xff);
    } else {
      const known = PATH_ESCAPE_BYTES[escaped];
      if (known !== undefined) bytes.push(known);
      else append(escaped);
    }
    literalStart = i + 1;
  }
  return null;
}

function cleanPath(raw: string): string {
  if (raw.startsWith('"')) {
    const quoted = parseQuotedPrefix(raw);
    if (quoted) return quoted.value;
  }
  return raw;
}

/** `--- path\t2026-...` / `+++ path`: strip an optional timestamp tab and unquote. */
function headerPath(rest: string): { path?: string; isNull: boolean } {
  let value: string;
  if (rest.startsWith('"')) value = cleanPath(rest);
  else {
    const tab = rest.indexOf("\t");
    value = tab >= 0 ? rest.slice(0, tab) : rest;
  }
  if (value === "/dev/null") return { isNull: true };
  return { path: value, isNull: false };
}

function setHeader(section: FileSection, line: string, side: "old" | "new", git: boolean): void {
  const parsed = headerPath(line.slice(4));
  if (side === "old") {
    if (parsed.isNull) { section.oldIsNull = true; section.headerOld = undefined; return; }
    let path = parsed.path ?? "";
    if (git && path.startsWith("a/")) path = path.slice(2);
    section.headerOld = path;
  } else {
    if (parsed.isNull) { section.newIsNull = true; section.headerNew = undefined; return; }
    let path = parsed.path ?? "";
    if (git && path.startsWith("b/")) path = path.slice(2);
    section.headerNew = path;
  }
}

/** Split the two paths after `diff --git `, honouring Git's quoted forms. */
function splitGitPaths(rest: string): [string | undefined, string | undefined] {
  if (!rest) return [undefined, undefined];
  if (rest.startsWith('"')) {
    const first = parseQuotedPrefix(rest);
    if (first) {
      let at = first.end;
      while (rest[at] === " ") at += 1;
      if (at >= rest.length) return [first.value, undefined];
      if (rest[at] === '"') {
        const second = parseQuotedPrefix(rest.slice(at));
        if (second) return [first.value, second.value];
      }
      return [first.value, rest.slice(at)];
    }
  }
  // Git repeats the path after the `a/` and `b/` prefixes when the old and new paths are equal.
  // Resolve that shape first so a filename containing ` b/` or spaces cannot split it wrongly.
  if (rest.startsWith("a/") && (rest.length - 5) % 2 === 0) {
    const half = (rest.length - 5) / 2;
    const middle = 2 + half;
    if (rest.slice(middle, middle + 3) === " b/") {
      const path = rest.slice(2, middle);
      if (rest.slice(middle + 3) === path) return [rest.slice(0, middle), rest.slice(middle + 1)];
    }
  }
  const marker = rest.indexOf(" b/");
  if (marker >= 0) return [rest.slice(0, marker), rest.slice(marker + 1)];
  const space = rest.indexOf(" ");
  if (space > 0) return [rest.slice(0, space), rest.slice(space + 1)];
  return [rest, undefined];
}

function setGitPaths(section: FileSection, line: string): void {
  const [oldRaw, newRaw] = splitGitPaths(line.slice("diff --git ".length));
  if (oldRaw) {
    const old = cleanPath(oldRaw);
    section.gitOld = old.startsWith("a/") ? old.slice(2) : old;
  }
  if (newRaw) {
    const next = cleanPath(newRaw);
    section.gitNew = next.startsWith("b/") ? next.slice(2) : next;
  }
}

/**
 * The two paths of `Binary files <old> and <new> differ`. Quoted forms decode first; identical
 * unquoted paths (`a/X and b/X` or `X and X`) are recognised without splitting at an embedded
 * ` and ` inside the filename; otherwise the last separator is used as before.
 */
function splitBinaryPaths(body: string): { oldPath: string; newPath: string } | null {
  if (body.startsWith('"')) {
    const first = parseQuotedPrefix(body);
    if (!first || body.slice(first.end, first.end + 5) !== " and ") return null;
    const rest = body.slice(first.end + 5);
    if (rest.startsWith('"')) {
      const second = parseQuotedPrefix(rest);
      return second && second.end === rest.length ? { oldPath: first.value, newPath: second.value } : null;
    }
    return { oldPath: first.value, newPath: rest };
  }
  if (body.startsWith("a/") && (body.length - 9) % 2 === 0) {
    const half = (body.length - 9) / 2;
    const at = 2 + half;
    if (body.slice(at, at + 5) === " and " && body.slice(at + 5, at + 7) === "b/"
      && body.slice(2, at) === body.slice(at + 7)) return { oldPath: body.slice(0, at), newPath: body.slice(at + 5) };
  }
  if ((body.length - 5) % 2 === 0) {
    const half = (body.length - 5) / 2;
    if (body.slice(half, half + 5) === " and " && body.slice(0, half) === body.slice(half + 5)) {
      return { oldPath: body.slice(0, half), newPath: body.slice(half + 5) };
    }
  }
  const at = body.lastIndexOf(" and ");
  if (at < 0) return null;
  return { oldPath: cleanPath(body.slice(0, at)), newPath: cleanPath(body.slice(at + 5)) };
}

function parseBinaryLine(section: FileSection, line: string): void {
  section.binary = true;
  section.headerPhase = false;
  // A git section already parsed the authoritative paths from its `diff --git` line.
  if (section.git && section.gitOld !== undefined && section.gitNew !== undefined) return;
  const rest = line.slice("Binary files ".length);
  if (!rest.endsWith(" differ")) return;
  const paths = splitBinaryPaths(rest.slice(0, -" differ".length));
  if (!paths) return;
  const { oldPath, newPath } = paths;
  if (oldPath === "/dev/null") section.oldIsNull = true;
  else if (!section.headerOld) section.headerOld = oldPath.startsWith("a/") ? oldPath.slice(2) : oldPath;
  if (newPath === "/dev/null") section.newIsNull = true;
  else if (!section.headerNew) section.headerNew = newPath.startsWith("b/") ? newPath.slice(2) : newPath;
}

function startHunk(section: FileSection, line: string): void {
  section.hasHunk = true;
  section.headerPhase = false;
  const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
  if (!match) {
    section.hunk = { oldLeft: 0, newLeft: 0, unknown: true };
    return;
  }
  const oldCount = match[2] === undefined ? 1 : Number(match[2]);
  const newCount = match[4] === undefined ? 1 : Number(match[4]);
  section.hunk = {
    oldLeft: Number.isFinite(oldCount) ? oldCount : Number.MAX_SAFE_INTEGER,
    newLeft: Number.isFinite(newCount) ? newCount : Number.MAX_SAFE_INTEGER,
    unknown: false,
  };
  if (section.hunk.oldLeft <= 0 && section.hunk.newLeft <= 0) section.hunk = null;
}

/** Consume one line of an active hunk; "unexpected" closes the hunk so the line is handled again. */
function updateHunk(section: FileSection, line: string): "consumed" | "unexpected" {
  const hunk = section.hunk;
  if (!hunk) return "unexpected";
  if (hunk.unknown) {
    if (!line.startsWith("\\")) {
      if (line[0] === "+") section.added += 1;
      else if (line[0] === "-") section.removed += 1;
    }
    return "consumed";
  }
  if (line.startsWith("\\")) return "consumed";
  const marker = line[0];
  if (line === "" || marker === " " || marker === "+" || marker === "-") {
    if (marker === "+") {
      section.added += 1;
      hunk.newLeft = Math.max(0, hunk.newLeft - 1);
    } else if (marker === "-") {
      section.removed += 1;
      hunk.oldLeft = Math.max(0, hunk.oldLeft - 1);
    } else {
      hunk.oldLeft = Math.max(0, hunk.oldLeft - 1);
      hunk.newLeft = Math.max(0, hunk.newLeft - 1);
    }
    if (hunk.oldLeft <= 0 && hunk.newLeft <= 0) section.hunk = null;
    return "consumed";
  }
  section.hunk = null;
  return "unexpected";
}

function parseGitSpan(lines: readonly string[], start: number, end: number): FileSection {
  const section = newSection(true);
  section.lines.push(lines[start]!);
  setGitPaths(section, lines[start]!);
  let i = start + 1;
  while (i < end) {
    const line = lines[i]!;
    if (section.binaryPatch) {
      section.lines.push(line);
      i += 1;
      continue;
    }
    if (section.headerPhase) {
      section.lines.push(line);
      if (line.startsWith("@@")) startHunk(section, line);
      else if (line.startsWith("--- ")) setHeader(section, line, "old", true);
      else if (line.startsWith("+++ ")) setHeader(section, line, "new", true);
      else if (line.startsWith("new file mode ")) section.newFile = true;
      else if (line.startsWith("deleted file mode ")) section.deleted = true;
      else if (line.startsWith("rename from ")) section.renameFrom = cleanPath(line.slice("rename from ".length));
      else if (line.startsWith("rename to ")) section.renameTo = cleanPath(line.slice("rename to ".length));
      else if (line.startsWith("copy from ")) section.copyFrom = cleanPath(line.slice("copy from ".length));
      else if (line.startsWith("copy to ")) section.copyTo = cleanPath(line.slice("copy to ".length));
      else if (line.startsWith("Binary files ")) parseBinaryLine(section, line);
      else if (line.startsWith("GIT binary patch")) {
        section.binary = true;
        section.binaryPatch = true;
        section.headerPhase = false;
      }
      i += 1;
      continue;
    }
    if (line.startsWith("@@")) {
      section.lines.push(line);
      startHunk(section, line);
      i += 1;
      continue;
    }
    if (section.hunk) {
      if (updateHunk(section, line) === "consumed") {
        section.lines.push(line);
        i += 1;
        continue;
      }
      // The hunk ended on an unexpected line; reprocess it outside the hunk without duplicating it.
      continue;
    }
    section.lines.push(line);
    if (line.startsWith("Binary files ")) parseBinaryLine(section, line);
    else if (line.startsWith("GIT binary patch")) {
      section.binary = true;
      section.binaryPatch = true;
    }
    i += 1;
  }
  return section;
}

function parsePlainRange(lines: readonly string[], start: number, end: number, finish: (section: FileSection) => void): void {
  let current: FileSection | null = null;
  // True while `current` holds only a plain ---/+++ header block with no hunk or binary record.
  let headerOnly = false;
  const close = (): void => {
    if (!current) return;
    const done = current;
    current = null;
    finish(done);
  };
  let i = start;
  while (i < end) {
    const line = lines[i]!;
    if ((!current || !current.hunk) && line.startsWith("--- ")) {
      // A plain header block with no hunk or binary record is incomplete or malformed. Fold a
      // following header into it instead of allocating a section per line for hostile input
      // such as `--- a` repeated thousands of times.
      if (headerOnly && current) {
        current.lines.push(line);
        setHeader(current, line, "old", false);
        i += 1;
        if (i < end && lines[i]!.startsWith("+++ ")) {
          setHeader(current, lines[i]!, "new", false);
          current.lines.push(lines[i]!);
          i += 1;
        }
        continue;
      }
      close();
      const section = newSection(false, true);
      section.unrecognized = false;
      setHeader(section, line, "old", false);
      section.lines.push(line);
      i += 1;
      if (i < end && lines[i]!.startsWith("+++ ")) {
        setHeader(section, lines[i]!, "new", false);
        section.lines.push(lines[i]!);
        i += 1;
      }
      current = section;
      headerOnly = true;
      continue;
    }
    // Plain unified diffs report binary changes as a standalone `Binary files old and new differ`
    // record without ---/+++ headers: each is its own recognised binary file section.
    if (line.startsWith("Binary files ") && !current?.hunk) {
      const headersOnly = !!current && !current.unrecognized
        && current.lines.length <= 2 && current.lines.every(entry => entry.startsWith("--- ") || entry.startsWith("+++ "));
      if (!headersOnly) {
        close();
        const section = newSection(false, false);
        section.lines.push(line);
        parseBinaryLine(section, line);
        current = section;
        headerOnly = false;
        i += 1;
        continue;
      }
      headerOnly = false;
    }
    if (!current) {
      current = newSection(false, true);
      continue;
    }
    if (line.startsWith("@@")) {
      current.lines.push(line);
      startHunk(current, line);
      headerOnly = false;
      i += 1;
      continue;
    }
    if (current.hunk) {
      // Recover a file boundary from a truncated or miscounted hunk: a ---/+++ pair directly
      // followed by a hunk header, EOF or a binary marker is a new file unless consuming it
      // would have finished the hunk exactly (a legitimate pair of header-like hunk lines can
      // only be the last old and new line of that hunk in a well-formed diff). A lone `--- `
      // line after the pair is a removed `-- ...` hunk line, not a new file header, unless a
      // `+++ ` line follows it.
      if (line.startsWith("--- ") && i + 1 < end && lines[i + 1]!.startsWith("+++ ")) {
        const hunk = current.hunk;
        const exactEnd = !hunk.unknown && hunk.oldLeft === 1 && hunk.newLeft === 1;
        const after = i + 2 < end ? lines[i + 2]! : "";
        const headerNext = i + 2 >= end || after.startsWith("@@") || after.startsWith("diff --git ")
          || after.startsWith("GIT binary patch") || after.startsWith("Binary files ");
        if (hunk.unknown || (headerNext && !exactEnd)) {
          current.hunk = null;
          continue;
        }
      }
      if (updateHunk(current, line) === "consumed") {
        current.lines.push(line);
        i += 1;
        continue;
      }
      continue;
    }
    current.lines.push(line);
    headerOnly = false;
    if (line.startsWith("Binary files ")) parseBinaryLine(current, line);
    i += 1;
  }
  close();
}

/** The line `git format-patch` starts a commit with; its date is always the same. */
const MAIL_START = /^From (\S+) +[A-Z][a-z]{2} [A-Z][a-z]{2} +\d{1,2} \d\d:\d\d:\d\d \d{4}/;
/** The line `git show` and `git log` start one with. */
const LOG_START = /^commit ([0-9a-f]{7,64})( \(.*\))?$/;

/**
 * A commit starts at this line. No line of a hunk or a binary patch starts with a word and a space, and
 * the header must name the subject or the author. The look ahead ends at the next start: linear.
 * In a mail's message only another mail starts: a `commit` there is a quote.
 */
function startsCommit(lines: readonly string[], at: number, inMail = false): boolean {
  const mail = lines[at]!.startsWith("From ") && MAIL_START.test(lines[at]!);
  if (!mail && inMail) return false;
  if (!mail && !(lines[at]!.startsWith("commit ") && LOG_START.test(lines[at]!))) return false;
  for (let i = at + 1; i < lines.length && lines[i]; i++) {
    const line = lines[i]!;
    if (mail ? /^Subject:/i.test(line) : /^author:? /i.test(line)) return true;
    if (mail ? !/^(?:[\w-]+:|[ \t])/.test(line) : LOG_START.test(line)) return false;
  }
  return false;
}

/** Where the lines from `at` stop belonging to the same file: the next `diff --git`, commit or end. */
function spanEnd(lines: readonly string[], at: number, inMail = false): number {
  while (at < lines.length && !lines[at]!.startsWith("diff --git ") && !startsCommit(lines, at, inMail)) at += 1;
  return at;
}

/** The end of a commit's own lines: its first file, in any of the forms a patch can start one. */
function commitEnd(lines: readonly string[], at: number): number {
  const end = spanEnd(lines, at, lines[at - 1]!.startsWith("From "));
  for (let i = at; i < end; i++) {
    if (/^diff --(?:cc|combined) /.test(lines[i]!) || (lines[i]!.startsWith("--- ") && lines[i + 1]?.startsWith("+++ "))) return i;
  }
  return end;
}

/** A mail header as written before git encoded its letters: `=?UTF-8?q?caf=C3=A9?=` is `café`. */
function mailText(text: string): string {
  return text.replace(/=\?([\w-]+)\?([bq])\?([^?\s]*)\?=(?:\s+(?==\?[\w-]+\?[bq]\?))?/gi, (all, charset: string, kind: string, value: string) => {
    try {
      const raw = kind.toLowerCase() === "b" ? atob(value)
        : value.replace(/_/g, " ").replace(/=([\da-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
      return new TextDecoder(charset, { fatal: true }).decode(Uint8Array.from(raw, c => c.charCodeAt(0)));
    } catch { return all; } // an unknown character set or broken bytes
  });
}

/** One commit's lines: heading, who, when and which, the message, and what stands after it (the list of files) as it is. */
function commitView(lines: readonly string[], lens: Lens): void {
  const mail = MAIL_START.exec(lines[0]!);
  const start = LOG_START.exec(lines[0]!);
  const headers: Array<[name: string, value: string]> = [];
  let at = 1;
  for (; at < lines.length && lines[at]; at++) {
    const header = (mail ? /^([\w-]+):[ \t]*(.*)$/ : /^([\w-]+):?\s+(.*)$/).exec(lines[at]!);
    const last = headers[headers.length - 1];
    if (mail && /^[ \t]/.test(lines[at]!) && last) last[1] += ` ${lines[at]!.trim()}`;
    else if (header) headers.push([header[1]!, header[2]!]);
  }
  const value = (name: RegExp): string => headers.find(([header]) => name.test(header))?.[1].trim() ?? "";
  const body = lines.slice(at + 1);
  // `git log` indents the message; a mail ends it with `---`.
  const after = body.findIndex(line => mail ? line === "---" : line && !line.startsWith("    "));
  const message = (after < 0 ? body : body.slice(0, after)).map(line => mail ? line : line.slice(4));
  const rest = after < 0 ? [] : body.slice(after + (body[after] === "---" ? 1 : 0));
  const subject = mail ? mailText(value(/^subject$/i)) : message.splice(0, message.findIndex(line => line.trim()) + 1).pop() ?? "";
  const hash = mail ? (/^[\da-f]{40,}$/.exec(mail[1]!)?.[0] ?? "").slice(0, 12) : `${start![1]!.slice(0, 12)}${start![2] ?? ""}`;
  // A mail's other headers are for mail programs; a log's (`Merge:`, `Commit:`) are about the commit.
  const others = mail ? [] : headers.filter(([name]) => !/^(?:author|date)$/i.test(name)).map(([name, text]) => `${name}: ${text}`);
  const facts = [mailText(value(mail ? /^from$/i : /^author$/i)), value(/^date$/i), hash, ...others].filter(Boolean);
  lens.line(`## ${cellText(subject.trim() || "Commit")}`); lens.line();
  if (facts.length) { lens.line(facts.map(cellText).join(" · ")); lens.line(); }
  for (const paragraph of message.join("\n").split(/\n(?:[ \t]*\n)+/)) {
    const text = paragraph.replace(/^\n+/, "").trimEnd();
    if (text) { lens.line(cellText(text)); lens.line(); }
  }
  const files = rest.join("\n").replace(/^\n+/, "").trimEnd();
  if (files) { lens.line(fence(files)); lens.line(); }
}

/** A parsed patch: the sections kept for display plus whole-file totals for sections beyond the cap. */
interface ParsedDiff {
  sections: FileSection[];
  commits: number;
  extraFiles: number;
  extraAdded: number;
  extraRemoved: number;
  extraBinary: number;
  extraLines: number;
}

/** Most sections kept for display; hostile input cannot allocate a section per line past this. */
const MAX_SECTIONS = 10_000;

/** Lines that make a git span a real diff entry rather than a bare or junk header stub. */
const GIT_SUBSTANTIVE = [
  "@@", "index ", "new file mode ", "deleted file mode ", "old mode ", "new mode ",
  "similarity index ", "dissimilarity index ", "rename from ", "rename to ", "rename old ", "rename new ",
  "copy from ", "copy to ", "Binary files ", "GIT binary patch",
];

/** True for a content-free stub section (bare git header, plain header-only or junk lines). */
function isBareSection(section: FileSection): boolean {
  if (section.commit) return false;
  if (section.unrecognized) return true;
  if (section.git) {
    if (section.hasHunk || section.hunk || section.binary || section.binaryPatch || section.newFile || section.deleted
      || section.renameFrom !== undefined || section.renameTo !== undefined
      || section.copyFrom !== undefined || section.copyTo !== undefined || section.added > 0 || section.removed > 0) {
      return false;
    }
    for (let k = 1; k < section.lines.length; k++) {
      const line = section.lines[k]!;
      if (GIT_SUBSTANTIVE.some(prefix => line.startsWith(prefix))) return false;
    }
    return true;
  }
  return !section.hasHunk && !section.hunk && !section.binary && !section.binaryPatch
    && section.added === 0 && section.removed === 0;
}

function parseSections(lines: readonly string[]): ParsedDiff {
  const result: ParsedDiff = { sections: [], commits: 0, extraFiles: 0, extraAdded: 0, extraRemoved: 0, extraBinary: 0, extraLines: 0 };
  /** Last kept section when it is a content-free stub: further stubs fold their lines into it. */
  let bareLast: FileSection | null = null;
  const emit = (section: FileSection): void => {
    if (section.unrecognized && section.lines.every(line => line.trim() === "")) return;
    const bare = isBareSection(section);
    if (bare && bareLast) {
      for (const line of section.lines) bareLast.lines.push(line);
      return;
    }
    if (result.sections.length < MAX_SECTIONS) {
      result.sections.push(section);
      bareLast = bare ? section : null;
      return;
    }
    // Beyond the display cap: count the section and its lines without keeping either.
    result.extraLines += section.lines.length;
    if (!section.unrecognized && !section.commit) {
      result.extraFiles += 1;
      result.extraAdded += section.added;
      result.extraRemoved += section.removed;
      if (section.binary) result.extraBinary += 1;
    }
    bareLast = null;
  };
  let i = 0;
  while (i < lines.length) {
    if (startsCommit(lines, i)) {
      const end = commitEnd(lines, i + 1);
      emit({ ...newSection(false), commit: true, lines: lines.slice(i, end) });
      result.commits += 1;
      i = end;
      if (i === lines.length || lines[i]!.startsWith("diff --git ") || startsCommit(lines, i)) continue;
    }
    const end = spanEnd(lines, i + 1);
    // The blank line git puts before the next commit is not the file's.
    const last = end < lines.length && end > i + 1 && lines[end - 1] === "" && !lines[end]!.startsWith("diff ") ? end - 1 : end;
    if (lines[i]!.startsWith("diff --git ")) emit(parseGitSpan(lines, i, last));
    else parsePlainRange(lines, i, last, emit);
    i = end;
  }
  return result;
}

/** Display path: the destination for renames/copies, the surviving name for add/delete. */
function displayPath(section: FileSection): string {
  if (section.unrecognized) return "Unrecognised content";
  let oldPath = section.headerOld;
  let newPath = section.headerNew;
  if (!section.git) {
    if (oldPath?.startsWith("a/") && newPath?.startsWith("b/")) {
      oldPath = oldPath.slice(2);
      newPath = newPath.slice(2);
    } else if (section.oldIsNull && newPath?.startsWith("b/")) {
      newPath = newPath.slice(2);
    } else if (section.newIsNull && oldPath?.startsWith("a/")) {
      oldPath = oldPath.slice(2);
    }
  }
  const pick = (...candidates: Array<string | undefined>): string | undefined =>
    candidates.find(candidate => candidate !== undefined && candidate.length > 0);
  if (section.newFile || section.oldIsNull) {
    return pick(newPath, section.renameTo, section.copyTo, section.gitNew, oldPath, section.gitOld) ?? "New file";
  }
  if (section.deleted || section.newIsNull) {
    return pick(oldPath, section.renameFrom, section.copyFrom, section.gitOld, section.gitNew) ?? "Deleted file";
  }
  if (section.renameTo || section.renameFrom) {
    return pick(newPath, section.renameTo, section.gitNew, oldPath, section.renameFrom, section.gitOld) ?? "Renamed file";
  }
  if (section.copyTo || section.copyFrom) {
    return pick(newPath, section.copyTo, section.gitNew, oldPath, section.copyFrom, section.gitOld) ?? "Copied file";
  }
  return pick(newPath, oldPath, section.gitNew, section.gitOld) ?? "Unknown file";
}

function sectionMeta(section: FileSection): string {
  const facts = [`+${section.added} −${section.removed} lines`];
  if (section.unrecognized) {
    facts.push("unrecognised content");
    return facts.join(" · ");
  }
  if (section.newFile || section.oldIsNull) facts.push("new file");
  else if (section.deleted || section.newIsNull) facts.push("deleted file");
  else if (section.renameTo || section.renameFrom) {
    const from = section.renameFrom || section.headerOld || section.gitOld;
    facts.push(from && from !== displayPath(section) ? `renamed from ${cellText(from)}` : "renamed");
  } else if (section.copyTo || section.copyFrom) {
    const from = section.copyFrom || section.headerOld || section.gitOld;
    facts.push(from && from !== displayPath(section) ? `copied from ${cellText(from)}` : "copied");
  }
  if (section.binary) facts.push("binary");
  return facts.join(" · ");
}

export function diffView(text: string, size: string, lens: Lens, options: ReadableOptions): Readable {
  const parsed = parseSections(splitLines(text));
  const sections = parsed.sections;
  const totalLines = sections.reduce((total, section) => total + section.lines.length, 0) + parsed.extraLines;
  const fileSections = sections.filter(section => !section.unrecognized && !section.commit);
  const fileCount = fileSections.length + parsed.extraFiles;
  const binaryFiles = fileSections.filter(section => section.binary).length + parsed.extraBinary;
  const added = sections.reduce((total, section) => total + section.added, 0) + parsed.extraAdded;
  const removed = sections.reduce((total, section) => total + section.removed, 0) + parsed.extraRemoved;
  const overview = ["Diff", size, ...(parsed.commits ? [count(parsed.commits, "commit")] : []), count(fileCount, "file"), `+${added} −${removed} lines`];
  if (binaryFiles) overview.push(count(binaryFiles, "binary file"));
  lens.line(overview.join(" · ")); lens.line();

  const max = budget(options.maxLines, 20000);
  let shown = 0;
  let level = "##"; // a commit's files stand under it
  for (const section of sections) {
    if (shown >= max) break;
    const take = Math.min(section.lines.length, max - shown);
    if (take <= 0) break;
    if (section.commit) {
      commitView(section.lines.slice(0, take), lens);
      shown += take;
      level = "###";
      continue;
    }
    lens.line(`${level} ${cellText(displayPath(section))}`); lens.line();
    lens.line(sectionMeta(section)); lens.line();
    lens.line(fence(section.lines.slice(0, take).join("\n"), "diff")); lens.line();
    shown += take;
  }
  const truncated = shown < totalLines || parsed.extraFiles > 0;
  if (shown < totalLines) {
    lens.line(`Showing ${shown.toLocaleString("en-US")} of ${totalLines.toLocaleString("en-US")} lines.`);
  }
  if (parsed.extraFiles > 0) {
    lens.line(`Showing the first ${fileSections.length.toLocaleString("en-US")} of ${fileCount.toLocaleString("en-US")} files; the rest are counted, not shown.`);
  }
  return { markdown: lens.finish(), problems: [], truncated, map: lens.map };
}
