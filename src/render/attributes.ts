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
// Names that do something here, and `target`, common in documents written for other tools: it is read
// and dropped (links decide that themselves). Any other `name=value` in braces is text (`{x=1}`).
const NAME = "class|title|lang|dir|style|width|height|align|valign|colspan|rowspan|start|reversed|loading|target|rel|alt|role|(?:data|aria)-[a-z][a-z0-9-]*";
const ITEM = String.raw`(?:#[^\s"{}]+|\.-?[\p{L}_][\p{L}\p{N}_:-]*|id=(?:"[^\s"\\]+"|[^\s"'{}=<>\x60]+)|(?:${NAME})=${VALUE})`;
const list = (item: string): string => String.raw`\{( *${item}(?: +${item})* *)\}`;
// `{{#each}}`, `${#list}` and `\{#x}` belong to other languages.
const ANYWHERE = new RegExp(String.raw`(?<![{$\\])${list(ITEM)}(?!\})`, "gu");
// A line the plugin reads whole: a list alone, or a rule with one (`--- {.wide}`). Only there can a
// list reach an ordered list, so only there are `reversed` and `type=a` more than text.
const WHOLE = new RegExp(String.raw`^((?: {0,3}[-*_]{3,} ?)?)${list(String.raw`(?:${ITEM}|reversed|type=(?:"[aAiI1]"|[aAiI1]))`)}$`, "u");
const LEADING = new RegExp(`^${OPEN}([^${CLOSE}]*)${CLOSE}`);

export function attributeLists(md: MarkdownIt): void {
  // fenceAttrsOnPre would put a fence's own class before the highlighter's, and the parser keeps only
  // the first: the block loses its look (tests/e2e/fence-attributes.spec.ts).
  md.use(attrs, { leftDelimiter: OPEN, rightDelimiter: CLOSE, fenceAttrsOnPre: false, allowedAttributes: [/^(?!target$)/] });

  md.core.ruler.before("curly_attributes", "attribute_lists", ({ tokens }) => {
    const mark = (text: string): string => text.includes("{") ? text.replace(ANYWHERE, `${OPEN}$1${CLOSE}`) : text;
    const markLine = (text: string): string => text.replace(WHOLE, `$1${OPEN}$2${CLOSE}`);
    for (const token of tokens) {
      // `js{1,3}`, `r{echo=FALSE}`: what is in the braces is not part of the language.
      // Pandoc's `{.python .numberLines}` begins with the language.
      if (token.type === "fence") token.info = token.info.replace(/^(\s*[^\s{]+)(?=\{)/, "$1 ")
        .replace(/^\s*\{\s*\.([\w+#-]+)(\s[^{}]*)?\}\s*$/, (_, language: string, rest = "") => rest.trim() ? `${language} {${rest.trim()}}` : language);
      token.info = mark(token.info);
      if (token.type !== "inline") continue;
      token.content = markLine(token.content);
      token.children?.forEach((child, i, children) => {
        if (child.type !== "text") return;
        const line = children[i - 1]?.type === "softbreak" ? markLine(child.content) : null;
        // The plugin drops a whole line that starts and ends with a list: `{.a} and then {.b}`.
        child.content = line === null ? mark(child.content)
          : line === child.content ? mark(line).replace(LEADING, "{$1}") : line;
      });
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
