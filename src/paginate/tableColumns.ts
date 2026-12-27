/**
 * Keeps the columns of a table whose row runs over several pages at the widths of the whole table.
 *
 * Paged.js puts a row on the page cell by cell, and each page holds only a piece of it. The browser sized
 * the columns to that piece: the first cell was laid out over the full width, then became narrower when the
 * next cell arrived, and text that had fitted ran over the page's end, where nothing looked for it again.
 */

/** On a source table: the widths of its columns in px, for every piece Paged.js makes of it. */
const COLUMNS_ATTR = "data-mdv-columns";

/** The column widths of a laid-out table, or null where the browser reports none. */
export function measureColumns(table: HTMLTableElement): string | null {
  const count = Math.max(0, ...Array.from(table.rows, (row) =>
    Array.from(row.cells).reduce((sum, cell) => sum + cell.colSpan, 0)));
  table.querySelectorAll(":scope > colgroup").forEach((group) => group.remove());
  const group = columnGroup(table.ownerDocument, new Array<string>(count).fill(""));
  table.prepend(group);
  // Cells may break a word anywhere (document.css), so one very long cell takes nearly all the width and leaves
  // the others a letter or two, on every page. Measure with whole words, unless they do not fit the page.
  const cells = Array.from(table.rows).flatMap((row) => Array.from(row.cells));
  for (const cell of cells) Object.assign(cell.style, { overflowWrap: "break-word", wordBreak: "normal" });
  if (table.getBoundingClientRect().width > table.parentElement!.clientWidth + 1) {
    for (const cell of cells) Object.assign(cell.style, { overflowWrap: "", wordBreak: "" });
  }
  const widths = Array.from(group.children, (column) => column.getBoundingClientRect().width);
  group.remove();
  return widths.some((width) => width > 0) ? widths.join(" ") : null;
}

/** Pin a source table's columns before layout. The widths take the place of its own `<colgroup>`. */
export function pinColumns(table: HTMLElement, widths: string): void {
  table.querySelectorAll(":scope > colgroup").forEach((group) => group.remove());
  table.style.tableLayout = "fixed";
  table.setAttribute(COLUMNS_ATTR, widths);
}

/** Give the tables around a node just put on the page their columns, if they are pinned. */
export function restoreColumns(rendered: Node): void {
  const start = rendered instanceof Element ? rendered : rendered.parentElement;
  for (let table = start?.closest(`table[${COLUMNS_ATTR}]`); table; table = table.parentElement?.closest(`table[${COLUMNS_ATTR}]`)) {
    if (table.querySelector(":scope > colgroup")) continue;
    const widths = table.getAttribute(COLUMNS_ATTR)!.split(" ").map((width) => `${width}px`);
    table.prepend(columnGroup(table.ownerDocument, widths));
  }
}

function columnGroup(doc: Document, widths: string[]): HTMLElement {
  const group = doc.createElement("colgroup");
  for (const width of widths) {
    const column = doc.createElement("col");
    column.style.width = width;
    group.append(column);
  }
  return group;
}
