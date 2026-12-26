/**
 * Attribute lists (`{#id .class key="v"}`) through markdown-it-attrs, for real lists only. The
 * plugin takes any text in braces at the end of a block, after inline code or markup, or in a
 * fence's info string, so `/users/{id}` or `{1, 2}` vanished from the page. Here a strict list is
 * given private delimiters, the plugin looks for those alone, and lists it did not use get their
 * braces back.
 */

import type { MarkdownIt } from "markdown-it";
import attrs from "markdown-it-attrs";

// Noncharacters: no real text holds them, and they are one unit each, so offsets stay the same.
const OPEN = "\uFDD0";
const CLOSE = "\uFDD1";

const VALUE = String.raw`(?:"[^"\\]*"|[^\s"'{}=<>\x60]+)`;
// Names that do something here. Any other `name=value` in braces is text (`{x=1}`).
const NAME = "title|lang|dir|style|width|height|align|valign|colspan|rowspan|start|reversed|target|rel|alt|role|(?:data|aria)-[a-z][a-z0-9-]*";
const ITEM = String.raw`(?:#[^\s"{}]+|\.-?[\p{L}_][\p{L}\p{N}_:-]*|id=(?:"[^\s"\\]+"|[^\s"'{}=<>\x60]+)|(?:${NAME})=${VALUE})`;
const LIST = String.raw`\{( *${ITEM}(?: +${ITEM})* *)\}`;
// `{{#each}}`, `${#list}` and `\{#x}` belong to other languages.
const ANYWHERE = new RegExp(String.raw`(?<![{$\\])${LIST}(?!\})`, "gu");
// A paragraph the plugin reads whole: a list alone, or a rule with one (`--- {.wide}`).
const WHOLE = new RegExp(String.raw`^((?: {0,3}[-*_]{3,} ?)?)${LIST}$`, "u");

export function attributeLists(md: MarkdownIt): void {
  // fenceAttrsOnPre would put a fence's own class before the highlighter's, and the parser keeps only
  // the first: the block loses its look (tests/e2e/fence-attributes.spec.ts).
  md.use(attrs, { leftDelimiter: OPEN, rightDelimiter: CLOSE, fenceAttrsOnPre: false });

  md.core.ruler.before("curly_attributes", "attribute_lists", ({ tokens }) => {
    const mark = (text: string): string => text.includes("{") ? text.replace(ANYWHERE, `${OPEN}$1${CLOSE}`) : text;
    for (const token of tokens) {
      token.info = mark(token.info);
      if (token.type !== "inline") continue;
      token.content = token.content.replace(WHOLE, `$1${OPEN}$2${CLOSE}`);
      for (const child of token.children ?? []) if (child.type === "text") child.content = mark(child.content);
    }
  });
  md.core.ruler.after("curly_attributes", "attribute_braces", ({ tokens }) => {
    const restore = (text: string): string => text.replaceAll(OPEN, "{").replaceAll(CLOSE, "}");
    for (const token of tokens) {
      token.info = restore(token.info);
      if (token.type !== "inline") continue;
      token.content = restore(token.content);
      for (const child of token.children ?? []) if (child.type === "text") child.content = restore(child.content);
    }
  });
}
