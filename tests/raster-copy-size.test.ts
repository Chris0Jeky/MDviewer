import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS } from "../src/app/settings";
import { simulateRasterCapture, type RasterCaptureOptions } from "./helpers/rasterCapture";

// The real renderer makes each copy, so these cases see what it does with the options. jsdom cannot paint,
// so the copy is read as it is mounted and the capture itself is simulated.
const copies = vi.hoisted((): string[] => []);
vi.mock("html2canvas-pro", async (original) => {
  const { default: real } = await original<typeof import("html2canvas-pro")>();
  return { default: (page: HTMLElement, options: Parameters<typeof real>[1] & RasterCaptureOptions) => {
    const container = document.createElement("div");
    container.setAttribute("data-html2canvas-ignore", "");
    document.body.append(container);
    const stop = new AbortController();
    void real(page, { ...options, iframeContainer: container, signal: stop.signal }).catch(() => undefined);
    copies.push(container.querySelector("iframe")!.contentDocument!.body.innerHTML);
    stop.abort();
    container.remove();
    return simulateRasterCapture(page, options);
  } };
});
vi.mock("jspdf", () => ({ jsPDF: class { addImage() {} addPage() {} save() {} } }));
import { exportPaginatedToPdf } from "../src/export/download";

beforeEach(() => { copies.length = 0; });
afterEach(() => { document.body.replaceChildren(); });

const sheet = (text: string) => `<div class="pagedjs_page"><div class="pagedjs_sheet">${text}</div></div>`;

async function copiesOf(...pages: string[]): Promise<Document[]> {
  document.body.innerHTML = `<div id="editor-pane"><p>Name.md</p><div class="editor-scroll"><pre>source text</pre><textarea>source</textarea></div></div>
    <div id="paged-output"><div class="pagedjs_pages">${pages.map(sheet).join("")}</div></div>`;
  const before = document.body.innerHTML;
  await exportPaginatedToPdf(document.querySelector("#paged-output")!, DEFAULT_SETTINGS);
  expect(document.body.innerHTML, "the live page is untouched").toBe(before);
  return copies.map(html => new DOMParser().parseFromString(html, "text/html"));
}

const texts = (copy: Document) => Array.from(copy.querySelectorAll(".pagedjs_pages > .pagedjs_page"), page => page.textContent);

describe("what the renderer copies for each page", () => {
  it("holds the page being drawn, and the other sheets only as empty boxes in their places", async () => {
    const drawn = await copiesOf("<p>one</p>", "<p>two</p>", "<p>three</p>");
    expect(drawn.map(texts)).toEqual([["one", "", ""], ["", "two", ""], ["", "", "three"]]);
    for (const copy of drawn) {
      expect(copy.querySelectorAll(".pagedjs_sheet")).toHaveLength(1);
      expect(copy.querySelector("#editor-pane > p"), "the app around the pages keeps its layout").not.toBeNull();
      expect(copy.querySelector(".editor-scroll")!.childElementCount, "the source text is not laid out again").toBe(0);
    }
  });

  it("copies no more for a page of a long document than for a page of a short one", async () => {
    const page = "<p>text</p>".repeat(20);
    const size = async (count: number) => {
      copies.length = 0;
      const drawn = await copiesOf(...Array<string>(count).fill(page));
      return drawn.map(copy => copy.querySelectorAll("*").length - copy.querySelectorAll(".pagedjs_page").length);
    };
    const [short] = await size(2);
    expect(await size(30)).toEqual(Array(30).fill(short));
  });

  it("keeps an author's own elements that carry the same class names", async () => {
    const drawn = await copiesOf('<div class="editor-scroll"><b>kept</b></div>', "two");
    expect(texts(drawn[0]!)).toEqual(["kept", ""]);
  });

  it.each([
    ["a counter that runs across pages", '<p style="COUNTER-INCREMENT: page 3">one</p>'],
    ["a filter that may be defined on another page", '<p style="filter: url(#soft)">one</p>'],
    ["line numbers that count on from the page before", '<pre class="shiki with-line-numbers" data-split-from="x">one</pre>'],
    ["a filter on a drawing", '<svg xmlns="http://www.w3.org/2000/svg" filter="url(#soft)"><text>one</text></svg>'],
  ])("copies every page when one uses %s", async (_name, content) => {
    const drawn = await copiesOf(content, "two");
    expect(drawn.map(texts)).toEqual([["one", "two"], ["one", "two"]]);
  });

  it("does not take a footnote's own number for such a counter", async () => {
    const drawn = await copiesOf('<span class="footnote" style="counter-set: footnote-marker 12; color: red">note</span>', "two");
    expect(drawn.map(texts)).toEqual([["note", ""], ["", "two"]]);
  });
});
