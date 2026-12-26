/**
 * The `$$` display-math block rule, in place of the one in `@vscode/markdown-it-katex`, which knows
 * a closing `$$` only at the very end of a line: `$$x$$.` ran on to the next `$$` or the end of the
 * file, and text after a closing line was dropped. The app's parser (math.ts) and the actionable
 * parser (actionable.ts) both install it, so they see the same blocks.
 */

import type { MarkdownIt } from "markdown-it";

type BlockRule = Parameters<MarkdownIt["block"]["ruler"]["at"]>[1];

/** Offset of the first unescaped `$$` at or after `from`, or -1. */
export function delimiter(text: string, from: number): number {
  for (let at = from; at < text.length - 1; at++) {
    if (text[at] === "\\") at++;
    else if (text[at] === "$" && text[at + 1] === "$") return at;
  }
  return -1;
}

const mathBlock: BlockRule = (state, start, end, silent) => {
  const open = state.bMarks[start]! + state.tShift[start]!;
  let line = state.src.slice(open, state.eMarks[start]);
  if (!line.startsWith("$$")) return false;
  let close = delimiter(line, 2);
  // Several pairs on one line are display math inside a paragraph (the inline rule's).
  if (close !== -1 && delimiter(line, close + 2) !== -1) return false;
  if (silent) return true;

  const first = line.slice(2, close === -1 ? undefined : close);
  let last = start;
  while (close === -1 && ++last < end) {
    const from = state.bMarks[last]! + state.tShift[last]!;
    // A line outside the list item ends the block. A tab counts as its columns; a lazy quote
    // line (sCount -1) still belongs to it.
    if (from < state.eMarks[last]! && Math.max(state.tShift[last]!, state.sCount[last]!) < state.blkIndent) break;
    line = state.src.slice(from, state.eMarks[last]);
    close = delimiter(line, 0);
  }
  const between = state.getLines(start + 1, last, state.sCount[start]!, false);
  const ending = last > start && close !== -1 ? line.slice(0, close) : "";

  // An unclosed block stops before `last`, which is not part of it.
  state.line = close === -1 ? last : last + 1;
  const token = state.push("math_block", "math", 0);
  token.block = true;
  token.content = [first, between, ending].filter((part) => part.trim()).join("\n");
  token.map = [start, state.line];
  token.markup = "$$";

  if (close === -1 || !line.slice(close + 2).trim()) return true;
  // Text after the closing `$$` starts a paragraph of its own: let the paragraph rule (always the
  // last one) read on from there.
  const { bMarks, tShift } = state;
  const saved = [bMarks[last]!, tShift[last]!] as const;
  bMarks[last] = state.eMarks[last]! - line.length + close + 2;
  tShift[last] = 0;
  state.md.block.ruler.getRules("").at(-1)!(state, last, end, false);
  [bMarks[last], tShift[last]] = saved;
  return true;
};

/** Install after `@vscode/markdown-it-katex`, whose `math_block` rule it replaces. */
export function displayMath(md: MarkdownIt): void {
  md.block.ruler.at("math_block", mathBlock, { alt: ["paragraph", "reference", "blockquote", "list"] });
}
