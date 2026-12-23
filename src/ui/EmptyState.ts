/**
 * EmptyState — what the preview shows before any document is open (and again as
 * the recovery state if all documents are closed). It offers a file picker
 * ("Choose file…") and a sample-document shortcut, over two small example pages
 * that show what this app is for: a code block with too little room left moves
 * to the next page whole. The actual drag / drop / file plumbing lives in the
 * App + input layer; this only renders the affordances and invokes the callbacks.
 *
 * The wording follows the view mode (#421): with the source pane shown it invites
 * typing there; in Preview, where the source pane is hidden, it offers "Start
 * writing", which opens the editor and focuses it.
 *
 * The element names below are the ones preview.css actually styles
 * (`.empty-card` wrapping `.empty-title` / `.empty-sub` / `.empty-actions` /
 * `.empty-hint` / `.empty-proof`). They are not in dom.ts CLASSES, so the
 * dom-contract drift guard does not cover them — keep the two files in step by
 * hand when either changes.
 */

import { IDS, el } from "../app/dom";
import type { ViewMode } from "../app/settings";

export interface EmptyStateController {
  /** Match the wording and actions to the view mode: Preview hides the source pane. */
  setViewMode(mode: ViewMode): void;
  destroy(): void;
}

const COPY = {
  source: {
    title: "Drop a Markdown file, or start typing",
    sub: "Write in the source pane and the pages fill in as you type.",
  },
  preview: {
    title: "Drop a Markdown file, or start writing",
    sub: "Preview shows only the pages. Start writing to open the editor beside them.",
  },
} as const;

/**
 * The two example pages: a picture made of text, so it stays sharp at any size and zoom. It is
 * hidden from assistive technology (the caption above it says the same) and holds no heading
 * elements. Sizes are in preview.css; the pages are white in every theme, like the preview's.
 */
const PROOF = `<div class="proof-sheet proof-first"><b>Watering the beds</b><p>The pump runs on a timer, and the timer trusts one sensor. When the soil is wet enough it does nothing, which is most mornings. In a dry week it runs twice, before sunrise and after sunset.</p><i>The rule</i><p>Each bed keeps its own limit. Tomatoes ask for more than basil, and the code reads that limit before it opens a valve. Water runs four minutes for every point below the limit, and never between nine in the morning and seven in the evening.</p><span class="proof-gap">Too little room for the code here</span><u>1</u></div><div class="proof-sheet"><pre><em>def</em> <strong>water</strong>(bed, now):
    <s># Dry beds first, wet ones not at all.</s>
    <em>if</em> bed.moisture &gt;= bed.limit:
        <em>return</em> <q>"wet enough"</q>
    <em>if</em> now.hour <em>in</em> <strong>range</strong>(9, 19):
        <em>return</em> <q>"too hot, wait for evening"</q>

    minutes = (bed.limit - bed.moisture) * 4
    <em>with</em> valve(bed.pipe) <em>as</em> pipe:
        pipe.<strong>open_for</strong>(minutes)
    bed.last_watered = now
    <em>return</em> <q>f"{minutes} minutes"</q>


<em>def</em> <strong>round_of</strong>(beds, now):
    driest = <strong>sorted</strong>(beds, key=<em>lambda</em> b: b.moisture)
    <em>for</em> bed <em>in</em> driest:
        <strong>print</strong>(bed.name, <strong>water</strong>(bed, now))
        <strong>sleep</strong>(PRESSURE_BACK)</pre><i>What it cost</i><p>Nine litres a day for four beds, against twenty by hand.</p><u>2</u></div>`;

/**
 * Mount the empty-state card into `root`.
 *
 * @param onChoose invoked when the user activates "Choose file…"
 * @param onSample invoked when the user activates "Try a sample document"
 * @param onWrite invoked when the user activates "Start writing" (Preview only)
 */
export function mountEmptyState(
  root: HTMLElement,
  onChoose: () => void,
  onSample: () => void,
  onWrite: () => void = () => {},
): EmptyStateController {
  const headingId = "empty-state-heading";

  const card = el("section", {
    id: IDS.emptyState,
    class: "empty-state",
    attrs: {
      role: "region",
      "aria-labelledby": headingId,
    },
  });

  const heading = el(
    "h1",
    { id: headingId, class: "empty-title" },
    COPY.source.title,
  );

  const subline = el(
    "p",
    { class: "empty-sub" },
    COPY.source.sub,
  );

  const chooseBtn = el(
    "button",
    {
      type: "button",
      class: "empty-choose",
      title: "Open a Markdown file from your computer",
    },
    "Choose file…",
  );
  chooseBtn.addEventListener("click", () => onChoose());

  const sampleLink = el(
    "button",
    {
      type: "button",
      class: "empty-sample",
      title: "Load a bundled demo document",
    },
    "Try a sample document",
  );
  sampleLink.addEventListener("click", () => onSample());

  const writeBtn = el(
    "button",
    {
      type: "button",
      class: "empty-sample empty-write",
      title: "Open the editor beside the preview and start a new document",
      hidden: true,
    },
    "Start writing",
  );
  writeBtn.addEventListener("click", () => onWrite());

  const actions = el("div", { class: "empty-actions" }, chooseBtn, writeBtn, sampleLink);

  const helper = el(
    "p",
    { class: "empty-hint" },
    "Everything runs in your browser. Nothing is uploaded.",
  );

  const caption = el("p", { class: "empty-caption" }, "A code block that fits on a page is never cut in two. Here it moves to the next page whole:");
  const proof = el("div", { class: "empty-proof", attrs: { "aria-hidden": "true" } });
  proof.innerHTML = PROOF;

  const inner = el("div", { class: "empty-card" }, heading, subline, actions, helper, caption, proof);
  card.append(inner);
  root.append(card);

  return {
    setViewMode(mode: ViewMode): void {
      const copy = mode === "preview" ? COPY.preview : COPY.source;
      heading.textContent = copy.title;
      subline.textContent = copy.sub;
      writeBtn.hidden = mode !== "preview";
    },
    destroy(): void {
      card.remove();
    },
  };
}
