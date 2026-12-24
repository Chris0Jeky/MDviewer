/**
 * Keeps the whole line that cites a footnote on the page when the notes fill the rest (#494).
 *
 * When notes do not fit, Paged.js 0.4.3 (`moveFootnote`) lets their area grow up to the bottom
 * of the raised note number. The line itself ends lower, by up to 0.74em. A page's first line
 * cannot move to the next page, so its foot then hung below the content box and the audit
 * refused the document, depending on how that number's position happened to round.
 */

const FOOTNOTES_HEIGHT_VAR = "--pagedjs-footnotes-height";

/**
 * After Paged.js has placed the notes of `rendered`, give back to the text what its citing
 * line lacks. Notes that no longer fit continue on the next page, as Paged.js does anyway.
 */
export function keepNotedLineWhole(rendered: Node): void {
  if (!(rendered instanceof HTMLElement)) return;
  const area = rendered.closest<HTMLElement>(".pagedjs_area"); // null: the call moved to the next page
  const content = area?.querySelector<HTMLElement>(".pagedjs_page_content");
  const notesHeight = parseFloat(area?.style.getPropertyValue(FOOTNOTES_HEIGHT_VAR) ?? "");
  if (!area || !content || !(notesHeight > 0)) return;

  // A note rendered on its own is in the footnote area by now; its call stayed in the text.
  const calls = rendered.dataset.note
    ? content.querySelectorAll<HTMLElement>(`[data-footnote-call="${rendered.dataset.ref}"]`)
    : rendered.querySelectorAll<HTMLElement>("[data-footnote-call]");
  const box = content.getBoundingClientRect();
  let missing = 0;
  for (const call of calls) {
    const line = lineEnd(call);
    if (line.left < box.right) missing = Math.max(missing, line.bottom - box.bottom); // right of it: next page
  }
  if (missing <= 0) return;

  const given = Math.min(notesHeight, Math.ceil(missing));
  area.style.setProperty(FOOTNOTES_HEIGHT_VAR, `${notesHeight - given}px`);
  const inner = area.querySelector<HTMLElement>(".pagedjs_footnote_inner_content");
  const innerHeight = parseFloat(inner?.style.height ?? "");
  if (inner && innerHeight > 0) inner.style.height = `${Math.max(0, innerHeight - given)}px`;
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
