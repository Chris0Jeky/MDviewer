import { test, expect } from "@playwright/test";
import { writeFile } from "node:fs/promises";
import { loadMarkdownIntoApp, waitForPagination } from "../helpers/pagedDom";

interface Capture {
  width: number;
  height: number;
  ink: number;
  png?: string;
  difference?: { pixels: number; maxChannelDelta: number };
}

test("raster pages retain natural resolution and content independently of preview state", async ({ page }) => {
  await page.goto("/");
  await loadMarkdownIntoApp(page, "# Export quality\n\nThe downloaded page must not inherit the screen zoom.\n\n" +
    Array.from({ length: 12 }, (_, i) => `Paragraph ${i}: ${"Readable source text. ".repeat(12)}`).join("\n\n"));
  await waitForPagination(page);
  const sizes = await page.locator("#paged-output .pagedjs_page").evaluateAll((pages) =>
    pages.map((sheet) => ({ width: (sheet as HTMLElement).offsetWidth, height: (sheet as HTMLElement).offsetHeight })));
  await page.evaluate(() => {
    const win = window as unknown as {
      __rasterSizes: Capture[];
      __rasterBaselinePixels?: Uint8ClampedArray;
    };
    win.__rasterSizes = [];
    // The export reads each finished page's pixels once, whole, to pack them into the PDF.
    const original = CanvasRenderingContext2D.prototype.getImageData;
    CanvasRenderingContext2D.prototype.getImageData = function (this: CanvasRenderingContext2D, x, y, w, h, settings) {
      const read = original.call(this, x, y, w, h, settings);
      const { width, height } = this.canvas;
      if (width > 200 && height > 200 && w === width && h === height) {
        const pixels = read.data;
        let ink = 0;
        for (let i = 0; i < pixels.length; i += 4) {
          if (pixels[i + 3]! > 0 && Math.min(pixels[i]!, pixels[i + 1]!, pixels[i + 2]!) < 220) ink++;
        }
        let difference: Capture["difference"];
        const firstPage = win.__rasterSizes.length === 0;
        if (firstPage) {
          const baseline = win.__rasterBaselinePixels ??= pixels;
          if (pixels.length !== baseline.length) {
            throw new Error("Raster dimensions differ from the baseline capture");
          }
          let differentPixels = 0;
          let maxChannelDelta = 0;
          for (let i = 0; i < pixels.length; i += 4) {
            let pixelDelta = 0;
            for (let channel = 0; channel < 4; channel++) {
              pixelDelta = Math.max(pixelDelta, Math.abs(pixels[i + channel]! - baseline[i + channel]!));
            }
            if (pixelDelta > 0) differentPixels++;
            maxChannelDelta = Math.max(maxChannelDelta, pixelDelta);
          }
          difference = { pixels: differentPixels, maxChannelDelta };
        }
        win.__rasterSizes.push({ width, height, ink,
          ...(firstPage ? { png: this.canvas.toDataURL("image/png"), difference } : {}) });
      }
      return read;
    };
  });
  let baseline: Capture[] = [];
  const cases = ["100%", "50%", "Fit", "Markdown only"];
  for (const [index, label] of cases.entries()) {
    if (label === "Markdown only") {
      await page.getByRole("button", { name: "Dark", exact: true }).click();
      await page.getByRole("button", { name: "Markdown", exact: true }).click();
    } else {
      await page.getByRole("button", { name: label, exact: true }).click();
    }
    // Fit is recomputed by ResizeObserver when Markdown-only parks the canvas
    // at a different width. Do not mistake that pending resize for an export
    // mutation by recording the previous transform as the baseline (#92).
    const selectedZoom = label === "100%" ? "1" : label === "50%" ? "0.5" : "fit";
    await page.waitForFunction((zoom) => {
      const canvas = document.querySelector<HTMLElement>("#canvas");
      const sheet = document.querySelector<HTMLElement>("#paged-output .pagedjs_page");
      const stack = document.querySelector<HTMLElement>("#paged-output .pagedjs_pages");
      if (!canvas || !sheet || !stack || canvas.dataset.zoom !== zoom || sheet.offsetWidth <= 0) return false;
      // Same documented 24px gutters and 0.1..1 Fit bounds as Canvas.ts.
      const available = canvas.clientWidth - 48;
      const expected = zoom === "fit"
        ? available <= 0 ? 1 : Math.min(1, Math.max(0.1, available / sheet.offsetWidth))
        : Number(zoom);
      const actual = new DOMMatrixReadOnly(getComputedStyle(stack).transform);
      return Math.abs(actual.a - expected) < 0.00001 && Math.abs(actual.d - expected) < 0.00001;
    }, selectedZoom);
    const previewStyle = await page.locator(".pagedjs_pages").evaluate((el) => getComputedStyle(el).transform);
    await page.evaluate(() => { (window as unknown as { __rasterSizes: Capture[] }).__rasterSizes = []; });
    const downloading = page.waitForEvent("download", { timeout: 60000 });
    await page.getByRole("button", { name: "Download PDF", exact: true }).click();
    await downloading;
    await expect(page.getByRole("button", { name: "Download PDF", exact: true })).toBeEnabled();
    const captured = await page.evaluate(() => (window as unknown as { __rasterSizes: Capture[] }).__rasterSizes);
    expect(captured, `${label}: one image per paginated sheet`).toHaveLength(sizes.length);
    if (index === 0) baseline = captured;
    for (let i = 0; i < sizes.length; i++) {
      expect(Math.abs(captured[i]!.width - sizes[i]!.width * 2), `${label}: page ${i + 1} width`).toBeLessThanOrEqual(2);
      expect(Math.abs(captured[i]!.height - sizes[i]!.height * 2), `${label}: page ${i + 1} height`).toBeLessThanOrEqual(2);
      expect(captured[i]!.ink, `${label}: page ${i + 1} is not blank`).toBeGreaterThan(1000);
      // Ink coverage detects major blank/cropped captures; allow antialiasing variation.
      expect(captured[i]!.ink / baseline[i]!.ink).toBeGreaterThan(0.8);
      expect(captured[i]!.ink / baseline[i]!.ink).toBeLessThan(1.2);
    }
    expect(await page.locator(".pagedjs_pages").evaluate((el) => getComputedStyle(el).transform)).toBe(previewStyle);
    await writeFile(test.info().outputPath(`raster-${index}.png`), Buffer.from(captured[0]!.png!.split(",")[1]!, "base64"));
    // Compare decoded pixels, retaining the small generated TOC furniture.
    // Windows Chromium can vary two antialiased pixels by 1/255 between these
    // captures. Permit only four such pixels; a missing glyph still fails.
    expect(captured[0]!.difference!.maxChannelDelta, `${label}: page colors are preserved`).toBeLessThanOrEqual(1);
    expect(captured[0]!.difference!.pixels, `${label}: generated page furniture is preserved`).toBeLessThanOrEqual(4);
  }

  // Prove that the same comparison rejects the loss the former whole-PNG hash
  // tried to guard, rather than merely accepting all nonblank page captures.
  await expect(page.locator("#paged-output .pagedjs_page").first().locator("a.toc-link")).not.toHaveCount(0);
  const suppressFurniture = await page.addStyleTag({ content:
    "#paged-output a.toc-link::before, #paged-output a.toc-link::after { content: none !important; }" });
  try {
    await page.evaluate(() => { (window as unknown as { __rasterSizes: Capture[] }).__rasterSizes = []; });
    const downloading = page.waitForEvent("download", { timeout: 60000 });
    await page.getByRole("button", { name: "Download PDF", exact: true }).click();
    await downloading;
    await expect(page.getByRole("button", { name: "Download PDF", exact: true })).toBeEnabled();
    const damaged = await page.evaluate(() => (window as unknown as { __rasterSizes: Capture[] }).__rasterSizes[0]!);
    expect(damaged.difference!.maxChannelDelta, "missing TOC furniture exceeds the color tolerance").toBeGreaterThan(1);
    expect(damaged.difference!.pixels, "missing TOC furniture exceeds the pixel budget").toBeGreaterThan(4);
  } finally {
    await suppressFurniture.evaluate((style) => style.parentNode?.removeChild(style));
  }
});
