import { test, expect, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { loadMarkdownIntoApp, waitForPagination } from "../helpers/pagedDom";
import { readRasterPdf } from "../helpers/rasterPdf";
import { readRightToLeft, RIGHT_TO_LEFT, RTL_MARKDOWN } from "../helpers/rightToLeft";

/** Arabic and Hebrew blocks read from the right, in the preview, both exports and the source editor. */

interface Region { x: number; y: number; width: number; height: number }

/** Dark pixels of `png` inside each region (shares of the picture's size). */
async function ink(page: Page, png: Buffer, regions: Region[]): Promise<number[]> {
  return page.evaluate(async ({ data, regions }) => {
    const image = new Image();
    image.src = data;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const context = canvas.getContext("2d")!;
    context.drawImage(image, 0, 0);
    return regions.map((region) => {
      const { data } = context.getImageData(Math.ceil(region.x * canvas.width), Math.ceil(region.y * canvas.height),
        Math.floor(region.width * canvas.width), Math.floor(region.height * canvas.height));
      let dark = 0;
      for (let at = 0; at < data.length; at += 4) if (Math.max(data[at]!, data[at + 1]!, data[at + 2]!) < 180) dark++;
      return dark;
    });
  }, { data: `data:image/png;base64,${png.toString("base64")}`, regions });
}

async function open(page: Page, markdown: string): Promise<number> {
  await page.setViewportSize({ width: 1400, height: 1300 });
  await page.goto("/");
  await page.evaluate(() => window.__mdviewer!.updateSettings({ viewMode: "preview", zoom: 1, showToc: false }));
  await loadMarkdownIntoApp(page, markdown, "right-to-left.md");
  const sheets = await waitForPagination(page);
  await expect(page.locator("#error-card")).toBeHidden();
  return sheets;
}

test("the preview and print lay right-to-left blocks out from the right and leave the pages alone", async ({ page }) => {
  await open(page, RTL_MARKDOWN);
  expect(await readRightToLeft(page, "#paged-output .pagedjs_page_content")).toEqual(RIGHT_TO_LEFT);
  const around = await page.evaluate(() => ({
    pages: [...new Set(Array.from(document.querySelectorAll("#paged-output, .pagedjs_pages, .pagedjs_page, .pagedjs_page_content, .doc, .pagedjs_footnote_inner_content"),
      (el) => getComputedStyle(el).direction))],
    note: getComputedStyle(document.querySelector("#paged-output [data-footnote-marker]")!).direction,
  }));
  expect(around).toEqual({ pages: ["ltr"], note: "rtl" });

  await page.emulateMedia({ media: "print" });
  expect(await readRightToLeft(page, "#paged-output .pagedjs_page_content")).toEqual(RIGHT_TO_LEFT);
});

test("list markers stand on the right in the preview and in Download PDF", async ({ page }) => {
  await open(page, "- الماء\n- الخبز\n\nنص بين القائمتين.\n\n3. افتح الباب.\n4. أغلق النافذة.\n\nBetween the lists.\n\n- Water\n");
  const sheet = page.locator("#paged-output .pagedjs_page").first();
  // For each list: the strip its markers have, and the same strip at the other side.
  const strips = await sheet.evaluate((paper) => {
    const frame = paper.getBoundingClientRect();
    return Array.from(paper.querySelectorAll<HTMLElement>("ul, ol"), (list) => {
      const box = list.getBoundingClientRect();
      const width = parseFloat(getComputedStyle(list).fontSize) * 1.5;
      return [box.left, box.right - width].map((left) => ({
        x: (left - frame.left) / frame.width, y: (box.top - frame.top) / frame.height,
        width: width / frame.width, height: box.height / frame.height,
      }));
    });
  });
  expect(strips).toHaveLength(3);
  const sides = (dark: number[]): string[] => [0, 2, 4].map((at) => `${dark[at]! > 5 ? "left" : ""}${dark[at + 1]! > 5 ? "right" : ""}`);
  expect(sides(await ink(page, await sheet.screenshot(), strips.flat()))).toEqual(["right", "right", "left"]);

  const downloading = page.waitForEvent("download", { timeout: 25_000 });
  await page.getByRole("button", { name: "Download PDF", exact: true }).click();
  const path = test.info().outputPath("right-to-left.pdf");
  await (await downloading).saveAs(path);
  const [raster] = readRasterPdf(await readFile(path));
  expect(sides(await ink(page, raster!.png, strips.flat()))).toEqual(["right", "right", "left"]);
  await expect(page.locator("[data-raster-list-marker]")).toHaveCount(0);
});

test("a right-to-left paragraph longer than two pages keeps every word, inside the text area", async ({ page }) => {
  const stalls: string[] = [];
  page.on("console", (message) => { if (/Layout repeated|Unable to layout item/.test(message.text())) stalls.push(message.text()); });
  const paragraph = Array.from({ length: 420 }, (_, i) =>
    `الجملة رقم ${i + 1} تصف البيت القديم (version ${i + 1}.2) قرب النهر، ثم تنتهي.`).join(" ");
  const sheets = await open(page, paragraph);
  expect(sheets).toBeGreaterThan(2);
  expect(stalls).toEqual([]);

  const laidOut = await page.evaluate(() => {
    const areas = Array.from(document.querySelectorAll<HTMLElement>("#paged-output .pagedjs_page_content"));
    let outside = 0;
    for (const area of areas) {
      const box = area.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(area);
      for (const rect of range.getClientRects()) {
        if (rect.left < box.left - 2 || rect.right > box.right + 2 || rect.top < box.top - 2 || rect.bottom > box.bottom + 6) outside++;
      }
    }
    return {
      outside,
      text: areas.map((area) => area.textContent).join("").replace(/\s+/g, " ").trim(),
      directions: areas.map((area) => getComputedStyle(area.querySelector("p")!).direction),
    };
  });
  expect(laidOut.outside, "pieces of text outside their page's text area").toBe(0);
  expect(laidOut.text).toBe(paragraph);
  expect(new Set(laidOut.directions)).toEqual(new Set(["rtl"]));

  const printed = await page.pdf({ printBackground: true, preferCSSPageSize: true });
  expect(printed.toString("latin1").match(/\/Type\s*\/Page\b/g) ?? []).toHaveLength(sheets);
});

test("the source editor starts an Arabic line at the right, with the caret on the painted text", async ({ page }) => {
  await page.goto("/");
  const source = "First line.\nالسطر الثاني هنا.\nLast line.";
  await loadMarkdownIntoApp(page, source, "editor.md");
  const input = page.locator("#editor-input");
  await expect(input).toHaveValue(source);
  await expect(page.locator("#editor-highlight")).toContainText("السطر");
  const line = await page.evaluate(() => {
    const input = document.querySelector<HTMLTextAreaElement>("#editor-input")!;
    const box = input.getBoundingClientRect();
    const walker = document.createTreeWalker(document.querySelector("#editor-highlight")!, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const start = node.nodeValue!.indexOf("ا");
      if (start < 0) continue;
      range.setStart(node, start);
      range.setEnd(node, start + 1);
      break;
    }
    const letter = range.getBoundingClientRect();
    return { fromRight: box.left + input.clientWidth - parseFloat(getComputedStyle(input).paddingRight) - letter.right,
      x: letter.right - box.left - 1, y: (letter.top + letter.bottom) / 2 - box.top };
  });
  expect(Math.abs(line.fromRight), "the painted line starts at the right edge").toBeLessThan(3);
  // The textarea's own text is invisible: where a click puts the caret shows where it really is.
  await input.click({ position: { x: line.x, y: line.y } });
  expect(await input.evaluate((el: HTMLTextAreaElement) => el.selectionStart)).toBe(source.indexOf("السطر"));
});
