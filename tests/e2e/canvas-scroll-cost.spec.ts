import { test, expect } from "@playwright/test";
import { loadMarkdownIntoApp, waitForPagination } from "../helpers/pagedDom";

test("deep scrolling finds the first visible sheet without measuring every preceding page", async ({ page }) => {
  test.setTimeout(90_000);
  await page.goto("/");
  const md = Array.from({ length: 200 }, (_, i) =>
    `## Section ${i + 1}\n\n${"A line of ordinary text for a synthetic scrolling fixture. ".repeat(4)}`).join("\n\n");
  await loadMarkdownIntoApp(page, md, "scroll-cost.md");
  const count = await waitForPagination(page, 45_000);
  expect(count).toBeGreaterThan(16);

  // No CSS transition in this measurement; fractional zoom is still real painted geometry.
  await page.addStyleTag({ content: ".pagedjs_pages { transition: none !important; }" });
  for (const zoom of ["100%", "50%"]) {
    await page.getByRole("button", { name: zoom, exact: true }).click();
    const samples = await page.evaluate(async () => {
      const canvas = document.querySelector<HTMLElement>("#canvas")!;
      const chip = document.querySelector<HTMLElement>("#page-chip")!;
      const sheets = Array.from(document.querySelectorAll<HTMLElement>("#paged-output > .pagedjs_pages > .pagedjs_page"));
      const nativeRect = Element.prototype.getBoundingClientRect;
      const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
      let reads = 0;
      for (const sheet of sheets) sheet.getBoundingClientRect = () => { reads++; return nativeRect.call(sheet); };
      try {
        const results = [];
        // The 8px boundary matters even in the gap between painted sheets.
        const boundary = nativeRect.call(sheets[3]!).bottom - nativeRect.call(canvas).top + canvas.scrollTop - 8;
        for (const target of [0, boundary - 2, boundary + 2, canvas.scrollHeight * 0.55, canvas.scrollHeight]) {
          canvas.scrollTo({ top: target, behavior: "instant" });
          await frame(); await frame();
          const top = nativeRect.call(canvas).top;
          const wanted = sheets.find(sheet => nativeRect.call(sheet).bottom > top + 8) ?? sheets[sheets.length - 1]!;
          reads = 0;
          canvas.dispatchEvent(new Event("scroll"));
          await frame(); // the real mountCanvas listener schedules its lookup on this frame
          results.push({ wanted: Number(wanted.dataset.pageNumber), shown: Number(chip.dataset.page), reads });
        }
        return results;
      } finally {
        for (const sheet of sheets) Reflect.deleteProperty(sheet, "getBoundingClientRect");
      }
    });
    const receipt = `zoom=${zoom} sheets=${count} samples=${JSON.stringify(samples)}`;
    if (process.env.MDVIEWER_SCROLL_RECEIPT) console.log(receipt);
    for (const sample of samples) {
      expect(sample.shown, receipt).toBe(sample.wanted);
      expect(sample.reads, receipt).toBeGreaterThan(0);
      expect(sample.reads, receipt).toBeLessThanOrEqual(Math.ceil(Math.log2(count)) + 2);
    }
    expect(samples[0]!.reads, receipt).toBe(1); // a reader at the start shouldn't pay for a search
    expect(samples[2]!.shown, receipt).toBe(samples[1]!.shown + 1);
  }
});
