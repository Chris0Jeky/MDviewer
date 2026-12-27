import { vi } from "vitest";

/**
 * The PDF view in jsdom, which has no layout: the pages get the places their CSS gives them (pdf.css: a
 * column of pages with 16 px between and around them) in a pane of 800 x 600 px, and every page and
 * thumbnail is "in view" as soon as it is watched. Returns what puts jsdom back.
 */
const GAP = 16, PANE = { width: 800, height: 600 };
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
class Watch {
  constructor(private readonly tell: (entries: Array<{ target: Element; isIntersecting: boolean }>) => void) {}
  observe(target: Element): void { queueMicrotask(() => this.tell([{ target, isIntersecting: true }])); }
  disconnect(): void {}
}

export function pdfLayout(): () => void {
  for (const [name, get] of Object.entries(offsets)) Object.defineProperty(HTMLElement.prototype, name, { configurable: true, get });
  vi.stubGlobal("IntersectionObserver", Watch);
  vi.stubGlobal("ImageData", class {});
  // Not a spy: `restoreMocks` would take it away after the first test of a file.
  const context = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = (() => null) as typeof context;
  return () => {
    for (const name of Object.keys(offsets)) Reflect.deleteProperty(HTMLElement.prototype, name);
    HTMLCanvasElement.prototype.getContext = context;
    vi.unstubAllGlobals();
  };
}

export const one = <T extends HTMLElement>(selector: string): T => document.querySelector<T>(selector)!;
export const pane = (): HTMLElement => one(".pdf-scroll");
export const named = (name: string): HTMLButtonElement => one<HTMLButtonElement>(`.pdf-view button[aria-label^="${name}"]`);
export const pageNumber = (): string => one<HTMLInputElement>(".pdf-page-input").value;
export const scrollPdf = (top: number): void => { pane().scrollTop = top; pane().dispatchEvent(new Event("scroll")); };
/** How far below the top of page `n` the top of the view is, in points. */
export const below = (n: number): number => {
  const page = document.querySelectorAll<HTMLElement>(".pdf-page")[n - 1]!;
  return Math.round((pane().scrollTop - page.offsetTop) / (px(one(".pdf-zoom-label").textContent!) / 100));
};
