import { tauriHost } from "./hosts/tauri";

export interface OpenBatch {
  documents: Array<{
    name: string; text: string; bytes: number;
    // Present for host-opened files (companion push S0a). Display only: the
    // webview never sends a path back; it refers to a file by its token.
    token?: string | null; path?: string; dir?: string;
    encoding?: "utf-8" | "utf-8-bom" | "utf-16le" | "utf-16be";
    eol?: "lf" | "crlf" | "cr" | "mixed" | "none";
    /** Browser host: the token of an open document bound to this very file; the shell shows that tab and releases this one. */
    bound?: string;
    /** Browser host, PDFs only: a key every open PDF of this very file shares (a browser file has no path). Never shown or sent. */
    fileKey?: string;
    /** `"pdf"`: `text` is empty, the token is a PDF token and the bytes come from `readPdf`. */
    kind?: "pdf";
  }>;
  errors: Array<{ name: string; message: string }>;
  canceled: boolean;
  /** Session restore: the token of the document that was shown last; without one the first is shown. */
  active?: string | null;
}

/** One actionable-Markdown line patch (docs/design/ACTIONABLE_MARKDOWN.md, "Write-back"); `line` is 1-based. */
export interface LinePatch { line: number; id?: string | null; expect: string; replace: string }
/** A2 result. `unplaced`: nothing written; `index` is the 0-based position of the unplaced patch in the change. */
export type PatchResult =
  | { outcome: "saved"; generation: number; text: string }
  | { outcome: "unplaced"; index: number; text: string }
  | { outcome: "failed"; code: string };

/** A native Save / Save As completion (src-tauri/src/commands/save.rs). */
export type SaveResult =
  | {
    outcome: "saved"; token: string | null; generation: number; name: string; path: string; dir: string;
    encoding: "utf-8" | "utf-8-bom" | "utf-16le" | "utf-16be"; eol: "lf" | "crlf" | "cr" | "mixed" | "none";
  }
  | { outcome: "canceled" }
  | { outcome: "conflict"; reason: "changed" | "missing" | "replaced" | "locked" }
  | { outcome: "mixed-line-endings" }
  | { outcome: "failed"; code: string };

/** A library entry (src-tauri/src/commands/library.rs); `path`/`dir` are display-only. */
export interface LibraryEntry { id: string; name: string; dir: string; path: string; at: number }
export interface LibraryView { recent: LibraryEntry[]; pinned: LibraryEntry[]; projects: LibraryEntry[] }
export interface ProjectFile {
  id: string; name: string; relative: string; path: string;
  /** Last modified, Unix ms. */ modified: number;
  /**
   * Agent instruction/memory Markdown (CLAUDE.md, AGENTS.md, SKILL.md, .claude/agents/*.md,
   * MEMORY.md, memory/*.md, HUMAN_TODO.md, ACTION_ITEMS.md, ORCHESTRATOR.md) or an agent data file
   * (a data extension inside .claude, .codex or .agent-harness, or root .mcp.json).
   */
  agent: boolean;
  /** Changed since it was last opened from the library or marked seen. */ unseen: boolean;
}
export interface ProjectScan { files: ProjectFile[]; truncated: boolean }

/** The document index (src-tauri/src/commands/search.rs, docs/design/DOCUMENT_INDEX.md). */
export type DocumentFilter = "reports" | "unread" | "all";
export interface DocumentStatus {
  on: boolean; indexing: boolean;
  /** Changed files read so far, and how many there are (0 while the folders are walked). */ done: number; total: number;
  /** Moves whenever the documents changed. */ version: number;
  failed: boolean;
}
export interface DocumentHit {
  /** A library id: opens with `library.open`. */ id: string;
  name: string; title: string;
  /** The pinned folder's name and the folder inside it; display only, like `path`. */ project: string; folder: string; path: string;
  /** When its text last changed, Unix ms. */ changed: number;
  mark: "new" | "changed" | "";
}
/** A line of text in pieces; `true` marks a matched word. */
export type Snippet = Array<[string, boolean]>;
export interface DocumentSearch {
  /** `wake` starts the index for this run, or checks the folders again after a while. */
  status(wake: boolean): Promise<DocumentStatus>;
  /** Build the index, or delete it. */
  turn(on: boolean): Promise<void>;
  /** The newest documents, or the best matches when `text` has words (the filter is then ignored). */
  documents(text: string, filter: DocumentFilter, limit: number): Promise<DocumentHit[]>;
  snippets(ids: string[], text: string): Promise<Array<Snippet | null>>;
  markRead(): Promise<void>;
}

/** A live-reload re-read (src-tauri/src/commands/reload.rs). */
export type ReadResult =
  | { outcome: "unchanged" }
  | {
    outcome: "changed"; text: string | null; generation: number;
    encoding: "utf-8" | "utf-8-bom" | "utf-16le" | "utf-16be"; eol: "lf" | "crlf" | "cr" | "mixed" | "none";
  }
  /** An append-only file (`.log`, `.jsonl`, `.ndjson`) grew from the bytes this document holds. */
  | {
    outcome: "appended"; appended: string; generation: number; size: number;
    encoding: "utf-8" | "utf-8-bom" | "utf-16le" | "utf-16be"; eol: "lf" | "crlf" | "cr" | "mixed" | "none";
  }
  | { outcome: "missing" }
  | { outcome: "failed"; code: string };

/**
 * The host contract (web parity W0). Everything the shell asks of the platform goes through one
 * `Host`; nothing else calls `invoke`. Documents are referred to by opaque tokens and library
 * entries by opaque ids: the webview never sends a path. `available` is false where no host
 * backs the shell (a plain browser today), and callers fall back to a file input and Save Copy.
 */
export interface RecoveryEntryMeta { id: string; name: string; bytes: number; snapshotMs: number }
export interface RecoveryStatus {
  /** The setting: on unless the user turned it off. */
  enabled: boolean;
  /** `locked`: another MDviewer window holds the folder. `deletion-failed`: turning off could not delete every copy. */
  state: "ready" | "off" | "locked" | "deletion-failed" | "unavailable";
  epoch: number;
  noticeSeen: boolean;
  persisted: boolean;
  /** Undecided entries from an earlier run: ids, sizes and times only. */
  entries: RecoveryEntryMeta[];
  damaged: number;
  /** Ids counted in `damaged` that only could not be read now: carried on until the user discards them. */
  unreadable?: string[];
}
export interface RecoveryStageDocument { id: string; name: string; snapshotMs: number; text: string }
export type RecoveryStageResult =
  | { outcome: "staged"; stage: number }
  | { outcome: "refused"; code: "off" | "stale" | "locked" | "capacity" | "full" | "unknown-version" | "invalid" }
  | { outcome: "failed" };
export type RecoveryCommitResult =
  | { outcome: "full" } // only the browser tells this from another failure
  | { outcome: "published"; leftovers: number }
  | { outcome: "abandoned" }
  | { outcome: "not-durable" }
  | { outcome: "stale" }
  | { outcome: "failed" };
export interface RecoveryHost {
  status(): Promise<RecoveryStatus>;
  set(enabled: boolean): Promise<RecoveryStatus>;
  noticeSeen(): Promise<boolean>;
  /** `last` marks the clean-exit generation: no ordinary stage may replace it afterwards. */
  stage(epoch: number, documents: RecoveryStageDocument[], carried: string[], last?: boolean): Promise<RecoveryStageResult>;
  commit(stage: number, publish: boolean): Promise<RecoveryCommitResult>;
  /** One undecided entry's name and text, for Restore; `null` if it is gone, damaged or unreadable. */
  read(id: string): Promise<{ name: string; text: string } | null>;
  /** The copies are in this browser (WEB_RECOVERY.md): closing the page keeps them, and saving a file ends one. */
  readonly browser?: true;
  /** Delete these entries now, and with `damaged` stop counting the unreadable ones: a generation of the
   * browser leaves other tabs' copies alone. False when the storage did not do it. */
  discard?(ids: string[], damaged: boolean): Promise<boolean>;
  /** Another tab of this browser changed the setting or decided on a copy: ask for the status again. With `room` it
   * only deleted a copy of its own, which matters to a tab that has no room. */
  onChange?(callback: (room?: boolean) => void): () => void;
}

export interface Host {
  readonly available: boolean;
  open(): Promise<OpenBatch>;
  takePending(): Promise<OpenBatch>;
  /**
   * Open dropped files bound to their files, or null when this host cannot (the shell then reads
   * them as unbound copies). `copies` hands back files that have no file behind them, to be
   * read as copies. Call synchronously inside the drop event: the items expire after it.
   */
  /**
   * Bound handles open as an `OpenBatch`; items with no usable handle fall back to copies
   * for the shell to read itself — alone (`copies`) or beside the bound batch (`opened`).
   */
  openDropped?(items: DataTransferItemList): Promise<OpenBatch | { copies: File[]; opened?: OpenBatch }> | null;
  external(url: string): Promise<void>;
  /** Paint the native window and webview behind the reader to match the active screen theme. */
  setBackgroundColor?(color: string): Promise<void>;
  /** Save an export (PDF, Markdown copy, data) to a destination the user picks; without it, exports download. */
  save?(blob: Blob, filename: string): Promise<{ canceled: boolean }>;
  /** Apply line patches to the bound document `token` as one conflict-checked change. */
  patchDocument(token: string, patches: LinePatch[]): Promise<PatchResult>;
  /** Save in place through the document's capability; never sends a path. */
  saveDocument(token: string, generation: number, text: string, acceptLf: boolean): Promise<SaveResult>;
  /** Ask for a destination, then save and rebind there. */
  saveDocumentAs(token: string | null, name: string, text: string, acceptLf: boolean): Promise<SaveResult>;
  releaseDocument(token: string): Promise<void>;
  /**
   * Re-read a bound file after a change notification; `adopt` moves the binding to the new bytes.
   * `tail` allows the digest-checked append result for append-only kinds (`.log`, `.jsonl`,
   * `.ndjson`); an explicit Reload omits it to demand the whole file.
   */
  readDocument(token: string, adopt: boolean, generation: number, tail?: boolean): Promise<ReadResult>;
  /** The library (S4). Entries are opaque ids. */
  library: {
    list(): Promise<LibraryView>;
    scan(id: string): Promise<ProjectScan>;
    open(id: string): Promise<OpenBatch>;
    pinDocument(token: string): Promise<boolean>;
    pinEntry(id: string): Promise<boolean>;
    unpin(id: string): Promise<void>;
    forget(id: string): Promise<void>;
    markSeen(id: string): Promise<void>;
    /** Mark many entries seen in one store write (persists once instead of once per id). */
    markSeenMany(ids: string[]): Promise<void>;
    /** Opens a folder picker; resolves to the new project's id or null on cancel. */
    addProject(): Promise<string | null>;
    clear(): Promise<void>;
    /** A template's text (A4): read-only; no binding, Recent entry, seen mark or library write. */
    readTemplate(id: string): Promise<{ name: string; text: string }>;
  };
  /** One list and search over every pinned folder; absent where the host cannot index (the web). */
  search?: DocumentSearch;
  /** Open a relative Markdown link or @import from the bound document `token`. */
  openRelative(token: string, href: string): Promise<OpenBatch>;
  /** Bytes of a local image referenced by the bound document `token` (typed, 20 MB cap). */
  readAsset(token: string, src: string): Promise<ArrayBuffer>;
  /**
   * The bytes of a PDF the host opened (`kind: "pdf"`; 200 MB cap; PDF_WORKBENCH.md, P1b). Rejects
   * with "changed" when the file is no longer the one that was opened, "revoked" for an unknown token.
   */
  readPdf(token: string): Promise<Uint8Array>;
  /** Forget a PDF token when its tab closes. */
  releasePdf(token: string): Promise<void>;
  /** The last session (S7): the webview sends tokens; `active` is the document shown, when it is not the first. */
  session: {
    record(tokens: string[], active?: string): Promise<void>;
    restore(): Promise<OpenBatch>;
    setting(restore: boolean | null): Promise<{ restore: boolean; persisted: boolean }>;
  };
  /**
   * Crash recovery (#197): copies of unsaved edits, in a native-owned folder on Windows
   * (`commands/recovery.rs`) and in IndexedDB on the browser host (`hosts/web-recovery.ts`).
   * It takes opaque recovery ids, display names, times and text, and gives back metadata only,
   * except for the one text a Restore reads.
   */
  recovery?: RecoveryHost;
  /** Changed files arrive as capability tokens only, never paths or contents. */
  onFilesChanged(callback: (tokens: string[]) => void): Promise<() => void>;
  onPending(callback: () => void): Promise<() => void>;
  onClose(canClose: () => boolean, beforeClose?: () => Promise<void>): Promise<() => void>;
}

/**
 * Windows runs `tauriHost`. Only a web-shell build (`VITE_MDV_BROWSER_HOST=1`) loads the browser
 * host, and only outside Tauri; in the Windows build the condition folds to false and the browser
 * host is not bundled. Where the browser host has no File System Access API its `available` is
 * false and the shell keeps its file-input and download fallbacks.
 */
export const native: Host = !tauriHost.available && import.meta.env.VITE_MDV_BROWSER_HOST === "1"
  ? (await import("./hosts/browser")).browserHost
  : tauriHost;
