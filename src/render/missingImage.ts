import { CLASSES } from "../app/dom";

const MAX_NAME = 100;
/** Images whose alt text is the sentence given here, not the document's. */
const named = new WeakSet<HTMLImageElement>();

/** The path of an image as the document gives it, or of a long one the file name, which can be cut too. */
export function imageName(source: string): string {
  let path = source;
  try { path = decodeURIComponent(source); } catch { /* a bare `%`: the name as written */ }
  if (path.length <= MAX_NAME) return path;
  const file = path.replace(/[?#][^]*$/, "").split(/[\\/]/).pop() || path;
  return file.length > MAX_NAME ? `${file.slice(0, MAX_NAME)}…` : file;
}

/**
 * Say in the document's own text which local image is missing and why. The alt text alone cannot: it is
 * often empty, and a browser that laid an image out with none does not draw one it gets later. In a
 * heading it stays the alt text, since the words of a heading are also its contents entry and page header.
 */
export function markMissing(image: HTMLImageElement, reason = "could not be loaded"): void {
  const why = `${imageName(image.dataset.localSrc!)} ${reason}`;
  const words = image.alt && image.alt !== why ? `${image.alt} (${why})` : why;
  if (!image.alt) {
    image.alt = why;
    named.add(image);
  }
  if (marker(image) || image.closest("h1,h2,h3,h4,h5,h6")) return;
  const mark = document.createElement("span");
  // Hidden with the image where that is for the other theme.
  mark.className = [CLASSES.missingImage, ...[CLASSES.themeLightOnly, CLASSES.themeDarkOnly].filter((name) => image.classList.contains(name))].join(" ");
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
  if (named.delete(image)) image.alt = "";
  const mark = marker(image);
  if (!mark) return;
  mark.remove();
  image.hidden = false;
}

function marker(image: HTMLImageElement): Element | null {
  const next = image.nextElementSibling;
  return next?.classList.contains(CLASSES.missingImage) ? next : null;
}
