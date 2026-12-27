import { readFile } from "node:fs/promises";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { test, expect } from "@playwright/test";
import { loadMarkdownIntoApp, waitForPagination } from "../helpers/pagedDom";
import { ink, readRasterPdf } from "../helpers/rasterPdf";

const filler = Array.from({ length: 14 }, (_, n) => `Paragraph ${n} about nothing in particular, long enough to wrap onto a second line of the page, as most of them do.`).join("\n\n");
const DOC = `# Links\n\n[alone](https://example.com/a?b=(c))\n\n[second chapter](#second-chapter)\n\n[a file](other.md)\n\nA note[^1].\n\n${filler}\n\n${filler}\n\n## Second chapter\n\nThe end.\n\n[^1]: The words of the note.\n`;

/** #558: the pages of Download PDF are pictures; its links are areas over them, where the picture shows the words. */
test("links in Download PDF lie over their words and lead to their address or section", async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto("/");
  await loadMarkdownIntoApp(page, DOC, "links.md");
  await waitForPagination(page);
  const chapter = await page.evaluate(() => {
    const heading = document.querySelector<HTMLElement>("#paged-output #second-chapter")!;
    const sheet = heading.closest(".pagedjs_page")!, paper = sheet.getBoundingClientRect();
    return { page: [...document.querySelectorAll(".pagedjs_page")].indexOf(sheet), top: (heading.getBoundingClientRect().top - paper.top) / paper.height };
  });
  expect(chapter.page).toBeGreaterThan(0);

  const download = page.waitForEvent("download", { timeout: 90_000 });
  await page.getByRole("button", { name: "Download PDF", exact: true }).click();
  const bytes = await readFile((await (await download).path())!);
  const pictures = readRasterPdf(bytes);
  const task = getDocument({ data: new Uint8Array(bytes), verbosity: 0 });
  try {
    const pdf = await task.promise;
    const links = [];
    for (let n = 1; n <= pdf.numPages; n++) {
      const sheet = await pdf.getPage(n);
      const [, , width, height] = sheet.view as [number, number, number, number];
      for (const { rect, url, dest } of await sheet.getAnnotations()) {
        const [x1, y1, x2, y2] = [Math.min(rect[0], rect[2]), Math.min(rect[1], rect[3]), Math.max(rect[0], rect[2]), Math.max(rect[1], rect[3])];
        links.push({ page: n - 1, url, to: dest ? { page: await pdf.getPageIndex(dest[0]), top: 1 - dest[3] / height } : null,
          region: { x: x1 / width, y: 1 - y2 / height, width: (x2 - x1) / width, height: (y2 - y1) / height } });
      }
    }
    const web = links.filter(link => link.url);
    expect(web.map(link => link.url)).toEqual(["https://example.com/a?b=(c)"]);
    const toChapter = links.filter(link => link.to?.page === chapter.page && Math.abs(link.to.top - chapter.top) < 0.005);
    expect(toChapter.length, "the link in the text, and the contents list when there is one").toBeGreaterThanOrEqual(1);
    expect(links.some(link => link.to?.page === 0 && link.to.top > 0.7), "the citation leads to its note at the foot of the page").toBe(true);

    // The words are under their area, and nothing is just right of it: each of these links is alone on its line.
    for (const link of [web[0]!, toChapter.at(-1)!]) {
      const beside = { ...link.region, x: link.region.x + link.region.width + 0.005 };
      const [under, right] = await ink(page, pictures[link.page]!.png, [link.region, beside], 225); // links are blue: 184 of 255 in that colour
      expect(under).toBeGreaterThan(20);
      expect(right).toBe(0);
    }
  } finally { await task.destroy(); }
});
