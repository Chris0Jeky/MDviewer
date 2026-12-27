/**
 * Where the reader is in a document, named by the block at the top of the view and not by a number of
 * pixels: another text size or window width moves every block, and a pixel offset then shows other text.
 */
export interface Place {
  /** The innermost block that reaches the top of the view, how much of it is above it (0 to 1), and how far past its edge. */
  block: Element | null;
  part: number;
  gap: number;
  top: number;
  left: number;
}

const boxed = (element: Element): boolean => { const { width, height } = element.getBoundingClientRect(); return width > 0 || height > 0; };

/** The last of `items`, which stand one below the other, that starts at or above `y`. Those without a box are passed over. */
export function lastAbove<T extends Element>(items: ArrayLike<T>, y: number): T | null {
  let found: T | null = null;
  for (let low = 0, high = items.length - 1; low <= high;) {
    const middle = (low + high) >> 1;
    let at = middle;
    while (at <= high && !boxed(items[at]!)) at++;
    if (at > high) { high = middle - 1; continue; }
    if (items[at]!.getBoundingClientRect().top <= y) { found = items[at]!; low = at + 1; } else high = middle - 1;
  }
  return found;
}

/** Blocks made of blocks: the place is in one of theirs. A table row or a line of code is one block. */
const HOLDERS = "article, div, section, ul, ol, li, dl, blockquote, details[open], figure, table, thead, tbody, pre, pre > code";

export function placeIn(scroll: HTMLElement, content: Element): Place {
  const line = scroll.getBoundingClientRect().top;
  const place: Place = { block: null, part: 0, gap: 0, top: scroll.scrollTop, left: scroll.scrollLeft };
  if (place.top <= 0) return place; // the top of the document stays the top
  for (let holder = content; ;) {
    // The Copy button beside a code block rides down with the view, so it says nothing about the place.
    const next = holder.matches(".reader-code") ? holder.firstElementChild : lastAbove(holder.children, line);
    if (!next) break;
    // Words around a link or a bold term are no element of their own: then the block that holds them is the place.
    if (holder !== content && !holder.matches("pre, code") && getComputedStyle(next).display.startsWith("inline")) break;
    place.block = next;
    if (!next.matches(HOLDERS)) break;
    holder = next;
  }
  if (!place.block) return place;
  const box = place.block.getBoundingClientRect();
  place.part = box.height ? Math.min(1, (line - box.top) / box.height) : 0;
  place.gap = line - (box.top + place.part * box.height);
  return place;
}

/** `block`, or the outermost section around it that was folded since: its summary is what is left to see. */
function shownFor(block: Element): Element {
  let shown = block;
  for (let closed = block.closest("details:not([open])"); closed; closed = closed.parentElement?.closest("details:not([open])") ?? null) {
    if (!closed.querySelector(":scope > summary")?.contains(shown)) shown = closed;
  }
  return shown;
}

/** Show `place` again, at once. Its block may be gone since (the text was edited): then the old offset serves. */
export function showPlace(scroll: HTMLElement, place: Place): void {
  const behavior = scroll.style.scrollBehavior;
  scroll.style.scrollBehavior = "auto";
  if (place.block?.isConnected && scroll.contains(place.block)) {
    const block = shownFor(place.block);
    const box = block.getBoundingClientRect();
    const past = block === place.block ? place.part * box.height + place.gap : 0;
    scroll.scrollTop += box.top + past - scroll.getBoundingClientRect().top;
  } else scroll.scrollTop = place.top;
  scroll.scrollLeft = place.left;
  scroll.style.scrollBehavior = behavior;
}

/**
 * Keep the reader's place when the text is laid out anew at another width: the window, the panel or the
 * source pane changed. Returns a function that does the same around a change of its caller's.
 */
export function keepPlace(scroll: HTMLElement, content: HTMLElement): (change: () => void) => void {
  let known = placeIn(scroll, content);
  const note = (): void => { known = placeIn(scroll, content); };
  scroll.addEventListener("scroll", note, { passive: true });
  if (typeof ResizeObserver === "function") {
    let width = content.clientWidth;
    new ResizeObserver(() => {
      const before = width;
      width = content.clientWidth;
      if (!width) { width = before; return; } // hidden, behind a PDF or the workspace
      // Someone scrolled since: that is the place now. A shorter text may have moved the end of the scroll up.
      const moved = scroll.scrollTop !== known.top && scroll.scrollTop < scroll.scrollHeight - scroll.clientHeight - 1;
      if (width !== before && !moved && known.block?.isConnected) showPlace(scroll, known);
      note();
    }).observe(content);
  }
  return change => { const place = placeIn(scroll, content); change(); showPlace(scroll, place); note(); };
}
