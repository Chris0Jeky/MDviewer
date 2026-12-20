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
