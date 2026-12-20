/**
 * EmptyState — the full-window dropzone card shown before any document is open
 * (and again as the recovery state if all documents are closed). It offers a
 * file picker ("Choose file…") and a sample-document shortcut. The actual drag /
 * drop / file plumbing lives in the App + input layer; this card only renders
 * the affordances and invokes the supplied callbacks.
 *
 * The wording follows the view mode (#421): with the source pane shown it invites
 * typing there; in Preview, where the source pane is hidden, it offers "Start
 * writing", which opens the editor and focuses it.
 *
 * The element names below are the ones preview.css actually styles
 * (`.empty-card` wrapping `.empty-icon` / `.empty-title` / `.empty-sub` /
 * `.empty-actions` / `.empty-hint`). They are not in dom.ts CLASSES, so the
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
    sub: "Write in the source pane and this preview repaginates as you type.",
  },
  preview: {
    title: "Drop a Markdown file, or start writing",
    sub: "Preview shows only the pages. Start writing to open the editor beside them.",
  },
} as const;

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

  const icon = el("div", { class: "empty-icon", attrs: { "aria-hidden": "true" } }, "⬇");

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
    ".md and .markdown · Everything runs in your browser — nothing is uploaded.",
  );

  const inner = el("div", { class: "empty-card" }, icon, heading, subline, actions, helper);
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
