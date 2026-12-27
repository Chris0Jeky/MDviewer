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
  const own = Array.from(table.querySelectorAll(":scope > colgroup"));
  own.forEach((group) => group.remove());
  const group = columnGroup(table.ownerDocument, new Array<string>(count).fill(""));
  table.prepend(group);
  const measure = (): number[] => Array.from(group.children, (column) => column.getBoundingClientRect().width);
  const natural = measure();
  const room = natural.reduce((sum, width) => sum + width, 0);
  const cells = Array.from(table.rows).flatMap((row) => Array.from(row.cells));
  const tableStyle = table.style.cssText;
  const cellStyles = cells.map((cell) => cell.style.cssText);
  try {
    if (!(room > 0) || table.getBoundingClientRect().width > table.parentElement!.clientWidth + 1) return null;
    Object.assign(table.style, { width: "min-content", minWidth: "0", maxWidth: "none" });
    const hard = measure(); // what cannot wrap: an equation, `nowrap` text, a picture
    for (const cell of cells) Object.assign(cell.style, { overflowWrap: "break-word", wordBreak: "normal" });
    const words = measure();
    cells.forEach((cell, index) => { cell.style.cssText = cellStyles[index]!; });
    table.style.cssText = tableStyle;

    const shared = shareWidths(natural, words, hard, room);
    table.style.tableLayout = "fixed";
    Array.from(group.children).forEach((column, index) => { (column as HTMLElement).style.width = `${shared[index]!}px`; });
    // The browser's least width of a cell leaves out what some of its content needs (an inline fraction).
    const widths = cells.some(runsOverSide) ? natural : shared;
    return widths.map((width) => `${width}px`).join(" ");
  } finally {
    table.style.cssText = tableStyle;
    group.remove();
    table.prepend(...own);
  }
}

/** Whether something in a laid-out cell, an equation above all, is wider than its place. */
function runsOverSide(cell: HTMLElement): boolean {
  if (cell.scrollWidth > cell.clientWidth + 1) return true;
  const box = cell.getBoundingClientRect();
  return Array.from(cell.querySelectorAll<HTMLElement>(".katex-display, .katex-html span, img, svg")).some((el) => {
    const rect = el.getBoundingClientRect();
    return rect.right > box.right + 1 || rect.left < box.left - 1 ||
      (el.matches(".katex-display") && el.scrollWidth > el.clientWidth + 1);
  });
}

/**
 * The `natural` widths, raised to the `words` they hold as far as `room` allows, at the cost of the wider columns.
 * Those keep what they cannot do without (`hard`), and half their width: they hold the text that makes the row long.
 */
export function shareWidths(natural: number[], words: number[], hard: number[], room: number): number[] {
  const total = (widths: number[]): number => widths.reduce((sum, width) => sum + width, 0);
  const together = total(words) <= room;
  const least = words.map((width, index) =>
    together ? width : Math.max(Math.min(width, room / words.length), hard[index]!));
  const lacks = natural.map((width, index) => Math.max(0, least[index]! - width));
  const spares = natural.map((width, index) => Math.max(0, Math.min(width - least[index]!, width / 2)));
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
