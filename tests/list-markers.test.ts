// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { holdMarkersInClippedBoxes, numeral, paintListMarkers } from "../src/export/listMarkers";

describe("the number on a list item", () => {
  it.each([
    ["decimal", 12, "12"], ["decimal", -1, "-1"],
    ["lower-alpha", 1, "a"], ["lower-alpha", 26, "z"], ["lower-alpha", 27, "aa"], ["upper-latin", 703, "AAA"], ["lower-alpha", 0, "0"],
    ["lower-roman", 4, "iv"], ["upper-roman", 1994, "MCMXCIV"], ["lower-roman", 3999, "mmmcmxcix"], ["upper-roman", 4000, "4000"],
  ])("writes %s %i as %s", (type, number, expected) => expect(numeral(type, number)).toBe(expected));

  it("leaves a style it does not know to the renderer", () => expect(numeral("armenian", 3)).toBeUndefined());
});

describe("list markers in Download PDF", () => {
  afterEach(() => document.body.replaceChildren());

  it("draws the markers that the browser shows and leaves every other item alone", () => {
    document.body.innerHTML = `<div id="sheet">
      <ul style="list-style-type:disc"><li>Pears<ul style="list-style-type:circle"><li>Green</li></ul></li><li style="list-style-type:none">Task</li></ul>
      <ol style="list-style-type:decimal"><li data-item-num="4">Four</li><li value="9">Nine</li><li style="list-style-position:inside">Inside</li></ol>
      <ol style="list-style-type:armenian"><li>Other</li></ol>
      <ul dir="rtl" style="direction:rtl;list-style-type:disc"><li>الخبز</li></ul></div>`;
    const sheet = document.getElementById("sheet")!;
    for (const item of sheet.querySelectorAll("li")) item.getBoundingClientRect = () => new DOMRect(40, 0, 200, 20);
    paintListMarkers(sheet);
    const markers = [...sheet.querySelectorAll<HTMLElement>("[data-raster-list-marker]")];
    expect(markers.map((marker) => marker.textContent)).toEqual(["", "", "4. ", "9. "]);
    expect(markers.map((marker) => marker.style.borderRadius)).toEqual(["50%", "50%", "", ""]);
    expect([...sheet.querySelectorAll("li")].map((item) => item.style.getPropertyPriority("list-style-type"))).toEqual(["important", "important", "", "important", "important", "", "", ""]);
  });

  it("an item holds what stands in it only where a box cuts it off", () => {
    document.body.innerHTML = `<div id="sheet" style="overflow:visible"><ul style="list-style-type:disc"><li>Free</li></ul>
      <div style="overflow:hidden"><ul style="list-style-type:disc"><li>Cut off</li></ul></div>
      <div style="overflow:hidden;position:relative"><ul><li>Already held</li></ul></div></div>`;
    const sheet = document.getElementById("sheet")!;
    holdMarkersInClippedBoxes(sheet);
    // A positioned item would take a badge or an Arabic marker that belongs to a box farther out.
    expect([...sheet.querySelectorAll("li")].map((item) => item.style.position)).toEqual(["", "relative", ""]);
  });

  it("adds nothing to a page without lists", () => {
    document.body.innerHTML = `<div id="sheet"><p>Text</p></div>`;
    const before = document.body.innerHTML;
    paintListMarkers(document.getElementById("sheet")!);
    expect(document.body.innerHTML).toBe(before);
  });
});
