import { test, expect } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { loadMarkdownIntoApp, waitForPagination } from "../helpers/pagedDom";
import { readRasterPdf } from "../helpers/rasterPdf";

/** What a reader sees on paper, compared with the preview: both exports of the same small document. */
const MARKDOWN = `> [!NOTE]
> Text of the note.

> [!WARNING]
> Text of the warning.

\`\`\`ts
const total = items.reduce((sum, item) => sum + item.price, 0); // keep whole
\`\`\`
`;

test.beforeEach(async ({ page }) => {
  await page.goto("/");
  await loadMarkdownIntoApp(page, MARKDOWN);
  await waitForPagination(page);
});

test("printed code has the colours of the preview", async ({ page }) => {
  const colours = () => page.locator("#paged-output .shiki .line span").evaluateAll(spans =>
    spans.map(span => getComputedStyle(span).color));
  const paper = () => page.locator("#paged-output .shiki").evaluate(node => getComputedStyle(node).backgroundColor);
  const preview = await colours();
  expect(new Set(preview).size, "the sample has several token colours").toBeGreaterThan(3);
  const background = await paper();
  await page.emulateMedia({ media: "print" });
  expect(await colours()).toEqual(preview);
  expect(await paper()).toBe(background);

  // Nord has no light side: on paper its code is plain dark text, never light text or a dark block.
  await page.emulateMedia({ media: "screen" });
  await page.locator("#code-theme-select").selectOption("nord", { force: true });
  await expect(page.locator("#paged-output .shiki.nord")).toHaveCount(1);
  await waitForPagination(page);
  await page.emulateMedia({ media: "print" });
  expect(new Set(await colours())).toEqual(new Set([await page.locator("#paged-output .doc").first().evaluate(node => getComputedStyle(node).color)]));
  expect(await paper()).toBe("rgba(0, 0, 0, 0)");
});

test("Download PDF draws a callout title without gaps between its letters", async ({ page }) => {
  // Where each title's text is, as fractions of its sheet.
  const titles = await page.locator("#paged-output .callout-title").evaluateAll(nodes => nodes.map(node => {
    const sheet = node.closest(".pagedjs_page")!.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(node);
    const box = range.getBoundingClientRect();
    return {
      text: node.textContent!.trim(),
      // The preview is zoomed: scale the font size as the boxes are.
      em: parseFloat(getComputedStyle(node).fontSize) * (node.getBoundingClientRect().width / (node as HTMLElement).offsetWidth) / sheet.width,
      left: (box.left - sheet.left) / sheet.width, width: box.width / sheet.width,
      top: (box.top - sheet.top) / sheet.height, height: box.height / sheet.height,
    };
  }));
  expect(titles.map(title => title.text)).toEqual(["Note", "Warning"]);
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: /Download PDF/ }).click();
  const [sheet] = readRasterPdf(await readFile((await (await download).path())!));
  const gaps = await page.evaluate(async ({ png, titles }) => {
    const image = new Image();
    image.src = `data:image/png;base64,${png}`;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.width; canvas.height = image.height;
    const context = canvas.getContext("2d")!;
    context.drawImage(image, 0, 0);
    // The widest run of columns without ink, between the first and the last letter, in em.
    return titles.map(title => {
      const width = Math.round((title.width + title.em) * image.width);
      const { data } = context.getImageData(Math.round(title.left * image.width), Math.round(title.top * image.height), width, Math.round(title.height * image.height));
      const inked: number[] = [];
      for (let x = 0; x < width; x++) {
        for (let at = x * 4; at < data.length; at += width * 4) if (data[at]! + data[at + 1]! + data[at + 2]! < 540) { inked.push(x); break; }
      }
      const widest = Math.max(...inked.slice(1).map((x, i) => x - inked[i]! - 1));
      return { letters: inked.length, gap: widest / (title.em * image.width) };
    });
  }, { png: sheet!.png.toString("base64"), titles });
  for (const { letters, gap } of gaps) {
    expect(letters, "the title was drawn").toBeGreaterThan(20);
    expect(gap).toBeLessThan(0.2);
  }
});
