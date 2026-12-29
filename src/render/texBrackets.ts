/**
 * TeX's own marks for math: `\( ... \)` in a line, `\[ ... \]` on its own. LaTeX, Jupyter and most chat
 * assistants write them. Markdown reads each as an escaped bracket, so `\(a_1\)` showed as "(a_1)", with its
 * underscores and asterisks taken for emphasis.
 *
 * An escaped bracket is also how converters write a literal one (`\[1\] Smith`, `\[optional\]`), so these rules
 * take only what reads as a formula and leave everything else to the escape rule. The app's parser and the
 * actionable parser both install them, so they see the same blocks. `src/data/escape.ts` uses the same reading:
 * a formula in a message stays one, and brackets in a data value never become one.
 */

import type { MarkdownIt } from "markdown-it";

type BlockRule = Parameters<MarkdownIt["block"]["ruler"]["before"]>[2];
type InlineRule = Parameters<MarkdownIt["inline"]["ruler"]["before"]>[2];

/** `\alpha`, `\frac`: not a Windows path (`C:\Users`), nor a regular expression (`\d+`), nor an escaped sign (`\!`). */
const COMMAND = /\\[A-Za-z]{2,}/;
const NOT_TEX = /`|:\/\/|(?:^|[^A-Za-z])[A-Za-z]:\\|\\[dDsSwWbB](?![A-Za-z])/;
/** Words: a remark in brackets, or data. */
const WORDS = /[A-Za-z]{4,}|[A-Za-z]{2,}[ ,]+[A-Za-z]{2,}|"/;
/** Something related, added, raised or lowered: more than the number, label or range of `\[1\]`, `\[x\]`, `\[1-3\]`. */
const RELATION = /[\w)}\]'][ \t]*(?:[=<>+][ \t]*[\w({[\\.-]|\^[ \t]*[\w{\\*])|(?<![A-Za-z])[A-Za-z]_[\w{\\]/;

function readsAsTex(content: string): boolean {
  return content.trim() !== "" && !NOT_TEX.test(content) && (COMMAND.test(content) || !WORDS.test(content));
}
const readsAsDisplay = (content: string): boolean => readsAsTex(content) && (COMMAND.test(content) || RELATION.test(content));

const NONE = -1;
const REOPENED = -2;
/**
 * Offset of the `\)` or `\]` that closes, from `from` on, or `NONE`. A TeX line break with a space after it
 * (`\\[4pt]`) is no bracket. Another opening mark first is `REOPENED`: math does not nest, and so the search stays linear.
 */
function closing(text: string, from: number, close: ")" | "]"): number {
  for (let at = text.indexOf("\\", from); at !== -1; at = text.indexOf("\\", at + 2)) {
    const next = text[at + 1];
    if (next === close) return at;
    if (next === "(" || next === "[") return REOPENED;
  }
  return NONE;
}

/** The end of the formula that the `\(` or `\[` at `at` opens, past its closing mark; `at` itself when it opens none. */
export function texSpanEnd(text: string, at: number): number {
  const display = text[at + 1] === "[";
  const close = closing(text, at + 2, display ? "]" : ")");
  if (close < 0) return at;
  const content = text.slice(at + 2, close);
  if (!(display ? readsAsDisplay(content) : readsAsTex(content))) return at;
  // `\(c\) 2026`, and `\[a = b\](address)`, a bracket of its own before a link's.
  if (display ? text[close + 2] === "(" : /^[cr]$/i.test(content) && /^[ \t]*\d{4}/.test(text.slice(close + 2, close + 12))) return at;
  return close + 2;
}

/** Whether text that is no formula could be read as one from the bracket at `at` on, here or once more text follows it. */
export function texMayOpen(text: string, at: number): boolean {
  const display = text[at + 1] === "[";
  const close = closing(text, at + 2, display ? "]" : ")");
  if (close < 0) return close === NONE;
  const content = text.slice(at + 2, close);
  return display && !/^[ \t]*\n/.test(content) ? readsAsDisplay(content) : readsAsTex(content);
}

/**
 * The formula that has the lines from `start` on to itself: its last line and its text. `lineAt` gives a line
 * without its indent and its quote or list marks, or undefined where the paragraph ends.
 */
export function texBlockAt(lineAt: (line: number) => string | undefined, start: number): { last: number; content: string } | undefined {
  let line = lineAt(start);
  if (!line?.startsWith("\\[")) return undefined;
  const alone = !line.slice(2).trim();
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
  const content = parts.filter((part) => part.trim()).join("\n");
  // `\[` alone on its line is no escaped bracket of a sentence.
  return (alone && last > start ? readsAsTex(content) : readsAsDisplay(content)) ? { last, content } : undefined;
}

const texBlock: BlockRule = (state, start, end, silent) => {
  if (state.sCount[start]! - state.blkIndent >= 4) return false; // indented code
  const found = texBlockAt((line) => line < end && state.sCount[line]! >= state.blkIndent
    ? state.src.slice(state.bMarks[line]! + state.tShift[line]!, state.eMarks[line]) : undefined, start);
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
  const end = texSpanEnd(src, pos);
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
  md.block.ruler.before("math_block", "tex_block", texBlock, { alt: ["paragraph", "reference", "blockquote", "list"] });
  md.inline.ruler.before("escape", "tex_inline", texInline);
}
