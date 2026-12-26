import { readFile } from "node:fs/promises";
import { test, expect } from "@playwright/test";
import { loadMarkdownIntoApp, waitForPagination } from "../helpers/pagedDom";
import { ink, readRasterPdf } from "../helpers/rasterPdf";

const paragraph = "A sentence that is long enough to fill some of the page. ".repeat(6);
const LONG = `# Answers\n\n<details name="faq">\n<summary>Long answer</summary>\n\n${
  Array.from({ length: 24 }, (_, i) => `Paragraph ${i + 1}. ${paragraph}`).join("\n\n")
}\n\n</details>\n\n<details name="faq">\n<summary>Short answer</summary>\n\nLast words.\n\n</details>\n`;

test("closed sections are shown whole on the pages, over a page break too", async ({ page }) => {
  await page.goto("/");
  await loadMarkdownIntoApp(page, LONG);
  expect(await waitForPagination(page)).toBeGreaterThan(1);

  const pages = page.locator("#paged-output");
  await pages.getByText("Short answer").click(); // a click must not close what would then print closed
  const state = await pages.evaluate((host) => ({
    hidden: [...host.querySelectorAll<HTMLElement>("details p")].filter(p => !p.checkVisibility() || p.getClientRects().length === 0).length,
    text: host.textContent ?? "",
    // On a page where the section continues, the browser would write "Details" above the text.
    gaps: [...host.querySelectorAll<HTMLElement>("details[data-split-from]")].map(section =>
      section.querySelector("p")!.getBoundingClientRect().top - section.getBoundingClientRect().top),
  }));
  expect(state.hidden).toBe(0);
  for (const words of ["Paragraph 1.", "Paragraph 24.", "Last words."]) expect(state.text).toContain(words);
  expect(state.gaps.length).toBeGreaterThan(0);
  for (const gap of state.gaps) expect(gap).toBeLessThan(6);
});

test("Download PDF draws the triangle of a section's title, and no number beside it", async ({ page }) => {
  await page.goto("/");
  await page.evaluate(() => window.__mdviewer!.updateSettings({ viewMode: "preview", zoom: 1, showToc: false }));
  await loadMarkdownIntoApp(page, "Before.\n\n<details>\n<summary>Short answer</summary>\n\nLast words.\n\n</details>\n");
  await waitForPagination(page);
  // The strip outside the title, where a list has its numbers, and the one between its edge and its words.
  const strips = await page.locator("#paged-output .pagedjs_page").first().evaluate(paper => {
    const frame = paper.getBoundingClientRect();
    const title = paper.querySelector("summary")!;
    const box = title.getBoundingClientRect();
    const words = document.createRange();
    words.selectNodeContents(title);
    const start = words.getClientRects()[0]!.left;
    const strip = (left: number, right: number) => ({
      x: (left - frame.left) / frame.width, y: (box.top - frame.top) / frame.height,
      width: (right - left) / frame.width, height: box.height / frame.height,
    });
    return [strip(box.left - 32, box.left - 1), strip(box.left, start)];
  });
  const downloading = page.waitForEvent("download", { timeout: 25_000 });
  await page.getByRole("button", { name: "Download PDF", exact: true }).click();
  const path = test.info().outputPath("section.pdf");
  await (await downloading).saveAs(path);
  const [number, triangle] = await ink(page, readRasterPdf(await readFile(path))[0]!.png, strips);
  expect(number).toBe(0);
  expect(triangle).toBeGreaterThan(5);
});
