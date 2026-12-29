/**
 * Footnotes through markdown-it-footnote, with two rules of our own. A regular expression is no note. And the plugin's `footnote_tail`, which moves
 * the notes to the end, copies the whole document once for every note. This one appends to it. The app's parser
 * (markdown.ts) and the actionable parser (actionable.ts) both use it.
 */

import type { MarkdownIt, Token } from "markdown-it";
import footnote from "markdown-it-footnote";

/** What the plugin's other rules leave in `env.footnotes`, in the order the notes are first cited. */
interface Notes {
  /** `[^label]` has a definition among the tokens; `^[text]` carries its own inline tokens. */
  list?: Array<{ label?: string; count?: number; content?: string; tokens?: Token[] }>;
}

/** `^[a-z]+$` in a regular expression, or `^[1]` as a citation. A note (`^[See the appendix.]`) is in words. */
const NO_NOTE = [
  /\^\[(?:\^|\d{1,3}(?:[,;–-]\d{1,3}){0,20}\]|(?:[^\]\s\p{L}\p{N}$\\`<(]|\w-\w|\\[^a-z\s]){0,20}(?:a-z|A-Z|0-9|\\[dsw])(?![a-z]{2}))/uy,
  /\^\[[^\]\s]{1,80}\](?:\+|\{\d)/y, // repeated
  /(?<![^\s"'`(/|=])\^\[[^\]\s]{1,80}\][*?$[]/y, // so is this, if no word stands before it that the note could be about
];

export function footnotes(md: MarkdownIt): void {
  md.use(footnote);
  md.inline.ruler.before("footnote_inline", "caret_bracket", (state, silent) => {
    if (state.src[state.pos] !== "^") return false;
    if (!NO_NOTE.some(pattern => { pattern.lastIndex = state.pos; return pattern.test(state.src); })) return false;
    if (!silent) state.pending += "^";
    state.pos++;
    return true;
  });
  md.core.ruler.at("footnote_tail", state => {
    const notes = (state.env as { footnotes?: Notes }).footnotes;
    if (!notes) return;
    const out: Token[] = [];
    const push = (type: string, tag: string, nesting: -1 | 0 | 1, fields: Partial<Token> = {}): void => {
      out.push(Object.assign(new state.Token(type, tag, nesting), fields));
    };

    // Take the definitions out. A definition can hold another one.
    const definitions = new Map<string, Token[]>();
    const outer: Token[][] = [];
    let current = out;
    for (const token of state.tokens) {
      if (token.type === "footnote_reference_open") {
        outer.push(current);
        current = [];
        definitions.set((token.meta as { label: string }).label, current);
      } else if (token.type === "footnote_reference_close") current = outer.pop()!;
      else current.push(token);
    }
    state.tokens = out;
    if (!notes.list) return;

    push("footnote_block_open", "", 1);
    notes.list.forEach(({ label, count, content, tokens }, id) => {
      push("footnote_open", "", 1, { meta: { id, label } });
      if (tokens) {
        push("paragraph_open", "p", 1, { block: true });
        push("inline", "", 0, { children: tokens, content: content! });
        push("paragraph_close", "p", -1, { block: true });
      } else for (const token of definitions.get(label!) ?? []) out.push(token);
      // The links back go inside the note's last paragraph.
      const last = out.at(-1)!.type === "paragraph_close" ? out.pop() : undefined;
      for (let subId = 0; subId < (count || 1); subId++) push("footnote_anchor", "", 0, { meta: { id, subId, label } });
      if (last) out.push(last);
      push("footnote_close", "", -1);
    });
    push("footnote_block_close", "", -1);
  });
}
