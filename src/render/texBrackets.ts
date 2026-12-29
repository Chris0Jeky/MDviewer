/**
 * TeX's own marks for math: `\( ... \)` in a line, `\[ ... \]` on its own. LaTeX, Jupyter and most chat
 * assistants write them. Markdown reads each as an escaped bracket, so `\(a_1\)` showed as "(a_1)", with its
 * underscores and asterisks taken for emphasis.
 *
 * An escaped bracket is also how converters write a literal one: pandoc writes `\(1\) First` and `\[Alt+F4\]`, and
 * earlier readable views of data files escaped every bracket. So these rules take only what reads as a formula and
 * leave the rest to the escape rule. What could be either, such as `\(x\)`, counts as one only in a document that
 * has a formula beyond doubt between such marks (`\(\alpha\)`, `\(x^2\)`): the converters write that with `$`.
 *
 * The app's parser and the actionable parser both install the rules, so they see the same blocks.
 * `src/data/escape.ts` uses the same reading: a formula in a message stays one, and brackets in a data value never
 * become one.
 */

import type { MarkdownIt } from "markdown-it";

type BlockRule = Parameters<MarkdownIt["block"]["ruler"]["before"]>[2];
type InlineRule = Parameters<MarkdownIt["inline"]["ruler"]["before"]>[2];

/** `\alpha`, `\frac`; an escaped sign (`\!`) is Markdown's too. */
const COMMAND = /\\[A-Za-z]{2,}/;
const RAISED_OR_LOWERED = /[\w)}\]]\^[\w{(\\*+-]|(?<![A-Za-z])[A-Za-z]_[\w{\\]/;
/** Code, an address, a regular expression (`\d+`), or a Windows path (`C:\Users`, but not `f:\mathbb{R}`). */
const NOT_TEX = /`|:\/\/|\\[dDsSwWbB](?![A-Za-z])|(?:^|[^A-Za-z])[A-Za-z]:\\(?![a-z]+[{(^_ ])[\w .-]+(?:\\|$)/;
/** Words: a remark in brackets, or data. Capitals alone can be points (`ABCD`). */
const WORDS = /(?<![A-Za-z])(?=[A-Z]*[a-z])[A-Za-z]{4,}|(?<![A-Za-z])(?=[A-Z]*[a-z])[A-Za-z]{2,}[^A-Za-z\\]+(?=[A-Z]*[a-z])[A-Za-z]{2,}/;
/** Signs that TeX reads as its own, or not at all. */
const TEX_SIGNS = /(?<!\\)[%#&$~"]/;
/** Something related, added or taken away. */
const RELATION = /[\w)}\]'!|]\s*(?:[=<>+]\s*[\w({[\\|.-]|(?<=\s)-\s)/;
/** The number, list or range of a reference: `\[1\]`, `\[2, 5-7\]`. */
const REFERENCE = /^[\d\s,.–-]*$/;

/** Text, whatever else it holds. A formula inside a formula stands in its words: `\text{if \(x > 0\)}`. */
const isText = (content: string): boolean => NOT_TEX.test(content) || (content.includes("\\(") && !/\\(?:text|mbox)/.test(content));
const beyondDoubt = (content: string): boolean =>
  !isText(content) && (COMMAND.test(content) || (RAISED_OR_LOWERED.test(content) && !WORDS.test(content) && !TEX_SIGNS.test(content)));

/** Whether what stands between the marks is a formula; `inTex`: in a document that has one beyond doubt. */
function readsAsTex(content: string, display: boolean, inTex: boolean): boolean {
  if (!content.trim()) return false;
  if (beyondDoubt(content)) return true;
  if (isText(content) || WORDS.test(content) || TEX_SIGNS.test(content)) return false;
  const related = RELATION.test(content);
  if (!display) return related || inTex;
  // `\[p<0.05\]` is as often a bracket of the text; `\[ p < 0.05 \]` hardly ever.
  return !REFERENCE.test(content) && related && (inTex || /^\s[^]*\s$/.test(content));
}

const NONE = -1;
const REOPENED = -2;
/**
 * Offset of the `\)` or `\]` that closes, from `from` on, or `NONE`. A TeX line break with a space after it
 * (`\\[4pt]`) is no bracket. The same opening mark first is `REOPENED`, and so the search stays linear.
 */
function closing(text: string, from: number, close: ")" | "]"): number {
  for (let at = text.indexOf("\\", from); at !== -1; at = text.indexOf("\\", at + 2)) {
    const next = text[at + 1];
    if (next === close) return at;
    if (next === "[" || (next === "(" && close === ")")) return REOPENED;
  }
  return NONE;
}

/** The end of the formula that the `\(` or `\[` at `at` opens, past its closing mark; `at` itself when it opens none. */
export function texSpanEnd(text: string, at: number, inTex: boolean): number {
  const display = text[at + 1] === "[";
  // `dp\[i + 1\]`: an index, as in code.
  if (display && /\w/.test(text[at - 1] ?? "")) return at;
  const close = closing(text, at + 2, display ? "]" : ")");
  if (close < 0 || !readsAsTex(text.slice(at + 2, close), display, inTex)) return at;
  // `\[a = b\](address)`: a bracket of its own before a link's.
  return display && text[close + 2] === "(" ? at : close + 2;
}

/** Whether brackets of plain text could be read as a formula from the one at `at` on, here or beside other text. */
export function texMayOpen(text: string, at: number): boolean {
  const close = closing(text, at + 2, text[at + 1] === "[" ? "]" : ")");
  return close < 0 || readsAsTex(text.slice(at + 2, close), text[at + 1] === "[", true);
}

/** Whether a document has a formula beyond doubt between these marks. */
function writtenInTex(text: string): boolean {
  for (let at = text.indexOf("\\"); at !== -1; at = text.indexOf("\\", at + 2)) {
    const mark = text[at + 1];
    if (mark !== "(" && mark !== "[") continue;
    const close = closing(text, at + 2, mark === "[" ? "]" : ")");
    if (close >= 0 && !/\n[ \t>]*\n/.test(text.slice(at, close)) && beyondDoubt(text.slice(at + 2, close))) return true;
  }
  return false;
}
/** The answer for the document of an environment, from a rule that runs before the blocks are read. */
const documents = new WeakMap<object, boolean>();
const inTexDocument = (env: object): boolean => documents.get(env) ?? false;

/**
 * The formula that has the lines from `start` on to itself: its last line and its text. `lineAt` gives a line
 * without its indent and its quote or list marks, or undefined where the paragraph ends.
 */
export function texBlockAt(lineAt: (line: number) => string | undefined, start: number, inTex: boolean): { last: number; content: string } | undefined {
  let line = lineAt(start);
  if (!line?.startsWith("\\[")) return undefined;
  const parts: string[] = [];
  let last = start;
  for (let from = 2; ; from = 0) {
    const close = closing(line, from, "]");
    if (close === REOPENED) return undefined;
    parts.push(line.slice(from, close === NONE ? undefined : close));
    if (close !== NONE) {
      // More text after it: the equation stands in a paragraph, which is the inline rule's.
      if (line.slice(close + 2).trim()) return undefined;
      break;
    }
    line = lineAt(++last);
    if (!line?.trim()) return undefined;
  }
  // The line break after a `\[` alone on its line counts as the space inside.
  if (!readsAsTex(parts.join("\n"), true, inTex)) return undefined;
  return { last, content: parts.filter((part) => part.trim()).join("\n") };
}

const texBlock: BlockRule = (state, start, end, silent) => {
  if (state.sCount[start]! - state.blkIndent >= 4) return false; // indented code
  const found = texBlockAt((line) => line < end && state.sCount[line]! >= state.blkIndent
    ? state.src.slice(state.bMarks[line]! + state.tShift[line]!, state.eMarks[line]) : undefined, start, inTexDocument(state.env as object));
  if (!found) return false;
  if (silent) return true;
  state.line = found.last + 1;
  const token = state.push("math_block", "math", 0);
  token.block = true;
  token.content = found.content;
  token.map = [start, state.line];
  token.markup = "\\[";
  return true;
};

const texInline: InlineRule = (state, silent) => {
  const { src, pos } = state;
  if (src[pos] !== "\\" || (src[pos + 1] !== "(" && src[pos + 1] !== "[")) return false;
  const end = texSpanEnd(src, pos, inTexDocument(state.env as object));
  if (end === pos || end > state.posMax) return false;
  const display = src[pos + 1] === "[";
  if (!silent) {
    const token = state.push(display ? "math_block" : "math_inline", "math", 0);
    token.block = display;
    token.content = src.slice(pos + 2, end - 2);
    token.markup = src.slice(pos, pos + 2);
  }
  state.pos = end;
  return true;
};

export function texBrackets(md: MarkdownIt): void {
  md.core.ruler.after("normalize", "tex_document", ({ src, env }) => { documents.set(env as object, writtenInTex(src)); });
  md.block.ruler.before("math_block", "tex_block", texBlock, { alt: ["paragraph", "reference", "blockquote", "list"] });
  md.inline.ruler.before("escape", "tex_inline", texInline);
}
