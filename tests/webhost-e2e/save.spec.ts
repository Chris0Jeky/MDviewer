import type { Page } from "@playwright/test";
import { test, expect, documentTabs, readFile, readyReader, writeFile } from "../desktop-e2e/helpers";
import { linkedDocument, longDocument } from "../helpers/pdfCorpus";

/**
 * Open and Save on the browser host (web parity W1). In Chromium the files are real
 * `FileSystemFileHandle`s from the origin private file system: the OS pickers cannot be driven
 * headless, so a test-only override of `showOpenFilePicker`/`showSaveFilePicker` hands the app
 * OPFS handles. The app then reads, compares and writes them through the same API calls a
 * user-picked file gets (`getFile`, `createWritable`). Firefox has no picker API and proves the
 * fallback: a file input to open, a download to save, and nothing written in place. The shared
 * fixture (`../desktop-e2e/helpers.ts`, `installPickers`) installs the override in Chromium.
 */

/** `text` (LF) in a file's conventions, as an editor of that file would write it. */
function encode(text: string, encoding: "utf-8" | "utf-8-bom" | "utf-16le" | "utf-16be", eol: "\n" | "\r\n" | "\r"): Buffer {
  const body = text.replace(/\n/g, eol);
  if (encoding === "utf-8") return Buffer.from(body, "utf8");
  if (encoding === "utf-8-bom") return Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(body, "utf8")]);
  const le = Buffer.from(body, "utf16le");
  if (encoding === "utf-16le") return Buffer.concat([Buffer.from([0xff, 0xfe]), le]);
  const be = Buffer.from(le);
  be.swap16();
  return Buffer.concat([Buffer.from([0xfe, 0xff]), be]);
}

async function openPicked(page: Page, name: string, heading: string): Promise<void> {
  await page.evaluate(name => { window.__pick = [name]; }, name);
  await page.keyboard.press("Control+O");
  await readyReader(page, heading);
}

async function appendInEdit(page: Page, text: string): Promise<void> {
  await page.keyboard.press("Control+e");
  const input = page.locator("#reader-edit #editor-input");
  await expect(input).toBeFocused();
  await page.keyboard.press("Control+End");
  await page.keyboard.insertText(text);
}

test.describe("Chromium: the file the user picked", () => {
  test.skip(({ browserName }) => browserName !== "chromium", "File System Access API");

  const CASES = [
    ["utf-8", "\n"], ["utf-8-bom", "\r\n"], ["utf-16le", "\r\n"], ["utf-16be", "\n"], ["utf-8", "\r"],
  ] as const;
  for (const [encoding, eol] of CASES) {
    test(`Ctrl+S writes exactly the edit back, keeping ${encoding} and ${JSON.stringify(eol)}`, async ({ page }) => {
      const name = `round-${encoding}-${eol.length}${eol === "\r" ? "cr" : ""}.md`;
      const before = "# Café notes\n\nBody \u{1f4c4}.\n";
      await writeFile(page, name, encode(before, encoding, eol));
      await openPicked(page, name, "Café notes");
      await expect(page.locator("#reader-save-state")).toHaveText("Saved");
      await appendInEdit(page, "Added line.");
      await expect(documentTabs(page)).toHaveText([`${name}, unsaved changes`]);
      await page.keyboard.press("Control+s");
      await expect(page.locator("#reader-save-state")).toHaveText("Saved");
      expect((await readFile(page, name)).equals(encode(`${before}Added line.`, encoding, eol))).toBe(true);
      await expect(documentTabs(page)).toHaveText([name]);
    });
  }

  test("an outside change is never overwritten: Save refuses and the file keeps the other program's bytes", async ({ page }) => {
    await writeFile(page, "shared.md", Buffer.from("# Shared\n\nMine.\n"));
    await openPicked(page, "shared.md", "Shared");
    await writeFile(page, "shared.md", Buffer.from("# Shared\n\nTheirs.\n"));
    await appendInEdit(page, "Typed.");
    await page.keyboard.press("Control+s");
    await expect(page.locator("#reader-notice")).toContainText("changed on disk since MDviewer last read or saved it. Nothing was written");
    expect((await readFile(page, "shared.md")).toString()).toBe("# Shared\n\nTheirs.\n");
    await expect(documentTabs(page)).toHaveText(["shared.md, unsaved changes"]);
  });

  test("Save on a new note asks where, writes UTF-8 with LF and binds the file", async ({ page }) => {
    await page.evaluate(() => { window.__saveAs = "plan.md"; });
    await page.keyboard.press("Control+n");
    await expect(page.locator("#reader-edit #editor-input")).toBeFocused();
    await page.keyboard.insertText("# Plan\n\nFirst.\n");
    await page.keyboard.press("Control+s");
    await expect(documentTabs(page)).toHaveText(["plan.md"]);
    expect((await readFile(page, "plan.md")).toString()).toBe("# Plan\n\nFirst.\n");
    // Bound now: the next Ctrl+S writes in place without asking.
    await page.evaluate(() => { window.__saveAs = null; });
    await page.keyboard.insertText("Second.\n");
    await page.keyboard.press("Control+s");
    await expect(page.locator("#reader-save-state")).toHaveText("Saved");
    expect((await readFile(page, "plan.md")).toString()).toBe("# Plan\n\nFirst.\nSecond.\n");
  });

  test("a checkbox on a bound file is written back byte-exact at once, and Undo restores the bytes", async ({ page }) => {
    const before = encode("# Tasks\n\n- [ ] Write the plan\n- [ ] Ship it\n", "utf-16le", "\r\n");
    await writeFile(page, "tasks.md", before);
    await openPicked(page, "tasks.md", "Tasks");
    await page.locator("#reader-document").getByRole("checkbox", { name: /Write the plan/ }).click();
    await expect.poll(async () => (await readFile(page, "tasks.md")).equals(encode("# Tasks\n\n- [x] Write the plan\n- [ ] Ship it\n", "utf-16le", "\r\n"))).toBe(true);
    await expect(documentTabs(page)).toHaveText(["tasks.md"]); // written, not dirty
    await page.getByRole("button", { name: "Undo", exact: true }).click();
    await expect.poll(async () => (await readFile(page, "tasks.md")).equals(before)).toBe(true);
  });

  test("follows the file: an outside change appears in the reader, and with unsaved edits it asks first (W3)", async ({ page }) => {
    await writeFile(page, "live.md", Buffer.from("# Live\n\nFirst version.\n"));
    await openPicked(page, "live.md", "Live");
    // Clean: another program's write is read and patched in, within a couple of seconds.
    await writeFile(page, "live.md", Buffer.from("# Live\n\nSecond version.\n"));
    await expect(page.locator("#reader-document p")).toHaveText("Second version.", { timeout: 5_000 });
    await expect(documentTabs(page)).toHaveText(["live.md"]);
    // Dirty: the edits are kept and the conflict bar asks; Reload takes the file.
    await appendInEdit(page, "Typed.");
    await writeFile(page, "live.md", Buffer.from("# Live\n\nThird version.\n"));
    const bar = page.locator(".file-conflict").first();
    await expect(bar).toContainText("live.md changed on disk. Your edits are kept until you choose.", { timeout: 5_000 });
    await expect(page.locator("#reader-edit #editor-input")).toHaveValue("# Live\n\nSecond version.\nTyped.");
    // Save refuses while the outside change is not taken.
    await page.keyboard.press("Control+s");
    expect((await readFile(page, "live.md")).toString()).toBe("# Live\n\nThird version.\n");
    page.once("dialog", dialog => { void dialog.accept(); });
    await bar.getByRole("button", { name: "Reload" }).click();
    await expect(page.locator("#reader-document p")).toHaveText("Third version.");
  });

  test("picking a file that is already open shows its tab: no second tab, unsaved text kept", async ({ page }) => {
    await writeFile(page, "again.md", Buffer.from("# Again\n\nFirst.\n"));
    await writeFile(page, "other.md", Buffer.from("# Other\n"));
    await openPicked(page, "again.md", "Again");
    await openPicked(page, "other.md", "Other");
    await expect(documentTabs(page)).toHaveText(["again.md", "other.md"]);
    await openPicked(page, "again.md", "Again");
    await expect(documentTabs(page)).toHaveText(["again.md", "other.md"]);
    await expect(documentTabs(page).first()).toHaveAttribute("aria-selected", "true");

    // With unsaved text: the tab shows and the text stays; a file of the same name elsewhere is another file.
    await appendInEdit(page, "Typed.");
    await page.keyboard.press("Control+e");
    await expect(page.locator("#reader-edit")).toBeHidden();
    await openPicked(page, "other.md", "Other");
    await expect(documentTabs(page)).toHaveText(["again.md, unsaved changes", "other.md"]);
    await openPicked(page, "again.md", "Again");
    await expect(documentTabs(page)).toHaveText(["again.md, unsaved changes", "other.md"]);
    await expect(documentTabs(page).first()).toHaveAttribute("aria-selected", "true");
    await expect(page.locator("#reader-document")).toContainText("Typed.");
  });

  test("picking an open file whose text changed on disk shows its tab with the newer text", async ({ page }) => {
    await writeFile(page, "news.md", Buffer.from("# News\n\nFirst.\n"));
    await openPicked(page, "news.md", "News");
    await writeFile(page, "news.md", Buffer.from("# News\n\nSecond.\n"));
    await openPicked(page, "news.md", "News");
    await expect(documentTabs(page)).toHaveText(["news.md"]);
    await expect(page.locator("#reader-document p")).toHaveText("Second.");
  });

  test("picking a PDF that is already open shows its tab: no second tab, page changes kept, newer bytes taken", async ({ page }) => {
    const pick = async (name: string): Promise<void> => {
      await page.evaluate(name => { window.__pick = [name]; }, name);
      await page.keyboard.press("Control+O");
    };
    const pages = page.locator("#reader-pdf .pdf-view .pdf-page");
    await writeFile(page, "paper.pdf", Buffer.from(linkedDocument()));
    await writeFile(page, "notes.md", Buffer.from("# Notes\n"));
    await pick("paper.pdf");
    await expect(pages).toHaveCount(2);
    await openPicked(page, "notes.md", "Notes");
    await pick("paper.pdf");
    await expect(page.locator("#reader-pdf")).toBeVisible();
    await expect(page.getByRole("tab", { name: "paper.pdf" })).toHaveAttribute("aria-selected", "true");
    await expect(documentTabs(page)).toHaveText(["notes.md", "paper.pdf"]);

    // The file changed on disk and the tab has nothing unsaved: the same tab, the new pages.
    await writeFile(page, "paper.pdf", Buffer.from(await longDocument(3, 2)));
    await pick("paper.pdf");
    await expect(pages).toHaveCount(3);
    await expect(documentTabs(page)).toHaveText(["notes.md", "paper.pdf"]);

    // With a page turned and not saved, the tab keeps it.
    const view = page.locator("#reader-pdf .pdf-view");
    await view.getByRole("button", { name: "Page thumbnails" }).click();
    await view.locator(".pdf-thumb").first().click();
    await view.getByRole("toolbar", { name: "Pages" }).getByRole("button", { name: "Rotate right" }).click();
    await expect(pages.first()).toHaveCSS("width", "792px");
    await openPicked(page, "notes.md", "Notes");
    await pick("paper.pdf");
    await expect(page.locator("#reader-pdf")).toBeVisible();
    await expect(pages.first()).toHaveCSS("width", "792px");
    await expect(documentTabs(page)).toHaveText(["notes.md", "paper.pdf, unsaved changes"]);
  });

  test("a canceled picker opens nothing and reports nothing", async ({ page }) => {
    await page.keyboard.press("Control+O");
    await page.waitForTimeout(300); // nothing should happen; give it the chance to
    await expect(page.locator("#reader-notice")).toBeHidden();
    await expect(documentTabs(page)).toHaveCount(0);
  });
});

test.describe("Firefox: no picker API, so a copy", () => {
  test.skip(({ browserName }) => browserName !== "firefox", "fallback path");

  test("opens through the file input and saves a downloaded copy, never in place", async ({ page }) => {
    const chooser = page.waitForEvent("filechooser");
    await page.keyboard.press("Control+O");
    await (await chooser).setFiles([{ name: "notes.md", mimeType: "text/markdown", buffer: Buffer.from("# Notes\r\n\r\nText.\r\n") }]);
    await readyReader(page, "Notes");
    await expect(page.locator("#reader-save-state")).toHaveText("In memory");
    const download = page.waitForEvent("download");
    await page.keyboard.press("Control+s");
    expect((await download).suggestedFilename()).toBe("notes.md");
  });

  test("a PDF chosen again, the same name and bytes, shows its tab", async ({ page }) => {
    const choose = async (name: string, bytes: Uint8Array): Promise<void> => {
      const chooser = page.waitForEvent("filechooser");
      await page.keyboard.press("Control+O");
      await (await chooser).setFiles([{ name, mimeType: "application/pdf", buffer: Buffer.from(bytes) }]);
    };
    await choose("paper.pdf", linkedDocument());
    await expect(page.locator("#reader-pdf .pdf-view .pdf-page")).toHaveCount(2);
    await choose("other.pdf", await longDocument(3, 2));
    await expect(page.locator("#reader-pdf .pdf-view .pdf-page")).toHaveCount(3);
    await choose("paper.pdf", linkedDocument());
    await expect(page.getByRole("tab", { name: "paper.pdf" })).toHaveAttribute("aria-selected", "true");
    await expect(documentTabs(page)).toHaveText(["paper.pdf", "other.pdf"]);
  });
});
