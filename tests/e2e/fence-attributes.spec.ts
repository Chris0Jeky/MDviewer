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

test("the name of a code block stands above it once, also where the block runs on over a page", async ({ page }) => {
  await page.goto("/");
  const lines = Array.from({ length: 90 }, (_, i) => `line ${i}`).join("\n");
  await loadMarkdownIntoApp(page, `# Code\n\n\`\`\`text title="${"a/long/folder/".repeat(12)}notes.txt"\n${lines}\n\`\`\`\n`, "code.md");
  expect(await waitForPagination(page)).toBeGreaterThan(1);
  const parts = await page.locator("#paged-output pre").evaluateAll((blocks) => blocks.map((pre) => {
    const title = getComputedStyle(pre, "::before");
    return { shown: title.content !== "none", lines: title.content === "none" ? 0 : Math.round(parseFloat(title.height) / parseFloat(title.lineHeight)), wide: pre.scrollWidth > pre.clientWidth };
  }));
  expect(parts.length).toBeGreaterThan(1);
  expect(parts[0]).toEqual({ shown: true, lines: expect.any(Number), wide: false });
  expect(parts[0]!.lines).toBeGreaterThan(1);
  expect(parts.slice(1)).toEqual(parts.slice(1).map(() => ({ shown: false, lines: 0, wide: false })));
});
