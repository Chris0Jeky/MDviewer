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
