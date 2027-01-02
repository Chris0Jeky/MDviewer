/**
 * Paged.js lifecycle handler for MDviewer.
 *
 * Paged.js `registerHandlers` is GLOBAL and ADDITIVE — registering the same handler
 * twice makes its hooks fire twice. So registration must be guarded by a module flag
 * (`registerHandlersOnce`), and the handler must reach the current page area / render
 * host through module-level holders rather than constructor args (the chunker
 * instantiates handlers internally, so we can't pass our own dependencies in).
 *
 * Hooks:
 *   filter(content)         -> undo Paged.js's bogus "undisplayed" marks (restoreDisplayedElements).
 *   afterParsed(parsed)     -> (async) fit wide display math, in-context heights, Tier-3 shrink,
 *                              Tier-4 split marking, then index the source refs (indexSourceRefs).
 *   onPageLayout() / renderNode(..) -> repeat a continued table's header (repeatHeader.ts) and its merged
 *                              cells (mergedCells.ts), and keep the browser's own "Details" off a
 *                              continued section.
 *   renderNode(..)          -> keep the columns of a table with a row over several pages (tableColumns.ts).
 *   beforePageLayout(..) / renderNode(..) -> keep notes and text from cutting each other (footnoteRoom.ts).
 *   onOverflow(..)          -> find the overflow of a float (floatOverflow.ts) and of a table with merged cells
 *                              (mergedCells.ts); break before a row that runs over the page's end (crossingRow.ts);
 *                              hold the columns of the table that is cut (tableColumns.ts);
 *                              take that header off a page it leaves no room on; break a word
 *                              where the browser hyphenated it (brokenWord.ts).
 *   afterOverflowRemoved(..) -> take Paged.js's hyphen back where it has no room (brokenWord.ts), and let go
 *                              of the held columns where the table fits without (tableColumns.ts).
 *   afterPageLayout(pageEl) -> stamp a stable `data-page-number` on each page.
 *   afterRendered(..)       -> count the pages added for notes, then resolve TOC leader page numbers.
 */

import type { PageArea } from "./measure";
import { capCarriedNotes, keepNotedLineWhole } from "./footnoteRoom";
import { FLOAT_SELECTOR, overflowFromFloat } from "./floatOverflow";
import { dropCrowdingHyphen, overflowFromHyphen } from "./brokenWord";
import { overflowFromCrossingRow } from "./crossingRow";
import { carryMergedCells, overflowFromGrowingCell, overflowFromMergedCells, recordCells } from "./mergedCells";
import { dropCrowdingHeaders, repeatTableHeaders, type OverflowFinder } from "./repeatHeader";
import { fitWideMath, markOverTallSplittable, markWideTables, recordSourceHeights, shrinkToFit } from "./shrinkToFit";
import { holdColumns, releaseColumns, restoreColumns } from "./tableColumns";
import { PAGEDJS, CLASSES } from "../app/dom";

/** Set by registerHandlersOnce: how the handler reads the current printable area. */
let areaProvider: (() => PageArea) | null = null;

/** Set by paginate(): the host element the current run renders into. */
let renderHost: HTMLElement | null = null;

/** True once registerHandlers has been called for our handler (idempotency latch). */
let registered = false;

/** Shared in-flight import/registration so overlapping renders cannot double-register. */
let registrationPromise: Promise<void> | null = null;

/** Monotonic page counter, reset per pagination run via setPaginationHost. */
let pageCounter = 0;

/**
 * Optional per-page progress sink. Paged.js layout is not incremental and gives no
 * progress signal of its own, so `afterPageLayout` is the only honest one available.
 * The App sets this immediately before `paginate()` and clears it in a `finally`;
 * renders are serialized (see createRenderScheduler), so at most one sink is ever live.
 */
let progressSink: ((page: number) => void) | null = null;

/** Install (or clear, with `null`) the per-page pagination progress sink. */
export function setPaginationProgress(sink: ((page: number) => void) | null): void {
  progressSink = sink;
}

/**
 * Point the handler at the host that the active pagination run renders into.
 * Called by paginate() immediately before previewer.preview(). Resets the per-run
 * page counter so `data-page-number` stamping starts at 1 for each fresh run.
 */
export function setPaginationHost(host: HTMLElement): void {
  renderHost = host;
  pageCounter = 0;
}

/**
 * Register the MDviewer handler exactly once and (re)bind the page-area provider.
 * Safe to call on every pagination run: the global registerHandlers is invoked only
 * the first time; subsequent calls just refresh the area provider (settings change
 * the printable area between runs without re-registering the handler).
 */
export async function registerHandlersOnce(area: () => PageArea): Promise<void> {
  areaProvider = area;
  if (registered) return;

  registrationPromise ??= import("pagedjs")
    .then(({ Handler, registerHandlers }) => {
      class MDViewerHandler extends Handler {
        /** The headers repeated on the page being laid out, and whether its first node is still to come. */
        private headers: HTMLElement[] = [];
        private pageStart = false;
        /** Whether the document floats anything: most do not, and need no look at every page. */
        private floats = false;

        /** Post-parse filter: undo Paged.js marking every inline-styled element hidden. */
        filter(content: ParentNode): void {
          restoreDisplayedElements(content);
        }

        /** Pre-layout: fit wide math, measure in context, then Tier 3 shrink and Tier 4 split marking. */
        async afterParsed(parsed: ParentNode): Promise<void> {
          markWideTables(parsed);
          if (areaProvider) {
            const area = areaProvider();
            await fitWideMath(parsed, area);
            recordSourceHeights(parsed, area);
            shrinkToFit(parsed, area);
            markOverTallSplittable(parsed, area);
          }
          this.floats = parsed.querySelector(FLOAT_SELECTOR) !== null;
          // Last: every afterParsed that can replace source nodes has run (Paged.js's
          // own handlers registered first and only set attributes).
          indexSourceRefs(parsed);
          recordCells(parsed);
        }

        /** Paged.js's own handler has placed the notes carried over from the page before. */
        beforePageLayout(page: { element: HTMLElement }, content: unknown): void {
          capCarriedNotes(page.element, content !== undefined); // a page cloned for notes gets no content
        }

        onPageLayout(): void {
          this.headers = [];
          this.pageStart = true;
        }

        /** Only a page's first node can continue a table; Paged.js has rebuilt its ancestors by now. */
        renderNode(rendered: Node, source: Node): void {
          if (this.pageStart) {
            this.pageStart = false;
            this.headers = repeatTableHeaders(rendered, source);
            hideContinuedSummaries(rendered);
            carryMergedCells(source);
          }
          restoreColumns(rendered);
          keepNotedLineWhole(rendered); // Paged.js's own handlers ran first: the notes are placed
        }

        onOverflow(
          overflow: Range | undefined,
          rendered: Element,
          bounds: DOMRect,
          layout: OverflowFinder,
        ): Range | null | undefined {
          const seen = overflowFromMergedCells(this.floats ? overflowFromFloat(overflow, rendered, bounds, layout) : overflow, rendered);
          const found = overflowFromHyphen(overflowFromGrowingCell(overflowFromCrossingRow(seen, rendered), rendered), rendered);
          const withoutHeaders = dropCrowdingHeaders(this.headers, found, rendered, bounds, layout);
          if (withoutHeaders === undefined) {
            holdColumns(found);
            return found === overflow ? undefined : found ?? null;
          }
          const last = overflowFromHyphen(
            overflowFromGrowingCell(overflowFromCrossingRow(overflowFromMergedCells(withoutHeaders ?? undefined, rendered), rendered), rendered),
            rendered,
          );
          holdColumns(last);
          return last ?? null;
        }

        /** The page is cut, and Paged.js has written its hyphen there. */
        afterOverflowRemoved(_removed: unknown, rendered: Element): void {
          dropCrowdingHyphen(rendered);
          releaseColumns();
        }

        /** Stamp a stable 1-based page number on each laid-out page. */
        afterPageLayout(pageElement: unknown): void {
          this.headers = []; // settled: a later resize of any page must not touch them
          const el = pageElement as HTMLElement | null | undefined;
          if (!el || typeof el.setAttribute !== "function") return;
          pageCounter += 1;
          if (!el.getAttribute(PAGEDJS.pageNumberAttr)) {
            el.setAttribute(PAGEDJS.pageNumberAttr, String(pageCounter));
          }
          // Progress reporting must never be able to break layout.
          if (progressSink) {
            try {
              progressSink(pageCounter);
            } catch {
              /* a failing progress display is not worth losing the pagination over */
            }
          }
        }

        /** Post-layout: fill TOC leader page numbers from the now-laid-out pages. */
        afterRendered(_pages: unknown, chunker: ClonedPagesChunker): void {
          countClonedPages(chunker);
          if (renderHost) fillTocPageNumbers(renderHost);
        }
      }

      registerHandlers(MDViewerHandler);
      registered = true;
    })
    .catch((error: unknown) => {
      // A transient chunk-load failure should be retryable on the next render.
      registrationPromise = null;
      throw error;
    });

  await registrationPromise;
}

/**
 * A browser writes its own "Details" line over a `<details>` without a `<summary>`, which is what
 * Paged.js rebuilds on the page where a section continues. An undisplayed summary keeps it away.
 * `rendered` is the first node laid out on the page.
 */
export function hideContinuedSummaries(rendered: Node): void {
  for (let el = rendered.parentElement; el; el = el.parentElement) {
    if (!(el instanceof HTMLDetailsElement) || !el.hasAttribute("data-split-from") || el.querySelector(":scope > summary")) continue;
    const summary = el.ownerDocument.createElement("summary");
    summary.style.display = "none";
    el.prepend(summary);
  }
}

/** The part of Paged.js's chunker that `clonePage` leaves behind. */
interface ClonedPagesChunker {
  total: number;
  pages: Array<{ element: HTMLElement; index(position: number): void }>;
  pagesArea: HTMLElement;
}

/**
 * Paged.js 0.4.3 adds a page for notes that outlast the text (`clonePage`) without counting it:
 * the footer read "3 / 2", and such pages shared one page number. Count and number them (#494).
 */
export function countClonedPages(chunker: ClonedPagesChunker): void {
  chunker.total = chunker.pages.length;
  chunker.pagesArea.style.setProperty("--pagedjs-page-count", String(chunker.total));
  chunker.pages.forEach((page, position) => {
    page.index(position);
    // A page cloned from the first one kept its class, and with it the title page's blank footer.
    if (position > 0) page.element.classList.remove("pagedjs_first_page");
  });
}

/**
 * Give the parsed source the `indexOfRefs` map Paged.js already reads before querying.
 * Paged.js's `findRef(ref, doc)` returns `doc.indexOfRefs[ref]` when present and
 * otherwise runs `doc.querySelector("[data-ref='…']")`. It indexes the rendered pages
 * but never the source, so every break token and end-token lookup scanned the whole
 * source: cost grows with pages x document size (#202). The map holds the first
 * element per ref in document order, exactly what that querySelector returns, so
 * layout is unchanged; refs are unique per parse and the source is not restructured
 * after afterParsed.
 */
export function indexSourceRefs(parsed: ParentNode): void {
  const index: Record<string, Element> = {};
  for (const el of parsed.querySelectorAll("[data-ref]")) {
    const ref = el.getAttribute("data-ref");
    if (ref && !(ref in index)) index[ref] = el;
  }
  (parsed as ParentNode & { indexOfRefs?: Record<string, Element> }).indexOfRefs = index;
}

/**
 * Paged.js 0.4.3's UndisplayedFilter marks EVERY element carrying an inline `style`
 * attribute `data-undisplayed` (its `removable()` only exempts an inline display other
 * than none), so every Shiki `<pre style="background-color:…">` is treated as hidden.
 * Breaks.processBreaks then skips it when propagating a heading's `break-after: avoid`:
 * the keep-with-next lands on the NEXT block after the code (often the next heading)
 * instead of the code. When that next heading is pushed into an overflow column on a page
 * that began inside the code block, Paged.js backs up to the code block's start, lays the
 * same content out again and stops with "Layout repeated" — silently dropping the rest of
 * the document. Clearing the bogus mark before Breaks runs restores correct propagation.
 * An element whose inline style really hides it keeps the mark.
 */
export function restoreDisplayedElements(content: ParentNode): void {
  for (const el of content.querySelectorAll<HTMLElement>("[data-undisplayed]")) {
    if (el.hasAttribute("style") && el.style.display !== "none") delete el.dataset.undisplayed;
  }
}

/**
 * Resolve TOC page numbers (LIBRARY_NOTES method 2): for each `a.toc-link`, find its
 * target heading by the href fragment, walk up to the owning `.pagedjs_page`, read that
 * page's `data-page-number`, and stash it on `link.dataset.page`. This is the only
 * source of the shown number: document.css renders `attr(data-page)` on screen, in print
 * and in the rasterized export (cssBuilder emits no `target-counter`, #202).
 */
export function fillTocPageNumbers(host: HTMLElement): void {
  const links = host.querySelectorAll<HTMLAnchorElement>(`a.${CLASSES.tocLink}`);
  for (const link of links) {
    const href = link.getAttribute("href");
    if (!href || !href.startsWith("#")) continue;
    let id: string;
    try {
      id = decodeURIComponent(href.slice(1));
    } catch {
      continue;
    }
    if (!id) continue;

    // Resolve the target by id (escape for use in a CSS selector when available).
    const target = findById(host, id);
    if (!target) continue;

    const page = target.closest<HTMLElement>(`.${PAGEDJS.pageClass}`);
    const pageNumber = page?.getAttribute(PAGEDJS.pageNumberAttr);
    if (pageNumber) link.dataset.page = pageNumber;
  }
}

/** Find an element by id within a host, tolerating ids that aren't valid selectors. */
export function findById(host: HTMLElement, id: string): HTMLElement | null {
  const cssEscape = (globalThis as { CSS?: { escape?: (s: string) => string } }).CSS?.escape;
  if (cssEscape) {
    return host.querySelector<HTMLElement>(`#${cssEscape(id)}`);
  }
  // Fallback: scan by attribute (no CSS.escape in the environment).
  const all = host.querySelectorAll<HTMLElement>("[id]");
  for (const el of all) {
    if (el.id === id) return el;
  }
  return null;
}
