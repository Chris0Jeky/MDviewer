/** What html2canvas-pro gets wrong in right-to-left text, put right in the disposable clone. */

const RIGHT_TO_LEFT_LETTER = String.raw`\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFC`;
const LATIN_RUN = new RegExp(String.raw`[^\P{L}${RIGHT_TO_LEFT_LETTER}][^${RIGHT_TO_LEFT_LETTER}]*`, "gu");
const OPENERS: Record<string, string> = { ")": "(", "]": "[", "}": "{" };

/** Each bracket's partner within the run, by position. */
function bracketPairs(run: string): Map<number, number> {
  const pairs = new Map<number, number>();
  let open: number[] = [];
  for (let at = 0; at < run.length; at++) {
    const char = run[at]!;
    if ("([{".includes(char)) open.push(at);
    const opener = OPENERS[char] ? open.findLastIndex((from) => run[from] === OPENERS[char]) : -1;
    if (opener < 0) continue;
    pairs.set(open[opener]!, at).set(at, open[opener]!);
    open = open.slice(0, opener);
  }
  return pairs;
}

/** Where the browser reads left to right in a run: up to a bracket whose partner stands outside. */
function* bracketedParts(run: string): Generator<{ start: number; end: number }> {
  const pairs = bracketPairs(run);
  let start = -1;
  let end = 0; // after the last letter or digit, or a bracket that closes round one
  const holdsBracket = (): boolean => start >= 0 && /[()[\]{}<>«»]/.test(run.slice(start, end));
  for (let at = 0; at < run.length; at++) {
    const char = run[at]!;
    if (/[\p{L}\p{N}]/u.test(char)) {
      if (start < 0) start = at;
      end = at + 1;
    } else if (start < 0) continue;
    else if (/[()[\]{}]/.test(char)) {
      const partner = pairs.get(at) ?? -1;
      if (partner >= start) {
        if (partner < at && end > partner) end = at + 1;
        continue;
      }
      if (holdsBracket()) yield { start, end };
      start = -1;
    }
  }
  if (holdsBracket()) yield { start, end };
}

/**
 * It draws word by word in the direction of the block, and a bracket drawn on its own from right to left is
 * mirrored: `Windows (x64)` in an Arabic sentence came out with its brackets the wrong way round. The browser
 * reads such a run from left to right, so the run is marked that way. The mark moves nothing: without
 * `unicode-bidi`, `direction` on a span does not change the layout. In a flex row, such as a callout's title,
 * the span would be an item of its own, so the whole text is held in one first.
 */
export function markLatinRuns(sheet: HTMLElement): void {
  const doc = sheet.ownerDocument;
  const view = doc.defaultView;
  if (!view) return;
  const walker = doc.createTreeWalker(sheet, NodeFilter.SHOW_TEXT);
  const texts: Text[] = [];
  while (walker.nextNode()) {
    const text = walker.currentNode as Text;
    if (/[()[\]{}<>«»]/.test(text.data) && view.getComputedStyle(text.parentElement!).direction === "rtl") texts.push(text);
  }
  for (const text of texts) {
    const parts = Array.from(text.data.matchAll(LATIN_RUN), ({ 0: run, index }) =>
      Array.from(bracketedParts(run), ({ start, end }) => ({ start: index + start, end: index + end }))).flat();
    if (parts.length && /flex|grid/.test(view.getComputedStyle(text.parentElement!).display)) {
      const whole = doc.createElement("span");
      text.replaceWith(whole);
      whole.append(text);
    }
    let rest = text;
    let done = 0;
    for (const { start, end } of parts) {
      const run = rest.splitText(start - done);
      rest = run.splitText(end - start);
      done = end;
      const span = doc.createElement("span");
      span.style.cssText = "direction:ltr;unicode-bidi:normal";
      run.replaceWith(span);
      span.append(run);
    }
  }
}

/**
 * It draws a list marker itself, always at the left edge of its item. In a
 * right-to-left list that is the far end of the line, so the disposable clone gets the marker as
 * ordinary text where the browser has it, right of the item, and the renderer's own is switched off.
 */
const BULLETS: Record<string, string> = { disc: "•", circle: "◦", square: "▪" };

/** The number the browser shows on each item. Paged.js's own count leaves out `reversed` and an earlier `value`. */
export function listNumbers(sheet: HTMLElement): Map<Element, number> {
  const numbers = new Map<Element, number>();
  for (const list of sheet.querySelectorAll("ol")) {
    const items = Array.from(list.children).filter((item): item is HTMLLIElement => item.localName === "li");
    let at = list.hasAttribute("start") ? list.start
      : Number(items[0]?.dataset.itemNum) || (list.reversed ? items.length : 1);
    for (const item of items) {
      const own = parseInt(item.getAttribute("value") ?? "", 10);
      if (!Number.isNaN(own)) at = own;
      numbers.set(item, at);
      at += list.reversed ? -1 : 1;
    }
  }
  return numbers;
}

export function paintRtlListMarkers(sheet: HTMLElement): void {
  const view = sheet.ownerDocument.defaultView;
  if (!view) return;
  const numbers = listNumbers(sheet);
  for (const item of sheet.querySelectorAll<HTMLElement>("li")) {
    const style = view.getComputedStyle(item);
    if (style.direction !== "rtl" || style.display !== "list-item" || style.listStylePosition === "inside") continue;
    const type = style.listStyleType;
    const number = numbers.get(item);
    const label = BULLETS[type] ?? (type === "decimal" && number !== undefined ? `${number}.` : undefined);
    if (!label) continue; // no marker, or a kind only the renderer can count
    const marker = sheet.ownerDocument.createElement("span");
    marker.dataset.rasterListMarker = "";
    marker.setAttribute("aria-hidden", "true");
    marker.textContent = `${label} `;
    marker.style.cssText = "position:absolute;display:block;width:max-content;margin:0;padding:0;border:0;white-space:pre;text-indent:0;left:0;top:0;";
    item.append(marker);
    const box = item.getBoundingClientRect();
    const drawn = marker.getBoundingClientRect(); // measured at its origin, whatever that is
    marker.style.left = `${box.right - drawn.left}px`;
    marker.style.top = `${box.top + (parseFloat(style.paddingTop) || 0) - drawn.top}px`;
    item.style.setProperty("list-style-type", "none", "important");
  }
}
