import { describe, expect, it, vi } from "vitest";
import { ATTRS } from "../src/app/dom";
import { withSplitWarning } from "../src/app/App";
import { restoreDisplayedElements } from "../src/paginate/handler";
import { auditPagination } from "../src/paginate/paginate";
import { markOverTallSplittable, SPLITTABLE_ATTR } from "../src/paginate/shrinkToFit";

const AREA = { widthPx: 600, heightPx: 1000 };

function html(markup: string): HTMLElement {
  const root = document.createElement("div");
  root.innerHTML = markup;
  return root;
}

describe("restoreDisplayedElements", () => {
  it("clears Paged.js's hidden mark from a visible inline-styled block but keeps a hidden one", () => {
    const root = html(
      '<pre style="background-color:#fff" data-undisplayed="undisplayed"></pre>' +
        '<span style="display:none" data-undisplayed="undisplayed"></span>',
    );
    restoreDisplayedElements(root);
    expect(root.querySelector("pre")!.hasAttribute("data-undisplayed")).toBe(false);
    expect(root.querySelector("span")!.hasAttribute("data-undisplayed")).toBe(true);
  });
});

describe("markOverTallSplittable (Tier 4)", () => {
  const block = (tag: string, height: number, extra = ""): string =>
    `<${tag} data-mdv-atomic-id="a-${tag}-${height}" ${ATTRS.atomicSourceHeight}="${height}" ${extra}></${tag}>`;

  it("marks over-tall splittable families and leaves fitting, shrunk and media blocks keep-whole", () => {
    const root = html(
      block("pre", 1500) +
        block("table", 1100) +
        block("blockquote", 1003) +
        '<div class="callout callout-note" data-mdv-atomic-id="c" data-mdv-source-height="2000"></div>' +
        block("pre", 1001) +
        block("pre", 1100, `${ATTRS.shrunk}="0.9"`) +
        block("figure", 3000),
    );
    markOverTallSplittable(root, AREA);
    const marked = Array.from(root.querySelectorAll(`[${SPLITTABLE_ATTR}]`)).map((el) => el.tagName);
    expect(marked).toEqual(["PRE", "TABLE", "BLOCKQUOTE", "DIV"]);
  });
});

describe("auditPagination", () => {
  const page = (inner: string): string =>
    `<div class="pagedjs_page"><div class="pagedjs_page_content">${inner}</div></div>`;

  it("refuses a block that starts on its page and goes on in the hidden column beside it", () => {
    const rect = (left: number, height: number): DOMRect => new DOMRect(left, 0, 600, height);
    const list = (...rects: DOMRect[]): DOMRectList => rects as unknown as DOMRectList;
    const root = html(page('<pre data-ref="1" data-mdv-atomic-id="atomic-1">all of the text</pre>'));
    root.querySelector<HTMLElement>(".pagedjs_page_content")!.getBoundingClientRect = () => rect(0, 1000);
    const pre = root.querySelector("pre")!;
    pre.getBoundingClientRect = () => new DOMRect(0, 0, 1700, 1000);
    pre.getClientRects = () => list(rect(0, 1000), rect(1100, 40));
    const text = Range.prototype.getClientRects;
    try {
      Range.prototype.getClientRects = () => list(rect(0, 1000), rect(1100, 20));
      expect(auditPagination(root, root)).toEqual({ problem: "a block on page 1 lies outside the page", atomicId: "atomic-1" });
      // Only the block's own padding runs over: nothing is hidden.
      Range.prototype.getClientRects = () => list(rect(0, 1000));
      expect(auditPagination(root, root)).toBeNull();
    } finally {
      Range.prototype.getClientRects = text;
    }
  });

  it("passes a complete run", () => {
    const source = html('<p data-ref="1">one</p><p data-ref="2">two</p>');
    const host = html(page('<p data-ref="1">one</p>') + page('<p data-ref="2">two</p>'));
    expect(auditPagination(source, host)).toBeNull();
  });

  it("blames the keep-whole block holding the first unrendered text", () => {
    const source = html(
      '<p data-ref="1">one</p><pre data-ref="2" data-mdv-atomic-id="atomic-7"><span data-ref="3">tail</span></pre>',
    );
    const host = html(page('<p data-ref="1">one</p><pre data-ref="2"></pre>'));
    expect(auditPagination(source, host)).toEqual({
      problem: "content was left unrendered",
      atomicId: "atomic-7",
    });
  });

  it("accepts Paged.js's intentional blank page for a left/right break", () => {
    const source = html('<p data-ref="1">one</p><h2 data-ref="2">two</h2>');
    const host = html(
      page('<p data-ref="1">one</p>') +
        '<div class="pagedjs_page pagedjs_blank_page"><div class="pagedjs_page_content"></div></div>' +
        page('<h2 data-ref="2">two</h2>'),
    );
    expect(auditPagination(source, host)).toBeNull();
  });

  it("flags an empty page and content laid out twice", () => {
    const source = html('<p data-ref="1">one</p>');
    expect(auditPagination(source, html(page('<p data-ref="1">one</p>') + page("")))?.problem).toBe(
      "page 2 is empty",
    );
    const twice = page('<p data-ref="1">one</p>');
    expect(
      auditPagination(source, html(twice + page('<p data-ref="9">x</p>') + twice))?.problem,
    ).toBe("content repeats on page 3");
  });

  it("accepts a tight list item carried with no text of its own across split code", () => {
    // markdown-it renders `1. Create the file:` + fence + `Save it.` with no blank lines as one li
    // around the pre; a Tier 4 split clones the li onto every page the code crosses.
    const source = html(
      '<ol data-ref="1"><li data-ref="2">Create the file:<pre data-ref="3" data-mdv-atomic-id="atomic-1">' +
        '<code data-ref="4">L1\nL2\nL3</code></pre>\nSave it.</li></ol>',
    );
    const item = (inner: string): string => page(`<ol data-ref="1"><li data-ref="2">${inner}</li></ol>`);
    const host = html(
      item('Create the file:<pre data-ref="3"><code data-ref="4">L1</code></pre>') +
        item('<pre data-ref="3"><code data-ref="4">L2</code></pre>') +
        item('<pre data-ref="3"><code data-ref="4">L3</code></pre>\nSave it.'),
    );
    expect(auditPagination(source, host)).toBeNull();
  });
});

describe("auditPagination and collapsed content", () => {
  const page = (inner: string): string =>
    `<div class="pagedjs_page"><div class="pagedjs_page_content">${inner}</div></div>`;
  const overhang = (): void => {
    // jsdom has no layout: the page box ends at 100, the table hangs to 150.
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      const bottom = this.tagName === "TABLE" ? 150 : 100;
      return { left: 0, right: 50, top: 0, bottom, width: 50, height: bottom, x: 0, y: 0, toJSON: () => ({}) };
    });
  };

  it("does not blame a block inside a closed <details>, but still blames one in an open <details>", () => {
    overhang();
    const body = (open: string): string =>
      `<details${open}><summary>Tool call</summary><table data-ref="2"><tr><td>x</td></tr></table></details>`;
    const source = html('<p data-ref="1">one</p>');
    expect(auditPagination(source, html(page('<p data-ref="1">one</p>' + body(""))))).toBeNull();
    expect(auditPagination(source, html(page('<p data-ref="1">one</p>' + body(" open"))))?.problem).toMatch(/lies outside the page/);
    vi.restoreAllMocks();
  });
});

describe("withSplitWarning", () => {
  it("only warns after a recovery run, naming at most three blocks", () => {
    expect(withSplitWarning([], undefined)).toEqual([]);
    expect(withSplitWarning([], [])[0]!.message).toMatch(/relaxed page breaks/);
    const message = withSplitWarning([], ["a", "b", "c", "d"])[0]!.message;
    expect(message).toContain("a, b, c and 1 more");
  });
});
