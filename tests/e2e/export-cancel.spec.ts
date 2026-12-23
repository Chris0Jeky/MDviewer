import { test, expect, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { loadMarkdownIntoApp, waitForPagination } from "../helpers/pagedDom";
import { readRasterPdf } from "../helpers/rasterPdf";

/**
 * #201: bounded cancellation of the real raster export. The renderer is the actual html2canvas-pro
 * in Chromium; the only simulated part is the stall itself.
 *
 * A clone font set that never settles is waited on twice: by the renderer, then by the adapter's
 * onclone callback. The renderer stops waiting for either at the signal (since html2canvas-pro 2.6.8),
 * so a cancel finishes without the stall ever being released. That the callback itself ends too is
 * proven in tests/raster-styles-ready.test.ts. That the render lease is held for as long
 * as a renderer has not settled is proven with a controlled renderer in
 * tests/app-export-lifetime.test.ts and tests/export-download.test.ts.
 */
type Wait = "renderer" | "adapter";

declare global {
  interface Window {
    __stallClone?: { promise: Promise<void>; release(): void; at: Wait; pass: number; seen: number; frames: number } | null;
    __exportStatuses?: string[];
  }
}

const markdown = "# Cancel export\n\n" + Array.from({ length: 90 }, (_, index) =>
  `Paragraph ${index + 1}. Canceling a raster export must leave this document, its selection and its scroll position exactly as they were.`,
).join("\n\n");

const SAVED = "PDF export canceled. Nothing was saved. Your document is still open.";

const park = (page: Page, pass: number, at: Wait = "renderer") => page.evaluate(({ pass, at }) => {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  window.__stallClone = { promise, release, at, pass, seen: 0, frames: 0 };
}, { pass, at });

async function openDocument(page: Page) {
  // Park the capture clone's font set, after the frame is mounted: either at the renderer's wait
  // or, once the adapter has revealed the copied sheet, at the adapter's.
  await page.addInitScript(() => {
    const getter = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, "contentWindow")!.get!;
    Object.defineProperty(HTMLIFrameElement.prototype, "contentWindow", {
      configurable: true,
      get(this: HTMLIFrameElement) {
        const view = getter.call(this) as Window | null;
        const stall = window.__stallClone;
        if (stall && view && this.classList.contains("html2canvas-container") && !("__seen" in view.document)) {
          Object.defineProperty(view.document, "__seen", { value: true });
          // The first `pass` captures run normally; the next one parks.
          if (stall.seen++ >= stall.pass) {
            const clone = view.document;
            let parked = false;
            Object.defineProperty(clone, "fonts", { configurable: true, value: { get ready() {
              const revealed = clone.querySelector<HTMLElement>(".pagedjs_page")?.style.getPropertyPriority("visibility") === "important";
              if ((revealed ? "adapter" : "renderer") !== stall.at) return Promise.resolve();
              if (!parked) { parked = true; stall.frames++; }
              return stall.promise;
            } } });
          }
        }
        return view;
      },
    });
  });
  await page.goto("/");
  await loadMarkdownIntoApp(page, markdown);
  expect(await waitForPagination(page)).toBeGreaterThan(3);
}

const exportButtons = (page: Page) => page.locator(".export-primary, .export-secondary");
const status = (page: Page) => page.locator("#export-status-live");
const cancel = (page: Page) => page.getByRole("button", { name: "Cancel PDF export", exact: true });

/** Record every status the live region publishes, so a short-lived one cannot be missed. */
const recordStatuses = (page: Page) => page.evaluate(() => {
  const region = document.querySelector("#export-status-live")!;
  const seen: string[] = window.__exportStatuses = [];
  new MutationObserver(() => { seen.push(region.textContent ?? ""); })
    .observe(region, { childList: true, characterData: true, subtree: true });
});

/** The stall is never released first: the cancel itself has to end the export. */
async function cancelStalledExport(page: Page) {
  await recordStatuses(page);
  await cancel(page).click();
  await expect(status(page)).toHaveText(SAVED);
  const statuses = await page.evaluate(() => window.__exportStatuses!);
  expect(statuses.filter(Boolean), "the request is announced before the outcome").toEqual(["Canceling PDF export…", SAVED]);
  await expect(page.locator("iframe.html2canvas-container")).toHaveCount(0);
  await expect(page.locator("div[data-html2canvas-ignore]")).toHaveCount(0);
  for (const button of await exportButtons(page).all()) await expect(button).toBeEnabled();
  await expect(page.locator("#error-card")).toBeHidden();
}

for (const at of ["renderer", "adapter"] as const) {
  test(`a cancel during the ${at}'s clone font wait ends at once, saves nothing and retries cleanly`, async ({ page }) => {
    test.setTimeout(180_000);
    await openDocument(page);
    let downloads = 0;
    page.on("download", () => { downloads++; });
    const errors: Error[] = [];
    page.on("pageerror", error => { errors.push(error); });
    const download = page.getByRole("button", { name: "Download PDF", exact: true });

    for (let cycle = 0; cycle < 2; cycle++) {
      await park(page, 0, at);
      await download.click();
      await expect.poll(() => page.evaluate(() => window.__stallClone!.frames)).toBe(1);
      await expect(status(page)).toHaveText("Preparing PDF…");
      // The stall is real: nothing moves until the reader asks.
      await page.waitForTimeout(400);
      await expect(status(page)).toHaveText("Preparing PDF…");
      await cancelStalledExport(page);

      // The font set arriving late must wake nothing.
      await page.evaluate(() => window.__stallClone!.release());
      await page.waitForTimeout(400);
      await expect(status(page)).toHaveText(SAVED);
      await expect(page.locator("iframe.html2canvas-container")).toHaveCount(0);
      expect(await page.evaluate(() => window.__stallClone!.frames), "no second capture starts").toBe(1);
      expect(downloads, "no partial or late save").toBe(0);
      expect(errors).toEqual([]);
    }

    await page.evaluate(() => { window.__stallClone = null; });
    const saved = page.waitForEvent("download", { timeout: 120_000 });
    await download.click();
    const path = test.info().outputPath("after-cancel.pdf");
    await (await saved).saveAs(path);
    expect(readRasterPdf(await readFile(path)).length).toBeGreaterThan(3);
    await expect(status(page)).toHaveText("PDF sent to your browser. Look in its downloads.");
    await expect(page.locator("iframe.html2canvas-container")).toHaveCount(0);
  });
}

test("a cancel between pages stops before the next page, saves no partial PDF and retries", async ({ page }) => {
  test.setTimeout(180_000);
  await openDocument(page);
  let downloads = 0;
  page.on("download", () => { downloads++; });
  const download = page.getByRole("button", { name: "Download PDF", exact: true });

  // Page 1 renders for real; page 2 parks inside the renderer, so the cancel lands mid-export.
  await park(page, 1);
  await download.click();
  await expect.poll(() => page.evaluate(() => window.__stallClone!.frames)).toBe(1);
  await expect(status(page)).toContainText("Rendered 1 of");
  await cancelStalledExport(page);
  await page.evaluate(() => window.__stallClone!.release());
  expect(await page.evaluate(() => window.__stallClone!.seen), "no page after the stopped one starts").toBe(2);
  // Give a late handoff every chance to appear.
  await page.waitForTimeout(1_000);
  expect(downloads, "no partial or late save").toBe(0);

  await page.evaluate(() => { window.__stallClone = null; });
  const saved = page.waitForEvent("download", { timeout: 120_000 });
  await download.click();
  const path = test.info().outputPath("after-mid-cancel.pdf");
  await (await saved).saveAs(path);
  expect(readRasterPdf(await readFile(path)).length).toBeGreaterThan(3);
});
