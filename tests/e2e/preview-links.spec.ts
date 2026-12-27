import { test, expect } from "@playwright/test";
import { loadMarkdownIntoApp, waitForPagination } from "../helpers/pagedDom";

const FILLER = Array.from({ length: 60 }, (_, i) => `Filler paragraph ${i + 1}.`).join("\n\n");

test("links in the preview never leave the page being written", async ({ page, context }) => {
  await context.route("https://example.org/**", route => route.fulfill({ contentType: "text/html", body: "<p>elsewhere</p>" }));
  await page.goto("/");
  await loadMarkdownIntoApp(page, `# T\n\n[web](https://example.org/a) [file](docs/other.md) [there](#toolbar)\n\n${FILLER}\n\n## Toolbar\n\nEnd.\n`);
  await waitForPagination(page);
  const pages = page.locator("#paged-output");
  const address = page.url();

  const opened = context.waitForEvent("page");
  await pages.getByRole("link", { name: "web", exact: true }).click();
  const tab = await opened;
  await expect(tab.getByText("elsewhere")).toBeVisible();
  expect(await tab.evaluate(() => window.opener)).toBeNull();
  await tab.close();

  await pages.getByRole("link", { name: "file", exact: true }).click();
  await expect(page.locator("#warning-banner")).toContainText("“docs/other.md” was not opened");
  expect(page.url()).toBe(address);

  await page.getByRole("button", { name: "Dismiss warnings" }).click();

  // The app's own #toolbar comes first in the page, so the browser alone would go there.
  await expect(pages.locator("h2")).not.toBeInViewport();
  await pages.getByRole("link", { name: "there", exact: true }).click();
  await expect(pages.locator("h2")).toBeInViewport();
});
