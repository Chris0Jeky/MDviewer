import { describe, expect, it, vi } from "vitest";
import { ATTRS } from "../src/app/dom";
import { SHRINK_LIMIT, type PageArea } from "../src/paginate/measure";
import { markWideTables, shrinkToFit } from "../src/paginate/shrinkToFit";

// Regression pin for Tier-3 shrink-to-fit (src/paginate/shrinkToFit.ts).
// jsdom has no layout engine, so the natural height is stubbed through the
// recorded `data-mdv-source-height` attribute — the same value
// recordSplittableSourceHeights would have stored pre-pagination — instead of
// measuring a real probe. If the scaling block were dropped, the first
// test fails: zoom and data-shrunk would stay empty.
const AREA: PageArea = { widthPx: 800, heightPx: 1000 };

/** Detached container holding a single <pre> with a stubbed natural height. */
function preWithRecordedHeight(recordedHeight: number): { root: HTMLElement; pre: HTMLElement } {
  const root = document.createElement("div");
  const pre = document.createElement("pre");
  pre.textContent = "const x = 1;";
  pre.setAttribute(ATTRS.atomicSourceHeight, String(recordedHeight));
  root.appendChild(pre);
  return { root, pre };
}

describe("shrinkToFit regression pin", () => {
  it("scales a block at ~1.1x page height and reserves its shrunk footprint", () => {
    const naturalHeight = AREA.heightPx * 1.1;
    const { root, pre } = preWithRecordedHeight(naturalHeight);

    shrinkToFit(root, AREA);

    const scale = (AREA.heightPx - 2) / naturalHeight;
    // Zoom (not a transform) so the fragmenter sees the shrunk layout height.
    expect(Number.parseFloat(pre.style.zoom)).toBeCloseTo(scale, 6);
    expect(naturalHeight * Number.parseFloat(pre.style.zoom)).toBeCloseTo(AREA.heightPx - 2, 3);
    expect(pre.style.transform).toBe("");
    expect(pre.dataset.shrunk).toBe(scale.toFixed(3));
  });

  it("leaves a block taller than the SHRINK_LIMIT ceiling unscaled", () => {
    const { root, pre } = preWithRecordedHeight(AREA.heightPx * SHRINK_LIMIT + 50);

    shrinkToFit(root, AREA);

    expect(pre.style.zoom).toBe("");
    expect(pre.style.transform).toBe("");
    expect(pre.hasAttribute(ATTRS.shrunk)).toBe(false);
  });
});

describe("nested layout probes", () => {
  it("shares a bounded host across disjoint candidates and leaves no probes attached", () => {
    const root = document.createElement("div");
    root.innerHTML = '<blockquote data-mdv-atomic-id="q">' + "<pre>x</pre>".repeat(65) + "</blockquote>";
    const appended = vi.spyOn(document.body, "appendChild");
    try {
      shrinkToFit(root, AREA);
      expect(appended).toHaveBeenCalledTimes(3);
      expect(document.querySelector("[data-mdv-measure]")).toBeNull();
    } finally { appended.mockRestore(); }
  });

  it("applies the containing figure's zoom before measuring its nested listing", () => {
    const root = document.createElement("div");
    root.innerHTML = '<blockquote data-mdv-atomic-id="q"><figure class="code-figure"><pre>x</pre></figure></blockquote>';
    const layout = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const scale = Number(this.parentElement?.closest("figure")?.getAttribute(ATTRS.shrunk)) || 1;
      return { height: 1100 * scale, top: 0 } as DOMRect;
    });
    try {
      shrinkToFit(root, AREA);
      expect(root.querySelector("figure")!.getAttribute(ATTRS.shrunk)).toBe("0.907");
      expect(root.querySelector("pre")!.hasAttribute(ATTRS.shrunk)).toBe(false);
    } finally { layout.mockRestore(); }
  });
});

describe("markWideTables", () => {
  const table = (...rows: number[]): string =>
    `<table><thead>${rows.map((cells) => `<tr>${"<th>h</th>".repeat(cells)}</tr>`).join("")}</thead><tbody><tr>${"<td>c</td>".repeat(20)}</tr></tbody></table>`;

  it("marks a table by the most cells in a row of its own header", () => {
    const root = document.createElement("div");
    root.innerHTML = [table(6), table(7), table(1, 9), table(10), table(13), table(14), table(3).replace("<table>", `<table data-mdv-wide="14">`), table(3).replace("<tbody>", `<thead><tr>${"<th>h</th>".repeat(9)}</tr></thead><tbody>`), `<table><tbody><tr>${"<td>c</td>".repeat(9)}</tr></tbody></table>`].join("");
    markWideTables(root);
    expect(Array.from(root.querySelectorAll("table"), (one) => one.getAttribute("data-mdv-wide"))).toEqual([null, "7", "7", "10", "10", "14", null, "7", null]);
  });

  it("keeps a header inside a cell apart", () => {
    const root = document.createElement("div");
    root.innerHTML = `<table><thead><tr><th>a</th></tr></thead><tbody><tr><td>${table(8)}</td></tr></tbody></table>`;
    markWideTables(root);
    expect(Array.from(root.querySelectorAll("table"), (one) => one.getAttribute("data-mdv-wide"))).toEqual([null, "7"]);
  });
});
