import { describe, expect, it } from "vitest";
import { keepNotedLineWhole } from "../src/paginate/notedLine";

// jsdom has no layout: the boxes below stand for the page of #494, where the text kept 17.3 px
// for a line of 26.4 px. The laid-out document is in tests/e2e/pagination-completeness.spec.ts.

const at = (left: number, right: number, bottom: number) => () => ({ left, right, bottom }) as DOMRect;

function sheet(lineBottom: number, callLeft = 100): { area: HTMLElement; inner: HTMLElement; note: HTMLElement; call: HTMLElement; paragraph: HTMLElement } {
  const root = document.createElement("div");
  root.innerHTML =
    '<div class="pagedjs_area" style="--pagedjs-footnotes-height:900px"><div class="pagedjs_page_content"><p>Text<sup>[1]</sup>' +
    '<a data-footnote-call="n1" data-ref="n1"></a></p></div><div class="pagedjs_footnote_area"><div class="pagedjs_footnote_content">' +
    '<div class="pagedjs_footnote_inner_content" style="height:886px"><span data-note="footnote" data-ref="n1">The note</span></div></div></div></div>';
  const find = (selector: string): HTMLElement => root.querySelector<HTMLElement>(selector)!;
  find(".pagedjs_page_content").getBoundingClientRect = at(0, 600, 17.3);
  const call = find("a");
  // Only as a strut at the line's bottom does the empty call show where the line ends.
  call.getBoundingClientRect = () => at(callLeft, callLeft, call.style.verticalAlign === "bottom" ? lineBottom : 17)();
  return { area: find(".pagedjs_area"), inner: find(".pagedjs_footnote_inner_content"), note: find("span"), call, paragraph: find("p") };
}

const notes = (area: HTMLElement): string => area.style.getPropertyValue("--pagedjs-footnotes-height");

describe("keepNotedLineWhole (#494)", () => {
  it("gives the citing line its full height back from the notes", () => {
    const { area, inner, note, call } = sheet(26.4);
    keepNotedLineWhole(note);
    expect(notes(area)).toBe("890px");
    expect(inner.style.height).toBe("876px");
    expect(call.hasAttribute("style"), "the call is as it was").toBe(false);
  });

  it("finds the call inside a node rendered with its notes", () => {
    const { area, paragraph } = sheet(26.4);
    keepNotedLineWhole(paragraph);
    expect(notes(area)).toBe("890px");
  });

  it("changes nothing when the line fits, or already moves to the next page", () => {
    for (const { area, inner, note } of [sheet(17.3), sheet(26.4, 640)]) {
      keepNotedLineWhole(note);
      expect(notes(area)).toBe("900px");
      expect(inner.style.height).toBe("886px");
    }
  });

  it("never takes more than the notes have, and ignores a node off the page", () => {
    const { area, note } = sheet(2000);
    keepNotedLineWhole(note);
    expect(notes(area)).toBe("0px");
    expect(() => keepNotedLineWhole(document.createElement("span"))).not.toThrow();
    expect(() => keepNotedLineWhole(document.createTextNode("x"))).not.toThrow();
  });
});
