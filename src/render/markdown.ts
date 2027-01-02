/**
 * The MarkdownIt factory — assembles the full plugin stack and Shiki/KaTeX wiring.
 *
 * Plugin order is load-bearing: `attrs` and `anchor` run BEFORE `toc-done-right`, and all
 * three share one `SLUGIFY` so the auto-TOC links resolve to the exact heading ids `anchor`
 * emitted. Shiki is wired via `fromHighlighter` so `md.render()` stays synchronous (the
 * highlighter was awaited once, upstream). KaTeX is applied via `registerKatex` (math.ts).
 *
 * `renderMarkdown` runs the render and then does a best-effort scan of the produced HTML
 * for KaTeX error markers and unknown code-fence languages, surfacing them as warnings the
 * UI can aggregate into a banner without aborting the export.
 */

import MarkdownItCtor, { type MarkdownIt, type Token } from "markdown-it";
import anchor from "markdown-it-anchor";
import tocDoneRight from "markdown-it-toc-done-right";
import container from "markdown-it-container";
import { actionableGlyphs, taskLists } from "./actionableGlyphs";
import { cjkEmphasis } from "./cjkEmphasis";
import { attributeLists } from "./attributes";
import { codeTitle, labelLanguage } from "./codeLabels";
import { footnotes } from "./footnotes";
import { ALERT_MARKER, calloutOf, otherCallouts } from "./callouts";
import { fromHighlighter } from "@shikijs/markdown-it/core";
import {
  transformerNotationHighlight,
  transformerNotationDiff,
  transformerMetaHighlight,
} from "@shikijs/transformers";
import type { ShikiTransformer, BundledLanguage } from "shiki";
import type { HighlighterCore } from "shiki/core";
import type { Settings } from "../app/settings";
import { ATTRS, CLASSES } from "../app/dom";
import { PAGE_COMMENTS } from "./commentColors";
import { CODE_THEME_PAIRS, isSupportedLanguage, shikiLanguage } from "./highlight";
import { nameEmoji, nameEmojiInHtml } from "./emojiNames";
import { registerKatex, tagKatexErrors } from "./math";
import { settleRawHtml } from "./rawHtml";
import { sanitizeRenderedHtml } from "./sanitize";

export interface RenderWarning {
  /**
   * `content` covers document-level notices that are not a rendering failure — currently
   * only "the document is empty". It exists so such notices never have to masquerade as a
   * security/lang warning in the banner's aggregate summary.
   */
  kind: "math" | "diagram" | "lang" | "security" | "content";
  message: string;
}

/**
 * Slugify shared across anchor, toc-done-right, and our synthesized TOC fallback so every
 * heading id and every link target are produced by the identical function — the only way to
 * guarantee they match. The id is the heading text trimmed, lowercased, NFC-normalised,
 * whitespace-collapsed to hyphens and stripped to Unicode letters, marks, numbers, `_` and `-`
 * (emoji, punctuation and invisible bidi controls drop out). It is the DECODED id: fragments
 * in hrefs are percent-encoded by the browser and decoded again by `decodeURIComponent`, so
 * the id itself never contains `%`. ASCII headings slug exactly as before.
 */
export const SLUGIFY: (s: string) => string = (s: string): string => {
  const base = String(s)
    .trim()
    .toLowerCase()
    .normalize("NFC")
    .replace(/\s+/g, "-")
    // Emoji presentation selectors and the keycap mark are marks (\p{M}) but belong to the emoji.
    .replace(/[︎️⃣]/gu, "")
    .replace(/[^\p{L}\p{M}\p{N}_-]/gu, "");
  // A CSS id selector (used by our own resolvers and Paged.js's selectors) must not start with a digit or hyphen. Numbered headings like
  // "## 1. Introduction" would otherwise produce "#1-introduction", an invalid selector
  // that throws mid-pagination. Prefix those — and empty slugs — to stay query-safe.
  return base && /^[\p{L}_]/u.test(base) ? base : `sec-${base}`;
};

/**
 * The slug of a heading, or the first of `slug-1`, `slug-2`, ... that is not a key of `taken`. It goes on where the last
 * heading with the same text stopped. The plugins start again at 1 each time, which is quadratic on a changelog
 * with thousands of "Fixed" headings; they get an id that is free already.
 */
function freeSlugs(taken: object): (text: string) => string {
  const next = new Map<string, number>();
  return (text) => {
    const slug = SLUGIFY(text);
    let id = slug;
    let suffix = next.get(slug) ?? 1;
    while (Object.hasOwn(taken, id)) id = `${slug}-${suffix++}`;
    next.set(slug, suffix);
    return id;
  };
}

/** One spelling for a fragment and GitHub's id: lower case, NFC, no emoji selectors (some writers drop them). */
export const foldFragment = (s: string): string => s.toLowerCase().normalize("NFC").replace(/[\uFE0E\uFE0F\u20E3]/gu, "");

/**
 * The id GitHub gives a heading with this text, before it numbers repeats. Unlike `SLUGIFY` it keeps every
 * space, a leading one too (`🚀 Features` is `-features`), and adds no prefix.
 */
export const githubSlug = (s: string): string =>
  foldFragment(s).replace(/[^\p{L}\p{M}\p{Nd}\p{Pc} -]/gu, "").replace(/ /g, "-");

const typedText = (tokens: Token[]): string =>
  tokens.filter((t) => ["text", "text_special", "code_inline", "math_inline", "math_block"].includes(t.type)).map((t) => t.content).join("");

// What has to be typed again letter by letter keeps its signs: options of commands, paths, ranges.
/** Beside a number or alone, and not in `C++-style`, `g++-12` or the frame of a table drawn in signs. */
const PLUS_MINUS = /(?<![+\p{L}\p{N}])\+-(?=\s?[$€£.]?\d)|(?<=\d\s?)\+-(?=\s?\d)|(?<=\s)\+-(?=\s)/gu;
/** Three dots after a word, and not a path (`../docs`), a range (`0..n`, `main...dev`) or a spread (`...props`). */
const ELLIPSIS = /(?<![./\\])\.{3}(?![./\\\p{Script=Latin}\d_])/gu;
/** Between two words or numbers, and not the option of a command: `--help`, `"--all"`, `key=--value`. */
const DASH = /([\p{L}\p{M}\p{N}.,;:!?)\]%€£°”’»》」』]|[\p{L}\p{N}.,!?]["'])--(?=[\p{L}\p{N}("'“‘«《「『[$€£§°])/gu;
/** The same where the words before or after are in bold, code or a link of their own, or on the next line. */
const DASH_AT_START = /^--(?=[\p{L}\p{N}("'“‘«])/u;
const DASH_AT_END = /(?<=[\p{L}\p{M}\p{N}.,;:!?)\]%"'”’»])--$/u;

function dashesBesideMarks(children: Token[]): void {
  children.forEach((child, at) => {
    if (child.type !== "text" || !/^--|--$/.test(child.content)) return;
    const before = children[at - 1];
    const after = children[at + 1];
    const closed = before && (/_close$|^(?:code_inline|math_inline|footnote_ref)$/.test(before.type) || (before.type === "html_inline" && before.content.startsWith("</")));
    const opens = after && (/_open$|break$|^(?:code_inline|math_inline)$/.test(after.type) || (after.type === "html_inline" && !after.content.startsWith("</")));
    if (closed) child.content = child.content.replace(DASH_AT_START, "–");
    if (opens) child.content = child.content.replace(DASH_AT_END, "–");
  });
}

/**
 * Names of emoji (`:rocket:`), as on GitHub, and the typographer's replacements (dashes, ellipsis, `+-`, `(tm)`, long runs of `?`, `!` and `,`), as
 * markdown-it makes them but without `(c)` and `(r)`: in lettered lists and legal text those are letters.
 * A heading keeps GitHub's id for what was typed (`Step -- two`), which the page no longer shows.
 */
function replacements(md: MarkdownIt): void {
  md.core.ruler.at("replacements", ({ md: { options }, tokens }) => {
    if (!options.typographer) return;
    tokens.forEach((token, index) => {
      if (token.type === "html_block") token.content = nameEmojiInHtml(token.content, ATTRS.githubSlug, githubSlug);
      if (token.type !== "inline" || !token.children) return;
      const heading = tokens[index - 1]?.type === "heading_open" ? tokens[index - 1] : undefined;
      const typed = heading && githubSlug(typedText(token.children));
      let autolink = false;
      let code = 0; // raw `<code>` tags still open
      for (const child of token.children) {
        const tag = child.type === "html_inline" ? /^<(\/?)(?:code|pre|kbd|samp|tt)\b/i.exec(child.content) : null;
        if (tag) code = Math.max(0, code + (tag[1] ? -1 : 1));
        if (child.info === "auto") autolink = child.type === "link_open";
        if (child.type === "image") for (const word of child.children ?? []) if (word.type === "text") word.content = nameEmoji(word.content);
        if (child.type !== "text" || autolink) continue;
        child.content = (code ? child.content : nameEmoji(child.content))
          .replace(/\(tm\)/gi, "™")
          .replace(PLUS_MINUS, "±")
          .replace(ELLIPSIS, "…")
          .replace(/([?!])…/g, "$1..")
          .replace(/([?!]){4,}/g, "$1$1$1") // and a run of commas stays: `a,,b`
          .replace(/(^|[^-+|])---(?=[^-+|]|$)/gm, "$1—")
          .replace(/(^|\s)--(?=\s|$)/gm, "$1–")
          .replace(DASH, "$1–");
      }
      dashesBesideMarks(token.children);
      if (typed === undefined) return;
      // A formula or a footnote number is on the page in another form than its source.
      const differs = typed !== githubSlug(typedText(token.children)) || token.children.some((t) => /^(?:math_inline|math_block|footnote_ref)$/.test(t.type));
      if (differs) heading!.attrSet(ATTRS.githubSlug, typed);
      else if (token.children.some((t) => t.type === "html_inline")) heading!.attrSet(ATTRS.githubSlug, typed); // GitHub leaves `<remote>` out
    });
  });
}

/**
 * `www.example.com` is a link, as on GitHub: after a space, `(`, `*` or `_`. The parser's own guess at bare
 * addresses stays off, because it takes `setup.py` for one.
 */
function wwwLinks(md: MarkdownIt): void {
  md.linkify.add("www.", {
    validate: (text, at, linkify) => {
      const start = at - "www.".length;
      if (/[^\s(*_]/.test(text.slice(Math.max(start - 1, 0), start)) || !/^[\p{L}\p{N}]/u.test(text.slice(at, at + 2))) return 0;
      const address = linkify.re.get_relative_proto_validator();
      address.lastIndex = start;
      const match = address.exec(text);
      return match ? match[0].length - "www.".length : 0;
    },
    normalize: (match) => { match.url = `http://${match.url}`; },
  });
}

/**
 * `[render.ts:12](render.ts:12)`, as coding assistants point to a line of a file. Read as an address, what stands before
 * the colon is a scheme, and the sanitizer took it away. Not `example.com:8080`.
 */
const LINE_IN_FILE = /^[\w.-]+\.(?!(?:com|org|net|edu|gov|io|dev|app|local|localhost)\b)[a-z]\w*(?::\d+){1,2}$/i;

function fileLineLinks(md: MarkdownIt): void {
  const normalize = md.normalizeLink;
  md.normalizeLink = (url) => normalize(LINE_IN_FILE.test(url) ? `./${url}` : url);
}

/** Container-callout flavours; each becomes a `:::name` fenced block. */
const CALLOUTS = ["note", "tip", "warning", "danger"] as const;

/**
 * GitHub alert kinds (`> [!NOTE]` …), mapped onto callout visuals. IMPORTANT and
 * CAUTION have no `:::` flavour, so they keep their own class (`callout-important`,
 * `callout-caution`) plus the nearest existing family, and `data-alert` always
 * carries the literal GitHub type.
 */
const GITHUB_ALERTS = {
  note: { classes: ["note"], title: "Note" },
  tip: { classes: ["tip"], title: "Tip" },
  important: { classes: ["important", "warning"], title: "Important" },
  warning: { classes: ["warning"], title: "Warning" },
  caution: { classes: ["caution", "danger"], title: "Caution" },
} as const;
type GithubAlertKind = keyof typeof GITHUB_ALERTS;

/** Turns a quote into the box of its kind. */
function dress(open: Token, kind: string): void {
  open.attrJoin("class", calloutOf(kind)!.classes);
  open.attrSet("data-alert", kind);
  open.tag = "div";
}

/** The title is a flex row: its text goes into one element, or each word in bold is a column of its own. */
function wrapTitle(title: Token, TokenClass: new (type: string, tag: string, nesting: Token["nesting"]) => Token): void {
  title.children = [new TokenClass("callout_text_open", "span", 1), ...title.children!, new TokenClass("callout_text_close", "span", -1)];
}

/**
 * GitHub alerts: a blockquote whose first line is `[!NOTE]` (also TIP, IMPORTANT,
 * WARNING, CAUTION) becomes the same `.callout` shape as a `:::note` container —
 * a `<div>` with a `.callout-title` — with the marker (and the line break after
 * it) removed and the rest of the quote kept as the body, inline Markdown intact.
 * A body on the marker's own line (`> [!NOTE] text`) is kept too, but the title of
 * Obsidian's form is a paragraph of its own by now (`calloutTitles`). Ordinary
 * blockquotes, unknown markers, and markers that do not lead the quote's first
 * paragraph are untouched.
 */
function githubAlerts(md: MarkdownIt): void {
  md.core.ruler.push("github-alerts", (state) => {
    const tokens = state.tokens;
    // One forward pass into a new array: splicing the title into the shared array per
    // alert made a document of many alerts quadratic. Each blockquote_open pushes whether
    // it became an alert; its blockquote_close pops that, so nesting needs no search.
    const out: Token[] = [];
    const alertStack: boolean[] = [];
    for (let index = 0; index < tokens.length; index++) {
      const open = tokens[index]!;
      if (open.type === "blockquote_close" && alertStack.pop()) open.tag = "div";
      out.push(open);
      if (open.type !== "blockquote_open") continue; // `open` is any token until here
      alertStack.push(false);
      const titled = open.meta as { kind: string } | null;
      if (titled) {
        alertStack[alertStack.length - 1] = true;
        dress(open, titled.kind);
        wrapTitle(tokens[index + 2]!, state.Token);
        continue;
      }
      const inline = tokens[index + 2];
      if (tokens[index + 1]?.type !== "paragraph_open" || inline?.type !== "inline" || !inline.children) continue;

      const children = inline.children;
      let leading = 0;
      let prefix = "";
      while (children[leading]?.type === "text") {
        prefix += children[leading]!.content;
        leading++;
      }
      const match = ALERT_MARKER.exec(prefix);
      // The raw source must carry the marker too: an escaped `\[!NOTE]` or `&#91;!NOTE]`
      // decodes to the same text but is a quoted literal, not an alert.
      const callout = match && ALERT_MARKER.test(inline.content) ? calloutOf(match[1]!) : undefined;
      if (!match || !callout) continue;
      const kind = match[1]!.toLowerCase();
      const alert = Object.hasOwn(GITHUB_ALERTS, kind) ? GITHUB_ALERTS[kind as GithubAlertKind] : undefined;
      alertStack[alertStack.length - 1] = true;

      const rest = prefix
        .slice(match[0].length)
        .replace(/^[ \t]+/, "")
        .replace(/^\r?\n/, "");
      children[0]!.content = rest;
      for (let at = 1; at < leading; at++) children[at]!.content = "";
      if (!rest && (children[leading]?.type === "softbreak" || children[leading]?.type === "hardbreak")) {
        // Drop the emptied marker text and its line break: the body now starts on the next
        // source line, so keep the inline map in step for the reader's line-based field
        // labels and the actionable parser.
        children.splice(0, leading + 1);
        if (inline.map) inline.map = [inline.map[0] + 1, inline.map[1]];
      }
      inline.content = inline.content.replace(/^[ \t]*\[![a-z]+\][-+]?[ \t]*(?:\r?\n)?/i, "");

      dress(open, kind);

      const level = open.level + 1;
      const titleOpen = new state.Token("paragraph_open", "p", 1);
      titleOpen.block = true;
      titleOpen.level = level;
      titleOpen.attrSet("class", CLASSES.calloutTitle);
      const titleInline = new state.Token("inline", "", 0);
      titleInline.block = true;
      titleInline.level = level;
      titleInline.content = alert?.title ?? callout.name;
      const titleText = new state.Token("text", "", 0);
      titleText.content = titleInline.content;
      titleInline.children = [titleText];
      const titleClose = new state.Token("paragraph_close", "p", -1);
      titleClose.block = true;
      titleClose.level = level;
      out.push(titleOpen, titleInline, titleClose);

      // A marker-only first paragraph (a blank quote line follows it) is skipped so
      // no empty paragraph survives inside the callout.
      if (
        children.every((child) => child.type === "text" && !child.content.trim()) &&
        tokens[index + 3]?.type === "paragraph_close"
      ) {
        index += 3;
      }
    }
    state.tokens = out;
  });
}

/**
 * The plugin shape `md.use()` accepts. markdown-it 15 ships its own typings and, unlike the
 * old `@types/markdown-it`, no longer exports `PluginSimple`/`PluginWithParams`, so we name
 * that shape here for the one call site that has to cast into it.
 */
type MarkdownItPlugin<Params extends unknown[] = unknown[]> = (
  md: MarkdownIt,
  ...params: Params
) => void;

/** Line-numbers transformer: marks the `<pre>` so the CSS counter (shiki.css) activates. */
function lineNumbers(): ShikiTransformer {
  return {
    name: "line-numbers",
    pre(node) {
      this.addClassToHast(node, CLASSES.withLineNumbers);
    },
  };
}

/**
 * Keep aliases such as cs/js intact while matching preparation's label rules. A braced label
 * (`{python}`, `{.python}`, `{r, echo=FALSE}`) names its language when we bundle it, else nothing.
 */
function normalizeFenceLabel(language: string): string {
  const label = language.toLowerCase().replace(/^language-/, "");
  if (!label.startsWith("{")) return labelLanguage(label);
  const braced = /^\{\.?([a-z][^,}]*)/.exec(label)?.[1] ?? "";
  return isSupportedLanguage(braced) ? braced : "";
}

/**
 * The `{1,3-5}` of a fence as the block's own line numbers: the highlighter builds an array as long
 * as each range, so `{1-999999999}` would exhaust memory.
 */
function boundLineRanges(meta: string, code: string): string {
  return meta.replace(/\{([\d,-]+)\}/, (_, ranges: string) => {
    const total = code.split("\n").length;
    const lines = new Set<number>();
    for (const range of ranges.split(",")) {
      const [from = 0, to = from] = range.split("-").map(Number);
      for (let line = Math.max(from, 1); line <= Math.min(to, total); line++) lines.add(line);
    }
    return `{${[...lines].join(",")}}`;
  });
}

/** A title in a block's attribute list (`js {title="app.js"}`), which would only be a tooltip there. */
function takeTitle(token: Token): string | undefined {
  const title = String(token.attrGet("title") ?? "").trim();
  if (title) token.attrs = token.attrs!.filter(([name]) => name !== "title");
  return title || undefined;
}

function fenceLanguage(md: MarkdownIt, info: string): string {
  const decoded = md.utils.unescapeAll(info).trim().split(/\s+/, 1)[0] ?? "";
  return normalizeFenceLabel(decoded);
}

/**
 * Build a fully-configured MarkdownIt for the given highlighter + settings. The Shiki theme
 * pair and the line-numbers transformer are settings-dependent. Passing null keeps
 * fences escaped/plain; installMarkdownHighlighter can enable code on the same parser.
 */
export function createMarkdown(hl: HighlighterCore | null, settings: Settings): MarkdownIt {
  const md = new MarkdownItCtor({
    html: true, // required: KaTeX / Mermaid produce raw HTML
    linkify: true,
    typographer: true,
    langPrefix: "language-",
  });

  // The ids are the parse's own: the plugin keeps them in the environment, authored ones too.
  const headingSlugs = new WeakMap<object, ReturnType<typeof freeSlugs>>();
  let tocSlug = SLUGIFY; // counts afresh for each `[[toc]]`, below
  md.use(attributeLists)
    .use(anchor, {
      slugifyWithState: (text, { env }) => {
        const { slugs } = (env as { markdownItAnchor: { slugs: object } }).markdownItAnchor;
        const free = headingSlugs.get(slugs) ?? freeSlugs(slugs);
        headingSlugs.set(slugs, free);
        return free(text);
      },
      // A repeated authored id gets the next free suffix, like a generated one; the default throws.
      failOnNonUnique: false,
      permalink: anchor.permalink.headerLink({ safariReaderFix: true }),
      level: [1, 2, 3, 4],
    })
    .use(tocDoneRight, {
      slugify: (text: string) => tocSlug(text),
      level: [1, 2, 3],
      listType: "ul",
      containerClass: CLASSES.toc,
      // Marks the plugin's own list, so buildSource can pair its entries to headings by
      // position rather than treating it as a hand-written TOC.
      listClass: CLASSES.tocGenerated,
    })
    .use(footnotes);
  // `$<toc{...}>` JSON is merged over these options at render time; buildSource pairs the
  // marked list with h1-h3 by position, so inline `level` / `listClass` must not apply.
  const tocBody = md.renderer.rules.tocBody!;
  md.renderer.rules.tocBody = (tokens, idx, ...rest) => {
    const inline = (tokens[idx] as { inlineOptions?: Record<string, unknown> } | undefined)?.inlineOptions;
    if (inline) {
      delete inline.level;
      delete inline.listClass;
    }
    const used: Record<string, true> = {};
    const free = freeSlugs(used);
    tocSlug = (text) => {
      const id = free(text);
      used[id] = true;
      return id;
    };
    return tocBody(tokens, idx, ...rest);
  };
  md.use(taskLists)
    .use(actionableGlyphs)
    .use(githubAlerts)
    .use(fileLineLinks)
    .use(replacements)
    .use(wwwLinks)
    .use(cjkEmphasis);

  for (const name of CALLOUTS) {
    // @types/markdown-it-container bundles its own (older) markdown-it types, so the
    // plugin's `md` parameter is nominally a different MarkdownIt — cast to our plugin type.
    md.use(container as unknown as MarkdownItPlugin, name);
  }

  otherCallouts(md, () => !md.options.typographer); // off in a data file's view, see there
  registerKatex(md);

  if (hl) installMarkdownHighlighter(md, hl, settings);

  // Mermaid is diagram source and a math fence is display math (as on GitHub), never
  // syntax-grammar requests. The standard fence rule consults md.options.highlight when
  // Shiki is installed later.
  const codeFence = md.renderer.rules.fence;
  if (!codeFence) throw new Error("Markdown fence renderer is unavailable");
  md.renderer.rules.fence = (tokens, idx, options, env, self): string => {
    const token = tokens[idx];
    const language = fenceLanguage(md, token?.info ?? "");
    if (language === "mermaid") {
      return `<pre><code class="language-mermaid">${md.utils.escapeHtml(token?.content ?? "")}</code></pre>\n`;
    }
    if (language === "math") return md.renderer.rules.math_block!(tokens, idx, options, env, self);
    // Not in a data file's view: what stands after a fence there is ours.
    const title = md.options.typographer && token ? takeTitle(token) ?? codeTitle(md.utils.unescapeAll(token.info)) : undefined;
    const html = codeFence(tokens, idx, options, env, self);
    return title ? html.replace("<pre", () => `<pre data-title="${md.utils.escapeHtml(title)}"`) : html;
  };

  return md;
}

/**
 * Longer lines of code stay without colours: minified files, data in base64, a dump on one line. A single search of a
 * grammar's pattern over such a line can take seconds and cannot be stopped (Shiki's limit of time per line is checked
 * only between searches): `html2canvas.min.js` held the page for 47 s, 40 kB of base64 in a shell command for 34 s.
 */
export const MAX_COLOURED_LINE = 1_000;

/** Attach synchronous code highlighting to an existing parser without reparsing. */
export function installMarkdownHighlighter(
  md: MarkdownIt,
  hl: HighlighterCore,
  settings: Settings,
  /** A data document's readable view: code stays literal, so no `[!code …]` or meta directives. */
  literal = false,
  /** The reader passes `SCREEN_COMMENTS`; pages and PDF keep the themes' own colours where they can. */
  colorReplacements = PAGE_COMMENTS,
): void {
  const pair = CODE_THEME_PAIRS[settings.codeTheme];
  const transformers: ShikiTransformer[] = literal ? [] : [
    transformerNotationHighlight(),
    transformerNotationDiff(),
    transformerMetaHighlight(),
  ];
  if (settings.showLineNumbers) transformers.push(lineNumbers());

  md.use(
    // HighlighterCore is HighlighterGeneric<never,never>; fromHighlighter wants <any,any>.
    // The instance is compatible at runtime — cast to the expected parameter type.
    fromHighlighter(hl as Parameters<typeof fromHighlighter>[0], {
      themes: { light: pair.light, dark: pair.dark },
      defaultColor: "light", // inline light color → vector PDF is correct with zero extra CSS
      cssVariablePrefix: "--shiki-",
      // Spread: the plugin's type leaves these out, but it passes every option on to Shiki.
      ...{ colorReplacements, tokenizeMaxLineLength: MAX_COLOURED_LINE },
      transformers,
      // Unknown languages fall back to plain text instead of throwing. "text" is a
      // Shiki special language (always available); the option type only lists real
      // grammars, so cast.
      fallbackLanguage: "text" as unknown as BundledLanguage,
    }),
  );

  const shiki = md.options.highlight;
  if (!shiki) throw new Error("Markdown highlighter is unavailable");
  const highlight: typeof shiki = (code, language, attrs) => shiki(code, shikiLanguage(language), attrs);
  // markdown-it already decoded and separated this label from its metadata.
  // Normalize case/prefix here, without decoding twice or changing alias classes.
  md.options.highlight = (code, language, attrs) =>
    highlight(code, normalizeFenceLabel(language), boundLineRanges(attrs, code));
}

/** Actual parser-recognized fences, including nested quotes/lists/footnotes. */
export function parsedFenceLanguages(md: MarkdownIt, tokens: Token[]): string[] {
  const languages = new Set<string>();
  const visit = (items: Token[]): void => {
    for (const token of items) {
      if (token.type === "fence") {
        // Match markdown-it's fence renderer: decode escapes and character
        // references before separating the language from its metadata.
        const language = fenceLanguage(md, token.info);
        if (language) languages.add(language);
      }
      if (token.children) visit(token.children);
    }
  };
  visit(tokens);
  return [...languages];
}

/**
 * Render markdown to HTML and collect best-effort warnings.
 *
 * markdown-it + the plugins render synchronously and swallow recoverable errors (KaTeX with
 * `throwOnError:false`, Shiki with a text fallback), so we recover warnings by scanning: the
 * parsed fences for language ids we do not bundle, and the rendered HTML for KaTeX's
 * error markers. Each distinct issue is reported once.
 */
export function renderMarkdown(
  md: MarkdownIt,
  src: string,
): { html: string; warnings: RenderWarning[] } {
  const env = {};
  return renderMarkdownTokens(md, md.parse(src, env), env);
}

/** Render the exact tokens and environment from this parser's earlier parse. */
export function renderMarkdownTokens(
  md: MarkdownIt,
  tokens: Token[],
  env: Parameters<MarkdownIt["parse"]>[1],
): { html: string; warnings: RenderWarning[] } {
  settleRawHtml(tokens);
  const rawHtml = md.renderer.render(tokens, md.options, env);
  const sanitized = sanitizeRenderedHtml(rawHtml);
  // Normalise KaTeX's two failure shapes into one detectable marker (class + title) before
  // anything reads the output. Purely additive markup: no layout step is affected.
  const math = tagKatexErrors(sanitized.html);
  const warnings: RenderWarning[] = [];

  if (sanitized.removedCount > 0) {
    warnings.push({
      kind: "security",
      message: `Blocked ${sanitized.removedCount} unsafe HTML ${
        sanitized.removedCount === 1 ? "item" : "items"
      } or remote-resource ${sanitized.removedCount === 1 ? "reference" : "references"}.`,
    });
  }

  // Inspect tokens, not fence-shaped text inside code/HTML examples.
  for (const lang of parsedFenceLanguages(md, tokens)) {
    if (!isSupportedLanguage(lang)) {
      warnings.push({
        kind: "lang",
        message: `Code language "${lang}" is not bundled; rendered as plain text.`,
      });
    }
  }

  // KaTeX errors: detect the class `tagKatexErrors` just guaranteed, never a colour
  // literal — the old hex string-match broke silently on an errorColor change and
  // false-positived on any user HTML that happened to contain the same hex.
  if (math.count > 0) {
    warnings.push({
      kind: "math",
      message:
        math.count === 1
          ? "One math expression could not be parsed and is shown in red."
          : `${math.count} math expressions could not be parsed and are shown in red.`,
    });
  }

  return { html: math.html, warnings };
}
