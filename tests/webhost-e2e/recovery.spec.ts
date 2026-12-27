import type { Page } from "@playwright/test";
import { test, expect, documentTabs, moreMenu, openPdf, readFile, readyReader, writeFile } from "../desktop-e2e/helpers";

/** A copy waits five seconds after the one before it, which is as long as `expect.poll` waits by default. */
const eventually = expect.configure({ timeout: 15_000 }).poll;

/** Copies of unsaved text in the web shell (#197, docs/design/WEB_RECOVERY.md), in Chromium and Firefox. */
const panel = (page: Page) => page.locator(".recovered-work");
const notice = (page: Page) => page.locator(".recovery-notice");
const input = (page: Page) => page.locator("#reader-edit #editor-input");
const texts = (page: Page): Promise<string[]> => page.evaluate(() => new Promise((resolve, reject) => {
  const open = indexedDB.open("mdviewer.recovery.v1");
  // The app has not made it yet: leave that to the app.
  open.onupgradeneeded = () => { open.transaction!.abort(); };
  open.onerror = event => { event.preventDefault(); if (open.error?.name === "AbortError") resolve([]); else reject(open.error); };
  open.onsuccess = () => {
    const all = open.result.transaction("texts").objectStore("texts").getAll();
    all.onsuccess = () => { open.result.close(); resolve(all.result.sort()); };
  };
}));
async function reload(page: Page): Promise<void> {
  page.once("dialog", dialog => { void dialog.accept(); });
  await page.reload();
}
/** Open a file the way this browser can, and type at its end. */
async function edit(page: Page, name: string, text: string, typed: string): Promise<void> {
  if (test.info().project.name.includes("firefox")) {
    const chooser = page.waitForEvent("filechooser");
    await page.keyboard.press("Control+O");
    await (await chooser).setFiles([{ name, mimeType: "text/markdown", buffer: Buffer.from(text) }]);
  } else {
    await writeFile(page, name, Buffer.from(text));
    await page.evaluate(name => { window.__pick = [name]; }, name);
    await page.keyboard.press("Control+O");
  }
  await readyReader(page, "Notes");
  await page.keyboard.press("Control+e");
  await expect(input(page)).toBeFocused();
  await page.keyboard.press("Control+End");
  await page.keyboard.insertText(typed);
}

test("an edit survives a reload, opens beside the file, and Save ends its copy", async ({ page, browserName }) => {
  await edit(page, "notes.md", "# Notes\n\nText.\n", "Typed.");
  await expect(notice(page)).toContainText("in this browser");
  await notice(page).getByRole("button", { name: "OK" }).click();
  await eventually(() => texts(page)).toEqual(["# Notes\n\nText.\nTyped."]);
  await reload(page);
  await expect(panel(page)).toContainText("notes.md");
  await panel(page).getByRole("button", { name: "Restore notes.md" }).click();
  await expect(documentTabs(page).last()).toHaveText("notes (recovered).md, unsaved changes");
  await expect(page.locator("#reader-document")).toContainText("Typed.");
  if (browserName === "chromium") {
    // The file itself was never touched.
    expect((await readFile(page, "notes.md")).toString()).toBe("# Notes\n\nText.\n");
    await page.evaluate(() => { window.__saveAs = "kept.md"; });
    await page.keyboard.press("Control+Shift+S");
    await expect(page.locator("#reader-save-state")).toHaveText("Saved");
    expect((await readFile(page, "kept.md")).toString()).toBe("# Notes\n\nText.\nTyped.");
  } else {
    const download = page.waitForEvent("download");
    await page.keyboard.press("Control+s");
    await download;
  }
  await eventually(() => texts(page), { timeout: 15_000 }).toEqual([]);
});

test("More holds the off switch, which deletes the copies and stays off", async ({ page }) => {
  await edit(page, "notes.md", "# Notes\n\nText.\n", "Typed.");
  await eventually(() => texts(page)).toEqual(["# Notes\n\nText.\nTyped."]);
  await moreMenu(page, "Turn off and delete copies of unsaved text");
  await eventually(() => texts(page)).toEqual([]);
  await expect(notice(page)).toBeHidden();
  await input(page).focus();
  await page.keyboard.insertText(" More.");
  await page.waitForTimeout(2500);
  expect(await texts(page)).toEqual([]);
  await reload(page);
  await expect(page.locator("html")).toHaveAttribute("data-shell", "ready");
  await page.waitForTimeout(2000); // the panel would be there by now
  await expect(panel(page)).toBeHidden();
  await moreMenu(page, "Keep copies of unsaved text in this browser");
  await expect(page.locator("#reader-notice")).toContainText("Copies of unsaved text are on.");
});

test("an edit that is undone ends its copy, and the keep command is not offered while copies are on", async ({ page }) => {
  await edit(page, "notes.md", "# Notes\n\nText.\n", "Typed.");
  await eventually(() => texts(page)).toEqual(["# Notes\n\nText.\nTyped."]);
  // The palette belongs to reading.
  await page.keyboard.press("Control+e");
  await readyReader(page, "Notes");
  await page.keyboard.press("Control+k");
  await page.getByRole("combobox", { name: "Search commands, sections and files" }).fill("copies of unsaved text");
  await expect(page.getByRole("option", { name: "Turn off and delete copies of unsaved text" })).toBeVisible();
  await expect(page.getByRole("option", { name: "Keep copies of unsaved text" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await page.keyboard.press("Control+e");
  await input(page).fill("# Notes\n\nText.\n");
  await eventually(() => texts(page)).toEqual([]);
});

test("the notice leaves the find bar usable in a short window", async ({ page }) => {
  await page.setViewportSize({ width: 560, height: 420 });
  await page.goto("/desktop.html");
  await page.locator("html[data-shell='ready']").waitFor();
  await page.keyboard.press("Control+n");
  await openPdf(page);
  const source = page.locator("#editor-input");
  await source.fill("a cat");
  await expect(notice(page)).toBeVisible();
  await source.press("Control+h");
  await page.getByRole("searchbox", { name: "Find in Markdown" }).fill("cat");
  await page.getByRole("button", { name: "Close find", exact: true }).click();
  await expect(page.getByRole("searchbox", { name: "Find in Markdown" })).toBeHidden();
});

test("an update reload asks again when the text it promised to keep could not be stored", async ({ page }) => {
  await edit(page, "notes.md", "# Notes\n\nText.\n", "Typed.");
  await eventually(() => texts(page)).toEqual(["# Notes\n\nText.\nTyped."]);
  const asked: string[] = [];
  page.on("dialog", dialog => { asked.push(dialog.message()); void (asked.length === 1 ? dialog.accept() : dialog.dismiss()); });
  await page.evaluate(() => { IDBObjectStore.prototype.put = () => { throw new DOMException("full", "QuotaExceededError"); }; });
  await page.keyboard.insertText(" More.");
  await page.evaluate(() => { window.__mdviewerReloadForUpdate?.(); });
  await expect.poll(() => asked).toEqual([expect.stringContaining("offered again after the reload"), expect.stringContaining("could not be kept")]);
  await expect(input(page)).toHaveValue("# Notes\n\nText.\nTyped. More.");
});

test("an update reload with a second window open asks once and offers the text again", async ({ page }) => {
  const other = await page.context().newPage();
  await other.goto("/desktop.html");
  await other.locator("html[data-shell='ready']").waitFor();
  await other.keyboard.press("Control+n");
  await other.locator("#reader-edit #editor-input").fill("# Other window");
  await eventually(() => texts(page)).toEqual(["# Other window"]);
  await page.bringToFront();
  await edit(page, "notes.md", "# Notes\n\nText.\n", "Typed.");
  const asked: string[] = [];
  page.on("dialog", dialog => { if (dialog.type() === "confirm") asked.push(dialog.message()); void dialog.accept(); });
  const loaded = page.waitForEvent("load");
  await page.evaluate(() => { window.__mdviewerReloadForUpdate?.(); });
  await loaded;
  expect(asked).toEqual([expect.stringContaining("offered again after the reload")]);
  await expect(panel(page).locator("li")).toHaveCount(1);
  await expect(panel(page)).toContainText("notes.md");
});

test("a second window is offered only what a closed one left behind", async ({ page }) => {
  const other = await page.context().newPage();
  await other.goto("/desktop.html");
  await other.locator("html[data-shell='ready']").waitFor();
  await other.keyboard.press("Control+n");
  await other.locator("#reader-edit #editor-input").fill("# Other window");
  await eventually(() => texts(page)).toEqual(["# Other window"]);
  // Its tab is still open: nothing to offer.
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-shell", "ready");
  await page.bringToFront();
  await edit(page, "notes.md", "# Notes\n\nText.\n", "Typed.");
  await eventually(() => texts(page)).toEqual(["# Notes\n\nText.\nTyped.", "# Other window"]);
  await expect(panel(page)).toBeHidden();
  await other.close({ runBeforeUnload: false });
  await reload(page);
  await expect(panel(page).locator("li")).toHaveCount(2);
});
