import { el } from "../app/dom";
import type { Doc, DocStore } from "../app/state";
import type { DocumentPosition } from "../app/positions";

export interface DocumentRecoveryController {
  closeActive(): void;
  destroy(): void;
}

export type RestoreAdmission = (doc: Readonly<Pick<Doc, "name" | "text">>) => boolean;

/** One explicit close can be undone during this toolbar's in-memory lifetime. */
export function mountDocumentRecovery(
  root: HTMLElement,
  store: DocStore,
  returnFocus: () => void,
  canRestore?: RestoreAdmission,
): DocumentRecoveryController {
  let closed: (Pick<Doc, "name" | "text"> & { file: string | null; position?: DocumentPosition }) | null = null;
  let destroyed = false;
  const filename = el("strong", { class: "document-recovery-name" });
  const status = el("span", { class: "document-recovery-status" });
  // Keep the live region mounted even while the recovery controls are hidden.
  // Populating a hidden region and revealing it is not a reliable announcement.
  const announcement = el("span", { class: "visually-hidden document-recovery-announcement",
    attrs: { role: "status", "aria-atomic": "true" } });
  const undo = el("button", { type: "button", class: "document-recovery-action" }, "Undo close");
  const discard = el("button", { type: "button", class: "document-recovery-action",
    attrs: { "aria-label": "Discard closed document" } }, "Discard");
  const row = el("div", { class: "document-recovery" }, status, undo, discard,
    el("span", { class: "document-recovery-hint" }, "Only the latest close can be undone. Reloading or closing this tab ends that."));
  row.hidden = true;
  // Above the ordinary toolbar rows, the complete offer stays reachable in the
  // toolbar's bounded phone viewport, including Discard and its lifetime hint.
  root.prepend(announcement, row);

  function clear(): void {
    closed = null;
    filename.textContent = "";
    filename.removeAttribute("title");
    status.replaceChildren();
    announcement.textContent = "";
    row.hidden = true;
  }

  function restore(): void {
    if (destroyed || !root.isConnected || !closed) return;
    const snapshot = closed;
    // Refusal must preserve the exact snapshot and its offer for a later retry.
    if (canRestore && !canRestore({ name: snapshot.name, text: snapshot.text })) return;
    // Consume once before store events can re-enter. A new identity cannot
    // overwrite another document that was opened or edited after this close.
    clear();
    store.add(snapshot.name, snapshot.text, snapshot.position, snapshot.file, true);
    returnFocus();
  }

  function dismiss(): void {
    if (destroyed || !root.isConnected) return;
    clear();
    returnFocus();
  }

  undo.addEventListener("click", restore);
  discard.addEventListener("click", dismiss);

  return {
    closeActive(): void {
      if (destroyed || !root.isConnected) return;
      const doc = store.active;
      if (!doc) return;
      closed = { name: doc.name, text: doc.text, file: store.fileText(doc) };
      closed.position = store.remove(doc.id);
      row.hidden = false;
      filename.textContent = doc.name;
      filename.title = doc.name;
      status.replaceChildren("Closed ", filename, ".");
      announcement.textContent = `Closed ${doc.name}. Undo close is available. Reloading or closing this tab ends that.`;
      undo.focus();
    },
    destroy(): void {
      if (destroyed) return;
      destroyed = true;
      clear();
      undo.removeEventListener("click", restore);
      discard.removeEventListener("click", dismiss);
      row.remove();
      announcement.remove();
    },
  };
}
