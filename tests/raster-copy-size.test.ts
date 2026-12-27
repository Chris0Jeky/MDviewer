import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS } from "../src/app/settings";
import { rasterCanvas, type RasterCaptureOptions } from "./helpers/rasterCapture";

// Inspect the real renderer's copy in place. Only the final canvas paint is simulated in jsdom.
const probe = vi.hoisted((): { read?: (copy: Document) => void } => ({}));
vi.mock("html2canvas-pro", async (original) => {
  const { default: real } = await original<typeof import("html2canvas-pro")>();
  return { default: async (page: HTMLElement, options: Parameters<typeof real>[1] & RasterCaptureOptions) => {
    const stop = new AbortController();
    const capture = real(page, {
      ...options, signal: stop.signal,
      // We drive this callback once, after the synchronous mount, without waiting for layout.
      onclone: () => { throw new Error("Real paint started during copy inspection"); },
    }).then(
      () => { throw new Error("Unexpected canvas paint in a copy-only test"); },
      (error: unknown) => {
        if (!stop.signal.aborted || !(error instanceof DOMException) || error.name !== "AbortError") throw error;
      },
    );
    try {
      // The renderer mounts its final document synchronously. Let production register its
      // observer, then prepare this very sheet instead of making and parsing a second iframe.
      await Promise.resolve();
      const copy = options.iframeContainer!.querySelector("iframe")!.contentDocument!;
      const sheet = copy.getElementById(page.id)!;
      if (!probe.read) throw new Error("No copy inspection registered");
      probe.read(copy);
      await options.onclone(copy, sheet);
      return rasterCanvas;
    } finally {
      stop.abort();
      await capture;
    }
  } };
});
vi.mock("jspdf", () => ({ jsPDF: class { addImage() {} addPage() {} save() {} } }));
import { exportPaginatedToPdf } from "../src/export/download";

afterEach(() => { document.body.replaceChildren(); });

const sheet = (text: string, index: number) => `<div class="pagedjs_page" id="sheet-${index}"><div class="pagedjs_sheet">${text}</div></div>`;

async function copiesOf<T>(read: (copy: Document) => T, ...pages: string[]): Promise<T[]> {
  document.body.innerHTML = `<div id="editor-pane"><p>Name.md</p><div class="editor-scroll"><pre>source text</pre><textarea>source</textarea></div></div>
    <div id="paged-output"><div class="pagedjs_pages">${pages.map(sheet).join("")}</div></div>`;
  const before = document.body.innerHTML;
  const results: T[] = [];
  probe.read = copy => { results.push(read(copy)); };
  try {
    await exportPaginatedToPdf(document.querySelector("#paged-output")!, DEFAULT_SETTINGS);
  } finally {
    delete probe.read;
  }
  expect(document.body.innerHTML, "the live page is untouched").toBe(before);
  expect(results).toHaveLength(pages.length);
  return results;
}

const texts = (copy: Document) => Array.from(copy.querySelectorAll(".pagedjs_pages > .pagedjs_page"), page => page.textContent);

describe("what the renderer copies for each page", () => {
  it("holds the page being drawn, and the other sheets only as empty boxes in their places", async () => {
    const drawn = await copiesOf(copy => {
      expect(copy.querySelectorAll(".pagedjs_sheet")).toHaveLength(1);
      expect(copy.querySelector("#editor-pane > p"), "the app around the pages keeps its layout").not.toBeNull();
      expect(copy.querySelector(".editor-scroll")!.childElementCount, "the source text is not laid out again").toBe(0);
      return texts(copy);
    }, "<p>one</p>", "<p>two</p>", "<p>three</p>");
    expect(drawn).toEqual([["one", "", ""], ["", "two", ""], ["", "", "three"]]);
  });

  it("copies no more for a page of a long document than for a page of a short one", async () => {
    const page = "<p>text</p>".repeat(20);
    const size = (count: number) => copiesOf(copy => {
      const boxes = copy.body.querySelectorAll(".pagedjs_page");
      expect(boxes).toHaveLength(count);
      expect(copy.querySelectorAll(".pagedjs_sheet")).toHaveLength(1);
      expect(copy.querySelectorAll(".pagedjs_sheet > p")).toHaveLength(20);
      return copy.body.querySelectorAll("*").length - boxes.length;
    }, ...Array<string>(count).fill(page));
    const [short, second] = await size(2);
    expect(second).toBe(short);
    expect(await size(30)).toEqual(Array(30).fill(short));
  });

  it("keeps an author's own elements that carry the same class names", async () => {
    const drawn = await copiesOf(texts, '<div class="editor-scroll"><b>kept</b></div>', "two");
    expect(drawn[0]).toEqual(["kept", ""]);
  });

  it.each([
    ["a counter that runs across pages", '<p style="COUNTER-INCREMENT: page 3">one</p>'],
    ["a filter that may be defined on another page", '<p style="filter: url(#soft)">one</p>'],
    ["line numbers that count on from the page before", '<pre class="shiki with-line-numbers" data-split-from="x">one</pre>'],
    ["a filter on a drawing", '<svg xmlns="http://www.w3.org/2000/svg" filter="url(#soft)"><text>one</text></svg>'],
  ])("copies every page when one uses %s", async (_name, content) => {
    const drawn = await copiesOf(texts, content, "two");
    expect(drawn).toEqual([["one", "two"], ["one", "two"]]);
  });

  it("does not take a footnote's own number for such a counter", async () => {
    const drawn = await copiesOf(texts, '<span class="footnote" style="counter-set: footnote-marker 12; color: red">note</span>', "two");
    expect(drawn).toEqual([["note", ""], ["", "two"]]);
  });
});
