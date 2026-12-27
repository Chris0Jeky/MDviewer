import { describe, expect, it } from "vitest";
import { capCarriedNotes, keepNotedLineWhole } from "../src/paginate/footnoteRoom";
import { countClonedPages } from "../src/paginate/handler";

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
    expect(inner.style.height).toBe("890px"); // no frame around the notes here
    expect(call.hasAttribute("style"), "the call is as it was").toBe(false);
  });

  it("finds the call inside a node rendered with its notes", () => {
    const { area, paragraph } = sheet(26.4);
    keepNotedLineWhole(paragraph);
    expect(notes(area)).toBe("890px");
  });

  it("sizes the notes' own box too when Paged.js left it open, so they split instead of being cut", () => {
    const { area, inner, note } = sheet(26.4);
    document.body.replaceChildren(area); // computed styles need the document
    inner.style.removeProperty("height");
    inner.parentElement!.style.cssText = "margin-top:8px;padding-top:5.3px;border-top:1px solid";
    keepNotedLineWhole(note);
    expect(notes(area)).toBe("890px");
    expect(inner.style.height).toBe("875px"); // 890 less 14.3, rounded up
  });

  it("changes nothing when the line fits, or already moves to the next page", () => {
    for (const { area, inner, note } of [sheet(17.3), sheet(26.4, 640)]) {
      keepNotedLineWhole(note);
      expect(notes(area)).toBe("900px");
      expect(inner.style.height).toBe("886px");
    }
  });

  it("measures nothing for a node that cites no note", () => {
    // A forced layout per node made a 90-row table with one note take over 30 seconds.
    const { area, paragraph } = sheet(26.4);
    const content = area.querySelector<HTMLElement>(".pagedjs_page_content")!;
    content.getBoundingClientRect = () => { throw new Error("measured"); };
    const plain = document.createElement("td");
    paragraph.append(plain);
    expect(() => keepNotedLineWhole(plain)).not.toThrow();
  });

  it("never takes more than the notes have, and ignores a node off the page", () => {
    const { area, note } = sheet(2000);
    keepNotedLineWhole(note);
    expect(notes(area)).toBe("0px");
    expect(() => keepNotedLineWhole(document.createElement("span"))).not.toThrow();
    expect(() => keepNotedLineWhole(document.createTextNode("x"))).not.toThrow();
  });
});

describe("capCarriedNotes", () => {
  const PAGE = 972;
  function carried(height: number): { page: HTMLElement; area: HTMLElement; inner: HTMLElement } {
    const { area, inner } = sheet(0);
    area.style.setProperty("--pagedjs-footnotes-height", `${height}px`);
    inner.style.removeProperty("height");
    area.getBoundingClientRect = () => ({ height: PAGE }) as DOMRect;
    return { page: area.parentElement!, area, inner };
  }

  it("holds notes longer than a page to the page, so Paged.js carries the rest on", () => {
    const { page, area, inner } = carried(2100);
    capCarriedNotes(page, false);
    expect(notes(area)).toBe("972px");
    expect(inner.style.height).toBe("972px");
  });

  it("leaves room for text when text is still to come", () => {
    const { page, area } = carried(960);
    capCarriedNotes(page, true);
    expect(notes(area)).toBe("729px");
  });

  it("leaves notes that fit alone, and a page without any", () => {
    const fitting = carried(300);
    capCarriedNotes(fitting.page, true);
    expect(notes(fitting.area)).toBe("300px");
    expect(fitting.inner.style.height).toBe("");
    fitting.area.style.removeProperty("--pagedjs-footnotes-height");
    capCarriedNotes(fitting.page, true);
    expect(notes(fitting.area)).toBe("");
  });
});

describe("countClonedPages", () => {
  it("counts and numbers the pages Paged.js added for notes", () => {
    const numbers = [1, 2, 2]; // two pages cloned in a row from the first: neither was counted
    const sheets = numbers.map(() => Object.assign(document.createElement("div"), { className: "pagedjs_first_page" }));
    const chunker = {
      total: 1,
      pages: numbers.map((_, at) => ({ element: sheets[at]!, index: (position: number) => { numbers[at] = position + 1; } })),
      pagesArea: document.createElement("div"),
    };
    countClonedPages(chunker);
    expect(chunker.total).toBe(3);
    expect(numbers).toEqual([1, 2, 3]);
    expect(chunker.pagesArea.style.getPropertyValue("--pagedjs-page-count")).toBe("3");
    expect(sheets.map((sheet) => sheet.className), "only page 1 is the title page").toEqual(["pagedjs_first_page", "", ""]);
  });
});
