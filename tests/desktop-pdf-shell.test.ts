import { readFileSync } from "node:fs";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { activeTab, tabTexts } from "./helpers/desktopTabs";
import { longDocument, placedDocument } from "./helpers/pdfCorpus";
import { below, pageNumber, pdfLayout } from "./helpers/pdfLayout";

// The real desktop entry with the real PDF view and engine; the host and the text renderer are stubbed.
const host = vi.hoisted(() => ({ open: vi.fn(), readPdf: vi.fn() }));
vi.mock("../src/desktop/native", () => ({ native: {
  available: true, open: host.open, readPdf: host.readPdf, releasePdf: vi.fn(async () => {}), releaseDocument: vi.fn(async () => {}),
  takePending: vi.fn(async () => ({ documents: [], errors: [], canceled: false })),
  library: { list: async () => ({ recent: [], pinned: [], projects: [] }) },
  onPending: vi.fn(async () => () => {}), onClose: vi.fn(async () => () => {}), onFilesChanged: vi.fn(async () => () => {}),
} }));
vi.mock("../src/desktop/render", () => ({ renderReaderDocument: vi.fn(async (text: string) => {
  const rendered = document.createElement("div");
  rendered.textContent = text;
  return { document: rendered, warnings: [] };
}) }));

// The engine is handed over instead of fetched, again after each time the last PDF closed.
vi.mock("../src/pdf", async () => {
  const [{ mountPdf }, { unloadEngine }, { engine }] = await Promise.all([import("../src/pdf/view"), import("../src/pdf/engine"), import("./helpers/pdfCorpus")]);
  return { unloadEngine, mountPdf: async (...args: Parameters<typeof mountPdf>) => { await engine(); return mountPdf(...args); } };
});

const node = (id: string): HTMLElement => document.getElementById(id)!;
let undo = (): void => {};
beforeAll(async () => {
  undo = pdfLayout();
  document.body.innerHTML = new DOMParser().parseFromString(readFileSync("desktop.html", "utf8"), "text/html").body.innerHTML;
  await import("../src/desktop/main");
});
afterAll(() => undo());
afterEach(async () => {
  while (tabTexts().length) await press("w", { ctrlKey: true });
});

async function press(key: string, modifiers: KeyboardEventInit): Promise<void> {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...modifiers });
  (document.activeElement ?? document.body).dispatchEvent(event);
  expect(event.defaultPrevented).toBe(true); // never the browser's own
  await new Promise(resolve => setTimeout(resolve, 0));
}
const back = () => press("ArrowLeft", { altKey: true });
const forward = () => press("ArrowRight", { altKey: true });
const tab = (name: string): HTMLElement => [...document.querySelectorAll<HTMLElement>('#shell-tabs [role="tab"]')].find(item => item.textContent!.includes(name))!;
const shown = (name: string) => vi.waitFor(() => {
  expect(activeTab()).toBe(name);
  if (name.endsWith(".pdf")) expect(node("reader-scroll").hidden || node("reader-pdf").querySelector(".pdf-page")).toBeTruthy();
  else expect(node("reader-document").getAttribute("aria-busy")).toBe("false");
});
/** Open files in one go, a string as text and bytes as a PDF, and wait for the last of the PDFs to be read. */
async function open(files: Record<string, string | Uint8Array>): Promise<void> {
  const names = Object.keys(files);
  host.readPdf.mockImplementation(async (token: string) => files[names[Number(token)]!]);
  host.open.mockResolvedValueOnce({ documents: names.map((name, i) => {
    const text = files[name]!;
    return typeof text === "string" ? { name, text, bytes: text.length } : { name, text: "", bytes: text.length, kind: "pdf", token: String(i) };
  }), errors: [], canceled: false });
  node("reader-open").click();
  await vi.waitFor(() => expect(tabTexts()).toHaveLength(names.length));
}
async function choose(name: string): Promise<void> {
  tab(name).click();
  await shown(name);
  if (name.endsWith(".pdf")) await vi.waitFor(() => expect(node("reader-pdf").innerHTML).toContain("pdf-page\""));
}
const mark = (n: number): void => document.querySelectorAll<HTMLElement>(".pdf-outline-entry")[n]!.click();

it("Back and Forward take the steps inside a PDF first, then those between documents", async () => {
  await open({ "a.md": "first", "b.md": "second", "p.pdf": placedDocument(["/XYZ 72 300 null", "/XYZ 72 100 null"]) });
  await choose("a.md");
  node("reader-scroll").scrollTop = 40;
  await choose("p.pdf");
  mark(0);
  mark(1);
  expect([pageNumber(), below(2)]).toEqual(["2", 692]);
  await back();
  expect([activeTab(), pageNumber(), below(2)]).toEqual(["p.pdf", "2", 492]);
  await back();
  expect([activeTab(), pageNumber()]).toEqual(["p.pdf", "1"]);
  await back();
  await shown("a.md");
  expect(node("reader-scroll").scrollTop).toBe(40);
  await forward();
  await shown("p.pdf");
  await forward();
  await forward();
  expect([activeTab(), below(2)]).toEqual(["p.pdf", 692]);
  // Leaving by a tab and coming back finds the same place, and its steps still there.
  await choose("b.md");
  await back();
  await shown("p.pdf");
  expect(below(2)).toBe(692);
  await back();
  expect(below(2)).toBe(492);
  // Going somewhere else from here ends Forward, inside the PDF as well as between the documents.
  await choose("b.md");
  await back();
  await shown("p.pdf");
  await forward();
  await shown("b.md");
});

it("a step or a jump elsewhere ends Forward in every open PDF", async () => {
  await open({ "a.md": "first", "b.md": "second", "p.pdf": placedDocument(["/XYZ 72 300 null"]), "q.pdf": placedDocument(["/XYZ 72 300 null"]) });
  const forwardInP = async (): Promise<void> => { // p.pdf has a step to go forward to, and is left by Back
    await choose("a.md");
    await choose("p.pdf");
    mark(0);
    await back();
    expect(pageNumber()).toBe("1");
    await back();
    await shown("a.md");
  };
  await forwardInP();
  await choose("b.md"); // a tab
  await back();
  await shown("a.md");
  await choose("p.pdf");
  await forward();
  expect([activeTab(), pageNumber()]).toEqual(["p.pdf", "1"]);

  await choose("q.pdf");
  await forwardInP();
  await back(); // a.md was reached from q.pdf
  await shown("q.pdf");
  mark(0); // a jump inside another PDF
  await choose("p.pdf");
  await forward();
  expect([activeTab(), pageNumber()]).toEqual(["p.pdf", "1"]);
});

it("the text document behind a PDF comes back at the place its step was left at", async () => {
  await open({ "a.md": "first", "p.pdf": await longDocument(2, 1) });
  await choose("a.md");
  node("reader-scroll").scrollTop = 40;
  await choose("p.pdf");
  await choose("a.md");
  node("reader-scroll").scrollTop = 90;
  await back();
  await shown("p.pdf");
  await back();
  await shown("a.md");
  expect(node("reader-scroll").scrollTop).toBe(40);
});

it("a closed PDF takes its steps with it", async () => {
  await open({ "a.md": "first", "p.pdf": placedDocument(["/XYZ 72 300 null"]), "q.pdf": placedDocument(["/XYZ 72 300 null"]) });
  await choose("p.pdf");
  mark(0);
  await choose("q.pdf");
  tab("p.pdf").parentElement!.querySelector<HTMLElement>(".shell-tab-close")!.click();
  expect(tabTexts()).toEqual(["a.md", "q.pdf"]);
  await back(); // over the closed one, to the document before it
  await shown("a.md");
  await back();
  expect(activeTab()).toBe("a.md");
  await forward();
  await shown("q.pdf");
  await forward();
  expect([activeTab(), pageNumber()]).toEqual(["q.pdf", "1"]);
});

it("the document shortcuts count PDF tabs, and Ctrl+P on a PDF says how to print it", async () => {
  await open({ "a.md": "first", "p.pdf": await longDocument(1, 1), "q.pdf": await longDocument(1, 1) });
  await choose("a.md");
  const altShift = (key: string) => press(key, { altKey: true, shiftKey: true });
  for (const [key, name] of [["N", "p.pdf"], ["N", "q.pdf"], ["N", "a.md"], ["P", "q.pdf"], ["P", "p.pdf"]] as const) {
    await altShift(key);
    await shown(name);
    expect(document.activeElement).toBe(tab(name));
  }
  tab("p.pdf").blur();
  await altShift("D");
  expect(document.activeElement).toBe(tab("p.pdf"));

  const print = vi.spyOn(window, "print").mockImplementation(() => {});
  await press("p", { ctrlKey: true });
  expect(node("reader-notice").textContent).toMatch(/cannot print a PDF.*Save a copy….*print that file/);
  expect(print).not.toHaveBeenCalled();
  expect(activeTab()).toBe("p.pdf");
  node("shell-more").click();
  expect(document.querySelector('[data-command="export.pdf"]')!.matches('[aria-disabled="true"], :disabled')).toBe(true);
  node("shell-more").click();
});

it("one PDF beside one text document is enough to step between them", async () => {
  await open({ "a.md": "first", "p.pdf": await longDocument(1, 1) });
  await choose("p.pdf");
  await press("N", { altKey: true, shiftKey: true });
  await shown("a.md");
});
