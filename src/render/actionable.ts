/**
 * Actionable Markdown v1 (docs/design/ACTIONABLE_MARKDOWN.md): find the controls in a document
 * and plan byte-exact line patches for them. Pure: no DOM, no app state, so the reader, the
 * paginated pipeline and the later embeddable element share it.
 *
 * Lines are 1-based. A control's `span` is the [start, end) range of its editable text inside
 * its line, in UTF-16 code units, excluding the line terminator (and the byte order mark on
 * line 1). Only lines the CommonMark parse puts in a paragraph count, so code blocks, code spans
 * and HTML blocks never hold controls.
 */
import MarkdownItCtor, { type Token } from "markdown-it";
import container from "markdown-it-container";
import { otherCallouts } from "./callouts";
import katexPlugin from "@vscode/markdown-it-katex";
import { footnotes } from "./footnotes";
import { displayMath } from "./mathBlock";
import { texBrackets } from "./texBrackets";
import { readFrontMatter, type FrontMatterEntry } from "./frontmatter";

export const MARKS = [" ", "x", "/", "-", "!", "?"] as const;
export type Mark = (typeof MARKS)[number];
export const MARK_LABELS: Record<Mark, string> = {
  " ": "To do", x: "Done", "/": "In progress", "-": "Dropped", "!": "Blocked", "?": "Question",
};
export const SUPPORTED_VERSION = 1;

interface Base {
  line: number;
  span: [number, number];
  /** Stable id from a trailing `<!-- id: name -->`; absent when missing or duplicated. */
  id?: string;
}
export type Control =
  | (Base & { kind: "mark"; state: Mark })
  | (Base & { kind: "choice"; state: " " | "x"; group: number })
  | (Base & { kind: "field"; key: string; value: string })
  | (Base & { kind: "chip"; key: string; value: string; options: string[] });

export interface ActionableDocument {
  controls: Control[];
  /** The click cycle for marks: the document's `marks:` or the default `[" ", "x"]`. */
  cycle: Mark[];
  /** The declared `actionable:` version, or null. */
  version: number | null;
  problems: string[];
}

export interface LinePatch {
  line: number;
  id?: string;
  expect: string;
  replace: string;
}

export type ControlAction =
  | { kind: "mark"; to: Mark }
  | { kind: "choice" }
  | { kind: "field"; value: string }
  | { kind: "chip"; value: string };

// List marker with indentation, optionally inside blockquote prefixes.
// Each blockquote marker owns the spaces before it, so the prefix cannot backtrack exponentially.
const QUOTES = String.raw`(?:[ \t]*>)*[ \t]*`;
const MARKER = String.raw`(?:[-*+]|\d{1,9}[.)])[ \t]+`;
const FIELD_LINE = new RegExp(`^(${QUOTES}(?:${MARKER})?)([A-Za-z][A-Za-z0-9_-]{0,39})::(?=[ \\t]|$)`);

/**
 * The index of the `[` or `(` of a mark or choice whose blockquote and list markers all sit
 * on the same line (for example `- - [ ]`, `1. - [ ]` or `- > - [ ]`), or -1 when the line
 * does not start that way. One left-to-right pass, so thousands of same-line markers stay
 * linear, and at least one list marker must be the last thing before the bracket.
 * Exported for its timing test only.
 */
export function sameLineBoxPrefix(line: string): number {  let index = 0;
  let markers = 0;
  let lastWasMarker = false;
  while (index < line.length) {
    while (line[index] === " " || line[index] === "\t") index++;
    const char = line[index];
    if (char === undefined || char === "[" || char === "(") break;
    if (char === ">") {
      index++;
      lastWasMarker = false;
      continue;
    }
    let markerEnd = -1;
    if (char === "-" || char === "*" || char === "+") {
      if (line[index + 1] === " " || line[index + 1] === "\t") markerEnd = index + 1;
    } else if (char >= "0" && char <= "9") {
      let end = index;
      let digit = line[end];
      while (digit !== undefined && digit >= "0" && digit <= "9") {
        end++;
        digit = line[end];
      }
      if (end - index <= 9 && (line[end] === "." || line[end] === ")")
        && (line[end + 1] === " " || line[end + 1] === "\t")) markerEnd = end + 1;
    }
    if (markerEnd === -1) break;
    index = markerEnd;
    while (line[index] === " " || line[index] === "\t") index++;
    markers++;
    lastWasMarker = true;
  }
  return markers > 0 && lastWasMarker && (line[index] === "[" || line[index] === "(") ? index : -1;
}

const ID_COMMENT = /<!--[ \t]*id:[ \t]*([A-Za-z0-9][A-Za-z0-9._-]{0,63})[ \t]*-->[ \t]*$/;
const FRONT_KEY = /^([A-Za-z0-9_][\w.-]*)[ \t]*:(?:([ \t]+)(.*))?$/;

/** Split into line contents and their terminators, as markdown-it numbers lines. */
export function splitLines(text: string): { bom: string; lines: string[]; eols: string[] } {
  const bom = text.startsWith("\uFEFF") ? "\uFEFF" : "";
  const lines: string[] = [];
  const eols: string[] = [];
  const pattern = /\r\n|\r|\n/g;
  let start = bom.length;
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    lines.push(text.slice(start, match.index));
    eols.push(match[0]);
    start = match.index + match[0].length;
  }
  lines.push(text.slice(start));
  eols.push("");
  return { bom, lines, eols };
}

let parser: InstanceType<typeof MarkdownItCtor> | null = null;
function blockParser(): InstanceType<typeof MarkdownItCtor> {
  if (!parser) {
    // The block structure of the app's parser: callouts and footnotes hold paragraphs, and a
    // `$$` math block holds none (tests/actionable.test.ts compares it with the app's parse).
    const katex = (katexPlugin as unknown as { default?: typeof katexPlugin }).default ?? katexPlugin;
    parser = new MarkdownItCtor({ html: true }).use(footnotes).use(katex as unknown as (md: InstanceType<typeof MarkdownItCtor>) => void).use(displayMath).use(texBrackets);
    for (const name of ["note", "tip", "warning", "danger"]) {
      parser.use(container as unknown as (md: InstanceType<typeof MarkdownItCtor>, name: string) => void, name);
    }
    otherCallouts(parser);
  }
  return parser;
}

export interface CodeSpan {
  /** The backtick run that opened the span. */
  markup: string;
  /** The content as markdown-it's `code_inline` token holds it (line feeds as spaces, one space trimmed). */
  text: string;
  /** Source line feeds inside the span (the last line of a multi-line span is not a line start). */
  newlines: number;
  /** 0-based content line of the opener and of the closer. */
  firstLine: number;
  lastLine: number;
  /** Offset just past the opener and just past the closer in the inline content. */
  start: number;
  end: number;
}

/**
 * The code spans of inline content in source order: a backtick run opens a span closed by the
 * next run of the same length (CommonMark); an escaped backtick opens nothing (#254).
 */
export function codeSpans(content: string): CodeSpan[] {
  const spans: CodeSpan[] = [];
  const runs = [...content.matchAll(/`+/g)];
  let line = 0;
  let scanned = 0;
  const lineAt = (offset: number): number => {
    for (; scanned < offset; scanned++) if (content[scanned] === "\n") line++;
    return line;
  };
  for (let open = 0; open < runs.length; open++) {
    const opener = runs[open]!;
    let before = opener.index - 1;
    while (before >= 0 && content[before] === "\\") before--;
    let openerAt = opener.index;
    let mark = opener[0];
    if ((opener.index - 1 - before) % 2 === 1) {
      // markdown-it's escape consumes one backtick; any further backticks in the run remain.
      if (mark.length === 1) continue;
      openerAt += 1;
      mark = mark.slice(1);
    }
    let close = open + 1;
    while (close < runs.length && runs[close]![0].length !== mark.length) close++;
    if (close === runs.length) continue;
    const closer = runs[close]!;
    const raw = content.slice(openerAt + mark.length, closer.index);
    let text = raw.replace(/\n/g, " ");
    if (text.startsWith(" ") && text.endsWith(" ") && /[^ ]/.test(text)) text = text.slice(1, -1);
    spans.push({
      markup: mark, text, newlines: (raw.match(/\n/g) ?? []).length,
      firstLine: lineAt(openerAt), lastLine: lineAt(closer.index),
      start: openerAt + mark.length, end: closer.index + mark.length,
    });
    open = close;
  }
  return spans;
}

/** The paragraph lines (0-based within its content) that begin inside a multi-line code span. */
function linesInCodeSpans(content: string): Set<number> {
  const inside = new Set<number>();
  for (const span of codeSpans(content)) {
    for (let at = span.firstLine + 1; at <= span.lastLine; at++) inside.add(at);
  }
  return inside;
}

/** Where a line's id comment starts (or the line's end) and the id it names. */
function idOf(line: string): { end: number; id?: string } {
  const match = ID_COMMENT.exec(line);
  if (!match) return { end: line.length };
  let end = match.index;
  while (end > 0 && /[ \t]/.test(line[end - 1]!)) end--;
  return { end, id: match[1] };
}

/**
 * `tokens` may be a parse of the same text (front matter blanked) by a parser with the same
 * block structure, such as the reader's; otherwise the document is parsed here.
 */
export function parseActionable(text: string, tokens?: readonly Token[]): ActionableDocument {
  const { lines } = splitLines(text);
  const { body, frontMatter } = readFrontMatter(text);
  tokens ??= blockParser().parse(body, {});
  const controls: Control[] = [];
  const problems: string[] = [];
  const lists: Array<{ group: number | null }> = [];
  let groups = 0;
  const seen = new Set<number>();

  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]!;
    if (token.type === "bullet_list_open" || token.type === "ordered_list_open") lists.push({ group: null });
    if (token.type === "bullet_list_close" || token.type === "ordered_list_close") lists.pop();
    if (token.type !== "inline" || tokens[index - 1]?.type !== "paragraph_open" || !token.map) continue;
    const firstOfItem = tokens[index - 2]?.type === "list_item_open";
    const inCode = linesInCodeSpans(token.content);
    // Text after a closing `$$` shares its line with the equation, so that line starts no control.
    const equation = tokens[index - 2]?.type === "math_block" ? tokens[index - 2]!.map : null;
    if (equation && equation[1] > token.map[0]) inCode.add(0);
    for (let number = token.map[0]; number < token.map[1]; number++) {
      if (inCode.has(number - token.map[0])) continue;
      const line = lines[number] ?? "";
      if (seen.has(number)) continue;
      seen.add(number);
      const { end, id } = idOf(line);
      const base = { line: number + 1, ...(id ? { id } : {}) };
      if (firstOfItem && number === token.map[0]) {
        const prefix = sameLineBoxPrefix(line);
        if (prefix !== -1) {
          const state = line[prefix + 1];
          const afterBox = line[prefix + 3] === " " || line[prefix + 3] === "\t";
          if (line[prefix] === "[" && state !== undefined && " xX/!?-".includes(state)
            && line[prefix + 2] === "]" && afterBox) {
            const at = prefix + 1;
            controls.push({ ...base, kind: "mark", state: (state === "X" ? "x" : state) as Mark, span: [at, at + 1] });
            continue;
          }
          if (line[prefix] === "(" && state !== undefined && " x".includes(state)
            && line[prefix + 2] === ")" && afterBox) {
            const list = lists[lists.length - 1]!;
            list.group ??= groups++;
            const at = prefix + 1;
            controls.push({ ...base, kind: "choice", state: state as " " | "x", group: list.group, span: [at, at + 1] });
            continue;
          }
        }
      }
      // A field line is the list item's first line or a line of a plain paragraph.
      const field = (firstOfItem && number !== token.map[0]) ? null : FIELD_LINE.exec(line);
      if (field) {
        let at = field[0].length;
        if (/[ \t]/.test(line[at] ?? "") && at < end) at += 1; // the one separating space
        const valueEnd = Math.max(at, end);
        controls.push({ ...base, kind: "field", key: field[2]!, value: line.slice(at, valueEnd), span: [at, valueEnd] });
      }
    }
  }

  const entries = frontMatter?.entries ?? [];
  const entry = (key: string): FrontMatterEntry | undefined => entries.find(item => item.key === key);
  const chipProblems: string[] = [];
  if (frontMatter?.lineCount) {
    for (let number = 1; number < frontMatter.lineCount - 1; number++) {
      const line = lines[number] ?? "";
      const match = FRONT_KEY.exec(line);
      if (!match || match[1]!.endsWith(".options")) continue;
      const key = match[1]!;
      const options = entry(`${key}.options`)?.value;
      if (!Array.isArray(options) || !options.length) continue;
      const span = scalarSpan(line, match[3]);
      if (!span) { chipProblems.push(`The value of "${key}" is not a one-line scalar, so its chip is not interactive.`); continue; }
      controls.push({ line: number + 1, id: key, kind: "chip", key, value: unquote(line.slice(...span), line[span[0] - 1]), options, span });
    }
  }

  // Ids are unique or ignored for placement. A chip's key is its id, so chips share the
  // namespace with marks, choices and fields (#254).
  const counts = new Map<string, number>();
  for (const control of controls) if (control.id) counts.set(control.id, (counts.get(control.id) ?? 0) + 1);
  for (const [id, count] of counts) {
    if (count < 2) continue;
    problems.push(`The id "${id}" is used ${count} times; these items cannot be found again after an outside change.`);
    for (const control of controls) if (control.id === id) delete control.id;
  }

  let cycle: Mark[] = [" ", "x"];
  const declared = entry("marks")?.value;
  if (declared !== undefined) {
    const valid = Array.isArray(declared) && declared.includes(" ") && declared.length > 1
      && declared.every(mark => (MARKS as readonly string[]).includes(mark)) && new Set(declared).size === declared.length;
    if (valid) cycle = declared as Mark[];
    else problems.push(`"marks" must list distinct marks from ${MARKS.map(mark => `"${mark}"`).join(", ")} and include " "; the default cycle is used.`);
  }
  let version: number | null = null;
  const actionable = entry("actionable")?.value;
  if (typeof actionable === "string" && /^\d+$/.test(actionable)) {
    version = Number(actionable);
    if (version > SUPPORTED_VERSION) problems.push(`This document declares actionable: ${version}; this MDviewer supports version ${SUPPORTED_VERSION} and shows what it understands.`);
  }
  problems.push(...chipProblems);

  controls.sort((a, b) => a.line - b.line);
  return { controls, cycle, version, problems };
}

/** Where a comment starts in a value. `color: #fff` and `tags: #idea` are meant as values, though YAML drops them. */
const COMMENT = /^#(?=\s|$)|[ \t]#/;

/** The editable range of a front matter scalar: inside its quotes, or the plain text before a comment. */
function scalarSpan(line: string, rest: string | undefined): [number, number] | null {
  const valueStart = rest === undefined ? line.length : line.length - rest.length;
  if (rest === undefined || rest === "") return [valueStart, valueStart];
  const quote = rest[0];
  if (quote === '"' || quote === "'") {
    const body = quote === '"' ? /^"((?:[^"\\]|\\.)*)"(?:[ \t]+#.*)?[ \t]*$/ : /^'((?:[^']|'')*)'(?:[ \t]+#.*)?[ \t]*$/;
    const match = body.exec(rest);
    return match ? [valueStart + 1, valueStart + 1 + match[1]!.length] : null;
  }
  if (/^[[{|>&*!%@`]/.test(rest)) return null;
  const comment = rest.search(COMMENT);
  const plain = (comment === -1 ? rest : rest.slice(0, comment)).trimEnd();
  return [valueStart, valueStart + plain.length];
}

function unquote(raw: string, quote: string | undefined): string {
  if (quote === '"') return raw.replace(/\\(.)/g, (_, char: string) => ({ n: "\n", t: "\t" } as Record<string, string>)[char] ?? char);
  if (quote === "'") return raw.replace(/''/g, "'");
  return raw;
}

function quoteFor(value: string, quote: string | undefined): string {
  if (quote === '"') return value.replace(/["\\]/g, char => `\\${char}`);
  if (quote === "'") return value.replace(/'/g, "''");
  return value;
}

/** The next mark of the cycle, or null when the current mark is not in it (open the menu). */
export function nextMark(state: Mark, cycle: readonly Mark[]): Mark | null {
  const at = cycle.indexOf(state);
  return at === -1 ? null : cycle[(at + 1) % cycle.length]!;
}

/** The next chip option; a value outside the options moves to the first. */
export function nextOption(value: string, options: readonly string[]): string {
  const at = options.indexOf(value);
  return options[(at + 1) % options.length]!;
}

function replaceSpan(line: string, span: [number, number], text: string): string {
  return line.slice(0, span[0]) + text + line.slice(span[1]);
}

/**
 * The line patches for one gesture on one control. A choice may patch its whole group; every
 * other action patches one line. Throws for a value containing a line break.
 */
export function planChange(text: string, document: ActionableDocument, control: Control, action: ControlAction): LinePatch[] {
  const { lines } = splitLines(text);
  const patch = (target: Control, value: string): LinePatch => {
    const line = lines[target.line - 1] ?? "";
    return { line: target.line, ...(target.id ? { id: target.id } : {}), expect: line, replace: replaceSpan(line, target.span, value) };
  };
  if ((action.kind === "field" || action.kind === "chip") && /[\r\n]/.test(action.value)) {
    throw new Error("A value cannot contain a line break.");
  }
  if (control.kind === "mark" && action.kind === "mark") return action.to === control.state ? [] : [patch(control, action.to)];
  if (control.kind === "choice" && action.kind === "choice") {
    if (control.state === "x") return [patch(control, " ")];
    return [
      patch(control, "x"),
      ...document.controls.filter((item): item is Extract<Control, { kind: "choice" }> =>
        item.kind === "choice" && item.group === control.group && item !== control && item.state === "x")
        .map(item => patch(item, " ")),
    ].sort((a, b) => a.line - b.line);
  }
  if (control.kind === "field" && action.kind === "field") {
    if (action.value === control.value) return [];
    const line = lines[control.line - 1] ?? "";
    // An empty field gains exactly one space after `::`.
    const gap = control.span[0] === control.span[1] && line[control.span[0] - 1] === ":" && action.value ? " " : "";
    return [{ ...patch(control, gap + action.value) }];
  }
  if (control.kind === "chip" && action.kind === "chip") {
    if (action.value === control.value) return [];
    const line = lines[control.line - 1] ?? "";
    const quote = line[control.span[0] - 1];
    const quoted = quote === '"' || quote === "'" ? quote : undefined;
    // A plain scalar that would change meaning gets double quotes.
    const unsafe = !quoted && (/^[\s"'[\]{}#&*!|>%@`,?:-]|: |:$|\s#|\s$/.test(action.value) || action.value === "");
    const value = unsafe ? `"${quoteFor(action.value, '"')}"` : quoteFor(action.value, quoted);
    // An empty scalar (`key:` at the end of the line) needs the space that makes it a pair.
    const gap = !quoted && line[control.span[0] - 1] === ":" ? " " : "";
    // And one before a comment that followed the empty value.
    const after = line[control.span[1]] === "#" ? " " : "";
    return [patch(control, gap + value + after)];
  }
  throw new Error(`A ${action.kind} action does not apply to a ${control.kind}.`);
}

/**
 * Apply line patches to the text, changing nothing else: the byte order mark, every line
 * terminator and the final newline are kept. Throws when a line no longer equals `expect`.
 */
export function applyPatches(text: string, patches: readonly LinePatch[]): string {
  const { bom, lines, eols } = splitLines(text);
  for (const patch of patches) {
    if (/[\r\n]/.test(patch.replace)) throw new Error("A patch cannot add a line break.");
    if (lines[patch.line - 1] !== patch.expect) throw new Error(`Line ${patch.line} changed; the patch cannot be placed.`);
  }
  for (const patch of patches) lines[patch.line - 1] = patch.replace;
  return bom + lines.map((line, index) => line + eols[index]).join("");
}

/** The text of a control's editable span ("x", " ", a field value or a chip scalar). */
export function spanValue(control: Control): string {
  return control.kind === "mark" || control.kind === "choice" ? control.state
    : control.kind === "field" ? control.value : control.value;
}

/**
 * After an outside change, find the control a gesture was made on (contract "Placement"):
 * the same line if it still reads the same; the one control with the same id and kind; the one
 * line equal to the old line. Returns null when none, or more than one, matches.
 */
export function relocate(text: string, previous: Control, previousLine: string): { document: ActionableDocument; control: Control } | null {
  const document = parseActionable(text);
  const { lines } = splitLines(text);
  const same = document.controls.filter(control => control.kind === previous.kind);
  const atLine = same.find(control => control.line === previous.line && lines[control.line - 1] === previousLine);
  if (atLine) return { document, control: atLine };
  if (previous.id) {
    const byId = same.filter(control => control.id === previous.id);
    if (byId.length === 1) return { document, control: byId[0]! };
  }
  const byText = same.filter(control => lines[control.line - 1] === previousLine);
  return byText.length === 1 ? { document, control: byText[0]! } : null;
}

/**
 * The control of `now` that `line` of `shown` became, when the one text was edited into the other. Lines above and
 * below the edited part keep their controls, and with as many lines as before so does one that reads the same or is all
 * that was edited. Elsewhere in the edited
 * part a control is found by its id, or by its words if no other line had them; never one of two that read the same.
 */
export function carryControl(shown: string, now: string, line: number, kind: Control["kind"]): { document: ActionableDocument; control: Control } | null {
  const find = (document: ActionableDocument, at: number): Control | undefined => document.controls.find(control => control.line === at && control.kind === kind);
  const document = parseActionable(now);
  if (shown === now) {
    const control = find(document, line);
    return control ? { document, control } : null;
  }
  const seen = find(parseActionable(shown), line);
  if (!seen) return null;
  const [before, after] = [splitLines(shown).lines, splitLines(now).lines];
  let top = 0;
  while (top < line && before[top] === after[top]) top++;
  let bottom = 0;
  while (bottom <= before.length - line && bottom < after.length - top && before.at(-1 - bottom) === after.at(-1 - bottom)) bottom++;
  const alone = before.length === after.length && (before[line - 1] === after[line - 1] || (top === line - 1 && bottom === before.length - line));
  const at = top >= line || alone ? line : bottom > before.length - line ? line + after.length - before.length : 0;
  const same = (control: Control | undefined): boolean => !!control && spanValue(control) === spanValue(seen);
  if (at) {
    const control = find(document, at);
    return control && same(control) ? { document, control } : null;
  }
  const words = before[line - 1]!;
  if (!seen.id && before.filter(text => text === words).length > 1) return null;
  const found = relocate(now, seen, words);
  return found && same(found.control) && found.control.line > top && found.control.line <= after.length - bottom ? found : null;
}

/** The patches that undo `patches` once they have been applied. */
export function inversePatches(patches: readonly LinePatch[]): LinePatch[] {
  return patches.map(patch => ({ ...patch, expect: patch.replace, replace: patch.expect }));
}
