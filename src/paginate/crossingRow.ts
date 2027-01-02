/**
 * Breaks a table before the row that runs over the end of the page, where the browser does not.
 *
 * Paged.js finds the end of a page by what the browser put in the next column. Firefox does not split a
 * table over columns on screen. A table longer than its page runs out at the bottom instead: Paged.js then
 * broke only before the first row that starts below the page, and the row before it stayed there, cut. And a
 * long table that does not start its page moves to the next column whole, which leaves a heading above it
 * alone, so Paged.js could not go on. The completeness audit refuses both, so the document did not show.
 */

import { PAGEDJS } from "../app/dom";
import { FLEX_ROWS_ATTR } from "./flexRows";

const TOLERANCE_PX = 1;

/** The page's overflow, from the row that runs over the page's end where the browser kept the table in one piece. */
export function overflowFromCrossingRow(overflow: Range | undefined, rendered: Element): Range | undefined {
  const content = rendered.closest<HTMLElement>(`.${PAGEDJS.pageContentClass}`);
  // The box as it is now: notes placed on the page while it was laid out have made it shorter.
  const page = content?.getBoundingClientRect();
  if (!content || !page || !(page.height > 0) || !rendered.lastChild) return overflow;
  const end = page.bottom + TOLERANCE_PX;
  for (const table of rendered.querySelectorAll(`table:not([${FLEX_ROWS_ATTR}])`) as NodeListOf<HTMLTableElement>) {
    const box = boxOfWholeTable(table);
    if (!box) continue;
    const moved = box.left >= page.right;
    if (moved ? !mayStartHere(table, rendered, page) : box.bottom <= end) continue;
    const rows = Array.from(table.rows).filter((row) => row.parentElement?.tagName !== "THEAD");
    // What stays must leave room for the table's last border, or Firefox moves it to the next column again.
    const find = (): HTMLTableRowElement | undefined => rows.find((row) => row.getBoundingClientRect().bottom > (moved ? page.bottom - TOLERANCE_PX : end));
    const row = moved ? inOneColumn(content, find) : find();
    if (!row || (moved && row === rows[0])) continue; // a header needs a row below it
    const range = rendered.ownerDocument.createRange();
    range.selectNode(row);
    if (!moved && overflow && range.compareBoundaryPoints(Range.START_TO_START, overflow) >= 0) return overflow;
    range.setEndAfter(rendered.lastChild);
    return range;
  }
  return overflow;
}

/** The box of a table that the browser did not split, or null where it has one for each part. */
export function boxOfWholeTable(table: HTMLTableElement): { left: number; bottom: number } | null {
  // Firefox counts a caption as a box of its own.
  const parts = table.caption ? [table.tHead, ...table.tBodies, table.tFoot].filter((part) => part !== null) : [table];
  const boxes = parts.flatMap((part) => Array.from(part.getClientRects()));
  if (!boxes[0] || boxes.length > parts.length || boxes.some((box) => Math.abs(box.left - boxes[0]!.left) > TOLERANCE_PX)) return null;
  return { left: boxes[0].left, bottom: Math.max(...boxes.map((box) => box.bottom)) };
}

/** Measure in one endless column, where a table stands where it would have started. */
export function inOneColumn<T>(content: HTMLElement, measure: () => T): T {
  const height = content.style.getPropertyValue("height");
  const priority = content.style.getPropertyPriority("height");
  content.style.setProperty("height", "1000000px", "important");
  const result = measure();
  content.style.setProperty("height", height, priority);
  return result;
}

/** Whether a table in the next column is one that may be split, and the first thing there. */
function mayStartHere(table: HTMLElement, rendered: Element, page: DOMRect): boolean {
  let before: Element | null = null;
  for (let element: Element | null = table; element && element !== rendered; element = element.parentElement) {
    if (getComputedStyle(element).breakInside === "avoid") return false;
    before ??= element.previousElementSibling;
  }
  const last = before && Array.from(before.getClientRects()).at(-1);
  return !!last && last.left < page.right;
}
