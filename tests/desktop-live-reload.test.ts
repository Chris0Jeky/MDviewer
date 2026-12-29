import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DocStore } from "../src/app/state";
import type { OpenBatch, ReadResult } from "../src/desktop/native";
import { activeTab } from "./helpers/desktopTabs";

// The real desktop entry and document owner; the host watcher, native reads and
// the layout-dependent workspace/render boundaries are stubbed.
const boundary = vi.hoisted(() => ({
  open: vi.fn(), pending: vi.fn(), start: vi.fn(), render: vi.fn(), read: vi.fn(),
  saveDocument: vi.fn(), saveDocumentAs: vi.fn(), release: vi.fn(), readAsset: vi.fn(),
  changed: null as ((tokens: string[]) => void) | null,
}));
vi.mock("../src/desktop/native", () => ({ native: {
  available: true, open: boundary.open, takePending: boundary.pending, readDocument: boundary.read,
  saveDocument: boundary.saveDocument, saveDocumentAs: boundary.saveDocumentAs, releaseDocument: boundary.release, readAsset: boundary.readAsset,
  onPending: vi.fn(async () => () => {}), onClose: vi.fn(async () => () => {}),
  onFilesChanged: vi.fn(async (callback: (tokens: string[]) => void) => { boundary.changed = callback; return () => {}; }),
} }));
vi.mock("../src/desktop/workspace", () => ({ startWorkspace: boundary.start }));
vi.mock("../src/desktop/render", () => ({ renderReaderDocument: boundary.render }));
vi.mock("../src/export/destination", () => ({ SaveCanceled: class extends Error {}, setDownloadDestination: vi.fn() }));

const html = readFileSync("desktop.html", "utf8");
const removeListeners: Array<() => void> = [];
const TOKEN = "c".repeat(32);

function bound(name: string, text: string): OpenBatch {
  return { documents: [{ name, text, bytes: text.length, token: TOKEN, path: `C:\\notes\\${name}`, dir: "C:\\notes",
    encoding: "utf-8", eol: "lf" }], errors: [], canceled: false };
}
function changed(text: string | null, generation = 1): ReadResult {
  return { outcome: "changed", text, generation, encoding: "utf-8", eol: "lf" };
}
function appended(text: string, generation = 1): ReadResult {
  return { outcome: "appended", appended: text, generation, size: 0, encoding: "utf-8", eol: "lf" };
}
const shown = () => document.getElementById("reader-document")!.textContent;
const option = (): string => activeTab();
const bars = () => [...document.querySelectorAll<HTMLElement>(".file-conflict")];
const visibleBar = () => bars().find(bar => !bar.hidden);

async function openReader(batch: OpenBatch): Promise<void> {
  boundary.open.mockResolvedValueOnce(batch);
  document.getElementById("reader-open")!.click();
  await vi.waitFor(() => expect(shown()).toBe(batch.documents[0]!.text));
}
/** Open any bound document (Markdown or a data kind whose readable view differs from the raw text). */
async function openDocument(batch: OpenBatch): Promise<void> {
  boundary.open.mockResolvedValueOnce(batch);
  document.getElementById("reader-open")!.click();
  await vi.waitFor(() => expect(option()).toBe(batch.documents[0]!.name));
  await vi.waitFor(() => expect(boundary.render).toHaveBeenCalled());
}
async function mountWorkspace(batch: OpenBatch, open: (batch: OpenBatch) => Promise<void>) {
  await open(batch);
  const app = { store: new DocStore(), settings: { viewMode: "split" }, exportState: { busy: false },
    flushRender: vi.fn(async () => {}), captureDocumentPosition: vi.fn(), restoreDocumentPosition: vi.fn(),
    focusEditor: vi.fn(), invalidateRender: vi.fn(), destroy: vi.fn(), updateSettings: vi.fn(), onExportStateChange: vi.fn(() => () => {}),
    onSettingsChange: vi.fn(() => () => {}) };
  boundary.start.mockReturnValueOnce({ app, detachShortcuts: vi.fn() });
  document.getElementById("reader-workspace")!.click();
  await vi.waitFor(() => expect(app.focusEditor).toHaveBeenCalledOnce());
  return app;
}
async function workspace(batch: OpenBatch) {
  return mountWorkspace(batch, openReader);
}
async function workspaceDocument(batch: OpenBatch) {
  return mountWorkspace(batch, openDocument);
}

beforeEach(async () => {
  vi.resetModules();
  for (const mock of [boundary.open, boundary.pending, boundary.start, boundary.render, boundary.read,
    boundary.saveDocument, boundary.saveDocumentAs, boundary.release, boundary.readAsset]) mock.mockReset();
  boundary.changed = null;
  boundary.pending.mockResolvedValue({ documents: [], errors: [], canceled: false });
  boundary.render.mockImplementation(async (text: string) => {
    const rendered = document.createElement("div"); rendered.textContent = text;
    return { document: rendered, warnings: [] };
  });
  boundary.release.mockResolvedValue(undefined);
  document.body.innerHTML = new DOMParser().parseFromString(html, "text/html").body.innerHTML;
  localStorage.clear();
  for (const target of [window, document]) {
    const add = target.addEventListener.bind(target);
    vi.spyOn(target, "addEventListener").mockImplementation((type, listener, options) => {
      add(type, listener, options);
      removeListeners.push(() => target.removeEventListener(type, listener, options));
    });
  }
  await import("../src/desktop/main");
  await vi.waitFor(() => expect(boundary.changed).toBeTypeOf("function"));
});
afterEach(() => {
  removeListeners.splice(0).forEach(remove => remove());
  document.body.replaceChildren();
});

describe("desktop live reload", () => {
  it("a clean document follows its file and keeps the reading position", async () => {
    await openReader(bound("notes.md", "# One"));
    const scroll = document.getElementById("reader-scroll")!;
    scroll.scrollTop = 140;
    boundary.read.mockResolvedValueOnce(changed("# One\n\nAdded by an agent."));
    boundary.changed!([TOKEN]);
    await vi.waitFor(() => expect(shown()).toBe("# One\n\nAdded by an agent."));
    expect(boundary.read).toHaveBeenCalledWith(TOKEN, true, 0, true);
    expect(option(), "a reload is a clean state, not an edit").toBe("notes.md");
    expect(scroll.scrollTop).toBe(140);
    expect(bars().every(bar => bar.hidden)).toBe(true);
  });

  it("keeps the details the reader opened open, also when a second change overtakes the first", async () => {
    const actual = await vi.importActual<typeof import("../src/desktop/render")>("../src/desktop/render");
    boundary.render.mockImplementation(actual.renderReaderDocument);
    const text = (body: string, end: string): string => `# Quiz\n\n<details>\n<summary>Answer</summary>\n\n${body}\n\n</details>\n\n${end}\n\n<details>\n<summary>Other</summary>\n\nOther\n\n</details>\n`;
    const open = () => [...document.querySelectorAll<HTMLDetailsElement>("#reader-document details")].map(item => item.open);
    await openDocument(bound("notes.md", text("forty", "End")));
    await vi.waitFor(() => expect(open()).toEqual([false, false]));
    document.querySelector<HTMLDetailsElement>("#reader-document details")!.open = true;

    boundary.read.mockResolvedValueOnce(changed(text("forty", "End, longer")));
    boundary.changed!([TOKEN]);
    await vi.waitFor(() => expect(shown()).toContain("End, longer"));
    expect(open()).toEqual([true, false]);

    // The second change comes while the first has emptied the page and painted nothing yet.
    let paint!: () => void;
    const gate = new Promise<void>(resolve => { paint = resolve; });
    const calls = boundary.render.mock.calls.length;
    boundary.render.mockImplementationOnce(async (...args: Parameters<typeof actual.renderReaderDocument>) => { await gate; return actual.renderReaderDocument(...args); });
    boundary.read.mockResolvedValueOnce(changed(text("forty-two", "End, longer"), 2));
    boundary.changed!([TOKEN]);
    await vi.waitFor(() => expect(boundary.render.mock.calls.length).toBe(calls + 1));
    expect(shown()).toBe("");
    boundary.read.mockResolvedValueOnce(changed(text("forty-two", "The end"), 3));
    boundary.changed!([TOKEN]);
    await vi.waitFor(() => expect(boundary.read).toHaveBeenLastCalledWith(TOKEN, true, 2, true));
    await new Promise(resolve => setTimeout(resolve, 20));
    paint();
    await vi.waitFor(() => expect(shown()).toContain("The end"));
    expect(shown()).toContain("forty-two");
    expect(open()).toEqual([true, false]);
  });

  it("#329: a clean busy log appends only the new tail and advances its generation", async () => {
    await openDocument(bound("busy.log", "one\n"));
    boundary.read.mockResolvedValueOnce(appended("two\n"));
    boundary.changed!([TOKEN]);
    await vi.waitFor(() => expect(shown()).toContain("one\ntwo\n"));
    expect(boundary.read).toHaveBeenCalledWith(TOKEN, true, 0, true);
    expect(option()).toBe("busy.log");
    boundary.read.mockResolvedValueOnce(appended("three\n", 2));
    boundary.changed!([TOKEN]);
    await vi.waitFor(() => expect(shown()).toContain("one\ntwo\nthree\n"));
    expect(boundary.read).toHaveBeenLastCalledWith(TOKEN, true, 1, true);
  });

  it("#329: a clean workspace log appends into the editor text and its baseline", async () => {
    const app = await workspaceDocument(bound("busy.log", "one\n"));
    const reseeded = vi.fn();
    app.store.on("change", reseeded);
    boundary.read.mockResolvedValueOnce(appended("two\n"));
    boundary.changed!([TOKEN]);
    await vi.waitFor(() => expect(app.store.active!.text).toBe("one\ntwo\n"));
    expect(reseeded).toHaveBeenCalled();
    expect(option(), "appending keeps the document clean").toBe("busy.log");
  });

  it("#329: edits typed while an append is read are kept and offered as a conflict", async () => {
    const app = await workspaceDocument(bound("busy.log", "one\n"));
    const doc = app.store.active!;
    let finish!: (result: ReadResult) => void;
    boundary.read.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    boundary.changed!([TOKEN]);
    expect(boundary.read).toHaveBeenCalledWith(TOKEN, true, 0, true);
    app.store.updateText(doc.id, "one\nmine\n");
    finish(appended("two\n"));
    await vi.waitFor(() => expect(visibleBar()).toBeDefined());
    expect(app.store.active!.text).toBe("one\nmine\n");
    expect(visibleBar()!.textContent).toContain("busy.log changed on disk");
    expect(option()).toBe("• busy.log");
  });

  it("#329: a rewritten or truncated log reloads the full text, not a tail", async () => {
    const app = await workspaceDocument(bound("busy.log", "one\ntwo\n"));
    boundary.read.mockResolvedValueOnce(changed("rewritten\n", 1));
    boundary.changed!([TOKEN]);
    await vi.waitFor(() => expect(app.store.active!.text).toBe("rewritten\n"));
    expect(boundary.read).toHaveBeenLastCalledWith(TOKEN, true, 0, true);
    boundary.read.mockResolvedValueOnce(changed("x", 2));
    boundary.changed!([TOKEN]);
    await vi.waitFor(() => expect(app.store.active!.text).toBe("x"));
  });

  it("#329: an explicit Reload on a dirty log asks for the whole file", async () => {
    const app = await workspaceDocument(bound("busy.log", "one\n"));
    app.store.updateText(app.store.active!.id, "one\nmine\n");
    boundary.read.mockResolvedValueOnce(changed(null));
    boundary.changed!([TOKEN]);
    await vi.waitFor(() => expect(visibleBar()).toBeDefined());
    boundary.read.mockResolvedValueOnce(changed("one\ntwo\n", 1));
    visibleBar()!.querySelector<HTMLButtonElement>('[data-conflict-action="reload"]')!.click();
    await vi.waitFor(() => expect(app.store.active!.text).toBe("one\ntwo\n"));
    expect(boundary.read).toHaveBeenLastCalledWith(TOKEN, true, 0, false);
    expect(option()).toBe("busy.log");
  });

  it("a data document re-derives its readable view on reload and keeps the reading position", async () => {
    boundary.open.mockResolvedValueOnce(bound("status.json", '{"state": "one"}'));
    document.getElementById("reader-open")!.click();
    await vi.waitFor(() => expect(shown()).toContain("one"));
    expect(boundary.render.mock.calls.at(-1)![4]).toEqual({ data: true });
    expect(shown()).toContain("# status\\.json"); // the readable view, not the raw text
    const scroll = document.getElementById("reader-scroll")!;
    scroll.scrollTop = 90;
    boundary.read.mockResolvedValueOnce(changed('{"state": "two"}'));
    boundary.changed!([TOKEN]);
    await vi.waitFor(() => expect(shown()).toContain("two"));
    expect(shown()).not.toContain('"state"'); // still derived, never the raw JSON
    expect(scroll.scrollTop).toBe(90);
    expect(option()).toBe("status.json");
  });

  it("a clean workspace document reloads into the editor, not only the store", async () => {
    const app = await workspace(bound("notes.md", "# One"));
    const reseeded = vi.fn();
    app.store.on("change", reseeded); // App re-seeds the source editor on "change".
    boundary.read.mockResolvedValueOnce(changed("# Agent rewrite"));
    boundary.changed!([TOKEN]);
    await vi.waitFor(() => expect(app.store.active!.text).toBe("# Agent rewrite"));
    expect(reseeded).toHaveBeenCalled();
    expect(option()).toBe("notes.md");
  });

  it("our own write echoing back before its reply moves the binding without re-rendering (#345)", async () => {
    await openReader(bound("notes.md", "# One"));
    const renders = boundary.render.mock.calls.length;
    boundary.read.mockResolvedValueOnce(changed("# One", 1)); // the host is one write ahead; same text
    boundary.changed!([TOKEN]);
    await vi.waitFor(() => expect(boundary.read).toHaveBeenCalledOnce());
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(boundary.render, "no full re-render for text already shown").toHaveBeenCalledTimes(renders);
    expect(shown()).toBe("# One");
  });

  it("our own save echoing back changes nothing", async () => {
    await openReader(bound("notes.md", "# One"));
    const renders = boundary.render.mock.calls.length;
    boundary.read.mockResolvedValueOnce({ outcome: "unchanged" });
    boundary.changed!([TOKEN]);
    await vi.waitFor(() => expect(boundary.read).toHaveBeenCalledOnce());
    await Promise.resolve();
    expect(boundary.render).toHaveBeenCalledTimes(renders);
    expect(shown()).toBe("# One");
  });

  it("a dirty document keeps its edits and offers Reload, Keep mine and Save As", async () => {
    const app = await workspace(bound("notes.md", "# One"));
    const doc = app.store.active!;
    app.store.updateText(doc.id, "# Mine");
    boundary.read.mockResolvedValueOnce(changed(null));
    boundary.changed!([TOKEN]);
    await vi.waitFor(() => expect(visibleBar()).toBeDefined());
    expect(boundary.read).toHaveBeenCalledWith(TOKEN, false, 0, true);
    expect(visibleBar()!.textContent).toContain("notes.md changed on disk");
    expect(app.store.active!.text, "nothing is discarded without a click").toBe("# Mine");
    // Keep mine hides the bar; the edits stay dirty and Save will still conflict.
    visibleBar()!.querySelector<HTMLButtonElement>('[data-conflict-action="keep"]')!.click();
    expect(visibleBar()).toBeUndefined();
    expect(option()).toBe("• notes.md");
    // A later outside change shows it again; Reload takes the file's text.
    boundary.read.mockResolvedValueOnce(changed(null));
    boundary.changed!([TOKEN]);
    await vi.waitFor(() => expect(visibleBar()).toBeDefined());
    boundary.read.mockResolvedValueOnce(changed("# Theirs", 1));
    visibleBar()!.querySelector<HTMLButtonElement>('[data-conflict-action="reload"]')!.click();
    await vi.waitFor(() => expect(app.store.active!.text).toBe("# Theirs"));
    expect(boundary.read).toHaveBeenLastCalledWith(TOKEN, true, 0, false);
    expect(option()).toBe("notes.md");
    expect(visibleBar()).toBeUndefined();
  });

  it("edits typed while a reload is read are kept, and Save then refuses to overwrite in place", async () => {
    const app = await workspace(bound("notes.md", "# One"));
    const doc = app.store.active!;
    let finish!: (result: ReadResult) => void;
    boundary.read.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    boundary.changed!([TOKEN]);
    expect(boundary.read).toHaveBeenCalledWith(TOKEN, true, 0, true); // Clean when the notification arrived.
    app.store.updateText(doc.id, "# Typed meanwhile");
    finish(changed("# Theirs"));
    await vi.waitFor(() => expect(visibleBar()).toBeDefined());
    expect(app.store.active!.text).toBe("# Typed meanwhile");
    // The host already moved to the outside bytes; an in-place Save must not land on them.
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "s", ctrlKey: true, bubbles: true, cancelable: true }));
    expect(boundary.saveDocument).not.toHaveBeenCalled();
    expect(document.getElementById("workspace-notice")!.textContent).toContain("changed on disk");
    visibleBar()!.querySelector<HTMLButtonElement>('[data-conflict-action="keep"]')!.click();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "s", ctrlKey: true, bubbles: true, cancelable: true }));
    expect(boundary.saveDocument, "Keep mine still never overwrites in place").not.toHaveBeenCalled();
  });

  it("Reload in the PDF workspace draws the pages again when a picture changed, with or without the text", async () => {
    let urls = 0;
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => `blob:image-${++urls}`, revokeObjectURL: vi.fn() }));
    let picture = 1;
    boundary.readAsset.mockImplementation(async () => new Uint8Array([picture]).buffer);
    const app = await workspace(bound("notes.md", "# One"));
    const fill = boundary.start.mock.calls[0]!.at(-1) as (id: string, root: ParentNode, stale: () => boolean) => Promise<void>;
    /** What the pipeline of the workspace does with the pages' images. */
    const drawn = async (): Promise<string | null> => {
      const pages = document.createElement("div");
      pages.innerHTML = '<img data-local-src="chart.png">';
      await fill(app.store.active!.id, pages, () => false);
      return pages.firstElementChild!.getAttribute("src");
    };
    const { runCommand } = await import("../src/desktop/commands");
    const said = () => document.getElementById("workspace-notice")!.textContent;
    expect(await drawn()).toBe("blob:image-1");
    boundary.read.mockResolvedValue({ outcome: "unchanged" });
    runCommand("document.reload");
    await vi.waitFor(() => expect(said()).toBe("notes.md already matches the file on disk."));
    expect(app.invalidateRender).not.toHaveBeenCalled();
    expect(await drawn()).toBe("blob:image-1");
    picture = 2;
    runCommand("document.reload");
    await vi.waitFor(() => expect(said()).toBe("Reloaded the pictures in notes.md from disk."));
    expect(app.invalidateRender).toHaveBeenCalledOnce();
    expect(await drawn()).toBe("blob:image-2");
    picture = 3;
    boundary.read.mockResolvedValue(changed("# Two"));
    runCommand("document.reload");
    await vi.waitFor(() => expect(app.invalidateRender).toHaveBeenCalledTimes(2));
    expect(app.store.active!.text).toBe("# Two");
    expect(await drawn()).toBe("blob:image-3");
    boundary.readAsset.mockRejectedValue("unreadable");
    boundary.read.mockResolvedValue(changed("# Three"));
    runCommand("document.reload");
    await vi.waitFor(() => expect(said()).toBe("Reloaded notes.md from disk. Could not read chart.png again; the page keeps what it showed."));
    expect(app.store.active!.text).toBe("# Three");
    expect(await drawn()).toBe("blob:image-3");
    vi.unstubAllGlobals();
  });

  it("Save As from the bar keeps the edits in another file", async () => {
    const app = await workspace(bound("notes.md", "# One"));
    app.store.updateText(app.store.active!.id, "# Mine");
    boundary.read.mockResolvedValueOnce(changed(null));
    boundary.changed!([TOKEN]);
    await vi.waitFor(() => expect(visibleBar()).toBeDefined());
    boundary.saveDocumentAs.mockResolvedValueOnce({ outcome: "canceled" });
    visibleBar()!.querySelector<HTMLButtonElement>('[data-conflict-action="save-as"]')!.click();
    expect(boundary.saveDocumentAs).toHaveBeenCalledWith(TOKEN, "notes.md", "# Mine", false);
  });

  it("a moved or deleted file keeps the text and says so", async () => {
    await openReader(bound("notes.md", "# One"));
    boundary.read.mockResolvedValueOnce({ outcome: "missing" });
    boundary.changed!([TOKEN]);
    await vi.waitFor(() => expect(document.getElementById("reader-notice")!.textContent).toContain("notes.md was moved or deleted"));
    expect(shown()).toBe("# One");
  });

  it("a deleted file's text can be saved elsewhere, and is not closed without asking", async () => {
    await openReader(bound("notes.md", "# One"));
    boundary.read.mockResolvedValueOnce({ outcome: "missing" });
    boundary.changed!([TOKEN]);
    await vi.waitFor(() => expect(document.getElementById("reader-notice")!.textContent).toContain("moved or deleted"));
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    document.querySelector<HTMLButtonElement>("#shell-tabs [aria-label^='Close']")!.click();
    expect(confirm.mock.lastCall![0]).toContain("The text may be only here");
    expect(shown()).toBe("# One");
    boundary.saveDocumentAs.mockResolvedValueOnce({ outcome: "canceled" });
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "s", ctrlKey: true, bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(boundary.saveDocumentAs).toHaveBeenCalledWith(TOKEN, "notes.md", "# One", false));
    // The file is back as it was: nothing to ask about any more.
    boundary.read.mockResolvedValueOnce({ outcome: "unchanged" });
    boundary.changed!([TOKEN]);
    await vi.waitFor(() => expect(boundary.read).toHaveBeenCalledTimes(2));
    await new Promise(resolve => setTimeout(resolve));
    confirm.mockClear();
    document.querySelector<HTMLButtonElement>("#shell-tabs [aria-label^='Close']")!.click();
    expect(confirm).not.toHaveBeenCalled();
    confirm.mockRestore();
  });

  it("#255: edits typed after clicking Reload are not replaced by the file's text", async () => {
    const app = await workspace(bound("notes.md", "# One"));
    const doc = app.store.active!;
    app.store.updateText(doc.id, "# Mine");
    boundary.read.mockResolvedValueOnce(changed(null));
    boundary.changed!([TOKEN]);
    await vi.waitFor(() => expect(visibleBar()).toBeDefined());
    let finish!: (result: ReadResult) => void;
    boundary.read.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    visibleBar()!.querySelector<HTMLButtonElement>('[data-conflict-action="reload"]')!.click();
    app.store.updateText(doc.id, "# Mine, typed after the click");
    finish(changed("# Theirs", 1));
    await vi.waitFor(() => expect(document.getElementById("workspace-notice")!.textContent).toContain("edited"));
    expect(app.store.active!.text).toBe("# Mine, typed after the click");
    expect(visibleBar(), "the conflict is still offered").toBeDefined();
  });

  it("#248: a re-read that a Save overtakes does not mark the saved document changed", async () => {
    const app = await workspace(bound("notes.md", "# One"));
    app.store.updateText(app.store.active!.id, "# Saved now");
    let finish!: (result: ReadResult) => void;
    boundary.read.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    boundary.changed!([TOKEN]);
    expect(boundary.read).toHaveBeenCalledWith(TOKEN, false, 0, true);
    boundary.saveDocument.mockResolvedValueOnce({ outcome: "saved", token: TOKEN, generation: 1, name: "notes.md",
      path: "C:\\notes\\notes.md", dir: "C:\\notes", encoding: "utf-8", eol: "lf" });
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "s", ctrlKey: true, bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(option()).toBe("notes.md"));
    boundary.read.mockResolvedValueOnce({ outcome: "unchanged" });
    finish(changed(null, 1)); // read before the save landed: describes the old state
    await vi.waitFor(() => expect(boundary.read).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(boundary.read).toHaveBeenLastCalledWith(TOKEN, true, 1, true));
    await Promise.resolve();
    expect(visibleBar()).toBeUndefined();
  });

  it("#257, #234: a re-read finishing across entering Edit & PDF, and an event during the change, are followed", async () => {
    await openReader(bound("notes.md", "# One"));
    const app = { store: new DocStore(), settings: { viewMode: "split" }, exportState: { busy: false },
      flushRender: vi.fn(async () => {}), captureDocumentPosition: vi.fn(), restoreDocumentPosition: vi.fn(),
      focusEditor: vi.fn(), invalidateRender: vi.fn(), destroy: vi.fn(), updateSettings: vi.fn(), onExportStateChange: vi.fn(() => () => {}),
    onSettingsChange: vi.fn(() => () => {}) };
    boundary.start.mockReturnValueOnce({ app, detachShortcuts: vi.fn() });
    let finish!: (result: ReadResult) => void;
    boundary.read.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    boundary.changed!([TOKEN]); // read starts in the reader
    document.getElementById("reader-workspace")!.click();
    await vi.waitFor(() => expect(app.focusEditor).toHaveBeenCalledOnce());
    boundary.read.mockResolvedValueOnce(changed("# Theirs", 1));
    finish(changed("# Theirs", 1)); // adopted natively, finished after the owner changed
    await vi.waitFor(() => expect(app.store.active!.text).toBe("# Theirs"));
    // A later notification follows into the workspace document too.
    boundary.read.mockResolvedValueOnce(changed("# Again", 2));
    boundary.changed!([TOKEN]);
    await vi.waitFor(() => expect(app.store.active!.text).toBe("# Again"));
  });

  it("#234: after Keep mine and an undo back to the saved text, the clean document follows its file", async () => {
    const app = await workspace(bound("notes.md", "# One"));
    const doc = app.store.active!;
    app.store.updateText(doc.id, "# Mine");
    boundary.read.mockResolvedValueOnce(changed(null));
    boundary.changed!([TOKEN]);
    await vi.waitFor(() => expect(visibleBar()).toBeDefined());
    visibleBar()!.querySelector<HTMLButtonElement>('[data-conflict-action="keep"]')!.click();
    boundary.read.mockResolvedValueOnce(changed("# Theirs", 1));
    app.store.updateText(doc.id, "# One"); // undo back to the saved text
    await vi.waitFor(() => expect(app.store.active!.text).toBe("# Theirs"));
    expect(boundary.read).toHaveBeenLastCalledWith(TOKEN, true, 0, true);
  });

  it("a Reload completes for its document after a switch to another tab (Codex on #332)", async () => {
    await openReader(bound("notes.md", "# One"));
    const second = bound("other.md", "# Other");
    second.documents[0]!.token = "d".repeat(32);
    await openReader(second);
    const app = { store: new DocStore(), settings: { viewMode: "split" }, exportState: { busy: false },
      flushRender: vi.fn(async () => {}), captureDocumentPosition: vi.fn(), restoreDocumentPosition: vi.fn(),
      focusEditor: vi.fn(), invalidateRender: vi.fn(), destroy: vi.fn(), updateSettings: vi.fn(), onExportStateChange: vi.fn(() => () => {}),
    onSettingsChange: vi.fn(() => () => {}) };
    boundary.start.mockReturnValueOnce({ app, detachShortcuts: vi.fn() });
    document.getElementById("reader-workspace")!.click();
    await vi.waitFor(() => expect(app.focusEditor).toHaveBeenCalledOnce());
    const notes = app.store.openDocs.find(doc => doc.name === "notes.md")!;
    const other = app.store.openDocs.find(doc => doc.name === "other.md")!;
    app.store.setActive(notes.id);
    app.store.updateText(notes.id, "# Mine");
    boundary.read.mockResolvedValueOnce(changed(null));
    boundary.changed!([TOKEN]);
    await vi.waitFor(() => expect(visibleBar()).toBeDefined());
    let finish!: (result: ReadResult) => void;
    boundary.read.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    visibleBar()!.querySelector<HTMLButtonElement>('[data-conflict-action="reload"]')!.click();
    app.store.setActive(other.id); // switch tabs while the read runs
    finish(changed("# Theirs", 1));
    await vi.waitFor(() => expect(app.store.openDocs.find(doc => doc.id === notes.id)!.text).toBe("# Theirs"));
    expect(app.store.openDocs.find(doc => doc.id === other.id)!.text).toBe("# Other");
  });

  it("an explicit Reload that cannot read says so", async () => {
    const app = await workspace(bound("notes.md", "# One"));
    app.store.updateText(app.store.active!.id, "# Mine");
    boundary.read.mockResolvedValueOnce(changed(null));
    boundary.changed!([TOKEN]);
    await vi.waitFor(() => expect(visibleBar()).toBeDefined());
    boundary.read.mockResolvedValueOnce({ outcome: "failed", code: "busy" });
    visibleBar()!.querySelector<HTMLButtonElement>('[data-conflict-action="reload"]')!.click();
    await vi.waitFor(() => expect(document.getElementById("workspace-notice")!.textContent).toContain("Could not reload"));
    expect(app.store.active!.text).toBe("# Mine");
  });

  it("ignores tokens no open document holds", async () => {
    await openReader(bound("notes.md", "# One"));
    boundary.changed!(["f".repeat(32)]);
    await Promise.resolve();
    expect(boundary.read).not.toHaveBeenCalled();
  });
});
