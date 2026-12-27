/**
 * Breaks a word at the end of a page where the browser hyphenated it, and not one letter later.
 *
 * Paged.js looks for the first letter that stands in the next column. The box that Chromium reports for the
 * letter after a hyphenation also covers the hyphen on the line before, so Paged.js took that letter for one
 * of this page ("implem-entation"). On a full line it did not fit: the piece of the word moved to a new line
 * below the page, and `widows` took the two lines before it along. Nothing looks for text that runs over after
 * the cut, so those lines stood in the hidden column beside the page, in no page of the preview or the PDF.
 */

import { PAGEDJS } from "../app/dom";

/** What Paged.js's `hyphenateAtBreak` writes after the text it cut, and the class on that text's element. */
const HYPHEN = "\u2011";
const CUT_SELECTOR = ".pagedjs_hyphen";

/** The page's overflow, from the letter that really starts the next column. */
export function overflowFromHyphen(overflow: Range | undefined, rendered: Element): Range | undefined {
  const text = overflow?.startContainer;
  if (!overflow || !(text instanceof Text) || overflow.startOffset === 0) return overflow;
  const page = rendered.closest(`.${PAGEDJS.pageContentClass}`)?.getBoundingClientRect();
  if (!page) return overflow;
  // One letter can be two code units.
  const pair = /[\uD800-\uDBFF][\uDC00-\uDFFF]$/.test(text.data.slice(0, overflow.startOffset));
  const letter = overflow.startOffset - (pair ? 2 : 1);
  const range = text.ownerDocument.createRange();
  range.setStart(text, letter);
  range.setEnd(text, overflow.startOffset);
  // The hyphen's box comes first, the letter's own last.
  const boxes = Array.from(range.getClientRects());
  // A text's first letter follows no hyphen, and a cut before it would leave an empty text behind.
  if (boxes.length < 2 || boxes.at(-1)!.left < page.right || letter === 0) return overflow;
  const found = overflow.cloneRange();
  found.setStart(text, letter);
  return found;
}

/**
 * Take back the hyphen that Paged.js wrote at the cut, where it does not fit on the line. The browser breaks a string longer
 * than a line (a key, a hash, a long address) without a hyphen, so its line is full: the hyphen started a new
 * line below the page, and `widows` took the two lines before it into the hidden column.
 */
export function dropCrowdingHyphen(rendered: Element): void {
  const text = Array.from(rendered.querySelectorAll(CUT_SELECTOR)).at(-1)?.lastChild;
  if (!(text instanceof Text) || text.length < 2 || !text.data.endsWith(HYPHEN)) return;
  const range = text.ownerDocument.createRange();
  const box = (at: number): DOMRect | undefined => {
    range.setStart(text, at);
    range.setEnd(text, at + 1);
    return Array.from(range.getClientRects()).at(-1);
  };
  const hyphen = box(text.length - 1);
  const letter = box(text.length - 2);
  // On the same line both boxes stand at the same height, in the same column.
  if (hyphen && letter && Math.abs(hyphen.top - letter.top) > letter.height / 2) text.deleteData(text.length - 1, 1);
}
