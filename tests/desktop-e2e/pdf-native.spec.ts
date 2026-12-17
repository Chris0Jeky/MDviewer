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
