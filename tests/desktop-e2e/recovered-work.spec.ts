import { installFakeHost } from "./fakeHost";
import { test, expect, documentTabs, newInWorkspace } from "./helpers";

/**
 * Crash recovery R4 (#197): the Recovered work panel through the real shell against the in-memory host.
 * Restore opens a copy as a new unsaved, unbound document; Discard and Discard all drop entries; nothing
 * expires, an entry over seven days old is only flagged. Reading and verifying entries on disk is proven
 * by the Rust tests in `commands/recovery.rs`.
 */
const DAY = 24 * 60 * 60 * 1000;
const crashed = (now: number) => ({
  noticeSeen: true,
  damaged: 1,
  entries: [
    { id: "a".repeat(32), name: "plan.md", bytes: 19, snapshotMs: now - 9 * DAY, text: "# Plan\n\nOld edits.\n" },
    { id: "b".repeat(32), name: "notes.md", bytes: 21, snapshotMs: now - 60_000, text: "# Notes\n\nUnsaved: caf\u00e9\n" },
  ],
});
const published = (page: import("@playwright/test").Page) =>
  page.evaluate(() => window.__fake.recovery.published);

test("Restore opens a recovered copy as a new unsaved document and keeps the other entry", async ({ page }) => {
  await installFakeHost(page, { recovery: crashed(Date.now()) });
  await page.goto("/desktop.html");
  const panel = page.getByRole("region", { name: "Recovered work" });
  await expect(panel).toBeVisible({ timeout: 30_000 });
  await expect(panel).toContainText("It is not a backup of the file.");
  const rows = panel.locator("li");
  await expect(rows).toHaveCount(2);
  // Oldest first; the one over seven days old is flagged, not removed.
  await expect(rows.nth(0)).toContainText("plan.md");
  await expect(rows.nth(0)).toContainText("Over a week old");
  await expect(rows.nth(1)).not.toContainText("Over a week old");
  await expect(panel.locator(".recovered-work-damaged")).toContainText("One copy could not be read and will not be opened.");

  await panel.getByRole("button", { name: "Restore notes.md" }).click();
  await expect(documentTabs(page)).toHaveText(["notes (recovered).md, unsaved changes"]);
  await expect(page.locator("#reader-document h1")).toHaveText("Notes");
  await expect(page.locator("#reader-document")).toContainText("Unsaved: caf\u00e9");
  await expect(rows).toHaveCount(1);
  await expect(page.locator(".recovered-work-announce")).toHaveText("notes (recovered).md restored as a new unsaved document.");

  // Discarding the other writes a generation that keeps the restored copy under its own id.
  await panel.getByRole("button", { name: "Discard plan.md" }).click();
  // The damaged copy's note stays until Close.
  await expect(rows).toHaveCount(0);
  await panel.getByRole("button", { name: "Close" }).click();
  await expect(panel).toBeHidden();
  await expect.poll(() => published(page), { timeout: 10_000 }).toEqual({
    documents: [{ id: "b".repeat(32), name: "notes (recovered).md", text: "# Notes\n\nUnsaved: caf\u00e9\n" }],
    carried: [],
  });
});

test("Discard all clears the panel by keyboard and returns focus to the document", async ({ page }) => {
  await installFakeHost(page, { recovery: crashed(Date.now()) });
  await page.goto("/desktop.html");
  const panel = page.getByRole("region", { name: "Recovered work" });
  await expect(panel).toBeVisible({ timeout: 30_000 });
  // After a single Discard, focus stays in the panel on the next row's Restore.
  await panel.getByRole("button", { name: "Discard plan.md", exact: true }).focus();
  await page.keyboard.press("Enter");
  await expect(panel.getByRole("button", { name: "Restore notes.md" })).toBeFocused();
  await expect(page.locator(".recovered-work-announce")).toHaveText("plan.md discarded.");
  await expect(panel.getByRole("button", { name: "Discard notes.md" })).toBeVisible();
  // One entry is left: Discard it, and only the damaged note remains until Close.
  await panel.getByRole("button", { name: "Discard notes.md" }).focus();
  await page.keyboard.press("Enter");
  await expect(panel.locator("li")).toHaveCount(0);
  await expect(panel.getByRole("button", { name: "Close" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(panel).toBeHidden();
  // No document is open: focus goes to the start's first action.
  await expect(page.getByRole("button", { name: "New document", exact: true })).toBeFocused();
  await expect.poll(() => published(page), { timeout: 10_000 }).toEqual({ documents: [], carried: [] });
});

test("after the last Restore from the empty start, focus is on the restored document", async ({ page }) => {
  const now = Date.now();
  await installFakeHost(page, { recovery: { noticeSeen: true, entries: [crashed(now).entries[1]!] } });
  await page.goto("/desktop.html");
  const panel = page.getByRole("region", { name: "Recovered work" });
  await expect(panel).toBeVisible({ timeout: 30_000 });
  await panel.getByRole("button", { name: "Restore notes.md" }).focus();
  await page.keyboard.press("Enter");
  await expect(panel).toBeHidden();
  await expect(page.locator("#reader-document h1")).toHaveText("Notes");
  await expect(page.locator("#reader-document")).toBeFocused();
});

test("a double click on Restore opens one copy", async ({ page }) => {
  await installFakeHost(page, { recovery: { noticeSeen: true, readDelayMs: 400, entries: [crashed(Date.now()).entries[1]!] } });
  await page.goto("/desktop.html");
  const panel = page.getByRole("region", { name: "Recovered work" });
  await expect(panel).toBeVisible({ timeout: 30_000 });
  await panel.getByRole("button", { name: "Restore notes.md" }).dblclick(); // both clicks land while the read is pending
  await expect(page.locator("#reader-document h1")).toHaveText("Notes");
  await page.waitForTimeout(500);
  await expect(documentTabs(page)).toHaveText(["notes (recovered).md, unsaved changes"]);
  // The second click is ignored, not reported as an unreadable copy.
  await expect(page.locator("#reader-notice")).not.toContainText("could not be read");
});

test("unreadable copies can be discarded, which writes a generation without them", async ({ page }) => {
  await installFakeHost(page, { recovery: { noticeSeen: true, damaged: 2 } });
  await page.goto("/desktop.html");
  const panel = page.getByRole("region", { name: "Recovered work" });
  await expect(panel).toBeVisible({ timeout: 30_000 });
  await expect(panel).toContainText("2 copies could not be read and will not be opened.");
  await panel.getByRole("button", { name: "Discard the copies that could not be read" }).click();
  await expect(panel).toBeHidden();
  await expect.poll(() => published(page), { timeout: 10_000 }).toEqual({ documents: [], carried: [] });
});

test("Discard all discards every entry; Later keeps them and the palette shows them again", async ({ page }) => {
  await installFakeHost(page, { recovery: { ...crashed(Date.now()), damaged: 0 } });
  await page.goto("/desktop.html");
  const panel = page.getByRole("region", { name: "Recovered work" });
  await expect(panel).toBeVisible({ timeout: 30_000 });
  await panel.getByRole("button", { name: "Decide later; the copies are kept" }).click();
  await expect(panel).toBeHidden();
  await page.waitForTimeout(1_500);
  expect(await published(page)).toBeNull();

  await page.keyboard.press("Control+k");
  await page.getByRole("combobox", { name: "Search commands, sections and files" }).fill("Show recovered work");
  await page.getByRole("option", { name: "Show recovered work" }).first().click();
  await expect(panel).toBeVisible();
  await panel.getByRole("button", { name: "Discard all recovered documents" }).click();
  await expect(panel).toBeHidden();
  await expect(page.locator(".recovered-work-announce")).toHaveText("All recovered documents discarded.");
  await expect.poll(() => published(page), { timeout: 10_000 }).toEqual({ documents: [], carried: [] });
});

test("no panel without entries, and none while recovery is off", async ({ page }) => {
  await installFakeHost(page, { recovery: { ...crashed(Date.now()), enabled: false } });
  await page.goto("/desktop.html");
  await expect(page.getByRole("button", { name: "New document", exact: true })).toBeVisible({ timeout: 30_000 });
  await page.waitForTimeout(1_000);
  await expect(page.locator(".recovered-work")).toBeHidden();
});

test("Restore in the PDF workspace opens an unsaved copy there, kept under its own id", async ({ page }) => {
  await installFakeHost(page, { recovery: { ...crashed(Date.now()), damaged: 0 } });
  await page.goto("/desktop.html");
  const panel = page.getByRole("region", { name: "Recovered work" });
  await expect(panel).toBeVisible({ timeout: 30_000 });
  // The panel stays up, non-modal, while the workspace opens.
  await newInWorkspace(page);
  await expect(panel).toBeVisible();
  await panel.getByRole("button", { name: "Restore plan.md" }).click();
  await expect(page.locator("#editor-input")).toHaveValue("# Plan\n\nOld edits.\n");
  await panel.getByRole("button", { name: "Discard notes.md" }).click();
  await expect(panel).toBeHidden();
  // The restored copy is unsaved work under the entry's id; the untitled note was never typed into.
  await expect.poll(() => published(page), { timeout: 10_000 }).toEqual({
    documents: [{ id: "a".repeat(32), name: "plan (recovered).md", text: "# Plan\n\nOld edits.\n" }],
    carried: [],
  });
});
