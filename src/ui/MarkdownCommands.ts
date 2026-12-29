/** Pure UTF-16 source transformations. No parser, DOM, persistence, or rendering. */
export type MarkdownCommand =
  | "bold" | "italic" | "inline-code" | "code-block" | "link"
  | "heading-1" | "heading-2" | "heading-3"
  | "unordered-list" | "ordered-list" | "task-list";

export interface MarkdownSelection {
  start: number;
  end: number;
  direction: "forward" | "backward" | "none";
}

export interface MarkdownEdit {
  start: number;
  end: number;
  text: string;
  selection: MarkdownSelection;
}

function edit(start: number, end: number, text: string, from: number, to: number,
  direction: MarkdownSelection["direction"]): MarkdownEdit {
  return { start, end, text, selection: { start: start + from, end: start + to, direction } };
}

function splitsSurrogate(source: string, offset: number): boolean {
  const before = source.charCodeAt(offset - 1);
  const after = source.charCodeAt(offset);
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
}

function markerRun(source: string, offset: number, step: -1 | 1, marker: string): number {
  let count = 0;
  while (source[offset] === marker) { count++; offset += step; }
  return count;
}

function escaped(source: string, offset: number): boolean {
  let slashes = 0;
  while (source[--offset] === "\\") slashes++;
  return slashes % 2 === 1;
}

function acceptsEmphasis(count: number, width: number): boolean {
  return count <= 3 && (width === 1 ? count % 2 === 1 : count >= 2);
}

function boundaryCharacter(source: string, offset: number): string {
  const point = source.codePointAt(offset) ?? 32;
  // Match the renderer's replacement of an unpaired surrogate at a boundary.
  return String.fromCodePoint(point >= 0xd800 && point <= 0xdfff ? 0xfffd : point);
}

/** CommonMark delimiter flanking, using complete code points and Markdown whitespace. */
function delimiterFlanking(source: string, start: number, end: number, symbol: string): { open: boolean; close: boolean } {
  const before = boundaryCharacter(source, start - (splitsSurrogate(source, start - 1) ? 2 : 1));
  const after = boundaryCharacter(source, end);
  const beforeSpace = /[\p{Zs}\t-\r]/u.test(before);
  const afterSpace = /[\p{Zs}\t-\r]/u.test(after);
  const beforePunctuation = /[\p{P}\p{S}]/u.test(before);
  const afterPunctuation = /[\p{P}\p{S}]/u.test(after);
  const left = !afterSpace && (!afterPunctuation || beforeSpace || beforePunctuation);
  const right = !beforeSpace && (!beforePunctuation || afterSpace || afterPunctuation);
  return {
    open: left && (symbol !== "_" || !right || beforePunctuation),
    close: right && (symbol !== "_" || !left || afterPunctuation),
  };
}

function activeClosingRun(source: string, end: number, symbol: string): number {
  const count = markerRun(source, end - 1, -1, symbol);
  return count && escaped(source, end - count) ? count - 1 : count;
}

/** Any possible closer makes an exterior-only toggle unsafe without a full parser. */
function hasEmphasisCloser(source: string, start: number, end: number, width: number, symbol?: string): boolean {
  const nested = !symbol && singleEmphasis(source, start, end, width === 1 ? 2 : 1);
  for (const match of source.slice(start, end).matchAll(/\*+|_+/g)) {
    if (symbol && match[0][0] !== symbol) continue;
    const from = start + match.index;
    const escapedFirst = escaped(source, from);
    const count = match[0].length - (escapedFirst ? 1 : 0);
    if (!count) continue;
    // Escaping only the first marker changes the remainder's flanking; even an
    // opposite-width remainder can consume part of a newly added outer closer.
    if (escapedFirst || count > 3 || acceptsEmphasis(count, width)) return true;
    if (nested && (from === start || from + count === end)) continue;
    const flanking = delimiterFlanking(source, from, from + count, match[0][0]!);
    // A one-sided opposite-width run can also consume an outer delimiter;
    // only both-flanking literals or the recognized nested boundaries are safe.
    if (flanking.open !== flanking.close) return true;
  }
  return false;
}

/** Recognize one simple span, including the shared *** run for nested bold/italic. */
function singleEmphasis(source: string, start: number, end: number, width: number): boolean {
  const symbol = source[start];
  if ((symbol !== "*" && symbol !== "_") || source[end - 1] !== symbol) return false;
  const opening = markerRun(source, start, 1, symbol);
  const closing = markerRun(source, end - 1, -1, symbol);
  const extraBefore = markerRun(source, start - 1, -1, symbol);
  const extraAfter = markerRun(source, end, 1, symbol);
  if (opening !== closing || extraBefore !== extraAfter || opening + extraBefore > 3 ||
    !acceptsEmphasis(opening, width) || !acceptsEmphasis(opening + extraBefore, width) ||
    start + opening >= end - closing ||
    escaped(source, start - extraBefore) || escaped(source, end - closing) ||
    !delimiterFlanking(source, start - extraBefore, start + opening, symbol).open ||
    !delimiterFlanking(source, end - closing, end + extraAfter, symbol).close) return false;
  const content = source.slice(start + opening, end - closing);
  return content.trim() === content &&
    !hasEmphasisCloser(source, start + opening, end - closing, width, symbol);
}

function canWrapEmphasis(source: string, start: number, end: number, width: number): boolean {
  // An active marker at either selected edge must be one complete opposite style.
  // Otherwise new markers can leave literal edge characters outside the style.
  for (const symbol of ["*", "_"]) {
    if ((markerRun(source, start, 1, symbol) || activeClosingRun(source, end, symbol)) &&
      !singleEmphasis(source, start, end, width === 1 ? 2 : 1)) return false;
  }
  const before = markerRun(source, start - 1, -1, "*");
  const after = markerRun(source, end, 1, "*");
  const opening = markerRun(source, start, 1, "*");
  const closing = activeClosingRun(source, end, "*");
  // Include adjacent runs when the new * markers merge with existing markup.
  const total = before + width + opening;
  return total <= 3 && total === after + width + closing && start + opening < end - closing &&
    delimiterFlanking(source, start - before, start + opening, "*").open &&
    delimiterFlanking(source, end - closing, end + after, "*").close;
}

/** The `:::` boxes of other tools, which end a table as the app's own do. */
const OTHER_BOX = /^[ \t]*:{3,}[ \t]*[a-z{]/i;
/** What a line opens with before its text: quotes, list markers, boxes, footnote labels, alert kinds, then a heading's hashes. */
const LINE_PREFIX = /^(?:[ \t]*(?:>|(?:[-+*]|\d{1,9}[.)])(?:[ \t]+|$)(?:(?:\[[ xX/!?-]\]|\([ x]\))[ \t]+)?|\[\^[^\]\s]+\]:|\[!\w+\][-+]?(?:[ \t]+|$)))*[ \t]*(?:#{1,6}(?:[ \t]+|$))?/;
/** A rule, a heading's underline, a callout's first line or a contents marker: no text to style. */
const NO_TEXT = /^(?:=+|-+|([-*_])(?:[ \t]*\1){2,}|:{3,}.*|(?:!!!|\?\?\?\+?)(?:[ \t]+[a-z-]+)+(?:[ \t]+"[^"]*")?|\[\[toc\]\])$/i;
/** Markers inside a code or math block are literal, and on its fence they end the block. */
const BLOCK_FENCE = /^(?:`{3,}[^`]*|~{3,}.*|\$\$.*|\\[[\]])$/;
const TABLE_DELIMITER = /^\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?$/;
/** What ends a table without a blank line, besides a quote: a list, heading, rule, code, math or callout. */
const TABLE_END = /^[ \t]*(?:(?:[-+*]|\d{1,9}[.)]|#{1,6})(?:[ \t]|$)|([-*_])(?:[ \t]*\1){2,}[ \t]*$|`{3,}[^`]*$|~{3}|\$\$|\\\[(?:[ \t]|$)|:{3,}[ \t]*(?:(?:note|tip|warning|danger)\b|$))/;

/** Start offsets of table rows. Only a delimiter row makes a table, so any other pipe is text. */
function tableRows(source: string): Set<number> {
  const rows = new Set<number>();
  let offset = 0;
  let above = -1;
  let inside = false;
  let quotes = 0; // how deep in quotes the table stands
  for (const line of source.split("\n")) {
    const text = line.replace(LINE_PREFIX, "").trim();
    const marks = /^(?:[ \t]*>)*/.exec(line)![0];
    const depth = marks.split(">").length;
    if (!text || (inside && (depth !== quotes || TABLE_END.test(line.slice(marks.length).trimEnd()) || OTHER_BOX.test(line.slice(marks.length))))) { inside = false; above = -1; }
    if (text) {
      if (!inside && above >= 0 && line.includes("|") && TABLE_DELIMITER.test(text)) { inside = true; quotes = depth; rows.add(above); }
      if (inside) rows.add(offset);
      above = offset;
    }
    offset += line.length + 1;
  }
  return rows;
}

interface EmphasisTargets { cells: boolean; spans: Array<{ from: number; to: number }> }

/** The stretches of text a selection styles, line by line and cell by cell; null when it holds a fence. */
function emphasisTargets(source: string, start: number, end: number): EmphasisTargets | null {
  const targets: EmphasisTargets = { cells: false, spans: [] };
  let rows: Set<number> | undefined;
  for (let line = source.lastIndexOf("\n", start - 1) + 1, next; line < end; line = next + 1) {
    const newline = source.indexOf("\n", line);
    next = newline < 0 ? source.length : newline;
    const prefix = LINE_PREFIX.exec(source.slice(line, next))?.[0] ?? "";
    const body = line + prefix.length;
    let text = source.slice(body, next).trimEnd();
    if (BLOCK_FENCE.test(text)) return null;
    if (NO_TEXT.test(text)) continue;
    if (prefix.includes("#")) {
      // A heading's {#id} and closing hashes are not its text either.
      const attributes = text.endsWith("}") ? text.lastIndexOf("{") : -1;
      if (attributes > 0 && /[ \t]/.test(text[attributes - 1]!)) text = text.slice(0, attributes).trimEnd();
      const closing = markerRun(text, text.length - 1, -1, "#");
      if (closing && /[ \t]/.test(text[text.length - closing - 1] ?? "")) text = text.slice(0, -closing).trimEnd();
    }
    let from = Math.max(start, body);
    // Keep the whitespace after the text: single-line toggles look at the exact selected edges.
    const to = Math.min(end, prefix.includes("#") ? body + text.length : next);
    if (from >= to) continue;
    if (source.slice(from, to).includes("|") && (rows ??= tableRows(source)).has(line)) {
      if (TABLE_DELIMITER.test(text)) continue;
      targets.cells = true;
      for (let index = from; index < to; index++) {
        if (source[index] !== "|" || escaped(source, index)) continue;
        targets.spans.push({ from, to: index });
        from = index + 1;
      }
    }
    targets.spans.push({ from, to });
  }
  return targets;
}

function emphasis(source: string, selection: MarkdownSelection, marker: string): MarkdownEdit | null {
  let { start, end } = selection;
  const { direction } = selection;
  let body = source.slice(start, end);
  const width = marker.length;
  const targets = body ? emphasisTargets(source, start, end) : { cells: false, spans: [] };
  if (!targets) return null;
  if (targets.cells || body.includes("\n")) {
    const parts = targets.spans.flatMap((span) => {
      const text = source.slice(span.from, span.to);
      if (!text.trim()) return [];
      const from = span.from + text.length - text.trimStart().length;
      const to = span.to - text.length + text.trimEnd().length;
      return [{ from, to, wrapped: singleEmphasis(source, from, to, width) }];
    });
    if (parts.some(({ from, to, wrapped }) => !wrapped &&
      (escaped(source, from) || escaped(source, to) || hasEmphasisCloser(source, from, to, width) ||
        !canWrapEmphasis(source, from, to, width)))) return null;
    const remove = parts.every(({ wrapped }) => wrapped);
    let offset = start;
    let text = "";
    for (const { from, to, wrapped } of parts) {
      const content = source.slice(from, to);
      text += source.slice(offset, from) +
        (remove ? content.slice(width, -width) : wrapped ? content : `${marker}${content}${marker}`);
      offset = to;
    }
    text += source.slice(offset, end);
    return edit(start, end, text, 0, text.length, direction);
  }
  if (body) {
    const target = targets.spans[0];
    if (!target) return edit(start, end, body, 0, body.length, direction);
    start = target.from;
    end = target.to;
    body = source.slice(start, end);
  }
  // Selecting the contents or the complete markup both toggle the same command.
  for (const symbol of ["*", "_"]) {
    const before = markerRun(source, start - 1, -1, symbol);
    const after = markerRun(source, end, 1, symbol);
    if (!before && !after) continue;
    if (before >= width && after >= width && singleEmphasis(source, start - width, end + width, width)) {
      return edit(start - width, end + width, body, 0, body.length, direction);
    }
    // Adding italic inside a single bold span (or vice versa) remains useful.
    // Escaped, unmatched, and multiple-span boundaries are left untouched.
    if (!singleEmphasis(source, start - before, end + after, width === 1 ? 2 : 1)) return null;
  }
  if (singleEmphasis(source, start, end, width)) {
    const unwrapped = body.slice(width, -width);
    return edit(start, end, unwrapped, 0, unwrapped.length, direction);
  }
  if (!body && escaped(source, start)) return null;
  if (!body) return edit(start, end, `${marker}text${marker}`, width, width + 4, "forward");
  const parts = /^(\s*)(.*?)(\s*)$/.exec(body);
  if (!parts?.[2]) return edit(start, end, body, 0, body.length, direction);
  const leading = parts[1] ?? "";
  const trailing = parts[3] ?? "";
  const from = start + leading.length;
  const to = end - trailing.length;
  const remove = singleEmphasis(source, from, to, width);
  // A trailing odd backslash would escape the new closer, including before whitespace.
  if (!remove && (escaped(source, from) || escaped(source, to) || hasEmphasisCloser(source, from, to, width) ||
    !canWrapEmphasis(source, from, to, width))) return null;
  const content = remove ? parts[2].slice(width, -width) : parts[2];
  const prefix = leading + (remove ? "" : marker);
  const text = `${prefix}${content}${remove ? "" : marker}${trailing}`;
  return edit(start, end, text, prefix.length, prefix.length + content.length, direction);
}

function singleCodeSpan(source: string, start: number, end: number): { start: number; end: number } | null {
  if (source[start] !== "`" || source[end - 1] !== "`" || source[start - 1] === "`" ||
    source[end] === "`" || escaped(source, start)) return null;
  const width = markerRun(source, start, 1, "`");
  if (width !== markerRun(source, end - 1, -1, "`") || start + width >= end - width) return null;
  let from = start + width;
  let to = end - width;
  const content = source.slice(from, to);
  // Backslashes do not escape a closing backtick run inside a code span.
  for (const match of content.matchAll(/`+/g)) if (match[0].length === width) return null;
  if (content.startsWith(" ") && content.endsWith(" ") && content.trim()) { from++; to--; }
  return { start: from, end: to };
}

function inlineCode(source: string, selection: MarkdownSelection): MarkdownEdit | null {
  const { start, end, direction } = selection;
  const body = source.slice(start, end);
  if (body.includes("\n")) return null;
  const before = markerRun(source, start - 1, -1, "`");
  const after = markerRun(source, end, 1, "`");
  if (before || after) {
    if (before > 0 && before === after && singleCodeSpan(source, start - before, end + after)) {
      return edit(start - before, end + after, body, 0, body.length, direction);
    }
    return null;
  }
  const paddedBefore = markerRun(source, start - 2, -1, "`");
  const paddedAfter = markerRun(source, end + 1, 1, "`");
  if (source[start - 1] === " " && source[end] === " " && paddedBefore > 0 && paddedBefore === paddedAfter) {
    const span = singleCodeSpan(source, start - paddedBefore - 1, end + paddedAfter + 1);
    if (span?.start === start && span.end === end) {
      return edit(start - paddedBefore - 1, end + paddedAfter + 1, body, 0, body.length, direction);
    }
    return null;
  }
  const full = singleCodeSpan(source, start, end);
  if (full) {
    const content = source.slice(full.start, full.end);
    return edit(start, end, content, 0, content.length, direction);
  }
  if (escaped(source, start)) return null;
  const content = body || "code";
  const longest = longestBackticks(content);
  const marker = "`".repeat(longest + 1);
  const pad = content.startsWith("`") || content.endsWith("`") ||
    (content.startsWith(" ") && content.endsWith(" ") && !!content.trim()) ? " " : "";
  const prefix = marker + pad;
  return edit(start, end, `${prefix}${content}${pad}${marker}`, prefix.length,
    prefix.length + content.length, body ? direction : "forward");
}

function lineRange(source: string, selection: MarkdownSelection): { start: number; end: number } {
  const start = selection.start === 0 ? 0 : source.lastIndexOf("\n", selection.start - 1) + 1;
  const last = selection.end > selection.start && source[selection.end - 1] === "\n"
    ? selection.end - 1 : selection.end;
  const nextBreak = source.indexOf("\n", last);
  return { start, end: nextBreak < 0 ? source.length : nextBreak };
}

function longestBackticks(text: string): number {
  let longest = 0;
  for (const match of text.matchAll(/`+/g)) longest = Math.max(longest, match[0].length);
  return longest;
}

function codeBlock(source: string, selection: MarkdownSelection): MarkdownEdit {
  let { start, end } = lineRange(source, selection);
  let body = source.slice(start, end);
  const unwrap = (text: string): string | undefined => {
    const lines = text.split("\n");
    const opening = /^(`{3,}|~{3,})[^\r\n]*\r?$/.exec(lines[0] ?? "");
    const closing = /^(`{3,}|~{3,})[ \t]*\r?$/.exec(lines.at(-1) ?? "");
    if (lines.length < 2 || !opening?.[1] || !closing?.[1] ||
      opening[1][0] !== closing[1][0] || closing[1].length < opening[1].length) return undefined;
    // A selection spanning multiple complete blocks is not one surrounding block.
    for (const line of lines.slice(1, -1)) {
      const middle = /^(`{3,}|~{3,})[ \t]*\r?$/.exec(line)?.[1];
      if (middle && middle[0] === opening[1][0] && middle.length >= opening[1].length) return undefined;
    }
    return lines.slice(1, -1).join("\n");
  };
  let unwrapped = unwrap(body);
  // A just-inserted block selects its body, so the next activation removes its fences.
  if (unwrapped === undefined && start > 0 && end < source.length) {
    const outerStart = start < 2 ? 0 : source.lastIndexOf("\n", start - 2) + 1;
    const nextBreak = source.indexOf("\n", end + 1);
    const outerEnd = nextBreak < 0 ? source.length : nextBreak;
    unwrapped = unwrap(source.slice(outerStart, outerEnd));
    if (unwrapped !== undefined) { start = outerStart; end = outerEnd; }
  }
  if (unwrapped !== undefined) return edit(start, end, unwrapped, 0, unwrapped.length, selection.direction);
  body = source.slice(start, end);
  const longest = Math.max(2, longestBackticks(body));
  const fence = "`".repeat(longest + 1);
  const newline = body.includes("\r\n") ? "\r\n" : "\n";
  const prefix = fence + newline;
  return edit(start, end, `${prefix}${body}${newline}${fence}`, prefix.length,
    prefix.length + body.length, selection.direction);
}

/** A non-nested label and an unquoted destination; balance parentheses before deleting anything. */
function singleLink(source: string, start: number): { labelStart: number; labelEnd: number; end: number } | null {
  if (source[start] !== "[" || escaped(source, start) ||
    (source[start - 1] === "!" && !escaped(source, start - 1))) return null;
  let index = start + 1;
  while (index < source.length) {
    const character = source[index];
    if (character === "\n" || character === "\r" || character === "[") return null;
    if (character === "\\") {
      if (!source[index + 1] || /[\r\n]/.test(source[index + 1]!)) return null;
      index += 2;
      continue;
    }
    if (character === "]") break;
    index++;
  }
  const labelEnd = index;
  if (source[index] !== "]" || source[index + 1] !== "(") return null;
  index += 2;
  let depth = 1;
  while (index < source.length) {
    const character = source[index] ?? "";
    if (/[\s<>]/.test(character)) return null;
    if (character === "\\") {
      if (!source[index + 1] || /\s/.test(source[index + 1]!)) return null;
      index += 2;
      continue;
    }
    if (character === "(") depth++;
    if (character === ")" && --depth === 0) return { labelStart: start + 1, labelEnd, end: index + 1 };
    index++;
  }
  return null;
}

function link(source: string, selection: MarkdownSelection): MarkdownEdit | null {
  const { start, end, direction } = selection;
  const body = source.slice(start, end);
  if (body.includes("\n")) return null;
  const complete = singleLink(source, start);
  if (complete?.end === end) {
    const label = source.slice(complete.labelStart, complete.labelEnd);
    return edit(start, end, label, 0, label.length, direction);
  }
  const surrounding = singleLink(source, start - 1);
  if (surrounding?.labelStart === start && surrounding.labelEnd === end) {
    return edit(start - 1, surrounding.end, body, 0, body.length, direction);
  }
  if (body.includes("[") || body.includes("]") || source[start - 1] === "[" || source[end] === "]" ||
    escaped(source, start) || escaped(source, end) ||
    (source[start - 1] === "!" && !escaped(source, start - 1))) return null;
  const label = body || "text";
  const text = `[${label}](url)`;
  return body ? edit(start, end, text, label.length + 3, label.length + 6, "forward")
    : edit(start, end, text, 1, 5, "forward");
}

/** Width of leading text in columns: a tab reaches the next multiple of four. */
function columns(text: string, from = 0): number {
  let column = from;
  for (const character of text) column += character === "\t" ? 4 - column % 4 : 1;
  return column;
}

interface OpenItem {
  listed: boolean;  // it already was a list item, so its content starts at `inside`
  inside: number;   // the column where its content starts now
  moved: number;    // and after the command
  count: number;    // numbered items directly inside it
  shift?: number;   // columns its lines gain when it only now becomes an item
  spaced?: boolean; // some line in it was moved, so tabs move too
  tabbed?: boolean; // some line in it stayed at its tab
}

/** Where an item's content starts: after its marker and up to four spaces. */
function contentColumn(line: string, column: number): number {
  const marker = /^(?:[-+*]|\d+[.)])/.exec(line)?.[0] ?? "";
  const gap = /^[ \t]+/.exec(line.slice(marker.length))?.[0] ?? "";
  const text = column + marker.length;
  const inside = columns(gap, text);
  return inside - text > 4 || !line.slice(marker.length).trim() ? text + 1 : inside;
}

/** For each line, whether it belongs to a fenced block inside a list item: a `- ` there is code, not an item. */
function fencedInItem(source: string): boolean[] {
  const open: number[] = []; // where the content of the items around the line starts
  let fence: { run: string; column: number } | null = null;
  return source.split("\n").map((line) => {
    let body = line.trimStart();
    let column = columns(line.slice(0, line.length - body.length));
    // A line left of the item's content ends the item, and its code with it.
    if (fence && (!body || column >= fence.column)) {
      const inItem = fence.column > 0;
      const closing = column - fence.column < 4 ? /^(`+|~+)\s*$/.exec(body)?.[1] : undefined;
      if (closing?.startsWith(fence.run)) fence = null;
      return inItem;
    }
    fence = null;
    if (!body) return false;
    while (open.length && column < open.at(-1)!) open.pop();
    const nested = () => column - (open.at(-1) ?? 0) < 4;
    let item = false;
    while (nested()) {
      const marker = /^(?:[-+*]|\d+[.)])(?:[ \t]+|$)/.exec(body)?.[0];
      if (!marker) break;
      open.push(contentColumn(body, column));
      column = columns(marker, column);
      body = body.slice(marker.length);
      item = true;
    }
    const run = nested() ? /^(?:(`{3,})[^`]*|(~{3,}).*)$/.exec(body) : null;
    if (run) fence = { run: (run[1] ?? run[2])!, column: open.at(-1) ?? 0 };
    return !!run && !item && open.length > 0;
  });
}

/** Move a nested line with its item's content, unless a tab already reaches the new column. */
function nestedIndent(indent: string, parent: OpenItem | undefined, marker: boolean): string {
  if (!parent) return indent;
  const { inside, moved } = parent;
  const column = columns(indent);
  if (!parent.listed) return indent + " ".repeat(parent.shift ??= Math.max(0, moved - column));
  if (!parent.spaced && indent.slice(0, inside).includes("\t") && column >= moved &&
    !(marker && column - moved > 3)) { parent.tabbed = true; return indent; }
  parent.spaced = true;
  // Replace only what reaches the content: a tab after it can be code (Go, a Makefile).
  let at = 0;
  let reached = 0;
  while (reached < inside) reached = columns(indent[at++]!, reached);
  const text = " ".repeat(moved + reached - inside) + indent.slice(at);
  // But a tab can jump a nested marker to four columns, where it would turn into code.
  return marker && column - inside < 4 && columns(text) - moved > 3 ? " ".repeat(moved + column - inside) : text;
}

/** The same for a line of nothing but space inside code: the space right of the item's content is code too. */
function blankIndent(indent: string, parent: OpenItem | undefined): string {
  // Where the fence stayed at its tab, the lines of its code stay too.
  if (!parent || !indent || (parent.tabbed && !parent.spaced)) return indent;
  const column = columns(indent);
  if (!parent.listed || column > parent.inside) return nestedIndent(indent, parent, false);
  return column > parent.moved ? " ".repeat(parent.moved) : indent;
}

function lines(source: string, selection: MarkdownSelection, command: MarkdownCommand): MarkdownEdit {
  const { start, end } = lineRange(source, selection);
  const original = source.slice(start, end).split("\n");
  const heading = command.startsWith("heading-") ? "#".repeat(Number(command.at(-1))) + " " : null;
  // Code in an item stays as written, unless nothing but code is selected: then that is what to format.
  const fenced = heading ? [] : fencedInItem(source);
  const first = heading ? 0 : source.slice(0, start).split("\n").length - 1;
  if (original.every((_, index) => fenced[first + index])) fenced.length = 0;
  // The items the current line sits in, outermost first. Headings have no levels.
  const open: OpenItem[] = [];
  const parentAt = (column: number): OpenItem | undefined => {
    while (open.length && column < open.at(-1)!.inside) open.pop();
    return open.at(-1);
  };
  const parsed = original.map((line, index) => {
    const code = fenced[first + index];
    const indent = /^[ \t]*/.exec(line)?.[0] ?? "";
    const body = line.slice(indent.length);
    const prefix = heading ? /^(#{1,6})[ \t]+/.exec(body)?.[0] ?? ""
      : code ? "" : /^(?:[-+*]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/.exec(body)?.[0] ?? "";
    const content = body.slice(prefix.length);
    const matches = heading ? prefix.trim() === heading.trim()
      : command === "task-list" ? /\[[ xX]\]/.test(prefix)
        : command === "ordered-list" ? /^\d+[.)]/.test(prefix) && !/\[[ xX]\]/.test(prefix)
          : /^[-+*]/.test(prefix) && !/\[[ xX]\]/.test(prefix);
    const blank = !body.trim();
    const column = columns(indent);
    const parent = heading ? undefined : !blank ? parentAt(column) : code ? open.at(-1) : undefined;
    // An item's further paragraphs and code belong to it; they are not items themselves.
    const inner = code || !!parent?.listed && !prefix;
    const item: OpenItem = { listed: !!prefix, inside: prefix ? contentColumn(body, column) : column + 2, moved: 0, count: 0 };
    if (!heading && !blank && !inner) open.push(item);
    return { indent, prefix, content, matches, blank, parent, inner, item };
  });
  const active = parsed.filter((line) => !line.blank && !line.inner);
  const remove = active.length > 0 && active.every((line) => line.matches);
  let number = 0;
  let caret = selection.start - start;
  const text = parsed.map((line) => {
    if (line.blank && parsed.length > 1) return (remove ? line.indent : blankIndent(line.indent, line.parent)) + line.content;
    const indent = remove ? line.indent : nestedIndent(line.indent, line.parent, !!line.prefix);
    if (line.inner) return indent + line.content;
    const count = line.parent ? ++line.parent.count : ++number;
    const prefix = remove ? "" : heading ?? (command === "ordered-list" ? `${count}. `
      : command === "task-list" ? `- [${/\[[xX]\]/.test(line.prefix) ? "x" : " "}] ` : "- ");
    line.item.moved = columns(indent) + (command === "ordered-list" ? prefix.length : 2);
    if (selection.start === selection.end) {
      caret = line.indent.length + prefix.length + Math.max(0, caret - line.indent.length - line.prefix.length);
    }
    return indent + prefix + line.content;
  }).join("\n");
  // Lines nested below the selection move too, or a wider marker would leave them outside their item.
  let tail = "";
  let last = end;
  if (!heading && !remove) {
    let pending = "";
    for (let at = end, index = first + original.length; at < source.length; index++) {
      const newline = source.indexOf("\n", at + 1);
      const next = newline < 0 ? source.length : newline;
      const line = source.slice(at + 1, next);
      const indent = /^[ \t]*/.exec(line)?.[0] ?? "";
      const body = line.slice(indent.length);
      const column = columns(indent);
      const parent = body.trim() ? parentAt(column) : undefined;
      if (body.trim() && !parent) break;
      const marker = !fenced[index] && /^(?:[-+*]|\d+[.)])[ \t]/.test(body);
      const moved = body.trim() ? nestedIndent(indent, parent, marker) : blankIndent(indent, fenced[index] ? open.at(-1) : undefined);
      if (marker) {
        const inside = contentColumn(body, column);
        open.push({ listed: true, inside, moved: columns(moved) + inside - column, count: 0 });
      }
      pending += `\n${moved}${body}`;
      if (moved !== indent) { tail += pending; pending = ""; last = next; }
      at = next;
    }
  }
  const collapsed = selection.start === selection.end;
  return edit(start, last, text + tail, collapsed ? Math.min(caret, text.length) : 0,
    collapsed ? Math.min(caret, text.length) : text.length, selection.direction);
}

/** Indent or outdent the selected lines by one step; null when no line can move. */
export function indentLines(source: string, selection: MarkdownSelection, outdent: boolean): MarkdownEdit | null {
  const { start, end } = lineRange(source, selection);
  const original = source.slice(start, end).split("\n");
  // One step for the whole selection keeps deeper lines deeper, whatever width the list uses.
  const width = original.reduce((least, line) =>
    line.trim() ? Math.min(least, columns(/^[ \t]*/.exec(line)![0]) || least) : least, 4);
  const step = new RegExp(`^(?: {0,3}\\t| {1,${width}})`);
  const text = original.map((line) => !line.trim() ? line : outdent ? line.replace(step, "") : `\t${line}`).join("\n");
  if (text === source.slice(start, end)) return null;
  // Keep a selected final line break: without it a second Tab could find a selection inside one line.
  return edit(start, end, text, 0, text.length + Math.max(0, selection.end - end), selection.direction);
}

/** Refuse invalid offsets, unsupported multiline commands, and ambiguous inline toggle boundaries. */
export function markdownCommand(source: string, selection: MarkdownSelection, command: MarkdownCommand): MarkdownEdit | null {
  const { start, end } = selection;
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start ||
    end > source.length || splitsSurrogate(source, start) || splitsSurrogate(source, end)) return null;
  switch (command) {
    case "bold": return emphasis(source, selection, "**");
    case "italic": return emphasis(source, selection, "*");
    case "inline-code": return inlineCode(source, selection);
    case "code-block": return codeBlock(source, selection);
    case "link": return link(source, selection);
    default: return lines(source, selection, command);
  }
}
