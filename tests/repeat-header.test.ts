import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { dropCrowdingHeaders, REPEATED_HEADER_ATTR, repeatTableHeaders } from "../src/paginate/repeatHeader";

// Layout is meaningless in jsdom: these tests cover which header is copied, what the copy
// carries, and when it is taken off again. The laid-out pages are in tests/e2e/table-header.spec.ts.

function html(markup: string): HTMLElement {
  const root = document.createElement("div");
  root.innerHTML = markup;
  return root;
}

const SOURCE =
  '<table data-ref="t"><thead data-ref="h"><tr data-ref="hr">' +
  '<th data-ref="h1" id="size" style="text-align:right">Size<sup class="footnote-ref"><a href="#fn1" id="fnref1">[1]</a></sup>' +
  '<span class="footnote" data-ref="n" data-note="footnote" id="fn1">The note</span></th></tr></thead>' +
  '<tbody data-ref="b"><tr data-ref="r1"><td data-ref="c1">one</td></tr><tr data-ref="r2"><td data-ref="c2">two</td></tr></tbody></table>';

/** The page Paged.js starts when it broke before row 2: only the rebuilt ancestors and the row. */
const CONTINUED =
  '<table data-ref="t" data-split-from="t"><tbody data-ref="b" data-split-from="b"><tr data-ref="r2"></tr></tbody></table>';

const headers = (root: ParentNode): Element[] => Array.from(root.querySelectorAll("thead"));

describe("repeatTableHeaders (#498)", () => {
  it("relies on the hooks and the split mark of the installed Paged.js", () => {
    const layout = readFileSync("node_modules/pagedjs/src/chunker/layout.js", "utf8");
    expect(layout).toContain("this.hooks.onPageLayout.trigger(wrapper, prevBreakToken, this)");
    expect(layout).toContain("this.hooks.renderNode.triggerSync(clone, node, this)");
    expect(layout).toContain("this.hooks.onOverflow.triggerSync(overflow, rendered, bounds, this)");
    // `null` must replace the overflow Paged.js found; only undefined keeps it.
    expect(layout).toContain('if (typeof newOverflow != "undefined") {');
    const dom = readFileSync("node_modules/pagedjs/src/utils/dom.js", "utf8");
    expect(dom).toContain('parent.setAttribute("data-split-from", parent.getAttribute("data-ref"));');
  });

  it("puts a copy of the header above the first row of a continued table", () => {
    const source = html(SOURCE);
    const page = html(CONTINUED);
    const added = repeatTableHeaders(page.querySelector("tr")!, source.querySelector('[data-ref="r2"]')!);

    expect(added).toEqual(headers(page));
    expect(page.querySelector("table")!.firstElementChild).toBe(added[0]);
    expect(added[0]!.hasAttribute(REPEATED_HEADER_ATTR)).toBe(true);
    expect(added[0]!.querySelector("th")!.style.textAlign).toBe("right");
  });

  it("copies no identity: no ref, no id, no second note", () => {
    const source = html(SOURCE);
    const page = html(CONTINUED);
    const [copy] = repeatTableHeaders(page.querySelector("tr")!, source.querySelector('[data-ref="r2"]')!);

    expect(copy!.textContent).toBe("Size[1]");
    expect(copy!.matches("[data-ref]") || copy!.querySelector("[data-ref], [id]")).toBeFalsy();
    expect(copy!.querySelector("a")!.getAttribute("href")).toBe("#fn1");
    // The source keeps its own.
    expect(source.querySelector("thead")!.getAttribute("data-ref")).toBe("h");
    expect(source.querySelector("#fn1")).not.toBeNull();
  });

  it("leaves a table that starts on this page alone", () => {
    const source = html(SOURCE);
    const page = html(SOURCE);
    expect(repeatTableHeaders(page.querySelector('[data-ref="r1"]')!, source.querySelector('[data-ref="r1"]')!)).toEqual([]);
    expect(headers(page)).toHaveLength(1);
  });

  it("leaves a page that begins inside the header itself alone", () => {
    const source = html(SOURCE);
    const page = html('<table data-ref="t" data-split-from="t"><thead data-ref="h" data-split-from="h"><tr data-ref="hr"></tr></thead></table>');
    expect(repeatTableHeaders(page.querySelector("tr")!, source.querySelector('[data-ref="hr"]')!)).toEqual([]);
    expect(headers(page)).toHaveLength(1);
  });

  it("adds nothing when the page begins in a caption, before the header", () => {
    const source = html(
      '<table data-ref="t"><caption data-ref="cap">A long caption</caption><thead><tr><th>Head</th></tr></thead><tbody></tbody></table>',
    );
    const page = html('<table data-ref="t" data-split-from="t"><caption data-ref="cap" data-split-from="cap">caption</caption></table>');
    expect(repeatTableHeaders(page.querySelector("caption")!.firstChild!, source.querySelector("caption")!.firstChild!)).toEqual([]);
    expect(headers(page)).toEqual([]);
  });

  it("keeps the ids inside a drawing, which its own styles address", () => {
    const source = html(
      '<table data-ref="t"><thead><tr><th id="h">Head<svg id="mmd-1" data-ref="s"><style>#mmd-1 path{fill:red}</style><path id="p"/></svg></th></tr></thead>' +
        '<tbody><tr data-ref="r2"><td>two</td></tr></tbody></table>',
    );
    const page = html(CONTINUED);
    const [copy] = repeatTableHeaders(page.querySelector("tr")!, source.querySelector('[data-ref="r2"]')!);
    expect(Array.from(copy!.querySelectorAll("[id]"), (el) => el.id)).toEqual(["mmd-1", "p"]);
    expect(copy!.querySelector("[data-ref]")).toBeNull();
  });

  it("adds nothing for a table without a header, or with an empty one", () => {
    for (const thead of ["", "<thead><tr><th></th></tr></thead>"]) {
      const source = html(`<table data-ref="t">${thead}<tbody><tr data-ref="r2"><td>two</td></tr></tbody></table>`);
      const page = html(CONTINUED);
      expect(repeatTableHeaders(page.querySelector("tr")!, source.querySelector('[data-ref="r2"]')!)).toEqual([]);
      expect(headers(page)).toEqual([]);
    }
  });

  it("repeats both headers when a table inside a cell continues", () => {
    const inner = '<table data-ref="i"><thead><tr><th>Inner</th></tr></thead><tbody><tr data-ref="ir"><td>x</td></tr></tbody></table>';
    const source = html(`<table data-ref="o"><thead><tr><th>Outer</th></tr></thead><tbody><tr><td>${inner}</td></tr></tbody></table>`);
    const page = html(
      '<table data-split-from="o"><tbody><tr><td><table data-split-from="i"><tbody><tr data-ref="ir"></tr></tbody></table></td></tr></tbody></table>',
    );
    const added = repeatTableHeaders(page.querySelector('[data-ref="ir"]')!, source.querySelector('[data-ref="ir"]')!);
    expect(added.map((copy) => copy.textContent)).toEqual(["Inner", "Outer"]);
    expect(headers(page).map((copy) => copy.textContent)).toEqual(["Outer", "Inner"]);
  });
});

describe("dropCrowdingHeaders (#498)", () => {
  const PAGE = { height: 1000 } as DOMRect;

  function laidOut(headerHeight: number): { page: HTMLElement; copies: HTMLElement[] } {
    const page = html(
      `<table><thead ${REPEATED_HEADER_ATTR}><tr><th>Head</th></tr></thead><tbody><tr id="r1"><td>one</td></tr><tr id="r2"><td>two</td></tr></tbody></table>`,
    );
    const copies = [page.querySelector<HTMLElement>("thead")!];
    copies[0]!.getBoundingClientRect = () => ({ height: headerHeight }) as DOMRect;
    return { page, copies };
  }

  const from = (node: Element): Range => {
    const range = document.createRange();
    range.selectNode(node);
    return range;
  };

  it("keeps the header while rows fit under it", () => {
    const { page, copies } = laidOut(40);
    const layout = { findOverflow: vi.fn() };
    expect(dropCrowdingHeaders(copies, undefined, page, PAGE, layout)).toBeUndefined();
    expect(dropCrowdingHeaders(copies, from(page.querySelector("#r2")!), page, PAGE, layout)).toBeUndefined();
    expect(headers(page)).toHaveLength(1);
    expect(layout.findOverflow).not.toHaveBeenCalled();
  });

  it("takes it off when the first row does not fit under it, and measures again", () => {
    const { page, copies } = laidOut(40);
    const again = from(page.querySelector("#r2")!);
    const layout = { findOverflow: vi.fn(() => again) };
    expect(dropCrowdingHeaders(copies, from(page.querySelector("#r1")!), page, PAGE, layout)).toBe(again);
    expect(headers(page)).toEqual([]);
    expect(copies).toEqual([]);
  });

  it("reports no overflow with null when the row fits without it", () => {
    const { page, copies } = laidOut(40);
    expect(dropCrowdingHeaders(copies, from(page.querySelector("#r1")!), page, PAGE, { findOverflow: () => undefined })).toBeNull();
  });

  it("takes off a header taller than a quarter of the page", () => {
    const { page, copies } = laidOut(251);
    expect(dropCrowdingHeaders(copies, undefined, page, PAGE, { findOverflow: () => undefined })).toBeNull();
    expect(headers(page)).toEqual([]);
  });

  it("leaves the header alone when Paged.js re-checks a page after layout", () => {
    // page.js checkOverflowAfterResize passes the page's start token where the bounds belong.
    const token = { node: null, offset: 0 } as unknown as DOMRect;
    const { page, copies } = laidOut(40);
    const layout = { findOverflow: vi.fn() };
    expect(dropCrowdingHeaders(copies, undefined, page, token, layout)).toBeUndefined();
    // Another page grew than the one that holds the header.
    expect(dropCrowdingHeaders(copies, from(page.querySelector("#r1")!), html(""), PAGE, layout)).toBeUndefined();
    expect(headers(page)).toHaveLength(1);
    expect(layout.findOverflow).not.toHaveBeenCalled();
  });

  it("does nothing on a page without a repeated header", () => {
    const layout = { findOverflow: vi.fn() };
    expect(dropCrowdingHeaders([], undefined, html(""), PAGE, layout)).toBeUndefined();
    expect(layout.findOverflow).not.toHaveBeenCalled();
  });
});
