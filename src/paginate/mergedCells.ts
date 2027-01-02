/**
 * Tables with merged cells: where such a table breaks, and what its next page begins with.
 *
 * Where a table has a `colspan`, Paged.js counts the cells of the row that leaves the page, without their
 * spans, against the columns of the first row. A row with a merged cell has fewer, so Paged.js goes back to
 * the last row with one cell for each column. That row can be the first on its page: then each page held a
 * single row and laid out the others again, and the completeness audit refused the document.
 */

import { PAGEDJS } from "../app/dom";

const TOLERANCE_PX = 1;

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
  if (!row || row === first) return overflow;
  const range = rendered.ownerDocument.createRange();
  range.selectNode(row);
  range.setEndAfter(rendered.lastChild);
  return range;
}

/**
 * Give the source row that a page begins with the cells that earlier rows reach down to it with a `rowspan`, each
 * in its column, before its own cells are laid out. Paged.js does this only where an earlier row has more cells,
 * so below a row such as `<th rowspan="9">…<td colspan="5">` the next page lacked its first column.
 */
export function carryMergedCells(row: Node): void {
  if (!(row instanceof HTMLTableRowElement) || !row.closest("table")?.querySelector("[rowspan]")) return;
  const seen = new Set<string>();
  let open: Array<{ cell: HTMLTableCellElement; column: number; end: number }> = [];
  for (const [index, one] of Array.from(row.parentElement!.children).entries()) {
    if (!(one instanceof HTMLTableRowElement)) continue;
    open = open.filter((span) => span.end > index).sort((a, b) => a.column - b.column);
    // A cell that an earlier row has too was put here for an earlier page, or just now by Paged.js.
    const own = Array.from(one.cells).filter((cell) => !cell.dataset.ref || !seen.has(cell.dataset.ref));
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
    for (const cell of own) {
      carry();
      cells.push(cell);
      if (cell.rowSpan !== 1) starts.push({ cell, column, end: cell.rowSpan === 0 ? Infinity : index + cell.rowSpan });
      column += cell.colSpan;
      if (cell.dataset.ref) seen.add(cell.dataset.ref);
    }
    carry();
    if (one === row) {
      if (cells.length !== row.cells.length || cells.some((cell, at) => cell.dataset.ref !== row.cells[at]!.dataset.ref)) row.replaceChildren(...cells);
      return;
    }
    open.push(...starts);
  }
}
