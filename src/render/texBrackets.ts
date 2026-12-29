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

import katex from "katex";
import type { MarkdownIt } from "markdown-it";

type BlockRule = Parameters<MarkdownIt["block"]["ruler"]["before"]>[2];
type InlineRule = Parameters<MarkdownIt["inline"]["ruler"]["before"]>[2];

/** `\alpha`, `\frac`: a letter pair after an odd number of backslashes. An escaped sign (`\!`) is Markdown's too. */
const COMMAND = /(?<!\\)(?:\\\\)*\\[A-Za-z]{2,}/;
/** Short names of the app's own, for math in any marks. */
export const TEX_MACROS = { "\\R": "\\mathbb{R}", "\\eps": "\\varepsilon" };
const LOWERED = String.raw`(?<![A-Za-z])[A-Za-z]_[\w\\]|[\w)}\]]_\{`;
const RAISED_OR_LOWERED = new RegExp(String.raw`[\w)}\]]\^[\w{(\\*+-]|${LOWERED}`);
/** Code, an address, a link, a regular expression (`\d+`), or pandoc's raised text (`R^2^`, `n^th^ `), but not `x^2+y^2`. */
const CODE = /`|:\/\/|\]\([^()]*[./#][^()]*\)|(?<!\\)(?:\\\\)*\\[dDsSwWbB](?![A-Za-z])|\^\d+\^|\^[^\s^{}\\]+\^(?=[\s=<>,.;:)\]/|]|$)/;
/** A class name or share (`App\Models`, `CORP\ann`), but not `mg\sin\theta` or `np\geq5`. */
const NAMES = /^\s*(?!(?:[A-Za-z]{1,3}-)?\d*[A-Za-z]{1,3}\\(?:(?:sin|cos|tan|cot|ln|times)[\\\d]|(?:[gln]eq?|cdot|approx|equiv)[\\\d-]))(?:\\\\){0,2}(?=[\w.-]*?[A-Za-z]{2})[\w.-]+(?:\\[\w.-]+)+\s*$/;
/** `C:\Users`, but neither `f:\mathbb{R}` nor `A:\Omega`. */
const PATH = /(?:^|[^A-Za-z])[A-Za-z]:\\(?![a-z]+[{(^_ ]|(?:Gamma|Delta|Theta|Lambda|Xi|Pi|Sigma|Phi|Psi|Omega)(?![A-Za-z]))[\w .-]+(?:\\|$)/;
/** A `%` hides the rest of its line from TeX, and with it the closing mark: `%APPDATA%\Code`. */
const hidesItsEnd = (content: string): boolean => /(?<!\\)%/.test(withPercent(content.slice(content.lastIndexOf("\n") + 1)));
/** After a digit it is a percent sign: chat assistants forget to escape it, and TeX would drop `= 20` from `5% = 20`. */
const withPercent = (content: string): string => content.replace(/(?<=\d)%/g, "\\%");
/** Text, whatever else it holds. A formula inside a formula stands in its words: `\text{if \(x > 0\)}`. */
const isText = (content: string): boolean =>
  CODE.test(content) || NAMES.test(content) || PATH.test(content) || hidesItsEnd(content) || (content.includes("\\(") && !/\\(?:text|mbox)/.test(content));
/** Words: a remark in brackets, or data. Capitals alone can be points (`ABCD`), and an index or a function has a name. */
const WORDS = /(?<![A-Za-z])[A-Z][a-z]{2,}(?![A-Za-z([{_^])|(?<![A-Za-z])(?=[A-Z]*[a-z])[A-Za-z]{4,}|(?<![A-Za-z])(?=[A-Z]*[a-z])[A-Za-z]{2,}[\s,;\d]+(?=[A-Z]*[a-z])[A-Za-z]{2,}/;
const hasWords = (content: string): boolean =>
  WORDS.test(RAISED_OR_LOWERED.test(content) ? content.replace(/(?<=[_^])\{[^{}]*\}|(?<![A-Za-z])[A-Za-z]+(?=\()/g, "") : content);
/** Signs that TeX reads as its own, or not at all. */
const TEX_SIGNS = /(?<!\\)[%#&$~"]|(?<!\\)\\[<>*.~+=-]/;
/** Something related, added or taken away. */
const RELATION = /[\p{L}\p{N}_)}\]'!|]\s*(?:[=<>+≤≥≠≈∈×÷±·→]\s*[\p{L}\p{N}_({[\\|.√∞-]|(?<=\s)[-−]\s)/u;
const EQUATION = /[=<>≤≥≠≈]/;
/** The number, list or range of a reference: `\[1\]`, `\[2, 5-7\]`. */
const REFERENCE = /^[\d\s,.–-]*$/;

/** Whether KaTeX knows a command. Kept, because a document repeats a few of them many times. */
const known = new Map<string, boolean>();
function isKnown(command: string): boolean {
  let answer = known.get(command);
  if (answer === undefined) {
    answer = !/Undefined control sequence/.test(texError(command, false) ?? "");
    if (known.size > 2_000) known.clear();
    known.set(command, answer);
  }
  return answer;
}
function texError(content: string, displayMode: boolean): string | undefined {
  try {
    katex.renderToString(content, { throwOnError: true, strict: "ignore", displayMode, macros: { ...TEX_MACROS } });
    return undefined;
  } catch (error) {
    return String(error);
  }
}

/**
 * Backslashes and names alone can still be a path: `Program Files\My_App\app.exe`, `HKCU\Desktop_Settings`. KaTeX knows
 * the commands. A known one with its braces is TeX all the same, and a mistake beside it shows in red, as between
 * dollar signs.
 */
function hasKnownCommands(content: string, display: boolean): boolean {
  const names = Array.from(content.matchAll(/(?<!\\)(?:\\\\)*(\\[A-Za-z]{2,})(\{)?/g), ([, name, brace]) => ({ command: isKnown(name!), brace }));
  if (names.some(({ command, brace }) => command && brace)) return true;
  return names.every(({ command }) => command) && (/[{}^_]/.test(content) || texError(withPercent(content), display) === undefined);
}

/** A formula in any document. `\[m/s^2\]` is a unit, so a display needs a command or an equation. */
function beyondDoubt(content: string, display: boolean): boolean {
  if (isText(content)) return false;
  if (COMMAND.test(content)) return hasKnownCommands(content, display);
  return (RAISED_OR_LOWERED.test(content) && !hasWords(content) && !TEX_SIGNS.test(content)
    && (!display || (EQUATION.test(content) && RELATION.test(content))));
}

/** Whether what stands between the marks is a formula; `inTex`: in a document that has one beyond doubt. */
function readsAsTex(content: string, display: boolean, inTex: boolean): boolean {
  if (!content.trim()) return false;
  if (beyondDoubt(content, display)) return true;
  if (isText(content) || COMMAND.test(content) || hasWords(content) || TEX_SIGNS.test(content)) return false;
  const related = RELATION.test(content);
  if (!display) return inTex || (related && !REFERENCE.test(content)); // `\(2016 - 2020\)`
  // `\[p<0.05\]` is as often a bracket of the text; `\[ p < 0.05 \]` hardly ever.
  const spaced = /^\s[^]*\s$/.test(content);
  return !REFERENCE.test(content) && ((related && (inTex || spaced)) || (spaced && RAISED_OR_LOWERED.test(content)));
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
  if (close < 0) return true;
  const content = text.slice(at + 2, close);
  // A bracket inside it that is written as an entity no longer marks it as text.
  return [content, content.replaceAll("\\(", "&#40;")].some((read) => readsAsTex(read, text[at + 1] === "[", true));
}

/** Fenced code, comments and code spans; one that nothing closes runs to the end, so the search stays linear. */
const LITERAL = /^[ \t>]*(?:(?:[-*+]|\d+[.)])[ \t]+)*(`{3,}|~{3,})[^]*?(?:\n[ \t>]*\1|$(?![^]))|<!--[^]*?(?:-->|$(?![^]))|`+[^`]*`+/gm;

/** Whether a document has a formula beyond doubt between these marks. */
function writtenInTex(source: string): boolean {
  if (!/\\[([]/.test(source)) return false;
  const text = source.replace(LITERAL, " ");
  for (let at = text.indexOf("\\"); at !== -1; at = text.indexOf("\\", at + 2)) {
    const mark = text[at + 1];
    if (mark !== "(" && mark !== "[") continue;
    const close = closing(text, at + 2, mark === "[" ? "]" : ")");
    if (close >= 0 && !/\n[ \t>]*\n/.test(text.slice(at, close)) && beyondDoubt(text.slice(at + 2, close), mark === "[")) return true;
  }
  return false;
}
/** The answer for the document of an environment, from a rule that runs before the blocks are read. */
const documents = new WeakMap<object, boolean>();
const inTexDocument = (env: unknown): boolean => documents.get(env as object) ?? false;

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
  return { last, content: withPercent(parts.filter((part) => part.trim()).join("\n")) };
}

const texBlock: BlockRule = (state, start, end, silent) => {
  if (state.sCount[start]! - state.blkIndent >= 4) return false; // indented code
  const found = texBlockAt((line) => line < end && state.sCount[line]! >= state.blkIndent
    ? state.src.slice(state.bMarks[line]! + state.tShift[line]!, state.eMarks[line]) : undefined, start, inTexDocument(state.env));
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
  const end = texSpanEnd(src, pos, inTexDocument(state.env));
  if (end === pos || end > state.posMax) return false;
  const display = src[pos + 1] === "[";
  if (!silent) {
    const token = state.push(display ? "math_block" : "math_inline", "math", 0);
    token.block = display;
    token.content = withPercent(src.slice(pos + 2, end - 2));
    token.markup = src.slice(pos, pos + 2);
  }
  state.pos = end;
  return true;
};

export function texBrackets(md: MarkdownIt): void {
  md.core.ruler.after("normalize", "tex_document", ({ src, env }) => { if (env) documents.set(env as object, writtenInTex(src)); });
  md.block.ruler.before("math_block", "tex_block", texBlock, { alt: ["paragraph", "reference", "blockquote", "list"] });
  md.inline.ruler.before("escape", "tex_inline", texInline);
  // An image's words can hold a formula, in any marks. Only text is kept there: the source says more than nothing.
  const asText = md.renderer.renderInlineAsText;
  md.renderer.renderInlineAsText = function (tokens, options, env) {
    return asText.call(this, tokens.map((token) => token.type === "math_inline" || token.type === "math_block"
      ? Object.assign(Object.create(token) as typeof token, { type: "text" }) : token), options, env);
  };
}
