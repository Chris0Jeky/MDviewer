import { test, expect, type Page } from "@playwright/test";
import { readFile, writeFile } from "node:fs/promises";
import { loadMarkdownIntoApp, waitForPagination } from "../helpers/pagedDom";
import { rasterPixels, readRasterPdf } from "../helpers/rasterPdf";
import { generateLargeDoc } from "../perf/generateLargeDoc";

/**
 * What a page of Download PDF costs, reported for comparing runs (`raster-cost.json`, and one line in the
 * log). A shared runner's times are not a limit, so only the size of the copies and of the file is bounded.
 *
 * The export runs twice: as readers get it, and with the whole document copied for every page, which was
 * the only way before and is still used when raw HTML makes pages depend on each other. That gives a
 * before and after in one run, and shows that copying less changes no pixel.
 */
interface Copy { sheets: number; elements: number }

async function download(page: Page, name: string) {
  await page.evaluate(() => {
    const copies: Copy[] = (window as unknown as { __copies: Copy[] }).__copies = [];
    // The renderer mounts its copy in the same task as the frame, so the copy is complete when this runs.
    new MutationObserver((changes) => {
      for (const node of changes.flatMap(change => Array.from(change.addedNodes))) {
        if (!(node instanceof HTMLIFrameElement) || !node.classList.contains("html2canvas-container")) continue;
        const copy = node.contentDocument!;
        copies.push({ sheets: copy.querySelectorAll(".pagedjs_sheet").length, elements: copy.querySelectorAll("*").length });
      }
    }).observe(document.body, { childList: true, subtree: true });
  });
  const saving = page.waitForEvent("download", { timeout: 60_000 });
  const started = Date.now();
  await page.getByRole("button", { name: "Download PDF", exact: true }).click();
  const file = await saving;
  const ms = Date.now() - started;
  const path = test.info().outputPath(`${name}.pdf`);
  await file.saveAs(path);
  await expect(page.getByRole("button", { name: "Download PDF", exact: true })).toBeEnabled();
  const pdf = await readFile(path);
  const copies = await page.evaluate(() => (window as unknown as { __copies: Copy[] }).__copies);
  return { pages: readRasterPdf(pdf), bytes: pdf.length, ms, copies };
}

test("each page copies only itself, for the same pixels, and the cost per page is reported", async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto("/");
  await page.evaluate(() => window.__mdviewer!.updateSettings({ showLineNumbers: true }));
  await loadMarkdownIntoApp(page, generateLargeDoc(15_000), "raster-cost.md");
  const sheets = await waitForPagination(page);
  expect(sheets).toBeGreaterThanOrEqual(8);

  // The first run also loads the PDF tools, so the comparison is a little unfair to it.
  const alone = await download(page, "page-only");
  await page.evaluate(() => {
    document.querySelector<HTMLElement>("#paged-output .pagedjs_page p")!.style.setProperty("counter-increment", "unused 1");
  });
  const whole = await download(page, "whole-document");

  const cost = ({ ms, bytes, copies }: typeof alone) => ({
    msPerPage: Math.round(ms / sheets),
    kilobytesPerPage: Math.round(bytes / sheets / 1024),
    elementsPerCopy: Math.round(copies.reduce((sum, { elements }) => sum + elements, 0) / copies.length),
  });
  const report = { sheets, pageOnly: cost(alone), wholeDocument: cost(whole) };
  await writeFile(test.info().outputPath("raster-cost.json"), JSON.stringify(report, null, 2));
  console.log("Download PDF cost:", JSON.stringify(report));

  expect(alone.copies.map(copy => copy.sheets), "one sheet in each copy").toEqual(Array(sheets).fill(1));
  expect(whole.copies.map(copy => copy.sheets), "the control copies them all").toEqual(Array(sheets).fill(sheets));
  expect(alone.bytes / sheets, "bytes per page").toBeLessThan(1_000_000);

  expect(alone.pages).toHaveLength(sheets);
  alone.pages.forEach((drawn, index) => {
    // The same pixels are packed into the same bytes.
    if (drawn.png.equals(whole.pages[index]!.png)) return;
    const now = rasterPixels(drawn);
    const before = rasterPixels(whole.pages[index]!);
    expect(now.length).toBe(before.length);
    let different = 0;
    let furthest = 0;
    for (let at = 0; at < now.length; at++) {
      const step = Math.abs(now[at]! - before[at]!);
      if (step) different++;
      furthest = Math.max(furthest, step);
    }
    // The allowance `raster-resolution.spec.ts` gives two captures of one page on Windows: four pixels, by 1/255.
    expect(furthest, `page ${index + 1}: largest difference`).toBeLessThanOrEqual(1);
    expect(different, `page ${index + 1}: differing channels`).toBeLessThanOrEqual(12);
  });
});
