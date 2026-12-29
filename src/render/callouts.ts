/**
 * Note boxes as other tools write them, shown like the app's own `:::note` and GitHub's `> [!NOTE]`. Before, their
 * marks stood in the text, and the second paragraph of an MkDocs note became a code block.
 *
 * - Docusaurus, VitePress and Quarto: `:::info`, `:::note[My title]`, `::: details More`, `::: {.callout-tip}`.
 * - MkDocs: `!!! note "My title"`, `??? tip` and `???+ tip`, with the text indented by four spaces.
 * - Obsidian: `> [!info] My title`, with a `-` or `+` for a folded one (`calloutTitles` in markdown.ts reads these).
 *
 * A folded box is shown open: nothing is hidden, on the screen as on paper.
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
const ATTRIBUTES = /\{((?:\s*(?:[#.][\w-]+|[\w-]+=(?:"[^"{}]*"|'[^'{}]*'|[^\s"'{}]+)))+)\s*\}\s*$/;

/** What follows the colons of a container that opens a box, or undefined. `whole` leaves everything in the title. */
function containerBox(params: string, whole = false): { callout: Callout; title: string } | undefined {
  const quarto = /^\s*\{\s*\.callout-([a-z]+)(\s[^{}]*)?\}\s*$/i.exec(params);
  const [, kind = "", rest = ""] = quarto ?? /^\s*([a-z]+)((?:[\s[{].*)?)$/i.exec(params) ?? [];
  const callout = calloutOf(kind);
  if (!callout) return undefined;
  if (quarto) return { callout, title: TITLE.exec(rest)?.slice(1).find((value) => value !== undefined) ?? "" };
  const attributes = whole ? null : ATTRIBUTES.exec(rest);
  const text = rest.slice(0, attributes?.index).trim();
  const named = TITLE.exec(attributes?.[1] ?? "")?.slice(1).find((value) => value !== undefined);
  return { callout, title: text ? (/^\[(.*)\]$/.exec(text)?.[1] ?? text).trim() : named ?? "" };
}

/** A line that opens such a box; the app's own four with a plain title are containers of their own. */
export const opensBox = (line: string): boolean => {
  const params = /^ {0,3}:{3,}(.*)$/.exec(line)?.[1];
  return params !== undefined && containerBox(params) !== undefined;
};

/** `!!! note "My title"`: the kind, words for the style sheet that are passed over, and the title. `""` is no title. */
const ADMONITION = /^(?:!!!|\?\?\?\+?)[ \t]+([a-z]+)(?:[ \t]+[a-z-]+)*(?:[ \t]+"([^"]*)")?[ \t]*$/i;

const admonition = (enabled: () => boolean): BlockRule => (state, start, end, silent) => {
  if (state.sCount[start]! - state.blkIndent >= 4) return false; // indented code
  const at = state.bMarks[start]! + state.tShift[start]!;
  const first = state.src[at];
  if ((first !== "!" && first !== "?") || !enabled()) return false;
  const [, kind, title] = ADMONITION.exec(state.src.slice(at, state.eMarks[start])) ?? [];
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

/**
 * Install the containers and MkDocs' boxes, after the app's own `:::` kinds. `isData` says that the text comes from a
 * data file, for its readable view: it is escaped for the blocks that Markdown itself knows, so MkDocs' boxes are off,
 * and nothing is taken out of a title.
 */
export function otherCallouts(md: MarkdownIt, isData: () => boolean = () => false): void {
  const plugin = container as unknown as (md: MarkdownIt, name: string, options: { validate: (params: string) => boolean }) => void;
  plugin(md, "callout", { validate: (params) => containerBox(params) !== undefined });
  md.block.ruler.before("fence", "admonition", admonition(() => !isData()));
  // Before the attribute lists are read: `{title="My title"}` is the title, not a tooltip.
  md.core.ruler.after("block", "callout_titles", ({ tokens }) => {
    for (const token of tokens) {
      if (token.type !== "container_callout_open") continue;
      const { callout, title } = containerBox(token.info, isData())!;
      token.meta = { callout, title: title || callout.name };
      token.info = "";
    }
  });
  const open = (tokens: Token[], index: number): string => {
    const { callout, title } = tokens[index]!.meta as { callout: Callout; title: string };
    return `<div class="${callout.classes}">${title && `<p class="${CLASSES.calloutTitle}">${md.utils.escapeHtml(title)}</p>`}\n`;
  };
  md.renderer.rules.container_callout_open = open;
  md.renderer.rules.admonition_open = open;
}
