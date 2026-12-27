/**
 * Breaks a word at the end of a page where the browser hyphenated it, and not one letter later.
 *
 * Paged.js looks for the first letter that stands in the next column. The box that a browser reports for the
 * letter after a hyphenation also covers the hyphen on the line before, so Paged.js took that letter for one
 * of this page ("implem-entation"). On a full line it did not fit: the piece of the word moved to a new line
 * below the page, and `widows` took the two lines before it along. Nothing looks for text that runs over after
 * the cut, so those lines stood in the hidden column beside the page, in no page of the preview or the PDF.
 */

import { PAGEDJS } from "../app/dom";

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
  if (boxes.length < 2 || boxes.at(-1)!.left < page.right || letter === 0) return overflow;
  const found = overflow.cloneRange();
  found.setStart(text, letter);
  return found;
}
