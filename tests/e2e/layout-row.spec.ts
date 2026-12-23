import { test, expect, type Page } from "@playwright/test";
import { loadMarkdownIntoApp, waitForPagination } from "../helpers/pagedDom";

// On a laptop the bars above the page stay short: with Document layout open, its controls are one
// row beside the panel's name and the session strip is one line. The UI font is pinned to Arial (or
// Liberation Sans, its metric twin on Linux) so the widths do not depend on the machine's interface
// font; a wider one wraps the row, which the overflow checks below allow.
const PINNED_FONT = ':root { --font-ui: Arial, "Liberation Sans", sans-serif !important; }';
const DOC = "# Laptop bars\n\nA paragraph of research notes.\n\n## Second section\n\nMore text.\n";

async function openWithPanel(page: Page, width: number, height: number): Promise<void> {
  await page.setViewportSize({ width, height });
  await page.goto("/");
  await page.addStyleTag({ content: PINNED_FONT });
  await loadMarkdownIntoApp(page, DOC, "notes.md");
  expect(await waitForPagination(page)).toBeGreaterThan(0);
  const panel = page.locator(".workspace-formatting");
  if (!(await panel.evaluate((el) => (el as HTMLDetailsElement).open))) await panel.locator("summary").click();
  await expect(panel).toHaveAttribute("open");
}

test("the bars take at most 170 px at 1280x800, with the layout controls on one row", async ({ page }) => {
  await openWithPanel(page, 1280, 800);
  const boxes = await page.locator(".workspace-formatting :is(summary, select, input, button)").evaluateAll((nodes) =>
    nodes.map((node) => {
      const box = node.getBoundingClientRect();
      return { middle: box.top + box.height / 2, width: box.width, height: box.height };
    }));
  expect(await page.locator("#toolbar").evaluate((el) => (el as HTMLElement).offsetHeight)).toBeLessThanOrEqual(170);
  const middles = boxes.map((box) => box.middle);
  expect(Math.max(...middles) - Math.min(...middles)).toBeLessThanOrEqual(3);
  for (const box of boxes) {
    expect(box.width).toBeGreaterThanOrEqual(24);
    expect(box.height).toBeGreaterThanOrEqual(24);
  }
  expect(await page.locator(".workspace-session").evaluate((el) => (el as HTMLElement).offsetHeight)).toBeLessThanOrEqual(46);
});

for (const [width, height] of [[320, 640], [390, 844], [761, 900], [1024, 768], [1280, 800], [1366, 768], [1920, 1080]] as const) {
  test(`nothing in the bars overflows sideways at ${width}px`, async ({ page }) => {
    await openWithPanel(page, width, height);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    for (const selector of ["#toolbar", ".workspace-formatting-controls", ".workspace-session"]) {
      expect(await page.locator(selector).evaluate((el) => el.scrollWidth - el.clientWidth), selector).toBeLessThanOrEqual(1);
    }
    const past = await page.locator(".workspace-formatting :is(select, input, button), .workspace-session button")
      .evaluateAll((nodes) => nodes.filter((node) => {
        const box = node.getBoundingClientRect();
        return box.width > 0 && (box.left < -0.5 || box.right > window.innerWidth + 0.5);
      }).length);
    expect(past).toBe(0);
  });
}

test("the panel's name stays clear of the first control in a wide interface font", async ({ page }) => {
  await openWithPanel(page, 1280, 800);
  // 18% wider than the usual fonts, as Verdana and DejaVu Sans are; a CI machine may have neither.
  await page.addStyleTag({ content: ".workspace-formatting > summary { letter-spacing: 1.4px !important }" });
  const gap = await page.evaluate(() => {
    const name = new Range();
    name.selectNodeContents(document.querySelector(".workspace-formatting > summary")!);
    const label = document.querySelector(".workspace-formatting-controls .toolbar-label")!;
    return label.getBoundingClientRect().left - name.getBoundingClientRect().right;
  });
  expect(gap).toBeGreaterThan(2);
});

test("shorter labels keep the full names, and margins and the shortcut legend stay usable", async ({ page }) => {
  await openWithPanel(page, 1280, 800);
  for (const [name, label] of [["Code theme", "Code"], ["Body font", "Body font"], ["Font size", "Size"], ["Margins", "Margins"]] as const) {
    const select = page.getByRole("combobox", { name, exact: true });
    await expect(select).toBeVisible();
    await expect(page.locator(`label[for="${await select.getAttribute("id")}"]`)).toHaveText(label);
  }
  await page.getByRole("combobox", { name: "Margins", exact: true }).selectOption("wide");
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("mdviewer.settings.v1") ?? "{}").margins)).toBe("wide");
  await page.evaluate(() => window.__mdviewer!.updateSettings({ margins: "narrow" }));
  await expect(page.getByRole("combobox", { name: "Margins", exact: true })).toHaveValue("narrow");
  // On a laptop the legend is off the line, still in the page for a screen reader, and a tooltip.
  const legend = page.locator(".workspace-shortcuts");
  await expect(legend).toContainText("open/save Markdown");
  expect((await legend.boundingBox())!.width).toBeLessThanOrEqual(1);
  await expect(page.locator(".workspace-local")).toHaveAttribute("title", /open\/save Markdown/);
  await page.setViewportSize({ width: 1920, height: 1080 });
  expect((await legend.boundingBox())!.width).toBeGreaterThan(100);
  expect(await page.locator(".workspace-session").evaluate((el) => (el as HTMLElement).offsetHeight)).toBeLessThanOrEqual(46);
});
