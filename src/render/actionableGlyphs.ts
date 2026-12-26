import type { MarkdownIt, Token } from "markdown-it";
import taskListPlugin from "markdown-it-task-lists";
import { MARK_LABELS, type Mark } from "./actionable";

/**
 * Every paragraph that opens a list item, as `[list, item, paragraph, text]`. The open lists are kept as
 * they come: looking back for the list of each item is quadratic on a long checklist.
 */
function* listItems(tokens: readonly Token[]): Generator<[Token, Token, Token, Token]> {
  const lists: Token[] = [];
  for (let index = 0; index < tokens.length; index++) {
    const { type } = tokens[index]!;
    if (type === "bullet_list_open" || type === "ordered_list_open") lists.push(tokens[index]!);
    else if (type === "bullet_list_close" || type === "ordered_list_close") lists.pop();
    else if (type === "inline" && tokens[index - 1]?.type === "paragraph_open" && tokens[index - 2]?.type === "list_item_open") {
      yield [lists.at(-1)!, tokens[index - 2]!, tokens[index - 1]!, tokens[index]!];
    }
  }
}

/**
 * GitHub task lists (`[ ]`, `[x]`) through markdown-it-task-lists, which looks back through the whole
 * document for the list of each task. So its rule is handed one item at a time, with the list right before it.
 */
export function taskLists(md: MarkdownIt): void {
  let mark: (state: { tokens: Token[]; Token: unknown }) => void = () => {};
  const catcher = { core: { ruler: { after: (_rule: string, _name: string, fn: typeof mark) => { mark = fn; } } } };
  taskListPlugin(catcher as unknown as MarkdownIt, { enabled: true, label: true });
  md.core.ruler.after("inline", "github-task-lists", ({ tokens, Token }) => {
    for (const item of listItems(tokens)) mark({ tokens: item, Token });
  });
}

/**
 * Static glyphs for the actionable marks and choices that GitHub task lists do not cover
 * (docs/design/ACTIONABLE_MARKDOWN.md): `[/]`, `[-]`, `[!]`, `[?]`, `( )` and `(x)` at the start
 * of a list item. `[ ]` and `[x]` stay with markdown-it-task-lists, so ordinary task lists
 * render exactly as before. Both the reader and the paginated output use this; neither
 * makes the glyphs interactive.
 */
const PREFIX = /^(?:\[([/!?-])\]|\(([ x])\))[ \t]/;
const CHOICE_LABELS = { " ": "Not selected", x: "Selected" } as const;

function addClass(token: Token, name: string): void {
  const current = token.attrGet("class");
  token.attrSet("class", current ? `${current} ${name}` : name);
}

export function actionableGlyphs(md: MarkdownIt): void {
  md.core.ruler.after("github-task-lists", "actionable-glyphs", state => {
    for (const [list, item, , inline] of listItems(state.tokens)) {
      const first = inline.children?.[0];
      const match = first?.type === "text" ? PREFIX.exec(first.content) : null;
      if (!match || !first) continue;
      const glyph = new state.Token("html_inline", "", 0);
      if (match[1]) {
        const mark = match[1] as Mark;
        glyph.content = `<span class="am-box" data-mark="${mark}" role="img" aria-label="${MARK_LABELS[mark]}"></span>`;
        if (mark === "-") addClass(item, "am-dropped");
      } else {
        const state = match[2] as " " | "x";
        glyph.content = `<span class="am-radio${state === "x" ? " am-checked" : ""}" role="img" aria-label="${CHOICE_LABELS[state]}"></span>`;
      }
      first.content = first.content.slice(match[0].length);
      inline.content = inline.content.slice(match[0].length);
      inline.children!.unshift(glyph);
      addClass(item, "task-list-item");
      addClass(item, "am-item");
      // The enclosing list drops its bullets, as GitHub does for task lists.
      if (!String(list.attrGet("class") ?? "").includes("contains-task-list")) addClass(list, "contains-task-list");
    }
  });
}
