/**
 * Keeps the columns of a table whose row runs over several pages at the widths of the whole table.
 *
 * Paged.js puts a row on the page cell by cell, and each page holds only a piece of it. The browser sized
 * the columns to that piece: the first cell was laid out over the full width, then became narrower when the
 * next cell arrived, and text that had fitted ran over the page's end, where nothing looked for it again.
 */

/** On a source table: the widths of its columns in px, for every piece Paged.js makes of it. */
const COLUMNS_ATTR = "data-mdv-columns";

/**
 * Widths for the columns of a laid-out table that together keep its width, or null where they cannot be pinned:
 * the browser reports none, or the table is wider than its place already.
 *
 * They are the browser's own, with narrow columns raised towards their longest word. Cells may break a word anywhere
 * (document.css), so one long cell takes nearly all the width and leaves the others a letter or two. Where the
 * longest words do not fit side by side (hashes, long addresses), a column is raised to an equal share at most.
 */
export function chooseColumns(table: HTMLTableElement): string | null {
  const count = Math.max(0, ...Array.from(table.rows, (row) =>
    Array.from(row.cells).reduce((sum, cell) => sum + cell.colSpan, 0)));
  table.querySelectorAll(":scope > colgroup").forEach((group) => group.remove());
  const group = columnGroup(table.ownerDocument, new Array<string>(count).fill(""));
  table.prepend(group);
  const measure = (): number[] => Array.from(group.children, (column) => column.getBoundingClientRect().width);
  const natural = measure();
  const room = natural.reduce((sum, width) => sum + width, 0);
  const fits = room > 0 && table.getBoundingClientRect().width <= table.parentElement!.clientWidth + 1;

  const cells = Array.from(table.rows).flatMap((row) => Array.from(row.cells));
  for (const cell of cells) Object.assign(cell.style, { overflowWrap: "break-word", wordBreak: "normal" });
  const { width, minWidth, maxWidth } = table.style;
  Object.assign(table.style, { width: "min-content", minWidth: "0", maxWidth: "none" });
  const words = measure();
  Object.assign(table.style, { width, minWidth, maxWidth });
  for (const cell of cells) Object.assign(cell.style, { overflowWrap: "", wordBreak: "" });
  group.remove();
  return fits ? shareWidths(natural, words, room).map((share) => `${share}px`).join(" ") : null;
}

/**
 * The `natural` widths, raised to the `words` they hold as far as `room` allows, at the cost of the wider columns.
 * Those keep half their width at least: they hold the text that makes the row long.
 */
export function shareWidths(natural: number[], words: number[], room: number): number[] {
  const total = (widths: number[]): number => widths.reduce((sum, width) => sum + width, 0);
  const together = total(words) <= room;
  const least = words.map((width) => (together ? width : Math.min(width, room / words.length)));
  const lacks = natural.map((width, index) => Math.max(0, least[index]! - width));
  const spares = natural.map((width, index) => (lacks[index]! > 0 ? 0 : Math.min(width - least[index]!, width / 2)));
  const [missing, spare] = [total(lacks), total(spares)];
  const moved = Math.min(missing, spare);
  if (!(moved > 0)) return natural;
  return natural.map((width, index) => width + (lacks[index]! / missing - spares[index]! / spare) * moved);
}

/** Pin a table's columns, a clone's or before layout a source's. The widths take the place of its own `<colgroup>`. */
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
    const widths = table.getAttribute(COLUMNS_ATTR)!.split(" ");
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
