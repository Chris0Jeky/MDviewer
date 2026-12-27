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
 * In a genuine reorder the fewest possible blocks move; those keep their identity, not focus.
 *
 * Call it as the `paint` step of `renderReaderDocument` for the SAME document and settings
 * (live reload, Edit): copy handlers keep their file name, and kept code keeps its theme, so
 * a settings change needs a full render. The upgrade that follows finds placeholders and
 * diagram sources only in replaced blocks.
 *
 * Keys are the first-pass markup without line ranges, not the block's own source, because
 * reference links, heading ids, footnote numbers and the TOC depend on other blocks.
 * Blocks this function did not insert have no key and are always replaced.
 *
 * `left` is for a full render of the same document: the blocks it took off the page. They are not
 * used again, only asked which `<details>` the reader had opened or closed. `masked` is for a data
 * document, whose closed details hide secrets: a value that changed is never uncovered.
 */
const firstPass = new WeakMap<Element, string>();
const RANGE = new RegExp(` ${SOURCE_ATTR}="(\\d+)-(\\d+)"`, "g");

export function patchDocument(live: HTMLElement, next: HTMLElement, left?: readonly Element[], masked = false): number {
  const before = left ?? [...live.children];
  const after: Element[] = [];
  /** Each block now on the page whose markup was there before, and the block that had it. */
  const same = new Map<Element, Element>();
  for (const details of next.querySelectorAll("details")) authored.set(details, details.open);
  const available = new Map<string, Element[]>();
  for (const node of [...before].reverse()) { // so that pop() gives the first one
    const key = firstPass.get(node);
    if (key === undefined) continue;
    const nodes = available.get(key);
    if (nodes) nodes.push(node); else available.set(key, [node]);
  }
  let replaced = 0;
  // Top-level text (whitespace between blocks) is carried over as is; only elements are keyed.
  const retained = new Set<Node>();
  const children = [...next.childNodes].map(node => {
    if (!(node instanceof Element)) return node;
    // Ranges relative to the block's start: same markup with different inner spacing differs.
    const base = Number(stamp(node)?.getAttribute(SOURCE_ATTR)?.split("-")[0] ?? 0);
    const key = node.outerHTML.replace(RANGE, (_, start: string, end: string) => ` r="${Number(start) - base}-${Number(end) - base}"`);
    const match = available.get(key)?.pop();
    const block = match && !left ? match : node;
    after.push(block);
    if (match) same.set(block, match);
    if (block === node) {
      replaced++;
      firstPass.set(node, key);
    } else {
      retained.add(block);
      moveRanges(block, node);
    }
    return block;
  });
  // Moving an attached node blurs a descendant and collapses a live selection, so the longest run
  // of kept blocks still in their old order stays where it is. Around it, a changed block takes the
  // place of an obsolete one, and only a block that really changed places is moved.
  const staying = longestOrdered(before, after.filter(block => retained.has(block)));
  let cursor = live.firstChild;
  for (const node of children) {
    if (staying.has(node)) {
      while (cursor && !staying.has(cursor)) {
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
  carryDetails(before, after, same, masked);
  const source = sourceOf(next);
  if (source) setSource(live, source);
  return replaced;
}

/** The longest run of `blocks` that stands in the same relative order in `before`. */
function longestOrdered(before: readonly Element[], blocks: readonly Element[]): Set<Node> {
  const position = new Map(before.map((block, i) => [block, i]));
  const at = (i: number): number => position.get(blocks[i]!)!;
  const ends: number[] = []; // ends[n]: the block that ends a run of n + 1 blocks earliest in `before`
  const previous: number[] = [];
  for (let i = 0; i < blocks.length; i++) {
    let low = 0, high = ends.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (at(ends[mid]!) < at(i)) low = mid + 1; else high = mid;
    }
    previous[i] = low > 0 ? ends[low - 1]! : -1;
    ends[low] = i;
  }
  const run = new Set<Node>();
  for (let i = ends.at(-1) ?? -1; i >= 0; i = previous[i]!) run.add(blocks[i]!);
  return run;
}

/** Whether each `<details>` came open from its text; any other state is the reader's doing. */
const authored = new WeakMap<Element, boolean>();
const PROPERTIES = ".reader-properties"; // one card; its summary counts the fields, so typing one changes it
const detailsIn = (block: Element): HTMLDetailsElement[] =>
  [...(block.matches("details") ? [block as HTMLDetailsElement] : []), ...block.querySelectorAll("details")];
/** Text without the note that a missing image gets after it is on the page. */
function written(element: Element | null): string {
  if (!element?.querySelector(".missing-image")) return element?.textContent ?? "";
  const copy = element.cloneNode(true) as Element;
  for (const note of copy.querySelectorAll(".missing-image")) note.remove();
  return copy.textContent!;
}
const summaryOf = (details: Element): string =>
  details.matches(PROPERTIES) ? "" : written(details.querySelector(":scope > summary"));

/**
 * Leave each `<details>` the reader opened or closed that way in what takes its place. In a block with the
 * same markup that is the same one. In changed blocks it is the one with the same summary and text, or, in a
 * block that follows the same unchanged block as before, the one at the same position with the same summary (its
 * text is being edited). In doubt it stays as written.
 */
function carryDetails(before: readonly Element[], after: readonly Element[], same: ReadonlyMap<Element, Element>, masked: boolean): void {
  const touched = (details: HTMLDetailsElement): boolean => authored.has(details) && details.open !== authored.get(details);
  if (!before.some(block => detailsIn(block).some(touched))) return;
  // As many on both sides, or one would stand for another.
  const carry = (was: readonly HTMLDetailsElement[], now: readonly HTMLDetailsElement[]): void => {
    if (was.length === now.length) was.forEach((details, i) => { if (touched(details)) now[i]!.open = details.open; });
  };
  for (const [block, old] of same) if (block !== old) carry(detailsIn(old), detailsIn(block));
  const matched = new Set(same.values());
  const wasBy = byText(before.filter(block => !matched.has(block)).flatMap(detailsIn));
  const nowBy = byText(after.filter(block => !same.has(block)).flatMap(detailsIn));
  for (const [text, was] of wasBy) carry(was, nowBy.get(text) ?? []);
  if (masked) return;
  const place = new Map(before.map((block, index) => [block, index]));
  after.forEach((block, index) => {
    if (same.has(block)) return;
    const previous = index ? same.get(after[index - 1]!) : undefined;
    const old = block.matches(PROPERTIES) ? before.find(other => other.matches(PROPERTIES))
      : index && !previous ? undefined : before[previous ? place.get(previous)! + 1 : 0];
    if (!old || matched.has(old)) return;
    const [was, now] = [detailsIn(old), detailsIn(block)];
    if (was.length !== now.length) return;
    was.forEach((details, i) => {
      const other = now[i]!;
      if (summaryOf(details) === summaryOf(other) && !nowBy.has(textOf(details)) && !wasBy.has(textOf(other))) carry([details], [other]);
    });
  });
}

/** In a table the whole row, so that a value stays with its key. */
const textOf = (details: Element): string => `${summaryOf(details)}\n${written(details.closest("tr") ?? details)}`;
function byText(list: readonly HTMLDetailsElement[]): Map<string, HTMLDetailsElement[]> {
  const groups = new Map<string, HTMLDetailsElement[]>();
  for (const details of list) {
    const text = textOf(details);
    const group = groups.get(text);
    if (group) group.push(details); else groups.set(text, [details]);
  }
  return groups;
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
