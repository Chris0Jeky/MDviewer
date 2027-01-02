/**
 * The markers of left-to-right lists, where the browser has them. html2canvas-pro draws its own: a bullet
 * half as wide again that touches the words, and a number two pixels too low. So the disposable clone gets
 * the browser's as ordinary boxes and text in a layer of their own, where they move nothing, and the
 * renderer's are switched off. Right-to-left lists: `paintRtlListMarkers`.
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

const FONT = ["font-family", "font-weight", "font-style", "font-variant-numeric", "letter-spacing"] as const;

/** How far the letters of a font reach above and below the baseline. */
interface Reach { ascent: number; descent: number }

interface Painted {
  item: HTMLElement;
  marker: HTMLElement;
  top: number;
  padding: number;
  scale: number;
  /** Where the letters of a number start. */
  letters: number | undefined;
  /** What the item begins with, and how far below its top. */
  start: { part: Node; below: number } | undefined;
}

/** The first words of an item, if they stand on a line of ordinary text. */
function firstWords(item: HTMLElement): Text | undefined {
  const walker = item.ownerDocument.createTreeWalker(item, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const text = walker.currentNode as Text;
    if (text.data.trim()) return text.parentElement!.closest(".katex, svg, table, sup, sub") ? undefined : text;
  }
  return undefined;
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

  const layer = doc.createElement("div");
  layer.setAttribute("aria-hidden", "true");
  layer.style.cssText = "position:absolute;left:0;top:0;width:0;height:0;margin:0;padding:0;border:0";
  sheet.append(layer);
  const origin = layer.getBoundingClientRect();
  const range = doc.createRange();

  const topOf = (part: Node | null): number | undefined => {
    if (!part) return undefined;
    range.selectNodeContents(part);
    return Array.from(range.getClientRects?.() ?? []).find((rect) => rect.width > 0)?.top;
  };

  // Everything is measured before anything is written, so a page is laid out twice and not for each item.
  const painted: Painted[] = [];
  for (const item of items) {
    const style = view.getComputedStyle(item);
    const type = style.listStyleType;
    const shape = Object.hasOwn(SHAPES, type) ? SHAPES[type] : undefined;
    const place = numbers.get(item);
    const number = shape === undefined && place !== undefined ? numeral(type, place) : undefined;
    if (style.direction === "rtl" || style.display !== "list-item" || style.listStylePosition === "inside"
      || (style.listStyleImage && style.listStyleImage !== "none") || (shape === undefined && number === undefined)) continue;
    const box = item.getBoundingClientRect();
    if (box.width === 0) continue;
    const scale = box.width / item.offsetWidth || 1; // not 1 in a block shrunk to fit the page
    const padding = parseFloat(style.paddingTop) || 0;
    const { ascent, descent } = reachOf(style);
    const line = parseFloat(style.lineHeight) || ascent + descent;

    // It stands on the line of the item's first words, or else on the item's own first line.
    const words = firstWords(item);
    const start = words ?? item.firstElementChild;
    const startTop = topOf(start);
    const baseline = words && startTop !== undefined
      ? startTop + reachOf(view.getComputedStyle(words.parentElement!)).ascent * scale
      : box.top + ((parseFloat(style.borderTopWidth) || 0) + padding + (line + ascent - descent) / 2) * scale;

    const marker = doc.createElement("span");
    marker.dataset.rasterListMarker = "";
    let [left, top] = [box.left - origin.left, baseline - origin.top];
    const css = ["position:absolute;display:block;box-sizing:border-box;margin:0;padding:0", `visibility:${style.visibility}`];
    if (shape === undefined) {
      marker.textContent = `${number}. `;
      const width = line * scale * 20;
      left -= width;
      top -= ((line + ascent - descent) / 2) * scale;
      css.push("border:0;text-align:right;text-indent:0;white-space:pre", `width:${width}px`, `color:${style.color}`,
        `font-size:${parseFloat(style.fontSize) * scale}px`, `line-height:${line * scale}px`, ...FONT.map((name) => `${name}:${style.getPropertyValue(name)}`));
    } else {
      // Size and place as in Chromium; the others differ by less than a pixel.
      const outline = type === "circle" ? 1 : 0; // half of it lies outside the shape
      const size = (Math.max(Math.floor((Math.floor((ascent * 2) / 3) + 1) / 2), 2) + outline) * scale;
      left -= (Math.floor((ascent * 2) / 3) + 7 + outline / 2) * scale;
      top -= (ascent / 3) * scale + size / 2;
      css.push(shape, `width:${size}px;height:${size}px`, outline ? `border:${scale}px solid ${style.color}` : `border:0;background:${style.color}`);
    }
    css.push(`left:${left}px;top:${top}px`);
    marker.style.cssText = css.join(";");
    // Of an item that begins with another list, the inner one owns the line.
    const own = (start instanceof view.Element ? start : start?.parentElement)?.closest("li") === item;
    painted.push({
      item, marker, top, padding, scale,
      letters: shape === undefined ? baseline - ascent * scale : undefined,
      start: own && start && startTop !== undefined ? { part: start, below: startTop - box.top } : undefined,
    });
  }
  if (painted.length === 0) layer.remove();
  for (const { item, marker } of painted) {
    layer.append(marker);
    item.style.setProperty("list-style-type", "none", "important");
  }

  // Firefox makes a line with a bullet a little higher than one without, and Safari moves a listing that
  // begins an item. And letters of the same font start at the same height, to the fraction of a pixel.
  const moves = painted.map(({ item, marker, start, letters }) => ({
    item: start ? start.below - ((topOf(start.part) ?? NaN) - item.getBoundingClientRect().top) : 0,
    marker: letters === undefined ? 0 : letters - (topOf(marker) ?? NaN),
  }));
  painted.forEach(({ item, marker, top, padding, scale }, index) => {
    const move = moves[index]!;
    if (Math.abs(move.item) > 0.01) item.style.setProperty("padding-top", `${padding + move.item / scale}px`, "important");
    if (Math.abs(move.marker) > 0.01) marker.style.top = `${top + move.marker}px`;
  });
}
