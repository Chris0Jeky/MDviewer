import { test, expect, type Page } from "@playwright/test";
import { waitForPagination } from "../helpers/pagedDom";

// #421: the empty state's wording and actions follow the view mode. Preview hides the
// source pane, so it must not tell the reader to type there; it offers Start writing.

const empty = (page: Page) => page.locator("#empty-state");
const view = (page: Page, name: "Split" | "Preview") =>
  page.getByRole("button", { name, exact: true }).click();

async function closeSample(page: Page): Promise<void> {
  await empty(page).getByRole("button", { name: "Try a sample document" }).click();
  expect(await waitForPagination(page)).toBeGreaterThan(0);
  await page.getByRole("button", { name: "Close Sample.md", exact: true }).click();
  await expect(empty(page)).toBeVisible();
}

async function expectSplitCopy(page: Page): Promise<void> {
  await expect(empty(page).locator(".empty-title")).toHaveText("Drop a Markdown file, or start typing");
  await expect(empty(page)).toContainText("Write in the source pane");
  await expect(empty(page).getByRole("button", { name: "Start writing" })).toHaveCount(0);
  await expect(empty(page).getByRole("button", { name: "Choose file…" })).toBeVisible();
  await expect(empty(page).getByRole("button", { name: "Try a sample document" })).toBeVisible();
  await expect(page.locator("#editor-input")).toBeVisible();
}

async function expectPreviewCopy(page: Page): Promise<void> {
  await expect(page.locator("#editor-input")).toBeHidden();
  await expect(empty(page).locator(".empty-title")).toHaveText("Drop a Markdown file, or start writing");
  await expect(empty(page)).not.toContainText("source pane");
  await expect(empty(page).getByRole("button", { name: "Choose file…" })).toBeVisible();
  await expect(empty(page).getByRole("button", { name: "Try a sample document" })).toBeVisible();
  await expect(empty(page).getByRole("button", { name: "Start writing" })).toBeVisible();
}

/** Start writing by keyboard: the editor appears focused and a typed heading renders. */
async function startWritingByKeyboard(page: Page): Promise<void> {
  const write = empty(page).getByRole("button", { name: "Start writing" });
  await write.focus();
  await page.keyboard.press("Enter");
  await expect(page.locator("#editor-input")).toBeVisible();
  await expect(page.locator("#editor-input")).toBeFocused();
  await page.keyboard.insertText("# Fresh start\n");
  await expect(page.locator("#paged-output h1")).toHaveText("Fresh start", { timeout: 30_000 });
  await expect(empty(page)).toBeHidden();
}

test.describe("empty state follows the view mode (#421)", () => {
  test("empty Split on a fresh load invites typing in the source pane", async ({ page }) => {
    await page.goto("/");
    await view(page, "Split");
    await expectSplitCopy(page);
  });

  test("empty Split after closing the last document still invites typing", async ({ page }) => {
    await page.goto("/");
    await view(page, "Split");
    await closeSample(page);
    await expectSplitCopy(page);
  });

  test("empty Preview on a fresh load offers Start writing instead of a hidden pane", async ({ page }) => {
    await page.goto("/");
    await view(page, "Preview");
    await expectPreviewCopy(page);
    await startWritingByKeyboard(page);
  });

  test("empty Preview after closing the last document offers Start writing", async ({ page }) => {
    await page.goto("/");
    await closeSample(page);
    await view(page, "Preview");
    await expectPreviewCopy(page);
    await startWritingByKeyboard(page);
  });

  test("the wording switches back when the source pane returns", async ({ page }) => {
    await page.goto("/");
    await view(page, "Preview");
    await expectPreviewCopy(page);
    await view(page, "Split");
    await expectSplitCopy(page);
  });
});
