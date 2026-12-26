import { SOURCE_ATTR } from "./sourcemap";
import { setSource, sourceOf } from "./copy";

/**
 * Patch a live reader document towards a fresh first-pass render of new text: top-level
 * blocks whose first-pass markup is unchanged keep their live node (highlighted code,
 * Mermaid figure, open details), and only the others are replaced. Kept nodes get their
 * line ranges moved to the new positions. Returns how many blocks were replaced.
 *
 * Kept nodes in unchanged relative order stay attached through insertions, replacements and
 * deletions. This preserves focus and text selection inside untouched blocks (#345, #369).
 * A genuine reorder can still move a matched node; it keeps its identity, not necessarily focus.
 *
 * Call it as the `paint` step of `renderReaderDocument` for the SAME document and settings
 * (live reload, Edit): copy handlers keep their file name, and kept code keeps its theme, so
 * a settings change needs a full render. The upgrade that follows finds placeholders and
 * diagram sources only in replaced blocks.
 *
 * Keys are the first-pass markup without line ranges, not the block's own source, because
 * reference links, heading ids, footnote numbers and the TOC depend on other blocks.
 * Blocks this function did not insert have no key and are always replaced.
 */
const firstPass = new WeakMap<Element, string>();
const RANGE = new RegExp(` ${SOURCE_ATTR}="(\\d+)-(\\d+)"`, "g");

export function patchDocument(live: HTMLElement, next: HTMLElement): number {
  const available = new Map<string, Element[]>();
  // Build each bucket backwards, so pop() reuses duplicate blocks in document order
  // without copying or shifting an ever-longer list for repeated paragraphs.
  for (let node = live.lastElementChild; node; node = node.previousElementSibling) {
    const key = firstPass.get(node);
    if (key === undefined) continue;
    const bucket = available.get(key);
    if (bucket) bucket.push(node);
    else available.set(key, [node]);
  }
  let replaced = 0;
  // Top-level text (whitespace between blocks) is carried over as is; only elements are keyed.
  const retained = new Set<Node>();
  const source = sourceOf(next);
  const children = [...next.childNodes].map(node => {
    if (!(node instanceof Element)) return node;
    // Ranges relative to the block's start: same markup with different inner spacing differs.
    const base = Number(stamp(node)?.getAttribute(SOURCE_ATTR)?.split("-")[0] ?? 0);
    const key = node.outerHTML.replace(RANGE, (_, start: string, end: string) => ` r="${Number(start) - base}-${Number(end) - base}"`);
    const kept = available.get(key)?.pop();
    if (!kept) {
      replaced++;
      firstPass.set(node, key);
      return node;
    }
    retained.add(kept);
    moveRanges(kept, node);
    return kept;
  });
  // An obsolete sibling must not force the whole retained suffix through insertBefore:
  // moving an attached node can blur a descendant and collapse a live selection. Replace
  // old slots locally; for a retained node, discard only obsolete predecessors. An actual
  // reorder may still require moving a retained element.
  let cursor = live.firstChild;
  for (const node of children) {
    if (retained.has(node)) {
      while (cursor && !retained.has(cursor)) {
        const following = cursor.nextSibling;
        live.removeChild(cursor);
        cursor = following;
      }
    }
    if (node === cursor || (cursor?.nodeType === Node.TEXT_NODE &&
      node.nodeType === Node.TEXT_NODE && node.nodeValue === cursor.nodeValue)) {
      cursor = cursor.nextSibling;
    } else if (cursor && !retained.has(cursor)) {
      const following = cursor.nextSibling;
      live.replaceChild(node, cursor);
      cursor = following;
    } else {
      live.insertBefore(node, cursor);
    }
  }
  while (cursor) {
    const nextNode = cursor.nextSibling;
    live.removeChild(cursor);
    cursor = nextNode;
  }
  if (source) setSource(live, source);
  return replaced;
}

function stamp(node: Element): Element | null {
  return node.hasAttribute(SOURCE_ATTR) ? node : node.querySelector(`[${SOURCE_ATTR}]`);
}

/** Same markup, maybe new lines: shift every range in the kept node by the start delta. */
function moveRanges(kept: Element, fresh: Element): void {
  const from = Number(stamp(kept)?.getAttribute(SOURCE_ATTR)?.split("-")[0]);
  const to = Number(stamp(fresh)?.getAttribute(SOURCE_ATTR)?.split("-")[0]);
  const delta = to - from;
  if (!delta) return;
  for (const node of [kept, ...kept.querySelectorAll(`[${SOURCE_ATTR}]`)]) {
    const range = /^(\d+)-(\d+)$/.exec(node.getAttribute(SOURCE_ATTR) ?? "");
    if (range) node.setAttribute(SOURCE_ATTR, `${Number(range[1]) + delta}-${Number(range[2]) + delta}`);
  }
}
