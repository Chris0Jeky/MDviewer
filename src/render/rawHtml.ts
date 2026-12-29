import type { Token } from "markdown-it";

/**
 * Comments, and raw tags that take the rest of the document with them when they are left open: the HTML parser
 * takes what follows as text or sets it aside (`Fix the <title> tag.` hid everything after it), `<select>`
 * drops the tags in it, and `<video>`, `<audio>` and `<noscript>` are removed with all that is in them.
 */
const EVENT =
  /<!--(-?>)?|--!?>|<(\/?)(title|textarea|style|script|xmp|iframe|noembed|noframes|plaintext|template|select|video|audio|noscript)(?=[\s/>])/gi;

/** The ones with markup in them, which can hold each other and themselves. The others hold only text. */
export const LIVE = ["template", "select", "video", "audio", "noscript"];
/**
 * A notebook view writes this comment before each cell. No tag may reach over it: `<video>` in one cell and
 * `</video>` in another hid every cell between. Any document can hold it, where it only shows more tags as text.
 */
export const CELL_BOUNDARY = "<!-- mdviewer-cell-boundary -->";
/** The parser passes over these closing tags inside a paragraph that began within them. */
const NOT_FROM_PROSE = ["video", "audio", "noscript"];

interface RawEvent {
  token: Token;
  at: number;
  end: number;
  kind: string;
  /** `both` is `<!-->`: a whole comment, or the end of one that is already open. */
  role: "open" | "close" | "both";
  /** One paragraph (all its inline HTML) or one HTML block. */
  unit: number;
  inline: boolean;
}

/** Replace `at` to `end` in a token's content. */
interface Edit {
  at: number;
  end: number;
  text: string;
}

/**
 * Settle the raw HTML of a parsed document before it is rendered into one string and sanitized.
 *
 * - A tag or comment that is never closed is shown as text. In prose it must be closed in the same paragraph.
 *   In an HTML block it may also be closed further down (blank lines split a block), unless the same tag opens
 *   again first: then the closing tag belongs to that later one.
 * - Between the cells of a notebook view nothing is closed from another cell, and a closing tag that a cell never
 *   opened is shown as text as well.
 * - A tag cut off in the middle (`<div class='card`, then a blank line) is shown as text, with the opening tags
 *   after it in its block: the parser took all that follows, up to a next quote or `>`, for the rest of that tag.
 * - A closed comment is taken out. The sanitizer drops comments too, but as a guard against markup that changes
 *   when it is parsed again it also drops the whole paragraph or `<pre>` when its text holds something like `<b>`.
 *
 * This is not a security step: it only removes comments and turns `<` into `&lt;`, and everything still goes
 * through the sanitizer afterwards, which at worst sees more markup than before.
 */
export function settleRawHtml(tokens: Token[]): void {
  showPlaceholders(tokens);
  const events = rawEvents(tokens);
  const closedAt = rawClosings(events);
  const edits = new Map<Token, Edit[]>();
  const edit = (token: Token, change: Edit): void => {
    const list = edits.get(token);
    if (list) list.push(change);
    else edits.set(token, [change]);
  };
  const showAsText = ({ token, at, kind }: RawEvent): void => {
    const end = kind === "comment" ? at + 1 : tagEnd(token.content, at);
    edit(token, { at, end, text: token.content.slice(at, end).replaceAll("<", "&lt;") });
  };

  const cells = events.some((event) => event.kind === "cell");
  const live = new Map(LIVE.map((kind): [string, RawEvent[]] => [kind, []])); // the open ones
  let token: Token | undefined;
  let from = 0; // where the parser reads markup again: the start of the token, or the end of a tag
  let nextTag = -1; // the first tag from there on
  for (let index = 0; index < events.length; index++) {
    const event = events[index]!;
    for (const open of live.values()) {
      while (open.length && (event.kind === "cell" || (open.at(-1)!.inline && open.at(-1)!.unit !== event.unit))) showAsText(open.pop()!);
    }
    if (event.token !== token) {
      token = event.token;
      from = 0;
      nextTag = -1;
    }
    while (from <= event.at) {
      if (nextTag < from) {
        TAG.lastIndex = from;
        nextTag = TAG.exec(token.content)?.index ?? Infinity;
      }
      if (nextTag >= event.at) break;
      from = tagEnd(token.content, nextTag);
    }
    if (event.kind === "end") {
      if (from < Infinity) continue;
      const text = token.content.slice(nextTag).replace(/<(?!\/[a-z][^<>"']*>)/gi, "&lt;");
      edit(token, { at: nextTag, end: token.content.length, text });
    }
    if (from > event.at) continue; // in an attribute's value, such as `<a title="<title>">`

    const open = live.get(event.kind);
    if (open) {
      const opening = open.at(-1);
      if (event.role === "open") open.push(event);
      else {
        const closes = !event.inline || opening?.unit === event.unit || !NOT_FROM_PROSE.includes(event.kind);
        if (!(closes && open.pop()) && cells) showAsText(event);
      }
    } else if (event.role === "both") {
      edit(token, { at: event.at, end: event.end, text: "" });
    } else if (event.role === "open") {
      const closing = closedAt.get(event);
      if (closing === undefined) {
        showAsText(event);
        continue;
      }
      // Whatever stands before the closing tag is text to the parser, tags included.
      const close = events[closing]!;
      if (event.kind === "comment" && close.token === token) edit(token, { at: event.at, end: close.end, text: "" });
      index = closing;
      // Within one token the tag found last still counts: looking again after every comment is quadratic.
      if (token !== close.token) nextTag = -1;
      token = close.token;
      from = close.end;
    }
  }
  for (const open of live.values()) open.forEach(showAsText);

  for (const [target, list] of edits) {
    let done = 0;
    let settled = "";
    for (const { at, end, text } of list.sort((a, b) => a.at - b.at)) {
      if (at < done) continue; // a cut tag that nothing closes either
      settled += target.content.slice(done, at) + text;
      done = end;
    }
    target.content = settled + target.content.slice(done);
  }
}

/** Elements of HTML. A tag with another name is a placeholder (`git push <remote>`) or a type (`Array<T>`). */
const ELEMENTS = new Set(("a abbr acronym address area article aside audio b base basefont bdi bdo bgsound big blink blockquote body br button "
  + "canvas caption center cite code col colgroup command content data datalist dd del details dfn dialog dir div dl dt element em embed "
  + "fieldset figcaption figure font footer form frame frameset h1 h2 h3 h4 h5 h6 head header hgroup hr html i iframe image img input ins "
  + "kbd keygen label legend li link listing main map mark marquee menu menuitem meta meter nav nobr noembed noframes noscript object ol "
  + "optgroup option output p param picture plaintext portal pre progress q rb rp rt rtc ruby s samp script search section select shadow slot "
  + "small source spacer span strike strong style sub summary sup svg table tbody td template textarea tfoot th thead time title tr track tt "
  + "u ul var video wbr xmp math").split(" "));
/** They do something with no closing tag. */
const OPEN_ENDED = new Set("br hr wbr p li dt dd rb rp rt rtc".split(" "));
/** They have no closing tag, and without attributes they show nothing. */
const VOID = new Set("area base basefont bgsound embed frame image img input keygen link meta param source spacer track".split(" "));
/** They can go without a closing tag in the first element named, and mean nothing elsewhere. */
const PARTS = new Map(["table caption colgroup col thead tbody tfoot tr th td", "select optgroup option"]
  .flatMap(line => { const [whole = "", ...parts] = line.split(" "); return parts.map(part => [part, whole] as const); }));
/** `<input checked disabled>`, a tick box written by hand; `<input file>` is words. */
const BOX = /^<input(?:\s+(?:checked|disabled|readonly|required))+\s*\/?>$/i;
const LONE_TAG = /^\s*<\/?[a-z][^<>=]*(?<!\/)>\s*$/i;
const TAG_NAME = /^<(\/?)([a-z][^\s/>]*)/i;

/**
 * Show a tag in prose as text when it can only be words: the sanitizer took `<remote>`, `<your-name>` and `<T>` away,
 * and `Notes on <details>.` put the rest of the document into it. A tag with attributes (`<a name="x">`,
 * `<Icon name="x"/>`), one that is closed further down and any tag in an HTML block stay markup; but `<your-name>`
 * alone in its block is words too.
 */
export function showPlaceholders(tokens: Token[]): void {
  /** By name, the tags not closed yet: in prose (`null` for one that stays markup anyway), and how many in blocks. */
  const open = new Map<string, { prose: (Token | null)[]; blocks: number }>();
  /** Tags left alone because of an `<svg>` or `<table>` in prose before them, which can turn out to be a word itself. */
  const because = new Map<Token, Token[]>();
  const text = (token: Token): void => {
    for (const other of because.get(token) ?? []) text(other);
    because.delete(token);
    const shown = token.content.replaceAll("<", "&lt;");
    token.content = token.type === "html_block" ? `<p>${shown.trim()}</p>\n` : shown;
  };
  const inside = (name: string, token: Token | null): boolean => {
    const at = open.get(name);
    if (!at?.blocks && !at?.prose.length) return false;
    const opener = at.blocks ? null : at.prose[at.prose.length - 1];
    if (opener && token) { const list = because.get(opener); if (list) list.push(token); else because.set(opener, [token]); }
    return true;
  };
  const settle = (): void => {
    for (const { prose } of open.values()) for (const token of prose) if (token) text(token);
    open.clear();
  };
  /** `token` is the inline tag itself, or null for a tag in an HTML block. */
  const visit = (tag: string, token: Token | null): void => {
    const [, slash, written = ""] = TAG_NAME.exec(tag) ?? [];
    const name = written.toLowerCase();
    const known = ELEMENTS.has(name);
    if (!name || OPEN_ENDED.has(name)) return;
    if (VOID.has(name)) {
      if (token && !slash && !tag.includes("=") && !BOX.test(tag)) text(token);
      return;
    }
    const whole = PARTS.get(name);
    if (whole ? inside(whole, token) : !known && (inside("svg", token) || inside("math", token))) return; // drawings have names of their own
    let waiting = open.get(name);
    if (!waiting) open.set(name, waiting = { prose: [], blocks: 0 });
    if (slash) {
      // One in a block closes a block's first: the other was only a word in between.
      if (waiting.blocks && (!token || !waiting.prose.length)) waiting.blocks--;
      else if (waiting.prose.length) waiting.prose.pop();
      else if (token && !known) text(token);
    } else if (!token) waiting.blocks++;
    else if (!tag.endsWith("/>") || !tag.includes("=")) waiting.prose.push(tag.includes("=") ? null : token);
  };
  for (const block of tokens) {
    if (block.type === "html_block") {
      if (block.content.trim() === CELL_BOUNDARY) { settle(); continue; }
      if (LONE_TAG.test(block.content) && !ELEMENTS.has(TAG_NAME.exec(block.content.trim())![2]!.toLowerCase())) {
        visit(block.content.trim(), block);
        continue;
      }
      const html = block.content.replace(/<!--[^]*?(?:-->|$)/g, "");
      TAG.lastIndex = 0;
      for (let match = TAG.exec(html); match; match = TAG.exec(html)) {
        const end = tagEnd(html, match.index);
        visit(html.slice(match.index, Math.min(end, match.index + 40)), null);
        if (end === Infinity) break;
        TAG.lastIndex = end;
      }
    } else if (block.type === "inline") {
      // Around a task stands the label that the parser put there, not the writer.
      const task = block.children?.[1]?.content.startsWith('<input class="task-list-item-checkbox"') ? 1 : 0;
      for (const token of block.children?.slice(task, -task || undefined) ?? []) if (token.type === "html_inline") visit(token.content, token);
    }
  }
  settle();
}
/** Every opening and closing in the raw HTML, in document order. Only raw HTML reaches the page unescaped. */
function rawEvents(tokens: Token[]): RawEvent[] {
  const events: RawEvent[] = [];
  tokens.forEach((block, unit) => {
    const inline = block.type === "inline";
    // Not deeper than the direct children: an image's own children become its escaped alt text.
    for (const token of inline ? (block.children ?? []) : [block]) {
      if (token.type !== (inline ? "html_inline" : "html_block")) continue;
      if (!inline && token.content.trim() === CELL_BOUNDARY) {
        events.push({ token, at: 0, end: token.content.length, kind: "cell", role: "both", unit, inline });
        continue;
      }
      for (const match of token.content.matchAll(EVENT)) {
        const [found, wholeComment, slash, tag] = match;
        const role = wholeComment ? "both" : slash || found.endsWith(">") ? "close" : "open";
        const at = match.index;
        events.push({ token, at, end: at + found.length, kind: tag?.toLowerCase() ?? "comment", role, unit, inline });
      }
      const at = token.content.length;
      if (!inline) events.push({ token, at, end: at, kind: "end", role: "both", unit, inline }); // inline tags are whole
    }
  });
  return events;
}

/** The index of the event that closes each closed opening; read backwards, so linear on a hostile file. */
function rawClosings(events: RawEvent[]): Map<RawEvent, number> {
  const closedAt = new Map<RawEvent, number>();
  // Per kind: the nearest closing further down, and the last opening before that closing.
  const next = new Map<string, { close: number; open?: RawEvent }>();
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]!;
    if (event.role !== "open") {
      next.set(event.kind, { close: index });
      continue;
    }
    const ahead = next.get(event.kind);
    if (!ahead) continue;
    ahead.open ??= event;
    const near = events[ahead.close]!.unit === event.unit || (!event.inline && ahead.open.unit === event.unit);
    // Nothing closes <plaintext>, not even its own closing tag.
    if (near && event.kind !== "plaintext") closedAt.set(event, ahead.close);
  }
  return closedAt;
}

const TAG = /<\/?[a-z]/gi;
const VALUE_OR_END = /=\s*(?:"[^"]*"?|'[^']*'?)|>/g;

/** The end of the tag that starts at `at`, or Infinity without one; a `>` in a quoted value does not end it. */
export function tagEnd(html: string, at: number): number {
  VALUE_OR_END.lastIndex = at;
  for (let match = VALUE_OR_END.exec(html); match; match = VALUE_OR_END.exec(html)) {
    if (match[0] === ">") return match.index + 1;
  }
  return Infinity;
}
