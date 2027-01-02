// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { carryMergedCells, droppedCells, recordCells } from "../src/paginate/mergedCells";

/** The rows of a table whose cells carry the refs Paged.js gives them. */
function rows(html: string): HTMLTableRowElement[] {
  const host = document.createElement("div");
  host.innerHTML = `<table><tbody>${html}</tbody></table>`;
  host.querySelectorAll<HTMLElement>("td, th").forEach((cell, index) => { cell.dataset.ref = `r${index}`; });
  recordCells(host);
  return Array.from(host.querySelectorAll("tr"));
}
const shown = (row: HTMLTableRowElement): string => Array.from(row.cells, (cell) => `${cell.textContent}${cell.rowSpan > 1 ? `:${cell.rowSpan}` : ""}`).join("|");

describe("carryMergedCells", () => {
  it("gives a row the cells that reach down to it, in their columns", () => {
    const all = rows(`<tr><th rowspan="4">A</th><td colspan="2">b</td></tr><tr><td>c</td><td rowspan="2">D</td></tr><tr><td>e</td></tr><tr><td>f</td><td>g</td></tr>`);
    carryMergedCells(all[2]!);
    expect(shown(all[2]!)).toBe("A:2|e|D");
    carryMergedCells(all[2]!);
    expect(shown(all[2]!), "once").toBe("A:2|e|D");
    carryMergedCells(all[3]!);
    expect(shown(all[3]!), "a later page, after the cells put in for the one before").toBe("A|f|g");
  });

  it("leaves a row alone that no cell reaches", () => {
    const all = rows(`<tr><th rowspan="2">A</th><td>b</td></tr><tr><td>c</td></tr><tr><td>d</td><td>e</td></tr>`);
    const before = all[2]!.innerHTML;
    carryMergedCells(all[2]!);
    expect(all[2]!.innerHTML).toBe(before);
    carryMergedCells(all[0]!);
    expect(shown(all[0]!)).toBe("A:2|b");
  });

  it("puts back a cell that Paged.js dropped from a row, and names it until then", () => {
    const all = rows(`<tr><th rowspan="3">A</th><th rowspan="3">B</th><td colspan="2">c</td></tr><tr><td>d</td><td>e</td></tr><tr><td>f</td><td>g</td></tr>`);
    const lost = all[2]!.cells[1]!;
    lost.remove();
    expect(droppedCells(all[2]!.closest("table")!)).toEqual([lost]);
    carryMergedCells(all[2]!);
    expect(shown(all[2]!)).toBe("A|B|f|g");
    expect(droppedCells(all[2]!.closest("table")!)).toEqual([]);
  });

  it("repeats neither ids nor notes", () => {
    const all = rows(`<tr><td rowspan="2" id="x"><a id="y">A</a><span data-note="1">note</span></td><td>b</td></tr><tr><td>c</td></tr>`);
    carryMergedCells(all[1]!);
    expect(shown(all[1]!)).toBe("A|c");
    expect(all[1]!.querySelector("[id], [data-note]")).toBeNull();
  });
});
