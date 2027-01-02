import { test, expect, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { loadMarkdownIntoApp, waitForPagination } from "../helpers/pagedDom";
import { readRasterPdf } from "../helpers/rasterPdf";

const LAST = "█".repeat(12);

/** Show one page whose spacer has the given height, and say how much room its list leaves below, in layout pixels. */
async function show(page: Page, height: number): Promise<number> {
  const name = `spacer ${height}`;
  await loadMarkdownIntoApp(page, `# Heading\n\n<div style="height:${height}px;margin:0">${name}</div>\n\n${"1. one\n".repeat(9)}1. ${LAST}\n`, "full.md");
  await expect(page.locator("#paged-output")).toContainText(name);
  await waitForPagination(page);
  return page.locator("#paged-output .pagedjs_page_content").first().evaluate((box) => {
    const [column, list] = [box.getBoundingClientRect(), box.querySelector("ol:not(.toc *)")!.getBoundingClientRect()];
    return (column.bottom - list.bottom) * parseFloat(getComputedStyle(box).height) / column.height; // the preview is scaled
  });
}

/** Whether a page of the saved PDF holds a bar of ink, longer than any letter. */
async function savedBar(page: Page, name: string): Promise<boolean> {
  const downloading = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download PDF", exact: true }).click();
  const path = test.info().outputPath(name);
  await (await downloading).saveAs(path);
  const [sheet] = readRasterPdf(await readFile(path));
  return page.evaluate(async (data) => {
    const image = new Image();
    image.src = data;
    await image.decode();
    const canvas = document.createElement("canvas");
    [canvas.width, canvas.height] = [image.naturalWidth, image.naturalHeight];
    const context = canvas.getContext("2d")!;
    context.drawImage(image, 0, 0);
    const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
    for (let i = 0, run = 0; i < pixels.length; i += 4) {
      run = pixels[i]! < 100 ? run + 1 : 0;
      if (run > canvas.width / 20) return true;
    }
    return false;
  }, `data:image/png;base64,${sheet!.png.toString("base64")}`);
}

/**
 * A page is one column. In the copy that Download PDF draws, the line under a heading is 1/64 px lower. Where the
 * text ended exactly at the column's end, its last paragraph went to the next column, beside the sheet, and was lost.
 */
test("Download PDF keeps the last paragraph of a page that is exactly full", async ({ page }) => {
  await page.goto("/");
  const free = 100 + await show(page, 100);
  // Browsers lay out in steps of 1/64 px: one of these fills the column to its end.
  for (const step of [0, 1, 2]) {
    const room = await show(page, free + step / 64);
    if (await page.locator("#paged-output .pagedjs_page").count() > 1) break;
    expect(await savedBar(page, `full${step}.pdf`), `with ${room} px left`).toBe(true);
  }
});
