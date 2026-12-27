import type { Page } from "@playwright/test";
import { test, expect, onBrowserHost, openFiles, readyReader } from "./helpers";
import { encrypted, linkedDocument, longDocument, placedDocument } from "../helpers/pdfCorpus";

const pdfAsset = /\/assets\/(?:pdf-[^/]+\.(?:js|css)|pdfium-[^/]+\.(?:js|wasm))$/;

async function openPdfFile(page: Page, name: string, bytes: Uint8Array): Promise<void> {
  if (onBrowserHost()) {
    // PDF via Open works on the browser host too since readPdf landed (P1b, on main):
    // the picker offers PDFs and the shell reads them by handle, as on Windows.
    await openFiles(page, [{ name, bytes: Buffer.from(bytes) }]);
    return;
  }
  const chooser = page.waitForEvent("filechooser");
  await page.keyboard.press("Control+O");
  await (await chooser).setFiles([{ name, mimeType: "application/pdf", buffer: Buffer.from(bytes) }]);
}

const view = (page: Page) => page.locator("#reader-pdf .pdf-view");

test("the PDF chunk and engine load only when a PDF is opened, and the PDF reads well", async ({ page, audit }) => {
  // Cold start and a Markdown document: nothing from src/pdf is requested.
  await openFiles(page, [{ name: "notes.md", text: "# Notes\n\nPlain Markdown." }]);
  await readyReader(page, "Notes");
  expect(audit.requests.filter(url => pdfAsset.test(url))).toEqual([]);

  await openPdfFile(page, "linked.pdf", linkedDocument());
  await expect(view(page).locator(".pdf-page")).toHaveCount(2);
  await expect(view(page).locator(".pdf-page").first().locator("canvas")).toBeVisible();
  expect(audit.requests.some(url => /\/assets\/pdfium-[^/]+\.wasm$/.test(url))).toBe(true);
  await expect(page.locator("#reader-pdf")).toBeVisible();
  await expect(page.locator("#reader-scroll")).toBeHidden();
  await expect(page.getByRole("tab", { name: "linked.pdf" })).toHaveAttribute("aria-selected", "true");
  await expect(page.locator("#reader-status")).toContainText("page 1 of 2");
  await expect(page.locator("#reader-edit-toggle")).toBeDisabled();

  // Selectable text layer with the page's words.
  await expect(view(page).locator(".pdf-page").first().locator(".pdf-text")).toContainText("Hello PDF world");

  // Bookmarks become the outline and jump.
  await page.keyboard.press("Control+B");
  // With a file host the panel opens on its Library tab (as on Windows); the Outline is the next tab.
  if (onBrowserHost()) await page.locator("#shell-panel").getByRole("tab", { name: "Outline", exact: true }).click();
  const outline = page.locator("#reader-outline");
  await expect(outline.getByRole("button", { name: "Introduction" })).toBeVisible();
  await outline.getByRole("button", { name: "Second page" }).click();
  await expect(view(page).getByRole("spinbutton", { name: "Page number" })).toHaveValue("2");

  // Find with Ctrl+F.
  await view(page).locator(".pdf-scroll").focus();
  await page.keyboard.press("Control+F");
  await expect(view(page).getByRole("searchbox", { name: "Find in PDF" })).toBeFocused();
  await page.keyboard.type("pdf world");
  await expect(view(page).locator(".pdf-find-count")).toHaveText("1 of 1");
  await expect(view(page).locator(".pdf-hit.is-current")).toHaveCount(1);

  // Internal links jump; blocked actions (javascript:, Launch, JavaScript, SubmitForm) do nothing.
  const first = view(page).locator(".pdf-page").first();
  await expect(first.locator(".pdf-link-blocked")).toHaveCount(5);
  await first.getByRole("link", { name: "Go to page 2" }).click();
  await expect(view(page).getByRole("spinbutton", { name: "Page number" })).toHaveValue("2");
  // External links have no href: only the shell's openWebLink path opens them.
  const external = first.getByRole("link", { name: "Open https://example.org/" });
  await expect(external).not.toHaveAttribute("href", /./);
  await page.evaluate(() => { (window as unknown as { __opened: string[] }).__opened = []; window.open = (url?: string | URL) => { (window as unknown as { __opened: string[] }).__opened.push(String(url)); return null; }; });
  await external.click();
  expect(await page.evaluate(() => (window as unknown as { __opened: string[] }).__opened)).toEqual(["https://example.org/"]);

  // Zoom keeps the page; the page box grows.
  const before = await first.boundingBox();
  await view(page).getByRole("button", { name: "Zoom in (Ctrl+=)" }).click();
  await expect(view(page).locator(".pdf-zoom-label")).toHaveText("110%");
  expect((await first.boundingBox())!.width).toBeGreaterThan(before!.width);

  // Thumbnails.
  await view(page).getByRole("button", { name: "Page thumbnails" }).click();
  await expect(view(page).locator(".pdf-thumb")).toHaveCount(2);
  await expect(view(page).locator(".pdf-thumb canvas").first()).toBeVisible();

  await page.screenshot({ path: test.info().outputPath("pdf-view.png") });

  // Back to Markdown and back to the PDF.
  await page.getByRole("tab", { name: "notes.md" }).click();
  await readyReader(page, "Notes");
  await expect(page.locator("#reader-pdf")).toBeHidden();
  await page.getByRole("tab", { name: "linked.pdf" }).click();
  await expect(page.locator("#reader-pdf")).toBeVisible();

  // Closing the PDF returns to the Markdown document.
  await page.keyboard.press("Control+W");
  await expect(page.getByRole("tab", { name: "linked.pdf" })).toHaveCount(0);
  await readyReader(page, "Notes");
  await page.screenshot({ path: test.info().outputPath("pdf-read.png") });
});

test("an encrypted PDF asks for its password and opens only with the right one", async ({ page }) => {
  await openPdfFile(page, "locked.pdf", await encrypted(linkedDocument(), "s3cret"));
  const form = page.locator("#reader-pdf .pdf-password");
  await expect(form).toBeVisible();
  const password = form.getByLabel("Password");
  await expect(password).toBeFocused();
  await password.fill("wrong");
  await form.getByRole("button", { name: "Open" }).click();
  await expect(form.getByRole("status")).toContainText("did not open");
  await password.fill("s3cret");
  await form.getByRole("button", { name: "Open" }).click();
  await expect(view(page).locator(".pdf-page")).toHaveCount(2);
  await expect(view(page).locator(".pdf-text").first()).toContainText("Hello PDF world");
});

test("a non-PDF named .pdf is refused with a message and opens no tab", async ({ page }) => {
  await openPdfFile(page, "fake.pdf", new TextEncoder().encode("# not really a pdf"));
  await expect(page.locator("#reader-notice")).toContainText("fake.pdf: This file is not a PDF.");
  await expect(page.getByRole("tab", { name: "fake.pdf" })).toHaveCount(0);
});

test("a 1,000-page PDF stays responsive and keeps few pages drawn", async ({ page }) => {
  test.setTimeout(180_000);
  await openPdfFile(page, "long.pdf", await longDocument(1000, 12));
  await expect(view(page).locator(".pdf-page")).toHaveCount(1000, { timeout: 30_000 });
  const scroller = view(page).locator(".pdf-scroll");
  for (const fraction of [0.25, 0.5, 0.75, 1]) {
    const started = Date.now();
    await scroller.evaluate((node, f) => { node.scrollTop = (node.scrollHeight - node.clientHeight) * f; }, fraction);
    await expect(view(page).locator(".pdf-page canvas").first()).toBeVisible();
    expect(Date.now() - started).toBeLessThan(5_000);
  }
  await expect(view(page).getByRole("spinbutton", { name: "Page number" })).toHaveValue("1000");
  await expect(view(page).locator(".pdf-page").last().locator(".pdf-text")).toContainText("Page 1000 line 1 ");
  expect(await view(page).locator(".pdf-page canvas").count()).toBeLessThanOrEqual(12);
  // Zoomed far out, more than 12 pages are on screen: still at most 12 bitmaps.
  for (let i = 0; i < 4; i++) await view(page).getByRole("button", { name: "Zoom out (Ctrl+-)" }).click();
  await expect(view(page).locator(".pdf-zoom-label")).toHaveText("50%");
  await page.waitForTimeout(1500);
  expect(await view(page).locator(".pdf-page canvas").count()).toBeLessThanOrEqual(12);
});

test("Edit closes, with its text kept, when a PDF tab is shown", async ({ page }) => {
  await openFiles(page, [{ name: "draft.md", text: "# Draft\n\nFirst line." }]);
  await readyReader(page, "Draft");
  await page.keyboard.press("Control+E");
  const source = page.locator("#reader-edit #editor-input");
  await expect(source).toBeFocused({ timeout: 30_000 });
  await page.keyboard.press("Control+End");
  await page.keyboard.type(" Typed before the PDF.");
  await openPdfFile(page, "linked.pdf", linkedDocument());
  await expect(view(page).locator(".pdf-page")).toHaveCount(2);
  await expect(page.locator("#reader-edit")).toBeHidden();
  await page.keyboard.press("Control+E"); // does nothing while a PDF is shown
  await expect(page.locator("#reader-edit")).toBeHidden();
  await page.getByRole("tab", { name: /draft\.md/ }).click();
  await expect(page.locator("#reader-document")).toContainText("Typed before the PDF.");
});

test("PDF find navigation always uses what is in the search field, even before the typing delay", async ({ page }) => {
  await openPdfFile(page, "find.pdf", await longDocument(3, 1));
  const reader = view(page);
  const find = reader.getByRole("searchbox", { name: "Find in PDF" });
  const count = reader.locator(".pdf-find-count");
  const number = reader.getByRole("spinbutton", { name: "Page number" });
  await find.fill("quick brown");
  await expect(count).toHaveText("1 of 3");

  // Put typing and the key in the same event turn: an arbitrary sleep can miss this race.
  const immediately = await find.evaluate(input => {
    (input as HTMLInputElement).value = "absent phrase";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    const view = input.closest(".pdf-view")!;
    return { count: view.querySelector(".pdf-find-count")!.textContent, page: view.querySelector<HTMLInputElement>(".pdf-page-input")!.value };
  });
  // No jump to the second old hit while the replacement waits to be searched.
  expect(immediately).toEqual({ count: "No matches", page: "1" });

  // The first backward navigation of a fresh query starts from its last match.
  await find.evaluate(input => {
    (input as HTMLInputElement).value = "lazy dog";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    (input.closest(".pdf-view")!.querySelector('[aria-label="Previous match (Shift+Enter)"]') as HTMLButtonElement).click();
  });
  await expect(count).toHaveText("3 of 3");
  await expect(number).toHaveValue("3");
  await find.press("Enter");
  await expect(count).toHaveText("1 of 3");
  await find.press("Escape");
  await expect(count).toBeEmpty();
  await expect(reader.locator(".pdf-hit")).toHaveCount(0);
});

test("a new PDF find abandons a scan between page batches without publishing partial matches", async ({ page }) => {
  await openPdfFile(page, "many-pages.pdf", await longDocument(45, 1));
  const reader = view(page);
  const find = reader.getByRole("searchbox", { name: "Find in PDF" });
  const states = await find.evaluate(input => {
    const field = input as HTMLInputElement;
    const count = input.closest(".pdf-view")!.querySelector(".pdf-find-count")!;
    const type = (value: string): void => { field.value = value; field.dispatchEvent(new Event("input", { bubbles: true })); };
    const enter = (back = false): void => {
      field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", shiftKey: back, bubbles: true, cancelable: true }));
    };
    type("quick brown"); enter(); // more than twenty pages: the real PDF scan has yielded
    enter(true); // must not navigate the partly collected matches
    const first = count.textContent;
    type("not in the document"); enter();
    return [first, count.textContent];
  });
  expect(states).toEqual(["Searching…", "Searching…"]);
  await expect(reader.locator(".pdf-find-count")).toHaveText("No matches");
  await expect(reader.getByRole("spinbutton", { name: "Page number" })).toHaveValue("1");
  await expect(reader.locator(".pdf-hit")).toHaveCount(0);
});

test("a link inside a PDF brings the place it names to the top of the view and keeps the zoom", async ({ page }) => {
  await openPdfFile(page, "places.pdf", placedDocument(["/XYZ 72 300 4"]));
  const reader = view(page);
  const second = reader.locator(".pdf-page").nth(1);
  await reader.getByRole("button", { name: "Zoom in (Ctrl+=)" }).click();
  await expect(reader.locator(".pdf-zoom-label")).toHaveText("110%");
  await reader.getByRole("link", { name: "Go to page 2" }).click();
  await expect(reader.getByRole("spinbutton", { name: "Page number" })).toHaveValue("2");
  await expect(reader.locator(".pdf-zoom-label")).toHaveText("110%");
  // The place is 492 pt down the page: that far above the view's top edge at 110%.
  const above = await second.evaluate(node => node.closest(".pdf-scroll")!.getBoundingClientRect().top - node.getBoundingClientRect().top);
  expect(Math.abs(above - 492 * 1.1)).toBeLessThan(3);
});

test("Back returns to where a PDF link was followed, then to the document before the PDF; Forward goes the same way", async ({ page }) => {
  await openFiles(page, [{ name: "notes.md", text: "# Notes\n\nPlain." }]);
  await readyReader(page, "Notes");
  await openPdfFile(page, "places.pdf", placedDocument(["/XYZ 72 300 null"]));
  const reader = view(page), scroller = reader.locator(".pdf-scroll");
  await expect(reader.locator(".pdf-page")).toHaveCount(3);
  await page.getByRole("tab", { name: "notes.md" }).click();
  await readyReader(page, "Notes");
  await page.getByRole("tab", { name: "places.pdf" }).click();
  await scroller.evaluate(node => { node.scrollTop = 40; });
  await reader.getByRole("link", { name: "Go to page 2" }).click();
  const number = reader.getByRole("spinbutton", { name: "Page number" });
  await expect(number).toHaveValue("2");
  const place = await scroller.evaluate(node => node.scrollTop);
  await page.keyboard.press("Alt+ArrowLeft");
  await expect(number).toHaveValue("1");
  expect(await scroller.evaluate(node => node.scrollTop)).toBeCloseTo(40, 0);
  await page.keyboard.press("Alt+ArrowLeft");
  await readyReader(page, "Notes");
  await expect(page.locator("#reader-pdf")).toBeHidden();
  await page.keyboard.press("Alt+ArrowRight");
  await expect(page.locator("#reader-pdf")).toBeVisible();
  await page.keyboard.press("Alt+ArrowRight");
  await expect(number).toHaveValue("2");
  expect(await scroller.evaluate(node => node.scrollTop)).toBeCloseTo(place, 0);
});

test("on a phone a bookmark closes the panel over the page, and a button goes back", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 780 });
  await openPdfFile(page, "linked.pdf", linkedDocument());
  const reader = view(page), number = reader.getByRole("spinbutton", { name: "Page number" });
  await expect(reader.locator(".pdf-page")).toHaveCount(2);
  const back = reader.getByRole("button", { name: /^Back to page/ });
  await expect(back).toHaveCount(0);
  await page.locator("#shell-panel-toggle").click();
  const panel = page.locator("#shell-panel");
  if (onBrowserHost()) await panel.getByRole("tab", { name: "Outline", exact: true }).click();
  await panel.getByRole("button", { name: "Second page" }).focus();
  const zoom = reader.getByRole("button", { name: "Zoom in (Ctrl+=)" }), before = await zoom.boundingBox();
  await page.keyboard.down("Enter");
  await page.keyboard.down("Enter"); // held a moment too long: the panel stays closed
  await page.keyboard.up("Enter");
  await expect(panel).toBeHidden();
  await expect(number).toHaveValue("2");
  await expect(back).toHaveAccessibleName("Back to page 1 (Alt+Left)");
  await expect(back).toBeInViewport({ ratio: 1 });
  expect(await zoom.boundingBox()).toEqual(before); // the button moved nothing
  await back.click();
  await expect(number).toHaveValue("1");
  await expect(back).toHaveCount(0);
});

test("a bookmark chosen while the panel is still loading keeps the focus, and Enter opens it (#555)", async ({ page }) => {
  test.skip(onBrowserHost(), "the browser host opens the panel on the Library, so the bookmarks go out of view");
  await page.setViewportSize({ width: 390, height: 780 });
  await openPdfFile(page, "linked.pdf", linkedDocument());
  const reader = view(page), panel = page.locator("#shell-panel");
  await expect(reader.locator(".pdf-page")).toHaveCount(2);
  let load = (): void => {};
  const held = new Promise<void>(resolve => { load = resolve; });
  await page.route(/\/assets\/panel-[^/]+\.js$/, async route => { await held; await route.continue(); });
  await page.locator("#shell-panel-toggle").click();
  const bookmark = panel.getByRole("button", { name: "Second page" });
  await bookmark.focus();
  load();
  await expect(panel.getByRole("tab", { name: "Outline", exact: true })).toBeVisible();
  await expect(bookmark).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(panel).toBeHidden();
  await expect(reader.getByRole("spinbutton", { name: "Page number" })).toHaveValue("2");
});

test("Enter held down on Delete takes one page of a PDF", async ({ page }) => {
  await openPdfFile(page, "long.pdf", await longDocument(6, 1));
  const pages = view(page).locator(".pdf-page");
  await expect(pages).toHaveCount(6);
  await view(page).getByRole("button", { name: /^Delete/ }).focus();
  await page.keyboard.down("Enter");
  await expect(pages).toHaveCount(5);
  for (let n = 0; n < 3; n++) await page.keyboard.down("Enter"); // the key repeats
  await page.keyboard.up("Enter");
  await expect(pages).toHaveCount(5);
});
