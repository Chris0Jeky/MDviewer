/**
 * Lets a table run over pages inside its rows where the browser keeps tables in one piece.
 *
 * Firefox does not split a table over columns on screen, so a cell longer than a page, or a long table that floats
 * or stands in a cell, could not be shown there: the document was refused. Firefox does split the cells of a flex
 * row side by side. Such a table is laid out with its rows as flex boxes and its cells at the widths of their
 * columns, which are measured beforehand (tableColumns.ts), so it looks the same. print.css has the boxes and borders.
 */

/** On a table, source and pieces: its rows are flex boxes. */
export const FLEX_ROWS_ATTR = "data-mdv-flex-rows";

let splits: boolean | undefined;

/** Whether this browser splits a table, and a cell in it, over columns. */
export function browserSplitsTables(doc: Document): boolean {
  if (splits !== undefined) return splits;
  const probe = doc.createElement("div");
  probe.style.cssText = "position:absolute;left:-9999px;top:0;visibility:hidden;width:200px;height:40px;columns:200px;column-gap:0;column-fill:auto";
  probe.innerHTML = '<table style="border-collapse:collapse"><tbody><tr><td style="break-inside:auto"><p>1</p><p>2</p><p>3</p><p>4</p></td></tr></tbody></table>';
  doc.body.append(probe);
  const boxes = probe.querySelector("td")!.getClientRects().length;
  probe.remove();
  if (boxes === 0) return true; // no layout at all, as in a unit test
  return (splits = boxes > 1);
}

/**
 * The column widths with a pixel more for the first, from the widest: its cells draw both their lines, and of two
 * collapsed ones a cell has half. Without it a word that just fitted broke.
 */
export function roomForEdge(widths: string): string {
  const px = widths.split(" ").map(parseFloat);
  px[px.indexOf(Math.max(...px))]! -= 1;
  px[0]! += 1;
  return px.map((width) => `${width}px`).join(" ");
}

/** Give the cells of these rows the widths of the columns they span. */
export function sizeCells(rows: Iterable<HTMLTableRowElement>, widths: string[]): void {
  for (const row of rows) {
    let column = 0;
    for (const cell of row.cells) {
      const width = widths.slice(column, column + cell.colSpan).reduce((sum, one) => sum + parseFloat(one), 0);
      cell.style.width = `${width}px`;
      column += cell.colSpan;
    }
  }
}
