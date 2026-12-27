import { test, expect } from "@playwright/test";
import { loadMarkdownIntoApp, waitForPagination } from "../helpers/pagedDom";

test("scrolling within a page does not replace its chip label or rewrite its number", async ({ page }) => {
  await page.goto("/");
  const markdown = Array.from({ length: 70 }, (_, i) =>
    `## Section ${i + 1}\n\nA synthetic document for exercising the page indicator.\n`).join("\n");
  await loadMarkdownIntoApp(page, markdown, "indicator.md");
  const total = await waitForPagination(page);
  expect(total).toBeGreaterThan(2);
  const result = await page.evaluate(async () => {
    const pane = document.querySelector<HTMLElement>("#canvas")!;
    const chip = document.querySelector<HTMLElement>("#page-chip")!;
    const label = chip.querySelector(".page-chip-label")!;
    const sheets = document.querySelectorAll("#paged-output > .pagedjs_pages > .pagedjs_page");
    const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    const scrollInside = (sheet: Element) => {
      const top = pane.scrollTop + sheet.getBoundingClientRect().top - pane.getBoundingClientRect().top + 30;
      pane.scrollTo({ top, behavior: "instant" });
    };
    scrollInside(sheets[0]!);
    await frame(); await frame();
    let labels = 0, numbers = 0, scrollEvents = 0;
    const countScroll = () => { scrollEvents++; };
    const observer = new MutationObserver(records => {
      for (const r of records) {
        if (r.type === "childList" && r.target === label) labels++;
        if (r.type === "attributes" && r.target === chip && r.attributeName === "data-page") numbers++;
      }
    });
    observer.observe(chip, { childList: true, attributes: true, subtree: true, attributeFilter: ["data-page"] });
    pane.addEventListener("scroll", countScroll);
    try {
      for (let i = 0; i < 12; i++) {
        pane.scrollBy({ top: 2, behavior: "instant" });
        await frame(); await frame();
      }
      const within = { labels, numbers, scrollEvents, shown: chip.dataset.page };
      labels = numbers = 0;
      scrollInside(sheets[1]!);
      await frame(); await frame();
      return { within, crossed: { labels, numbers, shown: chip.dataset.page, text: label.textContent } };
    } finally {
      observer.disconnect(); pane.removeEventListener("scroll", countScroll);
    }
  });
  if (process.env.MDVIEWER_SCROLL_RECEIPT) console.log(JSON.stringify(result));
  expect(result.within.scrollEvents).toBeGreaterThanOrEqual(12);
  expect(result.within).toMatchObject({ labels: 0, numbers: 0, shown: "1" });
  expect(result.crossed).toEqual({ labels: 1, numbers: 1, shown: "2", text: `Page 2 / ${total}` });

  // New document while still on page 1: the total must change even when its numerator does not.
  await page.locator("#canvas").evaluate(el => el.scrollTo({ top: 0, behavior: "instant" }));
  await expect(page.locator("#page-chip")).toHaveText(`Page 1 / ${total}`);
  await loadMarkdownIntoApp(page, "# A short replacement", "short.md");
  await expect(page.locator("#page-chip")).toHaveText("Page 1 / 1");
  await expect(page.locator("#page-chip")).toHaveAttribute("data-page", "1");
});
