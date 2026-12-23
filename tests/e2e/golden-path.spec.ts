import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { loadMarkdownIntoApp, waitForPagination } from "../helpers/pagedDom";

const here = dirname(fileURLToPath(import.meta.url));
const SAMPLE_MD = readFileSync(join(here, "..", "fixtures", "sample.md"), "utf8");

test.describe("golden path: open a document and see a paginated preview", () => {
  test("the app boots to an empty state with a dropzone", async ({ page }) => {
    await page.goto("/");
    await expect(page.locator("#app")).toBeVisible();
    // Empty state OR its dropzone should be present before any document is loaded.
    const empty = page.locator("#empty-state");
    await expect(empty).toBeVisible();
  });

  test("theme controls keep their accessible pressed state in sync", async ({ page }) => {
    await page.goto("/");
    const light = page.getByRole("button", { name: "Light" });
    const dark = page.getByRole("button", { name: "Dark" });

    await dark.click();
    await expect(page.locator("html")).toHaveAttribute("data-app-theme", "dark");
    await expect(dark).toHaveAttribute("aria-pressed", "true");
    await expect(light).toHaveAttribute("aria-pressed", "false");

    await page.evaluate(() => window.__mdviewer!.updateSettings({ screenTheme: "light" }));
    await expect(light).toHaveAttribute("aria-pressed", "true");
    await expect(dark).toHaveAttribute("aria-pressed", "false");
  });

  test("loading the sample produces .pagedjs_page sheets", async ({ page }) => {
    await page.goto("/");
    await loadMarkdownIntoApp(page, SAMPLE_MD);
    const count = await waitForPagination(page);
    expect(count).toBeGreaterThan(0);
    await expect(page.locator("#paged-output .pagedjs_page").first()).toBeVisible();
  });

  test("rendered document contains code, math, a Mermaid SVG, callouts and a TOC", async ({
    page,
  }) => {
    await page.goto("/");
    await loadMarkdownIntoApp(page, SAMPLE_MD);
    await waitForPagination(page);

    const host = page.locator("#paged-output");
    // Shiki code
    await expect(host.locator(".shiki").first()).toBeVisible();
    // KaTeX math (inline or display)
    await expect(host.locator(".katex").first()).toBeVisible();
    // Mermaid must survive the Shiki fence rule and render asynchronously to SVG.
    const diagram = host.locator("figure.mermaid-figure").first();
    await expect(diagram.locator("svg")).toBeVisible();
    await expect(diagram).toContainText("Markdown source");
    // The theme's node colour survives the sanitizer as a literal attribute (no stylesheet,
    // no CSS variable), so the preview and the raster export paint the same thing.
    await expect(diagram.locator('svg [fill="#ececff" i]').first()).toBeVisible();
    // Callouts (sample.md has note/tip/warning/danger)
    await expect(host.locator(".callout").first()).toBeVisible();
    // TOC nav from [[toc]]
    expect(await host.locator(".toc").count()).toBeGreaterThan(0);
  });

  test("loads a curated code language before synchronous rendering", async ({ page }) => {
    await page.goto("/");
    await loadMarkdownIntoApp(
      page,
      "# C# example\n\n```csharp\npublic record Person(string Name);\n```",
    );
    await waitForPagination(page);
    await expect(page.locator("#paged-output pre.shiki").first()).toBeVisible();
    await expect(page.locator("#warning-banner")).toBeHidden();
  });

  test("renders non-flowchart Mermaid labels as sanitized SVG text", async ({ page }) => {
    await page.goto("/");
    await loadMarkdownIntoApp(
      page,
      "# Sequence\n\n```mermaid\nsequenceDiagram\n  Alice->>Bob: Private local render\n```",
    );
    await waitForPagination(page);
    const diagram = page.locator("#paged-output figure.mermaid-figure").first();
    await expect(diagram.locator("svg")).toBeVisible();
    await expect(diagram).toContainText("Alice");
    await expect(diagram).toContainText("Bob");
    await expect(diagram.locator("foreignObject")).toHaveCount(0);
  });

  // Mermaid 12 changed state-diagram defaults (ELK layout, 120px wrap/width
  // floors) alongside the flowchart ones; class diagrams lost their dagre
  // default renderer. Both must still render as sanitized SVG text with the
  // preserved v11 geometry, not re-laid-out output.
  test("renders state and class diagrams as sanitized SVG text", async ({ page }) => {
    await page.goto("/");
    await loadMarkdownIntoApp(
      page,
      "# States and classes\n\n" +
        "```mermaid\nstateDiagram-v2\n  [*] --> Active\n  Active --> Inactive: toggle switch\n```\n\n" +
        "```mermaid\nclassDiagram\n  class Animal {\n    +name: string\n  }\n  Animal <|-- Dog\n```",
    );
    await waitForPagination(page);
    const diagrams = page.locator("#paged-output figure.mermaid-figure");
    await expect(diagrams).toHaveCount(2);
    await expect(diagrams.nth(0)).toContainText("Active");
    await expect(diagrams.nth(0)).toContainText("toggle switch");
    await expect(diagrams.nth(1)).toContainText("Animal");
    await expect(diagrams.nth(1).locator("svg")).toBeVisible();
    await expect(page.locator("#paged-output foreignObject")).toHaveCount(0);
  });

  test("the page chip reflects a positive page count", async ({ page }) => {
    await page.goto("/");
    await loadMarkdownIntoApp(page, SAMPLE_MD);
    const count = await waitForPagination(page);

    const chip = page.locator("#page-chip");
    if (await chip.count()) {
      const text = (await chip.first().textContent()) ?? "";
      // The chip should mention the total page count somewhere in its label.
      expect(text).toMatch(new RegExp(String(count)));
    }
  });

  test("changing a setting re-paginates without losing the document", async ({ page }) => {
    await page.goto("/");
    await loadMarkdownIntoApp(page, SAMPLE_MD);
    await waitForPagination(page);

    // offsetWidth, not getBoundingClientRect(): the preview zoom ("Fit" by default)
    // applies a paint-only transform, so the painted rect tracks the pane width and
    // no longer tells A4 from Letter. offsetWidth is the layout width — exactly the
    // geometry this test is about, and the geometry the export inherits.
    const firstPageWidth = () =>
      page
        .locator("#paged-output .pagedjs_page")
        .first()
        .evaluate((el) => (el as HTMLElement).offsetWidth);
    const beforeWidth = await firstPageWidth();

    // Drive the real settings path through the app's public test hook (exposed in main.ts).
    // Assert the hook exists so a missing hook fails loudly instead of silently no-op'ing
    // this test (which is exactly what it did before the hook was wired).
    const hasHook = await page.evaluate(
      () => typeof window.__mdviewer?.updateSettings === "function",
    );
    expect(hasHook, "window.__mdviewer.updateSettings must be exposed by main.ts").toBe(true);
    await page.evaluate(() => window.__mdviewer!.updateSettings({ paperSize: "letter" }));

    // letter (215.9mm) is wider than a4 (210mm): poll until the page is re-laid-out WIDER,
    // proving the setting actually triggered a re-pagination at the new letter geometry (not
    // a no-op, and not merely a transient mid-teardown width).
    await expect.poll(firstPageWidth, { timeout: 10_000 }).toBeGreaterThan(beforeWidth);

    const count = await waitForPagination(page);
    expect(count).toBeGreaterThan(0);
    await expect(page.locator("#paged-output .pagedjs_page").first()).toBeVisible();
  });
});
