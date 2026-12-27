/**
 * Finds the end of a page in a float (`align` on a table, an inline `float`) where Paged.js passes it by.
 *
 * A float adds no height to the block around it. Where a page holds nothing else of that block (the third
 * page of a long table with align="left", the first of one in a `<details>`), the block's box is empty, and
 * Paged.js does not look inside. It broke before the block, which starts the page, and stopped with "Layout
 * repeated", or it took the page for one with room left and went on without the rest of the float.
 */

import { CLASSES, PAGEDJS } from "../app/dom";
import type { OverflowFinder } from "./repeatHeader";

/** What a document can float: the sanitizer keeps `align` on a table and inline styles. */
export const FLOAT_SELECTOR = "table[align], [style*='float' i]";

const TOLERANCE_PX = 2;

/** The page's overflow, looked for again when a float runs over the page before it or without it. */
export function overflowFromFloat(
  overflow: Range | undefined,
  rendered: Element,
  bounds: DOMRect,
  layout: OverflowFinder,
): Range | undefined {
  const page = rendered.closest(`.${PAGEDJS.pageContentClass}`)?.getBoundingClientRect();
  if (!page || !(bounds.height > 0)) return overflow;
  const first = overflow?.startContainer.childNodes[overflow.startOffset];
  let missed = false;
  for (const float of rendered.querySelectorAll<HTMLElement>(FLOAT_SELECTOR)) {
    if (getComputedStyle(float).float === "none") continue;
    // Found in this float or before it, and not just at the block around it.
    if (overflow?.intersectsNode(float) && (first === float || !first?.contains(float))) break;
    const boxes = Array.from(float.getClientRects()).filter((box) => box.height > 0);
    const beside = (box: DOMRect): boolean => box.left >= page.right;
    if (!boxes[0] || beside(boxes[0]) || !boxes.some((box) => beside(box) || box.bottom > page.bottom + TOLERANCE_PX)) continue;
    // Boxes that hold their floats. The page ends in this float, so nothing beside it moves.
    for (let around = float.parentElement; around && around !== rendered; around = around.parentElement) {
      const display = getComputedStyle(around).display;
      if (display === "block") around.style.display = "flow-root";
      else if (display === "list-item") around.style.display = "flow-root list-item";
      if (around.classList.contains(CLASSES.doc)) break;
    }
    missed = true;
    break;
  }
  return missed ? layout.findOverflow(rendered, bounds) : overflow;
}
