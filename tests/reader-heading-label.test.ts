import { describe, expect, it } from "vitest";
import { decorateCopy } from "../src/desktop/reader/copy";

/** What a screen reader is told a heading is called, once its copy buttons stand in it. */
function labelOf(inner: string): string | null {
  const root = document.createElement("article");
  root.innerHTML = `<h2 id="h" data-src="0-1">${inner}</h2>`;
  decorateCopy(root, { lines: ["## heading"], fences: new Map() }, "a.md");
  expect(root.querySelectorAll(".reader-heading-tool")).toHaveLength(2);
  return root.querySelector("h2")!.getAttribute("aria-label");
}

describe("the name of a heading", () => {
  it("is its words, without the copy buttons", () => expect(labelOf("Set <em>up</em>")).toBe("Set up"));
  it("says what a picture in it shows", () => expect(labelOf('<img alt="Logo" src="data:,"> Notes')).toBe("Logo Notes"));
  it("says a logo that comes for each theme once", () => {
    expect(labelOf('<picture><img class="theme-light-only" alt="Logo"><img class="theme-dark-only" alt="Logo"></picture> Notes')).toBe("Logo Notes");
    expect(labelOf('<img class="theme-dark-only" alt="Moon"> Notes')).toBe("Moon Notes");
  });
  it("is left to the screen reader when an equation is in it", () =>
    expect(labelOf('Half: <span class="katex"><span class="katex-mathml">1/2</span></span>')).toBeNull());
});
