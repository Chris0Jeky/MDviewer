/** What html2canvas-pro gets wrong in right-to-left text, put right in the disposable clone. */

const RIGHT_TO_LEFT_LETTER = String.raw`\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFC`;
const LATIN_RUN = new RegExp(String.raw`[^\P{L}${RIGHT_TO_LEFT_LETTER}][^${RIGHT_TO_LEFT_LETTER}]*`, "gu");
const OPENERS: Record<string, string> = { ")": "(", "]": "[", "}": "{", ">": "<", "»": "«" };

/**
 * It draws word by word in the direction of the block, and a bracket drawn on its own from right to left is
 * mirrored: `Windows (x64)` in an Arabic sentence came out with its brackets the wrong way round. The browser
 * reads such a run from left to right, so the run is marked that way. The mark moves nothing: without
 * `unicode-bidi`, `direction` on a span does not change the layout.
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
    let rest = text;
    let done = 0;
    for (const { 0: found, index } of text.data.matchAll(LATIN_RUN)) {
      // To the last letter, digit or bracket that was opened within the run.
      let end = found.length;
      while (end > 0 && !/[\p{L}\p{N}]/u.test(found[end - 1]!) && !found.slice(0, end - 1).includes(OPENERS[found[end - 1]!] ?? "\0")) end--;
      if (!/[()[\]{}<>«»]/.test(found.slice(0, end))) continue;
      const run = rest.splitText(index - done);
      rest = run.splitText(end);
      done = index + end;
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

export function paintRtlListMarkers(sheet: HTMLElement): void {
  const view = sheet.ownerDocument.defaultView;
  if (!view) return;
  for (const item of sheet.querySelectorAll<HTMLElement>("li")) {
    const style = view.getComputedStyle(item);
    if (style.direction !== "rtl" || style.display !== "list-item" || style.listStylePosition === "inside") continue;
    const type = style.listStyleType;
    // Paged.js numbered every item of an ordered list before it split the list over the pages.
    const number = item.getAttribute("value") ?? item.dataset.itemNum;
    const label = BULLETS[type] ?? (type === "decimal" && number ? `${number}.` : undefined);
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
