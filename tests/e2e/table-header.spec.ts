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

  // Paged.js fills the row that starts a page after an earlier one with more cells, and lost the cells that had no place there.
  test("a page that begins below two merged cells and a wide one keeps every cell", async ({ page }) => {
    const stalls = watchStalls(page);
    await page.goto("/");
    const rows = Array.from({ length: 60 }, (_, row) => row === 0 ? "" : `<tr><td>task ${row};</td><td>status ${row};</td></tr>`).join("");
    await paginateTable(page, `<table><tbody><tr><td rowspan="60">Area</td><td rowspan="60">Owner</td><td colspan="2">Summary</td></tr>${rows}</tbody></table>\n\nAfter.\n`);
    const sheets = await page.evaluate(() => Array.from(document.querySelectorAll("#paged-output .pagedjs_page_content")).map((sheet) =>
      Array.from(sheet.querySelectorAll("tr"), (row) => Array.from(row.cells, (cell) => cell.textContent).join("|"))));
    expect(sheets.length).toBeGreaterThan(1);
    for (const sheet of sheets.slice(1)) expect(sheet[0]).toMatch(/^Area\|Owner\|task \d+;\|status \d+;$/);
    expect(sheets.flat().join("|").match(/status \d+;/g)).toEqual(Array.from({ length: 59 }, (_, row) => `status ${row + 1};`));
    expect(stalls).toEqual([]);
  });

  // With one of its rows left on the page, the long name made that row too tall, and Firefox moved the whole table away.
  for (const groups of ["one body", "a body of its own", "a body of its own under a caption"]) {
    test(`a merged cell in ${groups} whose text needs more than the rows that stay begins on the next page`, async ({ page }) => {
      const stalls = watchStalls(page);
      const name = "A name of several words for these rows. ".repeat(5);
      const rows = [
        ...numbered(23).map((row) => `<tr><td>${row}</td><td>x</td></tr>`),
        groups === "one body" ? "" : "</tbody><tbody>",
        `<tr><td rowspan="12" style="width:120px">${name}</td><td>x</td></tr>`,
        ...numbered(11).map(() => "<tr><td>x</td></tr>"),
      ];
      for (const space of [0, 24, 72]) {
        await page.goto("/");
        const pages = await paginateTable(page, `<div style="height:${space + 1}px">x</div>\n\n<table>${groups.endsWith("caption") ? "<caption>Groups</caption>" : ""}<tbody>${rows.join("")}</tbody></table>\n\nAfter.\n`);
        expect(pages.map((one) => one.rows.length).reduce((sum, one) => sum + one), `${space} px above`).toBe(35);
        for (const one of pages) expect(one.past, `${space} px above, page ${one.page}: the table ends inside the page`).toBeLessThanOrEqual(2);
      }
      expect(stalls).toEqual([]);
    });
  }

  // The browser sizes the columns again when the rows after the page's end are gone: a row that stayed took more lines.
  test("the rows that stay on a page fit it when the table is cut, and keep columns that suit them", async ({ page }) => {
    const stalls = watchStalls(page);
    const long = "Words that fill the second column and go on for some lines more. ".repeat(20);
    const heldTables = (): Promise<boolean[]> => page.evaluate(() => Array.from(document.querySelectorAll<HTMLElement>("#paged-output table"), (one) => one.style.tableLayout === "fixed"));
    for (const times of [2, 3, 4]) {
      const tight = [
        ...numbered(23).map((row) => `| ${row} | |`),
        `| row 24 | ${"Some words of a note that says what this one can do and what it cannot do here, and why. ".repeat(times)} |`,
        "| a_name_that_is_much_longer_than_all_the_others_above_it_and_wide | |",
        "| row 26 | x |",
      ];
      await page.goto("/");
      const pages = await paginateTable(page, `| Name | Note |\n| --- | --- |\n${tight.join("\n")}\n`);
      expect(pages.flatMap((one) => one.rows)).toHaveLength(26);
      for (const one of pages) expect(one.past, `page ${one.page}: the table ends inside the page`).toBeLessThanOrEqual(2);
    }

    // With room to spare the first page has its own columns, not those of the long row that left it.
    await page.goto("/");
    const roomy = [...Array.from({ length: 6 }, (_, row) => `<tr><td style="height:120px">row ${row}</td><td>x</td></tr>`), `<tr><td style="height:300px">row 6</td><td>${long}</td></tr>`];
    expect((await paginateTable(page, `<table><tbody>${roomy.join("")}</tbody></table>\n\nAfter.\n`)).flatMap((one) => one.rows)).toHaveLength(7);
    expect(await heldTables()).toEqual([false, false]);
    expect(stalls).toEqual([]);
  });

  // Firefox moved the whole table to the next column when the rows that were to stay ended within a pixel of the page's end.
  test("a table that ends at the very end of a page stays there", async ({ page }) => {
    const stalls = watchStalls(page);
    await page.goto("/");
    const table = ["| Run | Time |", "| --- | --- |", ...numbered(30).map((row) => `| ${row} | x |`)].join("\n");
    // One of these steps of a third of a pixel ends a row there.
    const markdown = Array.from({ length: 12 }, (_, step) => `<div style="height:${308 + step * 0.37}px;margin:0">spacer</div>\n\n${table}\n\n<div style="break-after:page"></div>`).join("\n\n");
    const pages = await paginateTable(page, `${markdown}\n\nAfter.\n`);
    expect(await page.locator("#paged-output .pagedjs_page_content tbody tr").count()).toBe(12 * 30);
    for (const one of pages) expect(one.past, `page ${one.page}: the table ends inside the page`).toBeLessThanOrEqual(2);
    expect(stalls).toEqual([]);
  });

  test("type and padding get smaller from seven, ten and fourteen columns", async ({ page }) => {
    await page.goto("/");
    const table = (columns: number): string => [`| ${numbered(columns).join(" | ")} |`, `|${" --- |".repeat(columns)}`, `| ${numbered(columns).join(" | ")} |`, ""].join("\n");
    await loadMarkdownIntoApp(page, `Text\n\n${[6, 7, 9, 10, 13, 14].map(table).join("\n")}`, "columns.md");
    await waitForPagination(page);
    const sizes = await page.locator("#paged-output .pagedjs_page_content").evaluateAll((contents) => {
      const style = (el: Element): CSSStyleDeclaration => getComputedStyle(el);
      const body = parseFloat(style(contents[0]!.querySelector("p")!).fontSize);
      return contents.flatMap((content) => Array.from(content.querySelectorAll("td:first-child"), (cell) => {
        const { fontSize, paddingLeft } = style(cell);
        return [parseFloat(fontSize) / body, parseFloat(paddingLeft) / parseFloat(fontSize)].map((value) => value.toFixed(2)).join(" ");
      }));
    });
    expect(sizes.slice(1)).toEqual(["0.82 0.40", "0.82 0.40", "0.72 0.40", "0.72 0.40", "0.64 0.40"]);
    expect(parseFloat(sizes[0]!), "six columns keep the usual size").toBeGreaterThan(0.9);
  });

  // A style rule that counted the header's cells was evaluated for every cell at every step: this took over a minute.
  test("a table of 2,000 rows shows in time", async ({ page }) => {
    await page.goto("/");
    await loadMarkdownIntoApp(page, `| Run | Time | Result |\n| --- | ---: | --- |\n${numbered(2000).map((name) => `| ${name} | 7 ms | passed |`).join("\n")}\n`, "long-table.md");
    expect(await waitForPagination(page)).toBeGreaterThan(50);
    await expect(page.locator("#paged-output .pagedjs_page_content tbody tr")).toHaveCount(2000);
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
