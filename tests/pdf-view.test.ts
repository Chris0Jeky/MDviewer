// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mountPdf, type PdfSession, type PdfView, type PdfViewOptions } from "../src/pdf/view";
import { engine, placedDocument } from "./helpers/pdfCorpus";

/**
 * The real view over the real engine. jsdom has no layout, so the pages get the places their CSS gives
 * them (pdf.css: a column of pages with 16 px between and around them) in a pane of 800 x 600 px.
 */
const GAP = 16, PANE = { width: 800, height: 600 };
beforeAll(async () => { await engine(); });

const px = (value: string): number => Number.parseFloat(value) || 0;
const offsets = {
  offsetTop(this: HTMLElement): number {
    if (!this.matches(".pdf-page")) return 0;
    let top = GAP;
    for (let page = this.previousElementSibling as HTMLElement | null; page; page = page.previousElementSibling as HTMLElement | null) top += px(page.style.height) + GAP;
    return top;
  },
  offsetLeft(this: HTMLElement): number { return this.matches(".pdf-page") ? Math.max(GAP, (PANE.width - px(this.style.width)) / 2) : 0; },
  clientWidth(this: HTMLElement): number { return this.matches(".pdf-scroll") ? PANE.width : 0; },
  clientHeight(this: HTMLElement): number { return this.matches(".pdf-scroll") ? PANE.height : 0; },
};
/** Every page and thumbnail is "in view" as soon as it is watched. */
class Watch {
  constructor(private readonly tell: (entries: Array<{ target: Element; isIntersecting: boolean }>) => void) {}
  observe(target: Element): void { queueMicrotask(() => this.tell([{ target, isIntersecting: true }])); }
  disconnect(): void {}
}

const views: PdfView[] = [];
beforeEach(() => {
  for (const [name, get] of Object.entries(offsets)) Object.defineProperty(HTMLElement.prototype, name, { configurable: true, get });
  vi.stubGlobal("IntersectionObserver", Watch);
  vi.stubGlobal("ImageData", class {});
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
});
afterEach(() => {
  views.splice(0).forEach(view => view.destroy());
  for (const name of Object.keys(offsets)) Reflect.deleteProperty(HTMLElement.prototype, name);
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

interface Shown { view: PdfView; outline: HTMLElement; said: string[]; session: PdfSession }
async function show(bytes: Uint8Array, options: Partial<PdfViewOptions> = {}): Promise<Shown> {
  const host = document.createElement("div"), outline = document.createElement("nav"), said: string[] = [];
  document.body.replaceChildren(host, outline);
  let session = options.session;
  const view = await mountPdf(host, {
    name: "book.pdf", bytes, outline, openExternal: () => {}, status: text => { said.push(text); },
    onSession: opened => { session = opened; }, ...options,
  });
  views.push(view);
  return { view, outline, said, session: session! };
}
const one = <T extends HTMLElement>(selector: string): T => document.querySelector<T>(selector)!;
const pane = (): HTMLElement => one(".pdf-scroll");
const named = (name: string): HTMLButtonElement => one<HTMLButtonElement>(`.pdf-view button[aria-label^="${name}"]`);
const number = (): string => one<HTMLInputElement>(".pdf-page-input").value;
/** How far below the top of page `n` the top of the view is, in points. */
const below = (n: number): number => {
  const page = document.querySelectorAll<HTMLElement>(".pdf-page")[n - 1]!;
  return Math.round((pane().scrollTop - page.offsetTop) / (px(one(".pdf-zoom-label").textContent!) / 100));
};

describe("a link or bookmark of a PDF", () => {
  it("brings the place it names to the top of the view, at the reader's zoom", async () => {
    const { outline } = await show(placedDocument(["/XYZ 72 300 4", "/Fit"]));
    const marks = [...outline.querySelectorAll<HTMLElement>(".pdf-outline-entry")];
    marks[0]!.click();
    expect([number(), below(2)]).toEqual(["2", 492]);
    marks[1]!.click();
    expect([number(), below(2)]).toEqual(["2", 0]);
    named("Zoom in").click();
    await vi.waitFor(() => expect(document.querySelectorAll(".pdf-page a.pdf-link").length).toBeGreaterThan(0));
    one(".pdf-page a.pdf-link").click();
    expect([one(".pdf-zoom-label").textContent, number(), below(2)]).toEqual(["110%", "2", 492]);
    expect(pane().scrollLeft).toBe(0); // the place was in view from side to side
  });

  it("moves the view sideways only when the place is beside it", async () => {
    const { outline } = await show(placedDocument(["/XYZ 400 300 null", "/XYZ 420 200 null", "/XYZ null 100 null"]));
    for (let n = 0; n < 7; n++) named("Zoom in").click();
    expect(one(".pdf-zoom-label").textContent).toBe("300%");
    const marks = [...outline.querySelectorAll<HTMLElement>(".pdf-outline-entry")];
    marks[0]!.click();
    expect(pane().scrollLeft).toBe(400 * 3);
    marks[1]!.click();
    marks[2]!.click();
    expect([pane().scrollLeft, below(2)]).toEqual([400 * 3, 692]);
  });
});
