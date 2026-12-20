import { installFakeHost } from "./fakeHost";
import { test, expect, documentTabs } from "./helpers";

/**
 * Crash recovery (#197, R3) through the real shell against the in-memory host: the one-time notice
 * with the owner-approved wording, the More-menu switch, and a coalesced write of the unsaved text.
 * The folder, its bounds and deletion are proven by the Rust tests in `commands/recovery.rs`.
 */
const SENTENCE = "MDviewer will save copies of your unsaved edits to this Windows account so you can get them back after a crash. "
  + "Anyone or anything that can read this account's files, including administrators and backup tools, could read them. Nothing is sent anywhere.";
const published = (page: import("@playwright/test").Page) =>
  page.evaluate(() => window.__fake.recovery.published?.documents.map(doc => doc.text) ?? null);

test("the first unsaved edit shows the one-time notice; OK keeps recovery on and the edit is copied", async ({ page }) => {
  await installFakeHost(page, { recovery: {} });
  await page.goto("/desktop.html");
  await page.getByRole("button", { name: "New document", exact: true }).click();
  const editor = page.locator("#reader-edit #editor-input");
  await expect(editor).toBeFocused({ timeout: 30_000 });
  await page.keyboard.type("# Draft\n\nNot saved yet: caf\u00e9.");
  await expect(documentTabs(page)).toHaveText(["Untitled.md, unsaved changes"]);
  const notice = page.locator(".recovery-notice");
  await expect(notice).toBeVisible();
  await expect(notice.locator(".recovery-notice-text")).toHaveText(SENTENCE);
  // Non-modal: typing goes on while the notice is shown.
  await expect(editor).toBeFocused();
  await notice.getByRole("button", { name: "OK", exact: true }).click();
  await expect(notice).toBeHidden();
  expect(await page.evaluate(() => window.__fake.recovery.noticeSeen)).toBe(true);
  await expect.poll(() => published(page), { timeout: 10_000 }).toEqual(["# Draft\n\nNot saved yet: caf\u00e9."]);
  // The switch is on in More, and turning it off deletes the copies.
  await page.getByRole("button", { name: "More", exact: true }).click();
  const item = page.getByRole("menuitemcheckbox", { name: "Keep recovery copies of unsaved edits" });
  await expect(item).toHaveAttribute("aria-checked", "true");
  await item.click();
  await expect.poll(() => page.evaluate(() => window.__fake.recovery.enabled)).toBe(false);
  expect(await published(page)).toBeNull();
  await expect(page.locator("#reader-notice")).toContainText("Recovery copies are off. None are kept.");
  // Nothing more is written while off.
  await editor.focus();
  await page.keyboard.type(" More.");
  await page.waitForTimeout(2_500);
  expect(await published(page)).toBeNull();
});

test("Turn off on the notice turns recovery off before anything is kept", async ({ page }) => {
  await installFakeHost(page, { recovery: {} });
  await page.goto("/desktop.html");
  await page.getByRole("button", { name: "New document", exact: true }).click();
  await expect(page.locator("#reader-edit #editor-input")).toBeFocused({ timeout: 30_000 });
  await page.keyboard.type("x");
  const notice = page.locator(".recovery-notice");
  await notice.getByRole("button", { name: "Turn off", exact: true }).click();
  await expect(notice).toBeHidden();
  await expect.poll(() => page.evaluate(() => window.__fake.recovery.enabled)).toBe(false);
  expect(await page.evaluate(() => window.__fake.recovery.noticeSeen)).toBe(true);
  await page.waitForTimeout(2_000);
  expect(await published(page)).toBeNull();
});

test("an answered notice is not shown again", async ({ page }) => {
  await installFakeHost(page, { recovery: { noticeSeen: true } });
  await page.goto("/desktop.html");
  await page.getByRole("button", { name: "New document", exact: true }).click();
  await expect(page.locator("#reader-edit #editor-input")).toBeFocused({ timeout: 30_000 });
  await page.keyboard.type("y");
  await expect.poll(() => published(page), { timeout: 10_000 }).toEqual(["y"]);
  await expect(page.locator(".recovery-notice")).toBeHidden();
});
