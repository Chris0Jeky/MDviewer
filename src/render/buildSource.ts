/**
 * Build the pagination source fragment from rendered HTML.
 *
 * This is step 3 of the load-bearing render order: it takes the synchronous markdown-it
 * HTML and prepares it for Paged.js by (a) wrapping it in the `.doc` root that carries the
 * document typography tokens, (b) normalising / synthesizing the table-of-contents `nav.toc`
 * so the paged TOC gets its page numbers, and (c) converting markdown-it's
 * end-of-document footnote section into inline `float:footnote` spans so each note sits at
 * the bottom of the page where it is referenced.
 *
 * It must NOT trigger layout — Mermaid (step 4) and font/image settling (step 5) still run
 * before pagination. `awaitFontsAndImages` is the step-5 helper and lives here too.
 */

import type { Settings } from "../app/settings";
import { DOC_FONT_STACKS } from "../app/settings";
import { ATTRS, CLASSES } from "../app/dom";
import { foldFragment, githubSlug, SLUGIFY } from "./markdown";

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
  const candidates = Array.from(root.querySelectorAll<HTMLElement>(ATOMIC_BLOCK_SELECTOR));
  let count = 0;
  for (const element of candidates) {
    let ancestor = element.parentElement;
    let nested = false;
    while (ancestor) {
      if (ancestor.matches(ATOMIC_BLOCK_SELECTOR)) {
        nested = true;
        break;
      }
      ancestor = ancestor.parentElement;
    }
    if (nested) continue;
    element.dataset.mdvAtomicId = `atomic-${++count}`;
  }
  return count;
}

/**
 * Parse `html` into a `.doc` root inside a DocumentFragment and apply the TOC + footnote
 * transforms. The returned fragment is the pristine, layout-free source Paged.js paginates.
 */
export function buildPaginationSource(html: string, settings: Settings): DocumentFragment {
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

  // Order matters: point section links at their headings, synthesize/normalise the TOC against the freshly-parsed heading ids
  // first, then relocate footnotes (which removes the end-of-doc section).
  retargetSectionLinks(doc);
  injectToc(doc, settings);
  transformFootnotesToInline(doc);

  return fragment;
}

/**
 * Convert markdown-it-footnote's end-of-document `<section class="footnotes">` into inline
 * `<span class="footnote">` float spans placed right after each `[n]` call site. Paged.js's
 * `float: footnote` (from the paged stylesheet) then drops each span to the bottom of its
 * page. Best-effort: if the expected structure is missing we leave the document untouched so
 * a malformed render never loses content.
 */
export function transformFootnotesToInline(root: ParentNode): void {
  const section = root.querySelector(`section.${CLASSES.footnotes}`);
  if (!section) return;

  // markdown-it-footnote emits: <li id="fn1" class="footnote-item"><p>…<a class="footnote-backref">↩</a></p></li>
  const items = section.querySelectorAll("li.footnote-item, li[id^='fn']");
  if (items.length === 0) return;

  // Map footnote ref id -> its content HTML (backref link stripped — meaningless inline).
  const contentById = new Map<string, string>();
  items.forEach((li) => {
    const id = li.getAttribute("id");
    if (!id) return;
    const clone = li.cloneNode(true) as HTMLElement;
    clone.querySelectorAll(`a.${CLASSES.footnoteBackref}, a.footnote-backref`).forEach((a) => a.remove());
    // Prefer inner paragraph content; fall back to the li's own content.
    const inner = clone.querySelector("p");
    const content = (inner ?? clone).innerHTML.trim();
    contentById.set(id, content);
  });
  if (contentById.size === 0) return;

  // Each call site is <sup class="footnote-ref"><a href="#fn1" id="fnref1">[1]</a></sup>.
  const refs = Array.from(root.querySelectorAll<HTMLElement>("sup.footnote-ref, a.footnote-ref"));
  // One float span per NOTE, not per call site. A footnote cited twice renders two call
  // markers ([1] and [1:1]) that both point at #fn1; giving each one its own
  // `float: footnote` span would make Paged.js treat them as two distinct notes — it
  // would print the same text twice at the page foot and advance its own marker counter,
  // so every later note's foot marker would disagree with the [n] the reader sees at the
  // call site. Floating only the first reference keeps Paged.js's numbering aligned with
  // markdown-it's; a repeat citation on a later page still reads as "see note n".
  const occupiedIds = new Set(Array.from(root.querySelectorAll<HTMLElement>("[id]"))
    .filter((element) => !section.contains(element)).map((element) => element.id));
  const targetById = new Map<string, string>();
  const floated = new Set<string>();
  let moved = 0;
  for (const ref of refs) {
    const anchor = ref.matches("a") ? ref : ref.querySelector("a");
    const href = anchor?.getAttribute("href") ?? "";
    const targetId = href.startsWith("#") ? href.slice(1) : "";
    const content = contentById.get(targetId);
    if (!content) continue;
    let destination = targetById.get(targetId);
    if (!destination) {
      destination = targetId;
      let suffix = 0;
      while (occupiedIds.has(destination)) destination = `${targetId}-footnote-${++suffix}`;
      occupiedIds.add(destination);
      targetById.set(targetId, destination);
    }
    // Rewrite repeats too, before the single-float guard. Never rename headings.
    anchor?.setAttribute("href", `#${destination}`);
    if (floated.has(targetId)) continue;
    floated.add(targetId);

    const span = document.createElement("span");
    span.className = CLASSES.footnote;
    // The endnote list is removed below. Transfer its target to the single retained
    // float so both the first citation and repeats still have a destination.
    span.id = destination;
    span.innerHTML = content;
    // Insert the float span immediately after the reference marker (the whole `sup` or the
    // bare anchor) so Paged.js anchors it to the correct page; the visible [n] marker stays
    // inline at the call site.
    ref.insertAdjacentElement("afterend", span);
    moved++;
  }

  // Only remove the end-of-doc list once at least one note was relocated, so unexpected
  // structures (zero matches) keep their original, still-readable footnote section.
  if (moved > 0) section.remove();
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
export function retargetSectionLinks(root: ParentNode): void {
  const links = root.querySelectorAll<HTMLAnchorElement>("a[href^='#']:not(.header-anchor)");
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

/** Every heading by the id GitHub gives it; the first one wins, as in a browser. */
function githubHeadings(root: ParentNode): Map<string, Element> {
  const bySlug = new Map<string, Element>();
  const seen = new Map<string, number>();
  for (const heading of root.querySelectorAll("h1, h2, h3, h4, h5, h6")) {
    const base = heading.getAttribute(ATTRS.githubSlug) ?? githubSlug(heading.textContent ?? "");
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    const slug = count ? `${base}-${count}` : base;
    if (!bySlug.has(slug)) bySlug.set(slug, heading);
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
    links.forEach((link, index) => link.setAttribute("href", `#${markdown[index]!.id}`));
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
    const bucket = byText.get((link.textContent ?? "").trim());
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
 * Heading text without the injected permalink anchor.
 *
 * markdown-it-anchor has two permalink families and they need opposite treatment:
 *
 *  - GLYPH styles (`headerLink` is not one of them — think `linkInsideHeader`/`ariaHidden`
 *    "¶" or "#") append a small standalone anchor NEXT TO the text. Those must be deleted.
 *  - WRAPPER styles — `permalink.headerLink()`, which is what `createMarkdown` configures —
 *    wrap the ENTIRE heading text in `a.header-anchor`. Deleting the anchor there deletes
 *    the heading text, which is exactly how every synthesized TOC entry came out blank.
 *
 * So: strip anchors first; if anything is left, that was a glyph permalink and the stripped
 * text is correct. If nothing is left, the anchor was a wrapper — unwrap it (replace it with
 * its own children) and read the text back out.
 */
function headingText(heading: HTMLElement): string {
  const stripped = heading.cloneNode(true) as HTMLElement;
  stripped.querySelectorAll(HEADER_ANCHOR_SELECTOR).forEach((a) => a.remove());
  const withoutAnchors = (stripped.textContent ?? "").trim();
  if (withoutAnchors) return withoutAnchors;

  const unwrapped = heading.cloneNode(true) as HTMLElement;
  unwrapped.querySelectorAll(HEADER_ANCHOR_SELECTOR).forEach((a) => {
    a.replaceWith(...Array.from(a.childNodes));
  });
  return (unwrapped.textContent ?? "").trim();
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
