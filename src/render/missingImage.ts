import { CLASSES } from "../app/dom";

/**
 * Say in the document's own text which local image is missing and why. The alt text alone cannot: it is
 * often empty, and a browser that laid an image out with none does not draw one it gets later. In a
 * heading it stays the alt text, since the words of a heading are also its contents entry and page header.
 */
export function markMissing(image: HTMLImageElement, reason = "could not be loaded"): void {
  let name = image.dataset.localSrc!;
  try { name = decodeURIComponent(name); } catch { /* a bare `%`: the name as written */ }
  const why = `${name} ${reason}`;
  const words = image.alt && image.alt !== why ? `${image.alt} (${why})` : why;
  image.alt ||= why;
  if (marker(image) || image.closest("h1,h2,h3,h4,h5,h6")) return;
  const mark = document.createElement("span");
  mark.className = CLASSES.missingImage;
  mark.textContent = words;
  image.hidden = true;
  image.after(mark);
}

/** Every local image under `root` that nothing loaded: for a view whose host reads no files. */
export function markUnloaded(root: ParentNode): void {
  for (const image of root.querySelectorAll<HTMLImageElement>("img[data-local-src]:not([src])")) markMissing(image);
}

/** The image loaded after all. */
export function unmarkMissing(image: HTMLImageElement): void {
  const mark = marker(image);
  if (!mark) return;
  mark.remove();
  image.hidden = false;
}

function marker(image: HTMLImageElement): Element | null {
  const next = image.nextElementSibling;
  return next?.classList.contains(CLASSES.missingImage) ? next : null;
}
