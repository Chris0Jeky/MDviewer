/**
 * The most cells in a row of the table's own header; a header inside one of its cells does not count.
 * The size rules for wide tables go by this number. Count here, not in CSS: Chromium evaluates
 * `table:has(> thead > tr > :nth-child(7)) :is(th, td)` again for every cell each time it computes styles.
 */
export function headerCells(table: HTMLTableElement): number {
  return Math.max(0, ...Array.from(table.querySelectorAll<HTMLTableRowElement>(":scope > thead > tr"), (row) => row.cells.length));
}
