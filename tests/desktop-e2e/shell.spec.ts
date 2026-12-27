import { test, expect, openFiles, readyReader, readyWorkspace, documentTabs, RICH_MARKDOWN, openPdf, onBrowserHost, installPickers } from "./helpers";

const DOCS = [
  { name: "alpha.md", text: "# Alpha\n\nFirst document.\n\n## Second section\n\nMore." },
  { name: "beta.md", text: "# Beta\n\nSecond document." },
];

test("with a document open the chrome is one 40 px bar and a 24 px status line", async ({ page }) => {
  await page.setViewportSize({ width: 1120, height: 800 });
  await openFiles(page, DOCS);
  await readyReader(page, "Alpha");
  const bar = await page.locator(".shell-bar").boundingBox();
  const status = await page.locator(".reader-footer").boundingBox();
  expect(bar!.height).toBeLessThanOrEqual(44);
  expect(status!.height).toBeLessThanOrEqual(24);
  await expect(page.locator("#shell-panel")).toBeHidden();
  await expect(page.locator("#reader-status")).toContainText("alpha.md · ");
  await expect(page.locator("#reader-status")).toContainText(/\d+ words · ~\d+ tokens/);
  // Opened through the browser host the files are bound to disk; otherwise they are copies in memory.
  await expect(page.locator("#reader-save-state")).toHaveText(onBrowserHost() ? "Saved" : "In memory");
  await expect(documentTabs(page)).toHaveText(["alpha.md", "beta.md"]);
  await expect(documentTabs(page).first()).toHaveAttribute("aria-selected", "true");
});

test("the first document paints before the panel or palette code loads", async ({ page, audit }) => {
  await openFiles(page, DOCS);
  await readyReader(page, "Alpha");
  const lazy = () => audit.requests.filter(url => /\/assets\/(?:panel|palette|library-panel)-[^/]+\.js$/.test(url));
  expect(lazy(), "no shell chunks before the first use").toEqual([]);
  await page.keyboard.press("Control+k");
  await expect(page.getByRole("combobox", { name: "Search commands, sections and files" })).toBeFocused();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Control+b");
  await expect(page.locator("#shell-panel [role=tablist]")).toBeVisible();
  // Palette, then panel; with a file host the panel also loads its Library tab.
  expect(lazy().length).toBe(onBrowserHost() ? 3 : 2);
});

test("every former reader control is a command in the palette", async ({ page }) => {
  await openFiles(page, DOCS);
  await readyReader(page, "Alpha");
  const titles = ["New document", "Open files…", "Close document", "Next document", "Previous document", "Light theme", "Dark theme",
    "Sepia theme", onBrowserHost() ? "Follow the system theme" : "Follow Windows theme", "Smaller text", "Larger text", "Edit the source beside the document", "Export PDF…", "Print…", "Save a copy…",
    "Show or hide the library and outline", "Show the outline", "Copy reference (path and selected lines)"];
  await page.keyboard.press("Control+k");
  const input = page.getByRole("combobox", { name: "Search commands, sections and files" });
  for (const title of titles) {
    await input.fill(title);
    await expect(page.getByRole("option", { name: title }).first(), title).toBeVisible();
  }
  // Open documents are listed first, so the palette also switches documents.
  await input.fill("beta");
  await page.keyboard.press("Enter");
  await readyReader(page, "Beta");
  await expect(documentTabs(page).nth(1)).toHaveAttribute("aria-selected", "true");
});

test("a keyboard-only walk reaches the bar, tabs, menu, panel and palette and returns focus", async ({ page }) => {
  await openFiles(page, DOCS);
  await readyReader(page, "Alpha");
  await page.locator("body").focus();
  await page.keyboard.press("Tab"); // skip link
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "Library and outline" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(documentTabs(page).first()).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await readyReader(page, "Beta");
  await expect(documentTabs(page).nth(1)).toBeFocused();
  await page.keyboard.press("Home");
  await readyReader(page, "Alpha");
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "Edit", exact: true })).toBeFocused();
  await expect(page.getByRole("button", { name: "Edit & PDF" })).toHaveCount(0); // one mode button in the bar
  await page.keyboard.press("Tab");
  const more = page.getByRole("button", { name: "More", exact: true });
  await expect(more).toBeFocused();
  await page.keyboard.press("ArrowDown");
  const menu = page.getByRole("menu", { name: "More" });
  await expect(menu).toBeVisible();
  await expect(menu.getByRole("menuitem").first()).toBeFocused();
  await page.keyboard.press("End");
  await expect(menu.getByRole("menuitem", { name: /Close document/ })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(more).toBeFocused();
  // Theme from the menu by keyboard: type-ahead to "Dark theme", Enter.
  await page.keyboard.press("Enter");
  await page.keyboard.press("d");
  await expect(menu.getByRole("menuitemradio", { name: /Dark theme/ })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator("html")).toHaveAttribute("data-app-theme", "dark");
  // Panel: Ctrl+B opens it; its tabs take focus by Tab; Ctrl+B closes it again.
  await page.keyboard.press("Control+b");
  await expect(page.locator("#shell-panel")).toBeVisible();
  // The panel loads on first use and only then moves focus to its selected tab: wait for that,
  // or an arrow key pressed while the panel is still loading lands nowhere.
  await expect(page.locator('#shell-panel [role=tab][aria-selected="true"]')).toBeFocused();
  // With a file host the Library tab comes first (as on Windows); the next tab is the Outline.
  if (onBrowserHost()) await page.keyboard.press("ArrowRight");
  await expect(page.locator("#reader-outline a")).toHaveCount(2);
  await page.locator("#shell-panel [role=tab]").first().focus();
  await page.keyboard.press("Control+b");
  await expect(page.locator("#shell-panel")).toBeHidden();
  await expect(page.getByRole("button", { name: "Library and outline" })).toBeFocused();
  // Palette returns focus where it opened.
  await page.keyboard.press("Control+k");
  await expect(page.getByRole("combobox", { name: "Search commands, sections and files" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "Library and outline" })).toBeFocused();
  // Tab keys: Delete closes the focused document.
  await documentTabs(page).first().focus();
  await page.keyboard.press("Delete");
  await readyReader(page, "Beta");
  await expect(documentTabs(page)).toHaveText(["beta.md"]);
});

test("a palette command that moves focus keeps it, and the others give it back", async ({ page }) => {
  await openFiles(page, DOCS);
  await readyReader(page, "Alpha");
  const run = async (title: string) => {
    await page.keyboard.press("Control+k");
    const input = page.getByRole("combobox", { name: "Search commands, sections and files" });
    await expect(input).toBeFocused();
    await input.fill(title);
    await input.press("Enter");
    await expect(page.locator(".shell-palette")).toHaveCount(0); // the dialog's close event has run
  };
  await page.locator("#reader-document").focus();
  await run("Larger text");
  await expect(page.locator("#reader-document")).toBeFocused();
  await run("Go to the document tabs");
  await expect(documentTabs(page).first()).toBeFocused();
  await page.locator("#reader-document").focus();
  await run("Edit the source beside the document");
  await expect(page.locator("#editor-input")).toBeFocused({ timeout: 20_000 });
});

test("a browser tab is not offered Ctrl+N and Ctrl+W, which it keeps; the Windows app is", async ({ page }) => {
  const tab = onBrowserHost();
  const create = page.getByRole("button", { name: "New document", exact: true });
  await expect(create).toHaveAttribute("title", tab ? "New document" : "New document (Ctrl+N)");
  await openFiles(page, DOCS);
  await readyReader(page, "Alpha");
  await expect(page.locator(".shell-tab-close").first()).toHaveAttribute("title", tab ? "Close alpha.md" : "Close alpha.md (Ctrl+W)");
  await page.getByRole("button", { name: "More", exact: true }).click();
  await expect(page.locator("#reader-open .shell-menu-keys")).toHaveText("Ctrl+O");
  await expect(page.locator("#reader-close .shell-menu-keys")).toHaveCount(tab ? 0 : 1);
});

test("Ctrl+P prints the paginated document, never the reading view", async ({ page }) => {
  await openFiles(page, [{ name: "notes.md", text: RICH_MARKDOWN }]);
  await readyReader(page, "Desktop field notes");
  await page.keyboard.press("Control+p");
  await readyWorkspace(page, RICH_MARKDOWN);
  await expect.poll(() => page.evaluate(() => window.__desktopEvidence.prints.length)).toBe(1);
  const [print] = await page.evaluate(() => window.__desktopEvidence.prints);
  expect(print!.sheets).toBeGreaterThan(0);
  expect(print!.text).toContain("Desktop field notes");
});

test("shell screenshots: three themes, a narrow window and forced colors", async ({ page, browser }) => {
  for (const theme of ["light", "dark", "sepia"] as const) {
    await page.evaluate(t => localStorage.setItem("mdviewer.settings.v1", JSON.stringify({ schemaVersion: 1, screenTheme: t })), theme);
    await page.reload();
    await page.setViewportSize({ width: 1120, height: 800 });
    await openFiles(page, DOCS);
    await readyReader(page, "Alpha");
    await page.screenshot({ path: test.info().outputPath(`shell-${theme}.png`) });
    await page.getByRole("button", { name: "More", exact: true }).click();
    await page.screenshot({ path: test.info().outputPath(`shell-${theme}-more.png`) });
    await page.keyboard.press("Escape");
  }
  await page.setViewportSize({ width: 760, height: 800 });
  await page.keyboard.press("Control+b");
  await expect(page.locator("#shell-panel")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(760);
  await page.screenshot({ path: test.info().outputPath("shell-narrow-760-panel.png") });
  if (onBrowserHost()) await page.locator("#shell-panel").getByRole("tab", { name: "Outline", exact: true }).click();
  await page.locator("#reader-outline a").first().focus();
  await page.keyboard.press("Escape");
  await expect(page.locator("#shell-panel")).toBeHidden();

  const forced = await browser.newContext({ forcedColors: "active", viewport: { width: 1120, height: 800 } });
  const forcedPage = await forced.newPage();
  if (onBrowserHost()) await installPickers(forcedPage);
  await forcedPage.goto(page.url());
  await expect(forcedPage.locator("html")).toHaveAttribute("data-shell", "ready");
  await openFiles(forcedPage, DOCS);
  await readyReader(forcedPage, "Alpha");
  await forcedPage.getByRole("button", { name: "More", exact: true }).click();
  await expect(forcedPage.getByRole("menu", { name: "More" })).toBeVisible();
  await forcedPage.screenshot({ path: test.info().outputPath("shell-forced-colors.png") });
  await forced.close();
});

test("review fixes: modal palette, workspace Ctrl+P, narrow drawer and focus after the last tab", async ({ page }) => {
  await openFiles(page, DOCS);
  await readyReader(page, "Alpha");
  // Shortcuts never run under the open palette; it announces its result count.
  await page.keyboard.press("Control+k");
  const input = page.getByRole("combobox", { name: "Search commands, sections and files" });
  await expect(input).toBeFocused();
  await page.keyboard.press("Control+w");
  await expect(documentTabs(page)).toHaveCount(2);
  await page.keyboard.press("Control+p"); // never the webview's print, never the paginated one either
  expect(await page.evaluate(() => window.__desktopEvidence.prints.length)).toBe(0);
  await input.fill("zzzz-nothing");
  await expect(page.locator(".shell-palette [role=status]")).toHaveText("No matches");
  await page.keyboard.press("Escape");

  // Ctrl+P inside the workspace prints the paginated document too.
  await openPdf(page);
  await readyWorkspace(page, DOCS[0]!.text);
  await page.keyboard.press("Control+p");
  await expect.poll(() => page.evaluate(() => window.__desktopEvidence.prints.length)).toBe(1);
  await page.getByRole("button", { name: "← Reading view", exact: true }).click();
  await readyReader(page, "Alpha");

  // Narrow: the drawer never hides what has focus.
  await page.setViewportSize({ width: 760, height: 800 });
  await page.keyboard.press("Control+b");
  await expect(page.locator("#shell-panel")).toBeVisible();
  await expect(page.locator("#shell-panel [role=tab][aria-selected=true]")).toBeFocused();
  await page.locator("#reader-document").focus();
  await expect(page.locator("#shell-panel")).toBeHidden();

  // Closing the last document moves focus to New, not to the page.
  await documentTabs(page).first().focus();
  await page.keyboard.press("Delete");
  await readyReader(page, "Beta");
  await documentTabs(page).first().focus();
  await page.keyboard.press("Delete");
  await expect(page.locator("#reader-new-empty")).toBeFocused();
});
