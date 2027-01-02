/**
 * Note boxes as other tools write them, shown like the app's own `:::note` and GitHub's `> [!NOTE]`. Before, their
 * marks stood in the text, and the second paragraph of an MkDocs note became a code block.
 *
 * - Docusaurus, VitePress and Quarto: `:::info`, `:::note[My title]`, `::: details More`, `::: {.callout-tip}`, where
 *   Quarto takes a heading that comes first for the title.
 * - MkDocs: `!!! note "My title"`, `??? tip` and `???+ tip`, and its tabs, `=== "Python"`, with the text indented by four
 *   spaces. All tabs are shown, one below the other.
 * - Obsidian: `> [!info] My title`, with a `-` or `+` for a folded one (`githubAlerts` in markdown.ts turns the quote into the box).
 *
 * A folded box is shown open: nothing is hidden, on the screen as on paper. A title is Markdown, as in those tools, but for
 * raw HTML. What those tools write around a part of a text without a look of its own (`:::: {.columns}`, `::: code-group`)
 * shows only what is in it.
 *
 * The app's parser and the actionable parser both install the block rules, so they see the same blocks.
 */

import type { MarkdownIt, Token } from "markdown-it";
import container from "markdown-it-container";
import { CLASSES } from "../app/dom";

type BlockRule = Parameters<MarkdownIt["block"]["ruler"]["before"]>[2];

/** The look of each kind: the families that document.css and reader.css colour; none of them is a grey box. */
const FAMILIES: Readonly<Record<string, readonly string[]>> = {
  note: ["note"], info: ["note"], abstract: ["note"], summary: ["note"], tldr: ["note"], todo: ["note"],
  question: ["note"], help: ["note"], faq: ["note"],
  tip: ["tip"], hint: ["tip"], success: ["tip"], check: ["tip"], done: ["tip"],
  important: ["important", "warning"], warning: ["warning"], attention: ["warning"],
  caution: ["caution", "danger"], danger: ["danger"], error: ["danger"], bug: ["danger"], failure: ["danger"], fail: ["danger"], missing: ["danger"],
  example: [], quote: [], cite: [], details: [],
};

export interface Callout {
  /** The class list of the box. */
  classes: string;
  /** What stands on top when the author gives no title. */
  name: string;
}

export function calloutOf(kind: string): Callout | undefined {
  const key = kind.toLowerCase();
  const families = Object.hasOwn(FAMILIES, key) ? FAMILIES[key]! : undefined;
  if (!families) return undefined;
  const classes = [CLASSES.callout, ...families.map((name) => `${CLASSES.callout}-${name}`)].join(" ");
  return { classes, name: key === "tldr" ? "TL;DR" : key === "faq" ? "FAQ" : key[0]!.toUpperCase() + key.slice(1) };
}

/** Whether a title is one of ours, in English, and not the author's. */
export function isDefaultTitle(title: string): boolean {
  const word = title.trim();
  return calloutOf(word.replace("TL;DR", "tldr"))?.name.toLowerCase() === word.toLowerCase();
}

/** `title="My title"` among attributes. */
const TITLE = /(?:^|\s)title=(?:"([^"]*)"|'([^']*)'|([^\s"']+))/;

/** An attribute list at the end of a title. Any other words in braces belong to the title. */
const ATTRIBUTE = String.raw`(?:[#.][\w-]+|[\w-]+=(?:"[^"{}]*"|'[^'{}]*'|[^\s"'{}]+))`;
const ATTRIBUTES = new RegExp(String.raw`\{\s*(${ATTRIBUTE}(?:\s+${ATTRIBUTE})*)\s*\}\s*$`);

/** The words of a title that one pair of brackets encloses: `[My title]`, not `[a] and [b]`. */
function bracketed(text: string): string | undefined {
  if (!text.startsWith("[") || !text.endsWith("]")) return undefined;
  let depth = 0;
  for (let at = 0; at < text.length; at++) {
    if (text[at] === "[") depth++;
    else if (text[at] === "]" && --depth === 0) return at === text.length - 1 ? text.slice(1, at) : undefined;
  }
  return undefined;
}

/** What follows the colons of a container that opens a box, or undefined. `whole` leaves everything in the title. */
function containerBox(params: string, whole = false): { callout: Callout; title: string; quarto?: true } | undefined {
  // `{.callout-tip title="T"}`, `{#tip-one .callout-tip}`, `callout-tip`
  const list = /^\s*\{([^{}]*)\}\s*$/.exec(params)?.[1];
  const quarto = list === undefined ? /^\s*callout-([a-z]+)\s*$/i.exec(params) : /(?:^|\s)\.callout-([a-z]+)(?=\s|$)/i.exec(list);
  const [, kind = "", rest = ""] = quarto ?? /^\s*([a-z]+)((?:[\s[{].*)?)$/is.exec(params) ?? [];
  const callout = calloutOf(kind);
  if (!callout) return undefined;
  if (quarto) return { callout, title: TITLE.exec(list ?? "")?.slice(1).find((value) => value !== undefined) ?? "", quarto: true };
  const attributes = whole ? null : ATTRIBUTES.exec(rest);
  const text = rest.slice(0, attributes?.index).trim();
  const named = TITLE.exec(attributes?.[1] ?? "")?.slice(1).find((value) => value !== undefined);
  return { callout, title: text ? (bracketed(text) ?? text).trim() : named ?? "" };
}

/** A line that opens such a box; the app's own four with a plain title are containers of their own. */
export const opensBox = (line: string): boolean => {
  const params = /^ {0,3}:{3,}(.*)$/.exec(line)?.[1];
  return params !== undefined && containerBox(params) !== undefined;
};

export const ALERT_MARKER = /^[ \t]*\[!([a-z]+)\]([-+]?)(?=$|[ \t\r\n])/i;
/** Written as GitHub's own help writes it. Any other spelling, kind or fold sign is Obsidian's, whose first line is a title. */
const GITHUB_ALERT = /^(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)$/;

function onlyComments(text: string): boolean {
  let at = 0;
  while (text.startsWith("<!--", at)) {
    const end = text.indexOf("-->", at + 4);
    if (end < 0) return false;
    at = end + 3;
    while (text[at] === " " || text[at] === "\t") at++;
  }
  return at === text.length;
}

/** A title as a paragraph of its own. It has no lines of the source, so nothing in it is a control. */
function titleTokens(TokenClass: new (type: string, tag: string, nesting: Token["nesting"]) => Token, title: string, level: number): [Token, Token, Token] {
  const [open, inline, close] = [new TokenClass("paragraph_open", "p", 1), new TokenClass("inline", "", 0), new TokenClass("paragraph_close", "p", -1)];
  for (const token of [open, inline, close]) [token.block, token.level] = [true, level];
  open.attrSet("class", CLASSES.calloutTitle);
  inline.level = level + 1;
  inline.content = title;
  inline.children = [];
  return [open, inline, close];
}

/**
 * Obsidian's title, the rest of the marker's line in `> [!info] My title` and `> [!note]- My title`, becomes a paragraph
 * of its own before its words are read, so what follows keeps its lines even if a bold run in the title is not closed.
 */
function calloutTitles(md: MarkdownIt): void {
  md.core.ruler.after("block", "obsidian_titles", (state) => {
    const { tokens } = state;
    const out: Token[] = [];
    for (let index = 0; index < tokens.length; index++) {
      const open = tokens[index]!;
      out.push(open);
      const inline = tokens[index + 2];
      if (open.type !== "blockquote_open" || tokens[index + 1]!.type !== "paragraph_open" || !inline) continue;
      const newline = inline.content.indexOf("\n");
      const line = newline < 0 ? inline.content : inline.content.slice(0, newline);
      const match = ALERT_MARKER.exec(line);
      const title = match ? line.slice(match[0].length).trim() : "";
      if (!match || !calloutOf(match[1]!) || (!match[2] && GITHUB_ALERT.test(match[1]!)) || onlyComments(title)) continue;
      open.meta = { kind: match[1]!.toLowerCase() };
      const [paragraph, end] = [tokens[index + 1]!, tokens[index + 3]!];
      out.push(...titleTokens(state.Token, title, paragraph.level));
      if (newline >= 0) {
        inline.content = inline.content.slice(newline + 1).trimStart();
        for (const token of [paragraph, inline]) if (token.map) token.map = [token.map[0] + 1, token.map[1]];
        out.push(paragraph, inline, end);
      }
      index += 3;
    }
    state.tokens = out;
  });
}

/** `!!! note "My title"`: the kind, words for the style sheet that are passed over, and the title. `""` is no title. */
const ADMONITION = /^(?:!!!|\?\?\?\+?)[ \t]+([a-z]+)(?:[ \t]+[a-z-]+)*(?:[ \t]+"([^"]*)")?[ \t]*$/i;

/** A tab of MkDocs: `=== "Python"`, `===+ "Python"`. */
const TAB = /^===[!+]?[ \t]+"([^"]+)"[ \t]*$/;

const admonition = (enabled: () => boolean): BlockRule => (state, start, end, silent) => {
  if (state.sCount[start]! - state.blkIndent >= 4) return false; // indented code
  const at = state.bMarks[start]! + state.tShift[start]!;
  const first = state.src[at];
  if ((first !== "!" && first !== "?" && first !== "=") || !enabled()) return false;
  const text = state.src.slice(at, state.eMarks[start]);
  const tab = first === "=" ? TAB.exec(text)?.[1] : undefined;
  const [, kind, title] = tab === undefined ? ADMONITION.exec(text) ?? [] : ["", "details", tab];
  const callout = kind === undefined ? undefined : calloutOf(kind);
  if (!callout) return false;

  const indent = state.blkIndent + 4;
  let last = start; // the last line with text in the box
  for (let line = start + 1; line < end; line++) {
    if (state.isEmpty(line)) continue;
    if (state.sCount[line]! < indent) break;
    last = line;
  }
  if (last === start) return false;
  if (silent) return true;

  const [indentBefore, endBefore, parentBefore] = [state.blkIndent, state.lineMax, state.parentType];
  const open = state.push("admonition_open", "div", 1);
  open.block = true;
  open.map = [start, last + 1];
  open.meta = { callout, title: title ?? callout.name };
  state.blkIndent = indent;
  state.lineMax = last + 1;
  state.parentType = "blockquote";
  state.md.block.tokenize(state, start + 1, last + 1);
  state.blkIndent = indentBefore;
  state.lineMax = endBefore;
  state.parentType = parentBefore;
  state.push("admonition_close", "div", -1).block = true;
  state.line = last + 1;
  return true;
};

/** Around a part of a text, with no look of its own: a list of attributes, or a name of VitePress or Quarto. */
const WRAPPER = new RegExp(String.raw`^[ \t]*(?:\{[ \t]*${ATTRIBUTE}(?:[ \t]+${ATTRIBUTE})*[ \t]*\}|code-group|raw|v-pre|columns?|panel-tabset)[ \t]*$`);
/** How many lines one document may look through for closing marks, so that a file of opening ones takes no quadratic time. */
const MAX_LOOKED_AT = 2_000_000;

/** The marks of a wrapper go when it is closed, and what is in it stays. */
const wrapper = (enabled: () => boolean): BlockRule => {
  const lookedAt = new WeakMap<object, number>();
  return (state, start, end, silent) => {
    const lineOf = (line: number): string | undefined => state.sCount[line]! - state.blkIndent >= 4 ? undefined
      : state.src.slice(state.bMarks[line]! + state.tShift[line]!, state.eMarks[line]);
    const params = /^:{3,}(.*)$/s.exec(lineOf(start) ?? "")?.[1];
    if (params === undefined || !WRAPPER.test(params) || !enabled()) return false;
    const looked = lookedAt.get(state.env as object) ?? 0;
    let [line, inside, closed, fence, column] = [start + 1, 0, false, "", 0];
    for (; line < end && looked + line - start < MAX_LOOKED_AT; line++) {
      if (state.sCount[line]! < state.blkIndent && !state.isEmpty(line)) break;
      if (fence) {
        const text = state.src.slice(state.bMarks[line], state.eMarks[line]).trim();
        if (state.sCount[line]! < column + 4 && text.startsWith(fence) && text === text[0]!.repeat(text.length)) fence = "";
        continue; // marks in a block of code are code
      }
      const whole = lineOf(line) ?? "";
      const text = whole.replace(/^(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)+/, ""); // what an item begins with
      fence = /^(?:`{3,}(?=[^`]*$)|~{3,})/.exec(text)?.[0] ?? "";
      column = state.sCount[line]! + whole.length - text.length;
      const mark = /^:{3,}(.*)$/s.exec(text)?.[1];
      if (mark === undefined) continue;
      if (mark.trim()) inside++;
      else if (inside) inside--;
      else {
        closed = true; // as in Pandoc, by a mark of any length
        break;
      }
    }
    if (state.env) lookedAt.set(state.env as object, looked + line - start);
    if (!closed) return false;
    if (silent) return true;

    const [endBefore, parentBefore] = [state.lineMax, state.parentType];
    state.lineMax = line; // no paragraph in it runs on past its end
    state.parentType = "blockquote";
    state.md.block.tokenize(state, start + 1, line);
    state.lineMax = endBefore;
    state.parentType = parentBefore;
    state.line = line + 1;
    return true;
  };
};

/** What of a title shows as it is written. */
interface TitleMeta { literal: "all" | "html" | undefined }

/** The app's own containers and those of other tools, whose titles are read in one place. */
const BOX_OPEN = /^(?:container_(?:note|tip|warning|danger|callout)|admonition)_open$/;

/**
 * Install the titles of quotes, the containers and MkDocs' boxes, after the app's own `:::` kinds. `isData` says that the text comes from a
 * data file, for its readable view: it is escaped for the blocks that Markdown itself knows, so MkDocs' boxes are off,
 * and a title shows as it is written.
 */
export function otherCallouts(md: MarkdownIt, isData: () => boolean = () => false): void {
  const plugin = container as unknown as (md: MarkdownIt, name: string, options: { validate: (params: string) => boolean }) => void;
  calloutTitles(md);
  plugin(md, "callout", { validate: (params) => containerBox(params) !== undefined });
  md.block.ruler.before("fence", "admonition", admonition(() => !isData()));
  md.block.ruler.before("fence", "wrapper", wrapper(() => !isData()), { alt: ["paragraph", "reference", "blockquote", "list"] });
  // Before the attribute lists are read: `{title="My title"}` is the title, not a tooltip.
  md.core.ruler.after("block", "callout_titles", (state) => {
    const out: Token[] = [];
    const { tokens } = state;
    for (let index = 0; index < tokens.length; index++) {
      const token = tokens[index]!;
      out.push(token);
      if (!BOX_OPEN.test(token.type)) continue;
      const { callout, title, quarto } = (token.meta ?? containerBox(token.info, isData())!) as { callout: Callout; title: string; quarto?: true };
      token.meta = { callout };
      token.info = "";
      let [words, literal]: [string, TitleMeta["literal"]] = [title, isData() ? "all" : "html"];
      if (quarto && !title && tokens[index + 1]?.type === "heading_open") {
        words = tokens[index + 2]!.content;
        literal = undefined; // it was Markdown all along
        index += 3;
      }
      if (token.type === "admonition_open" && !words) continue; // `""` asks for none
      const parts = titleTokens(state.Token, words || callout.name, token.level + 1);
      parts[1].meta = { literal } satisfies TitleMeta;
      out.push(...parts);
    }
    state.tokens = out;
  });
  md.core.ruler.after("inline", "callout_title_text", ({ tokens, Token: TokenClass }) => {
    for (const token of tokens) {
      const meta = token.type === "inline" ? token.meta as TitleMeta | null : null;
      if (!meta) continue;
      if (meta.literal === "all") {
        token.children = [new TokenClass("callout_words", "", 0)]; // no text token: words in braces are no attributes
        token.children[0]!.content = token.content;
      }
      if (meta.literal) for (const child of token.children!) if (child.type === "html_inline") child.type = "text";
      // The title is a flex row: its text goes into one element, or each word in bold is a column of its own.
      if (token.children!.length > 1) token.children = [new TokenClass("callout_text_open", "span", 1), ...token.children!, new TokenClass("callout_text_close", "span", -1)];
    }
  });
  const open = (tokens: Token[], index: number): string => `<div class="${(tokens[index]!.meta as { callout: Callout }).callout.classes}">\n`;
  for (const name of ["note", "tip", "warning", "danger", "callout"]) md.renderer.rules[`container_${name}_open`] = open;
  md.renderer.rules.admonition_open = open;
  md.renderer.rules.callout_words = (tokens, index) => md.utils.escapeHtml(tokens[index]!.content);
}
