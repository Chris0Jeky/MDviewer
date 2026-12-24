/**
 * Keeps text and footnotes from cutting each other off at a page's foot (#494).
 *
 * Paged.js 0.4.3 sizes a page's footnote area itself (`moveFootnote`), and is wrong twice:
 *
 *  - When notes do not fit, their area grows up to the bottom of the raised note number. The
 *    line that number stands in ends lower, by up to 0.74em. A page's first line cannot move to
 *    the next page, so its foot hung below the text area and the audit refused the document,
 *    depending on how that number's position happened to round.
 *  - Notes carried over from the page before get all the height they ask for, also when that is
 *    more than the page has. Paged.js then finds no overflow, and the sheet cuts them off.
 *
 * Both are corrected by giving the area less. Notes that no longer fit continue on the next
 * page, which is what Paged.js does with every overflowing note.
 */

const FOOTNOTES_HEIGHT_VAR = "--pagedjs-footnotes-height";

/** Room for text under carried-over notes: two lines of the largest type and spacing, or a heading. */
const TEXT_ROOM_PX = 64;

/**
 * After Paged.js has placed the notes of `rendered`, give back to the text what the line that
 * cites them lacks. Lines that move to the next page anyway are left alone.
 */
export function keepNotedLineWhole(rendered: Node): void {
  if (!(rendered instanceof HTMLElement)) return;
  const area = rendered.closest<HTMLElement>(".pagedjs_area"); // null: the call moved to the next page
  const content = area?.querySelector<HTMLElement>(".pagedjs_page_content");
  if (!area || !content) return;
  // A note rendered on its own is in the footnote area by now; its call stayed in the text.
  const calls = rendered.dataset.note
    ? content.querySelectorAll<HTMLElement>(`[data-footnote-call="${rendered.dataset.ref}"]`)
    : rendered.querySelectorAll<HTMLElement>("[data-footnote-call]");
  if (calls.length === 0) return;
  const height = notesHeight(area);
  if (!(height > 0)) return;

  const box = content.getBoundingClientRect();
  let missing = 0;
  for (const call of calls) {
    const line = lineEnd(call);
    if (line.left < box.right) missing = Math.max(missing, line.bottom - box.bottom); // right of it: next page
  }
  if (missing > 0) setNotesHeight(area, height - Math.ceil(missing));
}

/**
 * Before a page is laid out, hold notes carried over from the page before to what the page has,
 * less room for text when text is still to come. The rest is carried over once more.
 */
export function capCarriedNotes(page: HTMLElement, textFollows: boolean): void {
  const area = page.querySelector<HTMLElement>(".pagedjs_area");
  if (!area) return;
  const height = notesHeight(area);
  if (!(height > 0)) return;
  const room = area.getBoundingClientRect().height - (textFollows ? TEXT_ROOM_PX : 0);
  if (room > 0 && height > room) setNotesHeight(area, room);
}

function notesHeight(area: HTMLElement): number {
  return parseFloat(area.style.getPropertyValue(FOOTNOTES_HEIGHT_VAR));
}

/**
 * Size the footnote area, and the notes in it to match: Paged.js splits the notes at the height
 * of their inner box, and leaves that open when it thinks they all fit.
 */
function setNotesHeight(area: HTMLElement, height: number): void {
  const total = Math.max(0, height);
  area.style.setProperty(FOOTNOTES_HEIGHT_VAR, `${total}px`);
  const content = area.querySelector<HTMLElement>(".pagedjs_footnote_content");
  const inner = content?.querySelector<HTMLElement>(".pagedjs_footnote_inner_content");
  if (!content || !inner) return;
  const style = getComputedStyle(content);
  const frame = [
    style.marginTop, style.marginBottom, style.paddingTop, style.paddingBottom, style.borderTopWidth, style.borderBottomWidth,
  ].reduce((sum, value) => sum + (parseFloat(value) || 0), 0);
  inner.style.height = `${Math.max(0, total - Math.ceil(frame))}px`;
}

/** Where the line box holding `call` ends. The call is an empty link, so it can stand in as a strut. */
function lineEnd(call: HTMLElement): { left: number; bottom: number } {
  const style = call.getAttribute("style");
  Object.assign(call.style, { display: "inline-block", width: "0", height: "0", padding: "0", verticalAlign: "bottom" });
  const { left, bottom } = call.getBoundingClientRect();
  if (style === null) call.removeAttribute("style");
  else call.setAttribute("style", style);
  return { left, bottom };
}
