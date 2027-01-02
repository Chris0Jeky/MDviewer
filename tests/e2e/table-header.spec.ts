import { test, expect, type Page } from "@playwright/test";
import { loadMarkdownIntoApp, waitForPagination } from "../helpers/pagedDom";

/**
 * A table longer than a page repeats its header on every page it continues on (#498), the
 * header's height counts when rows are placed, and no row is lost, doubled or refused for it.
 */

interface TablePage {
  page: number;
  header: string | null;
  repeated: boolean;
  /** First cell of each body row, in order. */
  rows: string[];
  /** Space between the header's bottom and the first row's top (0 when they touch). */
  gap: number;
  /** How far the table reaches past the page's content box (0 or less when inside). */
  past: number;
  cellFont: string;
}

function watchStalls(page: Page): string[] {
  const seen: string[] = [];
  page.on("console", (message) => {
    if (/Layout repeated|Unable to layout item/.test(message.text())) seen.push(message.text());
  });
  return seen;
}

async function paginateTable(page: Page, markdown: string): Promise<TablePage[]> {
  await loadMarkdownIntoApp(page, markdown, "long-table.md");
  await waitForPagination(page);
  await expect(page.locator("#error-card")).toBeHidden();
  return page.evaluate(() =>
    Array.from(document.querySelectorAll<HTMLElement>("#paged-output .pagedjs_page")).flatMap((sheet, index) => {
      const table = sheet.querySelector<HTMLTableElement>(".pagedjs_page_content table");
      if (!table) return [];
      const box = sheet.querySelector(".pagedjs_page_content")!.getBoundingClientRect();
      const header = table.querySelector<HTMLElement>(":scope > thead");
      const rows = Array.from(table.querySelectorAll<HTMLTableRowElement>(":scope > tbody > tr"));
      return [{
        page: index + 1,
        header: header?.innerText.replace(/\s+/g, " ").trim() ?? null,
        repeated: header?.hasAttribute("data-mdv-repeated-header") ?? false,
        rows: rows.map((row) => row.cells[0]!.innerText.trim().split("\n")[0]!),
        gap: header && rows[0] ? rows[0].getBoundingClientRect().top - header.getBoundingClientRect().bottom : 0,
        past: table.getBoundingClientRect().bottom - box.bottom,
        cellFont: rows[0] ? getComputedStyle(rows[0].cells[0]!).fontSize : "",
      }];
    }),
  );
}

const numbered = (count: number): string[] => Array.from({ length: count }, (_, index) => `row ${index + 1}`);
/** A table row whose first cell is `lines` lines tall. */
const tallRow = (name: string, lines: number): string =>
  `<tr><td>${[name, ...Array.from({ length: lines - 1 }, (_, line) => `line ${line + 2}`)].join("<br>")}</td><td>x</td></tr>`;
const htmlTable = (header: string, rows: string[]): string =>
  `# Table\n\n<table><thead><tr><th>${header}</th><th>Other</th></tr></thead><tbody>${rows.join("")}</tbody></table>\n`;

test.describe("a split table repeats its header (#498)", () => {
  test("every page of a 100-row table starts with the header, and no row is lost", async ({ page }) => {
    const stalls = watchStalls(page);
    await page.goto("/");
    const pages = await paginateTable(page, [
      "# Runs", "", "| Run | Time | Result |", "| --- | ---: | --- |",
      ...numbered(100).map((name, index) => `| ${name} | ${index * 7} ms | passed |`), "",
    ].join("\n"));

    expect(pages.length, "the table spans several pages").toBeGreaterThan(3);
    expect(pages.map((one) => one.header)).toEqual(pages.map(() => "Run Time Result"));
    expect(pages.map((one) => one.repeated)).toEqual(pages.map((_, index) => index > 0));
    expect(pages.flatMap((one) => one.rows)).toEqual(numbered(100));
    for (const one of pages) {
      expect(one.rows.length, `page ${one.page} holds rows, not a header alone`).toBeGreaterThan(0);
      expect(Math.abs(one.gap), `page ${one.page}: the rows follow the header`).toBeLessThanOrEqual(2);
      expect(one.past, `page ${one.page}: the table ends inside the page`).toBeLessThanOrEqual(2);
    }
    expect(stalls).toEqual([]);
    await expect(page.locator("#warning-banner")).toBeHidden();
  });

  test("a wide table keeps its smaller type on every page, and a header's note stays single", async ({ page }) => {
    await page.goto("/");
    const cells = (first: string): string => `| ${[first, 2, 3, 4, 5, 6, 7, 8].join(" | ")} |`;
    const pages = await paginateTable(page, [
      "# Wide", "", cells("First[^a]"), `|${" --- |".repeat(8)}`, ...numbered(90).map(cells), "", "[^a]: The only note.", "",
    ].join("\n"));

    expect(pages.length).toBeGreaterThan(2);
    expect(new Set(pages.map((one) => one.cellFont)).size, "one type size on all pages").toBe(1);
    expect(new Set(pages.map((one) => one.header)).size, "one header on all pages").toBe(1);
    expect(pages.flatMap((one) => one.rows)).toEqual(numbered(90));
    const output = page.locator("#paged-output");
    expect((await output.innerText()).match(/The only note\./g)).toHaveLength(1);
    const doubled = await output.evaluate((host) => {
      const ids = Array.from(host.querySelectorAll("[id]"), (el) => el.id);
      return ids.filter((id, index) => ids.indexOf(id) !== index);
    });
    expect(doubled, "the copies add no second id").toEqual([]);
  });

  test("a row that fits the page only without the header is still placed", async ({ page }) => {
    const stalls = watchStalls(page);
    await page.goto("/");
    // Measure first: how tall a line, a row's own frame, the header and the page are.
    await paginateTable(page, htmlTable("Name", [tallRow("a", 10), tallRow("b", 20)]));
    const size = await page.evaluate(() => {
      const height = (el: Element): number => el.getBoundingClientRect().height;
      const [ten, twenty] = Array.from(document.querySelectorAll("#paged-output tbody tr"), height) as [number, number];
      const line = (twenty - ten) / 10;
      return {
        line, frame: ten - 10 * line,
        header: height(document.querySelector("#paged-output thead")!),
        page: height(document.querySelector("#paged-output .pagedjs_page_content")!),
      };
    });
    const lines = Math.floor((size.page - 4 - size.frame) / size.line);
    const row = lines * size.line + size.frame;
    expect(row + size.header, "the row and the header together do not fit a page").toBeGreaterThan(size.page);

    await page.goto("/"); // a fresh page, or the first document's pages are read before the second replaces them
    const pages = await paginateTable(page, htmlTable("Name", [tallRow("first", 3), tallRow("tall", lines), tallRow("last", 3)]));
    expect(pages.flatMap((one) => one.rows)).toEqual(["first", "tall", "last"]);
    const tall = pages.find((one) => one.rows.includes("tall"))!;
    expect(tall.header, "the page of the tall row does without the header").toBeNull();
    expect(tall.past).toBeLessThanOrEqual(2);
    expect(pages.at(-1)!.header, "the next page has it again").toBe("Name Other");
    expect(stalls).toEqual([]);
  });

  // Firefox keeps a table in one piece over columns on screen, so it ran out of the page or left its heading alone.
  test("a long table starts under its heading and never runs out of a page", async ({ page }) => {
    const stalls = watchStalls(page);
    await page.goto("/");
    const pages = await paginateTable(page, [
      "# Report", "", "Some words before the results. ".repeat(12), "", "## Results", "", "| Run | Time | Result |", "| --- | ---: | --- |",
      ...numbered(60).map((name, index) => `| ${name} | ${index * 7} ms | passed |`), "", "After the table.", "",
    ].join("\n"));
    expect(pages.flatMap((one) => one.rows)).toEqual(numbered(60));
    for (const one of pages) expect(one.past, `page ${one.page}: the table ends inside the page`).toBeLessThanOrEqual(2);
    const headingPage = await page.locator("#paged-output .pagedjs_page").evaluateAll((sheets) =>
      sheets.findIndex((sheet) => Array.from(sheet.querySelectorAll(".pagedjs_page_content h2")).some((h2) => /Results/.test(h2.textContent!))) + 1);
    expect(pages[0]!.page, "the first rows are on the heading's page").toBe(headingPage);
    expect(stalls).toEqual([]);
  });

  // Paged.js went back to the last row with a cell for each column: each page held one row, and the document was refused.
  test("a table with merged cells breaks before the row that leaves the page", async ({ page }) => {
    const stalls = watchStalls(page);
    await page.goto("/");
    // Three rows of a group fill a page, and the next group begins with a row of merged cells.
    const rows = Array.from({ length: 5 }, (_, group) => [
      `<tr><th rowspan="3">Group ${group}</th><td colspan="3" style="height:290px">row ${group}.0</td></tr>`,
      `<tr><td style="height:290px">row ${group}.1</td><td>x</td><td>Notes</td></tr>`,
      `<tr><td colspan="2" style="height:290px">row ${group}.2</td><td>y</td></tr>`,
    ]).flat();
    await paginateTable(page, `# Table\n\n<table><tbody><tr><th colspan="2">Feature</th><th>Mark</th><th>Notes</th></tr>\n${rows.join("\n")}</tbody></table>\n\nAfter.\n`);
    const sheets = await page.evaluate(() => Array.from(document.querySelectorAll("#paged-output .pagedjs_page_content")).map((sheet) =>
      Array.from(sheet.querySelectorAll("tr"), (row) => ({ name: /row \d\.\d/.exec(row.textContent!)?.[0], columns: Array.from(row.cells).map((cell) => cell.getBoundingClientRect().right).at(-1)! - row.closest("table")!.getBoundingClientRect().right }))));
    expect(sheets.flat().map((row) => row.name).filter(Boolean)).toEqual(Array.from({ length: 15 }, (_, row) => `row ${Math.floor(row / 3)}.${row % 3}`));
    expect(sheets.length, "full pages").toBeLessThan(7);
    for (const row of sheets.flat()) expect(Math.abs(row.columns), `${row.name} fills its table`).toBeLessThan(2);
    expect(stalls).toEqual([]);
  });

  // The browser sizes the columns again when the rows after the page's end are gone: a row that stayed took more lines.
  test("the rows that stay on a page keep their columns when the table is cut", async ({ page }) => {
    const stalls = watchStalls(page);
    await page.goto("/");
    const rows = [
      ...Array.from({ length: 8 }, (_, row) => `<tr><td style="height:100px">row ${row}</td><td>x</td></tr>`),
      `<tr><td>row 8</td><td>Words that fill the second column. Words that fill the second column. Words that fill.</td></tr>`,
      `<tr><td style="height:100px">row 9</td><td>${"Words that fill the second column and go on for some lines more. ".repeat(20)}</td></tr>`,
    ];
    await paginateTable(page, `<table><tbody>${rows.join("")}</tbody></table>\n\nAfter.\n`);
    const first = await page.evaluate(() => Array.from(document.querySelectorAll("#paged-output .pagedjs_page_content")).map((sheet) =>
      Array.from(sheet.querySelectorAll("td:first-child"), (cell) => Math.round(cell.getBoundingClientRect().width))));
    expect(first.map((page) => page.length)).toEqual([expect.any(Number), expect.any(Number)]);
    expect(first.flat()).toHaveLength(10);
    // The last row, alone on its page, decides how narrow the first column is.
    expect(new Set(first.flat()).size, JSON.stringify(first)).toBe(1);
    expect(stalls).toEqual([]);
  });

  // Firefox moved the whole table to the next column when the rows that were to stay ended within a pixel of the page's end.
  test("a table that ends at the very end of a page stays there", async ({ page }) => {
    const stalls = watchStalls(page);
    await page.goto("/");
    const cell = "height:10px;padding:0;font-size:8px;line-height:10px";
    const table = `<table><tbody>${Array.from({ length: 70 }, (_, row) => `<tr><td style="${cell}">row ${row}</td></tr>`).join("")}</tbody></table>`;
    // One of these steps of half a pixel ends a row there, whatever its height comes to.
    const markdown = Array.from({ length: 24 }, (_, step) => `<div style="height:${400 + step / 2}px;margin:0">spacer</div>\n\n${table}\n\n<div style="break-after:page"></div>`).join("\n\n");
    const pages = await paginateTable(page, `${markdown}\n\nAfter.\n`);
    expect(pages.flatMap((one) => one.rows)).toHaveLength(24 * 70);
    for (const one of pages) expect(one.past, `page ${one.page}: the table ends inside the page`).toBeLessThanOrEqual(2);
    expect(stalls).toEqual([]);
  });

  test("a header taller than a quarter of the page is not repeated", async ({ page }) => {
    await page.goto("/");
    const header = Array.from({ length: 16 }, (_, line) => `part ${line + 1}`).join("<br>");
    const pages = await paginateTable(page, htmlTable(header, numbered(80).map((name) => tallRow(name, 1))));
    expect(pages.length).toBeGreaterThan(2);
    expect(pages.map((one) => one.header !== null)).toEqual(pages.map((_, index) => index === 0));
    expect(pages.flatMap((one) => one.rows)).toEqual(numbered(80));
  });
});
