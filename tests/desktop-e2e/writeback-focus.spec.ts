import type { Page } from "@playwright/test";
import { installFakeHost, fakeEntry } from "./fakeHost";
import { test, expect, readyReader } from "./helpers";

const paragraphs = (from: number, to: number): string[] =>
  Array.from({ length: to - from + 1 }, (_, index) => `Paragraph ${from + index}.\n`);
const DOC = [
  "# Board",
  "",
  "- [ ] Review the notes",
  "",
  ...paragraphs(1, 60),
  "- [ ] Ship the release",
  "",
  ...paragraphs(61, 140),
].join("\n");

async function openBoundBoard(page: Page): Promise<void> {
  await installFakeHost(page, {
    recent: [fakeEntry("r1", "board.md", "C:\\work\\board")],
    texts: { r1: ["board.md", DOC] },
  });
  await page.goto("/desktop.html");
  await page.getByRole("button", { name: "Library and outline" }).click();
  const panel = page.locator("#shell-panel");
  await panel.getByRole("tab", { name: "Library" }).click();
  await panel.getByRole("button", { name: /^board\.md/ }).click();
  await readyReader(page, "Board");
}

test("Undo in the write-back notice keeps focus and keyboard scrolling in the reader", async ({ page }) => {
  await openBoundBoard(page);
  const doc = page.locator("#reader-document");
  const scroll = page.locator("#reader-scroll");
  await doc.getByRole("checkbox", { name: "Ship the release (To do)" }).click();
  const done = doc.getByRole("checkbox", { name: "Ship the release (Done)" });
  await expect(done).toHaveAttribute("aria-checked", "true");
  await expect(done).toBeFocused();
  const notice = page.locator(".am-notice");
  await expect(notice).toBeVisible();
  await expect(notice).toContainText("Marked done");

  const before = await scroll.evaluate(node => node.scrollTop);
  expect(before).toBeGreaterThan(0);
  await notice.getByRole("button", { name: "Undo" }).click();
  await expect(notice).toBeHidden();
  const reverted = doc.getByRole("checkbox", { name: "Ship the release (To do)" });
  await expect(reverted).toHaveAttribute("aria-checked", "false");
  await expect(reverted).toBeFocused();
  expect(await page.evaluate(() => document.activeElement === document.body)).toBe(false);
  expect(Math.abs(await scroll.evaluate(node => node.scrollTop) - before)).toBeLessThanOrEqual(2);

  // PageDown scrolls the reader and Ctrl+Home returns to the top.
  await page.keyboard.press("PageDown");
  await expect.poll(() => scroll.evaluate(node => node.scrollTop)).toBeGreaterThan(before);
  await page.keyboard.press("Control+Home");
  await expect.poll(() => scroll.evaluate(node => node.scrollTop)).toBe(0);
});

test("dismissing the write-back notice with × returns focus to the changed control", async ({ page }) => {
  await openBoundBoard(page);
  const doc = page.locator("#reader-document");
  const box = doc.getByRole("checkbox", { name: "Review the notes (To do)" });
  await box.click();
  const done = doc.getByRole("checkbox", { name: "Review the notes (Done)" });
  await expect(done).toHaveAttribute("aria-checked", "true");
  await expect(done).toBeFocused();
  const notice = page.locator(".am-notice");
  await notice.getByRole("button", { name: "Dismiss" }).click();
  await expect(notice).toBeHidden();
  await expect(done).toBeFocused();
  expect(await page.evaluate(() => document.activeElement === document.body)).toBe(false);
});
