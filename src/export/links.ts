/**
 * The links of Download PDF. Its pages are pictures, so a link is an invisible area laid over the place
 * where the picture shows it. The areas are read from the pages on screen, which the pictures copy.
 */

import type { jsPDF as JsPdf } from "jspdf";

/** Where a click leads: an address, or a page (from 0) and how far down it, as a share of its height. */
type Target = { url: string } | { page: number; top: number };

/** A place on a page, as shares of its width and height. */
export interface LinkArea { x: number; y: number; width: number; height: number; target: Target }

/** What a reader can do with an address in a PDF. Any other kind stays words. */
const SCHEMES = ["http:", "https:", "mailto:", "tel:"];

function webAddress(href: string): string | null {
  try {
    const url = new URL(href.startsWith("//") ? `https:${href}` : href);
    return SCHEMES.includes(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

const share = (value: number): number => Math.min(1, Math.max(0, value));

/** The part of a box that `clips`, the elements around it that cut off what overflows them, leave to see. */
function visiblePart(box: DOMRect, clips: readonly DOMRect[]): { left: number; top: number; right: number; bottom: number } {
  let { left, top, right, bottom } = box;
  for (const clip of clips) {
    left = Math.max(left, clip.left); top = Math.max(top, clip.top);
    right = Math.min(right, clip.right); bottom = Math.min(bottom, clip.bottom);
  }
  return { left, top, right, bottom };
}

/** The link areas of every page, in the order of `pages`. */
export function linkAreas(pages: readonly HTMLElement[]): LinkArea[][] {
  const papers = pages.map(page => page.getBoundingClientRect());
  // The first element with that id is the one a link goes to, else the first anchor of that name, as in a browser.
  let names: Map<string, { element: Element; page: number }> | undefined;
  const named = (name: string): { element: Element; page: number } | undefined => {
    if (!names) {
      names = new Map();
      for (const [page, sheet] of pages.entries()) {
        for (const element of sheet.querySelectorAll("[id]")) if (element.id && !names.has(element.id)) names.set(element.id, { element, page });
      }
      for (const [page, sheet] of pages.entries()) {
        for (const element of sheet.querySelectorAll("a[name]")) {
          const name = element.getAttribute("name")!;
          if (name && !names.has(name)) names.set(name, { element, page });
        }
      }
    }
    return names.get(name);
  };
  const section = (link: Element, raw: string): Target | null => {
    let name = raw;
    try { name = decodeURIComponent(raw); } catch { /* A name with a stray % is looked up as written. */ }
    const found = named(raw) ?? named(name);
    if (!found) return ["", "top"].includes(name.toLowerCase()) ? { page: 0, top: 0 } : null;
    if (/^H[1-6]$/.test(found.element.tagName) && found.element.contains(link)) return null; // a heading's link to itself
    const paper = papers[found.page]!;
    const drawn = found.element.getClientRects().length > 0;
    return { page: found.page, top: drawn && paper.height ? share((found.element.getBoundingClientRect().top - paper.top) / paper.height) : 0 };
  };

  const clipping = new Map<Element, DOMRect | null>();
  const clipsAround = (link: Element, page: Element): DOMRect[] => {
    const clips: DOMRect[] = [];
    for (let around = link.parentElement; around && around !== page; around = around.parentElement) {
      let clip = clipping.get(around);
      if (clip === undefined) {
        const { overflowX, overflowY, display } = getComputedStyle(around);
        clip = display !== "inline" && /hidden|clip|auto|scroll/.test(`${overflowX} ${overflowY}`) ? around.getBoundingClientRect() : null;
        clipping.set(around, clip);
      }
      if (clip) clips.push(clip);
    }
    return clips;
  };

  return pages.map((page, index) => {
    const paper = papers[index]!;
    const areas: LinkArea[] = [];
    if (!paper.width || !paper.height) return areas;
    for (const link of page.querySelectorAll("a[href]")) {
      if (link.closest("[data-html2canvas-ignore]")) continue; // left out of the picture
      const href = link.getAttribute("href")!.trim();
      const url = href.startsWith("#") ? null : webAddress(href);
      const target = href.startsWith("#") ? section(link, href.slice(1)) : url && { url };
      if (!target) continue;
      // One area for each line of its words. A picture in it is taller than the line it stands on.
      const boxes = [link, ...link.querySelectorAll("img, svg")].flatMap(element => Array.from(element.getClientRects()));
      const clips = clipsAround(link, page);
      for (const whole of boxes) {
        const box = visiblePart(whole, clips);
        const x = share((box.left - paper.left) / paper.width);
        const y = share((box.top - paper.top) / paper.height);
        const width = share((box.right - paper.left) / paper.width) - x;
        const height = share((box.bottom - paper.top) / paper.height) - y;
        if (width > 0 && height > 0) areas.push({ x, y, width, height, target });
      }
    }
    return areas;
  });
}

/** Lay `areas` over the page of `pdf` drawn last. The page a link leads to may still be to come. */
export function addLinks(pdf: JsPdf, areas: readonly LinkArea[], pageWidth: number, pageHeight: number): void {
  for (const { x, y, width, height, target } of areas) {
    pdf.link(x * pageWidth, y * pageHeight, width * pageWidth, height * pageHeight,
      "url" in target ? { url: target.url } : { pageNumber: target.page + 1, top: target.top * pageHeight });
  }
}
