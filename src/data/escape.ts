import { opensBox } from "../render/callouts";
import MarkdownIt from "markdown-it";
import { delimiter } from "../render/mathBlock";
import { texBlockAt, texMayOpen, texSpanEnd } from "../render/texBrackets";

/** The renderer's own reading of a link's target, without its plugins. */
const LINKS = new MarkdownIt();

/** `\(x\)` and `\[a = b\]` are formulas to the renderer: a bracket that could open one is written as an entity. */
const plainBrackets = (escaped: string): string =>
  escaped.replace(/\\([^])/g, (pair, c: string, at: number) => (c === "(" || c === "[") && texMayOpen(escaped, at) ? `&#${c.charCodeAt(0)};` : pair);

/** Escape all ASCII punctuation, before plugins can interpret it as Markdown or HTML. */
export function escapeText(text: string): string {
  return plainBrackets(escaped(text));
}

function escaped(text: string): string {
  return Array.from(text, c => {
    if (c === "<") return "&lt;";
    if (c === "&") return "&amp;";
    if (/[!-/:-@[-`{-~]/.test(c)) return `\\${c}`;
    if (c === "\t") return "&#9;";
    return c;
  }).join("")
    // Spaces at a line's edge or in a run would be trimmed, collapsed or read as an indented
    // code block; keep them as entities. A single inner space stays a space, so the derived
    // Markdown stays readable when copied.
    .replace(/^ +| +$| {2,}/gm, run => "&#32;".repeat(run.length));
}

export function cellText(text: string): string {
  return plainBrackets(escaped(text).replace(/\r\n|\r|\n/g, "<br>"));
}

export function fence(text: string, language = ""): string {
  let longest = 2;
  for (const run of text.matchAll(/`+/g)) longest = Math.max(longest, run[0].length);
  const marker = "`".repeat(longest + 1);
  return `${marker}${language}\n${text}\n${marker}`;
}

/** A leading tab as the spaces it stands for: a quoted line moves right, which would change them. */
const spacedStart = (line: string): string => line.replace(/^(?:[ \t>*+-]|\d{1,9}[.)](?=[ \t]))+/, start => {
  let out = "";
  for (const c of start) out += c === "\t" ? " ".repeat(4 - out.length % 4) : c;
  return out;
});

/** What a line has after the marks of its containers (0 for a quote, else a list item's indent), and how many of them it is in. */
function inContainers(line: string, boxes: readonly number[]): { rest: string; depth: number } {
  let rest = line;
  let depth = 0;
  for (; depth < boxes.length; depth++) {
    const width = boxes[depth]!;
    const quote = QUOTE.exec(rest);
    if (width ? rest.trim() && rest.search(/[^ ]/) < width : !quote) break;
    rest = rest.slice(width || quote![0].length);
  }
  return { rest, depth };
}

/** A thematic break, or a rule of dashes that starts no list item. */
const RULE = /^ {0,3}([-*_])(?: *\1){2,} *$/;
const QUOTE = /^ {0,3}> ?/;
const CALLOUT = { test: opensBox };
/** `[label]: target`, after any quote and list markers. */
const DEFINITION = /^((?:[ \t>*+-]|\d{1,9}[.)](?=[ \t]))*)\[([^[\]]+)\]:\s*(\S*)/gm;
/** The definitions a block starts with, each on its line with an optional title: only what the renderer surely takes for one. */
const DEFINITIONS = /^(?:(?:[ \t>*+-]|\d{1,9}[.)](?=[ \t]))*\[(?!\^|\s*\])[^[\]]+\]:\s*(?:<https?:[^<>\n\\]*>|(?:https?:|mailto:|\.{0,2}\/|#)(?:[^\s()\\]|\([^\s()\\]*\))*|[^\s()\\<&{:]+)(?:\s+(?:"[^"\n\\]*"|'[^'\n\\]*'|\([^()\n\\]*\)))?[ \t]*(?:\n|$))+/;
/** A label as the renderer compares it: a wrapped `[Build\nStatus]` is `[build status]:`. */
const labelKey = (label: string): string => label.trim().replace(/\s+/g, " ").toLowerCase();
/** A web address, a path or a file name, unlike the `timeout` of `[ERROR]: timeout`. */
const LINK_TARGET = /^<?(?:[a-z][\w+.-]*:\/\/|mailto:|\.{0,2}\/|#|[^\s:]+\/|[^\s:]*\.[a-z]\w*(?:[#?]\S*)?>?$)/i;

/**
 * Prose read as Markdown, as lines, with what Markdown would take out of the text escaped: `<words>` and
 * entities (HTML), `{name}` (attributes) and `[label]: text` that defines no link. Code and maths are
 * literal already, so they stay as written; a small block scanner finds the fenced and indented code,
 * inside quotes and list items too.
 */
export function proseLines(text: string): string[] {
  const lines = text.split(/\r\n|\r|\n/);
  const linked = new Set(Array.from(text.matchAll(/\]\[([^[\]]+)\]/g), m => labelKey(m[1]!))); // [words][label]
  const named = new Set(Array.from(text.matchAll(/\[([^[\]]+)\](?![:(])/g), m => labelKey(m[1]!))); // and [label] alone
  const used = new Set(Array.from(text.matchAll(/(?<=[^\s>])\[(\^[^\s[\]]+)\]|\[(\^[^\s[\]]+)\](?!:)/g), m => m[1] ?? m[2]!));
  let boxes: number[] = []; // open containers: 0 for a quote, else a list item's indent
  let literal: ((line: string, at: number) => boolean) | undefined; // finds the end of the open fence or maths block
  let paragraph: number[] = [];
  const equations = new Map<number, string>(); // what stands before the text that follows a closing `$$`
  const afterMaths = (at: number, text: string): void => {
    if (!text.trim()) return;
    equations.set(at, lines[at]!.slice(0, -text.length));
    lines[at] = text;
    paragraph.push(at);
  };
  const flush = (): void => {
    const rule = paragraph.findIndex((at, i) => i > 0 && /^[\s>|:-]*$/.test(lines[at]!) && /-/.test(lines[at]!) && /[|:]/.test(lines[at]!));
    const table = rule < 0 ? paragraph.length : rule - 1;
    // Markdown shows a definition nowhere. Escaping one would end its block's definitions, so they are kept
    // where any is a link's and the text uses one; `[ERROR]: timeout` and `[FILE]: config.yaml` are not.
    const block = paragraph.map(at => lines[at]!).join("\n");
    const defined = Array.from(block.matchAll(DEFINITION), m => ({ label: labelKey(m[2]!), link: LINK_TARGET.test(m[3]!) }));
    const links = defined.some(d => linked.has(d.label)) || (defined.some(d => d.link) && defined.some(d => named.has(d.label)));
    for (const at of paragraph) lines[at] = lines[at]!.replace(DEFINITION, (all, before: string, label: string) =>
      (label.startsWith("^") ? used.has(label) : links) ? all : `${before}\\${all.slice(before.length)}`);
    const source = paragraph.slice(0, table).map(at => lines[at]!).join("\n");
    const kept = DEFINITIONS.exec(source)?.[0] ?? ""; // an escape in an address would end the block's definitions
    const prose = (kept + escapeProse(source.slice(kept.length), paragraph[0] === 0 && !kept)).split("\n");
    // A table cell is read on its own: a backtick in one cannot pair with one in the next.
    paragraph.forEach((at, i) => { lines[at] = i < table ? prose[i]! : lines[at]!.split(/(?<!\\)\|/).map(cell => escapeProse(cell)).join("|"); });
    // A comment line ended its block; now that it is text, a blank line keeps the definitions after it working.
    if (links) paragraph.forEach((at, i) => { if (i && /-->\s*$/.test(lines[at - 1]!) && lines[at]!.search(DEFINITION) === 0) lines[at] = `\n${lines[at]!}`; });
    paragraph = [];
  };
  for (const [index, line] of lines.entries()) {
    const spaced = spacedStart(line);
    const { rest: within, depth } = inContainers(spaced, boxes);
    let rest = within;
    if (literal) {
      if (depth === boxes.length) { if (depth) lines[index] = spaced; if (literal(rest, index)) literal = undefined; continue; }
      literal = undefined; // its quote or list item ended
    }
    lines[index] = spaced;
    if (!rest.trim()) { flush(); boxes.length = depth; continue; }
    const fresh: number[] = [];
    while (fresh.length < 100) { // the renderer nests no deeper
      const quote = QUOTE.exec(rest);
      const item = /^( {0,3}(?:[-+*]|(\d{1,9})[.)]))( +|$)/.exec(rest);
      // An item interrupts a paragraph only if it has text and any number it has is 1.
      const starts = item && !RULE.test(rest) && (!paragraph.length || fresh.length > 0 || depth < boxes.length
        || (item[0].length < rest.length && Number(item[2] ?? 1) === 1));
      if (quote) fresh.push(0);
      else if (starts) fresh.push(item[1]!.length + (item[3]!.length > 4 ? 1 : item[3]!.length || 1));
      else break;
      rest = rest.slice(quote ? quote[0].length : fresh[fresh.length - 1]);
    }
    const fenced = /^ {0,3}(?:(`{3,})[^`]*|(~{3,}).*)$/.exec(rest);
    const run = fenced?.[1] ?? fenced?.[2];
    const sum = /^ {0,3}\$\$(.*)$/.exec(rest)?.[1];
    const close = sum === undefined ? -1 : delimiter(sum, 0);
    const maths = sum !== undefined && (close < 0 || delimiter(sum, close + 2) < 0); // as mathBlock.ts reads it
    const around = [...boxes.slice(0, depth), ...fresh];
    const tex = /^ {0,3}\\\[/.test(rest) ? texBlockAt(at => {
      if (at === index) return rest.trimStart();
      const next = inContainers(spacedStart(lines[at] ?? ""), around);
      return next.depth === around.length ? next.rest.trimStart() : undefined;
    }, index, false) : undefined;
    const callout = CALLOUT.test(rest);
    const alone = callout || RULE.test(rest) || /^ {0,3}#{1,6}(?: |$)/.test(rest);
    // Otherwise the line continues the paragraph, even without the paragraph's own indent.
    if (fresh.length || run || maths || tex || alone || !paragraph.length) { flush(); boxes = around; }
    if (run) literal = end => { const mark = /^ {0,3}(`+|~+) *$/.exec(end)?.[1]; return !!mark && mark[0] === run[0] && mark.length >= run.length; };
    else if (tex) literal = tex.last > index ? (_line, at) => at >= tex.last : undefined;
    else if (maths && close >= 0) afterMaths(index, sum.slice(close + 2));
    else if (maths) literal = (line, at) => { const end = delimiter(line, 0); if (end >= 0) afterMaths(at, line.slice(end + 2)); return end >= 0; };
    // Its title is no Markdown and shows as it is, but for a last `{name}` with nothing after it.
    else if (callout) lines[index] = spaced.replace(/\}$/, "} ");
    else if (rest.trim() && (paragraph.length || !/^ {4}/.test(rest))) paragraph.push(index); // else indented code
    if (alone) flush();
    if (used.has(/^ {0,3}\[(\^[^\s[\]]+)\]:/.exec(rest)?.[1] ?? "")) boxes.push(4); // a footnote's own paragraphs
  }
  flush();
  for (const [at, equation] of equations) lines[at] = equation + lines[at]!;
  return lines.flatMap(line => line.split("\n"));
}

/** What stands between a link's angle brackets, unlike the tag of `[ERROR](<b>)` or `[x](<img src=a.png>)`. */
const ANGLE_TARGET = /^<(?!\/?[a-z][\w-]*\s*\/?>)(?:[a-z][\w+.-]*:\/\/|mailto:|\.{0,2}\/|#|[^:="]*(?:\/|\.[a-z]))/i;

/** Where the inline link whose `](` ends at `open` ends, and its target; undefined when the renderer reads no link there. */
function linkEnds(text: string, open: number): { target: number; link: number } | undefined {
  const skip = (at: number): number => { while (/[ \t\n]/.test(text[at] ?? "")) at++; return at; };
  const start = skip(open);
  const target = LINKS.helpers.parseLinkDestination(text, start, text.length);
  if (!target.ok || !LINKS.validateLink(LINKS.normalizeLink(target.str))) return undefined;
  if (text[start] === "<" && !ANGLE_TARGET.test(text.slice(start, target.pos))) return undefined;
  const after = skip(target.pos);
  const title = after > target.pos ? LINKS.helpers.parseLinkTitle(text, after, text.length) : undefined;
  const link = title?.ok ? skip(title.pos) : after;
  return text[link] === ")" ? { target: target.pos, link } : undefined;
}

/** One paragraph, heading or table cell. Escapes, code spans, maths and link targets pass as they are. */
function escapeProse(text: string, opening = false): string {
  // Where each backtick run starts, by length: a span ends at the next run of its own length.
  const runs = new Map<number, number[]>();
  for (const m of text.matchAll(/`+/g)) {
    const starts = runs.get(m[0].length) ?? [];
    starts.push(m.index); runs.set(m[0].length, starts);
  }
  for (const starts of runs.values()) starts.reverse();
  const token = /\\[^\n]|`+|\$\$?|!?\[|\]\(?|(?<![\w.+-])(?:https?|ftp):\/\/[\w-](?:[^\s<>&{[\]]|\[(?:[^\s<>&{[\]]|\{[\w.-]+\})*\]|&(?!#?\w+;)|\{[\w.-]+\})*|<[\w.+-]+@[a-z\d]+(?:[.-][a-z\d]+)+>|<(?=[a-z/!?])|&(?=#?\w+;)|\{/gi;
  // A message that starts as plain JSON needs no escape there: the attribute parser reads no `{"` with paired quotes.
  const jsonOnly = opening && text.startsWith('{"') && !text.includes("\\") && text.split('"').length % 2 === 1;
  const open: boolean[] = []; // the open `[` (false) and `![` (true)
  let spent = 0; // how many of them hold a link: only an image can still close there
  let titled = 0; // where the last link ends: a bracket in its title is text
  let out = "", from = 0;
  for (let m = token.exec(text); m; m = token.exec(text)) {
    const at = m.index;
    let end = token.lastIndex;
    if (at >= titled && /^!?\[/.test(m[0])) open.push(m[0][0] === "!");
    else if (m[0][0] === "]") {
      const image = at < titled ? undefined : open.pop();
      const ends = m[0] === "](" && (image || (image === false && open.length >= spent)) ? linkEnds(text, end) : undefined;
      if (ends) titled = ends.link;
      if (ends && !image) spent = open.length;
      spent = Math.min(spent, open.length);
      end = ends?.target ?? at + 1;
    }
    if (m[0][0] === "`") {
      const starts = runs.get(m[0].length) ?? [];
      while (starts.length && starts[starts.length - 1]! < end) starts.pop();
      if (starts.length) end = starts[starts.length - 1]! + m[0].length;
    } else if (m[0][0] === "$") end = mathsEnd(text, at, m[0].length);
    // What is a formula only beside others may hold no markup: it is escaped as text, so its bracket stays one.
    const formula = m[0] === "\\(" || m[0] === "\\[" ? texSpanEnd(text, at, false) : at;
    const unsure = formula === at && /^\\[([]/.test(m[0]) && /[<{&]/.test(text.slice(at, texSpanEnd(text, at, true)));
    end = Math.max(end, formula);
    let plain = unsure ? `&#${text.charCodeAt(at + 1)};` : text.slice(at, end);
    // In a note's label or a heading's lines the renderer may read no link here: then a tag in its target is text.
    if (/^\](?=\((?!\s*<))/.test(plain)) plain = plain.replace(/\\[^]|<(?=[a-z/!?])/gi, c => c === "<" ? "&lt;" : c);
    if (plain === "<") plain = "&lt;";
    else if (plain[0] === "<") plain = `&lt;${plain}&gt;`; // a mail address stays a link, inside its brackets
    else if (plain === "&") plain = "&amp;";
    else if (plain === "{") { if (at || !jsonOnly) plain = "\\{"; }
    // The renderer takes an escape right after a bare link for a part of the link, and `{id}` at its end for
    // attributes, so mark where it ends.
    else if (/^[hf]/i.test(plain) && (/[<&{[]/.test(text[end] ?? "") || plain.includes("{"))) {
      let stop = plain.length;
      while (/[*_~.,;:!?'")]/.test(plain[stop - 1]!)) stop--;
      plain = `<${plain.slice(0, stop)}>${plain.slice(stop)}`;
    }
    // A tag that starts a line would end the paragraph as an HTML block, even inside a code span.
    else plain = plain.replace(/(\n[ \t>]*)(?=<)/g, "$1    ");
    out += text.slice(from, at) + plain;
    from = token.lastIndex = end;
  }
  return out + text.slice(from);
}

/** The end of the maths that `$` or `$$` opens at `at`, by the renderer's own rule, or of the sign alone. */
function mathsEnd(text: string, at: number, size: number): number {
  const word = (i: number): boolean => /[\w$]/.test(text[i] ?? "");
  const start = at + size;
  if (size === 1 ? at > 0 && word(at - 1) : text[at - 1] === "$" || text[start] === "$") return start;
  const close = /\\[^]|\$\$?/g;
  close.lastIndex = start;
  for (let m = close.exec(text); m; m = close.exec(text)) {
    if (m[0][0] === "\\") continue;
    if (size === 1) return word(m.index + 1) ? start : m.index + 1;
    if (m[0].length === 2) return text[m.index + 2] === "$" ? start : m.index + 2;
  }
  return start;
}
