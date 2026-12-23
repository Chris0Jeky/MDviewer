import type { Page } from "@playwright/test";
import { installFakeHost, fakeEntry, fakeCalls, fakeSavedExports } from "./fakeHost";
import { test, expect, readyReader } from "./helpers";
import { linkedDocument, longDocument } from "../helpers/pdfCorpus";
import { openPdf } from "../../src/pdf/engine";

/**
 * P1b: a PDF the Windows host opens (Library here; the picker and launch use the same batch) arrives
 * as `kind: "pdf"` with a PDF token. The shell fetches its bytes through `Host.readPdf`, shows it in a
 * PDF tab and releases the token on close. The fake answers at the IPC layer (`fakeHost.ts`); native
 * bounds and the separate PDF registry are proven by the Rust tests in `commands/pdf.rs`.
 */
async function open(page: Page): Promise<void> {
  await installFakeHost(page, {
    recent: [fakeEntry("r1", "linked.pdf", "C:\\work"), fakeEntry("r2", "notes.md", "C:\\work\\board")],
    texts: { r2: ["notes.md", "# Notes\n\nText."] },
    pdfs: { r1: ["linked.pdf", Buffer.from(linkedDocument()).toString("base64")] },
  });
  await page.goto("/desktop.html");
  await page.getByRole("button", { name: "Library and outline" }).click();
  await page.getByRole("tab", { name: "Library" }).click();
}

test("a natively opened PDF reads its bytes by token, shows in a tab and releases the token on close", async ({ page }) => {
  await open(page);
  const recent = page.locator("#shell-panel section", { has: page.getByRole("heading", { name: "Recent" }) });
  await recent.getByRole("button", { name: /^notes\.md/ }).click();
  await readyReader(page, "Notes");

  await recent.getByRole("button", { name: /^linked\.pdf/ }).click();
  await expect(page.locator("#reader-pdf .pdf-page")).toHaveCount(2);
  await expect(page.locator("#reader-pdf .pdf-text").first()).toContainText("Hello PDF world");
  await expect(page.getByRole("tab", { name: "linked.pdf" })).toHaveAttribute("aria-selected", "true");
  // The PDF never became a text document: no Edit, and no text command used its token.
  await expect(page.locator("#reader-edit-toggle")).toBeDisabled();
  const calls = await fakeCalls(page);
  expect(calls).toContain("read_pdf");
  expect(calls.filter(cmd => ["save_document", "patch_document", "read_document"].includes(cmd))).toEqual([]);

  await page.keyboard.press("Control+W");
  await expect(page.getByRole("tab", { name: "linked.pdf" })).toHaveCount(0);
  await readyReader(page, "Notes");
  expect(await fakeCalls(page)).toContain("release_pdf");
});

test("an edit, its undo history and view state survive switching PDF tabs; Save a copy includes the edit", async ({ page }) => {
  test.setTimeout(90_000);
  const book = await longDocument(3, 1);
  await installFakeHost(page, {
    recent: [fakeEntry("r1", "linked.pdf", "C:\\work"), fakeEntry("r2", "book.pdf", "C:\\work")],
    pdfs: {
      r1: ["linked.pdf", Buffer.from(linkedDocument()).toString("base64")],
      r2: ["book.pdf", Buffer.from(book).toString("base64")],
    },
  });
  await page.goto("/desktop.html");
  await page.getByRole("button", { name: "Library and outline" }).click();
  await page.getByRole("tab", { name: "Library" }).click();
  const recent = page.locator("#shell-panel section", { has: page.getByRole("heading", { name: "Recent" }) });
  const view = page.locator("#reader-pdf .pdf-view");
  const pagesBar = view.getByRole("toolbar", { name: "Pages" });

  await recent.getByRole("button", { name: /^linked\.pdf/ }).click();
  await expect(view.locator(".pdf-page")).toHaveCount(2);
  await pagesBar.getByRole("button", { name: "Rotate right" }).click();
  await expect(view.locator(".pdf-page").first()).toHaveCSS("width", "792px");
  await view.getByRole("button", { name: "Zoom in (Ctrl+=)" }).click();
  await expect(view.locator(".pdf-zoom-label")).toHaveText("110%");
  await expect(page.getByRole("tab", { name: /linked\.pdf/ })).toHaveAttribute("title", /unsaved changes/);

  // Open another PDF: the first tab's view is destroyed but its document and journal are kept.
  await recent.getByRole("button", { name: /^book\.pdf/ }).click();
  await expect(page.getByRole("tab", { name: /book\.pdf/ })).toHaveAttribute("aria-selected", "true");
  await expect(view.locator(".pdf-page")).toHaveCount(3);
  await expect(view.locator(".pdf-zoom-label")).toHaveText("100%");

  // Back to the first PDF: the rotation, zoom and undo/redo history are still there.
  await page.getByRole("tab", { name: /linked\.pdf/ }).click();
  await expect(view.locator(".pdf-page")).toHaveCount(2);
  await expect(view.locator(".pdf-zoom-label")).toHaveText("110%");
  await view.getByRole("button", { name: "Zoom out (Ctrl+-)" }).click();
  await expect(view.locator(".pdf-zoom-label")).toHaveText("100%");
  await expect(view.locator(".pdf-page").first()).toHaveCSS("width", "792px");
  await pagesBar.getByRole("button", { name: "Undo (Ctrl+Z)" }).click();
  await expect(view.locator(".pdf-page").first()).toHaveCSS("width", "612px");
  await pagesBar.getByRole("button", { name: "Redo (Ctrl+Y)" }).click();
  await expect(view.locator(".pdf-page").first()).toHaveCSS("width", "792px");

  // Save a copy of the edited tab; the saved file contains the rotation, not the original bytes.
  await pagesBar.getByRole("button", { name: "Save a copy…" }).click();
  await expect.poll(async () => (await fakeSavedExports(page)).length).toBe(1);
  const saved = Buffer.from((await fakeSavedExports(page))[0]!, "base64");
  const doc = await openPdf(new Uint8Array(saved));
  try {
    expect(doc.pageCount).toBe(2);
    expect(doc.pageSize(0)).toEqual({ width: 792, height: 612 });
    expect(doc.pageText(0)).toContain("Hello PDF world");
  } finally { doc.close(); }
});

/** Tokens the shell asked the host to release, in order. */
const releasedPdfs = (page: Page): Promise<string[]> => page.evaluate(() =>
  window.__fake.calls.filter(([cmd]) => cmd === "release_pdf").map(([, args]) => String(args.token).replace(/0+$/, "")));
const readPdfCalls = async (page: Page): Promise<number> => (await fakeCalls(page)).filter(cmd => cmd === "read_pdf").length;

/** Two PDFs and a note in the Library; returns the Recent section. */
async function openTwo(page: Page) {
  const book = await longDocument(3, 1);
  await installFakeHost(page, {
    recent: [fakeEntry("r1", "linked.pdf", "C:\\work"), fakeEntry("r2", "book.pdf", "C:\\work"), fakeEntry("r3", "notes.md", "C:\\work\\board")],
    texts: { r3: ["notes.md", "# Notes\n\nText."] },
    pdfs: {
      r1: ["linked.pdf", Buffer.from(linkedDocument()).toString("base64")],
      r2: ["book.pdf", Buffer.from(book).toString("base64")],
    },
  });
  await page.goto("/desktop.html");
  await page.getByRole("button", { name: "Library and outline" }).click();
  await page.getByRole("tab", { name: "Library" }).click();
  return page.locator("#shell-panel section", { has: page.getByRole("heading", { name: "Recent" }) });
}

test("a PDF that is already open shows its tab: no second tab, the new token is released", async ({ page }) => {
  const recent = await openTwo(page);
  const view = page.locator("#reader-pdf .pdf-view");
  await recent.getByRole("button", { name: /^linked\.pdf/ }).click();
  await expect(view.locator(".pdf-page")).toHaveCount(2);
  await recent.getByRole("button", { name: /^book\.pdf/ }).click();
  await expect(view.locator(".pdf-page")).toHaveCount(3);

  await recent.getByRole("button", { name: /^linked\.pdf/ }).click();
  await expect(page.getByRole("tab", { name: "linked.pdf" })).toHaveAttribute("aria-selected", "true");
  await expect(view.locator(".pdf-page")).toHaveCount(2);
  await expect(page.getByRole("tab", { name: /\.pdf$/ })).toHaveCount(2);
  expect(await readPdfCalls(page)).toBe(3);
  // The tab keeps the first open's capability; the second open's was released.
  expect(await releasedPdfs(page)).toEqual(["r1-3"]);

  // Closing it releases the capability it kept, and the other file's tab is untouched.
  await page.keyboard.press("Control+W");
  await expect(page.getByRole("tab", { name: "linked.pdf" })).toHaveCount(0);
  expect(await releasedPdfs(page)).toEqual(["r1-3", "r1-1"]);
});

test("reopening a PDF with unsaved page changes keeps the changes and reads nothing", async ({ page }) => {
  const recent = await openTwo(page);
  const view = page.locator("#reader-pdf .pdf-view");
  await recent.getByRole("button", { name: /^linked\.pdf/ }).click();
  await expect(view.locator(".pdf-page")).toHaveCount(2);
  await view.getByRole("toolbar", { name: "Pages" }).getByRole("button", { name: "Rotate right" }).click();
  await expect(view.locator(".pdf-page").first()).toHaveCSS("width", "792px");
  await recent.getByRole("button", { name: /^book\.pdf/ }).click();
  await expect(view.locator(".pdf-page")).toHaveCount(3);
  // The file also changed on disk: unsaved work still wins.
  await page.evaluate(async () => { window.__fake.pdfs.r1![1] = window.__fake.pdfs.r2![1]; });

  await recent.getByRole("button", { name: /^linked\.pdf/ }).click();
  await expect(page.getByRole("tab", { name: /linked\.pdf/ })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("tab", { name: /linked\.pdf/ })).toHaveAttribute("title", /unsaved changes/);
  await expect(view.locator(".pdf-page")).toHaveCount(2);
  await expect(view.locator(".pdf-page").first()).toHaveCSS("width", "792px");
  await expect(page.getByRole("tab", { name: /\.pdf/ })).toHaveCount(2);
  expect(await readPdfCalls(page)).toBe(2); // the two first opens; the third needed no bytes
  expect(await releasedPdfs(page)).toEqual(["r1-3"]);
});

test("reopening a clean PDF whose file changed puts the new version in the old tab's place", async ({ page }) => {
  const recent = await openTwo(page);
  const view = page.locator("#reader-pdf .pdf-view");
  await recent.getByRole("button", { name: /^linked\.pdf/ }).click();
  await expect(view.locator(".pdf-page")).toHaveCount(2);
  await recent.getByRole("button", { name: /^book\.pdf/ }).click();
  await expect(view.locator(".pdf-page")).toHaveCount(3);
  await page.evaluate(async () => { window.__fake.pdfs.r1![1] = window.__fake.pdfs.r2![1]; });

  await recent.getByRole("button", { name: /^linked\.pdf/ }).click();
  await expect(page.getByRole("tab", { name: "linked.pdf" })).toHaveAttribute("aria-selected", "true");
  await expect(view.locator(".pdf-page")).toHaveCount(3); // the new bytes: three pages, not two
  const names = await page.getByRole("tab", { name: /\.pdf$/ }).allTextContents();
  expect(names.map(name => name.trim())).toEqual(["linked.pdf", "book.pdf"]);
  expect(await releasedPdfs(page)).toEqual(["r1-1"]); // the old version's capability goes

  // Closing the replaced tab releases the new capability, not the old one again.
  await page.keyboard.press("Control+W");
  expect(await releasedPdfs(page)).toEqual(["r1-1", "r1-3"]);
});

test("a slow read of an open PDF does not take the view from a later choice", async ({ page }) => {
  const recent = await openTwo(page);
  const view = page.locator("#reader-pdf .pdf-view");
  await recent.getByRole("button", { name: /^linked\.pdf/ }).click();
  await expect(view.locator(".pdf-page")).toHaveCount(2);
  await recent.getByRole("button", { name: /^notes\.md/ }).click();
  await readyReader(page, "Notes");

  await page.evaluate(() => { window.__fake.pdfReadDelayMs = 700; });
  await recent.getByRole("button", { name: /^linked\.pdf/ }).click(); // slow read, same bytes
  await recent.getByRole("button", { name: /^notes\.md/ }).click(); // a later choice
  await readyReader(page, "Notes");
  await expect.poll(() => readPdfCalls(page)).toBe(2);
  await expect.poll(() => releasedPdfs(page)).toEqual(["r1-2"]);
  await page.waitForTimeout(300);
  await readyReader(page, "Notes");
  await expect(page.getByRole("tab", { name: "linked.pdf" })).toHaveAttribute("aria-selected", "false");
  await expect(page.getByRole("tab", { name: /\.pdf$/ })).toHaveCount(1);
});

test("at the tab limit an open PDF still reopens, and a new one is refused", async ({ page }) => {
  test.setTimeout(120_000);
  const bytes = Buffer.from(linkedDocument()).toString("base64");
  const ids = Array.from({ length: 17 }, (_, index) => `r${index + 1}`);
  await installFakeHost(page, {
    // The Recent list shows 15: the last two are pinned.
    recent: ids.slice(0, 15).map(id => fakeEntry(id, `file-${id}.pdf`, "C:\\work")),
    pinned: ids.slice(15).map(id => fakeEntry(id, `file-${id}.pdf`, "C:\\work")),
    pdfs: Object.fromEntries(ids.map(id => [id, [`file-${id}.pdf`, bytes]])),
  });
  await page.goto("/desktop.html");
  await page.getByRole("button", { name: "Library and outline" }).click();
  await page.getByRole("tab", { name: "Library" }).click();
  const recent = page.locator("#shell-panel");
  for (const id of ids.slice(0, 16)) {
    await recent.getByRole("button", { name: new RegExp(`^file-${id}\\.pdf`) }).click();
    await expect(page.getByRole("tab", { name: `file-${id}.pdf` })).toHaveAttribute("aria-selected", "true");
  }
  await expect(page.getByRole("tab", { name: /\.pdf$/ })).toHaveCount(16);

  await recent.getByRole("button", { name: /^file-r3\.pdf/ }).click();
  await expect(page.getByRole("tab", { name: "file-r3.pdf" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("tab", { name: /\.pdf$/ })).toHaveCount(16);

  await recent.getByRole("button", { name: /^file-r17\.pdf/ }).click();
  await expect(page.locator("#reader-status, [role=status]").filter({ hasText: "at most 16 PDFs" }).first()).toBeVisible();
  await expect(page.getByRole("tab", { name: /\.pdf$/ })).toHaveCount(16);
});
