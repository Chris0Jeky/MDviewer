import { lastAbove } from "./place";

/** A heading this far down the view, at most, has begun its section. */
const READING_LINE = 200;

/**
 * The outline marks the section on screen and keeps that entry in view. A section the reader went to is the
 * current one until they scroll, also near the end of the document, where it cannot come to the top.
 */
export function mountOutlineCursor(scroll: HTMLElement, content: HTMLElement, outline: HTMLElement): { aim(target: Element | null): void; refresh(): void } {
  let aimed: Element | null = null;
  let marked: HTMLElement | null = null;
  let headings: HTMLElement[] = [];

  const update = (): void => {
    if (!outline.clientHeight) return; // not on screen; the observer below calls when it is
    const top = scroll.getBoundingClientRect().top;
    const atEnd = scroll.scrollTop > 0 && scroll.scrollTop >= scroll.scrollHeight - scroll.clientHeight - 1;
    let current = aimed ? headings.find(heading => heading === aimed) ?? null : null;
    current ??= lastAbove(headings, atEnd ? Infinity : top + Math.min(READING_LINE, scroll.clientHeight * 0.3));
    const links = outline.querySelectorAll<HTMLElement>("a");
    const link = current ? links[headings.indexOf(current)] ?? null : null;
    if (link === marked && (!link || link.hasAttribute("aria-current"))) return;
    marked?.removeAttribute("aria-current");
    marked = link;
    link?.setAttribute("aria-current", "location");
    const panel = outline.closest<HTMLElement>(".shell-panel-body");
    // Someone using the outline has it where they want it.
    if (!link || !panel || panel.matches(":hover") || panel.contains(document.activeElement)) return;
    const box = link.getBoundingClientRect(), frame = panel.getBoundingClientRect();
    if (box.top < frame.top) panel.scrollTop -= frame.top - box.top + frame.height / 3;
    else if (box.bottom > frame.bottom) panel.scrollTop += box.bottom - frame.bottom + frame.height / 3;
  };

  const release = (): void => { aimed = null; };
  for (const type of ["wheel", "touchmove", "pointerdown"]) scroll.addEventListener(type, release, { passive: true });
  window.addEventListener("keydown", event => {
    if (["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(event.key)) release();
  });
  scroll.addEventListener("scroll", update, { passive: true });
  // Find in the page, or the Tab key, went elsewhere: the section gone to is no longer on screen.
  scroll.addEventListener("scrollend", () => {
    if (!aimed) return;
    const box = aimed.getBoundingClientRect(), view = scroll.getBoundingClientRect();
    if (box.bottom < view.top || box.top > view.bottom) { release(); update(); }
  });
  // Both come and go by themselves: the panel opens, another document or a redraw brings other headings.
  if (typeof ResizeObserver === "function") {
    const observer = new ResizeObserver(update);
    observer.observe(outline);
    observer.observe(content);
  }
  return {
    aim: target => { aimed = target; update(); },
    /** The outline was built again, from the same headings. */
    refresh: () => { headings = [...content.querySelectorAll<HTMLElement>("h1[id],h2[id],h3[id]")]; update(); },
  };
}
