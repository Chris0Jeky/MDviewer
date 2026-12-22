import { describe, expect, it, vi } from "vitest";
import { DocStore } from "../src/app/state";
import { mountDocumentRecovery } from "../src/ui/DocumentRecovery";
import { onMarkdownSaved, saveMarkdown } from "../src/export/markdown";
import { setDownloadDestination } from "../src/export/destination";

/** Which text the web app copies (#197, docs/design/WEB_RECOVERY.md). */
describe("DocStore.isUnsaved", () => {
  it("is text that differs from the opened file, or that has no file", () => {
    const store = new DocStore();
    const file = store.add("a.md", "# A");
    expect(store.isUnsaved(file)).toBe(false);
    store.updateText(file.id, "# A, edited");
    expect(store.isUnsaved(file)).toBe(true);
    store.updateText(file.id, "# A");
    expect(store.isUnsaved(file)).toBe(false);
    store.updateText(file.id, "");
    expect(store.isUnsaved(file), "a file that was emptied").toBe(true);
    const typed = store.add("Untitled.md", "typed", undefined, null);
    expect(store.isUnsaved(typed)).toBe(true);
    store.updateText(typed.id, "  \n");
    expect(store.isUnsaved(typed)).toBe(false);
  });

  it("survives Close and Undo close", () => {
    const store = new DocStore();
    const root = document.createElement("div");
    document.body.append(root);
    const recovery = mountDocumentRecovery(root, store, () => {});
    const undo = [...root.querySelectorAll("button")].find(button => button.textContent === "Undo close")!;
    for (const edited of [false, true]) {
      const doc = store.add("a.md", "# A");
      if (edited) store.updateText(doc.id, "# A, edited");
      recovery.closeActive();
      undo.click();
      expect(store.isUnsaved(store.active!)).toBe(edited);
      // What its file holds is still known: emptying it is an edit, going back to the file's text is none.
      store.updateText(store.active!.id, "");
      expect(store.isUnsaved(store.active!)).toBe(true);
      store.updateText(store.active!.id, "# A");
      expect(store.isUnsaved(store.active!)).toBe(false);
    }
    const blank = store.add("Untitled.md", "typed", undefined, null);
    store.updateText(blank.id, "");
    recovery.closeActive();
    undo.click();
    expect(store.isUnsaved(store.active!)).toBe(false);
    recovery.destroy();
  });
});

describe("saveMarkdown", () => {
  it("tells listeners the text only once it was saved", async () => {
    const saved = vi.fn();
    const stop = onMarkdownSaved(saved);
    let refuse = true;
    setDownloadDestination(async () => { if (refuse) throw new Error("canceled"); });
    try {
      await expect(saveMarkdown("a.md", "text")).rejects.toThrow("canceled");
      expect(saved).not.toHaveBeenCalled();
      refuse = false;
      await saveMarkdown("a.md", "text");
      expect(saved).toHaveBeenCalledExactlyOnceWith("text");
    } finally { stop(); setDownloadDestination(null); }
  });
});
