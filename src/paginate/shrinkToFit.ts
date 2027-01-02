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
 *                         fragmenter and Paged.js agree it may break at line/row boundaries. So is
 *                         a row, cell or nested block in it that is taller than a page itself.
 *
 * A keep-whole block taller than a page is physically un-keepable: leaving it
 * `break-inside: avoid` lets Chromium push it (and its keep-with-next heading) into a
 * later column, which wastes the page and, on Paged.js 0.4.3, can feed its loop guard.
 * Media that cannot split (images, diagrams) is capped to the page height by cssBuilder.
 */

import type { PageArea } from "./measure";
import { SHRINK_LIMIT } from "./measure";
import { ATTRS } from "../app/dom";
import { headerCells } from "../render/headerCells";
import { browserSplitsTables, FLEX_ROWS_ATTR } from "./flexRows";
import { chooseColumns, mergesRows, pinColumns, restoreColumns } from "./tableColumns";

/** Marks a keep-whole block that may break across pages (print.css relaxes break-inside). */
export const SPLITTABLE_ATTR = "data-mdv-splittable";

/** On a source table with many columns: print.css sets it in smaller type. */
const WIDE_ATTR = "data-mdv-wide";

/** Outermost keep-whole blocks, as stamped by buildSource.stampAtomicBlocks. */
const ATOMIC_SELECTOR = "[data-mdv-atomic-id]";

/** Selector for blocks eligible for shrink-to-fit (never tables — they reflow). */
const SHRINK_SELECTOR = "pre, figure.code-figure, figure.mermaid-figure";

/** Keep-whole families that can split cleanly at line, row or paragraph boundaries. */
export const SPLITTABLE_SELECTOR = "pre, .shiki, figure.code-figure, table, blockquote, .callout";

/** What a splittable block keeps whole inside itself: rows, and nested blocks of those families. */
const PART_SELECTOR = `tr, ${SPLITTABLE_SELECTOR}`;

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
/** Layout budget (rounds) for fitting one table's equations together; equal-width ones step in one round. */
const MAX_TABLE_FIT_STEPS = 300;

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
  // Inline math is not fitted, but the columns of a table with a long row are measured with it (tableColumns.ts).
  const inline = Array.from(content.querySelectorAll<HTMLElement>("table")).filter(
    (table) => outermostTable(table) === table && table.querySelector(".katex") && !table.querySelector(DISPLAY_MATH_SELECTOR),
  );
  if (inline.length > 0) {
    const { probes, detach } = attachProbes(inline, area);
    try {
      await mathFontsLoaded(probes.map(({ probe }) => probe));
    } finally {
      detach();
    }
  }
  if (all.length === 0) return;
  // A cell shares the width with its table's other columns (and an inner table with its outer
  // table's), which a probe of the cell's own ancestors leaves out, so math in a table is
  // fitted against a clone of its outermost table, all of that table's equations together.
  const tables = new Map<HTMLElement, HTMLElement[]>();
  for (const el of all) {
    const table = outermostTable(el);
    if (table) tables.set(table, [...(tables.get(table) ?? []), el]);
  }
  const { probes, detach } = attachProbes(all, area);
  let scales: number[];
  try {
    await mathFontsLoaded(probes.map(({ probe }) => probe));
    scales = probes.map(({ probe }, index) => (outermostTable(all[index]!) ? 1 : fittedMathScale(probe)));
  } finally {
    detach();
  }
  all.forEach((el, index) => applyMathScale(el, scales[index]!));
  for (const [table, blocks] of tables) {
    const fitted = fittedTableMathScales(table, blocks, area);
    blocks.forEach((el, index) => applyMathScale(el, fitted[index]!));
  }
}

/** Lay the probes out, which asks for the web fonts of their math, and wait for those. */
async function mathFontsLoaded(probes: HTMLElement[]): Promise<void> {
  for (const probe of probes) probe.getBoundingClientRect();
  if (typeof document.fonts?.ready?.then !== "function") return;
  // Bounded: a font that never settles must not hold pagination; the fit then measures
  // with the fonts that have loaded, as the page will until the rest arrive.
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    document.fonts.ready.catch(() => undefined),
    new Promise<void>((resolve) => { timer = setTimeout(resolve, MATH_FONT_WAIT_MS); }),
  ]);
  clearTimeout(timer);
}

function outermostTable(el: HTMLElement): HTMLElement | null {
  let table = el.closest("table");
  for (let outer = table?.parentElement?.closest("table"); outer; outer = outer.parentElement?.closest("table")) table = outer;
  return table;
}

function applyMathScale(el: HTMLElement, scale: number): void {
  if (scale >= 1) return;
  el.style.zoom = String(scale);
  el.setAttribute(ATTRS.mathFit, scale.toFixed(3));
}

/** The horizontal extent of an equation's drawn pieces (page px), or null when it has none. */
function inkExtent(block: HTMLElement): { left: number; right: number } | null {
  const pieces = Array.from(block.querySelectorAll(MATH_PIECES)).map((piece) => piece.getBoundingClientRect());
  if (pieces.length === 0) return null;
  return { left: Math.min(...pieces.map((rect) => rect.left)), right: Math.max(...pieces.map((rect) => rect.right)) };
}

/** Whether a laid-out equation keeps clear of its `\tag` label (true when it has none). */
function clearOfTag(block: HTMLElement, scale: number): boolean {
  const tag = block.querySelector<HTMLElement>(MATH_TAG);
  const ink = inkExtent(block);
  if (!tag || !ink) return true;
  // Computed lengths are unzoomed; the gap is laid out at the block's zoom.
  const gap = (parseFloat(getComputedStyle(block).fontSize) || 16) * TAG_GAP_EM * scale;
  return ink.right + gap <= tag.getBoundingClientRect().left;
}

/**
 * Whether a laid-out display-math block fits: it does not overflow at all (any overflow paints
 * a scrollbar on screen), and when tagged its pieces also end inside the block and keep clear
 * of the `\tag`. KaTeX's strut in a tag used to overflow ~2 px at every zoom; document.css
 * drops it (#429), so a short numbered equation fits without being shrunk.
 */
function mathFits(block: HTMLElement, scale: number): boolean {
  // Untagged: any overflow at all paints a scrollbar on screen, and none means nothing is
  // drawn outside the block, so the overflow alone decides (the pieces' rects can sit a
  // fraction of a pixel past the box with nothing clipped, depending on the fonts).
  if (!block.querySelector(MATH_TAG)) return block.scrollWidth <= block.clientWidth;
  const ink = inkExtent(block);
  if (!ink) return true;
  const box = block.getBoundingClientRect();
  return ink.right <= box.right + 0.5 && block.scrollWidth <= block.clientWidth && clearOfTag(block, scale);
}

/**
 * The zoom that fits a laid-out display-math probe to its column, or 1 when it already fits.
 * Glyph advances do not shrink linearly at small effective sizes, so each ratio is checked at
 * the applied zoom and refined; a block that does not fit even at the floor is left unzoomed.
 */
function fittedMathScale(probe: HTMLElement): number {
  if (!(probe.clientWidth > 0) || mathFits(probe, 1)) return 1;
  let scale = 1;
  const fits = (): boolean => {
    probe.style.zoom = scale < 1 ? String(scale) : "";
    return mathFits(probe, scale);
  };
  for (let attempt = 0; attempt < 8 && scale > MIN_MATH_SCALE && !fits(); attempt++) {
    const ink = inkExtent(probe)!;
    const box = probe.getBoundingClientRect();
    // Shrink the drawn width exactly onto the block (as near a fit as the 1:1000 zoom grain
    // allows, so the equation still spans its column), or the overflow onto the box; a tag
    // clash alone steps down 2%.
    const tagged = probe.querySelector(MATH_TAG) !== null;
    const ratio = !tagged
      ? probe.clientWidth / probe.scrollWidth
      : ink.right > box.right + 0.5
        ? box.width / (ink.right - box.left)
        : probe.scrollWidth > probe.clientWidth ? probe.clientWidth / probe.scrollWidth : 0.98;
    scale = Math.max(MIN_MATH_SCALE, Math.floor(scale * ratio * 1000) / 1000);
  }
  while (scale > MIN_MATH_SCALE && !fits()) scale = Math.max(MIN_MATH_SCALE, Math.floor(scale * 0.98 * 1000) / 1000);
  return fits() ? scale : 1;
}

/**
 * The zooms that fit a table's display math: the whole (outermost) table must fit its
 * container, and each equation its cell and its `\tag`. All of the table's equations are fitted
 * together in one clone, the widest first (every one wider than the target width in the same round), because any other wide one holds the table open;
 * if even the floor is not enough (the rest of the table is too wide), they are left unzoomed.
 */
function fittedTableMathScales(table: HTMLElement, blocks: HTMLElement[], area: PageArea): number[] {
  const unzoomed = blocks.map(() => 1);
  const { probes, detach } = attachProbes([table], area);
  try {
    const probeTable = probes[0]!.probe;
    const container = probeTable.parentElement!;
    // The clone holds the same display blocks in the same document order: pair them in one pass.
    const originals = Array.from(table.querySelectorAll<HTMLElement>(DISPLAY_MATH_SELECTOR));
    const clones = probeTable.querySelectorAll<HTMLElement>(DISPLAY_MATH_SELECTOR);
    const cloneOf = new Map(originals.map((original, index) => [original, clones[index]!]));
    const maths = blocks.map((block) => cloneOf.get(block)!);
    const scales = blocks.map(() => 1);
    const over = (): number => probeTable.getBoundingClientRect().right - container.getBoundingClientRect().right;
    const fits = (): boolean => over() <= 0.5 && maths.every((math, index) => mathFits(math, scales[index]!));
    for (let attempt = 0; attempt < MAX_TABLE_FIT_STEPS && !fits(); attempt++) {
      const overrun = over();
      const widths = maths.map((math) => {
        const ink = inkExtent(math);
        return ink ? ink.right - ink.left : 0;
      });
      const shrinkable = (index: number): boolean => scales[index]! > MIN_MATH_SCALE && widths[index]! > 0;
      // While the table over-runs, every equation drawn wider than the widest less the overrun
      // steps toward that width together (one alone leaves its column as wide, so a tall column
      // would cost a layout per row); with the table fitting, every one still clashing with its
      // tag or cell.
      const widest = widths.reduce((max, width, index) => (shrinkable(index) ? Math.max(max, width) : max), 0);
      const target = widest - overrun;
      const picks = maths
        .map((_, index) => index)
        .filter((index) => shrinkable(index) && (overrun > 0.5 ? widths[index]! > target : !mathFits(maths[index]!, scales[index]!)));
      if (picks.length === 0) return unzoomed;
      for (const pick of picks) {
        // At most 10% a step: the overrun may be shared by equations in one row, and taking
        // all of it from each would crush them; the next rounds even them out.
        const ratio = overrun > 0.5 ? Math.min(0.98, Math.max(0.9, target / widths[pick]!)) : 0.98;
        scales[pick] = Math.max(MIN_MATH_SCALE, Math.floor(scales[pick]! * ratio * 1000) / 1000);
        maths[pick]!.style.zoom = String(scales[pick]);
      }
    }
    return fits() ? scales : unzoomed;
  } finally {
    detach();
  }
}

/**
 * Mark the tables that print.css gives a smaller type: seven, ten or fourteen cells in a row of the header.
 * Before anything is measured, so that heights and pages use the same size.
 */
export function markWideTables(content: ParentNode): void {
  for (const table of content.querySelectorAll("table")) {
    const cells = headerCells(table);
    if (cells >= 7) table.setAttribute(WIDE_ATTR, cells >= 14 ? "14" : cells >= 10 ? "10" : "7");
    else table.removeAttribute(WIDE_ATTR); // a document's own HTML can carry it
  }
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
    if (measured[index]!.longPart) holdsLongPart.add(el);
  });
}

/** Blocks with a long part, found while their heights are recorded: others need no second layout. */
const holdsLongPart = new WeakSet<HTMLElement>();

/**
 * Space the keep-with-next headings directly above a block take on the block's page
 * (first heading top to block top; stacked headings all count). Tier 3 must fit headings
 * + shrunk block on one page, or the fragmenter splits the shrunk block to honour them.
 */
const headingLead = new WeakMap<HTMLElement, number>();

export function shrinkToFit(content: ParentNode, area: PageArea): void {
  const candidates = content.querySelectorAll<HTMLElement>(SHRINK_SELECTOR);
  // A clone includes its ancestors' zoom. Batch disjoint subtrees, but finish a
  // parent before preparing its first descendant. Bound simultaneously cloned DOM.
  const pending: HTMLElement[] = [];
  function flush(): void {
    const measured = measureInContext(pending, area);
    pending.forEach((el, i) => apply(el, recordedHeight(el) ?? measured[i]!.height, measured[i]!.chrome));
    pending.length = 0;
  }
  for (let i = 0; i < candidates.length; i++) {
    const el = candidates[i]!;
    const recorded = recordedHeight(el);
    if (recorded !== null && !el.parentElement?.closest(ATOMIC_SELECTOR)) {
      apply(el, recorded, 0);
    } else {
      pending.push(el);
      const next = candidates[i + 1];
      if (pending.length === 32 || (next && el.contains(next))) flush();
    }
  }
  if (pending.length) flush();

  function apply(el: HTMLElement, naturalHeight: number, chrome: number): void {
    // Leave a 2px safety gap so rounding never pushes the scaled block over. A block nested in
    // another keep-whole block (a listing in a quote) shares its page with that block's padding
    // and border, which the fragmenter must fit too (#434).
    const room = area.heightPx - 2 - (headingLead.get(el) ?? 0) - chrome;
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
  markOverTallParts(content, area);
}

/**
 * A block that may split still keeps its rows, cells and nested blocks whole, but one of those can be
 * taller than a page itself (a long listing in a table cell). Nothing could then break it: Paged.js left
 * the rest of it in a hidden overflow column, or stopped. Mark each such part splittable too.
 *
 * A table with such a row keeps its column widths on every page (tableColumns.ts). Where the browser keeps tables in
 * one piece, its rows become flex boxes (flexRows.ts), and so do those of a long table that floats or is in a cell.
 */
function markOverTallParts(content: ParentNode, area: PageArea): void {
  const splits = browserSplitsTables(document);
  const blocks = Array.from(content.querySelectorAll<HTMLElement>(`${ATOMIC_SELECTOR}[${SPLITTABLE_ATTR}]`))
    .filter((el) => holdsLongPart.has(el) || !splits);
  if (blocks.length === 0) return;
  const { probes, detach } = attachProbes(blocks, area);
  const tall: HTMLElement[] = [];
  const columns = new Map<HTMLTableElement, string>();
  const flex: HTMLTableElement[] = [];
  try {
    blocks.forEach((block, index) => {
      // The clone holds the same parts in the same document order.
      const parts = Array.from(block.querySelectorAll<HTMLElement>(PART_SELECTOR));
      const clones = Array.from(probes[index]!.probe.querySelectorAll<HTMLElement>(PART_SELECTOR));
      // Pin first, outer tables before inner ones: the heights that count are those with the pinned columns.
      const seen = new Set<HTMLTableElement>();
      parts.forEach((part, at) => {
        if (!(part instanceof HTMLTableRowElement) || !isLongPart(clones[at]!, area)) return;
        const table = part.closest("table")!;
        if (seen.has(table)) return;
        seen.add(table);
        // A page that goes on in a row has no cell in place of one that spans into it from a row above, so
        // widths by column would go to the wrong cells.
        if (mergesRows(table)) return;
        const clone = clones[at]!.closest("table")!;
        const widths = chooseColumns(clone);
        if (!widths) return;
        columns.set(table, widths);
        pinColumns(clone, widths);
        restoreColumns(clone);
      });
      if (!splits) {
        for (const [table, clone] of [[block, probes[index]!.probe] as const, ...parts.map((part, at) => [part, clones[at]!] as const)]) {
          if (!(table instanceof HTMLTableElement) || !(clone instanceof HTMLTableElement) || mergesRows(table)) continue;
          if (!tallerThanPage(clone, area)) continue;
          const inOnePiece = clone.parentElement!.closest("td, th") || getComputedStyle(clone).float !== "none" || Array.from(clone.rows).some((row) => tallerThanPage(row, area));
          const widths = inOnePiece && (columns.get(table) ?? chooseColumns(clone));
          if (!widths) continue;
          columns.set(table, widths);
          flex.push(table);
        }
      }
      parts.forEach((part, at) => {
        if (!tallerThanPage(clones[at]!, area)) return;
        tall.push(part);
        if (part instanceof HTMLTableRowElement) tall.push(...part.cells);
      });
    });
  } finally {
    detach();
  }
  for (const part of tall) part.setAttribute(SPLITTABLE_ATTR, "tier4");
  for (const [table, widths] of columns) pinColumns(table, widths);
  for (const table of flex) table.setAttribute(FLEX_ROWS_ATTR, "");
}

/**
 * Whether a part of a laid-out block is long enough to matter here. A row of more than half a page may grow past
 * the page's end on the page itself, where the browser sizes the columns to the rows that stand there.
 */
function isLongPart(part: HTMLElement, area: PageArea): boolean {
  return part.getBoundingClientRect().height > area.heightPx / 2;
}

/** Whether a part of a laid-out block is taller than a page, with the padding and border around it. */
function tallerThanPage(part: HTMLElement, area: PageArea): boolean {
  // Reading the padding around every row of a long table would cost more than its layout.
  return isLongPart(part, area) &&
    part.getBoundingClientRect().height + atomicChrome(part) > area.heightPx + FIT_TOLERANCE_PX;
}

/**
 * The vertical padding and border of the keep-whole blocks a laid-out probe sits in, up to the
 * outermost one (0 for a block that is not nested). They lay out on the probe's page with it.
 */
function atomicChrome(probe: HTMLElement): number {
  const shells: HTMLElement[] = [];
  for (let shell = probe.parentElement; shell; shell = shell.parentElement) shells.push(shell);
  const outermost = shells.map((shell) => shell.matches(ATOMIC_SELECTOR)).lastIndexOf(true);
  let chrome = 0;
  for (const shell of shells.slice(0, outermost + 1)) {
    const style = getComputedStyle(shell);
    for (const value of [style.paddingTop, style.paddingBottom, style.borderTopWidth, style.borderBottomWidth]) {
      chrome += parseFloat(value) || 0;
    }
  }
  return chrome;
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
): Array<{ height: number; lead: number; chrome: number; longPart: boolean }> {
  if (blocks.length === 0) return [];
  const { probes, detach } = attachProbes(blocks, area);
  try {
    return probes.map(({ probe, first }) => {
      const rect = probe.getBoundingClientRect();
      return {
        height: rect.height,
        lead: first ? rect.top - first.getBoundingClientRect().top : 0,
        chrome: atomicChrome(probe),
        longPart: rect.height > area.heightPx &&
          Array.from(probe.querySelectorAll<HTMLElement>(PART_SELECTOR)).some((part) => isLongPart(part, area)),
      };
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
  host.setAttribute("data-mdv-measure", "");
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
    // A float beside one block must not narrow the next one in the shared host.
    const cell = document.createElement("div");
    cell.style.display = "flow-root";
    cell.appendChild(wrapped ?? probe);
    host.appendChild(cell);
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
