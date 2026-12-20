import { test, expect, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { loadMarkdownIntoApp, waitForPagination } from "../helpers/pagedDom";
import { readRasterPdf } from "../helpers/rasterPdf";

/**
 * Display math cannot wrap, and its block spans the column, so an equation wider than the page
 * used to pass the pagination audit (which checks a block's left edge and bottom) while its
 * content ran past the right edge: a scrollbar in the preview and a clipped equation in print.
 * Wide display math is now zoomed to the column width before layout, as Tier 3 zooms an
 * over-tall code block onto one page, so nothing is clipped and the text after it follows.
 */
// About twice the column width at the default A4 page and 11 pt type.
const terms = Array.from({ length: 35 }, (_, i) => `a_{${i + 1}}`).join(" + ");
const DOC = [
  "# Wide equation",
  "",
  "Before the equation.",
  "",
  "$$",
  `S = ${terms}`,
  "$$",
  "",
  "After the equation.",
  "",
  "$$",
  "E = mc^2",
  "$$",
  "",
  "> Quoted:",
  ">",
  "> $$",
  `> T = ${terms}`,
  "> $$",
  "",
].join("\n");

test("a display equation twice the page width is fitted to the column, not clipped", async ({ page }) => {
  await page.goto("/");
  await loadMarkdownIntoApp(page, DOC, "wide-math.md");
  await waitForPagination(page);

  const blocks = await page.evaluate(() =>
    Array.from(document.querySelectorAll<HTMLElement>("#paged-output .katex-display")).map((block) => {
      const area = block.getBoundingClientRect();
      // The glyphs, not the `.katex` box: KaTeX makes that a block as wide as the column whether
      // or not the equation fits, so only its pieces show where the equation is drawn.
      const pieces = Array.from(block.querySelectorAll(".katex-html > .katex-base, .katex-html > .base")).map((piece) => piece.getBoundingClientRect());
      return {
        overflow: block.scrollWidth - block.clientWidth,
        left: Math.min(...pieces.map((rect) => rect.left)) - area.left,
        right: Math.max(...pieces.map((rect) => rect.right)) - area.right,
        inked: (Math.max(...pieces.map((rect) => rect.right)) - Math.min(...pieces.map((rect) => rect.left))) / area.width,
        zoom: block.style.zoom,
      };
    }),
  );
  expect(blocks).toHaveLength(3);
  const [wide, short, quoted] = blocks;
  for (const [label, fitted] of [["top-level", wide!], ["in a blockquote", quoted!]] as const) {
    // About twice the column, so about half the size, and drawn across the column, not shrunk away.
    expect(Number(fitted.zoom), label).toBeGreaterThan(0.35);
    expect(Number(fitted.zoom), label).toBeLessThan(0.65);
    expect(fitted.inked, label).toBeGreaterThan(0.9);
    expect(fitted.left, label).toBeGreaterThanOrEqual(-1);
    expect(fitted.right, label).toBeLessThanOrEqual(1);
    expect(fitted.overflow, label).toBe(0);
  }
  // An equation that fits is left alone.
  expect(short!.zoom).toBe("");
  expect(short!.overflow).toBe(0);

  // The paragraph after the fitted equation is still laid out below it, on the page.
  const after = page.locator("#paged-output p", { hasText: "After the equation." });
  await expect(after).toHaveCount(1);
});

/** Fractions of a sheet a painted edge may move between the preview and the raster PDF. */
const EDGE_TOLERANCE = 0.01;

/** Ink extents in a PNG: the horizontal span within a band of rows, or the first inked row in a band. */
async function inkIn(page: Page, png: Buffer, band: { v0: number; v1: number }): Promise<{ left: number; right: number; top: number }> {
  return page.evaluate(async ({ data, band }) => {
    const image = new Image();
    image.src = data;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const context = canvas.getContext("2d")!;
    context.drawImage(image, 0, 0);
    const y0 = Math.floor(band.v0 * canvas.height);
    const y1 = Math.ceil(band.v1 * canvas.height);
    const pixels = context.getImageData(0, y0, canvas.width, y1 - y0).data;
    let left = canvas.width;
    let right = -1;
    let top = -1;
    for (let y = 0; y < y1 - y0; y++) {
      for (let x = 0; x < canvas.width; x++) {
        const i = (y * canvas.width + x) * 4;
        if (pixels[i]! + pixels[i + 1]! + pixels[i + 2]! >= 450) continue;
        if (top < 0) top = y;
        left = Math.min(left, x);
        right = Math.max(right, x);
      }
    }
    return { left: left / canvas.width, right: (right + 1) / canvas.width, top: (y0 + top) / canvas.height };
  }, { data: `data:image/png;base64,${png.toString("base64")}`, band });
}

test("Download PDF draws a fitted equation as wide as the preview and keeps the text after it in place", async ({ page }) => {
  // html2canvas misplaces glyphs inside a zoomed element (#258): the fitted equation was drawn
  // at about half the column with overlapping glyphs until the capture swapped its zoom for a
  // scale transform while keeping the block's footprint.
  test.setTimeout(240_000);
  await page.setViewportSize({ width: 1280, height: 1600 });
  await page.goto("/");
  await loadMarkdownIntoApp(page, DOC, "wide-math.md");
  await waitForPagination(page);

  const bands = await page.evaluate(() => {
    const sheet = document.querySelector(".pagedjs_page")!.getBoundingClientRect();
    const v = (rect: DOMRect) => ({ v0: (rect.top - sheet.top) / sheet.height, v1: (rect.bottom - sheet.top) / sheet.height });
    const math = document.querySelector<HTMLElement>("#paged-output [data-mdv-math-fit] .katex")!.getBoundingClientRect();
    const after = Array.from(document.querySelectorAll("#paged-output p")).find((p) => p.textContent === "After the equation.")!;
    const column = document.querySelector(".pagedjs_page .pagedjs_page_content")!.getBoundingClientRect();
    return { math: v(math), after: v(after.getBoundingClientRect()), columnRight: (column.right - sheet.left) / sheet.width };
  });
  const preview = await page.locator(".pagedjs_page").first().screenshot();

  const downloading = page.waitForEvent("download", { timeout: 200_000 });
  await page.getByRole("button", { name: "Download PDF", exact: true }).click();
  const path = test.info().outputPath("wide-math.pdf");
  await (await downloading).saveAs(path);
  const raster = readRasterPdf(await readFile(path))[0]!.png;

  const [mathPreview, mathRaster] = await Promise.all([inkIn(page, preview, bands.math), inkIn(page, raster, bands.math)]);
  const previewSpan = mathPreview.right - mathPreview.left;
  const rasterSpan = mathRaster.right - mathRaster.left;
  expect(previewSpan, "the preview draws the fitted equation across the column").toBeGreaterThan(0.6);
  expect(Math.abs(mathRaster.left - mathPreview.left), "left edge of the equation").toBeLessThanOrEqual(EDGE_TOLERANCE);
  // html2canvas sets canvas text, not DOM text, and at the equation's ~7 px size glyph advances
  // differ by build (CI drew it 0.014 of the sheet narrower than its preview, whole and in
  // the column). The defect drew it at half the width, so compare spans, and keep it on the column.
  expect(rasterSpan / previewSpan, "the raster draws the equation as wide as the preview").toBeGreaterThan(0.95);
  expect(mathRaster.right, "the raster equation ends inside the content column").toBeLessThanOrEqual(bands.columnRight + EDGE_TOLERANCE / 2);

  const [afterPreview, afterRaster] = await Promise.all([inkIn(page, preview, bands.after), inkIn(page, raster, bands.after)]);
  expect(Math.abs(afterRaster.top - afterPreview.top), "the paragraph after the equation").toBeLessThanOrEqual(EDGE_TOLERANCE);
});

test("wide math in a table cell fits the page and a \\tag label stays clear of a fitted equation (#424)", async ({ page }) => {
  // A cell shares the width with the other columns, which the first fit ignored: it zoomed
  // the equation to the whole column, so the table still ran past the page. A `\tag` label sits
  // at the right edge of the block, so a body fitted exactly to the column ran under it.
  const doc = [
    "| Name | Equation |",
    "| --- | --- |",
    `| The sum of all the terms we care about | $$S = ${terms}$$ |`,
    "",
    "$$",
    `T = ${terms} \\tag{1}`,
    "$$",
    "",
  ].join("\n");
  await page.goto("/");
  await loadMarkdownIntoApp(page, doc, "wide-math-cases.md");
  await waitForPagination(page);

  const measured = await page.evaluate(() => {
    const column = document.querySelector(".pagedjs_page_content")!.getBoundingClientRect();
    const right = (el: Element) =>
      Math.max(...Array.from(el.querySelectorAll(".katex-html > .katex-base, .katex-html > .base")).map((piece) => piece.getBoundingClientRect().right));
    const blocks = Array.from(document.querySelectorAll<HTMLElement>("#paged-output .katex-display"));
    const cell = blocks.find((block) => block.closest("td"))!;
    const tagged = blocks.find((block) => block.querySelector(".katex-tag, .tag"))!;
    const tag = tagged.querySelector(".katex-tag, .tag")!.getBoundingClientRect();
    return {
      tableOver: document.querySelector("#paged-output table")!.getBoundingClientRect().right - column.right,
      cellZoom: cell.style.zoom,
      cellOverflow: cell.scrollWidth - cell.clientWidth,
      cellRight: right(cell) - column.right,
      taggedZoom: tagged.style.zoom,
      tagGap: tag.left - right(tagged),
      halfEm: parseFloat(getComputedStyle(tagged).fontSize) * 0.5 * Number(tagged.style.zoom),
    };
  });
  expect(Number(measured.cellZoom), "the equation in the cell is fitted").toBeGreaterThan(0);
  expect(measured.tableOver, "the table stays on the page").toBeLessThanOrEqual(1);
  expect(measured.cellRight, "the equation in the cell stays on the page").toBeLessThanOrEqual(1);
  expect(measured.cellOverflow).toBe(0);
  expect(Number(measured.taggedZoom), "the tagged equation is fitted").toBeGreaterThan(0);
  expect(measured.tagGap, "the body ends half an em before its tag").toBeGreaterThanOrEqual(measured.halfEm - 0.5);
});

test("Download PDF keeps a table with a fitted equation laid out as the preview draws it (#424)", async ({ page }) => {
  // The capture drew the equation at its unscaled layout width under a scale transform. A table
  // cell sizes itself from that width, so the equation column took the sheet and the other
  // column collapsed to a word per line, pushing everything after the table down the page.
  test.setTimeout(240_000);
  const doc = [
    "| Name | Equation |",
    "| --- | --- |",
    `| The sum of all the terms we care about | $$S = ${terms}$$ |`,
    "",
    "Between.",
    "",
  ].join("\n");
  await page.setViewportSize({ width: 1280, height: 1600 });
  await page.goto("/");
  await loadMarkdownIntoApp(page, doc, "wide-math-table.md");
  await waitForPagination(page);

  const bands = await page.evaluate(() => {
    const sheet = document.querySelector(".pagedjs_page")!.getBoundingClientRect();
    const v = (rect: DOMRect) => ({ v0: (rect.top - sheet.top) / sheet.height, v1: (rect.bottom - sheet.top) / sheet.height });
    const math = document.querySelector<HTMLElement>("#paged-output td [data-mdv-math-fit] .katex")!.getBoundingClientRect();
    const between = Array.from(document.querySelectorAll("#paged-output p")).find((p) => p.textContent === "Between.")!;
    return { math: v(math), between: v(between.getBoundingClientRect()) };
  });
  const preview = await page.locator(".pagedjs_page").first().screenshot();

  const downloading = page.waitForEvent("download", { timeout: 200_000 });
  await page.getByRole("button", { name: "Download PDF", exact: true }).click();
  const path = test.info().outputPath("wide-math-table.pdf");
  await (await downloading).saveAs(path);
  const raster = readRasterPdf(await readFile(path))[0]!.png;

  const [betweenPreview, betweenRaster] = await Promise.all([inkIn(page, preview, bands.between), inkIn(page, raster, bands.between)]);
  expect(betweenPreview.top, "the preview draws the paragraph after the table").toBeGreaterThanOrEqual(0);
  expect(Math.abs(betweenRaster.top - betweenPreview.top), "the paragraph after the table").toBeLessThanOrEqual(EDGE_TOLERANCE);
  const [mathPreview, mathRaster] = await Promise.all([inkIn(page, preview, bands.math), inkIn(page, raster, bands.math)]);
  expect(Math.abs(mathRaster.left - mathPreview.left), "left edge of the equation in its cell").toBeLessThanOrEqual(EDGE_TOLERANCE);
  expect((mathRaster.right - mathRaster.left) / (mathPreview.right - mathPreview.left), "the cell equation's width").toBeGreaterThan(0.95);
});

test("several wide equations in one table are fitted together, and numbered environments are left alone (#424 review)", async ({ page }) => {
  // Fitting one equation at a time stalled whenever another wide equation held the table open
  // (same column or same row), leaving every one unzoomed. A numbered environment's tag markup
  // leaves 2 px of structural overflow that no zoom removes, so a strict overflow test shrank
  // even E = mc^2 to an invisible size.
  const doc = [
    "| Name | Equation |",
    "| --- | --- |",
    `| First | $$A = ${terms}$$ |`,
    `| Second | $$B = ${terms}$$ |`,
    "",
    "| Left | Right |",
    "| --- | --- |",
    `| $$C = ${terms}$$ | $$D = ${terms}$$ |`,
    "",
    "$$",
    "\\begin{equation} E = mc^2 \\end{equation}",
    "$$",
    "",
    "$$",
    "\\begin{aligned} x &= 1 \\\\ y &= 2 \\end{aligned}",
    "$$",
    "",
    '<table><tr><td>Outer label with several words in it</td><td><table><tr><td>Inner</td><td>',
    "",
    `$$F = ${terms}$$`,
    "",
    "</td></tr></table></td></tr></table>",
    "",
  ].join("\n");
  await page.goto("/");
  await loadMarkdownIntoApp(page, doc, "wide-math-tables.md");
  await waitForPagination(page);

  const measured = await page.evaluate(() => {
    const column = document.querySelector(".pagedjs_page_content")!.getBoundingClientRect();
    const outerTables = Array.from(document.querySelectorAll<HTMLElement>("#paged-output table")).filter((t) => !t.parentElement?.closest("table"));
    const display = (name: string) =>
      Array.from(document.querySelectorAll<HTMLElement>("#paged-output .katex-display")).find((block) => block.textContent?.includes(name))!;
    return {
      tablesOver: outerTables.map((table) => table.getBoundingClientRect().right - column.right),
      zooms: Object.fromEntries(["A", "B", "C", "D", "F"].map((name) => [name, display(`${name}=`).style.zoom])),
      numbered: display("E=mc").style.zoom,
      aligned: display("xy").style.zoom,
    };
  });
  expect(measured.tablesOver, "every table stays on the page").toHaveLength(3);
  for (const over of measured.tablesOver) expect(over).toBeLessThanOrEqual(1);
  for (const [name, zoom] of Object.entries(measured.zooms)) {
    expect(Number(zoom), `equation ${name} is fitted, not left full size`).toBeGreaterThan(0.1);
    expect(Number(zoom), `equation ${name} is fitted`).toBeLessThan(1);
  }
  expect(measured.numbered, "a short numbered equation is not zoomed").toBe("");
  expect(measured.aligned, "a short aligned block is not zoomed").toBe("");
});

test("a tall table of wide equations is fitted within the layout budget (#424 review)", async ({ page }) => {
  // Moving one equation a step at a time cost a layout per row each round, so a reference
  // table of a few dozen wide equations ran out of budget and was left entirely unzoomed.
  const rows = Array.from({ length: 50 }, (_, row) => `| R${row} | $$Q_{${row}} = ${terms} + ${terms}${" + y".repeat(row % 5)}$$ |`);
  const doc = ["| Name | Equation |", "| --- | --- |", ...rows, ""].join("\n");
  // Each fitting round lays out the table clone and reads its box; count those reads.
  await page.addInitScript(() => {
    const read = Element.prototype.getBoundingClientRect;
    const w = window as unknown as { __tableBoxReads: number };
    w.__tableBoxReads = 0;
    Element.prototype.getBoundingClientRect = function (this: Element) {
      if (this.tagName === "TABLE") w.__tableBoxReads++;
      return read.call(this);
    };
  });
  await page.goto("/");
  await loadMarkdownIntoApp(page, doc, "wide-math-tall-table.md");
  await waitForPagination(page);
  const tableBoxReads = await page.evaluate(() => (window as unknown as { __tableBoxReads: number }).__tableBoxReads);
  // Fitting all 50 rows together takes a few dozen rounds (two reads each); a step per row
  // would read the table well over a thousand times.
  expect(tableBoxReads, "table layouts while fitting").toBeLessThan(200);

  const measured = await page.evaluate(() => {
    const column = document.querySelector(".pagedjs_page_content")!.getBoundingClientRect();
    const tables = Array.from(document.querySelectorAll<HTMLElement>("#paged-output table"));
    const blocks = Array.from(document.querySelectorAll<HTMLElement>("#paged-output .katex-display"));
    return {
      tablesOver: tables.map((table) => table.getBoundingClientRect().right - column.right),
      zooms: blocks.map((block) => Number(block.style.zoom || "1")),
    };
  });
  expect(measured.zooms.length, "every row's equation is drawn").toBeGreaterThanOrEqual(50);
  for (const over of measured.tablesOver) expect(over, "the table stays on the page").toBeLessThanOrEqual(1);
  for (const zoom of measured.zooms) {
    expect(zoom, "each equation is fitted").toBeLessThan(1);
    expect(zoom, "and still readable").toBeGreaterThan(0.1);
  }
});

test("a short numbered equation shows no horizontal scrollbar and is not shrunk (#429)", async ({ page }) => {
  // KaTeX's tag markup drew ~2 px past the display block, so every numbered equation painted a
  // horizontal scrollbar on screen (`overflow-x: auto`) though nothing was cut off.
  const doc = [
    "$$",
    "\\begin{equation} E = mc^2 \\end{equation}",
    "$$",
    "",
    "$$",
    "\\begin{align} x &= 1 \\\\ y &= 2 \\end{align}",
    "$$",
    "",
    "$$",
    "\\begin{gather} a = b \\end{gather}",
    "$$",
    "",
    "$$",
    "F = ma \\tag{7}",
    "$$",
    "",
  ].join("\n");
  await page.goto("/");
  await loadMarkdownIntoApp(page, doc, "numbered-math.md");
  await waitForPagination(page);
  const blocks = await page.evaluate(() =>
    Array.from(document.querySelectorAll<HTMLElement>("#paged-output .katex-display")).map((block) => ({
      text: block.textContent,
      overflow: block.scrollWidth - block.clientWidth,
      scrollbar: block.offsetHeight - block.clientHeight,
      zoom: block.style.zoom,
      tagged: block.querySelector(".katex-tag, .tag") !== null,
    })),
  );
  expect(blocks).toHaveLength(4);
  for (const block of blocks) {
    expect(block.tagged, `${block.text} is numbered`).toBe(true);
    expect(block.overflow, `${block.text} does not overflow`).toBe(0);
    expect(block.scrollbar, `${block.text} paints no scrollbar`).toBe(0);
    expect(block.zoom, `${block.text} is not shrunk`).toBe("");
  }
});
