import type { Page } from "@playwright/test";
import { installFakeHost, fakeCalls, fakeEntry, type FakeHit, type FakeSeed } from "./fakeHost";
import { test, expect, readyReader } from "./helpers";

/**
 * The Documents panel against the shared faked Windows host: the list, the search box, read marks,
 * turning the index on and off, and that none of it is loaded or asked before the panel is shown.
 * Walking, indexing, ranking and the speed budget are proven in `src-tauri/src/search_tests.rs`.
 */
const HOUR = 3_600_000;
const hit = (id: string, title: string, ago: number, more: Partial<FakeHit> = {}): FakeHit => ({
  id, title, name: `${id}.md`, project: "board", folder: "docs", path: `C:\\work\\board\\docs\\${id}.md`,
  changed: new Date().setHours(12, 0, 0, 0) - ago * HOUR, mark: "", ...more,
});
const HITS: FakeHit[] = [
  hit("speed-report", "Speed report", 1, { report: true, mark: "new" }),
  hit("engine-plan", "Engine plan", 25, { report: true, mark: "changed" }),
  hit("notes", "", 2),
  hit("unsafe", "<img src=x onerror=alert(1)> plan", 24 * 40, { report: true }),
];

async function open(page: Page, documents: FakeSeed["documents"] = { on: true, hits: HITS }, seed: FakeSeed = {}): Promise<void> {
  await installFakeHost(page, {
    projects: [fakeEntry("p1", "board", "C:\\work")],
    texts: { "speed-report": ["speed-report.md", "# Speed report\n\nFast.\n"], "engine-plan": ["engine-plan.md", "# Engine plan\n\nSmall.\n"] },
    documents, ...seed,
  });
  await page.goto("/desktop.html");
}
const panel = (page: Page) => page.getByRole("tabpanel", { name: "Documents" });
const box = (page: Page) => panel(page).getByRole("searchbox", { name: "Search all documents" });
const titles = (page: Page) => panel(page).locator(".shell-docs-title");

test("nothing about documents is loaded or asked until the panel is shown", async ({ page }) => {
  const scripts: string[] = [];
  page.on("request", request => { if (/documents-panel/.test(request.url())) scripts.push(request.url()); });
  await open(page);
  await expect(page.locator("#shell-panel-toggle, [aria-label='Library and outline']").first()).toBeVisible();
  await page.getByRole("button", { name: "Library and outline" }).click();
  await expect(page.getByRole("tab", { name: "Documents" })).toBeVisible();
  expect(scripts).toEqual([]);
  expect((await fakeCalls(page)).filter(call => call.startsWith("search_"))).toEqual([]);
  await page.getByRole("tab", { name: "Documents" }).click();
  await expect(titles(page).first()).toBeVisible();
  expect(scripts.length).toBe(1);
});

test("lists reports newest first by day, marks unread ones and opens by id", async ({ page }) => {
  await open(page);
  await page.keyboard.press("Control+Shift+F");
  await expect(box(page)).toBeFocused();
  await expect(titles(page)).toHaveText(["Speed report", "Engine plan", "<img src=x onerror=alert(1)> plan"]);
  await expect(panel(page).getByRole("heading")).toHaveText(["Today", "Yesterday", /\d/]);
  const report = panel(page).getByRole("button", { name: /^Speed report/ });
  await expect(report).toContainText("New");
  await expect(report).toContainText("board › docs › speed-report.md");
  await expect(panel(page).getByRole("button", { name: /^Engine plan/ })).toContainText("Changed");
  await expect(panel(page).locator("img")).toHaveCount(0);

  await report.click();
  await readyReader(page, "Speed report");
  await expect(report.locator(".shell-docs-mark")).toHaveCount(0);
  const sent = await page.evaluate(() => window.__fake.calls.filter(([cmd]) => cmd === "library_open").map(([, args]) => args));
  expect(sent).toEqual([{ id: "speed-report" }]);

  await panel(page).getByRole("button", { name: "Unread" }).click();
  await expect(titles(page)).toHaveText(["Engine plan"]);
  await panel(page).getByRole("button", { name: "Mark all as read" }).click();
  await expect(panel(page)).toContainText("Nothing new or changed since you last looked.");
  // A document without a title is listed by its file name.
  await panel(page).getByRole("button", { name: "All", exact: true }).click();
  await expect(titles(page)).toHaveText(["Speed report", "notes.md", "Engine plan", "<img src=x onerror=alert(1)> plan"]);
});

test("searches while typing, shows the matching line and works from the keyboard", async ({ page }) => {
  await open(page, { on: true, hits: HITS, lines: { "engine-plan": [["The ", false], ["engine", true], [" <b>stays</b> small.", false]] } });
  await page.keyboard.press("Control+Shift+F");
  await expect(titles(page)).toHaveCount(3);
  await box(page).fill("engine");
  await expect(titles(page)).toHaveText(["Engine plan"]);
  await expect(panel(page).getByRole("button", { name: "Unread" })).toBeHidden();
  await expect(panel(page).locator(".shell-docs-line")).toHaveText("The engine <b>stays</b> small.");
  await expect(panel(page).locator(".shell-docs-line mark")).toHaveText("engine");
  await box(page).press("ArrowDown");
  await expect(panel(page).getByRole("button", { name: /^Engine plan/ })).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(box(page)).toBeFocused();
  await box(page).fill("zebra");
  await expect(panel(page)).toContainText("No document has these words.");
  await box(page).press("Escape");
  await expect(titles(page)).toHaveCount(3);
});

test("is off until the reader turns it on, and turning it off asks first", async ({ page }) => {
  await open(page, { on: false, hits: HITS });
  await page.keyboard.press("Control+Shift+F");
  const on = panel(page).getByRole("button", { name: "Turn on" });
  await expect(on).toBeFocused();
  await expect(panel(page)).toContainText("Nothing is sent anywhere");
  await on.click();
  await expect(box(page)).toBeFocused();
  await expect(titles(page)).toHaveCount(3);
  page.once("dialog", dialog => void dialog.dismiss());
  await panel(page).getByRole("button", { name: "Turn off" }).click();
  await expect(box(page)).toBeVisible();
  page.once("dialog", dialog => void dialog.accept());
  await panel(page).getByRole("button", { name: "Turn off" }).click();
  await expect(on).toBeFocused();
  expect(await page.evaluate(() => window.__fake.index.on)).toBe(false);
});

test("follows the index: progress while it reads, then the new document", async ({ page }) => {
  await open(page, { on: true, hits: Array.from({ length: 40 }, (_, n) => hit(`audit-${n}`, `Audit ${n}`, n + 1, { report: true })) });
  await page.evaluate(() => Object.assign(window.__fake.index, { indexing: true, done: 50, total: 1_200 }));
  await page.keyboard.press("Control+Shift+F");
  await expect(panel(page).getByRole("status")).toHaveText(/Reading 50 of 1.?200 changed files…/);
  await expect(titles(page)).toHaveCount(40);
  await expect(panel(page).getByRole("status")).toBeInViewport({ ratio: 1 }); // not below the long list
  await page.evaluate(added => {
    const index = window.__fake.index;
    index.hits.push(added);
    Object.assign(index, { indexing: false, version: index.version + 1 });
  }, hit("fresh-audit", "Fresh audit", 0, { report: true, mark: "new" }));
  await expect(titles(page).first()).toHaveText("Fresh audit", { timeout: 10_000 });
  await expect(panel(page).getByRole("status")).toHaveText("");
});

test("says what is missing when no folder is pinned", async ({ page }) => {
  await open(page, { on: true, hits: [] }, { projects: [] });
  await page.keyboard.press("Control+Shift+F");
  await expect(panel(page)).toContainText("Add a folder that holds your projects");
  await expect(panel(page).getByRole("button", { name: "Add a folder…" })).toBeVisible();
});

test("a long title and its matching line wrap to their clamps instead of being cut on one line", async ({ page }) => {
  const long = "A very long report title that keeps going and going to see how the panel wraps or cuts it";
  const words = "the report stays small and fast and the report keeps its memory low while the indexer reads every folder";
  await open(page, { on: true, hits: [hit("long", long, 1, { report: true, mark: "new" })], lines: { long: [[`${words} `, false], ["report", true], [` ${words}`, false]] } });
  await page.setViewportSize({ width: 640, height: 900 });
  await page.keyboard.press("Control+Shift+F");
  const measure = (selector: string) => panel(page).locator(selector).first().evaluate(el => ({
    lines: Math.round(el.clientHeight / parseFloat(getComputedStyle(el).lineHeight)), cut: el.scrollWidth > el.clientWidth + 1,
  }));
  await expect(titles(page)).toHaveText([long]);
  // Buttons in the reader are nowrap; one cut line hid the rest of the title with no ellipsis.
  expect(await measure(".shell-docs-title")).toEqual({ lines: 2, cut: false });
  await box(page).fill("report");
  await expect(panel(page).locator(".shell-docs-line")).toBeVisible();
  expect(await measure(".shell-docs-line")).toEqual({ lines: 3, cut: false });
});
