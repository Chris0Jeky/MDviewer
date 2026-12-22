/**
 * Document store and the debounced render scheduler.
 *
 * The store holds the in-memory open documents (one active at a time). It is a tiny
 * event emitter — UI subscribes and re-reads. The scheduler coalesces rapid render
 * requests: settings tweaks are the hot path (120ms), content swaps 250ms.
 *
 * Three events, deliberately separate:
 *  - `"beforechange"` — capture the current document's live coordinates before
 *    an identity mutation. Closed coordinates are removed after this capture.
 *  - `"change"` — the document *set* or the active document changed (open, close,
 *    switch). Listeners rebuild document-identity UI (switcher, editor contents).
 *  - `"text"`   — the active document's text was edited in place. Fires once per
 *    keystroke, so only the render pipeline listens; identity UI must not churn.
 */

import { SessionPositions, type DocumentPosition } from "./positions";

export interface Doc {
  id: string;
  name: string;
  text: string;
}

export type RenderReason = "content" | "settings";

/** Store event names. See the module comment for who should listen to which. */
export type DocEvent = "beforechange" | "change" | "text";

let idCounter = 0;
function nextId(): string {
  idCounter += 1;
  return `doc-${idCounter}`;
}

export class DocStore {
  openDocs: Doc[] = [];
  activeId: string | null = null;
  readonly positions = new SessionPositions();
  /** The text each document was opened with; none for typed, pasted and recovered text, `null` when that is a file emptied. */
  private readonly opened = new Map<string, string | null>();
  /** Documents that Undo close brought back, with the id each had before. */
  readonly reopened = new Map<string, string>();
  private listeners: Record<DocEvent, Set<() => void>> = {
    beforechange: new Set(),
    change: new Set(),
    text: new Set(),
  };

  get active(): Doc | null {
    return this.openDocs.find((d) => d.id === this.activeId) ?? null;
  }

  /**
   * `file`: the text of the file it comes from, by default this one; `null` when it is in no file (typed, pasted, recovered).
   * `reopened`: the id it had before it was closed, when Undo close brings it back.
   */
  add(name: string, text: string, position?: DocumentPosition, file?: string | null, reopened?: string): Doc {
    return this.addBatch([{ name, text }], true, position, file, reopened)[0]!;
  }

  /** Append once, selecting only the first document when this import still owns focus. */
  addBatch(docs: readonly Pick<Doc, "name" | "text">[], activate = true, position?: DocumentPosition, file?: string | null, reopened?: string): Doc[] {
    const added = docs.map(({ name, text }) => ({ id: nextId(), name, text }));
    if (added.length === 0) return added;
    this.emit("beforechange");
    this.openDocs.push(...added);
    if (reopened) this.reopened.set(added[0]!.id, reopened);
    for (const doc of added) if (file !== null || !doc.text.trim()) this.opened.set(doc.id, file === undefined ? doc.text : file);
    if (position) this.positions.set(added[0]!.id, position);
    if (activate) this.activeId = added[0]!.id;
    this.emit("change");
    return added;
  }

  /** Whether the document holds text that differs from the file it was opened from. */
  isUnsaved(doc: Readonly<Doc>): boolean {
    const from = this.opened.get(doc.id);
    // Emptying a file is an edit like any other; a new document that is still empty is not.
    return from === undefined ? doc.text.trim().length > 0 : from !== doc.text;
  }

  /** The text of the file the document comes from, to add it again after a close; `null` when it is in no file. */
  fileText(doc: Readonly<Doc>): string | null {
    const from = this.opened.get(doc.id);
    return from === undefined ? (this.isUnsaved(doc) ? null : doc.text) : from;
  }

  setActive(id: string): void {
    if (this.activeId !== id && this.openDocs.some((d) => d.id === id)) {
      this.emit("beforechange");
      this.activeId = id;
      this.emit("change");
    }
  }

  /**
   * Replace an open document's text in place — the editor's write path. Emits "text"
   * (not "change") because the document's identity is untouched: only the render
   * pipeline needs to react, and the editor itself must not be re-seeded mid-keystroke.
   * Returns false when the id is unknown or the text is already identical (no event).
   */
  updateText(id: string, text: string): boolean {
    const doc = this.openDocs.find((d) => d.id === id);
    if (!doc || doc.text === text) return false;
    doc.text = text;
    this.emit("text");
    return true;
  }

  /**
   * Replace a document's text from outside the editor (live reload). Unlike
   * `updateText`, this re-seeds the editor ("change") and then re-renders ("text").
   */
  replaceText(id: string, text: string): boolean {
    const doc = this.openDocs.find((d) => d.id === id);
    if (!doc || doc.text === text) return false;
    doc.text = text;
    this.emit("change");
    if (id === this.activeId) this.emit("text"); // Only the active document renders.
    return true;
  }

  /** Rename after a successful Save As. Emits "change": the document's identity UI follows. */
  rename(id: string, name: string): boolean {
    const doc = this.openDocs.find((d) => d.id === id);
    if (!doc || doc.name === name) return false;
    doc.name = name;
    this.emit("change");
    return true;
  }

  remove(id: string): DocumentPosition | undefined {
    const idx = this.openDocs.findIndex((d) => d.id === id);
    if (idx === -1) return;
    this.emit("beforechange");
    const position = this.positions.take(id);
    this.openDocs.splice(idx, 1);
    this.opened.delete(id);
    if (this.activeId === id) {
      this.activeId = this.openDocs[Math.max(0, idx - 1)]?.id ?? null;
    }
    this.emit("change");
    return position;
  }

  on(ev: DocEvent, cb: () => void): () => void {
    const set = this.listeners[ev];
    set.add(cb);
    return () => set.delete(cb);
  }

  private emit(ev: DocEvent): void {
    for (const cb of this.listeners[ev]) cb();
  }
}

/**
 * Is there work in the store a reload would actually destroy?
 *
 * A reload closes everything open. The web app keeps copies of unsaved text in this browser
 * (`recovery.ts`), but they are a few seconds behind at worst and can be off or refused, so the
 * warning stays. Prompting unconditionally would nag on the one case where the
 * prompt is pure noise: the bundled sample, opened and never touched. So a document
 * counts as protectable only when it has content AND is not byte-identical to the
 * pristine sample — which also means editing the sample re-arms the guard.
 *
 * Pure and store-independent so it is unit-testable without a DOM.
 */
export function hasProtectableWork(docs: readonly Doc[], pristineSample: string): boolean {
  return docs.some((doc) => doc.text.trim().length > 0 && doc.text !== pristineSample);
}

const DEBOUNCE_MS: Record<RenderReason, number> = {
  content: 250,
  settings: 120,
};

export interface RenderScheduler {
  /** Request a render; coalesces with any other request inside the debounce window. */
  schedule(reason: RenderReason): void;
  /**
   * Run any debounced request immediately instead of waiting out its timer, and
   * resolve once the resulting run settles. Resolves immediately when nothing is
   * pending. Callers that must observe the current text on screen — the exports —
   * use this so they cannot ship the previous document's pages.
   */
  flush(): Promise<void>;
  /**
   * Flush pending preparation, then exclusively own the render host until task settles.
   * Later renders (including close/teardown) queue behind the task. Do not call flush()
   * from inside task: it would wait for its own lock.
   */
  withRenderLock<T>(task: () => Promise<T>): Promise<T>;
  /** True while a request is waiting out its debounce. */
  readonly isPending: boolean;
}

/**
 * Returns a debounced, **serialized** render trigger. Calls with the same reason
 * coalesce to the latest; a "content" reason is never starved by rapid "settings"
 * changes — whichever fires last wins, but the shortest applicable debounce is used.
 *
 * Serialization matters as much as the debounce. `run` paginates, and pagination
 * tears down and rewrites one shared host through Paged.js's global handler and page
 * counter. A render that outlives its debounce window — easy once a document is large
 * and the user keeps typing — would otherwise have a second run clear the host and
 * re-register the handler underneath it, interleaving two layouts into the same pages.
 * So each run is chained behind the previous one, and a run that a newer request has
 * already superseded while it waited is dropped rather than executed.
 */
export function createRenderScheduler(
  run: (reason: RenderReason, superseded: () => boolean) => Promise<void>,
): RenderScheduler {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: RenderReason = "settings";
  /** Tail of the run chain; every fire appends to it, so runs never overlap. */
  let chain: Promise<void> = Promise.resolve();
  /** Identifies the most recently queued run, so older queued runs can bow out. */
  // Each exclusive export seals a coalescing batch. Requests after the fence must
  // not cancel the final preparation render queued before it.
  let batch = { queued: 0 };

  function fire(): Promise<void> {
    const reasonToRun = pending;
    pending = "settings";
    const group = batch;
    const id = ++group.queued;
    const thisRun = chain.then(async () => {
      // A newer request was queued while this one waited for the lock — its render
      // subsumes this one, so running it would only paginate the same text twice.
      if (id !== group.queued) return;
      // Runs never overlap, so a render cannot learn of a newer request from its own token:
      // it is superseded once a newer run is queued or waiting out its debounce in this
      // batch (#242). A request after an export's fence is a new batch, so it never
      // cancels the preparation render the export waits for.
      await run(reasonToRun, () => id !== group.queued || (timer !== undefined && batch === group));
    });
    // The chain must stay resolvable: if one run rejects, the renders queued behind it
    // still have to happen. The rejection is not swallowed — it is handed to whoever
    // called this run (see below), and `run` itself reports render failures.
    chain = thisRun.catch(() => undefined);
    return thisRun;
  }

  /** Surface an escaped rejection to the global handler rather than dropping it. */
  function report(err: unknown): void {
    queueMicrotask(() => {
      throw err;
    });
  }

  return {
    schedule(reason: RenderReason): void {
      // "content" dominates: a queued content render must not be downgraded.
      if (reason === "content" || pending === "content") pending = "content";
      else pending = reason;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined;
        fire().catch(report);
      }, DEBOUNCE_MS[reason]);
    },
    async flush(): Promise<void> {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
        await fire();
        return;
      }
      // Nothing debounced, but a run may still be in flight — await the chain so the
      // host is settled either way.
      await chain;
    },
    withRenderLock<T>(task: () => Promise<T>): Promise<T> {
      let prepared = chain;
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
        prepared = fire();
      }
      batch = { queued: 0 };
      const locked = prepared.then(task);
      // Recovery is internal; the returned promise still reports the task failure.
      chain = locked.then(() => undefined, () => undefined);
      return locked;
    },
    get isPending(): boolean {
      return timer !== undefined;
    },
  };
}
