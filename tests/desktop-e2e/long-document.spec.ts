import type { Page } from "@playwright/test";
import { test, expect, onBrowserHost, openFiles, readyReader } from "./helpers";

const words = "The river stone, the lantern and the harvest ledger stay in the orchard until the copper kettle sings. ";
const chapter = (n: number): string => [`## Chapter ${n}`, words.repeat(6), `### Notes ${n}`, `Marker${n} ${words.repeat(9)}`, words.repeat(4),
  "```js {2}\nconst kettle = 1;\nconst lantern = 2; // marked\nconst ledger = 3; // [!code ++]\n```"].join("\n\n");
const BOOK = `# Handbook\n\n[Go to chapter 20](#chapter-20) and a note[^1].\n\n${Array.from({ length: 24 }, (_, n) => chapter(n + 1)).join("\n\n")}\n\n## Short end\n\nBye. [Up again](#top)\n\n[^1]: A footnote at the very end.\n`;

const scroller = (page: Page) => page.locator("#reader-scroll");
const settledTop = async (page: Page): Promise<number> => {
  // The reader scrolls smoothly to a link's target: wait until it stands still.
  let last = -1;
  await expect.poll(async () => { const now = await scroller(page).evaluate(node => node.scrollTop); const still = now === last; last = now; return still; },
    { intervals: [150] }).toBe(true);
  return last;
};
/** How far the text of `Marker<n>` is below the top of the view. */
const markerAt = (page: Page, n: number) => page.locator("#reader-document p", { hasText: `Marker${n} ` }).first()
  .evaluate(node => node.getBoundingClientRect().top - document.getElementById("reader-scroll")!.getBoundingClientRect().top);
const picture = (page: Page, name: string) => page.screenshot({ path: test.info().outputPath(`${name}.png`) });

async function openBook(page: Page): Promise<void> {
  await openFiles(page, [{ name: "handbook.md", text: BOOK }]);
  await readyReader(page, "Handbook");
  await expect(page.locator("#reader-document")).toHaveAttribute("aria-busy", "false");
}
async function openOutline(page: Page): Promise<void> {
  await page.keyboard.press("Control+B");
  if (onBrowserHost()) await page.locator("#shell-panel").getByRole("tab", { name: "Outline", exact: true }).click();
  await expect(page.locator("#reader-outline")).toBeVisible();
}

test("Back returns to a link inside the document, by the shortcut and by the browser's own Back", async ({ page }) => {
  await openBook(page);
  const link = page.locator("#reader-document").getByRole("link", { name: "Go to chapter 20" });
  await scroller(page).evaluate(node => node.scrollTo({ top: 40, behavior: "instant" }));
  await link.click();
  const chapterTop = await settledTop(page);
  expect(chapterTop).toBeGreaterThan(5000);
  await picture(page, "after-the-link");
  await page.keyboard.press("Alt+ArrowLeft");
  expect(await settledTop(page)).toBe(40);
  await expect(link).toBeFocused();
  await picture(page, "back-at-the-link");
  await page.keyboard.press("Alt+ArrowRight");
  expect(Math.abs(await settledTop(page) - chapterTop)).toBeLessThan(2);
  await page.keyboard.press("Alt+ArrowLeft");
  expect(await settledTop(page)).toBe(40);

  await page.locator("#reader-document .footnote-ref a").first().click();
  expect(await settledTop(page)).toBeGreaterThan(chapterTop);
  await page.goBack(); // a phone's Back, or a mouse button
  expect(await settledTop(page)).toBe(40);
  // The link whose address is already shown, twice, then the browser's Back for each.
  await link.click();
  await settledTop(page);
  await page.keyboard.press("Alt+ArrowLeft");
  await settledTop(page);
  await link.click();
  expect(Math.abs(await settledTop(page) - chapterTop)).toBeLessThan(2);
  await page.goBack();
  expect(await settledTop(page)).toBe(40);
  await page.goBack(); // the first of the two has its own entry too: this does not leave the page
  expect(await settledTop(page)).toBe(40);
  await expect(page).toHaveURL(/desktop\.html/);
});

test("a link to the top goes there, and Back returns", async ({ page }) => {
  await openBook(page);
  await scroller(page).evaluate(node => node.scrollTo({ top: node.scrollHeight, behavior: "instant" }));
  const end = await settledTop(page);
  await page.locator("#reader-document").getByRole("link", { name: "Up again" }).click();
  expect(await settledTop(page)).toBe(0);
  await page.keyboard.press("Alt+ArrowLeft");
  expect(Math.abs(await settledTop(page) - end)).toBeLessThan(2);
});

test("another text size or window width keeps the words that were at the top", async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 800 });
  await openBook(page);
  await page.locator("#reader-document p", { hasText: "Marker15 " }).evaluate(node => node.scrollIntoView({ block: "start", behavior: "instant" }));
  await settledTop(page);
  const near = async () => expect(Math.abs(await markerAt(page, 15))).toBeLessThan(4);
  await near();
  await picture(page, "size-before");
  for (let n = 0; n < 4; n++) await page.keyboard.press("Control+=");
  await settledTop(page);
  await near();
  await picture(page, "size-after");
  await page.setViewportSize({ width: 520, height: 800 });
  await expect.poll(async () => Math.abs(await markerAt(page, 15))).toBeLessThan(4);
  await picture(page, "narrow-after");
  await page.setViewportSize({ width: 1100, height: 800 });
  await expect.poll(async () => Math.abs(await markerAt(page, 15))).toBeLessThan(4);
  await page.locator("#reader-edit-toggle").click(); // the source takes half the width
  await expect(page.locator("#editor-input")).toBeVisible();
  await expect.poll(async () => Math.abs(await markerAt(page, 15))).toBeLessThan(4);
});

test("another text size keeps the line of a long code block, whose Copy button rides along", async ({ page }) => {
  const code = Array.from({ length: 160 }, (_, n) => `const step${n + 1} = ${n + 1};`).join("\n");
  await openFiles(page, [{ name: "code.md", text: `# Code\n\n\`\`\`js\n${code}\n\`\`\`\n\n${words.repeat(40)}` }]);
  await readyReader(page, "Code");
  const line = page.locator("#reader-document .line", { hasText: "const step90 " });
  await line.evaluate(node => node.scrollIntoView({ block: "start", behavior: "instant" }));
  await settledTop(page);
  const at = () => line.evaluate(node => Math.abs(node.getBoundingClientRect().top - document.getElementById("reader-scroll")!.getBoundingClientRect().top));
  expect(await at()).toBeLessThan(4);
  for (let n = 0; n < 4; n++) await page.keyboard.press("Control+=");
  await settledTop(page);
  expect(await at()).toBeLessThan(4);
});

test("the outline marks the section on screen and keeps it in view", async ({ page }) => {
  await openBook(page);
  await openOutline(page);
  const current = page.locator('#reader-outline [aria-current="location"]');
  await expect(current).toHaveText("Handbook");
  await page.mouse.move(800, 400);
  await page.locator("#reader-document").focus();
  await page.locator("#reader-document h3", { hasText: "Notes 18" }).evaluate(node => node.scrollIntoView({ block: "start", behavior: "instant" }));
  await expect(current).toHaveText("Notes 18");
  await expect(current).toBeInViewport({ ratio: 1 });
  await picture(page, "outline-light");
  // The last sections cannot come to the top: the one chosen is marked all the same.
  await page.locator("#reader-outline a", { hasText: "Notes 24" }).click();
  await settledTop(page);
  await expect(current).toHaveText("Notes 24");
  await page.locator("#reader-document").focus();
  await page.keyboard.press("Control+End");
  await page.keyboard.press("End");
  await settledTop(page);
  await expect(current).toHaveText("Short end");
});

test("Ctrl+K finds a section, and Back returns from it", async ({ page }) => {
  await openBook(page);
  await page.keyboard.press("Control+K");
  await page.locator(".shell-palette-input").fill("chapter 17");
  await expect(page.locator('.shell-palette-option[aria-selected="true"]')).toContainText("Chapter 17");
  await picture(page, "palette-section");
  await page.keyboard.press("Enter");
  await expect(page.locator(".shell-palette")).toHaveCount(0);
  expect(await settledTop(page)).toBeGreaterThan(5000);
  await expect(page.getByRole("heading", { name: "Chapter 17", exact: true })).toBeInViewport();
  await page.keyboard.press("Alt+ArrowLeft");
  expect(await settledTop(page)).toBe(0);
});

test("a heading is read as its title alone, and marked code lines show on the dark theme", async ({ page }) => {
  await openBook(page);
  const heading = page.getByRole("heading", { name: "Chapter 1", exact: true });
  await expect(heading).toHaveCount(1);
  await expect(heading.getByRole("button")).toHaveCount(2); // still there, by their own names
  await page.evaluate(() => document.documentElement.setAttribute("data-app-theme", "dark"));
  const block = page.locator("#reader-document pre.shiki").first();
  await expect(block.locator(".line.highlighted")).toHaveCount(1);
  await block.scrollIntoViewIfNeeded();
  const backgrounds = await block.evaluate(node => [".line:not(.highlighted, .diff)", ".line.highlighted", ".line.diff.add"]
    .map(name => getComputedStyle(node.querySelector(name)!).backgroundColor));
  expect(new Set(backgrounds).size).toBe(3);
  expect(backgrounds[1]).toBe("rgba(110, 160, 255, 0.12)"); // the tint made for dark blocks
  await picture(page, "marked-lines-dark");
});
