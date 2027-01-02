/**
 * The markers of left-to-right lists, where the browser has them. html2canvas-pro draws its own: a bullet
 * half as wide again that touches the words, and a number two pixels too low. So in the disposable clone each
 * item holds its marker as an ordinary box or text, out of the flow, where what hides, fades or covers the
 * item does the same to it. Right-to-left lists: `paintRtlListMarkers`.
 */

import { listNumbers } from "./rightToLeft";

/** Bullets that are drawn as a shape, the same in every font. */
const SHAPES: Record<string, string> = { disc: "border-radius:50%", circle: "border-radius:50%", square: "" };
const ROMAN = ["", "i", "ii", "iii", "iv", "v", "vi", "vii", "viii", "ix"];

/** A number as the browser writes it, or undefined for a style that only the renderer knows. */
export function numeral(type: string, number: number): string | undefined {
  if (type === "decimal") return String(number);
  const [, letterCase, kind] = /^(lower|upper)-(alpha|latin|roman)$/.exec(type) ?? [];
  if (!kind) return undefined;
  if (number < 1 || (kind === "roman" && number > 3_999)) return String(number);
  let text = "";
  if (kind === "roman") {
    const digits = Array.from(String(number), Number).reverse();
    digits.forEach((digit, place) => {
      const [one, five, ten] = ["ivx", "xlc", "cdm", "m"][place]!;
      text = ROMAN[digit]!.replace(/[ivx]/g, (sign) => (sign === "i" ? one : sign === "v" ? five : ten) ?? "") + text;
    });
  } else {
    for (let rest = number; rest > 0; rest = Math.floor((rest - 1) / 26)) text = String.fromCharCode(97 + ((rest - 1) % 26)) + text;
  }
  return letterCase === "upper" ? text.toUpperCase() : text;
}

const BLOCK = "p, li, div, pre, blockquote, h1, h2, h3, h4, h5, h6, dt, dd, figure, figcaption";

/** How far the letters of a font reach above and below the baseline. */
interface Reach { ascent: number; descent: number }

/** An empty marker keeps the line that an item without words has; the renderer takes it for none at all. */
const UNSEEN = '"\\200b"';

interface Painted {
  item: HTMLElement;
  marker: HTMLElement;
  padding: number;
  /** The height of a line. */
  line: number;
  scale: number;
  /** Where the marker's own box belongs, or the right end and the top of its letters: from the item's left and from its first line. */
  left: number;
  top: number;
  /** What the item begins with, how far below the item's top, and whether that is not the line of a list inside it. */
  start: { part: Node; below: number; own: boolean } | undefined;
  /** Of an item that begins with nothing. */
  height: number | undefined;
}

/** Whether a box cuts off what is in the item, but not what is placed from a box outside it, as a marker is. */
function isCutOff(item: HTMLElement, view: Window): boolean {
  for (let box: HTMLElement | null = item; box; box = box.parentElement) {
    const { overflow, position } = view.getComputedStyle(box);
    if (position !== "static") return false;
    if (overflow !== "visible") return true;
  }
  return false;
}

/** An item that runs on in the next column has a box in each; its marker stands at the first. */
const firstBox = (item: HTMLElement): DOMRect => item.getClientRects?.()[0] ?? item.getBoundingClientRect();

/** The width of a box as it was laid out, before a block is shrunk to fit: `offsetWidth` without its rounding. */
function laidOutWidth(style: CSSStyleDeclaration): number {
  const around = style.boxSizing === "border-box" ? [] : [style.paddingLeft, style.paddingRight, style.borderLeftWidth, style.borderRightWidth];
  return [style.width, ...around].reduce((sum, width) => sum + (parseFloat(width) || 0), 0);
}

/** What stands on the first line of an item: its words, if they are ordinary text, or the picture before them. */
function firstLine(item: HTMLElement): { words?: Text; picture?: Element } {
  const walker = item.ownerDocument.createTreeWalker(item, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
  let picture: Element | undefined;
  while (walker.nextNode()) {
    const node = walker.currentNode as Element | Text;
    if ("matches" in node) {
      if (node.matches("br, hr, table, svg")) return { picture };
      if (node.matches("img")) picture ??= node;
    } else if (node.data.trim()) {
      const parent = node.parentElement!;
      const sameLine = !picture || picture.closest(BLOCK) === parent.closest(BLOCK);
      return sameLine && !parent.closest(".katex, sup, sub") ? { words: node } : { picture };
    }
  }
  return { picture };
}

/**
 * Only from a place inside it can a box that cuts its content off cut off a marker too. Before any marker is placed,
 * since this changes where positions count from.
 */
export function holdMarkersInClippedBoxes(sheet: HTMLElement): void {
  const view = sheet.ownerDocument.defaultView;
  if (!view) return;
  const clipped = Array.from(sheet.querySelectorAll<HTMLElement>('[style*="overflow" i] li, li[style*="overflow" i]')).filter((item) => isCutOff(item, view));
  for (const item of clipped) item.style.position = "relative";
}

export function paintListMarkers(sheet: HTMLElement): void {
  const doc = sheet.ownerDocument;
  const view = doc.defaultView;
  const items = sheet.querySelectorAll<HTMLElement>("li");
  if (!view || items.length === 0) return;
  const numbers = listNumbers(sheet);

  const context = doc.createElement("canvas").getContext("2d");
  const known = new Map<string, Reach>();
  const reachOf = (style: CSSStyleDeclaration): Reach => {
    const font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
    let reach = known.get(font);
    if (!reach) {
      if (context) context.font = font;
      const measured = context?.measureText("x");
      const size = parseFloat(style.fontSize) || 16;
      reach = { ascent: measured?.fontBoundingBoxAscent || size * 0.9, descent: measured?.fontBoundingBoxDescent || size * 0.25 };
      known.set(font, reach);
    }
    return reach;
  };

  const range = doc.createRange();
  const topOf = (part: Node | null): number | undefined => {
    if (!part) return undefined;
    range.selectNodeContents(part);
    return Array.from(range.getClientRects?.() ?? []).find((rect) => rect.width > 0)?.top;
  };

  // Everything is measured before anything is written, so a page is laid out a few times and not for each item.
  const painted: Painted[] = [];
  for (const item of items) {
    const style = view.getComputedStyle(item);
    const type = style.listStyleType;
    const shape = Object.hasOwn(SHAPES, type) ? SHAPES[type] : undefined;
    const place = numbers.get(item);
    const number = shape === undefined && place !== undefined ? numeral(type, place) : undefined;
    if (style.direction === "rtl" || style.display !== "list-item" || style.listStylePosition === "inside"
      || (style.listStyleImage && style.listStyleImage !== "none") || (shape === undefined && number === undefined)) continue;
    const box = firstBox(item);
    if (box.width === 0 || item.closest('[style*="rotate" i]')) continue; // the renderer turns its own with the words
    const scale = box.width / (laidOutWidth(style) || item.offsetWidth || box.width); // not 1 in a block shrunk to fit the page
    const padding = parseFloat(style.paddingTop) || 0;
    const { ascent, descent } = reachOf(style);
    const line = parseFloat(style.lineHeight) || ascent + descent;

    // It stands on the line of the item's first words, or else on the item's own first line.
    const { words, picture } = firstLine(item);
    const start = words ?? item.firstElementChild;
    const startTop = topOf(start);
    const baseline = words && startTop !== undefined
      ? startTop + reachOf(view.getComputedStyle(words.parentElement!)).ascent * scale
      : picture ? picture.getBoundingClientRect().bottom : box.top + ((parseFloat(style.borderTopWidth) || 0) + padding + (line + ascent - descent) / 2) * scale;

    const marker = doc.createElement("span");
    marker.dataset.rasterListMarker = "";
    marker.setAttribute("aria-hidden", "true");
    const css = ["position:absolute;display:block;box-sizing:border-box;margin:0;padding:0;left:0;top:0;text-indent:0;text-transform:none;float:none"];
    let [left, top] = [box.left, baseline];
    if (shape === undefined) {
      marker.textContent = `${number}. `;
      top -= ascent * scale;
      css.push("border:0;width:max-content;white-space:pre", `line-height:${line}px`);
    } else {
      // Size and place as in Chromium; the others differ by less than a pixel.
      const outline = type === "circle" ? 1 : 0; // half of it lies outside the shape
      const size = Math.max(Math.floor((Math.floor((ascent * 2) / 3) + 1) / 2), 2) + outline;
      left -= (Math.floor((ascent * 2) / 3) + 7 + outline / 2) * scale;
      top -= (ascent / 3 + size / 2) * scale;
      css.push(shape, `width:${size}px;height:${size}px`, outline ? "border:1px solid currentcolor" : `border:0;background:${style.color}`);
    }
    marker.style.cssText = css.join(";");
    // Of an item that begins with another list, the inner one owns the line.
    const own = (words ? words.parentElement : start as Element | null)?.closest("li") === item;
    painted.push({ item, marker, padding, line, scale, left: left - box.left, top: top - (startTop ?? box.top), start: start && startTop !== undefined ? { part: start, below: startTop - box.top, own } : undefined, height: startTop === undefined ? box.height : undefined });
  }
  for (const { item, marker } of painted) {
    item.append(marker);
    item.style.setProperty("list-style-type", UNSEEN, "important");
  }

  // Firefox makes a line with a bullet a little higher than one without, and Safari moves a listing that begins an
  // item. What follows must stay where it is. A larger step is a move to the next column.
  const lower = painted.map(({ item, start, height }) => {
    const box = firstBox(item);
    if (start) return start.own ? start.below - ((topOf(start.part) ?? NaN) - box.top) : 0;
    return height === undefined ? 0 : height - box.height;
  });
  painted.forEach(({ item, padding, line, scale }, index) => {
    const size = Math.abs(lower[index]!);
    if (size > 0.01 && size < line * 1.5 * scale) item.style.setProperty("padding-top", `${padding + lower[index]! / scale}px`, "important");
  });
  // Measured again, since Firefox may have put other lines into the next column by now.
  const moves = painted.map(({ item, marker, scale, start, ...from }) => {
    const number = marker.textContent !== "";
    const at = firstBox(item);
    const [left, top] = [at.left + from.left, (start ? topOf(start.part) ?? NaN : at.top) + from.top];
    const box = marker.getBoundingClientRect(); // measured at its origin, whatever that is
    return { left: (left - (number ? box.right : box.left)) / scale, top: (top - (number ? topOf(marker) ?? NaN : box.top)) / scale };
  });
  painted.forEach(({ marker }, index) => {
    const { left, top } = moves[index]!;
    if (Number.isFinite(left)) marker.style.left = `${left}px`;
    if (Number.isFinite(top)) marker.style.top = `${top}px`;
  });
}
