import type { Page } from "@playwright/test";

/**
 * One in-memory Windows host for the desktop e2e suite (web parity W0). It answers at the Tauri IPC
 * layer, so the shell runs its real `tauriHost` (`src/desktop/hosts/tauri.ts`) against it: the
 * commands, their arguments and their result shapes are the ones `src-tauri/src/commands` serves.
 * State lives in page memory, ids are opaque, and the webview never sends a path. Native bounds,
 * the store and the file system are proven by the Rust tests and the native smoke, not here.
 */
export interface FakeEntry { id: string; name: string; dir: string; path: string; at: number }
export interface FakeFile { id: string; name: string; relative: string; path: string; modified: number; agent: boolean; unseen: boolean }
export interface FakeHit {
  id: string; name: string; title: string; project: string; folder: string; path: string; changed: number;
  mark: "new" | "changed" | ""; report?: boolean;
}
export interface FakeSeed {
  recent?: FakeEntry[];
  pinned?: FakeEntry[];
  projects?: FakeEntry[];
  /** Scan results by project id; a project without one fails to scan ("The folder is missing."). */
  scans?: Record<string, Array<Omit<FakeFile, "unseen"> & { seen?: boolean }>>;
  /** Openable entries by id: [name, text]. */
  texts?: Record<string, [string, string]>;
  /** Templates by id: [name, text]. */
  templates?: Record<string, [string, string]>;
  /** Where Save As "chooses" to write. */
  saveAs?: { name: string; dir: string };
  /** Keep the Save As dialog open until `__fake.closeDialog()`. */
  holdSaveAs?: boolean;
  /** Files passed at launch, [name, text]: the first `take_pending_files` returns them, bound. */
  pending?: Array<[string, string]>;
  /** PDFs by library id: [name, bytes as base64]. `library_open` returns them as `kind: "pdf"`. */
  pdfs?: Record<string, [string, string]>;
  /** The document index: whether it starts turned on, and what it holds (`lines` are snippets by id). */
  documents?: { on?: boolean; hits: FakeHit[]; lines?: Record<string, Array<[string, boolean]>> };
  /** Native window background IPC: delay or reject the window/webview colour call. */
  background?: { delayMs?: number; fail?: boolean | "window" | "webview"; failOnce?: boolean };
  /** Local images as base64, by relative src for any open document, or by `token|src` for one file's folder. */
  assets?: Record<string, string>;
  /** Emit `mdviewer:files-changed` when a patch writes, as the native watcher can before the reply (#345). */
  watch?: boolean;
  /**
   * Crash recovery (#197): answer the recovery commands like `commands/recovery.rs`. Unseeded, they
   * answer `null` (as every unknown command does), and the shell's recovery writer stays inert.
   */
  recovery?: { enabled?: boolean; noticeSeen?: boolean; damaged?: number;
    /** Delay `recovery_read` this long, so a second Restore click lands while the first reads. */
    readDelayMs?: number;
    /** Undecided entries on disk at launch; `text` is what `recovery_read` returns for each. */
    entries?: Array<{ id: string; name: string; bytes: number; snapshotMs: number; text?: string }> };
}
export interface FakeRecovery {
  enabled: boolean;
  noticeSeen: boolean;
  epoch: number;
  /** The published generation: documents by recovery id, and carried ids. */
  published: { documents: Array<{ id: string; name: string; text: string }>; carried: string[] } | null;
}
export interface FakeState {
  calls: Array<[string, Record<string, unknown>]>;
  /** Current text of each bound file by token. */
  files: Record<string, string>;
  /** Bodies of `save_export` calls (Save a copy), base64 in order. */
  savedExports: string[];
  /** Deliver a host event to the listeners the shell registered. */
  emit(event: string, payload: unknown): void;
  /** The document index as the next status call reports it; add hits to `documents` first. */
  index: { on: boolean; indexing: boolean; done: number; total: number; version: number; failed: boolean; hits: FakeHit[] };
  /** Simulate a forwarded launch: queue files for take_pending_files and raise files-pending. */
  forward(files: Array<[string, string]>): void;
  /** Let a Save As held by `holdSaveAs` answer. */
  closeDialog(): void;
  /** The PDFs `library_open` and `read_pdf` serve, by library id: change one to simulate a file edited on disk. */
  pdfs: Record<string, [string, string]>;
  /** Delay every `read_pdf` answer by this many milliseconds (a slow read). */
  pdfReadDelayMs: number;
  recovery: FakeRecovery;
}
declare global { interface Window { __fake: FakeState } }

export const fakeEntry = (id: string, name: string, dir: string): FakeEntry => ({ id, name, dir, path: `${dir}\\${name}`, at: 1 });

export async function installFakeHost(page: Page, seed: FakeSeed = {}): Promise<void> {
  await page.addInitScript((seed: FakeSeed) => {
    const empty = { documents: [], errors: [], canceled: false };
    const state = {
      recent: [...(seed.recent ?? [])], pinned: [...(seed.pinned ?? [])], projects: [...(seed.projects ?? [])],
      seen: new Set<string>(),
      files: new Map<string, { name: string; text: string; generation: number }>(),
    };
    const callbacks = new Map<number, (payload: unknown) => void>();
    const listeners = new Map<string, number[]>();
    const emit = (event: string, payload: unknown): void => {
      for (const id of [...(listeners.get(event) ?? [])]) {
        callbacks.get(id)?.({ event, id: 0, payload });
      }
    };
    const pending: Array<[string, string]> = [...(seed.pending ?? [])];
    let pendingSequence = 0;
    let pdfOpens = 0;
    const fake: FakeState = {
      calls: [], files: {}, savedExports: [], emit,
      index: { on: seed.documents?.on ?? false, indexing: false, done: 0, total: 0, version: 1, failed: false, hits: [...(seed.documents?.hits ?? [])] },
      forward: files => { pending.push(...files); emit("mdviewer:files-pending", null); },
      closeDialog: () => undefined,
      pdfs: Object.fromEntries(Object.entries(seed.pdfs ?? {}).map(([id, [name, bytes]]) => [id, [name, bytes]])),
      pdfReadDelayMs: 0,
      recovery: { enabled: seed.recovery?.enabled ?? true, noticeSeen: seed.recovery?.noticeSeen ?? false, epoch: 1, published: null },
    };
    const staged = new Map<number, NonNullable<FakeRecovery["published"]>>();
    let stageSequence = 0;
    const recoveryStatus = () => ({
      enabled: fake.recovery.enabled, state: fake.recovery.enabled ? "ready" : "off", epoch: fake.recovery.epoch,
      noticeSeen: fake.recovery.noticeSeen, persisted: true,
      entries: fake.recovery.enabled ? (seed.recovery?.entries ?? []).map(({ id, name, bytes, snapshotMs }) => ({ id, name, bytes, snapshotMs })) : [],
      damaged: fake.recovery.enabled ? seed.recovery?.damaged ?? 0 : 0,
    });
    const recoveryHandlers: Record<string, (args: Record<string, unknown>) => unknown> = seed.recovery ? {
      recovery_status: () => recoveryStatus(),
      recovery_set: ({ enabled }) => {
        fake.recovery.enabled = enabled as boolean;
        fake.recovery.epoch += 1;
        if (!enabled) { fake.recovery.published = null; staged.clear(); }
        return recoveryStatus();
      },
      recovery_notice_seen: () => { fake.recovery.noticeSeen = true; return true; },
      recovery_read: async ({ id }) => {
        if (seed.recovery?.readDelayMs) await new Promise(resolve => setTimeout(resolve, seed.recovery?.readDelayMs));
        const entry = fake.recovery.enabled ? seed.recovery?.entries?.find(candidate => candidate.id === id) : undefined;
        return entry?.text === undefined ? null : { name: entry.name, text: entry.text };
      },
      recovery_stage: ({ epoch, documents, carried }) => {
        if (!fake.recovery.enabled) return { outcome: "refused", code: "off" };
        if (epoch !== fake.recovery.epoch) return { outcome: "refused", code: "stale" };
        const docs = (documents as Array<{ id: string; name: string; text: string }>).map(({ id, name, text }) => ({ id, name, text }));
        staged.set(++stageSequence, { documents: docs, carried: [...(carried as string[])] });
        return { outcome: "staged", stage: stageSequence };
      },
      recovery_commit: ({ stage, publish }) => {
        const generation = staged.get(stage as number);
        staged.delete(stage as number);
        if (!generation) return { outcome: "stale" };
        if (!publish) return { outcome: "abandoned" };
        fake.recovery.published = generation;
        return { outcome: "published", leftovers: 0 };
      },
    } : {};
    window.__fake = fake;
    let callback = 0;
    let saved = 0;
    const backgroundSeed = seed.background;
    let backgroundFailed = false;
    const setBackground = async (part: "window" | "webview") => {
      if (backgroundSeed?.delayMs) await new Promise(resolve => setTimeout(resolve, backgroundSeed.delayMs));
      const failing = backgroundSeed?.fail === true || backgroundSeed?.fail === part;
      if (failing && (!backgroundSeed?.failOnce || !backgroundFailed)) {
        backgroundFailed = true;
        throw new Error("background unavailable");
      }
      return null;
    };
    const remember = (token: string, name: string, text: string, generation: number): void => {
      state.files.set(token, { name, text, generation });
      fake.files[token] = text;
    };
    const handlers: Record<string, (args: Record<string, unknown>) => unknown> = {
      take_pending_files: () => {
        const launch = pending.splice(0).map(([name, text]) => {
          const token = `p${++pendingSequence}`.padEnd(32, "0");
          remember(token, name, text, 0);
          return { name, text, bytes: text.length, token, path: `C:\\work\\${name}`, dir: "C:\\work", encoding: "utf-8", eol: "lf" };
        });
        return { documents: launch, errors: [], canceled: false };
      },
      // The A2 line patch: each patch replaces one line whose current text is `expect`.
      patch_document: ({ token, patches }) => {
        const file = state.files.get(token as string);
        if (!file) return { outcome: "failed", code: "revoked" };
        const changes = patches as Array<{ line: number; expect: string; replace: string }>;
        if (!changes.length || changes.length > 256
          || changes.some(patch => !Number.isInteger(patch.line) || patch.line < 1 || /[\0\r\n]/.test(patch.expect) || /\0/.test(patch.replace))) {
          return { outcome: "failed", code: "invalid" };
        }
        const lines = file.text.split(/\r\n|\r|\n/);
        const misplaced = changes.findIndex(patch => /[\r\n]/.test(patch.replace) || lines[patch.line - 1] !== patch.expect);
        if (misplaced >= 0) return { outcome: "unplaced", index: misplaced, text: file.text };
        for (const patch of changes) lines[patch.line - 1] = patch.replace;
        file.text = lines.join("\n");
        file.generation += 1;
        fake.files[token as string] = file.text;
        // The native watcher can report the write before this reply reaches the shell.
        if (seed.watch) emit("mdviewer:files-changed", [token]);
        return { outcome: "saved", generation: file.generation, text: file.text };
      },
      // Host re-read after a change notification (reload.rs settle): our own write echoes the
      // text with the new generation while the webview still holds the old generation.
      // The in-memory host ignores `tail`: like the browser host it answers with the whole text.
      read_document: ({ token, adopt, generation }) => {
        const file = state.files.get(token as string);
        if (!file) return { outcome: "failed", code: "revoked" };
        if (file.generation === generation) return { outcome: "unchanged" };
        return { outcome: "changed", text: adopt ? file.text : null, generation: file.generation, encoding: "utf-8", eol: "lf" };
      },
      "plugin:event|unlisten": () => null,
      session_restore: () => empty,
      library_list: () => ({ recent: state.recent, pinned: state.pinned, projects: state.projects }),
      library_read_template: ({ id }) => {
        const found = seed.templates?.[id as string];
        if (!found) throw new Error("This library entry is no longer available.");
        return { name: found[0], text: found[1] };
      },
      library_scan: ({ id }) => {
        const files = seed.scans?.[id as string];
        if (!files) throw new Error("The folder is missing.");
        return { files: files.map(({ seen, ...file }) => ({ ...file, unseen: !seen && !state.seen.has(file.id) })), truncated: false };
      },
      library_open: ({ id }) => {
        const pdf = fake.pdfs[id as string];
        if (pdf) {
          // Like `commands/pdf.rs`: every open file holds a slot, one opened again included.
          const released = fake.calls.filter(([cmd]) => cmd === "release_pdf").length;
          if (pdfOpens - released >= 16) {
            return { documents: [], errors: [{ name: pdf[0], message: "Close a PDF first — at most 16 PDFs can be open." }], canceled: false };
          }
          // A fresh capability on every open, as the host registers one per opened file.
          const token = `${id as string}-${++pdfOpens}`.padEnd(32, "0");
          return { documents: [{ name: pdf[0], text: "", bytes: 0, token, path: `C:\\work\\${pdf[0]}`, dir: "C:\\work", encoding: "utf-8", eol: "none", kind: "pdf" }], errors: [], canceled: false };
        }
        const [name, text] = seed.texts?.[id as string] ?? ["missing.md", "# Missing\n"];
        state.seen.add(id as string);
        const token = (id as string).padEnd(32, "0");
        remember(token, name, text, 0);
        const document = { name, text, bytes: text.length, token, path: `C:\\work\\board\\${name}`, dir: "C:\\work\\board", encoding: "utf-8", eol: "lf" };
        return { documents: [document], errors: [], canceled: false };
      },
      library_pin: ({ id }) => {
        const found = state.recent.find(item => item.id === id);
        if (!found) return false;
        if (!state.pinned.some(item => item.id === id)) state.pinned.push(found);
        return true;
      },
      library_unpin: ({ id }) => {
        state.pinned = state.pinned.filter(item => item.id !== id);
        state.projects = state.projects.filter(item => item.id !== id);
      },
      library_forget: ({ id }) => { state.recent = state.recent.filter(item => item.id !== id); },
      library_mark_seen: ({ id }) => { state.seen.add(id as string); },
      library_mark_seen_many: ({ ids }) => { for (const id of ids as string[]) state.seen.add(id); },
      search_status: () => { const { hits: _hits, ...status } = fake.index; return status; },
      search_turn: ({ on }) => { fake.index.on = on as boolean; fake.index.version += 1; },
      // A word matches anywhere in a title or name; ranking and stemming are proven in Rust.
      search_documents: ({ text, filter, limit }) => {
        const words = (text as string).toLowerCase().split(/\s+/).filter(Boolean);
        const mark = (hit: FakeHit) => state.seen.has(hit.id) ? "" : hit.mark;
        return fake.index.hits
          .filter(hit => words.length
            ? words.some(word => `${hit.title} ${hit.name}`.toLowerCase().includes(word))
            : filter === "all" || (filter === "reports" ? hit.report : mark(hit)))
          .sort((a, b) => b.changed - a.changed).slice(0, limit as number).map(hit => ({ ...hit, mark: mark(hit) }));
      },
      search_snippets: ({ ids }) => (ids as string[]).map(id => seed.documents?.lines?.[id] ?? null),
      search_mark_read: () => { for (const hit of fake.index.hits) state.seen.add(hit.id); },
      library_add_project: () => null,
      library_clear: () => { state.recent = []; state.pinned = []; state.projects = []; },
      save_document_as: async () => {
        if (seed.holdSaveAs) await new Promise<void>(resolve => { fake.closeDialog = resolve; });
        if (!seed.saveAs) return { outcome: "canceled" };
        const { name, dir } = seed.saveAs;
        return { outcome: "saved", token: "s".repeat(32), generation: ++saved, name, path: `${dir}/${name}`, dir, encoding: "utf-8", eol: "lf" };
      },
      read_pdf: async ({ token }) => {
        const found = Object.entries(fake.pdfs).find(([id]) => (token as string).startsWith(`${id}-`));
        if (!found) throw new Error("revoked");
        if (fake.pdfReadDelayMs) await new Promise(resolve => setTimeout(resolve, fake.pdfReadDelayMs));
        return Uint8Array.from(atob(found[1][1]), c => c.charCodeAt(0)).buffer;
      },
      read_asset: ({ token, src }) => {
        const file = (src as string).split(/[?#]/, 1)[0]!; // as the real host resolves it
        const found = seed.assets?.[`${token as string}|${file}`] ?? seed.assets?.[file];
        if (!found) throw new Error("not-found");
        return Uint8Array.from(atob(found), c => c.charCodeAt(0)).buffer;
      },
      "plugin:window|set_background_color": () => setBackground("window"),
      "plugin:webview|set_webview_background_color": () => setBackground("webview"),
      save_export: body => {
        const bytes = body instanceof Uint8Array ? body : new Uint8Array(body as unknown as ArrayBuffer);
        let text = "";
        for (const byte of bytes) text += String.fromCharCode(byte);
        fake.savedExports.push(btoa(text));
        return { canceled: false };
      },
      "plugin:event|listen": ({ event, handler }) => {
        const id = ++callback;
        listeners.set(event as string, [...(listeners.get(event as string) ?? []), handler as number]);
        return id;
      },
    };
    Object.assign(window, {
      isTauri: true,
      __TAURI_INTERNALS__: {
        metadata: { currentWindow: { label: "main" }, currentWebview: { windowLabel: "main", label: "main" } },
        transformCallback: (fn: (payload: unknown) => void) => {
          const id = ++callback;
          callbacks.set(id, fn);
          return id;
        },
        convertFileSrc: (path: string) => path,
        invoke: async (cmd: string, args: Record<string, unknown> = {}) => {
          // Byte bodies (Save) are not recorded; only command names and object arguments.
          fake.calls.push([cmd, args instanceof Uint8Array ? {} : args]);
          const handler = handlers[cmd] ?? recoveryHandlers[cmd];
          return handler ? handler(args) : null;
        },
      },
    });
  }, seed);
}

/** Command names the shell sent, in order. */
export const fakeCalls = (page: Page): Promise<string[]> => page.evaluate(() => window.__fake.calls.map(([cmd]) => cmd));

/** Native background colour calls in order: [window|webview, colour]. */
export const fakeBackgroundCalls = (page: Page): Promise<Array<["window" | "webview", string]>> =>
  page.evaluate(() => window.__fake.calls
    .filter(([cmd]) => cmd === "plugin:window|set_background_color" || cmd === "plugin:webview|set_webview_background_color")
    .map(([cmd, args]) => [
      cmd === "plugin:window|set_background_color" ? "window" : "webview",
      String(args.value),
    ] as ["window" | "webview", string]));

/** Export bodies the shell sent to `save_export` (Save a copy), as base64 in order. */
export const fakeSavedExports = (page: Page): Promise<string[]> => page.evaluate(() => window.__fake.savedExports);
