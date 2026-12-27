import { afterEach, expect, it, vi } from "vitest";
import { addLinks, linkAreas } from "../src/export/links";

// jsdom has no layout: data-box is "left,top,width,height" in px on a page of 100 by 200, several with ";".
const originals = [Element.prototype.getBoundingClientRect, Element.prototype.getClientRects] as const;
const boxes = (element: Element): DOMRect[] => {
  const offset = element.closest<HTMLElement>(".page")!.dataset.at!;
  return (element.getAttribute("data-box") ?? "").split(";").filter(Boolean).map(text => {
    const [left, top, width, height] = text.split(",").map(Number) as [number, number, number, number];
    const y = top + Number(offset);
    return { left, top: y, width, height, right: left + width, bottom: y + height } as DOMRect;
  });
};
function pages(...html: string[]): HTMLElement[] {
  Element.prototype.getClientRects = function () { return boxes(this) as unknown as DOMRectList; };
  Element.prototype.getBoundingClientRect = function () { return boxes(this)[0] ?? ({ left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 } as DOMRect); };
  document.body.innerHTML = html.map((page, n) => `<div class="page" data-at="${n * 300}" data-box="0,0,100,200">${page}</div>`).join("");
  return [...document.querySelectorAll<HTMLElement>(".page")];
}
afterEach(() => {
  [Element.prototype.getBoundingClientRect, Element.prototype.getClientRects] = originals;
  document.body.replaceChildren();
});

it("lays one area over each line of a web link, and over a picture in it", () => {
  const [areas] = linkAreas(pages(`<a href="https://example.com/ä (1)" data-box="50,20,50,10;0,30,25,10"><img data-box="50,0,10,30"></a>`));
  const target = { url: "https://example.com/%C3%A4%20(1)" };
  expect(areas).toEqual([
    { x: 0.5, y: 0.1, width: 0.5, height: 0.05, target },
    { x: 0, y: 0.15, width: 0.25, height: 0.05, target },
    { x: 0.5, y: 0, width: 0.1, height: 0.15, target },
  ].map(area => ({ ...area, y: expect.closeTo(area.y), height: expect.closeTo(area.height), width: expect.closeTo(area.width) })));
});

it("leads a section link to the page and place of its target, also on a later page", () => {
  const box = `data-box="0,0,10,10"`;
  const [first, second] = linkAreas(pages(
    `<a href="#caf%C3%A9" ${box}>a</a><a href="#old" ${box}>b</a><a href="#nowhere" ${box}>c</a>`,
    `<h2 id="café" data-box="0,50,100,20"><a href="#café" ${box}>itself</a></h2><a name="old" data-box="0,150,0,10"></a><a href="#top" ${box}>d</a><p id="café"></p>`));
  expect(first!.map(area => area.target)).toEqual([{ page: 1, top: 0.25 }, { page: 1, top: 0.75 }]);
  expect(second!.map(area => area.target)).toEqual([{ page: 0, top: 0 }]);
});

it("finds an id before an anchor of that name, and follows a link inside the section it names", () => {
  const box = `data-box="0,0,10,10"`;
  const [areas] = linkAreas(pages(
    `<a name="install" data-box="0,20,0,10"></a><div id="steps" data-box="0,40,100,60"><a href="#steps" ${box}>again</a><a href="#install" ${box}>go</a></div><h2 id="install" data-box="0,100,100,20"></h2>`));
  expect(areas!.map(area => area.target)).toEqual([{ page: 0, top: 0.2 }, { page: 0, top: 0.5 }]);
});

it("leaves out addresses a PDF cannot follow, links without a box and what lies outside the page", () => {
  const box = `data-box="0,0,10,10"`;
  const [areas] = linkAreas(pages(
    `<a href="javascript:alert(1)" ${box}>a</a><a href="file:///C:/a" ${box}>b</a><a href="data:text/html,x" ${box}>c</a><a href="docs/a.md" ${box}>d</a>
     <a data-local-href="b.md" ${box}>e</a><a href="https://hidden.example">f</a><a href="https://outside.example" data-box="0,250,10,10">g</a>
     <a href="mailto:a@example.com" ${box}>h</a><a href="//example.com/x" data-box="90,190,30,30">i</a>`));
  expect(areas!.map(area => area.target)).toEqual([{ url: "mailto:a@example.com" }, { url: "https://example.com/x" }]);
  expect(areas![1]!.x + areas![1]!.width).toBe(1);
  expect(areas![1]!.y + areas![1]!.height).toBe(1);
});

it("covers only what the picture shows of a link: not what a box cuts off, nor what is left out", () => {
  const [areas] = linkAreas(pages(
    `<div style="overflow:hidden" data-box="0,0,30,10"><a href="https://cut.example" data-box="10,0,80,10">long</a><a href="https://gone.example" data-box="50,0,20,10">b</a></div>
     <div data-html2canvas-ignore="true"><a href="https://ignored.example" data-box="0,20,10,10">c</a></div>`));
  expect(areas).toEqual([{ x: 0.1, y: 0, width: expect.closeTo(0.2), height: 0.05, target: { url: "https://cut.example/" } }]);
});

it("writes the areas in the units of the page", () => {
  const link = vi.fn();
  addLinks({ link } as never, [
    { x: 0.5, y: 0.25, width: 0.25, height: 0.5, target: { url: "https://example.com/" } },
    { x: 0, y: 0, width: 1, height: 0.5, target: { page: 2, top: 0.5 } },
  ], 200, 300);
  expect(link.mock.calls).toEqual([
    [100, 75, 50, 150, { url: "https://example.com/" }],
    [0, 0, 200, 150, { pageNumber: 3, top: 150 }],
  ]);
});
