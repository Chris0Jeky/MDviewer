import { afterEach, describe, expect, it, vi } from "vitest";
import { DocStore } from "../src/app/state";
import type { App } from "../src/app/App";
import { commandForEvent, installShortcuts, listCommands, registerCommand, runCommand } from "../src/desktop/commands";
import { DesktopDocuments, bindingOf } from "../src/desktop/documents";
import { listPanels, registerPanel } from "../src/desktop/panels";

const cleanups: Array<() => void> = [];
afterEach(() => cleanups.splice(0).forEach(cleanup => cleanup()));

function key(key: string, init: KeyboardEventInit = {}): KeyboardEvent {
  return new KeyboardEvent("keydown", { key, ctrlKey: true, bubbles: true, cancelable: true, ...init });
}

describe("command registry", () => {
  it("matches exact modifiers, claims repeated or disabled shortcuts and unregisters", () => {
    const run = vi.fn();
    let enabled = true;
    cleanups.push(registerCommand({ id: "t.save", title: "Save", keys: ["Mod+S"], enabled: () => enabled, run }));
    cleanups.push(registerCommand({ id: "t.saveAs", title: "Save As", keys: ["Mod+Shift+S"], run: vi.fn() }));
    expect(commandForEvent(key("s"))?.id).toBe("t.save");
    expect(commandForEvent(key("S", { shiftKey: true }))?.id).toBe("t.saveAs");
    expect(commandForEvent(key("s", { ctrlKey: false }))).toBeUndefined();
    expect(commandForEvent(key("s", { metaKey: true })), "Ctrl and Cmd together is not Mod").toBeUndefined();
    expect(commandForEvent(key("s", { altKey: true }))).toBeUndefined();

    let active = true;
    cleanups.push(installShortcuts(window, () => active));
    const plain = key("s"); window.dispatchEvent(plain);
    expect(run).toHaveBeenCalledOnce(); expect(plain.defaultPrevented).toBe(true);
    const repeated = key("s", { repeat: true }); window.dispatchEvent(repeated);
    enabled = false; const disabled = key("s"); window.dispatchEvent(disabled);
    expect(run).toHaveBeenCalledOnce();
    expect([repeated.defaultPrevented, disabled.defaultPrevented]).toEqual([true, true]);
    active = false; const inactive = key("s"); window.dispatchEvent(inactive);
    expect(inactive.defaultPrevented).toBe(false);
    expect(runCommand("t.save")).toBe(false);
    enabled = true; expect(runCommand("t.save")).toBe(true);
    expect(() => registerCommand({ id: "t.save", title: "dup", run: vi.fn() })).toThrow(/already registered/);
    cleanups.splice(0).forEach(cleanup => cleanup());
    expect(listCommands().map(command => command.id)).not.toContain("t.save");
  });

  it("registers and removes panels", () => {
    const remove = registerPanel({ id: "t.library", title: "Library", mount: () => () => {} });
    expect(listPanels().map(panel => panel.id)).toContain("t.library");
    remove();
    expect(listPanels().map(panel => panel.id)).not.toContain("t.library");
  });
});

describe("desktop document ownership", () => {
  it("carries a stable key and binding from an open through the workspace and back", () => {
    const docs = new DesktopDocuments();
    const opened = { name: "a.md", text: "# A", bytes: 3, token: "f".repeat(32), path: "C:\\notes\\a.md", dir: "C:\\notes", encoding: "utf-8-bom" as const, eol: "crlf" as const };
    expect(docs.addBatch([opened, { name: "b.md", text: "# B", bytes: 3 }], true)).toEqual([]);
    const [a, b] = docs.reader.documents;
    expect(a!.binding).toEqual({ ...bindingOf(opened), disk: "synced" });
    expect(b!.binding).toBeUndefined();
    expect(a!.key).not.toBe(b!.key);

    const store = new DocStore();
    const app = { store, restoreDocumentPosition: vi.fn() } as unknown as App;
    docs.adoptReaderInto(app);
    docs.releaseReader();
    const [wa] = store.openDocs;
    expect(docs.baselines.get(wa!.id)).toMatchObject({ key: a!.key, binding: a!.binding, dirty: false });
    store.updateText(wa!.id, "# A edited");
    expect(docs.list().docs.map(doc => [doc.key, doc.dirty])).toEqual([[a!.key, true], [b!.key, false]]);

    const next = docs.readerSnapshot(app);
    docs.returnToReader(next);
    expect(docs.workspace).toBeNull();
    expect(docs.baselines.size).toBe(0);
    expect(docs.reader.documents.map(doc => [doc.key, doc.dirty, doc.binding?.token])).toEqual([
      [a!.key, true, opened.token], [b!.key, false, undefined],
    ]);
  });

  it("resolves by stable key after mode ids are reused, never by a stale mode-local id", () => {
    const docs = new DesktopDocuments();
    const a = { name: "a.md", text: "# A", bytes: 3, token: "1".repeat(32), path: "C:\\n\\a.md", dir: "C:\\n", encoding: "utf-8" as const, eol: "lf" as const };
    const b = { name: "b.md", text: "# B", bytes: 3, token: "2".repeat(32), path: "C:\\n\\b.md", dir: "C:\\n", encoding: "utf-8" as const, eol: "lf" as const };
    expect(docs.addBatch([a, b], true)).toEqual([]);
    const readerB = docs.reader.documents[1]!;
    expect(readerB.id).toBe("reader-2");
    const bKey = readerB.key;
    expect(docs.saveTarget()?.key).toBe(docs.reader.documents[0]!.key);
    const store = new DocStore();
    const app = { store, restoreDocumentPosition: vi.fn() } as unknown as App;
    docs.adoptReaderInto(app);
    docs.releaseReader();
    expect(docs.byKey(bKey)).toMatchObject({ owner: "workspace", name: "b.md", key: bKey, binding: { token: b.token } });
    expect(docs.addBatch([{ name: "c.md", text: "# C", bytes: 3 }], true)).toEqual([]);
    store.remove(store.openDocs.find(doc => doc.name === "a.md")!.id);
    docs.returnToReader(docs.readerSnapshot(app));
    // Fresh reader ids: the old id "reader-2" now names c.md, while the key still names b.md.
    expect(docs.reader.documents.map(doc => [doc.id, doc.name])).toEqual([["reader-1", "b.md"], ["reader-2", "c.md"]]);
    expect(docs.byKey(bKey)).toMatchObject({ owner: "reader", id: "reader-1", name: "b.md", key: bKey, binding: { token: b.token } });
    expect(docs.byKey("missing-key")).toBeNull();
    expect(docs.byKey("")).toBeNull();
    expect(docs.byToken(b.token)?.key).toBe(bKey);
  });

  it("gives a workspace document that arrived without a baseline (Undo Close) one stable key", () => {
    const docs = new DesktopDocuments();
    const store = new DocStore();
    const app = { store, restoreDocumentPosition: vi.fn() } as unknown as App;
    docs.adoptReaderInto(app);
    docs.releaseReader();
    // DocumentRecovery.restore() adds straight to the store, with no DesktopDocuments baseline.
    const restored = store.add("undone.md", "unsaved text");
    const [listed] = docs.list().docs;
    expect(listed).toMatchObject({ name: "undone.md", dirty: true });
    expect(listed!.key).toMatch(/^k\d+$/);
    expect(docs.list().docs[0]!.key).toBe(listed!.key);
    expect(docs.byKey(listed!.key!)).toMatchObject({ owner: "workspace", id: restored.id });
    store.updateText(restored.id, "more unsaved text");
    expect(docs.list().docs[0]!.key).toBe(listed!.key);
    // The same logical document goes back to the reader under the same key.
    docs.returnToReader(docs.readerSnapshot(app));
    expect(docs.reader.documents.map(doc => [doc.key, doc.dirty])).toEqual([[listed!.key, true]]);
  });

  it("shows the tab of a file that is already open instead of adding a second one", () => {
    const file = (name: string, token: string, text = `# ${name}`) => ({
      name, text, bytes: text.length, token: token.repeat(32), path: `C:\\n\\${name}`, dir: "C:\\n", encoding: "utf-8" as const, eol: "lf" as const,
    });
    const docs = new DesktopDocuments();
    const released: string[] = [];
    const reopened: string[] = [];
    docs.onRelease = token => released.push(token[0]!);
    docs.onReopen = token => reopened.push(token[0]!);
    expect(docs.addBatch([file("a.md", "1"), file("b.md", "2")], true)).toEqual([]);
    docs.reader.documents[1]!.text = "unsaved";
    docs.reader.documents[1]!.dirty = true;

    expect(docs.addBatch([file("b.md", "3")], true)).toEqual([]);
    expect(docs.reader.documents.map(doc => doc.name)).toEqual(["a.md", "b.md"]);
    expect(docs.reader.active).toMatchObject({ name: "b.md", text: "unsaved", dirty: true, binding: { token: "2".repeat(32) } });
    expect([released, reopened]).toEqual([["3"], ["2"]]);

    // A late batch adds what is new and leaves the reader's tab alone; twice in one batch is once.
    expect(docs.addBatch([file("a.md", "4"), file("c.md", "5"), file("c.md", "6")], false)).toEqual([]);
    expect(docs.reader.documents.map(doc => doc.name)).toEqual(["a.md", "b.md", "c.md"]);
    expect(docs.reader.active!.name).toBe("b.md");
    expect(released).toEqual(["3", "4", "6"]);

    // With no room for a binding the host sends no token; the open tab still shows.
    expect(docs.addBatch([{ ...file("a.md", "7"), token: null }], true)).toEqual([]);
    expect(docs.reader.active!.name).toBe("a.md");

    // While Save As is moving a.md to another file, opening a.md is a new tab: the old one will not be a.md.
    docs.leaving = "1".repeat(32);
    expect(docs.addBatch([file("a.md", "x")], true)).toEqual([]);
    expect(docs.reader.documents.map(doc => doc.name)).toEqual(["a.md", "b.md", "c.md", "a.md"]);
    expect(docs.reader.active!.binding!.token).toBe("x".repeat(32));
    docs.leaving = null;
    docs.closeReaderDocument(docs.reader.activeId!);

    // The same in the workspace.
    const store = new DocStore();
    const app = { store, restoreDocumentPosition: vi.fn() } as unknown as App;
    docs.adoptReaderInto(app);
    docs.releaseReader();
    expect(docs.addBatch([file("c.md", "8")], true)).toEqual([]);
    expect(store.openDocs).toHaveLength(3);
    expect(store.active!.name).toBe("c.md");

    // A browser file has no folder: the same name can be another file.
    const web = { ...file("a.md", "9"), path: "a.md", dir: "" };
    expect(docs.addBatch([web, { ...web, token: "0".repeat(32) }], true)).toEqual([]);
    expect(store.openDocs).toHaveLength(5);
  });

  it("shows the tab a browser file is already bound to, by the token the host names, never by its name", () => {
    const file = (name: string, token: string, bound?: string, text = `# ${name}`) => ({
      name, text, bytes: text.length, token: token.repeat(32), path: name, dir: "", encoding: "utf-8" as const, eol: "lf" as const,
      ...(bound ? { bound: bound.repeat(32) } : {}),
    });
    const docs = new DesktopDocuments();
    const released: string[] = [];
    const reopened: string[] = [];
    docs.onRelease = token => released.push(token[0]!);
    docs.onReopen = token => reopened.push(token[0]!);
    expect(docs.addBatch([file("a.md", "1"), file("b.md", "2")], true)).toEqual([]);
    docs.reader.documents[1]!.text = "unsaved";
    docs.reader.documents[1]!.dirty = true;

    // The host says this handle is the one bound to token 2: its tab shows, unsaved text kept, extra binding released.
    expect(docs.addBatch([file("b.md", "3", "2")], true)).toEqual([]);
    expect(docs.reader.documents.map(doc => doc.name)).toEqual(["a.md", "b.md"]);
    expect(docs.reader.active).toMatchObject({ name: "b.md", text: "unsaved", dirty: true, binding: { token: "2".repeat(32) } });
    expect([released, reopened]).toEqual([["3"], ["2"]]);

    // The same name with no word from the host (a plain input, another file) is a new tab; so is a token nothing is bound to.
    expect(docs.addBatch([file("a.md", "4"), file("a.md", "5", "9")], false)).toEqual([]);
    expect(docs.reader.documents.map(doc => doc.name)).toEqual(["a.md", "b.md", "a.md", "a.md"]);

    // One batch naming a file twice is one tab.
    expect(docs.addBatch([file("c.md", "6"), file("c.md", "7", "6")], false)).toEqual([]);
    expect(docs.reader.documents.map(doc => doc.name)).toEqual(["a.md", "b.md", "a.md", "a.md", "c.md"]);
    expect(released).toEqual(["3", "7"]);

    // While Save As is moving the tab, its old file opens in a tab of its own.
    docs.leaving = "2".repeat(32);
    expect(docs.addBatch([file("b.md", "8", "2")], true)).toEqual([]);
    expect(docs.reader.documents.map(doc => doc.name)).toEqual(["a.md", "b.md", "a.md", "a.md", "c.md", "b.md"]);
    docs.leaving = null;

    // The same in the workspace.
    const store = new DocStore();
    const app = { store, restoreDocumentPosition: vi.fn() } as unknown as App;
    docs.adoptReaderInto(app);
    docs.releaseReader();
    expect(docs.addBatch([file("c.md", "a", "6")], true)).toEqual([]);
    expect(store.openDocs).toHaveLength(6);
    expect(store.active!.name).toBe("c.md");
  });

  it("ignores host fields without a token", () => {
    expect(bindingOf({ name: "a.md", text: "", bytes: 0, token: null, path: "C:\\a.md" })).toBeUndefined();
  });

  it("rejects an equal-generation append replay without double-appending", () => {
    const token = "e".repeat(32);
    const opened = { name: "busy.log", text: "one\n", bytes: 4, token, path: "C:\\logs\\busy.log", dir: "C:\\logs", encoding: "utf-8" as const, eol: "lf" as const };
    const replay = { outcome: "appended" as const, appended: "two\n", generation: 1, encoding: "utf-8" as const, eol: "lf" as const, size: 8 };

    const reader = new DesktopDocuments();
    expect(reader.addBatch([opened], true)).toEqual([]);
    const readerTarget = reader.byToken(token)!;
    expect(reader.applyAppend(readerTarget, replay)).toBe(true);
    expect(reader.applyAppend(readerTarget, replay)).toBe(false);
    expect(reader.reader.documents[0]!.text).toBe("one\ntwo\n");
    expect(reader.reader.documents[0]!.binding!.generation).toBe(1);

    const docs = new DesktopDocuments();
    expect(docs.addBatch([opened], true)).toEqual([]);
    const store = new DocStore();
    const app = { store, restoreDocumentPosition: vi.fn() } as unknown as App;
    docs.adoptReaderInto(app);
    docs.releaseReader();
    const [doc] = store.openDocs;
    const workspaceTarget = docs.byToken(token)!;
    expect(docs.applyAppend(workspaceTarget, replay)).toBe(true);
    expect(store.openDocs[0]!.text).toBe("one\ntwo\n");
    expect(docs.baselines.get(doc!.id)!.text).toBe("one\ntwo\n");
    expect(docs.applyAppend(workspaceTarget, replay)).toBe(false);
    expect(store.openDocs[0]!.text).toBe("one\ntwo\n");
    expect(docs.baselines.get(doc!.id)!.text).toBe("one\ntwo\n");
    expect(docs.baselines.get(doc!.id)!.binding!.generation).toBe(1);
  });
});
