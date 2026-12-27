import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mountOutlineCursor } from "../src/desktop/reader/outlineCursor";
import { keepPlace, lastAbove, placeIn, showPlace } from "../src/desktop/reader/place";

// jsdom has no layout. Here every element with data-h is that many px high (times `scale`), a holder is as high
// as what it holds, and the view is 400 px high with its top at 40.
const VIEW = 40;
let scale = 1;
let resized: Array<() => void> = [];
const original = Element.prototype.getBoundingClientRect;
const height = (node: Element): number => node.hasAttribute("data-h") ? Number(node.getAttribute("data-h")) * scale
  : [...node.children].reduce((sum, child) => sum + height(child), 0);
function above(node: Element): number {
  if (node.id === "content") return 0;
  let sum = above(node.parentElement!);
  for (let before = node.previousElementSibling; before; before = before.previousElementSibling) sum += height(before);
  return sum;
}
const get = (id: string): HTMLElement => document.getElementById(id)!;
const scroll = (): HTMLElement => get("scroll");
const to = (top: number): void => { scroll().scrollTop = top; scroll().dispatchEvent(new Event("scroll")); };

beforeEach(() => {
  scale = 1; resized = [];
  document.body.innerHTML = `<div class="shell-panel-body"><nav id="outline"></nav></div><div id="scroll"><article id="content">
    <h1 id="a" data-h="100"></h1><p id="p1" data-h="500"></p><a data-h="0"></a><h2 id="b" data-h="100"></h2>
    <ul id="list"><li id="l1" data-h="300"></li><li id="l2" data-h="300"></li></ul>
    <details id="closed"><p data-h="0"></p></details><h2 id="c" data-h="100"></h2><p data-h="60"></p><h3 id="d" data-h="100"></h3><p id="end" data-h="40"></p></article></div>`;
  Element.prototype.getBoundingClientRect = function () {
    if (this.id === "scroll" || !this.closest("#content")) return { top: VIEW, bottom: VIEW + 400, width: 800, height: 400 } as DOMRect;
    const h = height(this), top = VIEW + above(this) - scroll().scrollTop;
    return { top, bottom: top + h, height: h, width: h ? 700 : 0 } as DOMRect;
  };
  Object.defineProperties(scroll(), { clientHeight: { value: 400 }, scrollHeight: { get: () => height(get("content")) } });
  Object.defineProperty(get("outline"), "clientHeight", { value: 300 });
  vi.stubGlobal("ResizeObserver", class { constructor(run: () => void) { resized.push(run); } observe(): void {} });
});
afterEach(() => { Element.prototype.getBoundingClientRect = original; vi.unstubAllGlobals(); document.body.replaceChildren(); });

it("finds the last block that starts above a line, past those without a box", () => {
  const items = get("content").children;
  expect(lastAbove(items, VIEW - 1)).toBe(null);
  expect(lastAbove(items, VIEW)!.id).toBe("a");
  expect(lastAbove(items, VIEW + 599)!.id).toBe("p1");
  expect(lastAbove(items, VIEW + 600)!.id).toBe("b");
  expect(lastAbove(items, Infinity)!.id).toBe("end");
});

it("shows the same words at the top after every block has another height", () => {
  to(350); // half way down the first paragraph
  const place = placeIn(scroll(), get("content"));
  expect([place.block!.id, place.part]).toEqual(["p1", 0.5]);
  scale = 2;
  showPlace(scroll(), place);
  expect(scroll().scrollTop).toBe(700);
  scale = 1;
  to(1075); // inside a list: its second item, a quarter down
  const item = placeIn(scroll(), get("content"));
  expect([item.block!.id, item.part]).toEqual(["l2", 0.25]);
  get("l2").remove();
  showPlace(scroll(), item); // gone since: the old offset
  expect(scroll().scrollTop).toBe(1075);
});

it("goes back to the summary of a section that was folded since", () => {
  const section = get("closed");
  section.innerHTML = "<summary data-h='30'></summary><p id='inside' data-h='400'></p>";
  section.setAttribute("open", "");
  to(1430);
  const place = placeIn(scroll(), get("content"));
  expect([place.block!.id, place.part]).toEqual(["inside", 0.25]);
  section.removeAttribute("open");
  to(0);
  showPlace(scroll(), place);
  expect(scroll().scrollTop).toBe(1300);
});

it("stays with a list item whose words stand around a bold term", () => {
  get("l2").innerHTML = "<strong data-h='20'>Term</strong> and many lines of plain text";
  to(1075);
  const item = placeIn(scroll(), get("content"));
  expect([item.block!.id, item.part]).toEqual(["l2", 0.25]);
});

it("names a line of code, never the Copy button that rides along beside it", () => {
  get("p1").insertAdjacentHTML("afterend", `<div class="reader-code"><pre><code><span id="n1" data-h="20"></span><span id="n2" data-h="20"></span></code></pre><button data-h="28"></button></div>`);
  to(630); // half way down the second line
  const line = placeIn(scroll(), get("content"));
  expect([line.block!.id, line.part]).toEqual(["n2", 0.5]);
  to(650); // past the code, where the button is the last thing to start above the view
  expect(placeIn(scroll(), get("content")).block!.id).toBe("n2");
});

it("keeps the place when the width changes, not when someone scrolled or the document starts there", () => {
  const content = get("content");
  let width = 700;
  Object.defineProperty(content, "clientWidth", { get: () => width });
  const keeping = keepPlace(scroll(), content);
  const resize = (next: number, factor: number): void => { width = next; scale = factor; resized.forEach(run => run()); };
  resize(500, 1.5);
  expect(scroll().scrollTop).toBe(0);
  to(150 + 375);
  resize(700, 1);
  expect(scroll().scrollTop).toBe(350);
  resize(0, 1); // behind a PDF
  resize(700, 1);
  expect(scroll().scrollTop).toBe(350);
  scroll().scrollTop = 20; // a jump made together with the change, before its scroll event
  resize(500, 1.5);
  expect(scroll().scrollTop).toBe(20);
  to(150);
  keeping(() => { scale = 3; });
  expect(scroll().scrollTop).toBe(300);
});

it("marks the section on screen in the outline, and the one gone to until the reader scrolls", () => {
  const outline = get("outline");
  outline.innerHTML = ["a", "b", "c", "d"].map(id => `<a href="#${id}">${id}</a>`).join("");
  const cursor = mountOutlineCursor(scroll(), get("content"), outline);
  const marked = (): string[] => [...outline.querySelectorAll('[aria-current="location"]')].map(link => link.textContent!);
  cursor.refresh();
  expect(marked()).toEqual(["a"]);
  to(470); // "b" is 130 px down the view: above a third of it
  expect(marked()).toEqual(["a"]);
  to(500);
  expect(marked()).toEqual(["b"]);
  to(1200); // the end: "c" and "d" can never come to the top
  expect(marked()).toEqual(["d"]);
  cursor.aim(get("c"));
  to(1190);
  expect(marked()).toEqual(["c"]);
  scroll().dispatchEvent(new Event("scrollend")); // still on screen
  expect(marked()).toEqual(["c"]);
  to(500); // found by the browser's own search
  scroll().dispatchEvent(new Event("scrollend"));
  expect(marked()).toEqual(["b"]);
  cursor.aim(get("c"));
  to(1190);
  scroll().dispatchEvent(new Event("wheel"));
  to(1200);
  expect(marked()).toEqual(["d"]);
  outline.innerHTML = "<a>a</a>"; // built again for another text
  get("b").remove(); get("c").remove(); get("d").remove();
  cursor.refresh();
  expect(marked()).toEqual(["a"]);
});
