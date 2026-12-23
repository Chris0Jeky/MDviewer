import { test, expect } from "@playwright/test";
import { loadMarkdownIntoApp, waitForPagination } from "../helpers/pagedDom";

// markdown-it-attrs can write a fence's attributes onto its <pre>, ahead of the highlighter's own. The
// parser keeps the first `class`, so the block then loses its colours, padding and border. It only does
// so when it shares our copy of markdown-it, which the production bundle does: hence a browser test.
test("a code block with its own class keeps the highlighter's look", async ({ page }) => {
  await page.goto("/");
  await loadMarkdownIntoApp(page, "# Code\n\n```python\nprint(1)\n```\n\n```python {.numberLines}\nprint(2)\n```\n", "code.md");
  expect(await waitForPagination(page)).toBeGreaterThan(0);
  const blocks = page.locator("#paged-output pre");
  await expect(blocks).toHaveCount(2);
  const look = (index: number) => blocks.nth(index).evaluate((pre) => {
    const style = getComputedStyle(pre);
    return { shiki: pre.classList.contains("shiki"), padding: style.padding, border: style.border, size: style.fontSize };
  });
  expect(await look(0)).toMatchObject({ shiki: true });
  expect(await look(1)).toEqual(await look(0));
});
