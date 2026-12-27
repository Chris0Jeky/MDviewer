/**
 * Right-to-left text (Arabic, Hebrew, Persian, Urdu), block by block, as `dir="auto"` does it:
 * a block runs the way its first letter does. The result is written as plain `dir` attributes,
 * and only where a block differs from what surrounds it, so a document without such text is not
 * touched at all and the page containers Paged.js measures always stay left to right.
 */
import { CLASSES } from "../app/dom";

type Direction = "ltr" | "rtl";

export const RIGHT_TO_LEFT = /[\u0590-\u08FF\u200F\uFB1D-\uFDFF\uFE70-\uFEFC\u{10800}-\u{10FFF}\u{1E800}-\u{1EFFF}]/u;
/** The first letter, or an invisible direction mark typed in front of it. */
const STRONG = /[\p{L}\u200E\u200F\u061C]/u;
const BLOCKS = "p,h1,h2,h3,h4,h5,h6,ul,ol,li,dl,dt,dd,blockquote,table,caption,th,td,figcaption,details,summary,div,nav,.footnote";
/** Contents run one way as a whole, so page numbers line up; a title keeps its own punctuation. */
const TOC_TITLES = `.${CLASSES.tocText},a:not(.${CLASSES.tocLink})`;
/** Always left to right, whatever is around it, so it does not decide for the sentence it stands in. */
const LITERAL = "pre,code,kbd,samp,svg,.katex,.katex-error";
/** Speaks for itself only: the text around it is judged without it. */
const ISOLATED = `[dir],bdi,.${CLASSES.calloutTitle},.${CLASSES.footnote}`;
/** The English word the app puts on a callout without a title: it goes where the callout goes. */
const DEFAULT_TITLE = /^\s*(?:note|tip|important|warning|caution|danger)\s*$/i;

/** Set `dir` on the blocks in `root` that need it. A `dir` in the document always wins, for everything inside it. */
export function applyDirection(root: Element): void {
  if (!RIGHT_TO_LEFT.test(root.textContent ?? "")) return;

  // The first letter's direction, for each element: a text's letter climbs until an ancestor has one.
  const first = new Map<Element, Direction>();
  const literal = new Set<Element>();
  const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const parent = node.parentElement!;
    if (node instanceof Element) {
      if (literal.has(parent) || node.matches(LITERAL)) literal.add(node);
      continue;
    }
    const letter = literal.has(parent) ? undefined : STRONG.exec(node.nodeValue ?? "")?.[0];
    if (!letter) continue;
    const direction = RIGHT_TO_LEFT.test(letter) ? "rtl" : "ltr";
    for (let at = parent; at !== root && !first.has(at); at = at.parentElement!) {
      first.set(at, direction);
      if (at.matches(ISOLATED)) break;
    }
  }

  const settled = new Map<Element, { direction: Direction; authored: boolean; toc: boolean }>();
  for (const element of root.querySelectorAll("*")) {
    const around = settled.get(element.parentElement!) ?? { direction: "ltr", authored: false, toc: false };
    const typed = element.getAttribute("dir")?.toLowerCase();
    const own = first.get(element);
    // Paged.js moves a note out of its paragraph to the foot of the page, where it inherits nothing.
    const note = element.matches(`.${CLASSES.footnote}`);
    let { direction, authored } = around;
    if (typed === "rtl" || typed === "ltr") {
      direction = typed;
      authored = true;
    } else if (typed === "auto") {
      direction = own ?? "ltr";
      element.setAttribute("dir", direction); // the style rules look for the answer
    } else if (own && (own !== direction || (note && own === "rtl")) && (note || !authored)
      && !literal.has(element) && element.matches(around.toc ? TOC_TITLES : BLOCKS)
      && !(element.matches(`.${CLASSES.calloutTitle}`) && DEFAULT_TITLE.test(element.textContent ?? ""))) {
      element.setAttribute("dir", own);
      direction = own;
    }
    settled.set(element, { direction, authored, toc: around.toc || element.matches(`.${CLASSES.toc}`) });
  }
}
