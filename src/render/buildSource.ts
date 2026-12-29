/**
 * Build the pagination source fragment from rendered HTML.
 *
 * This is step 3 of the load-bearing render order: it takes the synchronous markdown-it
 * HTML and prepares it for Paged.js by (a) wrapping it in the `.doc` root that carries the
 * document typography tokens, (b) normalising / synthesizing the table-of-contents `nav.toc`
 * so the paged TOC gets its page numbers, and (c) moving the notes that can float out of
 * markdown-it's end-of-document footnote section into inline `float:footnote` spans, so each
 * sits at the bottom of the page where it is referenced.
 *
 * It must NOT trigger layout — Mermaid (step 4) and font/image settling (step 5) still run
 * before pagination. `awaitFontsAndImages` is the step-5 helper and lives here too.
 */

import type { Settings } from "../app/settings";
import { DOC_FONT_STACKS } from "../app/settings";
import { ATTRS, CLASSES } from "../app/dom";
import { foldFragment, githubSlug, SLUGIFY } from "./markdown";
import { applyDirection } from "./direction";

/**
 * Outermost blocks whose identity must survive Paged.js cloning/splitting.
 * Deliberately NOT included: `li`. List items fragment across pages like
 * paragraphs (print.css gives them orphans/widows instead of break-inside:
 * avoid), so stamping them would assert a keep-whole promise the fragmenter no
 * longer makes. Nested atomics inside an item are still stamped and protected.
 */
export const ATOMIC_BLOCK_SELECTOR = [
  "pre",
  ".shiki",
  "figure.code-figure",
  "figure.mermaid-figure",
  "figure",
  "img",
  "svg",
  "table",
  "tr",
  "td",
  "th",
  ".callout",
  ".callout-note",
  ".callout-tip",
  ".callout-warning",
  ".callout-danger",
  ".callout-important",
  ".callout-caution",
  ".katex-display",
  "blockquote",
].join(",");

/**
 * Give each source atomic block a stable identity before pagination. Paged.js
 * copies data attributes into page fragments, letting E2E detect one logical
 * short block incorrectly cloned across multiple pages.
 */
export function stampAtomicBlocks(root: ParentNode): number {
  // A subtree inside a protected block has no outermost candidates of its own.
  // Use nodeType rather than instanceof for elements from another document/realm.
  if ((root as Node).nodeType === Node.ELEMENT_NODE && (root as Element).closest(ATOMIC_BLOCK_SELECTOR)) return 0;
  let outer: Element | null = null;
  let count = 0;
  // querySelectorAll returns document order. Descendants of the last retained
  // root are contiguous; no other retained root can contain the next candidate.
  for (const element of root.querySelectorAll<HTMLElement>(ATOMIC_BLOCK_SELECTOR)) {
    if (outer?.contains(element)) continue;
    element.dataset.mdvAtomicId = `atomic-${++count}`;
    outer = element;
  }
  return count;
}

/**
 * Parse `html` into a `.doc` root inside a DocumentFragment and apply the TOC + footnote
 * transforms. The returned fragment is the pristine, layout-free source Paged.js paginates.
 * `keepFolds` leaves closed `<details>` closed, for a view that folds things on purpose.
 */
export function buildPaginationSource(html: string, settings: Settings, keepFolds = false): DocumentFragment {
  const fragment = document.createDocumentFragment();
  const doc = document.createElement("div");
  doc.className = CLASSES.doc;

  // Typography tokens consumed by document.css and the paged stylesheet. We set both the
  // canonical `data-doc-font` hook (which document.css keys on) and an inline
  // `--doc-font-family` custom property so the typography is correct regardless of which
  // cascade path wins (and so the fragment is self-describing for the export canvas path).
  doc.setAttribute("data-doc-font", settings.docFont);
  doc.style.setProperty("--doc-font-family", DOC_FONT_STACKS[settings.docFont]);
  doc.style.setProperty("--doc-font-size", `${settings.fontSizePt}pt`);
  doc.setAttribute(ATTRS.codeTheme, settings.codeTheme);

  doc.innerHTML = html;
  fragment.appendChild(doc);
  // The paper is light, whatever the app's theme.
  doc.querySelectorAll(`:is(img, a).${CLASSES.themeDarkOnly}`).forEach((image) => image.remove());
  if (!keepFolds) unfold(doc);

  // Order matters: point section links at their headings, synthesize/normalise the TOC against the freshly-parsed heading ids
  // first, then relocate footnotes (which removes the end-of-doc section).
  retargetSectionLinks(doc);
  settleLinks(doc);
  injectToc(doc, settings);
  transformFootnotesToInline(doc);
  // Last, so the contents and the notes at the page foot get their direction too.
  applyDirection(doc);

  return fragment;
}

/** Nobody can open a closed section on paper, so the pages show every one of them open. */
function unfold(root: ParentNode): void {
  for (const section of root.querySelectorAll("details")) {
    section.open = true;
    section.removeAttribute("name"); // of a group with one name, a browser keeps only one open
    section.setAttribute(ATTRS.unfolded, "");
  }
}

/** An address of its own, not one the browser would complete with the app's (`docs/a.md`, `/a`, `https:a`). */
const FULL_ADDRESS = /^(?:(?!https?:(?!\/\/))[a-z][a-z0-9+.-]*:|\/\/)/i;

/**
 * The preview is part of the app, so a link to elsewhere opens a new tab. A link to a file beside the
 * document would lead to that path on MDviewer's own website, in the saved PDF too: it keeps its address
 * in `data-local-href`, for the host that can open it or the message that says why not (`Canvas.ts`).
 */
function settleLinks(root: ParentNode): void {
  for (const link of root.querySelectorAll("a[href], area[href]")) {
    const href = link.getAttribute("href")!.trim();
    if (href.startsWith("#")) continue;
    if (FULL_ADDRESS.test(href)) {
      link.setAttribute("target", "_blank");
      link.setAttribute("rel", "noopener noreferrer");
      continue;
    }
    link.removeAttribute("href");
    link.setAttribute(ATTRS.localHref, href);
    // What an address gave it: a place in the tab order and its role.
    link.setAttribute("tabindex", "0");
    link.setAttribute("role", "link");
  }
}

interface Note {
  item: HTMLLIElement;
  number: number;
  id: string;
}

const BACKREF_SELECTOR = `a.${CLASSES.footnoteBackref}`;

/**
 * Every link that cites a note: `<sup class="footnote-ref"><a href="#fn1" id="fnref1">[1]</a></sup>`. In a
 * heading the parser takes the link out of its `<sup>`, because it sits in the heading's own permalink. The
 * same happens inside a raw HTML link. `footnoteLinks.ts` and `footnoteMarkers.ts` look for the same links.
 */
const CITATION_SELECTOR = "sup.footnote-ref a, a.footnote-ref, a[id^='fnref'][href^='#fn']";

/**
 * Move notes from markdown-it-footnote's end-of-document `<section class="footnotes">` to where they are
 * cited, as inline `<span class="footnote">` floats. Paged.js's `float: footnote` (from the paged stylesheet)
 * then drops each one to the bottom of its page.
 *
 * Only a note of plain paragraphs moves, their line ends kept as line breaks: the float is a span inside a
 * paragraph, which cannot hold a list, a table or code. It moves to its first citation in the text. One cited
 * only in a heading or in another note has no such place (a float cannot hold a float, and a heading's text is
 * the running header). A note that cannot move stays in the section, with its number and working links.
 */
export function transformFootnotesToInline(root: ParentNode): void {
  const section = root.querySelector(`section.${CLASSES.footnotes}`);
  if (!section) return;

  // markdown-it-footnote emits: <li id="fn1" class="footnote-item"><p>…<a class="footnote-backref">↩</a></p></li>
  const notes = new Map<string, Note>();
  for (const item of section.querySelectorAll<HTMLLIElement>("li.footnote-item, li[id^='fn']")) {
    if (item.id) notes.set(item.id, { item, number: notes.size + 1, id: item.id });
  }

  // A heading may have taken a note's id. Rename the note, with every link to it; never the heading.
  const occupiedIds = new Set(Array.from(root.querySelectorAll<HTMLElement>("[id]"))
    .filter((element) => !section.contains(element)).map((element) => element.id));
  for (const [original, note] of notes) {
    let suffix = 0;
    while (occupiedIds.has(note.id)) note.id = `${original}-footnote-${++suffix}`;
    occupiedIds.add(note.id);
    note.item.id = note.id;
  }

  // Every citation is re-pointed, but only one float is made per NOTE. A footnote cited twice renders two call
  // markers ([1] and [1:1]) that both point at #fn1; a float for each would print the same text twice at the
  // page foot. A repeat citation on a later page still reads as "see note n".
  const places = new Map<HTMLElement, Note>();
  const placed = new Set<string>();
  for (const link of root.querySelectorAll<HTMLAnchorElement>(CITATION_SELECTOR)) {
    const note = notes.get((link.getAttribute("href") ?? "").slice(1));
    if (!note) continue;
    link.setAttribute("href", `#${note.id}`);
    if (placed.has(note.id) || section.contains(link) || link.closest("h1, h2, h3, h4, h5, h6")) continue;
    placed.add(note.id);
    // The float goes after the whole marker, so that Paged.js anchors it to the citing page.
    places.set(link.closest<HTMLElement>("sup.footnote-ref") ?? link, note);
  }

  let moved = 0;
  for (const [marker, { item, number, id }] of places) {
    const content = plainNote(item);
    if (!content) continue;
    const span = document.createElement("span");
    span.className = CLASSES.footnote;
    // The list item is removed below. Its id moves along, so every citation still has a destination.
    span.id = id;
    // Paged.js numbers floats by counting them, which is off as soon as one note stays behind.
    span.setAttribute("style", `counter-set: footnote-marker ${number}`);
    span.innerHTML = content;
    marker.insertAdjacentElement("afterend", span);
    item.remove();
    moved++;
  }

  if (moved === 0) return;
  if (moved === notes.size) section.remove();
  // The list would number what is left from 1 again.
  else for (const { item, number } of notes.values()) item.value = number;
}

/** The note as inline HTML without its (now meaningless) back links, or null when it is more than paragraphs. */
function plainNote(item: HTMLElement): string | null {
  const note = item.cloneNode(true) as HTMLElement;
  note.querySelectorAll(BACKREF_SELECTOR).forEach((link) => link.remove());
  const blocks = Array.from(note.childNodes).filter((node) => node instanceof Element || node.textContent?.trim());
  const paragraphs = blocks.filter((node): node is HTMLParagraphElement => node instanceof HTMLParagraphElement);
  // A paragraph with a class is a display equation: fine as the whole note, not in the middle of one.
  if (paragraphs.length < blocks.length || (paragraphs.length > 1 && paragraphs.some((p) => p.className))) return null;
  return paragraphs.map((paragraph) => paragraph.innerHTML.trim()).filter(Boolean).join("<br>") || null;
}

/**
 * Ensure a `nav.toc` with `a.toc-link` anchors exists when `settings.showToc`, and remove
 * any TOC when it is off.
 *
 * markdown-it-toc-done-right emits a `<nav class="toc">` (or a bare `.toc` list) wherever the
 * source had `[[toc]]`. When present we normalise it in place — the author chose where it
 * goes: wrap in `nav.toc` if needed, tag each intra-document link with `a.toc-link` so the
 * TOC row styling and page number apply, wrap each title in `span.toc-text`, and
 * re-point each entry at the heading it names (see `retargetTocLinks`).
 * When the source had no `[[toc]]` marker, we synthesize a TOC from the rendered h1–h3 ids
 * (the very ids markdown-it-anchor produced) and insert it immediately AFTER the first `h1`
 * (top of the document when there is no h1).
 */
export function injectToc(root: ParentNode, settings: Settings): void {
  const existing = findTocElement(root);

  if (!settings.showToc) {
    if (existing) (existing.closest("nav.toc") ?? existing).remove();
    return;
  }

  if (existing) {
    normalizeToc(existing, root);
    return;
  }

  // No [[toc]] in source → synthesize from headings.
  const nav = buildTocFromHeadings(root);
  if (!nav) return;

  // Deterministic placement rule: a SYNTHESIZED TOC goes immediately AFTER the document's
  // first <h1> (the title), so the reader sees title → contents → body. Only when there is
  // no h1 at all does it go to the top of the document. An author-placed `[[toc]]` marker
  // always wins — that path returns above via normalizeToc.
  const title = root.querySelector("h1");
  if (title) {
    title.after(nav);
    return;
  }
  const firstChild = (root as Element).firstElementChild;
  if (firstChild) firstChild.before(nav);
  else (root as Element).append(nav);
}

/** Locate the toc-done-right output: a `nav.toc`, or a bare list carrying the `.toc` class. */
function findTocElement(root: ParentNode): Element | null {
  return root.querySelector(`nav.${CLASSES.toc}, .${CLASSES.toc}`);
}

/**
 * Point a `#x` link that leads nowhere at the heading GitHub gives the id `x`: `#1-set-up` for `## 1. Set up`,
 * `#-features` for `## 🚀 Features`. GitHub numbers all six levels and raw HTML headings in one count. A
 * link whose target exists is never changed. A heading without an id of its own gets an empty `<span id>`
 * instead of one, so the contents list and the outline stay as they were.
 *
 * Linear in links and headings; `suffix` only ever grows, so finding free ids is too.
 */
export function retargetSectionLinks(
  root: ParentNode,
  /** The links to point; a link from another document is passed in, as `#x`. */
  links: readonly HTMLAnchorElement[] | NodeListOf<HTMLAnchorElement> = root.querySelectorAll<HTMLAnchorElement>("a[href^='#']:not(.header-anchor)"),
): void {
  if (links.length === 0) return;
  const taken = new Set(Array.from(root.querySelectorAll("[id]"), (el) => el.id));
  for (const el of root.querySelectorAll("a[name]")) taken.add(el.getAttribute("name")!);

  let headings: Map<string, Element> | undefined;
  let suffix = 0;
  for (const link of links) {
    const raw = link.getAttribute("href")!.slice(1);
    let fragment: string;
    try {
      fragment = decodeURIComponent(raw);
    } catch {
      continue; // undecodable: leave it as authored
    }
    // `#top` is the start of the page to a browser when nothing has that id.
    if (!fragment || taken.has(fragment) || taken.has(raw) || fragment.toLowerCase() === "top") continue;
    headings ??= githubHeadings(root);
    const heading = headings.get(foldFragment(fragment));
    if (!heading) continue;
    let id = heading.id || heading.querySelector(`:scope > span[${ATTRS.githubSlug}]`)?.id;
    if (!id) {
      const base = SLUGIFY(fragment);
      for (id = base; taken.has(id); ) id = `${base}-${++suffix}`;
      taken.add(id);
      const target = document.createElement("span");
      target.id = id;
      target.setAttribute(ATTRS.githubSlug, "");
      heading.prepend(target);
    }
    link.setAttribute("href", `#${id}`);
  }
}

/** A heading's text without the reader's buttons in it: one says "Copied" once it was pressed. */
function ownText(heading: Element): string {
  if (!heading.querySelector("button")) return heading.textContent ?? "";
  const copy = heading.cloneNode(true) as Element;
  copy.querySelectorAll("button").forEach((button) => button.remove());
  return copy.textContent ?? "";
}

/** Every heading by the id GitHub gives it: a repeated one counts on until the id is new, as github-slugger does. */
function githubHeadings(root: ParentNode): Map<string, Element> {
  const bySlug = new Map<string, Element>();
  const seen = new Map<string, number>(); // the last number each text got
  for (const heading of root.querySelectorAll("h1, h2, h3, h4, h5, h6")) {
    const base = heading.getAttribute(ATTRS.githubSlug) ?? githubSlug(ownText(heading));
    let slug = base;
    let count = seen.get(base) ?? 0;
    while (bySlug.has(slug)) slug = `${base}-${++count}`;
    seen.set(base, count);
    bySlug.set(slug, heading);
  }
  return bySlug;
}

/**
 * Re-point a TOC's entries at the headings they stand for.
 *
 * GENERATED (`[[toc]]`, recognised by the `ul.toc-generated` list the plugin emits through
 * its `listClass` option): markdown-it-toc-done-right lists every Markdown h1–h3 heading in
 * document order, but slugifies their text among h1–h3 alone, so its hrefs drift from the
 * ids markdown-it-anchor gave the headings (an h4 sharing the text takes the base slug, an
 * authored `{#id}` replaces it, a footnote marker or math is in the heading text but not in
 * the entry). So the nth entry is pointed at the nth Markdown h1–h3 heading (one carrying
 * anchor's permalink; raw-HTML headings get no entry). When the two counts differ (a
 * raw-HTML heading carrying its own `a.header-anchor`, or headings dropped after render),
 * the pairing is unknown and every href is left as emitted.
 *
 * HAND-WRITTEN (any other TOC): a link whose href already resolves to an element in the
 * document is left exactly as authored, even when another entry uses the same target or it
 * targets an h4 or a non-heading. Only a link whose href resolves to nothing is re-pointed,
 * by its text, at the first h1–h3 heading with that text that no other entry targets.
 *
 * Linear in headings and entries: ids and texts are indexed once, a cursor walks each text.
 */
export function retargetTocLinks(root: ParentNode): void {
  const tocEl = findTocElement(root);
  if (!tocEl) return;
  retargetTocIntoHeadings(tocEl.closest(`nav.${CLASSES.toc}`) ?? tocEl, root);
}

function retargetTocIntoHeadings(nav: Element, root: ParentNode): void {
  const links = Array.from(nav.querySelectorAll<HTMLAnchorElement>("a[href^='#']"));
  const headings = Array.from(
    root.querySelectorAll<HTMLElement>("h1[id], h2[id], h3[id]"),
  ).filter((h) => h.id && !h.closest(`nav.${CLASSES.toc}`) && !nav.contains(h));

  if (nav.querySelector(`ul.${CLASSES.tocGenerated}`)) {
    const markdown = headings.filter((h) => h.querySelector(HEADER_ANCHOR_SELECTOR));
    if (markdown.length !== links.length) return;
    links.forEach((link, index) => {
      const heading = markdown[index]!;
      link.setAttribute("href", `#${heading.id}`);
      // The plugin takes a heading's plain text only: "Case" for `Case $n = 1$`.
      if (heading.querySelector(".katex")) link.textContent = headingText(heading);
    });
    return;
  }

  const ids = new Set(Array.from(root.querySelectorAll("[id]"), (el) => el.id));
  const fragment = (link: HTMLAnchorElement): string | null => {
    try {
      return decodeURIComponent((link.getAttribute("href") ?? "").slice(1));
    } catch {
      return null; // undecodable: leave it as authored
    }
  };
  const broken = links.filter((link) => {
    const id = fragment(link);
    return id !== null && id !== "" && !ids.has(id);
  });
  if (broken.length === 0) return;

  const taken = new Set(links.map(fragment));
  const byText = new Map<string, { list: HTMLElement[]; next: number }>();
  for (const heading of headings) {
    const text = headingText(heading);
    const bucket = byText.get(text);
    if (bucket) bucket.list.push(heading);
    else byText.set(text, { list: [heading], next: 0 });
  }
  for (const link of broken) {
    const bucket = byText.get(headingText(link));
    if (!bucket) continue;
    while (bucket.next < bucket.list.length && taken.has(bucket.list[bucket.next]!.id)) bucket.next++;
    const heading = bucket.list[bucket.next];
    if (!heading) continue;
    taken.add(heading.id);
    link.setAttribute("href", `#${heading.id}`);
  }
}

/**
 * Whether Paged.js's `target-counter` could look this href up. It ran
 * `querySelector(querySelectorEscape(href))`, and that escape treats index 0 (here the `#`)
 * as the first character, so an id starting with a digit, `-` and a digit, or a lone `-`
 * (and an empty `#`) stayed an invalid selector and threw mid-pagination; it also passed `#`
 * through, so any `#` after index 0 started a second, invalid id selector. cssBuilder no
 * longer emits `target-counter` (#202), so this guard is now conservative. Such a link keeps
 * its href but not `a.toc-link`, so it still works as a link but loses its page number and
 * the TOC row styling (flex row, dot leader).
 */
function pagedSafeTocHref(href: string | null): boolean {
  return !/^#(?:\d|-\d|-?$)/.test(href ?? "") && !(href ?? "").includes("#", 1);
}

/**
 * Normalise an existing TOC: ensure it is wrapped in `nav.toc`, and stamp every in-document
 * anchor with the `toc-link` class so the TOC row styling and page number target it.
 */
function normalizeToc(tocEl: Element, root: ParentNode): void {
  let nav: Element;
  if (tocEl.matches(`nav.${CLASSES.toc}`)) {
    nav = tocEl;
  } else if (tocEl.closest(`nav.${CLASSES.toc}`)) {
    nav = tocEl.closest(`nav.${CLASSES.toc}`)!;
  } else {
    // Bare `.toc` list (no nav wrapper) — wrap it.
    const wrapper = document.createElement("nav");
    wrapper.className = CLASSES.toc;
    tocEl.replaceWith(wrapper);
    wrapper.appendChild(tocEl);
    nav = wrapper;
  }
  // The nav itself must carry the toc class even if only the inner list did.
  nav.classList.add(CLASSES.toc);

  retargetTocIntoHeadings(nav, root);

  nav.querySelectorAll<HTMLAnchorElement>("a[href^='#']").forEach((a) => {
    if (pagedSafeTocHref(a.getAttribute("href"))) a.classList.add(CLASSES.tocLink);
    wrapTocTitle(a);
  });
}

/**
 * Put the entry title in its own `span.toc-text` so the dot-leader row has three real flex
 * items (title | leader | page number). Without it the leader-less fallback has nothing to
 * grow and the dots run past the page number. Idempotent.
 */
function wrapTocTitle(link: HTMLAnchorElement): void {
  if (link.querySelector(`:scope > .${CLASSES.tocText}`)) return;
  const span = document.createElement("span");
  span.className = CLASSES.tocText;
  // Move the link's own content (text and any inline markup) into the span. Nested
  // sub-lists are siblings of the link, so nothing structural is captured here.
  span.append(...Array.from(link.childNodes));
  link.appendChild(span);
}

/**
 * Synthesize `nav.toc > ol > li > a.toc-link[href="#id"] > span.toc-text` from the h1–h3 ids.
 * Returns null when there are no usable headings. Headings are nested by level so the TOC
 * mirrors document structure; the header-anchor permalink (if any) is ignored — we link to
 * the heading id directly.
 */
function buildTocFromHeadings(root: ParentNode): Element | null {
  const headings = Array.from(
    root.querySelectorAll<HTMLElement>("h1[id], h2[id], h3[id]"),
  ).filter((h) => !h.closest(`nav.${CLASSES.toc}`));
  if (headings.length === 0) return null;

  const nav = document.createElement("nav");
  nav.className = CLASSES.toc;

  const rootList = document.createElement("ol");
  nav.appendChild(rootList);

  // Stack of (level, list) to nest sub-headings under their parents.
  const stack: Array<{ level: number; list: HTMLOListElement }> = [{ level: 0, list: rootList }];

  for (const heading of headings) {
    const id = heading.getAttribute("id");
    if (!id) continue;
    const level = Number(heading.tagName.slice(1)); // 1 | 2 | 3

    // Pop deeper/equal levels so we attach under the right parent.
    while (stack.length > 1 && stack[stack.length - 1]!.level >= level) {
      stack.pop();
    }
    const parent = stack[stack.length - 1]!;

    const li = document.createElement("li");
    const a = document.createElement("a");
    a.setAttribute("href", `#${id}`);
    if (pagedSafeTocHref(`#${id}`)) a.className = CLASSES.tocLink;
    const text = document.createElement("span");
    text.className = CLASSES.tocText;
    text.textContent = headingText(heading);
    a.appendChild(text);
    li.appendChild(a);
    parent.list.appendChild(li);

    // Open a nested list for any deeper headings that follow.
    const subList = document.createElement("ol");
    li.appendChild(subList);
    stack.push({ level, list: subList });
  }

  // Drop empty nested lists left behind by leaf headings.
  nav.querySelectorAll("ol:empty").forEach((ol) => ol.remove());

  return nav;
}

const HEADER_ANCHOR_SELECTOR = `a.${CLASSES.headerAnchor}, a.header-anchor`;

/**
 * Heading text for a contents entry: without footnote numbers and without a permalink glyph.
 *
 * markdown-it-anchor has two permalink families and they need opposite treatment:
 *
 *  - WRAPPER styles — `permalink.headerLink()`, which is what `createMarkdown` configures — put the heading
 *    text in `a.header-anchor`, so its words must stay. Links cannot nest, so the anchor ends where the
 *    heading's first own link starts: `Using [foo](x) with bar` has only "Using " in it.
 *  - GLYPH styles, in raw HTML, append a small standalone "¶" or "#" AFTER the text. That one goes.
 */
export function headingText(heading: HTMLElement): string {
  const copy = heading.cloneNode(true) as HTMLElement;
  copy.querySelectorAll(CITATION_SELECTOR).forEach((link) => link.remove());
  copy.querySelectorAll(HEADER_ANCHOR_SELECTOR).forEach((anchor) => {
    if (anchor.previousSibling && !/[\p{L}\p{N}]/u.test(anchor.textContent ?? "")) anchor.remove();
  });
  if (copy.querySelector(".katex")) spellFormulas(copy);
  return (copy.textContent ?? "").trim();
}

/** KaTeX draws a fraction from the bottom up, so its text would be "21" for a half. Write `1/2`, and `√` for a root. */
function spellFormulas(root: HTMLElement): void {
  for (const part of Array.from(root.querySelectorAll<HTMLElement>(".mfrac, .sqrt")).reverse()) { // the inner ones first
    if (part.classList.contains("mfrac")) {
      if (!part.querySelector(".frac-line")) continue; // a binomial
      const rows = Array.from(part.querySelector(".vlist")?.children ?? [], (row) => (row.textContent ?? "").replace(/\u200b/g, "")).filter(Boolean);
      const spelled = rows.reverse().map((row) => (/^(?:[\d.]+|\p{L}+)$/u.test(row) ? row : `(${row})`));
      if (spelled.length === 2) part.textContent = spelled.join("/");
    } else {
      const body = part.textContent ?? "";
      if (!part.querySelector(".katex-root")) part.textContent = `√${body.replace(/\u200b/g, "").length > 1 ? `(${body})` : body}`;
    }
  }
}

/**
 * Step 5 of the render order: wait until web fonts are loaded and every image has decoded so
 * laid-out heights are final before Paged.js measures. Both are best-effort — a font that
 * never loads or an undecodable image must not hang the pipeline, so each await is guarded
 * and image failures resolve rather than reject.
 */
export async function awaitFontsAndImages(root: ParentNode): Promise<void> {
  const tasks: Array<Promise<unknown>> = [];

  // Web fonts (KaTeX, document, code) settle height. `document.fonts` is absent in some test
  // environments (jsdom) — guard it.
  if (typeof document !== "undefined" && "fonts" in document && document.fonts) {
    tasks.push(Promise.resolve(document.fonts.ready).catch(() => undefined));
  }

  const images = Array.from(root.querySelectorAll<HTMLImageElement>("img"));
  for (const img of images) {
    if (img.complete && img.naturalWidth > 0) continue;
    if (typeof img.decode === "function") {
      tasks.push(img.decode().catch(() => undefined));
    } else {
      tasks.push(
        new Promise<void>((resolve) => {
          img.addEventListener("load", () => resolve(), { once: true });
          img.addEventListener("error", () => resolve(), { once: true });
        }),
      );
    }
  }

  await Promise.all(tasks);
}
