import { test, expect } from "@playwright/test";
import { loadMarkdownIntoApp, waitForPagination } from "../helpers/pagedDom";

const paragraph = "A sentence that is long enough to fill some of the page. ".repeat(6);
const LONG = `# Answers\n\n<details name="faq">\n<summary>Long answer</summary>\n\n${
  Array.from({ length: 24 }, (_, i) => `Paragraph ${i + 1}. ${paragraph}`).join("\n\n")
}\n\n</details>\n\n<details name="faq">\n<summary>Short answer</summary>\n\nLast words.\n\n</details>\n`;

test("closed sections are shown whole on the pages, over a page break too", async ({ page }) => {
  await page.goto("/");
  await loadMarkdownIntoApp(page, LONG);
  expect(await waitForPagination(page)).toBeGreaterThan(1);

  const pages = page.locator("#paged-output");
  await pages.getByText("Short answer").click(); // a click must not close what would then print closed
  const state = await pages.evaluate((host) => ({
    hidden: [...host.querySelectorAll<HTMLElement>("details p")].filter(p => !p.checkVisibility() || p.getClientRects().length === 0).length,
    text: host.textContent ?? "",
    // On a page where the section continues, the browser would write "Details" above the text.
    gaps: [...host.querySelectorAll<HTMLElement>("details[data-split-from]")].map(section =>
      section.querySelector("p")!.getBoundingClientRect().top - section.getBoundingClientRect().top),
  }));
  expect(state.hidden).toBe(0);
  for (const words of ["Paragraph 1.", "Paragraph 24.", "Last words."]) expect(state.text).toContain(words);
  expect(state.gaps.length).toBeGreaterThan(0);
  for (const gap of state.gaps) expect(gap).toBeLessThan(6);
});
