/**
 * html2canvas-pro draws word by word, each at the box the browser reports for it. A word that the browser
 * hyphenated has a box on two lines, with the hyphen's own box between them: the library put the letter
 * after the break where the hyphen stands, and drew no hyphen, because it is not in the text. So in the
 * disposable clone each such word is broken for real, where the browser broke it, and its hyphen is written.
 */

import { PAGEDJS } from "../app/dom";

/** Scripts without hyphenation, where a line may end after any letter. */
const UNBROKEN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;
const WORD = /[\p{L}\p{M}\u00AD]{2,}/gu;

const otherLine = (one: DOMRect, two: DOMRect): boolean => Math.abs(one.top - two.top) > Math.min(one.height, two.height) / 2;

/** How wide the text between two places is on the line that it ends on, a hyphen included. */
function widthOnLastLine(range: Range): number {
  const rects = Array.from(range.getClientRects());
  const line = rects.filter(rect => !otherLine(rect, rects.at(-1)!));
  return Math.max(...line.map(rect => rect.right)) - Math.min(...line.map(rect => rect.left));
}

/** A place in a text where a word goes on on the next line. */
interface WordBreak {
  at: number;
  /** Where the word, or its part on this line, starts: counted from the break before. */
  from: number;
  width: number;
}

function wordBreaks(text: Text): WordBreak[] {
  const range = text.ownerDocument.createRange();
  const select = (start: number, end: number): DOMRect[] => {
    range.setStart(text, start);
    range.setEnd(text, end);
    return Array.from(range.getClientRects());
  };
  const breaks: WordBreak[] = [];
  const whole = select(0, text.length);
  if (!whole.some(rect => otherLine(rect, whole[0]!))) return breaks;
  for (const { 0: word, index } of text.data.matchAll(WORD)) {
    if (UNBROKEN.test(word)) continue;
    const rects = select(index, index + word.length);
    if (!rects.some(rect => otherLine(rect, rects[0]!))) continue;
    let from = index;
    let at = index;
    let line = rects[0]!;
    for (const letter of word) {
      // The last box is the letter's own: the first one can be the hyphen before it.
      const box = select(at, at + letter.length).at(-1);
      if (box && at > from && otherLine(box, line)) {
        select(from, at);
        breaks.push({ at, from: from - (breaks.at(-1)?.at ?? 0), width: widthOnLastLine(range) });
        from = at;
      }
      if (box) line = box;
      at += letter.length;
    }
  }
  return breaks;
}

/**
 * A table's columns, and an item of a flex row, are as wide as their text asks for, and text with a break in
 * it asks for less. So each keeps the width it has.
 */
function holdWidths(sheet: HTMLElement, view: Window, texts: readonly Text[]): void {
  const held = new Set<HTMLElement>();
  for (const text of texts) {
    for (let element = text.parentElement; element && element !== sheet; element = element.parentElement) {
      if (element.classList.contains(PAGEDJS.pageContentClass)) break;
      if (element.matches("td, th")) element.closest("table")?.querySelectorAll<HTMLElement>("td, th").forEach(cell => held.add(cell));
      else if (element.parentElement && /flex|grid/.test(view.getComputedStyle(element.parentElement).display)) held.add(element);
    }
  }
  const widths = Array.from(held, element => ({ element, width: view.getComputedStyle(element).width }));
  for (const { element, width } of widths) {
    if (!element.matches("td, th")) element.style.setProperty("flex", "none", "important");
    for (const property of ["width", "min-width", "max-width"]) element.style.setProperty(property, width, "important");
  }
}

export function writeHyphens(sheet: HTMLElement): void {
  const doc = sheet.ownerDocument;
  const view = doc.defaultView;
  if (!view) return;
  const walker = doc.createTreeWalker(sheet, NodeFilter.SHOW_TEXT);
  const texts: Array<{ text: Text; breaks: WordBreak[]; flex: boolean }> = [];
  while (walker.nextNode()) {
    const text = walker.currentNode as Text;
    const parent = text.parentElement;
    if (!parent || text.length < 2) continue;
    const { hyphens, display } = view.getComputedStyle(parent);
    if (hyphens !== "auto" && !(hyphens === "manual" && text.data.includes("\u00AD"))) continue;
    const breaks = wordBreaks(text);
    if (breaks.length) texts.push({ text, breaks, flex: /flex|grid/.test(display) });
  }

  for (const { text, flex } of texts) {
    if (!flex) continue;
    // A break in a flex row would be an item of its own, so the text is held in one.
    const item = doc.createElement("span");
    text.replaceWith(item);
    item.append(text);
  }
  holdWidths(sheet, view, texts.map(({ text }) => text));

  // All the breaks first and then one look at them all, not a new layout for each word.
  const broken: Array<{ line: HTMLElement; from: number; width: number }> = [];
  for (const { text, breaks } of texts) {
    // From the last one back, so that the places before it still hold.
    for (const { at, from, width } of breaks.reverse()) {
      text.splitText(at);
      const line = doc.createElement("br");
      text.after(line);
      broken.push({ line, from, width });
    }
  }
  const range = doc.createRange();
  const hyphenated = broken.filter(({ line, from, width }) => {
    const part = line.previousSibling as Text; // from the break before to this one
    range.setStart(part, from);
    range.setEnd(part, part.length);
    // A long word that was cut without a hyphen is as wide as before.
    return width - widthOnLastLine(range) > 1;
  });
  for (const { line } of hyphenated) {
    const hyphen = doc.createElement("span");
    hyphen.setAttribute("aria-hidden", "true");
    // Out of the flow, so it cannot be too wide for its line.
    hyphen.style.cssText = "position:absolute;text-indent:0;";
    hyphen.textContent = "-";
    line.before(hyphen);
  }
}
