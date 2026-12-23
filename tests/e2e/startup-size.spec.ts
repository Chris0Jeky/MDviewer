import { test, expect } from "@playwright/test";
import { loadMarkdownIntoApp, waitForPagination } from "../helpers/pagedDom";

// The service worker stores every file soon after the first visit, the PDF libraries too, and would answer
// in place of the network that these tests watch and cut.
test.use({ serviceWorkers: "block" });

// jsPDF and html2canvas-pro are about 1 MB that only Download PDF needs. A static import anywhere in
// the app brings them back to every visit, so this reads the scripts the page has really loaded.
test("the page loads the PDF libraries only when a PDF is asked for", async ({ page }) => {
  const scripts = new Set<string>();
  page.on("request", (request) => { if (request.resourceType() === "script") scripts.add(request.url()); });
  const loaded = async () => {
    const text = (await Promise.all([...scripts].map(async (url) => (await page.request.get(url)).text()))).join("\n");
    // Texts that only the library itself contains, and that no minifier shortens.
    return { jspdf: text.includes("postPutResources"), html2canvas: text.includes("Unable to find element in cloned iframe") };
  };
  await page.goto("/");
  await loadMarkdownIntoApp(page, "# One page\n\nText.\n", "one.md");
  expect(await waitForPagination(page)).toBeGreaterThan(0);
  expect(await loaded()).toEqual({ jspdf: false, html2canvas: false });

  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download PDF", exact: true }).click();
  expect((await download).suggestedFilename()).toBe("one.pdf");
  expect(await loaded()).toEqual({ jspdf: true, html2canvas: true });
});

test("a PDF library that cannot be fetched says what to do and leaves the app usable", async ({ page }) => {
  await page.goto("/");
  await loadMarkdownIntoApp(page, "# One page\n\nText.\n", "one.md");
  expect(await waitForPagination(page)).toBeGreaterThan(0);
  await page.route(/jspdf/, (route) => route.abort());
  const button = page.getByRole("button", { name: "Download PDF", exact: true });
  await button.click();
  await expect(page.locator("#error-card")).toContainText("The PDF tools could not be loaded. Reload the page, or use Print / Save as PDF.");
  await expect(button).toBeEnabled();
});
