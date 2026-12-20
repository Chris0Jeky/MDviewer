/**
 * Tiers 3 and 4 of the no-slice strategy, applied before layout.
 *
 * Runs in the Paged.js `afterParsed` hook (pre-layout, on the parsed source) before the
 * chunker measures heights:
 *
 *   fitWideMath           display math wider than the column is zoomed to the column width
 *                         (after KaTeX's web fonts have loaded), so it is never clipped.
 *   recordSourceHeights   measure every keep-whole block IN CONTEXT (same `.doc` styles,
 *                         same ancestor insets, the printable width) and record it.
 *   shrinkToFit (Tier 3)  a code block or diagram that overflows one page only modestly
 *                         (≤ SHRINK_LIMIT, counting the keep-with-next headings above it) is
 *                         zoomed onto a single page.
 *   markOverTallSplittable (Tier 4)  a splittable family (code, table, quote, callout) that
 *                         still cannot fit one page is marked `data-mdv-splittable`, which
 *                         print.css turns into `break-inside: auto`, so the browser's
 *                         fragmenter and Paged.js agree it may break at line/row boundaries.
 *
 * A keep-whole block taller than a page is physically un-keepable: leaving it
 * `break-inside: avoid` lets Chromium push it (and its keep-with-next heading) into a
 * later column, which wastes the page and, on Paged.js 0.4.3, can feed its loop guard.
 * Media that cannot split (images, diagrams) is capped to the page height by cssBuilder.
 */

import type { PageArea } from "./measure";
import { SHRINK_LIMIT } from "./measure";
import { ATTRS } from "../app/dom";

/** Marks a keep-whole block that may break across pages (print.css relaxes break-inside). */
export const SPLITTABLE_ATTR = "data-mdv-splittable";

/** Outermost keep-whole blocks, as stamped by buildSource.stampAtomicBlocks. */
const ATOMIC_SELECTOR = "[data-mdv-atomic-id]";

/** Selector for blocks eligible for shrink-to-fit (never tables — they reflow). */
const SHRINK_SELECTOR = "pre, figure.code-figure, figure.mermaid-figure";

/** Keep-whole families that can split cleanly at line, row or paragraph boundaries. */
export const SPLITTABLE_SELECTOR = "pre, .shiki, figure.code-figure, table, blockquote, .callout";

/** Rounding slack: a block this close to the page height still fits it. */
const FIT_TOLERANCE_PX = 2;
/** Display math: KaTeX's block, which spans the column while its equation cannot wrap. */
const DISPLAY_MATH_SELECTOR = ".katex-display";
/** Longest wait for the equations' web fonts before measuring with whatever has loaded. */
const MATH_FONT_WAIT_MS = 3000;
/** Smallest zoom tried (1:1000). An equation that overflows even at this scale is left unzoomed. */
const MIN_MATH_SCALE = 0.001;
/** Space kept between a fitted equation and its `\tag` label, in ems of the equation's type. */
const TAG_GAP_EM = 0.5;
/** KaTeX's pieces of an equation (the sanitizer prefixes its classes with `katex-`). */
const MATH_PIECES = ".katex-html > .katex-base, .katex-html > .base";
const MATH_TAG = ".katex-html > .katex-tag, .katex-html > .tag";

/**
 * Display math wider than the column is zoomed to the column width before layout. An
 * equation cannot wrap the way code or a table does, and its block spans the column, so an
 * over-wide one otherwise scrolls sideways in the preview and is clipped off the sheet in
 * print. `zoom`, as in Tier 3, so the fragmenter sees the smaller height too. There is no
 * floor: a smaller equation is still whole, a clipped one is not. Runs before heights are
 * recorded, so the later tiers measure the fitted block.
 *
 * The parsed source is detached, so nothing has asked for KaTeX's web fonts yet and
 * `document.fonts.ready` (awaited before pagination) resolves without them; a probe measured
 * then uses narrower fallback glyphs. The probes are laid out first, which requests the fonts
 * these equations use, and measured only once those have loaded.
 */
export async function fitWideMath(content: ParentNode, area: PageArea): Promise<void> {
  const all = Array.from(content.querySelectorAll<HTMLElement>(DISPLAY_MATH_SELECTOR)).filter(
    (el) => !el.parentElement?.closest(DISPLAY_MATH_SELECTOR),
  );
  if (all.length === 0) return;
  // A cell shares the width with its table's other columns, which a probe of the cell's own
  // ancestors leaves out (it would get the whole column), so math in a table is fitted against
  // a clone of its whole table, below.
  const blocks = all.filter((el) => !el.closest("table"));
  const { probes, detach } = attachProbes(all, area);
  let scales: number[];
  try {
    for (const { probe } of probes) probe.getBoundingClientRect();
    if (typeof document.fonts?.ready?.then === "function") {
      // Bounded: a font that never settles must not hold pagination; the fit then measures
      // with the fonts that have loaded, as the page will until the rest arrive.
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        document.fonts.ready.catch(() => undefined),
        new Promise<void>((resolve) => { timer = setTimeout(resolve, MATH_FONT_WAIT_MS); }),
      ]);
      clearTimeout(timer);
    }
    scales = probes.map(({ probe }, index) => (blocks.includes(all[index]!) ? fittedMathScale(probe) : 1));
  } finally {
    detach();
  }
  all.forEach((el, index) => applyMathScale(el, scales[index]!));
  // In document order, one table clone at a time, so each clone carries the zoom already
  // given to earlier equations in the same table.
  for (const el of all) {
    const table = el.closest("table");
    if (table) applyMathScale(el, fittedTableMathScale(table, el, area));
  }
}

function applyMathScale(el: HTMLElement, scale: number): void {
  if (scale >= 1) return;
  el.style.zoom = String(scale);
  el.setAttribute(ATTRS.mathFit, scale.toFixed(3));
}

/** Whether a laid-out equation keeps clear of its `\tag` label (true when it has none). */
function clearOfTag(block: HTMLElement, scale: number): boolean {
  const tag = block.querySelector<HTMLElement>(MATH_TAG);
  if (!tag) return true;
  const pieces = Array.from(block.querySelectorAll(MATH_PIECES));
  if (pieces.length === 0) return true;
  const right = Math.max(...pieces.map((piece) => piece.getBoundingClientRect().right));
  // Computed lengths are unzoomed; the gap is laid out at the block's zoom.
  const gap = (parseFloat(getComputedStyle(block).fontSize) || 16) * TAG_GAP_EM * scale;
  return right + gap <= tag.getBoundingClientRect().left;
}

/**
 * The zoom that fits display math in a table cell: the whole table must fit its container,
 * so the equation is stepped down until the cloned table does, or left unzoomed when even
 * the floor is not enough (the other columns alone are too wide). Also keeps a `\tag` clear.
 */
function fittedTableMathScale(table: HTMLElement, block: HTMLElement, area: PageArea): number {
  // The path from the table to the block, to find the block's twin in the clone.
  const path: number[] = [];
  for (let node: Element = block; node !== table; node = node.parentElement!) {
    path.unshift(Array.prototype.indexOf.call(node.parentElement!.children, node));
  }
  const { probes, detach } = attachProbes([table], area);
  try {
    const probeTable = probes[0]!.probe;
    let probe: Element = probeTable;
    for (const index of path) probe = probe.children[index]!;
    const math = probe as HTMLElement;
    const container = probeTable.parentElement!;
    let scale = 1;
    const fits = (): boolean => {
      math.style.zoom = scale < 1 ? String(scale) : "";
      return (
        probeTable.getBoundingClientRect().right <= container.getBoundingClientRect().right &&
        math.scrollWidth <= math.clientWidth &&
        clearOfTag(math, scale)
      );
    };
    if (fits()) return 1;
    let lastOver = Infinity;
    for (let attempt = 0; attempt < 400 && scale > MIN_MATH_SCALE; attempt++) {
      // The table narrows with the equation's column; step in proportion to the overrun.
      const over = probeTable.getBoundingClientRect().right - container.getBoundingClientRect().right;
      // Shrinking the equation no longer narrows the table: something else makes it too wide.
      if (over > 0 && over >= lastOver) return 1;
      lastOver = over > 0 ? over : Infinity;
      const width = math.getBoundingClientRect().width;
      const ratio = over > 0 && width > over ? (width - over) / width : 0.98;
      scale = Math.max(MIN_MATH_SCALE, Math.floor(scale * Math.min(ratio, 0.98) * 1000) / 1000);
      if (fits()) return scale;
    }
    return 1;
  } finally {
    detach();
  }
}

/**
 * The zoom that fits a laid-out display-math probe to its column, or 1 when it already fits.
 * Glyph advances do not shrink linearly at small effective sizes (an equation at a quarter
 * scale is set in ~4 px type), so the first ratio is checked at the applied zoom and refined
 * until the zoomed equation fits. Scales are rounded down, so rounding never overflows.
 */
function fittedMathScale(probe: HTMLElement): number {
  const box = probe.clientWidth;
  // Any overflow at all paints a scrollbar on screen, so there is no tolerance here; a
  // `\tag` label (absolutely placed at the right edge) must also stay clear of the body.
  if (!(box > 0) || (probe.scrollWidth <= box && clearOfTag(probe, 1))) return 1;
  let scale = Math.min(1, Math.floor((box / probe.scrollWidth) * 1000) / 1000);
  // Both widths are in the probe's own (unzoomed) units. Any overflow at all would paint a
  // scrollbar on screen (`overflow-x: auto`), so the zoomed equation must fit exactly.
  const overflows = (): boolean => {
    probe.style.zoom = String(scale);
    return probe.scrollWidth > probe.clientWidth || !clearOfTag(probe, scale);
  };
  for (let attempt = 0; attempt < 6 && scale > MIN_MATH_SCALE && overflows(); attempt++) {
    scale = Math.floor(scale * (probe.clientWidth / probe.scrollWidth) * 1000) / 1000;
  }
  // Still over after the refinements (it converges in one or two): step down until it fits.
  while (scale > MIN_MATH_SCALE && overflows()) scale = Math.floor(scale * 0.98 * 1000) / 1000;
  scale = Math.max(scale, MIN_MATH_SCALE);
  // Nothing that small could be read anyway: leave it unzoomed rather than claim a fit.
  return overflows() ? 1 : scale;
}

/**
 * Record each outermost keep-whole block's natural height as `data-mdv-source-height`.
 * Paged.js copies the attribute to every fragment, so E2E can tell a genuine over-tall
 * split from a duplicated short block, and the tiers below read it instead of re-measuring.
 */
export function recordSourceHeights(content: ParentNode, area: PageArea): void {
  const blocks = Array.from(content.querySelectorAll<HTMLElement>(ATOMIC_SELECTOR));
  const measured = measureInContext(blocks, area);
  blocks.forEach((el, index) => {
    el.setAttribute(ATTRS.atomicSourceHeight, measured[index]!.height.toFixed(3));
    headingLead.set(el, measured[index]!.lead);
  });
}

/**
 * Space the keep-with-next headings directly above a block take on the block's page
 * (first heading top to block top; stacked headings all count). Tier 3 must fit headings
 * + shrunk block on one page, or the fragmenter splits the shrunk block to honour them.
 */
const headingLead = new WeakMap<HTMLElement, number>();

export function shrinkToFit(content: ParentNode, area: PageArea): void {
  const candidates = content.querySelectorAll<HTMLElement>(SHRINK_SELECTOR);
  for (const el of candidates) {
    const naturalHeight = recordedHeight(el) ?? measureInContext([el], area)[0]!.height;
    // Leave a 2px safety gap so rounding never pushes the scaled block over.
    const room = area.heightPx - 2 - (headingLead.get(el) ?? 0);
    const scale = room / naturalHeight;

    // Shrink a block that does not fit the page room left under its keep-with-next
    // heading (even if it would fit alone), only as far as the ceiling allows; anything
    // taller is left to Tier 4.
    if (naturalHeight > room && scale >= 1 / SHRINK_LIMIT) {
      // `zoom`, not a transform: zoom scales the LAYOUT box, so the fragmenter sees the
      // shrunk height. A transformed block keeps its unscaled content height in layout;
      // that content overflowed its reserved box and Chromium fragmented the overflow into
      // the next page column, so "shrunk to fit" blocks were silently split. The zoomed
      // block also keeps filling the column width (its zoomed width is the column).
      el.style.zoom = String(scale);
      el.dataset[camel(ATTRS.shrunk)] = scale.toFixed(3);
    }
  }
}

/**
 * Tier 4: mark splittable families that cannot fit one page, under the keep-with-next
 * headings above them, even after Tier 3.
 */
export function markOverTallSplittable(content: ParentNode, area: PageArea): void {
  for (const el of content.querySelectorAll<HTMLElement>(ATOMIC_SELECTOR)) {
    if (el.hasAttribute(ATTRS.shrunk) || !el.matches(SPLITTABLE_SELECTOR)) continue;
    const height = recordedHeight(el);
    const lead = headingLead.get(el) ?? 0;
    if (height !== null && height + lead > area.heightPx + FIT_TOLERANCE_PX) {
      el.setAttribute(SPLITTABLE_ATTR, "tier4");
    }
  }
}

function recordedHeight(el: HTMLElement): number | null {
  const value = Number(el.getAttribute(ATTRS.atomicSourceHeight));
  return Number.isFinite(value) && value > 0 ? value : null;
}

/**
 * Measure blocks with the styles and width they get on the page. Each probe is a deep
 * clone wrapped in shallow clones of its real ancestors (up to the `.doc` root that
 * carries the typography tokens), inside a hidden host at the printable width. All
 * probes share one host, so the whole batch costs a single layout.
 */
function measureInContext(
  blocks: HTMLElement[],
  area: PageArea,
): Array<{ height: number; lead: number }> {
  if (blocks.length === 0) return [];
  const { probes, detach } = attachProbes(blocks, area);
  try {
    return probes.map(({ probe, first }) => {
      const rect = probe.getBoundingClientRect();
      return { height: rect.height, lead: first ? rect.top - first.getBoundingClientRect().top : 0 };
    });
  } finally {
    detach();
  }
}

/**
 * Attach in-context probes of `blocks` (see measureInContext) to one hidden host at the
 * printable width; `detach` removes them. `first` is the first keep-with-next heading above.
 */
function attachProbes(
  blocks: HTMLElement[],
  area: PageArea,
): { probes: Array<{ probe: HTMLElement; first: HTMLElement | undefined }>; detach: () => void } {
  const host = document.createElement("div");
  host.setAttribute("aria-hidden", "true");
  host.setAttribute("data-mdv-measure", ""); // print.css sizes wide tables here as on the sheet
  Object.assign(host.style, {
    position: "absolute",
    visibility: "hidden",
    left: "-100000px",
    top: "0",
    width: `${area.widthPx}px`,
  });
  const probes = blocks.map((el) => {
    const probe = el.cloneNode(true) as HTMLElement;
    // Every heading stacked directly above keeps with the block, not only the nearest one.
    const headings: HTMLElement[] = [];
    for (let prev = el.previousElementSibling; prev && /^H[1-6]$/.test(prev.tagName); prev = prev.previousElementSibling) {
      headings.unshift(prev.cloneNode(true) as HTMLElement);
    }
    let wrapped: HTMLElement | null = null;
    for (let ancestor = el.parentElement; ancestor; ancestor = ancestor.parentElement) {
      const shell = ancestor.cloneNode(false) as HTMLElement;
      if (wrapped) shell.appendChild(wrapped);
      else shell.append(...headings, probe);
      wrapped = shell;
    }
    host.appendChild(wrapped ?? probe);
    return { probe, first: wrapped ? headings[0] : undefined };
  });
  document.body.appendChild(host);
  return { probes, detach: () => host.remove() };
}

/** `data-shrunk` -> `shrunk` (dataset key form), derived from the canonical attr name. */
function camel(dataAttr: string): string {
  return dataAttr
    .replace(/^data-/, "")
    .replace(/-([a-z])/g, (_m, c: string) => c.toUpperCase());
}
