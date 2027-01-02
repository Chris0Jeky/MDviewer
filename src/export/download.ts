/**
 * FALLBACK export path — programmatic PDF via html2canvas-pro + jsPDF.
 *
 * Each `.pagedjs_page` is already a fully broken page, so we rasterize one canvas per
 * page and place it onto one PDF page at true paper size. Page-break safety is inherited
 * from Paged.js — we never re-flow. This path is rasterized (non-selectable, larger) and
 * is best-effort: it exists for browsers/PDF engines where `window.print()` is poor, and
 * for users who want a file without touching the print dialog.
 *
 * Always dark-on-white: html2canvas captures the on-screen DOM, and the print/light Shiki
 * side plus light callout backgrounds are forced for the paginated content.
 */

import type Html2Canvas from "html2canvas-pro";
import type { Settings } from "../app/settings";
import { ATTRS, CLASSES, IDS, PAGEDJS } from "../app/dom";
import { getDownloadDestination } from "./destination";
import { addLinks, linkAreas } from "./links";
import { writeHyphens } from "./hyphens";
import { paintFootnoteMarkers } from "./footnoteMarkers";
import { holdMarkersInClippedBoxes, paintListMarkers } from "./listMarkers";
import { markLatinRuns, paintRtlListMarkers } from "./rightToLeft";
import { captureLifecycleError, createOfflineCapture, offlineCaptureController } from "./offlineCapture";
import { addPackedPage, packPage } from "./pageImage";

export interface FallbackPdfOptions {
  scale?: number;
  fileName?: string;
  /**
   * Cooperative cancellation (#201). Checked before each page, before PDF assembly and before
   * the save handoff, and passed to the renderer. Once the save is handed off it is ignored.
   * After an abort the call settles once the renderer has and nothing reads `host` any more, so
   * the caller keeps its lease until then. `signal.reason` is what it throws.
   */
  signal?: AbortSignal;
  /** Called once per rasterized page with the 1-based page and the total. */
  onProgress?(done: number, total: number): void;
  /** Capture is complete; the native save or browser download is about to start. */
  onSaving?(destination: "native" | "browser"): void;
}

export type PdfExportResult = "saved" | "download-requested";

/** Paper dimensions in millimetres for the supported sizes. */
const PAGE_MM: Record<Settings["paperSize"], readonly [number, number]> = {
  a4: [210, 297],
  letter: [215.9, 279.4],
};

function requiredClonedStyles(document: Document): HTMLLinkElement[] {
  return Array.from(document.querySelectorAll<HTMLLinkElement>('link[rel~="stylesheet"]')).filter(link => {
    const alternate = link.rel.toLowerCase().split(/\s+/).includes("alternate");
    return !link.disabled && !alternate && Boolean(link.getAttribute("href"));
  });
}

/**
 * Observe the mounted clone before resource event tasks can dispatch. A failed
 * CSS request can retain a non-null sheet (including inaccessible cssRules), so
 * only an observed load event establishes success. Never inspect rule contents:
 * empty stylesheets and cross-origin sheets can both be valid.
 */
function observeClonedStyles(container: HTMLElement, frame = container.querySelector("iframe")) {
  const document = frame?.contentDocument;
  if (!frame || !document) return;

  const links = requiredClonedStyles(document);
  const deadline = Date.now() + 10_000;
  const records = links.map(link => {
    const href = link.href;
    let finish!: (loaded: boolean) => void;
    // An error can arrive long before onclone. Store a resolved outcome rather
    // than rejecting an as-yet-unawaited promise.
    const outcome = new Promise<boolean>(resolve => { finish = resolve; });
    let settled = false;
    const settle = (loaded: boolean) => {
      if (settled) return;
      settled = true;
      link.removeEventListener("load", onLoad);
      link.removeEventListener("error", onError);
      window.clearTimeout(timeout);
      finish(loaded);
    };
    const onLoad = () => settle(true);
    const onError = () => settle(false);
    link.addEventListener("load", onLoad);
    link.addEventListener("error", onError);
    const timeout = window.setTimeout(onError, Math.max(0, deadline - Date.now()));
    return { link, href, outcome, dispose: onError };
  });

  return {
    async ready(cloneDocument: Document): Promise<void> {
      if (cloneDocument !== document || frame.contentDocument !== document || !container.contains(frame)) {
        throw captureLifecycleError();
      }
      const current = requiredClonedStyles(document);
      if (current.length !== links.length || current.some((link, i) => link !== links[i])) {
        throw captureLifecycleError();
      }
      // Upstream's sheet polling can finish before the queued load/error event.
      // Await every outcome, rejecting promptly when any required link fails.
      await Promise.all(records.map(async ({ link, href, outcome }) => {
        if (!await outcome || link.href !== href || !link.sheet) {
          throw new Error("The PDF capture stylesheet could not load. Try Print / Save as PDF.");
        }
      }));
    },
    dispose() { records.forEach(record => record.dispose()); },
  };
}

/** Reject with the signal's reason as soon as it aborts; `work` stays observed either way. */
function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

async function waitForClonedFonts(document: Document, deadline: number, signal: AbortSignal): Promise<void> {
  const fonts = document.fonts;
  if (!fonts) return;
  await new Promise<void>((resolve, reject) => {
    const settle = (finish: () => void) => {
      window.clearTimeout(timeout);
      signal.removeEventListener("abort", onAbort);
      finish();
    };
    const onAbort = () => settle(() => reject(signal.reason));
    const timeout = window.setTimeout(() => {
      settle(() => reject(new Error("The PDF capture fonts did not finish loading. Try Print / Save as PDF.")));
    }, Math.max(0, deadline - Date.now()));
    signal.addEventListener("abort", onAbort, { once: true });
    fonts.ready.then(() => settle(() => {
      if (Array.from(fonts).some(font => font.status === "error")) {
        reject(new Error("The PDF capture fonts could not load. Try Print / Save as PDF."));
      } else resolve();
    }), error => settle(() => reject(error)));
  });
}

/**
 * A page is one column that Paged.js filled to its end, and what no longer fits stands in the next column, beside the
 * sheet. The copy rounds some blocks to 1/64 px more, which took the last paragraph of an exactly full page out of the PDF. So
 * the copy's column gets a pixel more, and up to a line while something still stands outside that does not in the preview.
 */
export function keepPageInOneColumn(sheet: HTMLElement, sourceSheet: HTMLElement): void {
  const columnOf = (root: HTMLElement): HTMLElement | null => root.querySelector<HTMLElement>(`.${PAGEDJS.pageContentClass}`);
  const [column, source] = [columnOf(sheet), columnOf(sourceSheet)];
  if (!column || !source || column.clientHeight === 0) return;
  const style = column.ownerDocument.defaultView!.getComputedStyle(column);
  const [height, margin] = [parseFloat(style.height), parseFloat(style.marginBottom) || 0]; // as `unzoomShrunkBlocks` left them
  // At last one pixel again: then it is too wide, not too long.
  for (const room of [1, 4, 12, 24, 1]) {
    column.style.setProperty("height", `${height + room}px`, "important");
    column.style.setProperty("margin-bottom", `${margin - room}px`, "important"); // the footnotes below stay where they are
    if (column.scrollWidth <= source.scrollWidth) return;
  }
}

/**
 * html2canvas measures its cloned target after onclone. Remove screen-only
 * ancestor scaling/clipping there, not on the live preview. Do not touch any
 * transform inside a sheet: those can be part of the no-slice layout itself.
 */
function prepareRasterClone(cloneDocument: Document, sheet: HTMLElement, sourceSheet: HTMLElement): void {
  const stack = sheet.closest<HTMLElement>(`.${PAGEDJS.pagesClass}`);
  if (stack) {
    stack.style.setProperty("transform", "none", "important");
    stack.style.setProperty("transition", "none", "important");
  }
  const host = sheet.closest<HTMLElement>(`#${IDS.pagedOutput}`);
  if (host) {
    host.style.setProperty("height", "auto", "important");
    host.style.setProperty("width", "auto", "important");
    host.style.setProperty("overflow", "visible", "important");
  }
  // Markdown-only mode parks a measurable but invisible preview. Reveal only
  // the copied sheet; inherited visibility in the live workspace stays intact.
  sheet.style.setProperty("visibility", "visible", "important");
  // The screen sheet's hairline border and shadow are paper-edge affordances, not
  // document ink. The border sits inside the sheet's border box, so the capture
  // would frame every PDF page with it. Paint it transparent rather than remove it:
  // its width stays, so every block keeps the place it has in the preview.
  sheet.style.setProperty("border-color", "transparent", "important");
  sheet.style.setProperty("box-shadow", "none", "important");

  // The cloner materializes ::before/::after before onclone, copying their
  // computed visibility inline. Revealing the sheet cannot override that copy.
  // Re-read the originating pseudo's visibility in the now-visible clone so
  // TOC leaders/counters return, while explicitly hidden author content stays
  // hidden. These tag/class names belong to html2canvas-pro's cloner and are
  // covered by real-raster regressions when that dependency changes.
  const view = cloneDocument.defaultView;
  if (!view) return;

  // SVG nodes, unlike ordinary HTML nodes, have every computed style inlined by
  // the cloner. Restore the authored visibility declaration so the now-visible
  // sheet can supply inheritance again. Preserve explicit inline/CSS/attribute
  // hiding; forcing every SVG visible would expose intentionally hidden content.
  const svgNodes = (root: HTMLElement) => Array.from(root.querySelectorAll<SVGElement>("svg, svg *"))
    .filter((node) => node.namespaceURI === "http://www.w3.org/2000/svg");
  const sourceSvg = svgNodes(sourceSheet);
  const copiedSvg = svgNodes(sheet);
  if (sourceSvg.length !== copiedSvg.length || sourceSvg.some((node, i) => node.localName !== copiedSvg[i]!.localName)) {
    throw new Error("The PDF capture clone changed the SVG structure. Try Print / Save as PDF.");
  }
  copiedSvg.forEach((node, i) => {
    const original = sourceSvg[i]!.style;
    const visibility = original.getPropertyValue("visibility");
    if (visibility) node.style.setProperty("visibility", visibility, original.getPropertyPriority("visibility"));
    else node.style.removeProperty("visibility");
  });

  // html2canvas's native checkbox painter ignores appearance:none and replaces
  // our background/border/tick with a grey control. Preserve the already-laid-out
  // static paint in the clone; the real disabled checkbox stays untouched.
  for (const checkbox of sheet.querySelectorAll<HTMLInputElement>("input.task-list-item-checkbox")) {
    const paint = cloneDocument.createElement("span");
    paint.className = checkbox.className;
    const style = view.getComputedStyle(checkbox);
    for (let i = 0; i < style.length; i++) {
      const property = style.item(i);
      paint.style.setProperty(property, style.getPropertyValue(property));
    }
    checkbox.replaceWith(paint);
  }
  for (const generated of sheet.querySelectorAll<HTMLElement>("html2canvaspseudoelement")) {
    const parent = generated.parentElement;
    if (!parent) continue;
    const before = parent.classList.contains("___html2canvas___pseudoelement_before");
    const after = parent.classList.contains("___html2canvas___pseudoelement_after");
    // v1 surrounds ordinary children; v2 clones both pseudos before them.
    // Their relative before/after order is stable. Match only a complete,
    // recognized set of direct generated children, never an arbitrary node.
    const peers = Array.from(parent.children).filter((child) => child.localName === "html2canvaspseudoelement");
    if (peers.length !== Number(before) + Number(after)) continue;
    const index = peers.indexOf(generated);
    let pseudo: "::before" | "::after";
    if (before && index === 0) pseudo = "::before";
    else if (after && index === (before ? 1 : 0)) pseudo = "::after";
    else continue;
    // The dotted TOC leader grows into the space left by the title. The cloner
    // copies its *used* width, turning it into a competing flex basis; rounding
    // can then shrink the title just enough to wrap it and reflow the whole page.
    if (pseudo === "::before" && parent.matches("a.toc-link")) generated.style.width = "auto";
    if (generated.style.visibility === "hidden") {
      generated.style.visibility = view.getComputedStyle(parent, pseudo).visibility;
    }
  }
}

/**
 * #258: html2canvas-pro 2.6 models CSS `zoom` itself and misplaces what is inside a zoomed
 * element: it unzooms each text run against its own parent's box, not the zoomed element's,
 * then scales again, so wrapped rows drift and child boxes are scaled twice. Pagination needs
 * `zoom` on Tier 3 blocks (a transformed block still fragments), but a captured sheet is a
 * fixed box, so the clone draws each one as the equivalent scale transform, which html2canvas
 * measures untransformed and scales correctly.
 *
 * The transformed block's layout box is its unscaled height. Paged.js lays a page out in a
 * multi-column box, so that taller box would fragment into an unseen second column; the
 * page's column grows by the difference first (a negative margin keeps any footnote area in
 * place). Nothing below the block is on the page: Tier 3 shrinks it to fill the page.
 *
 * #262: a block nested in a quote or callout must not make that container taller than the
 * preview paints it, so its bottom margin absorbs the same difference: the container still lays
 * out around the zoomed height while the block itself paints at the scale transform.
 */
function unzoomShrunkBlocks(sheet: HTMLElement): void {
  for (const block of sheet.querySelectorAll<HTMLElement>(`[${ATTRS.shrunk}]`)) {
    const zoom = Number(block.style.zoom);
    if (!(zoom > 0) || zoom === 1) continue;
    const zoomed = block.getBoundingClientRect();
    const column = block.closest<HTMLElement>(`.${PAGEDJS.pageContentClass}`);
    if (column) {
      const grow = Math.ceil(zoomed.height / zoom - zoomed.height) + 2;
      const height = column.getBoundingClientRect().height + grow;
      const margin = parseFloat(column.ownerDocument.defaultView?.getComputedStyle(column).marginBottom ?? "") || 0;
      column.style.setProperty("height", `${height}px`, "important");
      column.style.setProperty("margin-bottom", `${margin - grow}px`, "important");
    }
    block.style.removeProperty("zoom");
    // Same content width as the zoomed block, so every line wraps where it did.
    block.style.setProperty("box-sizing", "border-box", "important");
    block.style.setProperty("width", `${zoomed.width / zoom}px`, "important");
    block.style.setProperty("max-width", "none", "important");
    // Without a bottom edge of its own, a container would let the negative margin collapse
    // through it and keep its height; as a block formatting context it contains the margin.
    const parent = block.parentElement;
    if (parent && !parent.classList.contains("doc")) {
      const view = block.ownerDocument.defaultView!;
      const unscaled = block.getBoundingClientRect().height;
      const margin = parseFloat(view.getComputedStyle(block).marginBottom) || 0;
      if (view.getComputedStyle(parent).display === "block") parent.style.setProperty("display", "flow-root", "important");
      block.style.setProperty("margin-bottom", `${margin + zoomed.height - unscaled}px`, "important");
    }
    block.style.setProperty("transform-origin", "0 0", "important");
    block.style.setProperty("transform", `scale(${zoom})`, "important");
    // Unzoomed margins can move the block; put its top-left corner back.
    const scaled = block.getBoundingClientRect();
    const dx = zoomed.left - scaled.left;
    const dy = zoomed.top - scaled.top;
    block.style.setProperty("transform", `translate(${dx}px, ${dy}px) scale(${zoom})`, "important");
  }
}

/**
 * Display math zoomed to the column (`fitWideMath`) meets the same html2canvas `zoom` defect as
 * a Tier 3 block, but unlike Tier 3 it has content after it on the page. So the block keeps the
 * footprint the preview lays out (its zoomed height, margins and padding) and only its equation
 * is drawn as the equivalent scale transform; nothing after it moves.
 */
function unzoomFittedMath(sheet: HTMLElement): void {
  for (const block of sheet.querySelectorAll<HTMLElement>(`[${ATTRS.mathFit}]`)) {
    const zoom = Number(block.style.zoom);
    const equation = block.firstElementChild as HTMLElement | null;
    if (!(zoom > 0) || zoom === 1 || !equation) continue;
    const view = block.ownerDocument.defaultView!;
    const footprint = block.getBoundingClientRect();
    const drawn = equation.getBoundingClientRect();
    // Computed lengths are the unzoomed values; the zoomed block lays them out times `zoom`.
    const style = view.getComputedStyle(block);
    const zoomed = (value: string): string => `${(parseFloat(value) || 0) * zoom}px`;
    const box = {
      "margin-top": zoomed(style.marginTop),
      "margin-bottom": zoomed(style.marginBottom),
      "padding-top": zoomed(style.paddingTop),
      "padding-bottom": zoomed(style.paddingBottom),
    };
    block.style.removeProperty("zoom");
    for (const [property, value] of Object.entries(box)) block.style.setProperty(property, value, "important");
    block.style.setProperty("box-sizing", "border-box", "important");
    block.style.setProperty("height", `${footprint.height}px`, "important");
    // In a table cell, pinned to the zoomed width too: a cell sizes itself from its content's
    // layout width, and the equation below keeps its unscaled layout width (a transform does not
    // shrink layout), which would widen the cell and reflow the whole table. A block outside a
    // table already spans its column, so it keeps the width the preview gave it.
    if (block.closest("td, th")) {
      block.style.setProperty("width", `${footprint.width}px`, "important");
      block.style.setProperty("max-width", `${footprint.width}px`, "important");
    }
    block.style.setProperty("overflow", "visible", "important");
    equation.style.setProperty("width", `${drawn.width / zoom}px`, "important");
    equation.style.setProperty("max-width", "none", "important");
    equation.style.setProperty("transform-origin", "0 0", "important");
    equation.style.setProperty("transform", `scale(${zoom})`, "important");
    const scaled = equation.getBoundingClientRect();
    const dx = drawn.left - scaled.left;
    const dy = drawn.top - scaled.top;
    equation.style.setProperty("transform", `translate(${dx}px, ${dy}px) scale(${zoom})`, "important");
  }
}

/**
 * html2canvas-pro copies the whole document for every capture: each of 137 pages copied, styled and laid
 * out all 137. The copy needs only the page it draws. The other sheets stay as empty boxes of their fixed
 * size, so every position, page number and sibling selector is as before, and so does the source pane.
 */
function leftOutOfCopy(element: Element, page: HTMLElement): boolean {
  const box = element.parentElement;
  return !!box && (box.classList.contains(PAGEDJS.pageClass) || box.classList.contains(CLASSES.editorScroll)) &&
    !box.contains(page) && !page.contains(box);
}

/**
 * Raw HTML can make one page's look depend on another's content: a CSS counter counted across pages, or a
 * filter defined elsewhere. So do the line numbers of a listing that runs on. Only then is the whole document copied for each page. Footnotes set their
 * number outright (`buildSource.ts`), so they are no such case.
 */
function dependsOnOtherPages(host: HTMLElement): boolean {
  // A listing's line numbers count on from the page before.
  if (host.querySelector('svg[filter], [style*="url(" i], .with-line-numbers[data-split-from]')) return true;
  return Array.from(host.querySelectorAll('[style*="counter" i]')).some(element =>
    /counter/i.test(element.getAttribute("style")!.replace(/counter-set:\s*footnote-marker\s+\d+/, "")));
}

const TRIANGLES: Record<string, string> = { "disclosure-open": "▾", "disclosure-closed": "▸" };

/**
 * html2canvas draws the marker of whatever is a list item, a section's `<summary>` too, and writes one it
 * does not know, such as the triangle, as a number: "1." beside the title. It also counts the summary among
 * the items of the list around it. So in the clone the title is a plain block that starts with the triangle
 * as text, as wide as the browser's own marker, so that the title wraps where the page does.
 */
function paintSectionMarkers(sheet: HTMLElement): void {
  const doc = sheet.ownerDocument;
  for (const title of sheet.querySelectorAll<HTMLElement>("summary")) {
    const { display, listStyleType } = doc.defaultView!.getComputedStyle(title);
    const triangle = TRIANGLES[listStyleType];
    // A bullet or number the author chose is one the renderer draws.
    if (display !== "list-item" || !(triangle || listStyleType === "none")) continue;
    const marker = doc.createElement("span");
    marker.setAttribute("aria-hidden", "true");
    if (triangle) title.prepend(marker); // empty yet, it stands where the words start
    const words = marker.getBoundingClientRect().left;
    title.style.setProperty("display", "block", "important");
    const width = Math.abs(words - marker.getBoundingClientRect().left);
    marker.textContent = triangle ?? "";
    marker.style.cssText = `display:inline-block;text-indent:0;${width ? `width:${width}px` : ""}`;
  }
}

async function capturePage(html2canvas: typeof Html2Canvas, page: HTMLElement, scale: number, signal: AbortSignal, whole: boolean): Promise<HTMLCanvasElement> {
  signal.throwIfAborted();
  const container = page.ownerDocument.createElement("div");
  container.setAttribute("data-html2canvas-ignore", "true");
  container.style.cssText = "position:fixed;left:0;top:0;width:0;height:0;pointer-events:none";
  page.ownerDocument.body.append(container);
  let styles: ReturnType<typeof observeClonedStyles>;
  let prepared = false;
  try {
    const controller = offlineCaptureController(page.ownerDocument);
    const offline = controller ? await createOfflineCapture(page.ownerDocument, container, controller, signal) : undefined;
    const rendererContainer = offline ? page.ownerDocument.createElement("div") : container;
    if (offline) container.append(rendererContainer);
    const capture = html2canvas(page, {
      scale,
      backgroundColor: "#ffffff",
      useCORS: true,
      iframeContainer: rendererContainer,
      ignoreElements: element => !!offline?.ignoreElements(element) || (!whole && leftOutOfCopy(element, page)),
      // html2canvas-pro stops at the signal: its iframe-load, stylesheet, font, image, callback and
      // paint steps (2.6.8). Only synchronous layout/paint cannot be interrupted. It no longer waits
      // for `onclone` to finish, so every await in that callback must itself end at the signal.
      signal,
      onclone: async (cloneDocument, sheet) => {
        signal.throwIfAborted();
        if (!styles || sheet.ownerDocument !== cloneDocument) throw captureLifecycleError();
        await abortable(styles.ready(cloneDocument), signal);
        if (offline) {
          styles.dispose();
          cloneDocument = offline.adopt(cloneDocument);
          if (sheet.ownerDocument !== cloneDocument) throw captureLifecycleError();
          styles = observeClonedStyles(container, offline.frame);
          if (!styles) throw captureLifecycleError();
          await abortable(styles.ready(cloneDocument), signal);
          offline.validate();
        }
        prepareRasterClone(cloneDocument, sheet, page);
        // Revealing the sheet can use fonts after html2canvas's fonts.ready
        // wait. Resolve layout first, then start a fresh font deadline.
        sheet.getBoundingClientRect();
        await waitForClonedFonts(cloneDocument, Date.now() + 10_000, signal);
        // Measures settled geometry, so it runs once the fonts have loaded.
        unzoomShrunkBlocks(sheet);
        unzoomFittedMath(sheet);
        writeHyphens(sheet);
        keepPageInOneColumn(sheet, page);
        offline?.validate();
        paintFootnoteMarkers(sheet, page);
        holdMarkersInClippedBoxes(sheet);
        paintRtlListMarkers(sheet);
        paintListMarkers(sheet); // after it, which moves lines in Firefox
        paintSectionMarkers(sheet);
        markLatinRuns(sheet);
        prepared = true;
      },
      // Progress is surfaced by onProgress, not per-element console chatter.
      logging: false,
    }).then(
      canvas => ({ ok: true as const, canvas }),
      error => ({ ok: false as const, error }),
    );
    // In html2canvas-pro 2.6, renderElement -> toIFrame -> mountCloneInIFrame
    // mounts the final Document synchronously before renderElement's first
    // await. Attach now, in the same task; resource events and onclone run later.
    // Observing the capture rejection above also covers failures before mount.
    styles = observeClonedStyles(rendererContainer);
    // The lease holder waits for the renderer itself, never just for a rejection.
    const result = await capture;
    if (signal.aborted) {
      if (result.ok) result.canvas.width = result.canvas.height = 0;
      throw signal.reason;
    }
    if (!result.ok) throw result.error;
    if (!prepared) throw captureLifecycleError();
    return result.canvas;
  } finally {
    styles?.dispose();
    // Own the entire capture lifetime, including failures outside onclone.
    // Never query/remove unrelated library frames in the source document.
    container.remove();
  }
}

export async function exportPaginatedToPdf(
  host: HTMLElement,
  settings: Settings,
  opts: FallbackPdfOptions = {},
): Promise<PdfExportResult> {
  const [w, h] = PAGE_MM[settings.paperSize];
  const pages = Array.from(host.querySelectorAll<HTMLElement>(`.${PAGEDJS.pageClass}`));
  if (pages.length === 0) {
    throw new Error("No paginated pages to export. Render a document first.");
  }

  // Never aborts: callers that pass no signal keep the previous, uncancellable behavior.
  const signal = opts.signal ?? new AbortController().signal;
  // About 1 MB that only this path needs, so it is fetched here and not with the page. Both are
  // ready before the first capture, which must call the renderer and observe its clone in one task.
  const [{ jsPDF }, { default: html2canvas }] = await abortable(
    Promise.all([import("jspdf"), import("html2canvas-pro")]), signal).catch((error: unknown) => {
      signal.throwIfAborted();
      throw new Error("The PDF tools could not be loaded. Reload the page, or use Print / Save as PDF.", { cause: error });
    });

  const pdf = new jsPDF({
    orientation: "portrait",
    unit: "mm",
    format: settings.paperSize,
  });

  const DEFAULT_SCALE = 2;
  const MIN_SCALE = 0.5;
  const MAX_SCALE = 4;
  const requestedScale = opts.scale ?? DEFAULT_SCALE;
  const scale =
    Number.isFinite(requestedScale) && requestedScale >= MIN_SCALE && requestedScale <= MAX_SCALE
      ? requestedScale
      : DEFAULT_SCALE;

  const whole = dependsOnOtherPages(host);
  const links = linkAreas(pages);
  for (let i = 0; i < pages.length; i++) {
    const page = pages[i];
    if (!page) continue;
    const canvas = await capturePage(html2canvas, page, scale, signal, whole);
    try {
      signal.throwIfAborted();
      const packed = await packPage(canvas);
      signal.throwIfAborted();
      if (i > 0) pdf.addPage(settings.paperSize, "portrait");
      if (packed) addPackedPage(jsPDF, pdf, packed, `page-${i + 1}`, w, h);
      else pdf.addImage(canvas.toDataURL("image/png"), "PNG", 0, 0, w, h, undefined, "FAST");
      addLinks(pdf, links[i]!, w, h);
    } finally {
      // The PDF owns the encoded page; drop the full-resolution bitmap now, not at GC.
      canvas.width = canvas.height = 0;
    }
    opts.onProgress?.(i + 1, pages.length);
  }

  // The last point at which a cancel is honored: a native dialog or browser download cannot be recalled.
  signal.throwIfAborted();
  const filename = opts.fileName ?? "document.pdf";
  const destination = getDownloadDestination();
  opts.onSaving?.(destination ? "native" : "browser");
  if (destination) {
    await destination(pdf.output("blob"), filename);
    return "saved";
  }
  // jsPDF's promise covers generating and handing off the file, not a browser's
  // eventual disk write or download-prompt cancellation.
  await pdf.save(filename, { returnPromise: true });
  return "download-requested";
}
