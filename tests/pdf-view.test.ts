// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mountPdf, type PdfSession, type PdfView, type PdfViewOptions } from "../src/pdf/view";
import { engine, longDocument, placedDocument } from "./helpers/pdfCorpus";
import { below, named, one, pageNumber as number, pane, pdfLayout, scrollPdf as scrollTo } from "./helpers/pdfLayout";

/** The real view over the real engine, in a pane of 800 x 600 px (helpers/pdfLayout.ts). */
beforeAll(async () => { await engine(); });

const views: PdfView[] = [];
let undo = (): void => {};
beforeEach(() => { undo = pdfLayout(); });
afterEach(() => {
  views.splice(0).forEach(view => view.destroy());
  undo();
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
    // One whose first letters only just show at the right edge is not in view yet.
    pane().scrollLeft = 420 * 3 + 16 - 790;
    marks[1]!.click();
    expect(pane().scrollLeft).toBe(420 * 3);
  });
});

describe("Back and Forward inside a PDF", () => {
  const marks = (): HTMLElement[] => [...document.querySelectorAll<HTMLElement>(".pdf-outline-entry")];
  const askFor = (n: number): void => { const field = one<HTMLInputElement>(".pdf-page-input"); field.value = String(n); field.dispatchEvent(new Event("change")); };
  const pages = (): number => document.querySelectorAll(".pdf-page").length;

  it("return to the page and the place on it, at any zoom, and a new jump ends Forward", async () => {
    let jumps = 0;
    const { view } = await show(placedDocument(["/XYZ 72 300 null", "/XYZ 72 100 null"]), { onJump: () => { jumps += 1; } });
    expect([view.go("back"), view.go("forward")]).toEqual([false, false]);
    scrollTo(16 + 250);
    marks()[0]!.click();
    marks()[0]!.click(); // already there: no step of its own
    marks()[1]!.click();
    expect([jumps, below(2)]).toEqual([2, 692]);
    named("Zoom in").click();
    expect([view.go("back"), number(), below(2)]).toEqual([true, "2", 492]);
    expect([view.go("back"), number(), below(1)]).toEqual([true, "1", 250]);
    expect(view.go("back")).toBe(false);
    expect([view.go("forward"), number(), below(2)]).toEqual([true, "2", 492]);
    askFor(3);
    expect(view.go("forward")).toBe(false);
    expect([view.go("back"), number(), below(2)]).toEqual([true, "2", 492]);
  });

  it("a place at the very bottom of a page comes back, also when the browser rounds the scroll", async () => {
    const { view } = await show(placedDocument(["/XYZ 0 0 null"]));
    for (const zoom of ["100%", "90%"]) { // 792 pt at 90% are 712.8 px
      expect(one(".pdf-zoom-label").textContent).toBe(zoom);
      marks()[0]!.click();
      scrollTo(Math.round(pane().scrollTop));
      const left = pane().scrollTop;
      askFor(1);
      view.go("back");
      expect(pane().scrollTop).toBe(left);
      named("Zoom out").click();
    }
  });

  it("say the page they went to in the number field, also while it has the focus", async () => {
    const { view } = await show(await longDocument(4, 1));
    one(".pdf-page-input").focus();
    askFor(3);
    view.go("back");
    expect(number()).toBe("1");
    view.go("forward");
    expect(number()).toBe("3");
  });

  it("follow a page that moved, skip one that was deleted, and go with the document", async () => {
    const { view, session } = await show(await longDocument(6, 1));
    askFor(2); scrollTo(pane().scrollTop + 100);
    askFor(4); scrollTo(pane().scrollTop + 50);
    askFor(5);
    // Page 2 moves to the front and page 4 goes; the view is on what was page 6 by then.
    session.selected.add(1);
    named("Move earlier").click();
    session.selected.add(3);
    named("Delete").click();
    expect(pages()).toBe(5);
    expect([view.go("back"), number(), below(1)]).toEqual([true, "1", 100]); // not page 4's place, nor page 2's old one
    expect(view.go("back")).toBe(true); // where it all began: page 1, now second
    expect([number(), below(2)]).toEqual(["2", -16]); // with the margin above it
    expect(view.go("back")).toBe(false);
  });

  it("Back has a button that names its page, for a reader without a keyboard", async () => {
    const { session } = await show(await longDocument(6, 1));
    const back = (): HTMLElement => one(".pdf-back");
    const name = (): string | null => back().hidden ? null : back().getAttribute("aria-label");
    expect(name()).toBe(null);
    askFor(2); scrollTo(pane().scrollTop + 100);
    askFor(4);
    askFor(5);
    expect([name(), back().textContent]).toEqual(["Back to page 4 (Alt+Left)", "Page 4"]);
    session.selected.add(3);
    named("Delete").click(); // page 4 goes
    expect(name()).toBe("Back to page 2 (Alt+Left)");
    back().focus();
    back().click();
    expect([number(), below(2), name(), document.activeElement]).toEqual(["2", 100, "Back to page 1 (Alt+Left)", back()]);
    back().click();
    expect([number(), name(), document.activeElement]).toEqual(["1", null, pane()]); // the focus stays in the PDF
    askFor(3);
    back().focus();
    session.selected.add(0);
    named("Delete").click(); // the only page to go back to
    expect([name(), document.activeElement]).toEqual([null, pane()]);
  });

  it("Enter held down on Delete takes one page", async () => {
    await show(await longDocument(4, 1));
    const enter = (repeat: boolean): boolean => named("Delete").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", repeat, bubbles: true, cancelable: true }));
    expect([enter(false), enter(true)]).toEqual([true, false]); // a prevented key does not press the button
  });

  it("a page turned since is shown from its top, not the page after it", async () => {
    const { view, session } = await show(await longDocument(4, 1));
    for (let n = 0; n < 7; n++) named("Zoom in").click(); // 300%: page 2 is current even near its end
    askFor(2); scrollTo(pane().scrollTop + 650 * 3);
    askFor(4);
    session.selected.add(1);
    named("Rotate right").click();
    expect([view.go("back"), number(), below(2)]).toEqual([true, "2", 0]);
  });

  it("a last page seen from far out is in view when the reader comes back closer", async () => {
    const { view } = await show(await longDocument(6, 1));
    for (let n = 0; n < 9; n++) named("Zoom out").click();
    // The end of the column stops the scroll, as in a browser: page 6 cannot come to the top.
    let top = pane().scrollTop;
    Object.defineProperty(pane(), "scrollTop", {
      configurable: true, get: () => top,
      set: (to: number) => {
        const last = one(".pdf-page:last-child");
        top = Math.max(0, Math.min(to, last.offsetTop + Number.parseFloat(last.style.height) + 16 - 600));
      },
    });
    askFor(6);
    expect(below(6)).toBeLessThan(0);
    askFor(1);
    for (let n = 0; n < 20; n++) named("Zoom in").click();
    expect([view.go("back"), number()]).toEqual([true, "6"]);
    expect(below(6)).toBeGreaterThanOrEqual(-75); // at 400%, half of the 600 px pane
  });

  it("a tab switch and an edit elsewhere keep the place and the steps", async () => {
    const bytes = await longDocument(4, 1);
    const first = await show(bytes);
    askFor(3); scrollTo(pane().scrollTop + 120);
    first.view.destroy(true);
    const again = await show(bytes, { session: first.session });
    expect([number(), below(3)]).toEqual(["3", 120]);
    named("Rotate right").click();
    expect([number(), below(3)]).toEqual(["3", 120]);
    expect([again.view.go("back"), number(), below(1)]).toEqual([true, "1", -16]);
  });
});

describe("after an edit", () => {
  const strip = (): HTMLElement => one(".pdf-thumbs");
  const thumb = (n: number): HTMLElement => document.querySelectorAll<HTMLElement>(".pdf-thumb")[n - 1]!;
  const count = (): number => document.querySelectorAll(".pdf-thumb").length;
  const press = (key: string, ctrlKey = false): boolean =>
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, ctrlKey, bubbles: true, cancelable: true }));
  const text = (doc: PdfSession["doc"]): number[] => Array.from({ length: doc.pageCount }, (_, i) => Number(/Page (\d+)/.exec(doc.pageText(i))![1]));
  const choose = (n: number): void => { thumb(n).focus(); thumb(n).click(); };

  it("Delete in the strip keeps its scroll, goes to the next page and lets Ctrl+Z bring the page back", async () => {
    const { session, said } = await show(await longDocument(8, 1));
    named("Page thumbnails").click();
    choose(6);
    strip().scrollTop = 420;
    press("Delete");
    expect([count(), strip().scrollTop]).toEqual([7, 420]);
    expect(document.activeElement).toBe(thumb(6)); // page 7, in the place of page 6
    expect(said.at(-1)).toBe("book.pdf · Deleted a page · not saved");
    press("Delete");
    expect(text(session.doc)).toEqual([1, 2, 3, 4, 5, 8]);
    press("Delete");
    expect(document.activeElement).toBe(thumb(5)); // there is none after it
    for (const left of [6, 7, 8]) {
      expect(press("z", true)).toBe(false);
      await vi.waitFor(() => expect(count()).toBe(left));
    }
    expect(text(session.doc)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect([document.activeElement!.className, strip().scrollTop]).toEqual(["pdf-thumb", 420]);
    expect(said.at(-1)).toBe("book.pdf · Undone");
  });

  it("Delete takes the page under the focus when none is selected, not the one being read", async () => {
    const { session } = await show(await longDocument(6, 1));
    named("Page thumbnails").click();
    thumb(2).focus();
    press("Delete");
    press("Delete");
    expect(text(session.doc)).toEqual([1, 4, 5, 6]);
    expect(document.activeElement).toBe(thumb(2));
  });

  it("holding Delete down deletes once", async () => {
    await show(await longDocument(5, 1));
    named("Page thumbnails").click();
    choose(2);
    press("Delete");
    for (let n = 0; n < 3; n++) {
      const held = new KeyboardEvent("keydown", { key: "Delete", repeat: true, bubbles: true, cancelable: true });
      document.activeElement!.dispatchEvent(held);
      expect(held.defaultPrevented).toBe(true);
    }
    expect(count()).toBe(4);
    press("Delete"); // a new press is a new delete
    expect(count()).toBe(3);
  });

  it("the focus follows a moved page, and stays on a button of the bar while it can be pressed", async () => {
    const { session } = await show(await longDocument(4, 1));
    named("Page thumbnails").click();
    choose(3);
    named("Move earlier").click();
    expect(document.activeElement).toBe(thumb(2));
    named("Rotate right").focus();
    named("Rotate right").click();
    expect(document.activeElement).toBe(named("Rotate right"));
    expect(document.activeElement!.isConnected).toBe(true);
    for (const more of [true, false]) {
      const undo = named("Undo");
      undo.focus();
      undo.click();
      await vi.waitFor(() => expect(undo.isConnected).toBe(false));
      expect(session.journal.canUndo).toBe(more);
      expect(document.activeElement).toBe(more ? named("Undo") : pane()); // nothing left to undo: that button is off
    }
  });

  it("a view shown again says where it is; an edit made elsewhere does not take the focus", async () => {
    const bytes = await longDocument(3, 1);
    const { view, session } = await show(bytes);
    named("Rotate right").click();
    view.destroy(true);
    const { said } = await show(bytes, { session });
    expect(said.at(-1)).toBe("book.pdf · page 1 of 3 · PDF");
    const other = document.createElement("button");
    document.body.append(other);
    other.focus();
    session.refresh!();
    expect(document.activeElement).toBe(other);
  });
});

it("zoom steps go to the next one below or above, from any zoom, down to 25% and up to 400%", async () => {
  const { view } = await show(await longDocument(1, 1));
  const label = (): string => one(".pdf-zoom-label").textContent!;
  const steps = (direction: number): string[] => {
    const seen = [label()];
    for (;;) { view.zoomBy(direction); if (label() === seen.at(-1)) return seen; seen.push(label()); }
  };
  expect(steps(-1)).toEqual(["100%", "90%", "75%", "67%", "50%", "33%", "25%"]);
  expect(steps(1)).toEqual(["25%", "33%", "50%", "67%", "75%", "90%", "100%", "110%", "125%", "150%", "175%", "200%", "250%", "300%", "400%"]);
  const fit = (width: number): void => {
    Object.defineProperty(pane(), "clientWidth", { configurable: true, value: width });
    named("Fit").click();
  };
  for (const [width, at, below, above] of [[271, "39%", "33%", "50%"], [338, "50%", "33%", "67%"], [336.5, "50%", "33%", "67%"], [1200, "191%", "175%", "200%"]] as const) {
    fit(width);
    expect(label()).toBe(at);
    view.zoomBy(-1);
    expect(label()).toBe(below);
    fit(width);
    view.zoomBy(1);
    expect(label()).toBe(above);
  }
});
