/**
 * Repeats a split table's header row(s) on every page the table continues on (#498).
 *
 * `thead { display: table-header-group }` only repeats a header where the browser itself
 * fragments the table. Paged.js builds each page from its own elements and restores only the
 * ancestors of the node it broke at, so a continued table arrives without its `<thead>`.
 *
 * The copy is laid out with the page (renderNode hook, before the page's first overflow
 * check), so its height counts. It carries no `data-ref`: Paged.js and the completeness audit
 * know nodes by that attribute, so neither mistakes the copy for source content.
 *
 * Two cases keep the page as it was without the copy: a header taller than a quarter of the
 * page (the limit browsers use), and a page on which the copy would leave no room for the row
 * that has to come next. The second is what keeps Paged.js from giving up on that row.
 */

/** Marks a repeated header: a copy, not part of the source document. */
export const REPEATED_HEADER_ATTR = "data-mdv-repeated-header";

/** A repeated header may take at most this share of the page's height. */
const MAX_PAGE_SHARE = 1 / 4;

/** What identifies a source node to Paged.js, the audit or a link. A copy must have none of it. */
const IDENTITY_ATTR =
  /^(id|data-(ref|id|mdv-atomic-id|mdv-source-height|has-notes|break-.+|previous-break-after|next-break-before|split-.+))$/;

/** The part of Paged.js's Layout this module calls. */
export interface OverflowFinder {
  findOverflow(rendered: Element, bounds: DOMRect): Range | undefined;
}

/**
 * Give every table that `rendered` continues from an earlier page a copy of its header.
 * `rendered` is the first node laid out on the page and `source` its original. Returns the
 * copies, outermost table last.
 */
export function repeatTableHeaders(rendered: Node, source: Node): HTMLElement[] {
  const added: HTMLElement[] = [];
  const originals = tablesAround(source);
  for (const [index, table] of tablesAround(rendered).entries()) {
    // Paged.js sets data-split-from on the ancestors it rebuilds, so only on a continued table.
    if (!table.hasAttribute("data-split-from") || ownHeader(table)) continue;
    const original = originals[index];
    const header = original && ownHeader(original);
    if (!header || !header.textContent?.trim()) continue;
    // A page that begins in the header itself, or in a caption before it, still gets the original.
    const position = header.compareDocumentPosition(source);
    if (!(position & Node.DOCUMENT_POSITION_FOLLOWING) || position & Node.DOCUMENT_POSITION_CONTAINED_BY) continue;
    const copy = header.cloneNode(true) as HTMLElement;
    // A note belongs to the page that cites it first; its number stays in the copy as a link.
    copy.querySelectorAll("[data-note]").forEach((note) => note.remove());
    for (const el of [copy, ...copy.querySelectorAll("*")]) {
      // A drawing's own style rules, markers and gradients address its ids, so those stay.
      const drawn = el.closest("svg") !== null;
      for (const name of el.getAttributeNames()) {
        if (IDENTITY_ATTR.test(name) && !(drawn && name === "id")) el.removeAttribute(name);
      }
    }
    copy.setAttribute(REPEATED_HEADER_ATTR, "");
    table.prepend(copy);
    added.push(copy);
  }
  return added;
}

/**
 * Take the page's repeated headers off again when they are too tall or leave no room for the
 * next row, and return the overflow of the page without them (null for none). Returns
 * undefined when they stay, which tells Paged.js to keep the overflow it found.
 */
export function dropCrowdingHeaders(
  headers: HTMLElement[],
  overflow: Range | undefined,
  rendered: Element,
  bounds: DOMRect,
  layout: OverflowFinder,
): Range | null | undefined {
  // After layout, Paged.js also checks a page whose content grew (an opened <details>), and
  // passes a break token where the bounds belong. Neither is about the page being laid out.
  if (headers.length === 0 || !(bounds.height > 0) || !headers.every((header) => rendered.contains(header))) return undefined;
  const height = headers.reduce((sum, header) => sum + header.getBoundingClientRect().height, 0);
  if (height <= bounds.height * MAX_PAGE_SHARE && !(overflow && nothingBefore(overflow, headers[0]!))) return undefined;
  for (const header of headers.splice(0)) header.remove();
  return layout.findOverflow(rendered, bounds) ?? null;
}

/** Whether no content stands between the innermost repeated header and where the page overflows. */
function nothingBefore(overflow: Range, header: HTMLElement): boolean {
  const between = document.createRange();
  between.setStartAfter(header);
  // An overflow that starts before the header moves the range's start with its end: empty too.
  between.setEnd(overflow.startContainer, overflow.startOffset);
  const content = between.cloneContents();
  return !content.textContent?.trim() && !content.querySelector("img, svg, canvas, hr, input");
}

/** The tables `node` sits in, innermost first. */
function tablesAround(node: Node): HTMLElement[] {
  const tables: HTMLElement[] = [];
  const start = node instanceof Element ? node : node.parentElement;
  for (let table = start?.closest("table"); table; table = table.parentElement?.closest("table")) tables.push(table);
  return tables;
}

function ownHeader(table: HTMLElement): HTMLElement | null {
  return Array.from(table.children).find((child): child is HTMLElement => child.tagName === "THEAD") ?? null;
}
