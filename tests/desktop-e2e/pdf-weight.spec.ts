import type { Page } from "@playwright/test";
import { test, expect, onBrowserHost, openFiles, readyReader, selectDocument, showOutline } from "./helpers";
import { linkedDocument, longDocument } from "../helpers/pdfCorpus";

/** Weight (PDF_WORKBENCH.md): the engine goes with the last PDF; a hidden PDF gives its bitmaps back. */
async function openPdfFile(page: Page, name: string, bytes: Uint8Array): Promise<void> {
  if (onBrowserHost()) {
    await openFiles(page, [{ name, bytes: Buffer.from(bytes) }]);
    return;
  }
  const chooser = page.waitForEvent("filechooser");
  await page.keyboard.press("Control+O");
  await (await chooser).setFiles([{ name, mimeType: "application/pdf", buffer: Buffer.from(bytes) }]);
}
const view = (page: Page) => page.locator("#reader-pdf .pdf-view");
const canvases = (page: Page) => view(page).locator(".pdf-page canvas");
const pagesBar = (page: Page) => view(page).getByRole("toolbar", { name: "Pages" });
const tab = (page: Page, name: string) => page.getByRole("tab", { name: new RegExp(name.replace(".", "\\.")) });
const extraPdf = () => ({ name: "extra.pdf", mimeType: "application/pdf", buffer: Buffer.from(linkedDocument()) });

/** Live WebAssembly memories after a full collection: a dropped engine must not stay reachable. */
async function wasmMemories(page: Page): Promise<number> {
  const session = await page.context().newCDPSession(page);
  try {
    await session.send("HeapProfiler.collectGarbage");
    const { result } = await session.send("Runtime.evaluate", { expression: "WebAssembly.Memory.prototype" });
    const { objects } = await session.send("Runtime.queryObjects", { prototypeObjectId: result.objectId! });
    const count = await session.send("Runtime.callFunctionOn", {
      objectId: objects.objectId!, functionDeclaration: "function () { return this.length; }", returnByValue: true,
    });
    return count.result.value as number;
  } finally { await session.detach(); }
}

/** Hold every file read until `window.__release()`, so an insert stays in flight. */
async function holdFileReads(page: Page): Promise<void> {
  await page.evaluate(() => {
    const read = File.prototype.arrayBuffer;
    let release = (): void => {};
    const gate = new Promise<void>(resolve => { release = resolve; });
    Object.assign(window, { __release: () => { File.prototype.arrayBuffer = read; release(); } });
    File.prototype.arrayBuffer = async function () { await gate; return read.call(this); };
  });
}
const releaseFileReads = (page: Page) => page.evaluate(() => (window as unknown as { __release(): void }).__release());

test("the engine stays while a PDF is open, goes with the last one, and the next PDF works", async ({ page, audit }) => {
  const loads = () => audit.requests.filter(url => /\/assets\/pdfium-[^/]+\.wasm$/.test(url)).length;
  await openFiles(page, [{ name: "notes.md", text: "# Notes\n\nPlain." }]);
  await readyReader(page, "Notes");
  const before = await wasmMemories(page);

  await openPdfFile(page, "one.pdf", await longDocument(3, 2));
  await expect(canvases(page).first()).toBeVisible();
  await openPdfFile(page, "two.pdf", await longDocument(2, 2));
  await expect(view(page).locator(".pdf-page")).toHaveCount(2);
  expect(loads()).toBe(1);

  // One of two closes: the engine stays.
  await page.keyboard.press("Control+W");
  await expect(tab(page, "two.pdf")).toHaveCount(0);
  await expect(view(page).locator(".pdf-page")).toHaveCount(3);
  await openPdfFile(page, "two.pdf", await longDocument(2, 2));
  await expect(view(page).locator(".pdf-page")).toHaveCount(2);
  expect(loads()).toBe(1);
  expect(await wasmMemories(page)).toBe(before + 1);

  // The last one closes, from a tab that is not on screen.
  await page.keyboard.press("Control+W");
  await selectDocument(page, "notes.md");
  await readyReader(page, "Notes");
  await tab(page, "one.pdf").getByText("one.pdf").click({ button: "middle" });
  await expect(tab(page, "one.pdf")).toHaveCount(0);
  await expect.poll(() => wasmMemories(page)).toBe(before);

  await openPdfFile(page, "again.pdf", linkedDocument());
  await expect(view(page).locator(".pdf-text").first()).toContainText("Hello PDF world");
  await expect(canvases(page).first()).toBeVisible();
  expect(loads()).toBe(2);

  // A second round: every instance is collectable, not only the later ones.
  await page.keyboard.press("Control+W");
  await expect.poll(() => wasmMemories(page)).toBe(before);
});

test("a hidden PDF gives its bitmaps back and returns with its edits, place, find and undo", async ({ page }) => {
  test.setTimeout(90_000);
  await openFiles(page, [{ name: "notes.md", text: "# Notes\n\n## Section\n\nPlain." }]);
  await readyReader(page, "Notes");
  await openPdfFile(page, "book.pdf", await longDocument(6, 3));
  await expect(view(page).locator(".pdf-page")).toHaveCount(6);

  await pagesBar(page).getByRole("button", { name: "Rotate right" }).click();
  await view(page).getByRole("button", { name: "Page thumbnails" }).click();
  await view(page).locator(".pdf-thumb").nth(1).click();
  await pagesBar(page).getByRole("button", { name: /^Delete/ }).click();
  await expect(view(page).locator(".pdf-page")).toHaveCount(5);
  await view(page).getByRole("button", { name: "Zoom in (Ctrl+=)" }).click();
  await view(page).getByRole("searchbox", { name: "Find in PDF" }).fill("line 2");
  await expect(view(page).locator(".pdf-find-count")).toHaveText("1 of 5");
  await view(page).getByRole("searchbox", { name: "Find in PDF" }).press("Enter");
  await view(page).getByRole("searchbox", { name: "Find in PDF" }).press("Enter");
  await expect(view(page).locator(".pdf-find-count")).toHaveText("3 of 5");
  await expect(view(page).locator(".pdf-hit.is-current")).toHaveCount(1);
  const scroller = view(page).locator(".pdf-scroll");
  const top = await scroller.evaluate(node => node.scrollTop);
  expect(top).toBeGreaterThan(0);

  await page.clock.install();
  await selectDocument(page, "notes.md");
  await readyReader(page, "Notes");
  await page.clock.runFor(6_000);
  expect(await canvases(page).count()).toBeGreaterThan(0); // not yet

  // A live redraw while editing must not restart the wait.
  await page.keyboard.press("Control+E");
  await expect(page.locator("#reader-edit #editor-input")).toBeFocused({ timeout: 30_000 });
  await page.keyboard.type("More. ");
  await page.clock.runFor(5_000);
  await expect(canvases(page)).toHaveCount(0);

  await tab(page, "book.pdf").click();
  await expect(canvases(page).first()).toBeVisible();
  await expect(view(page).locator(".pdf-page")).toHaveCount(5);
  await expect(view(page).locator(".pdf-page").first()).toHaveCSS("width", /^87\d/); // 792 pt at 110%: still rotated
  await expect(view(page).locator(".pdf-zoom-label")).toHaveText("110%");
  await expect(view(page).locator(".pdf-find-count")).toHaveText("3 of 5");
  await expect(view(page).locator(".pdf-hit.is-current")).toHaveCount(1);
  expect(await scroller.evaluate(node => node.scrollTop)).toBe(top);

  await pagesBar(page).getByRole("button", { name: "Undo (Ctrl+Z)" }).click();
  await expect(view(page).locator(".pdf-page")).toHaveCount(6);
  await pagesBar(page).getByRole("button", { name: "Undo (Ctrl+Z)" }).click();
  await expect(view(page).locator(".pdf-page").first()).toHaveCSS("width", /^67\d/); // 612 pt at 110%
  await expect(canvases(page).first()).toBeVisible();
});

test("text selected in a PDF is still selected after the PDF was hidden", async ({ page }) => {
  await openFiles(page, [{ name: "notes.md", text: "# Notes\n\nPlain." }]);
  await readyReader(page, "Notes");
  await openPdfFile(page, "book.pdf", await longDocument(3, 2));
  const line = view(page).locator(".pdf-page").first().locator(".pdf-text span").first();
  await line.evaluate(node => window.getSelection()!.selectAllChildren(node));
  await expect(canvases(page).nth(1)).toBeVisible();
  const drawn = await canvases(page).count();
  const selected = () => page.evaluate(() => window.getSelection()!.toString());
  const text = await selected();
  expect(text).toContain("Page 1 line 1");
  await page.clock.install();
  // Arrow keys on the tab strip: a mouse click on a tab clears the selection by itself.
  await tab(page, "book.pdf").press("ArrowLeft");
  await readyReader(page, "Notes");
  await page.clock.runFor(11_000);
  await expect(canvases(page)).toHaveCount(1); // only the page holding the selection stays
  await tab(page, "notes.md").press("ArrowRight");
  await expect(canvases(page)).toHaveCount(drawn);
  expect(await selected()).toBe(text);
});

test("an insert that finishes behind another tab is kept, drawn and leaves that tab's outline alone", async ({ page }) => {
  await openFiles(page, [{ name: "notes.md", text: "# Notes\n\n## Section\n\nPlain." }]);
  await readyReader(page, "Notes");
  await openPdfFile(page, "book.pdf", await longDocument(5, 2));
  await view(page).getByRole("spinbutton", { name: "Page number" }).fill("3");
  await view(page).getByRole("spinbutton", { name: "Page number" }).press("Enter");
  await expect(view(page).getByRole("spinbutton", { name: "Page number" })).toHaveValue("3");
  await view(page).getByRole("button", { name: "Page thumbnails" }).click(); // rebuilt with the hidden view

  await holdFileReads(page);
  await view(page).locator('input[type="file"][accept*="pdf"]').setInputFiles(extraPdf());
  await selectDocument(page, "notes.md");
  await readyReader(page, "Notes");
  await showOutline(page);
  await releaseFileReads(page);
  await expect(view(page).locator(".pdf-page")).toHaveCount(7);
  await expect(page.locator("#reader-outline")).toContainText("Section");

  await tab(page, "book.pdf").click();
  await expect(canvases(page).first()).toBeVisible();
  await expect(view(page).getByRole("spinbutton", { name: "Page number" })).toHaveValue("3");
});

test("an insert that finishes after a switch away and back shows in the view on screen", async ({ page }) => {
  await openPdfFile(page, "other.pdf", await longDocument(2, 1));
  await openPdfFile(page, "book.pdf", await longDocument(3, 1));
  await expect(view(page).locator(".pdf-page")).toHaveCount(3);
  await holdFileReads(page);
  await view(page).locator('input[type="file"][accept*="pdf"]').setInputFiles(extraPdf());
  await tab(page, "other.pdf").click();
  await expect(view(page).locator(".pdf-page")).toHaveCount(2);
  await tab(page, "book.pdf").click();
  await expect(view(page).locator(".pdf-page")).toHaveCount(3);
  await releaseFileReads(page);
  await expect(view(page).locator(".pdf-page")).toHaveCount(5);
  await expect(canvases(page).first()).toBeVisible();
});

test("closing the last PDF while an insert is reading files drops the insert and the engine", async ({ page }) => {
  await openFiles(page, [{ name: "notes.md", text: "# Notes\n\nPlain." }]);
  await readyReader(page, "Notes");
  const before = await wasmMemories(page);
  await openPdfFile(page, "book.pdf", await longDocument(3, 1));
  await expect(view(page).locator(".pdf-page")).toHaveCount(3);
  await holdFileReads(page);
  // Filled from inside the page: Playwright's own handle on the input would keep the closed view alive.
  await page.evaluate(bytes => {
    const input = document.querySelector<HTMLInputElement>('#reader-pdf input[type="file"][accept*="pdf"]')!;
    const data = new DataTransfer();
    data.items.add(new File([new Uint8Array(bytes)], "extra.pdf", { type: "application/pdf" }));
    input.files = data.files;
    input.dispatchEvent(new Event("change"));
  }, [...linkedDocument()]);
  await page.keyboard.press("Control+W");
  await expect(tab(page, "book.pdf")).toHaveCount(0);
  await releaseFileReads(page);
  await readyReader(page, "Notes");
  await expect.poll(() => wasmMemories(page)).toBe(before);
  await expect(view(page)).toHaveCount(0);
});

test("scrolling a long PDF keeps only nearby thumbnail bitmaps, not every page visited", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await openPdfFile(page, "thumbs.pdf", await longDocument(120, 1));
  const reader = view(page);
  await reader.getByRole("button", { name: "Page thumbnails" }).click();
  const items = reader.locator(".pdf-thumb");
  await expect(items).toHaveCount(120);
  await expect(items.first().locator("canvas")).toBeVisible();
  await items.first().click();
  const firstCanvas = await items.first().locator("canvas").elementHandle();
  const originalHeight = await reader.locator(".pdf-thumbs").evaluate(node => node.scrollHeight);

  for (const i of [12, 24, 36, 48, 60, 72, 84, 96, 108, 119]) {
    await items.nth(i).evaluate(node => node.scrollIntoView({ block: "center" }));
    await expect(items.nth(i).locator("canvas")).toBeVisible();
  }
  const retained = await reader.evaluate(node => {
    const canvases = [...node.querySelectorAll<HTMLCanvasElement>(".pdf-thumb canvas")];
    return { count: canvases.length, rgbaBytes: canvases.reduce((sum, el) => sum + el.width * el.height * 4, 0) };
  });
  await test.info().attach("thumbnail-retention.json", { body: JSON.stringify(retained), contentType: "application/json" });
  // This fixed viewport and its preload margin need fewer than 16 of the 120 thumbnails.
  expect(retained.count, JSON.stringify(retained)).toBeLessThanOrEqual(16);
  await expect(items.first().locator("canvas")).toHaveCount(0);
  // A detached canvas can still own pixels. Hold the old object to prove its backing size was cleared.
  expect(await firstCanvas!.evaluate(el => el instanceof HTMLCanvasElement && [el.width, el.height])).toEqual([0, 0]);
  await firstCanvas!.dispose();
  // Dropping a bitmap must neither move the list nor replace its selected/focusable button.
  expect(await reader.locator(".pdf-thumbs").evaluate(node => node.scrollHeight)).toBe(originalHeight);
  await expect(items.first()).toHaveAttribute("aria-pressed", "true");
  await expect(items.first()).toBeFocused();
  await items.first().evaluate(node => node.scrollIntoView({ block: "center" }));
  await expect(items.first().locator("canvas")).toBeVisible();
  await expect(items.last().locator("canvas")).toHaveCount(0);
});
