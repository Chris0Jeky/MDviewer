/**
 * Keeps the columns of a table whose row runs over several pages at the widths of the whole table.
 *
 * Paged.js puts a row on the page cell by cell, and each page holds only a piece of it. The browser sized
 * the columns to that piece: the first cell was laid out over the full width, then became narrower when the
 * next cell arrived, and text that had fitted ran over the page's end, where nothing looked for it again.
 */

import { PAGEDJS } from "../app/dom";
import { boxOfWholeTable } from "./crossingRow";
import { FLEX_ROWS_ATTR, sizeCells } from "./flexRows";

/** On a source table: the widths of its columns in px, for every piece Paged.js makes of it. */
const COLUMNS_ATTR = "data-mdv-columns";
/** On a laid-out clone while it is measured: print.css keeps its words whole and its pictures at full size. */
const WHOLE_ATTR = "data-mdv-whole";

/**
 * Widths for the columns of a laid-out table that together keep its width, or null where they cannot be pinned:
 * the browser reports none, or the table is wider than its place already.
 *
 * They are the browser's own, with narrow columns raised towards their longest word or widest picture. Cells may
 * break a word anywhere and pictures shrink to their cell (document.css), so one long cell takes nearly all the
 * width and leaves the others a letter or two. Where the longest words and the pictures do not fit side by side
 * (hashes, long addresses), a column is raised to an equal share at most.
 */
export function chooseColumns(table: HTMLTableElement): string | null {
  const count = Math.max(0, ...Array.from(table.rows, (row) =>
    Array.from(row.cells).reduce((sum, cell) => sum + cell.colSpan, 0)));
  const own = Array.from(table.querySelectorAll(":scope > colgroup"));
  // The document's own column widths count for the browser's sizing.
  const declared = own.flatMap((group) => (group.children.length > 0 ? Array.from(group.children) : [group]))
    .flatMap((column) => new Array<Element>((column as HTMLTableColElement).span || 1).fill(column));
  own.forEach((group) => group.remove());
  const group = columnGroup(table.ownerDocument, new Array<string>(count).fill(""));
  const columns = Array.from(group.children) as HTMLElement[];
  columns.forEach((column, index) => {
    for (const name of ["width", "style"]) {
      const value = declared[index]?.getAttribute(name);
      if (value) column.setAttribute(name, value);
    }
  });
  table.prepend(group);
  const measure = (): number[] => columns.map((column) => column.getBoundingClientRect().width);
  const natural = measure();
  const room = natural.reduce((sum, width) => sum + width, 0);
  const cells = Array.from(table.rows).flatMap((row) => Array.from(row.cells));
  const tableStyle = table.style.cssText;
  try {
    if (!(room > 0) || table.getBoundingClientRect().width > table.parentElement!.clientWidth + 1) return null;
    Object.assign(table.style, { width: "min-content", minWidth: "0", maxWidth: "none" });
    for (const column of columns) for (const name of ["width", "style"]) column.removeAttribute(name);
    const hard = measure(); // what cannot wrap: an equation, `nowrap` text
    table.setAttribute(WHOLE_ATTR, "");
    const words = measure();
    table.removeAttribute(WHOLE_ATTR);
    table.style.cssText = tableStyle;

    const shared = shareWidths(natural, words, hard, room);
    table.style.tableLayout = "fixed";
    columns.forEach((column, index) => { column.style.width = `${shared[index]!}px`; });
    // The browser's least width of a cell leaves out what some of its content needs (an inline fraction).
    const widths = cells.some(runsOverSide) ? natural : shared;
    return widths.map((width) => `${width}px`).join(" ");
  } finally {
    table.removeAttribute(WHOLE_ATTR);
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
  const spare = total(spares);
  const moved = Math.min(total(lacks), spare);
  if (!(moved > 0)) return natural;
  // Small lacks are made good first: a picture can be a little smaller, a name a few px short breaks.
  const gains = lacks.map(() => 0);
  let left = moved;
  lacks.map((_, index) => index).sort((a, b) => lacks[a]! - lacks[b]!).forEach((index, place) => {
    gains[index] = Math.min(lacks[index]!, left / (lacks.length - place));
    left -= gains[index]!;
  });
  return natural.map((width, index) => width + gains[index]! - (spares[index]! / spare) * moved);
}

/** Whether a cell of this table, not of one inside it, reaches into the next row. */
export function mergesRows(table: HTMLTableElement): boolean {
  return Array.from(table.rows).some((row) => Array.from(row.cells).some((cell) => cell.rowSpan !== 1));
}

/** Pin a table's columns, a clone's or before layout a source's. The widths take the place of its own `<colgroup>`. */
export function pinColumns(table: HTMLElement, widths: string): void {
  table.querySelectorAll(":scope > colgroup").forEach((group) => group.remove());
  table.style.tableLayout = "fixed";
  table.setAttribute(COLUMNS_ATTR, widths);
}

/** Give the tables around a node just put on the page, and those it brought along, their columns, if they are pinned. */
export function restoreColumns(rendered: Node): void {
  const pinned = `table[${COLUMNS_ATTR}]`;
  const start = rendered instanceof Element ? rendered : rendered.parentElement;
  const tables = rendered instanceof Element ? Array.from(rendered.querySelectorAll<HTMLTableElement>(pinned)) : [];
  for (let table = start?.closest<HTMLTableElement>(pinned); table; table = table.parentElement?.closest<HTMLTableElement>(pinned)) tables.push(table);
  for (const table of tables) {
    const widths = table.getAttribute(COLUMNS_ATTR)!.split(" ");
    const started = table.querySelector(":scope > colgroup") !== null;
    if (table.hasAttribute(FLEX_ROWS_ATTR)) {
      const row = start!.closest("tr");
      // Not the caption's width, which would be one endless line, nor one the document wrote.
      table.style.width = `${widths.reduce((sum, one) => sum + parseFloat(one), 0)}px`;
      sizeCells(started && row?.closest("table") === table ? [row] : table.rows, widths);
    }
    if (!started) table.prepend(columnGroup(table.ownerDocument, widths));
  }
}

const held: Array<{ table: HTMLTableElement; group: HTMLElement; style: string | null }> = [];

/**
 * Keep the columns of the tables that are about to be cut at `overflow` at the widths they have now. The browser
 * sized them to all rows it was given, and sizes them again when those after the cut are gone: a row that stayed
 * could get a narrower column, more lines and no room, and nothing looked for it again. `releaseColumns` decides
 * after the cut which tables need this.
 */
export function holdColumns(overflow: Range | null | undefined): void {
  const cut = overflow?.startContainer.childNodes[overflow.startOffset] ?? overflow?.startContainer;
  held.length = 0;
  const start = cut instanceof Element ? cut.parentElement : cut?.parentElement;
  for (let table = start?.closest("table"); table; table = table.parentElement?.closest("table")) {
    if (table.hasAttribute(COLUMNS_ATTR) || table.style.tableLayout === "fixed" || table.querySelector(":scope > colgroup")) continue;
    const count = Math.max(0, ...Array.from(table.rows, (row) => Array.from(row.cells).reduce((sum, cell) => sum + cell.colSpan, 0)));
    const group = columnGroup(table.ownerDocument, new Array<string>(count).fill(""));
    table.prepend(group);
    // A table that the browser has split has a box for each part.
    const width = (element: Element): number => element.getClientRects()[0]?.width ?? 0;
    const widths = Array.from(group.children, width);
    const whole = width(table);
    const used = widths.reduce((sum, one) => sum + one, 0);
    // Spaces or borders stand between the columns too, but little of the width.
    if (!(used > 0) || used > whole + 1 || used < whole * 0.9) {
      group.remove();
      continue;
    }
    Array.from(group.children as HTMLCollectionOf<HTMLElement>).forEach((column, index) => { column.style.width = `${widths[index]!}px`; });
    held.push({ table, group, style: table.getAttribute("style") });
    table.style.width = `${whole}px`;
    table.style.tableLayout = "fixed";
  }
}

/** The page is cut: give its tables the columns that suit the rows that stayed, where they still fit the page. */
export function releaseColumns(): void {
  for (const { table, group, style } of held.splice(0)) {
    const page = table.closest(`.${PAGEDJS.pageContentClass}`)?.getBoundingClientRect();
    if (!page) continue;
    const fixed = table.getAttribute("style")!;
    group.remove();
    if (style === null) table.removeAttribute("style");
    else table.setAttribute("style", style);
    const box = boxOfWholeTable(table);
    if (box && box.left < page.right && box.bottom <= page.bottom) continue;
    table.prepend(group);
    table.setAttribute("style", fixed);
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
