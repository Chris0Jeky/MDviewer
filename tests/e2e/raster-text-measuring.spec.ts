import { test, expect } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { loadMarkdownIntoApp, waitForPagination } from "../helpers/pagedDom";
import { readRasterPdf } from "../helpers/rasterPdf";

/**
 * html2canvas-pro asks once whether the browser can measure words with a `Range`, by reading back the
 * height of a box it puts in the body. A body rule that squeezes that box turns on its fallback, which
 * wraps every word in an `<html2canvaswrapper>` and lays the copy out again each time. The short window
 * is the hard case: the less room the column has, the more the box shrinks.
 */
test("Download PDF measures words without laying the page out again for each one", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 480 });
  await page.goto("/");
  await loadMarkdownIntoApp(page, `# Measured text\n\n${"Several plain words to measure. ".repeat(12)}`, "measured.md");
  await waitForPagination(page);
  await page.evaluate(() => {
    const seen = (window as unknown as { __measured: { copies: number; wrapped: number } }).__measured = { copies: 0, wrapped: 0 };
    new MutationObserver((changes) => {
      for (const node of changes.flatMap(change => Array.from(change.addedNodes))) {
        if (!(node instanceof HTMLIFrameElement) || !node.classList.contains("html2canvas-container")) continue;
        seen.copies++;
        const copied = (node.contentWindow as unknown as typeof globalThis).Element.prototype;
        const measure = copied.getBoundingClientRect;
        copied.getBoundingClientRect = function (this: Element) {
          if (this.localName === "html2canvaswrapper") seen.wrapped++;
          return measure.call(this);
        };
      }
    }).observe(document.body, { childList: true, subtree: true });
  });

  const saving = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download PDF", exact: true }).click();
  await saving;

  const measured = await page.evaluate(() => (window as unknown as { __measured: { copies: number; wrapped: number } }).__measured);
  expect(measured.copies, "the renderer's copy was watched").toBeGreaterThan(0);
  expect(measured.wrapped, "words measured by laying the page out again").toBe(0);
});

const LONG_WORDS = "Internationalization characteristically complicates straightforward implementations, notwithstanding " +
  "extraordinary counterrevolutionary misunderstandings throughout organizational responsibilities. ";
const CASES = [
  "# Hyphenated words",
  LONG_WORDS.repeat(4),
  `**${LONG_WORDS.trim()}** and *${LONG_WORDS.trim()}*`,
  // Cut to fit, without a hyphen.
  `A word that is too long: ${"abcdefghij".repeat(14)}.`,
  // Hyphens the writer allowed for.
  `Soft: ${"Donau\u00ADdampf\u00ADschiff\u00ADfahrts\u00ADgesell\u00ADschafts\u00ADkapitaen ".repeat(6)}`,
  // A line may end after any of these, without a hyphen.
  "\u6587\u66F8\u3092\u8AAD\u3080\u305F\u3081\u306E\u9053\u5177\u3067\u3059".repeat(9),
  ...Array.from({ length: 3 }, (_, i) => `> [!NOTE]\n> ${"wide ".repeat(i)}${LONG_WORDS.repeat(2)}`),
  `| Narrow | Words |\n| --- | --- |\n| ${LONG_WORDS} | ${LONG_WORDS} |`,
  // The columns share the width by what their text asks for, and a break in a word must not change that.
  `| Long | Short |\n| --- | --- |\n| ${LONG_WORDS.repeat(3)} | ${"many short words in a row ".repeat(9)}|\n| one | two |`,
  `| A | B | C |\n| --- | --- | --- |\n| ${LONG_WORDS} | ${"some more words ".repeat(20)}| ${LONG_WORDS.repeat(2)} |`,
];

/** One line of text in the preview: the edges of its first and last glyph, as fractions of the sheet. */
interface Line { left: number; right: number; top: number; bottom: number; text: string; cut: boolean }

/**
 * The library drew a hyphenated word at the start of its line, over the words there, or with the letter
 * after the break in the hyphen's place, and never drew the hyphen. Each line of the PDF must start and
 * end with ink where the preview's line does.
 */
test("Download PDF ends every line where the preview does, with its hyphen", async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto("/");
  await loadMarkdownIntoApp(page, CASES.join("\n\n"), "hyphens.md");
  await waitForPagination(page);

  const live = await page.evaluate(() => Array.from(document.querySelectorAll("#paged-output .pagedjs_page")).map((sheet) => {
    const paper = sheet.getBoundingClientRect();
    const lines: Line[] = [];
    for (const block of sheet.querySelectorAll(".doc :is(p:not(.callout-title), td)")) {
      const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
      const rows: Array<{ left: number; right: number; top: number; bottom: number; text: string; cut: boolean }> = [];
      while (walker.nextNode()) {
        const text = walker.currentNode as Text;
        const range = document.createRange();
        let before = "";
        let at = 0;
        for (const letter of text.data) {
          range.setStart(text, at);
          range.setEnd(text, at += letter.length);
          for (const box of range.getClientRects()) {
            if (!box.width || !letter.trim()) continue;
            const middle = (box.top + box.bottom) / 2;
            let row = rows.find(row => middle > row.top && middle < row.bottom);
            if (!row) rows.push(row = { left: Infinity, right: -Infinity, top: box.top, bottom: box.bottom, text: "", cut: false });
            row.left = Math.min(row.left, box.left);
            row.right = Math.max(row.right, box.right);
            if (row === rows.at(-1)) {
              if (!row.text && /\p{L}/u.test(before) && /[a-z]/.test(letter)) rows.at(-2)!.cut = true;
              row.text += letter;
            }
          }
          before = letter;
        }
      }
      lines.push(...rows.map(row => ({ ...row, left: (row.left - paper.left) / paper.width, right: (row.right - paper.left) / paper.width,
        top: (row.top - paper.top) / paper.height, bottom: (row.bottom - paper.top) / paper.height })));
    }
    return lines;
  }));
  expect(live.flat().filter(line => line.cut).length, "lines that end inside a word").toBeGreaterThan(8);

  const downloading = page.waitForEvent("download", { timeout: 60_000 });
  await page.getByRole("button", { name: "Download PDF", exact: true }).click();
  const path = test.info().outputPath("hyphens.pdf");
  await (await downloading).saveAs(path);
  const sheets = readRasterPdf(await readFile(path));
  expect(sheets).toHaveLength(live.length);

  for (const [index, lines] of live.entries()) {
    const drawn = await page.evaluate(async ({ data, lines }) => {
      const image = new Image();
      image.src = data;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      const context = canvas.getContext("2d")!;
      context.drawImage(image, 0, 0);
      return lines.map(({ left, right, top, bottom }) => {
        // A little past both ends, where nothing else may be drawn.
        const start = Math.floor((left - 0.01) * canvas.width);
        const width = Math.ceil((right + 0.01) * canvas.width) - start;
        const from = Math.round((top + (bottom - top) * 0.2) * canvas.height);
        const height = Math.round((bottom - top) * 0.7 * canvas.height);
        const pixels = context.getImageData(start, from, width, height).data;
        let first = Infinity;
        let last = -Infinity;
        for (let i = 0; i < pixels.length; i += 4) {
          if (pixels[i]! + pixels[i + 1]! + pixels[i + 2]! > 450) continue;
          const x = (i / 4) % width;
          first = Math.min(first, x);
          last = Math.max(last, x);
        }
        return { left: (start + first) / canvas.width, right: (start + last + 1) / canvas.width };
      });
    }, { data: `data:image/png;base64,${sheets[index]!.png.toString("base64")}`, lines });
    lines.forEach((line, at) => {
      // Under a third of a letter: a missing hyphen, or a letter in its place, is more.
      expect.soft(Math.abs(drawn[at]!.left - line.left), `page ${index + 1}, start of "${line.text}"`).toBeLessThan(0.004);
      expect.soft(Math.abs(drawn[at]!.right - line.right), `page ${index + 1}, end of "${line.text}"`).toBeLessThan(0.004);
    });
  }
});
