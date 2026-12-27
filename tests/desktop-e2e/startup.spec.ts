import { test, expect, openFiles, readyReader, readyWorkspace, selectDocument, openPdf } from "./helpers";
import { installFakeHost, fakeBackgroundCalls } from "./fakeHost";

const grammarAsset = /\/assets\/(?:wasm|github-light|github-dark|typescript|csharp)-[^/]+\.js$/;
const commonGrammarAsset = /\/assets\/(?:typescript|javascript|python|bash|shellscript|json|markdown|html|css|rust|go|java|c|cpp|sql|yaml|diff)-[^/]+\.js$/;
const BACKGROUNDS = { light: "#f6f7f9", dark: "#181c23", sepia: "#eee8db" } as const;
const settingsWithTheme = (theme: string, followSystemTheme = false): string =>
  JSON.stringify({ schemaVersion: 1, screenTheme: theme, followSystemTheme });

test("reader loads only its grammar before the editing workspace prepares the remaining languages", async ({ page, audit }) => {
  await openFiles(page, [{ name: "notes.md", text: "# Plain notes\n\nA **local** note with $x^2$." }]);
  await readyReader(page, "Plain notes");
  await expect(page.locator("#reader-document .katex-html")).toBeVisible();
  expect(audit.requests.filter(url => grammarAsset.test(url))).toEqual([]);
  expect(audit.requests.filter(url => /\/assets\/workspace-/.test(url))).toEqual([]);

  const source = "# Quoted code\n\n> ```cs\n> public record Person(string Name);\n> ```";
  await openFiles(page, [{ name: "code.md", text: source }]);
  await selectDocument(page, "code.md");
  await readyReader(page, "Quoted code");
  const code = page.locator("#reader-document blockquote pre.shiki code");
  await expect(code).toContainText("public record Person(string Name);");
  const colors = await code.locator("span[style]").evaluateAll(spans => [...new Set(spans.map(span => getComputedStyle(span).color))]);
  expect(colors.length).toBeGreaterThan(1);
  expect(audit.requests.some(url => /\/assets\/csharp-[^/]+\.js$/.test(url))).toBe(true);
  expect(audit.requests.some(url => /\/assets\/wasm-[^/]+\.js$/.test(url))).toBe(true);
  expect(audit.requests.filter(url => commonGrammarAsset.test(url))).toEqual([]);
  await page.screenshot({ path: test.info().outputPath("reader-lazy-code.png"), fullPage: true });

  const engineRequests = audit.requests.filter(url => /\/assets\/wasm-[^/]+\.js$/.test(url)).length;
  await openPdf(page);
  await readyWorkspace(page, source);
  expect(audit.requests.some(url => /\/assets\/cpp-[^/]+\.js$/.test(url))).toBe(true);
  expect(audit.requests.some(url => /\/assets\/markdown-[^/]+\.js$/.test(url))).toBe(true);
  expect(audit.requests.filter(url => /\/assets\/wasm-[^/]+\.js$/.test(url))).toHaveLength(engineRequests);
});

test("Mermaid, literal fence examples and unknown quoted code do not load Shiki", async ({ page, audit }) => {
  const text = "# No syntax engine\n\n```mermaid\nflowchart LR\n A --> B\n```\n\n````text\n```cs\nrecord Literal;\n```\n````\n\n> ```unbundled-example\n> Keep the source\n> ```";
  await openFiles(page, [{ name: "diagrams.md", text }]);
  await readyReader(page, "No syntax engine");
  await expect(page.locator("#reader-document figure svg")).toBeVisible();
  await expect(page.locator("#reader-document blockquote pre code")).toHaveText("Keep the source\n");
  expect(audit.requests.filter(url => grammarAsset.test(url))).toEqual([]);
  await page.screenshot({ path: test.info().outputPath("reader-no-engine.png"), fullPage: true });
});

test("the first frame is the reader's background in the system theme, before any script runs", async ({ page }) => {
  for (const [scheme, colour] of [["dark", "rgb(24, 28, 35)"], ["light", "rgb(246, 247, 249)"]] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    // Hold every script back: what shows now is what a slow WebView2 start shows.
    await page.route(/\.js$/, route => route.abort());
    await page.goto("/desktop.html");
    expect(await page.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe(colour);
    await page.unroute(/\.js$/);
  }
});

test("a first start on a dark system keeps the dark of its first frame", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto("/desktop.html");
  await expect(page.locator("html")).toHaveAttribute("data-app-theme", "dark");
  const root = page.locator("html");
  expect(await root.evaluate(node => getComputedStyle(node).colorScheme)).toBe("dark");
});

test("the native window background follows saved explicit themes and skips repeated colours", async ({ page }) => {
  await installFakeHost(page);
  await page.goto("/desktop.html");
  for (const theme of ["light", "dark", "sepia"] as const) {
    await page.evaluate(value => localStorage.setItem("mdviewer.settings.v1", value), settingsWithTheme(theme));
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("data-app-theme", theme);
    await expect.poll(() => fakeBackgroundCalls(page)).toEqual([
      ["window", BACKGROUNDS[theme]], ["webview", BACKGROUNDS[theme]],
    ]);
  }
  // Re-applying the current theme sends no new native background IPC.
  await page.evaluate(() => { window.__fake.calls.length = 0; });
  await page.getByRole("button", { name: "More", exact: true }).click();
  await page.getByRole("menu", { name: "More" }).getByText("Sepia theme", { exact: true }).click();
  await expect(page.locator("html")).toHaveAttribute("data-app-theme", "sepia");
  await page.waitForTimeout(100);
  expect(await fakeBackgroundCalls(page)).toEqual([]);
});

test("the native window background follows Windows theme changes while followSystemTheme is on", async ({ page }) => {
  await installFakeHost(page);
  await page.emulateMedia({ colorScheme: "dark" });
  await page.addInitScript(() => {
    localStorage.setItem("mdviewer.settings.v1", JSON.stringify({ schemaVersion: 1, screenTheme: "light", followSystemTheme: true }));
  });
  await page.goto("/desktop.html");
  await expect(page.locator("html")).toHaveAttribute("data-app-theme", "dark");
  await expect.poll(() => fakeBackgroundCalls(page)).toEqual([
    ["window", BACKGROUNDS.dark], ["webview", BACKGROUNDS.dark],
  ]);
  await page.emulateMedia({ colorScheme: "light" });
  await expect(page.locator("html")).toHaveAttribute("data-app-theme", "light");
  await expect.poll(async () => (await fakeBackgroundCalls(page)).slice(-2)).toEqual([
    ["window", BACKGROUNDS.light], ["webview", BACKGROUNDS.light],
  ]);
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(page.locator("html")).toHaveAttribute("data-app-theme", "dark");
  await expect.poll(async () => (await fakeBackgroundCalls(page)).slice(-2)).toEqual([
    ["window", BACKGROUNDS.dark], ["webview", BACKGROUNDS.dark],
  ]);
});

test("switching the screen theme in the workspace updates the native window background", async ({ page }) => {
  // Tie these fake-host specs to a launch file instead of openFiles: the webhost-desktop
  // project routes openFiles to the browser picker, which the Tauri fake never calls (#391 follow-up).
  await installFakeHost(page, { pending: [["notes.md", "# Notes\n\nBody.\n"]] });
  await page.goto("/desktop.html");
  await readyReader(page, "Notes");
  await expect.poll(() => fakeBackgroundCalls(page)).toEqual([
    ["window", BACKGROUNDS.light], ["webview", BACKGROUNDS.light],
  ]);
  await openPdf(page);
  await readyWorkspace(page, "# Notes\n\nBody.\n");
  const screen = page.locator('#app .toolbar-group[aria-label="Screen"]');
  await screen.locator('.seg-option[data-value="dark"]').click();
  await expect(page.locator("html")).toHaveAttribute("data-app-theme", "dark");
  await expect.poll(async () => (await fakeBackgroundCalls(page)).slice(-2)).toEqual([
    ["window", BACKGROUNDS.dark], ["webview", BACKGROUNDS.dark],
  ]);
  await screen.locator('.seg-option[data-value="sepia"]').click();
  await expect(page.locator("html")).toHaveAttribute("data-app-theme", "sepia");
  await expect.poll(async () => (await fakeBackgroundCalls(page)).slice(-2)).toEqual([
    ["window", BACKGROUNDS.sepia], ["webview", BACKGROUNDS.sepia],
  ]);
});

test("rapid theme changes serialize and coalesce the native background IPC calls", async ({ page }) => {
  await installFakeHost(page, { background: { delayMs: 80 }, pending: [["notes.md", "# Notes\n\nBody.\n"]] });
  await page.goto("/desktop.html");
  await expect.poll(() => fakeBackgroundCalls(page)).toEqual([
    ["window", BACKGROUNDS.light], ["webview", BACKGROUNDS.light],
  ]);
  await readyReader(page, "Notes");
  await openPdf(page);
  await readyWorkspace(page, "# Notes\n\nBody.\n");
  await page.evaluate(() => { window.__fake.calls.length = 0; });
  await page.evaluate(() => {
    const screen = document.querySelector('#app .toolbar-group[aria-label="Screen"]')!;
    for (const value of ["dark", "light", "sepia"]) {
      (screen.querySelector(`.seg-option[data-value="${value}"]`) as HTMLButtonElement).click();
    }
  });
  await expect(page.locator("html")).toHaveAttribute("data-app-theme", "sepia");
  await expect.poll(async () => (await fakeBackgroundCalls(page)).slice(-2)).toEqual([
    ["window", BACKGROUNDS.sepia], ["webview", BACKGROUNDS.sepia],
  ]);
  await page.waitForTimeout(300); // Let any stale in-flight call land.
  const calls = await fakeBackgroundCalls(page);
  for (let index = 0; index < calls.length; index += 2) {
    expect(calls[index]![0]).toBe("window");
    expect(calls[index + 1]![0]).toBe("webview");
    expect(calls[index]![1]).toBe(calls[index + 1]![1]);
  }
  expect(calls.at(-1)).toEqual(["webview", BACKGROUNDS.sepia]);
  expect(calls.some(([, colour]) => colour === BACKGROUNDS.light)).toBe(false);
});

test("a rejected native background IPC is ignored without disrupting the reader", async ({ page }) => {
  await installFakeHost(page, { background: { fail: "webview" }, pending: [["notes.md", "# Still readable\n\nBody.\n"]] });
  await page.addInitScript(() => {
    localStorage.setItem("mdviewer.settings.v1", JSON.stringify({ schemaVersion: 1, screenTheme: "dark" }));
  });
  await page.goto("/desktop.html");
  await expect(page.locator("html")).toHaveAttribute("data-app-theme", "dark");
  await expect.poll(() => fakeBackgroundCalls(page)).toEqual([
    ["window", BACKGROUNDS.dark], ["webview", BACKGROUNDS.dark],
  ]);
  await readyReader(page, "Still readable");
  await expect(page.locator("#reader-document h1")).toHaveText("Still readable");
});

test("a one-shot background IPC failure is repainted by the next theme request", async ({ page }) => {
  await installFakeHost(page, { background: { fail: "webview", failOnce: true } });
  await page.addInitScript(() => {
    localStorage.setItem("mdviewer.settings.v1", JSON.stringify({ schemaVersion: 1, screenTheme: "dark" }));
  });
  await page.goto("/desktop.html");
  await expect(page.locator("html")).toHaveAttribute("data-app-theme", "dark");
  await expect.poll(() => fakeBackgroundCalls(page)).toEqual([
    ["window", BACKGROUNDS.dark], ["webview", BACKGROUNDS.dark],
  ]);
  await page.evaluate(() => { window.__fake.calls.length = 0; });
  await page.getByRole("button", { name: "More", exact: true }).click();
  await page.getByRole("menu", { name: "More" }).getByText("Sepia theme", { exact: true }).click();
  await expect(page.locator("html")).toHaveAttribute("data-app-theme", "sepia");
  await expect.poll(() => fakeBackgroundCalls(page)).toEqual([
    ["window", BACKGROUNDS.sepia], ["webview", BACKGROUNDS.sepia],
  ]);
});

test("reverting to the last applied theme while another colour is in flight repaints it", async ({ page }) => {
  await installFakeHost(page, { background: { delayMs: 80 }, pending: [["notes.md", "# Notes\n\nBody.\n"]] });
  await page.goto("/desktop.html");
  await expect.poll(() => fakeBackgroundCalls(page)).toEqual([
    ["window", BACKGROUNDS.light], ["webview", BACKGROUNDS.light],
  ]);
  await readyReader(page, "Notes");
  await openPdf(page);
  await readyWorkspace(page, "# Notes\n\nBody.\n");
  await page.evaluate(() => { window.__fake.calls.length = 0; });
  const screen = page.locator('#app .toolbar-group[aria-label="Screen"]');
  await screen.locator('.seg-option[data-value="dark"]').click();
  await expect(page.locator("html")).toHaveAttribute("data-app-theme", "dark");
  // Wait until the dark window call is actually in flight (the first half of the pair).
  await expect.poll(async () => (await fakeBackgroundCalls(page)).length).toBeGreaterThanOrEqual(1);
  await screen.locator('.seg-option[data-value="light"]').click();
  await expect(page.locator("html")).toHaveAttribute("data-app-theme", "light");
  await expect.poll(async () => (await fakeBackgroundCalls(page)).slice(-2)).toEqual([
    ["window", BACKGROUNDS.light], ["webview", BACKGROUNDS.light],
  ]);
  await page.waitForTimeout(300);
  const calls = await fakeBackgroundCalls(page);
  expect(calls.at(-1)).toEqual(["webview", BACKGROUNDS.light]);
});
