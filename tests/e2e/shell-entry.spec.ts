import { test, expect } from "@playwright/test";
import { installPickers, readFile, writeFile } from "../desktop-e2e/helpers";
import { loadMarkdownIntoApp, waitForPagination } from "../helpers/pagedDom";

/**
 * The companion shell as a second entry of the web build (web parity W2a): `/desktop.html`
 * boots on the browser host and saves the user's file in place, while `/` stays the existing
 * app until the default flip (W2b). The full shell suite runs on the browser host in
 * `playwright.webhost.config.ts` (project `webhost-desktop`).
 */
test("the web build serves the shell on the browser host beside the existing app", async ({ page }) => {
  await installPickers(page); // OS pickers cannot be driven headless: hand the app OPFS handles
  await page.goto("/desktop.html");
  await expect(page.locator("html")).toHaveAttribute("data-shell", "ready");
  await writeFile(page, "notes.md", Buffer.from("# Notes\r\n\r\nFirst.\r\n"));
  await page.evaluate(() => { window.__pick = ["notes.md"]; });
  // Retry like chooseWithShortcut (#303): a lost key press must not hang the test.
  await expect(async () => {
    await page.keyboard.press("Control+O");
    await page.waitForFunction(() => window.__pick.length === 0, undefined, { timeout: 5_000 });
  }).toPass({ timeout: 45_000 });
  await expect(page.locator("#reader-document h1")).toHaveText("Notes");
  await expect(page.locator("#reader-save-state")).toHaveText("Saved");
  await page.keyboard.press("Control+e");
  await expect(page.locator("#reader-edit #editor-input")).toBeFocused();
  await page.keyboard.press("Control+End");
  await page.keyboard.insertText("Second.");
  await page.keyboard.press("Control+s");
  await expect(page.locator("#reader-save-state")).toHaveText("Saved");
  expect((await readFile(page, "notes.md")).toString()).toBe("# Notes\r\n\r\nFirst.\r\nSecond.");

  await page.goto("/");
  await expect(page.locator("#app")).toBeVisible();
  await expect(page.locator("#reader-shell")).toHaveCount(0);
});

test("the empty writing page points someone who only wants to read at the reader", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 760 });
  await page.goto("/");
  const link = page.locator("#empty-state").getByRole("link", { name: "Open the reader" });
  await expect(link).toBeInViewport({ ratio: 1 });
  await expect(page.locator("#zoom-control")).toBeHidden(); // it covered the card's buttons on a phone
  await link.click();
  await expect(page.locator("html")).toHaveAttribute("data-shell", "ready");
  await expect(page.getByRole("button", { name: "Open…" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Open a folder…" })).toBeVisible();
});

test("the writing page is titled with the open document, and prints under its name alone", async ({ page }) => {
  await page.goto("/");
  const own = await page.title();
  await page.evaluate(() => {
    window.addEventListener("beforeprint", () => { document.documentElement.dataset.printedAs = document.title; });
    window.print = () => { window.dispatchEvent(new Event("beforeprint")); window.dispatchEvent(new Event("afterprint")); };
  });
  await loadMarkdownIntoApp(page, "# Report\n\nText.\n", "report.md");
  await waitForPagination(page);
  await expect(page).toHaveTitle("report.md — MDviewer");
  await page.evaluate(() => window.__mdviewer!.exportPrint());
  await expect(page.locator("html")).toHaveAttribute("data-printed-as", "report");
  await expect(page).toHaveTitle("report.md — MDviewer");
  expect(own).toBe("MDviewer — Markdown to PDF");
});
