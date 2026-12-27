import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { getCurrentWindow } from "@tauri-apps/api/window";
import type { DocumentFilter, DocumentHit, DocumentStatus, Host, LibraryView, LinePatch, OpenBatch, PatchResult, ProjectScan, ReadResult, RecoveryCommitResult, RecoveryStageDocument, RecoveryStageResult, RecoveryStatus, SaveResult, Snippet } from "../native";

const SAVE_LIMIT = 25_000_000;
// An unpaired surrogate cannot be encoded faithfully; never write U+FFFD in its place.
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
function saveBody(text: string): Uint8Array {
  if (LONE_SURROGATE.test(text)) throw new Error("This document contains an invalid Unicode character and cannot be saved exactly.");
  const bytes = new TextEncoder().encode(text);
  if (bytes.length > SAVE_LIMIT) throw new Error("This document exceeds the 25 MB save limit.");
  return bytes;
}

/** The Windows host: every call is a Tauri command in `src-tauri/src/commands`. */
export const tauriHost: Host = {
  available: isTauri(),
  open: (): Promise<OpenBatch> => invoke("open_files"),
  takePending: (): Promise<OpenBatch> => invoke("take_pending_files"),
  external: (url: string): Promise<void> => invoke("open_external", { url }),
  setBackgroundColor: (color: string): Promise<void> => tauriHost.available
    ? getCurrentWebviewWindow().setBackgroundColor(color)
    : Promise.resolve(),
  save: async (blob: Blob, filename: string): Promise<{ canceled: boolean }> => {
    if (blob.size > 128 * 1024 * 1024) throw new Error("This export exceeds 128 MiB. Use Print / Save as PDF for a smaller file.");
    return invoke("save_export", new Uint8Array(await blob.arrayBuffer()), {
      headers: { "x-mdviewer-filename": encodeURIComponent(filename) },
    });
  },
  /** Apply line patches to the bound document `token` as one conflict-checked change. */
  patchDocument: (token: string, patches: LinePatch[]): Promise<PatchResult> =>
    invoke("patch_document", { token, patches }),
  /** Save in place through the document's capability; never sends a path. */
  saveDocument: (token: string, generation: number, text: string, acceptLf: boolean): Promise<SaveResult> =>
    invoke("save_document", saveBody(text), { headers: {
      "x-mdviewer-token": token, "x-mdviewer-generation": String(generation), "x-mdviewer-accept-lf": acceptLf ? "1" : "0",
    } }),
  /** Ask for a destination in the native dialog, then save and rebind there. */
  saveDocumentAs: (token: string | null, name: string, text: string, acceptLf: boolean): Promise<SaveResult> =>
    invoke("save_document_as", saveBody(text), { headers: {
      "x-mdviewer-token": token ?? "", "x-mdviewer-filename": encodeURIComponent(name), "x-mdviewer-accept-lf": acceptLf ? "1" : "0",
    } }),
  releaseDocument: (token: string): Promise<void> => invoke("release_document", { token }),
  /** Re-read a bound file after a change notification; `adopt` moves the binding to the new bytes. */
  readDocument: (token: string, adopt: boolean, generation: number, tail = false): Promise<ReadResult> =>
    invoke("read_document", { token, adopt, generation, tail }),
  /** The library (S4). Entries are opaque ids; the webview never sends a path. */
  library: {
    list: (): Promise<LibraryView> => invoke("library_list"),
    scan: (id: string): Promise<ProjectScan> => invoke("library_scan", { id }),
    open: (id: string): Promise<OpenBatch> => invoke("library_open", { id }),
    pinDocument: (token: string): Promise<boolean> => invoke("library_pin", { token, id: null }),
    pinEntry: (id: string): Promise<boolean> => invoke("library_pin", { token: null, id }),
    unpin: (id: string): Promise<void> => invoke("library_unpin", { id }),
    forget: (id: string): Promise<void> => invoke("library_forget", { id }),
    markSeen: (id: string): Promise<void> => invoke("library_mark_seen", { id }),
    markSeenMany: (ids: string[]): Promise<void> => invoke("library_mark_seen_many", { ids }),
    /** Opens the native folder picker; resolves to the new project's id or null on cancel. */
    addProject: (): Promise<string | null> => invoke("library_add_project"),
    clear: (): Promise<void> => invoke("library_clear"),
    /** A template's text (A4): read-only; no binding, Recent entry, seen mark or library write. */
    readTemplate: (id: string): Promise<{ name: string; text: string }> => invoke("library_read_template", { id }),
  },
  /** The document index; ids are library ids. */
  search: {
    status: (wake: boolean): Promise<DocumentStatus> => invoke("search_status", { wake }),
    turn: (on: boolean): Promise<void> => invoke("search_turn", { on }),
    documents: (text: string, filter: DocumentFilter, limit: number): Promise<DocumentHit[]> =>
      invoke("search_documents", { text, filter, limit }),
    snippets: (ids: string[], text: string): Promise<Array<Snippet | null>> => invoke("search_snippets", { ids, text }),
    markRead: (): Promise<void> => invoke("search_mark_read"),
  },
  /** Open a relative Markdown link or @import from the bound document `token`. */
  openRelative: (token: string, href: string): Promise<OpenBatch> => invoke("open_relative", { token, href }),
  /** Bytes of a local image referenced by the bound document `token` (typed, 20 MB cap). */
  readAsset: (token: string, src: string): Promise<ArrayBuffer> => invoke("read_asset", { token, src }),
  readPdf: async (token: string): Promise<Uint8Array> => new Uint8Array(await invoke<ArrayBuffer>("read_pdf", { token })),
  releasePdf: (token: string): Promise<void> => invoke("release_pdf", { token }),
  /** The last session (S7): paths stay native; the webview sends tokens. */
  session: {
    record: (tokens: string[], active?: string): Promise<void> => invoke("session_record", { tokens, active: active ?? null }),
    restore: (): Promise<OpenBatch> => invoke("session_restore"),
    setting: (restore: boolean | null): Promise<{ restore: boolean; persisted: boolean }> =>
      invoke("session_setting", { restore }),
  },
  /** Crash recovery (#197): the folder stays native; ids, names, sizes and times come back, and one entry's text on Restore. */
  recovery: {
    status: (): Promise<RecoveryStatus> => invoke("recovery_status"),
    set: (enabled: boolean): Promise<RecoveryStatus> => invoke("recovery_set", { enabled }),
    noticeSeen: (): Promise<boolean> => invoke("recovery_notice_seen"),
    stage: (epoch: number, documents: RecoveryStageDocument[], carried: string[], last = false): Promise<RecoveryStageResult> =>
      invoke("recovery_stage", { epoch, documents, carried, last }),
    commit: (stage: number, publish: boolean): Promise<RecoveryCommitResult> => invoke("recovery_commit", { stage, publish }),
    read: (id: string): Promise<{ name: string; text: string } | null> => invoke("recovery_read", { id }),
  },
  /** Changed files arrive as capability tokens only, never paths or contents. */
  onFilesChanged: (callback: (tokens: string[]) => void): Promise<() => void> =>
    listen<string[]>("mdviewer:files-changed", event => callback(event.payload)),
  onPending: (callback: () => void): Promise<() => void> => listen("mdviewer:files-pending", callback),
  onClose: (canClose: () => boolean, beforeClose: () => Promise<void> = async () => {}): Promise<() => void> =>
    getCurrentWindow().onCloseRequested(async event => {
      // Prevent before awaiting: the host otherwise destroys the window immediately.
      event.preventDefault();
      if (!canClose()) return;
      await beforeClose().catch(() => undefined);
      await getCurrentWindow().destroy();
    }),
};
