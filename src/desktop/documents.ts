/**
 * The one ownership map for open desktop documents across Read, Edit and PDF.
 *
 * Reading mode owns its documents through `reader` (a bounded ReaderSession).
 * While the PDF workspace is mounted its `DocStore` owns the text, and
 * `baselines` maps each DocStore id to the logical document it came from: its
 * stable key, native binding and the clean source it was opened or saved with.
 * Every transition between the two goes through this module, so there is no
 * basename lookup and no second owner (docs/design/FILE_LIFECYCLE.md).
 */
import type { App } from "../app/App";
import type { Doc } from "../app/state";
import type { OpenBatch, ReadResult, SaveResult } from "./native";
import { ReaderSession, nextDocumentKey, type ReaderDocument } from "./session";

export type FileEncoding = "utf-8" | "utf-8-bom" | "utf-16le" | "utf-16be";
export type LineEnding = "lf" | "crlf" | "cr" | "mixed" | "none";
/** `changed` and `missing` are reported by the file watcher (slice S1c). */
export type DiskState = "synced" | "changed" | "missing";

/** Display-only file facts for a document the host opened. The webview never supplies a path. */
export interface Binding {
  token: string;
  path: string;
  dir: string;
  encoding: FileEncoding;
  eol: LineEnding;
  disk: DiskState;
  /** The native binding generation this document last saw; fences stale saves. */
  generation: number;
}

/** The active document as captured when Save is invoked. */
export interface SaveTarget {
  owner: "reader" | "workspace";
  id: string;
  /** Stable logical-document identity, carried across Read, Edit and PDF (session.ts). */
  key: string;
  name: string;
  text: string;
  dirty: boolean;
  binding?: Binding;
}

/** How a native save completion was applied. */
export type SaveCompletion = "saved" | "saved-newer-edits" | "stale";

/** The clean source a workspace document is compared with, plus its identity. */
export interface WorkspaceBaseline {
  name: string;
  text: string;
  dirty: boolean;
  key?: string;
  binding?: Binding;
}

export interface DocumentListing {
  docs: Array<{ id: string; name: string; text: string; dirty: boolean; key?: string }>;
  active: { id: string; name: string } | null | undefined;
}

type IncomingDocument = OpenBatch["documents"][number];

export function bindingOf(doc: IncomingDocument): Binding | undefined {
  if (!doc.token || !doc.path) return undefined;
  return {
    token: doc.token, path: doc.path, dir: doc.dir ?? "",
    encoding: doc.encoding ?? "utf-8", eol: doc.eol ?? "lf", disk: "synced", generation: 0,
  };
}

export class DesktopDocuments {
  reader = new ReaderSession();
  baselines = new Map<string, WorkspaceBaseline>();
  /**
   * Keys minted for workspace documents that arrived without a baseline (Undo Close in the
   * workspace), so crash recovery and the reader snapshot still see one logical document.
   */
  private readonly workspaceKeys = new Map<string, string>();
  workspace: App | null = null;
  /** Called with a closed document's token so the host can revoke it. */
  onRelease: (token: string) => void = () => {};
  /** Called with the token of an open document whose file was opened again: its text may be behind the disk. */
  onReopen: (token: string) => void = () => {};
  /** The document a pending Save As is about to give another file: opening its old file must not show it. */
  leaving: string | null = null;

  /** The active document, captured for Save. */
  saveTarget(): SaveTarget | null {
    const app = this.workspace;
    if (app) {
      const doc = app.store.active;
      if (!doc) return null;
      const baseline = this.baselines.get(doc.id);
      const binding = baseline?.binding;
      return { owner: "workspace", id: doc.id, key: this.workspaceKey(doc.id), name: doc.name, text: doc.text, dirty: this.workspaceDirty(doc), ...(binding ? { binding } : {}) };
    }
    const doc = this.reader.active;
    if (!doc) return null;
    return { owner: "reader", id: doc.id, key: doc.key, name: doc.name, text: doc.text, dirty: doc.dirty, ...(doc.binding ? { binding: doc.binding } : {}) };
  }

  /**
   * Apply a successful native save of `captured` to the document that requested
   * it (FILE_LIFECYCLE completion table). A document that closed or moved to the
   * other mode meanwhile is stale: nothing changes and no binding is revived.
   */
  completeSave(target: SaveTarget, captured: string, result: Extract<SaveResult, { outcome: "saved" }>): SaveCompletion {
    const binding: Binding | undefined = result.token ? {
      token: result.token, path: result.path, dir: result.dir, encoding: result.encoding, eol: result.eol,
      disk: "synced", generation: result.generation,
    } : undefined;
    const app = this.workspace;
    if (target.owner === "workspace") {
      const doc = app?.store.openDocs.find(open => open.id === target.id);
      // A still-open document without a baseline (Undo Close, typed into an empty
      // workspace) adopts the saved file like any other.
      if (!app || !doc) return this.discard(result.token);
      this.baselines.set(doc.id, {
        name: result.name, text: captured, dirty: false, key: this.workspaceKey(doc.id), ...(binding ? { binding } : {}),
      });
      app.store.rename(doc.id, result.name);
      return doc.text === captured ? "saved" : "saved-newer-edits";
    }
    const doc = app ? undefined : this.reader.documents.find(open => open.id === target.id);
    if (!doc) return this.discard(result.token);
    doc.name = result.name;
    doc.dirty = doc.text !== captured;
    if (binding) doc.binding = binding; else delete doc.binding;
    return doc.dirty ? "saved-newer-edits" : "saved";
  }

  /** A completion nobody can adopt: release any capability the host just created. */
  private discard(token: string | null): SaveCompletion {
    if (token) this.onRelease(token);
    return "stale";
  }

  /** Tokens of every open bound document, in display order (for session restore). */
  boundTokens(): string[] {
    const app = this.workspace;
    const tokens = app
      ? app.store.openDocs.map(doc => this.baselines.get(doc.id)?.binding?.token)
      : this.reader.documents.map(doc => doc.binding?.token);
    return tokens.filter((token): token is string => !!token);
  }

  /** The open document bound to `token`, in whichever mode owns it now. */
  byToken(token: string): SaveTarget | null {
    const app = this.workspace;
    if (app) {
      for (const doc of app.store.openDocs) {
        const baseline = this.baselines.get(doc.id);
        if (baseline?.binding?.token === token) {
          return { owner: "workspace", id: doc.id, key: this.workspaceKey(doc.id), name: doc.name, text: doc.text, dirty: this.workspaceDirty(doc), binding: baseline.binding };
        }
      }
      return null;
    }
    const doc = this.reader.documents.find(open => open.binding?.token === token);
    return doc ? { owner: "reader", id: doc.id, key: doc.key, name: doc.name, text: doc.text, dirty: doc.dirty, ...(doc.binding ? { binding: doc.binding } : {}) } : null;
  }

  /** The open document with this stable logical key, in whichever mode owns it now. */
  byKey(key: string): SaveTarget | null {
    if (!key) return null;
    const app = this.workspace;
    if (app) {
      const doc = app.store.openDocs.find(open => this.workspaceKey(open.id) === key);
      if (!doc) return null;
      const baseline = this.baselines.get(doc.id);
      return { owner: "workspace", id: doc.id, key, name: doc.name, text: doc.text, dirty: this.workspaceDirty(doc), ...(baseline?.binding ? { binding: baseline.binding } : {}) };
    }
    const doc = this.reader.documents.find(open => open.key === key);
    return doc ? { owner: "reader", id: doc.id, key: doc.key, name: doc.name, text: doc.text, dirty: doc.dirty, ...(doc.binding ? { binding: doc.binding } : {}) } : null;
  }

  /** Record what the watcher found on disk for `token` (shown by the shell). */
  markDisk(token: string, disk: DiskState): void {
    const target = this.byToken(token);
    if (target?.binding) target.binding.disk = disk;
  }

  /**
   * Install text the host re-read and adopted: the open text and its saved
   * baseline both become the file's new content. Callers only do this for a
   * clean document or after an explicit Reload.
   */
  applyReload(target: SaveTarget, result: Extract<ReadResult, { outcome: "changed" }> & { text: string }): boolean {
    // Never let an older re-read (overtaken by a newer one) install older text.
    const current = target.owner === "workspace" ? this.baselines.get(target.id)?.binding : this.reader.documents.find(open => open.id === target.id)?.binding;
    if (current && result.generation < current.generation) return false;
    const update = (binding: Binding): void => {
      Object.assign(binding, { generation: result.generation, encoding: result.encoding, eol: result.eol, disk: "synced" });
    };
    const app = this.workspace;
    if (target.owner === "workspace") {
      const baseline = this.baselines.get(target.id);
      if (!app || !baseline?.binding || !app.store.openDocs.some(doc => doc.id === target.id)) return false;
      update(baseline.binding);
      this.baselines.set(target.id, { ...baseline, text: result.text, dirty: false });
      // Re-seed the editor too: updateText would leave the textarea on the old text.
      app.store.replaceText(target.id, result.text);
      return true;
    }
    const doc = app ? undefined : this.reader.documents.find(open => open.id === target.id);
    if (!doc?.binding) return false;
    update(doc.binding);
    doc.text = result.text;
    doc.dirty = false;
    return true;
  }

  /**
   * Apply the appended tail of an append-only file (`.log`, `.jsonl`, `.ndjson`). The host
   * already checked the prefix digest and moved the binding; the open text and baseline grow by
   * `appended`. Callers only do this for a clean document; a dirty one keeps its edits.
   */
  applyAppend(target: SaveTarget, result: Extract<ReadResult, { outcome: "appended" }>): boolean {
    const current = target.owner === "workspace" ? this.baselines.get(target.id)?.binding : this.reader.documents.find(open => open.id === target.id)?.binding;
    if (current && result.generation <= current.generation) return false;
    const update = (binding: Binding): void => {
      Object.assign(binding, { generation: result.generation, encoding: result.encoding, eol: result.eol, disk: "synced" });
    };
    const app = this.workspace;
    if (target.owner === "workspace") {
      const baseline = this.baselines.get(target.id);
      if (!app || !baseline?.binding || !app.store.openDocs.some(doc => doc.id === target.id)) return false;
      const text = baseline.text + result.appended;
      update(baseline.binding);
      this.baselines.set(target.id, { ...baseline, text, dirty: false });
      // Re-seed the editor too: updateText would leave the textarea on the old text.
      app.store.replaceText(target.id, text);
      return true;
    }
    const doc = app ? undefined : this.reader.documents.find(open => open.id === target.id);
    if (!doc?.binding) return false;
    update(doc.binding);
    doc.text += result.appended;
    doc.dirty = false;
    return true;
  }

  /** Close a reader document and release its native capability. */
  closeReaderDocument(id: string): void {
    const token = this.reader.documents.find(doc => doc.id === id)?.binding?.token;
    this.reader.close(id);
    if (token) this.onRelease(token);
  }

  /** The stable key of a workspace document: its baseline's, or one minted once for it. */
  private workspaceKey(id: string): string {
    const known = this.baselines.get(id)?.key;
    if (known) return known;
    let minted = this.workspaceKeys.get(id);
    if (!minted) {
      minted = nextDocumentKey();
      this.workspaceKeys.set(id, minted);
    }
    return minted;
  }

  /** True when a workspace document has no clean baseline or differs from it. */
  workspaceDirty(doc: Doc): boolean {
    const original = this.baselines.get(doc.id);
    return !original || original.dirty || original.text !== doc.text || original.name !== doc.name;
  }

  list(): DocumentListing {
    const app = this.workspace;
    if (!app) return { docs: this.reader.documents, active: this.reader.active };
    return {
      docs: app.store.openDocs.map(doc => ({ ...doc, dirty: this.workspaceDirty(doc), key: this.workspaceKey(doc.id) })),
      active: app.store.active,
    };
  }

  hasUnsavedWork(): boolean {
    const app = this.workspace;
    if (this.hasLostFile()) return true;
    if (!app) return this.reader.documents.some(doc => doc.dirty);
    return app.store.openDocs.some(doc => this.workspaceDirty(doc));
  }

  /** The file of an open document was moved or deleted: its text is only here, though nobody edited it. */
  hasLostFile(): boolean {
    const app = this.workspace;
    return app ? app.store.openDocs.some(doc => this.baselines.get(doc.id)?.binding?.disk === "missing")
      : this.reader.documents.some(doc => doc.binding?.disk === "missing");
  }

  /** A bounded copy of the workspace set, for admission checks against current edited bytes. */
  private boundedWorkspace(app: App): ReaderSession {
    const bounded = new ReaderSession();
    // Seed the gate without dropping existing edits that have grown since opening.
    bounded.documents.push(...app.store.openDocs.map(doc => ({ ...doc, key: "", dirty: false })));
    return bounded;
  }

  /** Would these documents fit the workspace's bounds? Returns the admission errors. */
  admitToWorkspace(docs: readonly Pick<Doc, "name" | "text">[]): string[] {
    if (!this.workspace) return [];
    return this.boundedWorkspace(this.workspace).append(docs);
  }

  /**
   * The open document bound to exactly this file; the active one if several are (Save As over an open file).
   * A host that reports a folder names a file by its path; the browser host, whose file carries a name
   * alone, says `bound` when the handle is the same entry as an open document's (a file without one has no identity).
   */
  private openAt(file: IncomingDocument): { id: string; token: string } | null {
    const named = !!file.path && !!file.dir;
    if (!named && !file.bound) return null;
    const app = this.workspace;
    const open = app
      ? app.store.openDocs.map(doc => ({ id: doc.id, binding: this.baselines.get(doc.id)?.binding }))
      : this.reader.documents;
    const activeId = app ? app.store.activeId : this.reader.activeId;
    const same = open.filter(doc => doc.binding && doc.binding.token !== this.leaving
      && (doc.binding.token === file.bound || (named && doc.binding.path === file.path)));
    const found = same.find(doc => doc.id === activeId) ?? same[0];
    return found?.binding ? { id: found.id, token: found.binding.token } : null;
  }

  /**
   * Add an opened batch to whichever mode owns documents now; returns admission errors. A file that is
   * already open keeps its one tab, with any unsaved text: that tab is shown, no second one is added.
   * `active` is the token of the one to show in place of the first.
   */
  addBatch(batch: OpenBatch["documents"], owns: boolean, active?: string | null): string[] {
    const first = batch[0];
    const documents: OpenBatch["documents"] = [];
    const reopened = new Set<string>();
    for (const doc of batch) {
      const open = this.openAt(doc);
      const twin = doc.dir ? documents.find(other => other.path === doc.path) : documents.find(other => !!doc.bound && other.token === doc.bound);
      const token = open?.token ?? twin?.token;
      if (!token) { documents.push(doc); continue; }
      if (open) reopened.add(open.token);
      if (doc.token && doc.token !== token) this.onRelease(doc.token);
    }
    const errors = this.appendBatch(documents, owns);
    const shown = (owns && active && this.byToken(active)) || (owns && first ? this.openAt(first) : null);
    if (shown) {
      if (this.workspace) this.workspace.store.setActive(shown.id);
      else this.reader.activeId = shown.id;
    }
    for (const token of reopened) this.onReopen(token);
    return errors;
  }

  private appendBatch(documents: OpenBatch["documents"], owns: boolean): string[] {
    const incoming = documents.map(doc => ({ name: doc.name, text: doc.text, binding: bindingOf(doc) }));
    const app = this.workspace;
    const target = app ? this.boundedWorkspace(app) : this.reader;
    const count = target.documents.length;
    const errors = target.append(incoming, owns);
    const accepted = target.documents.slice(count);
    // The host registered every opened file; release the ones admission refused.
    const admitted = new Set(accepted.map(doc => doc.binding?.token));
    for (const doc of incoming) {
      if (doc.binding && !admitted.has(doc.binding.token)) this.onRelease(doc.binding.token);
    }
    if (!app) return errors;
    const added = app.store.addBatch(accepted, owns || app.store.activeId === null);
    for (const [index, doc] of added.entries()) {
      const { key, binding } = accepted[index]!;
      this.baselines.set(doc.id, { ...doc, key, binding, dirty: false });
    }
    return errors;
  }

  /** A new, unbound workspace document with an explicit clean baseline. */
  addNewToWorkspace(app: App, doc: Pick<Doc, "name" | "text">): Doc {
    const added = app.store.add(doc.name, doc.text);
    this.baselines.set(added.id, { ...doc, key: nextDocumentKey(), dirty: false });
    return added;
  }

  /** Move the reader's documents, positions and selection into a freshly mounted workspace. */
  adoptReaderInto(app: App): void {
    const session = this.reader;
    const selected = session.documents.findIndex(doc => doc.id === session.activeId);
    const added = app.store.addBatch(session.documents);
    for (const [index, doc] of added.entries()) {
      const position = session.positions.get(session.documents[index]!.id);
      if (position) app.store.positions.set(doc.id, position);
    }
    // addBatch initially activates the first document. Restore it before changing
    // selection so beforechange cannot replace its transferred coordinates with 0.
    app.restoreDocumentPosition();
    this.baselines = new Map(added.map((doc, index) => [doc.id, session.documents[index]!]));
    if (added[selected]) app.store.setActive(added[selected]!.id);
    this.workspace = app;
  }

  /** The App, selection and baselines now own every transferred source; release the reader's copy. */
  releaseReader(): void {
    this.reader.documents.length = 0;
    this.reader.activeId = null;
    this.reader.positions.clear();
  }

  /**
   * Drop baselines for documents the workspace closed. `release` is false while
   * a mode transition empties the store: those documents move, they are not closed.
   */
  pruneBaselines(release = true): void {
    const app = this.workspace;
    if (!app) return;
    const openIds = new Set(app.store.openDocs.map(doc => doc.id));
    for (const [id, baseline] of this.baselines) {
      if (openIds.has(id)) continue;
      this.baselines.delete(id);
      this.workspaceKeys.delete(id);
      // Undo Close restores an unbound document; it cannot revive this capability.
      if (release && baseline.binding) this.onRelease(baseline.binding.token);
    }
  }

  /** Build the reader session that would own the workspace's documents; throws on admission failure. */
  readerSnapshot(app: App): ReaderSession {
    const next = new ReaderSession();
    const errors = next.append(app.store.openDocs.map(doc => {
      const baseline = this.baselines.get(doc.id);
      return { name: doc.name, text: doc.text, dirty: this.workspaceDirty(doc), key: this.workspaceKey(doc.id), binding: baseline?.binding };
    }));
    if (errors.length) throw new Error(errors.join(" "));
    for (const [index, doc] of app.store.openDocs.entries()) {
      const position = app.store.positions.get(doc.id);
      if (position) next.positions.set(next.documents[index]!.id, position);
    }
    const index = app.store.openDocs.findIndex(doc => doc.id === app.store.activeId);
    next.activeId = next.documents[index]?.id ?? next.activeId;
    return next;
  }

  /** The workspace was torn down: the snapshot becomes the only owner. */
  returnToReader(next: ReaderSession): void {
    this.baselines.clear();
    this.workspaceKeys.clear();
    this.workspace = null;
    this.reader = next;
  }
}

export type { ReaderDocument };
