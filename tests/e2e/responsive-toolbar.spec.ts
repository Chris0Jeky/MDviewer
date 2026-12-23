import { test, expect } from "@playwright/test";
import { loadMarkdownIntoApp, waitForPagination } from "../helpers/pagedDom";

// TECH-1: with a document loaded on a phone viewport, the primary toolbar row must
// stay a compact strip instead of wrapping into half the screen, while every
// control stays reachable and the page never scrolls sideways.
const DOC = [
  "# Phone toolbar",
  "",
  "A paragraph of research notes. ".repeat(20),
  "",
  "```ts",
  "const answer: number = 42;",
  "```",
  "",
  "| A | B |",
  "| - | - |",
  "| 1 | 2 |",
  "",
  "> [!note] A callout block.",
  "",
  "## Second section",
  "",
  "More text. ".repeat(40),
].join("\n");

test("phone toolbar stays compact with a document loaded", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 667 });
  await page.goto("/");
  await loadMarkdownIntoApp(page, DOC, "phone.md");
  expect(await waitForPagination(page)).toBeGreaterThan(0);

  // No sideways page scroll at phone width.
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
    375,
  );

  // The toolbar must leave the preview usable: pre-fix it measured 347px tall
  // with a 320px workspace on this viewport.
  expect(
    await page.locator("#toolbar").evaluate((el) => (el as HTMLElement).offsetHeight),
  ).toBeLessThanOrEqual(260);
  expect(
    await page.locator("#workspace").evaluate((el) => (el as HTMLElement).clientHeight),
  ).toBeGreaterThanOrEqual(400);
  await expect(page.locator(".workspace-formatting")).not.toHaveAttribute("open");

  // A mid-strip control stays operable: reaching the View group and switching
  // to Preview-only must hand the freed space to the canvas.
  const previewMode = page.getByRole("button", { name: "Preview", exact: true });
  await previewMode.scrollIntoViewIfNeeded();
  await previewMode.click();
  expect(
    await page.locator("#canvas").evaluate((el) => (el as HTMLElement).clientHeight),
  ).toBeGreaterThanOrEqual(400);

  // Every primary control stays reachable through the strip: scrolling it into
  // view must land its box inside the toolbar without moving the page sideways.
  for (const name of ["Print / Save as PDF", "Download PDF"]) {
    const button = page.getByRole("button", { name, exact: true });
    await expect(button).toBeEnabled();
    await button.scrollIntoViewIfNeeded();
    await expect(button).toBeVisible();
    const inside = await button.evaluate((btn) => {
      const toolbar = document.getElementById("toolbar")!.getBoundingClientRect();
      const box = btn.getBoundingClientRect();
      return box.left >= toolbar.left - 1 && box.right <= toolbar.right + 1;
    });
    expect(inside).toBe(true);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
    375,
  );
  await page.screenshot({ path: test.info().outputPath("toolbar-375.png") });
});

test("tablet toolbar keeps full-width controls without sideways scroll", async ({ page }) => {
  await page.setViewportSize({ width: 768, height: 1024 });
  await page.goto("/");
  await loadMarkdownIntoApp(page, DOC, "tablet.md");
  expect(await waitForPagination(page)).toBeGreaterThan(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
    768,
  );
  await expect(page.getByRole("button", { name: "Print / Save as PDF", exact: true })).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("toolbar-768.png") });
});

test("laptop toolbar keeps its actions on one row, and wraps instead of overlapping", async ({ page }) => {
  await page.goto("/");
  await loadMarkdownIntoApp(page, DOC, "quarterly-results-and-appendix-final-version.md");
  expect(await waitForPagination(page)).toBeGreaterThan(0);
  const measure = () => page.locator(".workspace-actions").evaluate((el) => {
    const boxes = [...el.querySelectorAll("button, select")].map((item) => item.getBoundingClientRect());
    const middles = boxes.map((box) => box.top + box.height / 2);
    return {
      spread: Math.max(...middles) - Math.min(...middles),
      right: Math.max(...boxes.map((box) => box.right)),
      overlaps: boxes.flatMap((a, i) => boxes.slice(i + 1).filter((b) =>
        a.right > b.left + 0.5 && b.right > a.left + 0.5 && a.bottom > b.top + 0.5 && b.bottom > a.top + 0.5)).length,
    };
  });
  // The second round has a wide interface font, as some systems do: there the narrow laptops wrap.
  for (const font of ["", "Verdana, 'DejaVu Sans', sans-serif"]) {
    if (font) await page.addStyleTag({ content: `:root { --font-ui: ${font} !important; }` });
    for (const width of [1180, 1239, 1240, 1280, 1366, 1440, 1560]) {
      await page.setViewportSize({ width, height: 800 });
      const row = await measure();
      if (width >= 1366) expect(row.spread, `one row at ${width} ${font}`).toBeLessThanOrEqual(3);
      expect(row.right, `nothing past the edge at ${width} ${font}`).toBeLessThanOrEqual(width);
      expect(row.overlaps, `no control over another at ${width} ${font}`).toBe(0);
    }
  }
  // Without its visible label the picker still has its name.
  await expect(page.getByRole("combobox", { name: "Active document" })).toBeVisible();
});
