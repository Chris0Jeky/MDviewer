import { installFakeHost } from "./fakeHost";
import { test, expect } from "./helpers";

/**
 * Crash recovery (#197, R3) against the faked Windows host: the one-time notice, the switch in
 * the More menu and the palette, and that a copy is kept only while the setting is on. The
 * store, its lock and the deletion checks are proven by the Rust tests (commands/recovery.rs).
 */
const SENTENCE = "MDviewer will save copies of your unsaved edits to this Windows account so you can get them back after a crash. "
  + "Anyone or anything that can read this account's files, including administrators and backup tools, could read them. "
  + "Nothing is sent anywhere.";
const edit = (page: import("@playwright/test").Page) => page.locator("#reader-edit #editor-input");
const kept = (page: import("@playwright/test").Page) =>
  page.evaluate(() => Object.values(window.__fake.recovery.published ?? {}).map(([, text]) => text));

test("the first unsaved edit shows the one-time notice without taking focus, and a copy is kept", async ({ page }) => {
  await installFakeHost(page, { recovery: { noticeSeen: false } });
  await page.goto("/desktop.html");
  await expect(page.locator("html")).toHaveAttribute("data-recovery", "ready");
  const notice = page.getByRole("region", { name: "Recovery copies are on" });
  await expect(notice).toBeHidden();
  await page.keyboard.press("Control+n");
  await expect(edit(page)).toBeFocused();
  await page.keyboard.insertText("# Draft\n\nUnsaved words.\n");
  await expect(notice).toBeVisible();
  await expect(notice).toContainText(SENTENCE);
  await expect(page.locator("#recovery-announce")).toContainText(SENTENCE);
  // Non-modal: typing goes on in the editor.
  await expect(edit(page)).toBeFocused();
  await page.keyboard.insertText("More.");
  await expect.poll(() => kept(page), { timeout: 10_000 }).toEqual(["# Draft\n\nUnsaved words.\nMore."]);
  await notice.getByRole("button", { name: "OK" }).click();
  await expect(notice).toBeHidden();
  await expect(page.locator("#recovery-announce")).toHaveText("");
  expect(await page.evaluate(() => window.__fake.recovery.noticeSeen)).toBe(true);
});

test("Turn off in the notice deletes every copy and keeps nothing more", async ({ page }) => {
  await installFakeHost(page, { recovery: { noticeSeen: false } });
  await page.goto("/desktop.html");
  await expect(page.locator("html")).toHaveAttribute("data-recovery", "ready");
  await page.keyboard.press("Control+n");
  await expect(edit(page)).toBeFocused();
  await page.keyboard.insertText("first");
  await expect.poll(() => kept(page), { timeout: 10_000 }).toEqual(["first"]);
  await page.getByRole("region", { name: "Recovery copies are on" }).getByRole("button", { name: "Turn off" }).click();
  await expect(page.locator("#reader-notice")).toHaveText("Recovery copies are off. Every copy was deleted.");
  expect(await page.evaluate(() => window.__fake.recovery.published)).toBeNull();
  await edit(page).focus();
  await page.keyboard.insertText(" second");
  await page.waitForTimeout(2_500);
  expect(await page.evaluate(() => window.__fake.recovery.published)).toBeNull();
});

test("the More menu switch shows the setting and turns recovery back on", async ({ page }) => {
  await installFakeHost(page, { recovery: { enabled: false } });
  await page.goto("/desktop.html");
  await expect(page.locator("html")).toHaveAttribute("data-recovery", "ready");
  await page.keyboard.press("Control+n");
  await expect(edit(page)).toBeFocused();
  await page.keyboard.insertText("typed while off");
  await expect(page.locator("#shell-tabs [role=tab]")).toHaveText(["Untitled.md, unsaved changes"]);
  await page.waitForTimeout(2_500);
  expect(await page.evaluate(() => window.__fake.recovery.published)).toBeNull();
  // No recovery call but reading the setting (and finishing any earlier turn-off) while off.
  expect(await page.evaluate(() => window.__fake.calls.map(([cmd]) => cmd).filter(cmd => cmd.startsWith("recovery_"))))
    .toEqual(["recovery_setting", "recovery_start"]);

  await page.getByRole("button", { name: "More" }).click();
  const item = page.getByRole("menuitemcheckbox", { name: "Keep recovery copies of unsaved edits" });
  await expect(item).toHaveAttribute("aria-checked", "false");
  await item.click();
  await expect(page.locator("#reader-notice")).toContainText(SENTENCE);
  await expect.poll(() => kept(page), { timeout: 10_000 }).toEqual(["typed while off"]);
  await page.getByRole("button", { name: "More" }).click();
  await expect(item).toHaveAttribute("aria-checked", "true");
  await page.keyboard.press("Escape");

  // The same switch is in the palette.
  await page.keyboard.press("Control+k");
  await page.keyboard.insertText("recovery copies of");
  await expect(page.getByRole("option", { name: /Keep recovery copies of unsaved edits/ })).toBeVisible();
});
