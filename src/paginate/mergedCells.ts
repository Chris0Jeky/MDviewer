/**
 * Tables with merged cells: where such a table breaks, and what its next page begins with.
 *
 * Where a table has a `colspan`, Paged.js counts the cells of the row that leaves the page, without their
 * spans, against the columns of the first row. A row with a merged cell has fewer, so Paged.js goes back to
 * the last row with one cell for each column. That row can be the first on its page: then each page held a
 * single row and laid out the others again, and the completeness audit refused the document.
 *
 * A page that begins below a `rowspan` needs that cell again. Paged.js fills such a row after the pattern of an
 * earlier one with more cells, in the source itself, and drops the cells that have no place in that pattern.
 */

import { PAGEDJS } from "../app/dom";
import { inOneColumn } from "./crossingRow";

const TOLERANCE_PX = 1;

/** The cells each source row was written with. */
const writtenCells = new WeakMap<Element, HTMLTableCellElement[]>();

/** Remember the cells of every row, before the first page is laid out. */
export function recordCells(source: ParentNode): void {
  for (const row of source.querySelectorAll("tr")) writtenCells.set(row, Array.from(row.cells));
}

/** The cells of a source that are in none of its rows any more. */
export function droppedCells(source: ParentNode): HTMLTableCellElement[] {
  return Array.from(source.querySelectorAll("tr")).flatMap((row) => (writtenCells.get(row) ?? []).filter((cell) => cell.parentNode !== row));
}

/** The page's overflow, from the first row that does not fit where Paged.js went back to one that does. */
export function overflowFromMergedCells(overflow: Range | undefined, rendered: Element): Range | undefined {
  const first = overflow?.startContainer.childNodes[overflow.startOffset];
  if (first?.nodeName !== "TR") return overflow;
  const table = (first as Element).closest("table");
  const page = rendered.closest(`.${PAGEDJS.pageContentClass}`)?.getBoundingClientRect();
  if (!table?.querySelector("[colspan]") || !page || !(page.height > 0) || !rendered.lastChild) return overflow;
  const rows = Array.from(table.rows);
  const row = rows.slice(rows.indexOf(first as HTMLTableRowElement)).find((candidate) => {
    const { right, bottom } = candidate.getBoundingClientRect();
    return right > page.right + TOLERANCE_PX || bottom > page.bottom + TOLERANCE_PX;
  });
  return !row || row === first ? overflow : overflowFrom(row, rendered);
}

/**
 * A `rowspan` cell that is cut has only the rows that stay. Where its text needs more than those, the last of them
 * grows, and the table no longer fits. The page then ends before that cell, if something stays above it.
 */
export function overflowFromGrowingCell(overflow: Range | undefined, rendered: Element): Range | undefined {
  const first = overflow?.startContainer.childNodes[overflow.startOffset];
  if (!(first instanceof HTMLTableRowElement)) return overflow;
  const table = first.closest("table");
  const content = rendered.closest<HTMLElement>(`.${PAGEDJS.pageContentClass}`);
  const page = content?.getBoundingClientRect();
  if (!table?.querySelector("[rowspan]") || !content || !page || !(page.height > 0) || !rendered.lastChild) return overflow;
  const group = first.parentElement!;
  const rows = Array.from(group.children).filter((row) => row instanceof HTMLTableRowElement);
  const find = (): number => {
    let cut = rows.indexOf(first);
    for (let index = cut - 1; index >= (group.previousElementSibling?.tagName === "TBODY" ? 0 : 1); index -= 1) {
      const { top } = rows[index]!.getBoundingClientRect();
      const end = Math.max(rows[cut - 1]!.getBoundingClientRect().bottom, page.bottom - TOLERANCE_PX);
      if (Array.from(rows[index]!.cells).some((cell) => (cell.rowSpan === 0 || index + cell.rowSpan > cut) && top + neededHeight(cell) > end)) cut = index;
    }
    return cut;
  };
  const cut = table.getClientRects()[0]!.left >= page.right ? inOneColumn(content, find) : find();
  return rows[cut] === first ? overflow : overflowFrom(rows[cut]!, rendered);
}

/** The height of what a cell holds, with its padding, also where the browser split it over columns. */
function neededHeight(cell: HTMLTableCellElement): number {
  const range = cell.ownerDocument.createRange();
  range.selectNodeContents(cell);
  const columns = new Map<number, { top: number; bottom: number }>();
  for (const { left, top, bottom, width, height } of range.getClientRects()) {
    if (!width || !height) continue;
    const box = cell.getClientRects();
    const part = Math.max(0, Array.from(box).findIndex((one) => left >= one.left - TOLERANCE_PX && left < one.right + TOLERANCE_PX));
    const seen = columns.get(part);
    columns.set(part, { top: Math.min(top, seen?.top ?? top), bottom: Math.max(bottom, seen?.bottom ?? bottom) });
  }
  const style = getComputedStyle(cell);
  const padding = [style.paddingTop, style.paddingBottom].reduce((sum, one) => sum + (parseFloat(one) || 0), 0);
  return [...columns.values()].reduce((sum, { top, bottom }) => sum + bottom - top, padding);
}

function overflowFrom(row: Element, rendered: Element): Range {
  const range = rendered.ownerDocument.createRange();
  range.selectNode(row);
  range.setEndAfter(rendered.lastChild!);
  return range;
}

/**
 * Give the source row that a page begins with its own cells and those that earlier rows reach down to it with a
 * `rowspan`, each in its column, before they are laid out.
 */
export function carryMergedCells(row: Node): void {
  if (!(row instanceof HTMLTableRowElement) || !row.closest("table")?.querySelector("[rowspan]")) return;
  let open: Array<{ cell: HTMLTableCellElement; column: number; end: number }> = [];
  for (const [index, one] of Array.from(row.parentElement!.children).entries()) {
    if (!(one instanceof HTMLTableRowElement)) continue;
    open = open.filter((span) => span.end > index).sort((a, b) => a.column - b.column);
    const cells: HTMLTableCellElement[] = [];
    let column = 0;
    let next = 0;
    const carry = (): void => {
      for (; open[next] && open[next]!.column <= column; next++) {
        const { cell, end } = open[next]!;
        const copy = cell.cloneNode(true) as HTMLTableCellElement;
        // A link or a note leads to the cell where it stands first.
        copy.querySelectorAll("[data-note]").forEach((note) => note.remove());
        for (const named of [copy, ...copy.querySelectorAll("[id]")]) if (!named.closest("svg")) named.removeAttribute("id");
        if (Number.isFinite(end)) copy.rowSpan = end - index;
        cells.push(copy);
        column += cell.colSpan;
      }
    };
    const starts: typeof open = [];
    for (const cell of writtenCells.get(one) ?? Array.from(one.cells)) {
      carry();
      cells.push(cell);
      if (cell.rowSpan !== 1) starts.push({ cell, column, end: cell.rowSpan === 0 ? Infinity : index + cell.rowSpan });
      column += cell.colSpan;
    }
    carry();
    if (one === row) {
      if (cells.length !== row.cells.length || cells.some((cell, at) => cell !== row.cells[at])) row.replaceChildren(...cells);
      return;
    }
    open.push(...starts);
  }
}
