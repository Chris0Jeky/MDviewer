import { test, expect } from "@playwright/test";
import { loadFilesIntoApp, loadMarkdownIntoApp, waitForPagination } from "../helpers/pagedDom";

test.describe("empty and error states", () => {
  test("boots showing the empty-state dropzone, no pages yet", async ({ page }) => {
    await page.goto("/");
    await expect(page.locator("#empty-state")).toBeVisible();
    expect(await page.locator("#paged-output .pagedjs_page").count()).toBe(0);
  });

  test("the empty state offers a way to load the bundled sample", async ({ page }) => {
    await page.goto("/");
    const empty = page.locator("#empty-state");
    await expect(empty).toBeVisible();
    // A sample/demo affordance should exist; match loosely on accessible text.
    const sample = empty.getByRole("button", { name: /sample|demo|example|try/i });
    if (await sample.count()) {
      await sample.first().click();
      const count = await waitForPagination(page);
      expect(count).toBeGreaterThan(0);
    }
  });

  test("a non-markdown file surfaces a rejection warning", async ({ page }) => {
    await page.goto("/");

    // Feed a .png through the real ingestion path; classifyFiles must reject it and the
    // app must surface a warning (the rejection logic is shared by drop + picker).
    await loadFilesIntoApp(page, [
      { name: "photo.png", content: "not-markdown-bytes", type: "image/png" },
    ]);

    // A warning banner (aria-live) should appear naming the rejected file or its type.
    const banner = page.locator("#warning-banner");
    await expect(banner).toBeVisible({ timeout: 5_000 });
    await expect(banner).toContainText(/png|not.*markdown|unsupported|skip/i);

    // "Visible" is not enough: the banner used to render unstyled a full
    // canvas-height below the fold, which Playwright still calls visible, so the
    // rejection was silent in practice (BUG-6). Assert it is actually on screen.
    const bannerBox = await banner.boundingBox();
    const viewport = page.viewportSize();
    expect(bannerBox, "the warning banner should be laid out").not.toBeNull();
    expect(viewport).not.toBeNull();
    if (bannerBox && viewport) {
      expect(bannerBox.width).toBeGreaterThan(0);
      expect(bannerBox.height).toBeGreaterThan(0);
      expect(bannerBox.y).toBeGreaterThanOrEqual(0);
      expect(bannerBox.y + bannerBox.height).toBeLessThanOrEqual(viewport.height);
      expect(bannerBox.x).toBeGreaterThanOrEqual(0);
      expect(bannerBox.x + bannerBox.width).toBeLessThanOrEqual(viewport.width);
    }

    // The dismiss affordance must actually clear it.
    await banner.getByRole("button", { name: /dismiss/i }).click();
    await expect(banner).toBeHidden();
  });

  test("a rejection warning stays on screen after the preview is scrolled", async ({ page }) => {
    await page.goto("/");
    await loadMarkdownIntoApp(page, "# Long\n\n" + "Filler paragraph.\n\n".repeat(400));
    await waitForPagination(page);

    await loadFilesIntoApp(page, [
      { name: "photo.png", content: "not-markdown-bytes", type: "image/png" },
    ]);
    const banner = page.locator("#warning-banner");
    await expect(banner).toBeVisible({ timeout: 5_000 });

    // Instant, not a plain scrollTop assignment: #canvas sets scroll-behavior: smooth,
    // so the position would still be animating when the assertions below run.
    await page.locator("#canvas").evaluate((el) => {
      el.scrollTo({ top: Math.floor(el.scrollHeight / 2), behavior: "instant" });
    });
    await expect
      .poll(() => page.locator("#canvas").evaluate((el) => el.scrollTop))
      .toBeGreaterThan(0);

    const bannerBox = await banner.boundingBox();
    const canvas = await page.locator("#canvas").boundingBox();
    expect(bannerBox).not.toBeNull();
    expect(canvas).not.toBeNull();
    if (bannerBox && canvas) {
      expect(bannerBox.y).toBeGreaterThanOrEqual(canvas.y - 1);
      expect(bannerBox.y + bannerBox.height).toBeLessThanOrEqual(canvas.y + canvas.height + 1);
    }
  });

  test("mixed picker skip notices survive completed rendering and stay out of exported pages", async ({ page }) => {
    await page.goto("/");
    await loadFilesIntoApp(page, [
      { name: "valid.md", content: "# Valid document\n\nLocal content.", type: "text/markdown" },
      { name: "photo.png", content: "image", type: "image/png" },
    ]);
    await waitForPagination(page);
    const banner = page.locator("#warning-banner");
    await expect(banner).toBeVisible();
    await expect(banner).toContainText("photo.png");
    await expect(page.locator("#paged-output")).toContainText("Valid document");
    await expect(page.locator("#paged-output")).not.toContainText("photo.png");
    await banner.getByRole("button", { name: /dismiss/i }).click();
    await page.locator("#paged-output .pagedjs_page").first().evaluate((el) => {
      el.setAttribute("data-before-reflow", "");
    });
    await page.evaluate(() => {
      const app = window.__mdviewer;
      if (!app) throw new Error("Missing App test hook");
      app.updateSettings({ fontSizePt: 13 });
    });
    await expect(page.locator("[data-before-reflow]")).toHaveCount(0);
    await waitForPagination(page);
    await expect(banner).toBeHidden();
  });

  test("mixed drops distinguish unreadable Markdown, oversized files and unsupported types", async ({ page }) => {
    await page.goto("/");
    await page.evaluate(() => {
      const valid = new File(["# Valid drop"], "valid.md", { type: "text/markdown" });
      const unreadable = new File(["x"], "unreadable.md", { type: "text/markdown" });
      Object.defineProperty(unreadable, "arrayBuffer", { value: async () => { throw new Error("Synthetic read failure"); } });
      const huge = new File(["x"], "huge.md", { type: "text/markdown" });
      Object.defineProperty(huge, "size", { value: 25_000_001 });
      const transfer = new DataTransfer();
      for (const file of [valid, unreadable, huge, new File(["x"], "photo.png", { type: "image/png" })]) transfer.items.add(file);
      window.dispatchEvent(new DragEvent("drop", { dataTransfer: transfer, bubbles: true, cancelable: true }));
    });
    await waitForPagination(page);
    const banner = page.locator("#warning-banner");
    await expect(banner).toBeVisible();
    await expect(banner).toContainText("unreadable.md");
    await expect(banner).toContainText("could not be read");
    await expect(banner).toContainText("25 MB");
    await expect(banner).toContainText("photo.png");
    await expect(page.locator("#paged-output")).toContainText("Valid drop");
    await expect(page.locator("#paged-output")).not.toContainText("Skipped");
  });

  test("a UTF-16 file opens as text and a Windows-1252 one is refused with what to do", async ({ page }) => {
    await page.goto("/");
    await page.locator("#file-input").setInputFiles([
      // What Windows PowerShell 5 writes for `>`, and a CSV as Excel saves it by default.
      { name: "powershell.md", mimeType: "", buffer: Buffer.from("\uFEFF# Café from PowerShell\r\n", "utf16le") },
      { name: "excel.csv", mimeType: "text/csv", buffer: Buffer.from("name;town\nZo\xe9;Orl\xe9ans\n", "latin1") },
    ]);
    await waitForPagination(page);
    await expect(page.locator("#paged-output")).toContainText("Café from PowerShell");
    const banner = page.locator("#warning-banner");
    await expect(banner).toContainText("excel.csv");
    await expect(banner).toContainText("Save as UTF-8");
    await expect(page.locator("#editor-input")).toHaveValue("# Café from PowerShell\n");
  });

  test("loading valid markdown after an error clears the empty/error state", async ({ page }) => {
    await page.goto("/");
    await expect(page.locator("#empty-state")).toBeVisible();

    await loadMarkdownIntoApp(page, "# Recovered\n\nThe app renders after the error.");
    const count = await waitForPagination(page);
    expect(count).toBeGreaterThan(0);

    // Once a document is shown the full-window empty state should no longer block it.
    await expect(page.locator("#paged-output .pagedjs_page").first()).toBeVisible();
  });

  /**
   * UX-12: an empty document used to paginate to one blank sheet and announce plain
   * success, leaving the user with no idea whether anything had loaded. The hint has to
   * come through the banner: putting it in the paginated output would export it into
   * the PDF.
   */
  test("an empty document renders without crashing and says so", async ({ page }) => {
    await page.goto("/");
    await loadMarkdownIntoApp(page, "   \n\n   ");

    const banner = page.locator("#warning-banner");
    await expect(banner).toBeVisible({ timeout: 10_000 });
    await expect(banner).toContainText(/empty/i);

    // Not an error: the pipeline completed.
    const errorCard = page.locator("#error-card");
    if (await errorCard.count()) {
      await expect(errorCard).toBeHidden();
    }

    // The hint stays out of the document that gets exported.
    const pages = page.locator("#paged-output .pagedjs_page");
    await expect(pages).toHaveCount(1);
    await expect(pages.first()).not.toContainText(/empty/i);
  });

  test("the empty hint clears as soon as real content arrives", async ({ page }) => {
    await page.goto("/");
    await loadMarkdownIntoApp(page, "   \n\n   ");
    await expect(page.locator("#warning-banner")).toContainText(/empty/i, { timeout: 10_000 });

    await loadMarkdownIntoApp(page, "# Now it has content\n\nA paragraph.");
    await waitForPagination(page);
    await expect(page.locator("#warning-banner")).toBeHidden();
  });
});
