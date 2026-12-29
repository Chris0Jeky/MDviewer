import { chromium, expect, test, type BrowserContext, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";

/** A copy waits five seconds after the one before it, which is as long as `expect.poll` waits by default. */
const eventually = expect.configure({ timeout: 15_000 }).poll;

/**
 * Copies of unsaved text in the web app (#197, docs/design/WEB_RECOVERY.md): after a reload, a closed
 * tab or a killed browser the text is offered; saving, discarding and turning off delete it.
 */
const DAY = 24 * 60 * 60 * 1000;
const editor = (page: Page) => page.locator("#editor-input");
const notice = (page: Page) => page.locator(".recovery-notice");
const panel = (page: Page) => page.locator(".recovered-work");
const line = (page: Page) => page.locator(".workspace-privacy");
const off = (page: Page) => page.getByRole("button", { name: "Turn off and delete" });

async function visit(page: Page): Promise<void> {
  // "Leave this page?" is asked while text is unsaved: yes.
  page.on("dialog", dialog => { void dialog.accept(); });
  await page.goto("/");
  await expect(line(page)).toContainText("Unsaved text is kept in this browser");
}
/** The texts and names stored in this browser, read without the app. */
function stored(page: Page): Promise<{ names: string[]; texts: string[]; settings: unknown[] }> {
  return page.evaluate(() => new Promise((resolve, reject) => {
    const open = indexedDB.open("mdviewer.recovery.v1");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction(["copies", "texts", "settings"]);
      const [copies, texts, settings] = [tx.objectStore("copies").getAll(), tx.objectStore("texts").getAll(), tx.objectStore("settings").getAll()];
      tx.oncomplete = () => { db.close(); resolve({ names: copies.result.map(copy => copy.name), texts: texts.result, settings: settings.result }); };
    };
  }));
}
const texts = async (page: Page): Promise<string[]> => (await stored(page)).texts.sort();
async function openFile(page: Page, name: string, text: string): Promise<void> {
  await page.locator("input[type=file]").setInputFiles({ name, mimeType: "text/markdown", buffer: Buffer.from(text) });
  await expect(editor(page)).toHaveValue(text);
}
async function secondTab(context: BrowserContext): Promise<Page> {
  const page = await context.newPage();
  await visit(page);
  return page;
}

test("typed text is offered after a reload, restored, and kept until it is saved", async ({ page }) => {
  await visit(page);
  await expect(notice(page)).toBeHidden();
  await editor(page).fill("# Draft\n\nnot saved anywhere");
  await expect(notice(page)).toContainText("stays until you save the text or delete the copy");
  await notice(page).getByRole("button", { name: "OK" }).click();
  await expect(notice(page)).toBeHidden();
  await eventually(() => texts(page)).toEqual(["# Draft\n\nnot saved anywhere"]);

  await page.reload();
  await expect(panel(page)).toContainText("Untitled.md");
  // Nothing opens without asking.
  await expect(editor(page)).toHaveValue("");
  await panel(page).getByRole("button", { name: "Restore Untitled.md" }).click();
  await expect(editor(page)).toHaveValue("# Draft\n\nnot saved anywhere");
  await expect(panel(page)).toBeHidden();
  await expect(page.locator("#document-select, .toolbar-select").first()).toContainText("Untitled (recovered).md");

  // Not saved yet, so another reload offers it again.
  await page.reload();
  await panel(page).getByRole("button", { name: /^Restore/ }).click();
  await expect(editor(page)).toHaveValue("# Draft\n\nnot saved anywhere");
  await expect(notice(page)).toBeHidden();

  const download = page.waitForEvent("download");
  await page.locator("[data-document-command='save']").click();
  expect(await readFile(await (await download).path(), "utf8")).toBe("# Draft\n\nnot saved anywhere");
  await eventually(() => stored(page)).toMatchObject({ names: [], texts: [] });
  await page.reload();
  await expect(line(page)).toContainText("Unsaved text is kept");
  await expect(panel(page)).toBeHidden();
});

test("a file that was only opened is not copied; an edit is, and it is offered beside newer text", async ({ page }) => {
  await visit(page);
  await openFile(page, "notes.md", "# Notes\n");
  await page.waitForTimeout(1500);
  expect(await texts(page)).toEqual([]);
  await expect(notice(page)).toBeHidden();
  await editor(page).fill("# Notes\n\nedited");
  await eventually(() => texts(page)).toEqual(["# Notes\n\nedited"]);
  await page.reload();
  await expect(panel(page)).toContainText("notes.md");
  // The file was changed elsewhere and is opened again: Restore adds a document, it replaces nothing.
  await openFile(page, "notes.md", "# Notes\n\nnewer");
  await panel(page).getByRole("button", { name: "Restore notes.md" }).click();
  await expect(editor(page)).toHaveValue("# Notes\n\nedited");
  await expect(page.locator(".workspace-session-status")).toHaveText("2 documents open");
});

test("Later puts the panel away until it is asked for, and a file that was emptied is offered too", async ({ page }) => {
  await visit(page);
  await openFile(page, "notes.md", "# Notes\n");
  await editor(page).fill("");
  await eventually(() => texts(page)).toEqual([""]);
  await page.reload();
  const show = page.getByRole("button", { name: "Show recovered work" });
  await expect(panel(page)).toContainText("notes.md");
  await expect(show).toBeHidden();
  await panel(page).getByRole("button", { name: "Decide later" }).click();
  await expect(panel(page)).toBeHidden();
  await show.click();
  // Restored, the empty text is still unsaved: its copy stays.
  await panel(page).getByRole("button", { name: /^Restore/ }).click();
  await expect(show).toBeHidden();
  await page.waitForTimeout(1500);
  expect(await texts(page)).toEqual([""]);
  await page.reload();
  await panel(page).getByRole("button", { name: /^Discard/ }).click();
  await eventually(() => texts(page)).toEqual([]);
});

test("Discard and closing a document delete its copy", async ({ page }) => {
  await visit(page);
  await editor(page).fill("one");
  await eventually(() => texts(page)).toEqual(["one"]);
  await page.reload();
  await panel(page).getByRole("button", { name: /^Discard/ }).click();
  await eventually(() => texts(page)).toEqual([]);
  await editor(page).fill("two");
  await eventually(() => texts(page)).toEqual(["two"]);
  await page.getByRole("button", { name: /^Close/ }).first().click();
  await eventually(() => texts(page)).toEqual([]);
  // Undo close brings the text back, and with it the copy.
  await page.getByRole("button", { name: "Undo close" }).click();
  await eventually(() => texts(page)).toEqual(["two"]);
});

test("Turn off and delete works from the notice and from the toolbar, in every tab, and stays off", async ({ page, context }) => {
  await visit(page);
  const other = await secondTab(context);
  await other.locator("#editor-input").fill("in the other tab");
  await eventually(() => texts(page)).toEqual(["in the other tab"]);
  await editor(page).fill("in this tab");
  await eventually(() => texts(page)).toEqual(["in the other tab", "in this tab"]);
  await notice(page).getByRole("button", { name: "Turn off and delete" }).click();
  await expect(line(page)).toContainText("Unsaved text is not kept");
  await expect(line(other)).toContainText("Unsaved text is not kept");
  await other.locator("#editor-input").fill("typed after");
  await editor(page).fill("typed after too");
  await page.waitForTimeout(2500);
  expect(await stored(page)).toMatchObject({ names: [], texts: [] });
  await page.reload();
  await expect(line(page)).toContainText("Unsaved text is not kept");
  await expect(panel(page)).toBeHidden();

  await page.getByRole("button", { name: "Keep unsaved text" }).click();
  await expect(line(page)).toContainText("Unsaved text is kept in this browser");
  await expect(line(other)).toContainText("Unsaved text is kept in this browser");
  await eventually(() => texts(page)).toEqual(["typed after"]);
  await off(page).click();
  await eventually(() => texts(page)).toEqual([]);
});

test("two tabs edit the same file: each keeps its own copy, and only the closed one is offered", async ({ page, context }) => {
  await visit(page);
  await openFile(page, "same.md", "# Same\n");
  await editor(page).fill("# Same\n\nfirst tab");
  const second = await secondTab(context);
  await openFile(second, "same.md", "# Same\n");
  await second.locator("#editor-input").fill("# Same\n\nsecond tab");
  await eventually(() => texts(page)).toEqual(["# Same\n\nfirst tab", "# Same\n\nsecond tab"]);
  // Both tabs show the notice; one answer is enough.
  await expect(notice(second)).toBeVisible();
  await notice(page).getByRole("button", { name: "OK" }).click();
  await expect(notice(second)).toBeHidden();
  await second.close({ runBeforeUnload: false });
  const third = await secondTab(context);
  await expect(panel(third).locator("li")).toHaveCount(1);
  await panel(third).getByRole("button", { name: "Restore same.md" }).click();
  await expect(third.locator("#editor-input")).toHaveValue("# Same\n\nsecond tab");
  await expect(editor(page)).toHaveValue("# Same\n\nfirst tab");
  await eventually(() => texts(page)).toEqual(["# Same\n\nfirst tab", "# Same\n\nsecond tab"]);
});

test("a killed browser offers the text at the next start", async ({ baseURL }, info) => {
  test.slow(); // Two cold browser starts.
  const profile = info.outputPath("profile");
  const launch = () => chromium.launchPersistentContext(profile, { baseURL });
  let context = await launch();
  let page = context.pages()[0]!;
  await visit(page);
  await editor(page).fill("typed before the kill");
  await eventually(() => texts(page)).toEqual(["typed before the kill"]);
  const session = await context.browser()?.newBrowserCDPSession().catch(() => null)
    ?? await context.newCDPSession(page);
  const { processInfo } = await session.send("SystemInfo.getProcessInfo" as never) as { processInfo: Array<{ id: number }> };
  const running = () => processInfo.filter(({ id }) => { try { return process.kill(id, 0); } catch { return false; } }).length;
  // The whole browser ends at once: no unload, no flush.
  const ended = context.waitForEvent("close");
  void session.send("Browser.crash" as never).catch(() => undefined);
  await ended;
  // Its other processes end a moment later. A new browser on the same profile before that gets storage that never answers.
  await eventually(running).toBe(0);
  context = await launch();
  page = context.pages()[0]!;
  await visit(page);
  await panel(page).getByRole("button", { name: "Restore Untitled.md" }).click();
  await expect(editor(page)).toHaveValue("typed before the kill");
  await context.close();
});

test("old copies are offered until each is restored or discarded, and make room when the space is full", async ({ page }) => {
  await visit(page);
  for (const text of ["first old text", "second old text", "third old text"]) {
    await editor(page).fill(text);
    await eventually(async () => (await texts(page)).includes(text)).toBe(true);
    await page.reload();
    await expect(panel(page)).toContainText("Untitled.md");
  }
  await page.goto("about:blank");
  await page.clock.install({ time: Date.now() + 400 * DAY });
  await page.goto("/");
  const row = panel(page).locator("li");
  await expect(row).toHaveCount(3);
  await expect(row.first()).toContainText(/ 20\d\d, .*Over a week old/);
  await page.screenshot({ path: test.info().outputPath("old-copies.png") });

  // The space is full: it says so, says what to do, and nothing old goes.
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function () { throw new DOMException("full", "QuotaExceededError"); };
    const remove = IDBObjectStore.prototype.delete;
    let refuse = true;
    IDBObjectStore.prototype.delete = function (this: IDBObjectStore, key) {
      if (refuse) { refuse = false; throw new DOMException("no", "UnknownError"); }
      IDBObjectStore.prototype.put = put;
      return remove.call(this, key);
    };
  });
  await editor(page).fill("new text");
  await page.clock.runFor(10_000);
  await expect(line(page)).toContainText("discard those you do not need under Recovered work");
  expect(await texts(page)).toEqual(["first old text", "second old text", "third old text"]);
  await page.screenshot({ path: test.info().outputPath("full.png") });
  // The first Discard is refused: the copy stays on offer. The second one works, and copying goes on by itself.
  await row.first().getByRole("button", { name: /^Discard/ }).click();
  await expect(line(page)).toContainText("this browser refused");
  await expect(row).toHaveCount(3);
  await row.first().getByRole("button", { name: /^Discard/ }).click();
  await page.clock.runFor(10_000);
  await eventually(() => texts(page)).toEqual(["new text", "second old text", "third old text"]);
  await expect(line(page)).toContainText("Unsaved text is kept in this browser");

  // The storage refuses Restore: the copy is not called gone, and it opens once there is room.
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function () { IDBObjectStore.prototype.put = put; throw new DOMException("full", "QuotaExceededError"); };
  });
  await row.first().getByRole("button", { name: /^Restore/ }).click();
  await expect(page.getByText("The copy is still here")).toBeVisible();
  await expect(row).toHaveCount(2);
  await row.first().getByRole("button", { name: /^Restore/ }).click();
  await expect(editor(page)).toHaveValue("second old text");
  await panel(page).getByRole("button", { name: "Discard Untitled.md" }).click();
  await expect(panel(page)).toBeHidden();
  await eventually(() => texts(page)).toEqual(["new text", "second old text"]);
});

test("Restore after a newer MDviewer took the storage says so and offers nothing it cannot open", async ({ page }) => {
  await visit(page);
  await editor(page).fill("kept text");
  await eventually(() => texts(page)).toEqual(["kept text"]);
  await page.reload();
  await expect(panel(page)).toContainText("Untitled.md");
  await page.evaluate(() => new Promise<void>((resolve, reject) => {
    const open = indexedDB.open("mdviewer.recovery.v1", 99);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => { open.result.close(); resolve(); };
  }));
  await panel(page).getByRole("button", { name: /^Restore/ }).click();
  await expect(line(page)).toContainText("does not let MDviewer keep copies");
  await expect(panel(page)).toBeHidden();
  expect(await texts(page)).toEqual(["kept text"]);
});

test("blocked storage says so and leaves editing alone", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, "indexedDB", { get() { throw new DOMException("blocked", "SecurityError"); } });
  });
  await page.goto("/");
  await expect(line(page)).toContainText("does not let MDviewer keep copies");
  await editor(page).fill("# Still works");
  await expect(page.locator("#paged-output")).toContainText("Still works");
  await expect(notice(page)).toBeHidden();
});

test("full storage says so, keeps the last copy and recovers with Try again", async ({ page }) => {
  await visit(page);
  await editor(page).fill("small");
  await eventually(() => texts(page)).toEqual(["small"]);
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function () { throw new DOMException("full", "QuotaExceededError"); };
    (window as unknown as { free(): void }).free = () => { IDBObjectStore.prototype.put = put; };
  });
  await editor(page).fill("small and more");
  // The failed copy is tried five seconds after "small" was stored, which is the whole default wait.
  await expect(line(page)).toContainText("no room for more copies", { timeout: 15_000 });
  expect(await texts(page)).toEqual(["small"]);
  await editor(page).fill("small and more again");
  await expect(page.locator("#paged-output")).toContainText("small and more again");
  await page.evaluate(() => (window as unknown as { free(): void }).free());
  await page.getByRole("button", { name: "Try again" }).click();
  await eventually(() => texts(page)).toEqual(["small and more again"]);
  await expect(line(page)).toContainText("Unsaved text is kept in this browser");
});
