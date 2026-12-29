/**
 * Copies of unsaved text for the web app (`/`), in this browser (#197, docs/design/WEB_RECOVERY.md).
 * The same store, writer, notice and panel as the companion shell; here the toolbar's session row
 * says whether text is kept and holds the control that turns it off and deletes it.
 */
import { createWebRecovery } from "../desktop/hosts/web-recovery";
import { WEB_WORDS, mountRecoveryUi } from "../desktop/recovery/ui";
import { onMarkdownSaved } from "../export/markdown";
import type { App } from "./App";
import { IDS, el } from "./dom";

export interface PageRecovery {
  /** Whether unsaved text is being copied now, so a reload offers it again. */
  readonly protects: boolean;
  /** Before a reload: write what is waiting and look again. Resolves to whether all unsaved text is stored. */
  secure(): Promise<boolean>;
  destroy(): void;
}

export function mountPageRecovery(app: App): PageRecovery {
  const { store } = app;
  const line = document.querySelector<HTMLElement>(".workspace-privacy");
  const text = el("span", { class: "workspace-recovery-text" });
  const control = el("button", { type: "button", class: "workspace-recovery-control" });
  const again = el("button", { type: "button", class: "workspace-recovery-control" }, "Try again");
  const review = el("button", { type: "button", class: "workspace-recovery-control" }, "Show recovered work");
  const problem = el("span", { class: "workspace-recovery-problem", attrs: { role: "status" } });
  if (line) {
    // The first text node is the sentence; the shortcut hint after it stays.
    line.firstChild?.replaceWith(text, " ", control, " ", again, " ", review, " ", problem);
    control.hidden = again.hidden = review.hidden = true;
  }

  const recovery = mountRecoveryUi({
    host: createWebRecovery(),
    words: WEB_WORDS,
    list: () => store.openDocs.map(doc =>
      ({ key: doc.id, name: doc.name, text: doc.text, dirty: store.isUnsaved(doc), from: store.reopened.get(doc.id) })),
    report: message => { problem.textContent = message; },
    shown: () => problem.textContent,
    busy: () => app.exportState.busy,
    open: doc => store.add(doc.name, doc.text, undefined, null).id,
    focus: () => {
      // The editor is hidden in Preview.
      const targets = [document.getElementById(IDS.editorInput), document.querySelector<HTMLElement>("[data-document-command='open']")];
      targets.find(target => target?.getClientRects().length)?.focus({ preventScroll: true });
    },
    onChange: sync,
  });
  const { writer } = recovery;

  function sync(): void {
    const { kind } = writer.current;
    const on = kind === "on";
    text.textContent = on ? "Unsaved text is kept in this browser and offered again until you save or delete it."
      : kind === "off" ? "Unsaved text is not kept. Save a copy before closing."
        : "Unsaved text is not being kept. Save a copy before closing.";
    control.hidden = false;
    again.hidden = kind !== "paused";
    review.hidden = !recovery.waiting;
    control.textContent = kind === "off" ? "Keep unsaved text" : kind === "deletion-failed" ? "Try again to delete" : WEB_WORDS.turnOff;
    if (on || kind === "off") problem.textContent = "";
  }
  control.addEventListener("click", () => { void recovery.turn(writer.current.kind === "off"); });
  again.addEventListener("click", () => { void writer.retry(); });
  review.addEventListener("click", () => { recovery.review(); });

  const touch = (): void => writer.touch();
  const stops = [store.on("change", touch), store.on("text", touch), onMarkdownSaved(saved => writer.savedCopy(saved))];
  const flush = (): void => { void writer.flush(); };
  const hidden = (): void => { if (document.visibilityState === "hidden") flush(); };
  document.addEventListener("visibilitychange", hidden);
  // While the browser asks "Leave this page?", what was typed last can still be stored.
  window.addEventListener("beforeunload", flush);
  window.addEventListener("pagehide", flush);
  void writer.start().then(sync, sync);

  return {
    get protects() { return writer.keeping; },
    secure: () => writer.secure(),
    destroy() {
      for (const stop of stops) stop();
      document.removeEventListener("visibilitychange", hidden);
      window.removeEventListener("beforeunload", flush);
      window.removeEventListener("pagehide", flush);
    },
  };
}
