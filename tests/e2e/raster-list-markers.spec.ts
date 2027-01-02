import { test, expect } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { loadMarkdownIntoApp, waitForPagination } from "../helpers/pagedDom";
import { readRasterPdf } from "../helpers/rasterPdf";

/** A dark picture of 40 by 12 pixels. */
const PICTURE = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACgAAAAMCAIAAACfoWgaAAAAGklEQVR42mNQGCDAMGrxqMWjFo9aPGoxsQAAm460AW3JwzAAAAAASUVORK5CYII=";

const LISTS = `# Lists

- Bullet with words
  - Circle below it
    - Square below that
- **Bold** first
- \`code\` first

1. First
   1. Inner

98. ninety-eight
99. ninety-nine
100. hundred

- ## Heading in a list

- one
-
- two
- <!-- todo -->
- ***
- three
- ![](${PICTURE})

  words below a picture

1. one
2.
3. after an empty one

<ol type="a"><li>alpha</li><li>beta</li></ol>
<ol type="I" start="4"><li>roman</li></ol>
<ol reversed><li>two</li><li>one</li></ol>
`;

const STYLED = `# Styled lists

<ul style="display:flex;gap:40px"><li>I</li><li>it</li><li>fit</li></ul>
<ol type="a" style="text-transform:uppercase"><li>one</li><li>two</li></ol>
<div style="overflow:hidden"><ul><li>inside a box that cuts off</li></ul></div>

<div style="columns:2"><ul><li>An item of so many words that it takes several lines and goes on in the second of the two columns here, and that is why it has two boxes and not one.</li><li>beta</li></ul></div>

- outer
  1. inner
`;

interface Box { left: number; right: number; top: number; bottom: number }

/**
 * The library draws markers of its own: a bullet half as wide again that touches the words, and a number
 * too low for its line. Each marker of the PDF must cover the place it covers in the preview.
 */
for (const [name, lists, count] of [["of every kind", LISTS, 20], ["with styles of the author", STYLED, 11]] as const) test(`Download PDF puts bullets and numbers of lists ${name} where the preview has them`, async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 1500 }, deviceScaleFactor: 3 });
  const page = await context.newPage();
  await page.goto("/");
  await loadMarkdownIntoApp(page, lists, "lists.md");
  await waitForPagination(page);

  // Left of each item with words, and its first words, from that line's top to its bottom, as fractions of the sheet.
  const gutters = await page.evaluate(() => {
    const sheet = document.querySelector("#paged-output .pagedjs_page")!;
    const paper = sheet.getBoundingClientRect();
    return Array.from(sheet.querySelectorAll<HTMLElement>(".doc > h1, .doc li:not(.toc li)")).filter((item) => item.textContent!.trim()).flatMap((item) => {
      const walker = document.createTreeWalker(item, NodeFilter.SHOW_TEXT);
      while (walker.nextNode() && !(walker.currentNode as Text).data.trim());
      const range = document.createRange();
      const picture = item.querySelector(":scope > p:first-child > img");
      if (picture) range.selectNode(picture);
      else range.selectNodeContents(walker.currentNode);
      const line = range.getBoundingClientRect();
      // Of the title, its first letter: the picture of the preview has an edge of its own.
      const left = item.getBoundingClientRect().left - paper.left + (item.localName === "h1" ? paper.width * 0.045 : 0);
      const text = (walker.currentNode as Text).data.trim();
      const row = { top: (line.top - paper.top) / paper.height, bottom: (line.bottom - paper.top) / paper.height };
      return [
        { text: `the marker before "${text}"`, left: (left - paper.width * 0.045) / paper.width, right: (left - 0.5) / paper.width, ...row },
        { text: `"${text}"`, left: (line.left - paper.left) / paper.width - 0.003, right: (line.left - paper.left) / paper.width + 0.03, ...row },
      ];
    });
  });
  expect(gutters).toHaveLength(2 * count);

  const preview = await page.locator("#paged-output .pagedjs_page").first().screenshot();
  const downloading = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download PDF", exact: true }).click();
  const path = test.info().outputPath("lists.pdf");
  await (await downloading).saveAs(path);
  const [sheet] = readRasterPdf(await readFile(path));

  const inkOf = (png: Buffer): Promise<Box[]> => page.evaluate(async ({ data, gutters }) => {
    const image = new Image();
    image.src = data;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const context = canvas.getContext("2d")!;
    context.drawImage(image, 0, 0);
    return gutters.map(({ left, right, top, bottom }) => {
      const [x, y] = [Math.floor(left * canvas.width), Math.floor(top * canvas.height)];
      const [width, height] = [Math.ceil(right * canvas.width) - x, Math.ceil(bottom * canvas.height) - y];
      const pixels = context.getImageData(x, y, width, height).data;
      const box = { left: Infinity, right: -Infinity, top: Infinity, bottom: -Infinity };
      for (let i = 0; i < pixels.length; i += 4) {
        if (pixels[i]! + pixels[i + 1]! + pixels[i + 2]! > 384) continue;
        const [column, row] = [(i / 4) % width, Math.floor(i / 4 / width)];
        box.left = Math.min(box.left, column);
        box.right = Math.max(box.right, column + 1);
        box.top = Math.min(box.top, row);
        box.bottom = Math.max(box.bottom, row + 1);
      }
      // In layout pixels of an A4 sheet.
      const [across, down] = [794 / canvas.width, 1123 / canvas.height];
      return { left: (x + box.left) * across, right: (x + box.right) * across, top: (y + box.top) * down, bottom: (y + box.bottom) * down };
    });
  }, { data: `data:image/png;base64,${png.toString("base64")}`, gutters });

  const [shown, drawn] = [await inkOf(preview), await inkOf(sheet!.png)];
  const edge = drawn[0]!.left - shown[0]!.left;
  gutters.forEach(({ text }, index) => {
    if (index < 2) return;
    // Of the words, only where they begin. The library rounds a line to a whole pixel, and so may the edges found here.
    for (const side of index % 2 ? ["left", "top"] as const : ["left", "right", "top", "bottom"] as const) {
      const off = drawn[index]![side] - shown[index]![side] - (side === "left" || side === "right" ? edge : 0);
      expect.soft(Math.abs(off), `${side} of ${text}`).toBeLessThan(1.5);
    }
  });
  await context.close();
});

