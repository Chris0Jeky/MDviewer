import type { Host, OpenBatch, PatchResult, ReadResult, SaveResult } from "../native";
import { applyPatches, type LinePatch } from "../../render/actionable";
import { createFolders, type DirHandle } from "./folders";
import { createBrowserLibrary } from "./library";
import { indexedDbStore } from "./handle-store";
import { createWebRecovery } from "./web-recovery";
import { hasPdfSignature } from "../pdfs";
import { MAX_FILE_BYTES, decodeText, detectEol, digestOf, documentExtension, encodeRaw, encodeText, type Encoding, type Eol } from "./codec";

/**
 * The browser host (web parity W1): the `Host` contract over the File System Access API.
 * A document is bound only to a handle the user picked, dropped or launched the app with.
 * Save re-reads the file and compares its bytes (size, then SHA-256) with what this document
 * last read or wrote before writing: it checks for outside changes before writing,
 * but a write by another program between that check and the commit is not excluded (the
 * native host holds the file open across that window; a browser cannot). Document tokens live
 * in page memory; this host persists only handles and display metadata (W5 `handle-store.ts`). Copies of
 * unsaved text are the business of `web-recovery.ts`.
 */

// The parts of the File System Access API this host uses (Chromium; not in lib.dom yet).
type Permission = "granted" | "denied" | "prompt";
interface Handle extends FileSystemFileHandle {
  queryPermission?(options: { mode: "read" | "readwrite" }): Promise<Permission>;
  requestPermission?(options: { mode: "read" | "readwrite" }): Promise<Permission>;
}
interface PickerType { description: string; accept: Record<string, string[]> }
interface PickerWindow {
  showOpenFilePicker?(options: { multiple?: boolean; types?: PickerType[]; excludeAcceptAllOption?: boolean }): Promise<Handle[]>;
  showSaveFilePicker?(options: { suggestedName?: string; types?: PickerType[]; excludeAcceptAllOption?: boolean }): Promise<Handle>;
  showDirectoryPicker?(options: { id?: string; mode?: "read" | "readwrite" }): Promise<DirHandle>;
  launchQueue?: { setConsumer(consumer: (params: { files: readonly Handle[] }) => void): void };
}
const picker = (): PickerWindow => window as unknown as PickerWindow;

const MAX_BATCH_FILES = 32;
/** Patch shape rules mirrored from `linepatch.rs`: at most 256 patches, each expect/replace at most 65,536 Unicode code points. */
const MAX_PATCHES = 256;
const MAX_LINE_CHARS = 65_536;
function overLineCap(text: string): boolean {
  let count = 0;
  for (const _char of text) if (++count > MAX_LINE_CHARS) return true;
  return false;
}
const DOCUMENT_TYPES: PickerType[] = [
  { description: "Markdown", accept: { "text/markdown": [".md", ".markdown"] } },
  { description: "Data and text", accept: { "text/plain": [
    ".json", ".jsonc", ".jsonl", ".ndjson", ".txt", ".log", ".yaml", ".yml", ".toml", ".csv", ".tsv", ".html", ".htm",
    ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".rs", ".go", ".java", ".c", ".h", ".cc", ".cpp", ".hpp", ".cs",
    ".php", ".rb", ".kt", ".kts", ".swift", ".scala", ".sh", ".bash", ".zsh", ".ps1", ".sql", ".css", ".vue", ".svelte",
    ".graphql", ".gql", ".r", ".tex", ".latex", ".mk", ".tf", ".hcl", ".nginx", ".dockerfile", ".diff", ".patch",
    ".xml", ".srt", ".vtt", ".ipynb", ".env", ".ini", ".properties", ".conf",
  ] } },
  { description: "PDF", accept: { "application/pdf": [".pdf"] } },
];
/** PDFs (PDF_WORKBENCH.md, P1b): opened by handle, read on demand by `readPdf`, never decoded as text. */
const MAX_PDF_BYTES = 200_000_000;
const pdfBindings = new Map<string, { handle: Handle; size: number; modified: number; fileKey: string }>();

interface Binding {
  handle: Handle;
  size: number;
  /** Decoded text bytes, charged against the reader's aggregate memory limit. */
  textBytes: number;
  modified: number;
  digest: string;
  encoding: Encoding;
  eol: Eol;
  generation: number;
}
const bindings = new Map<string, Binding>();
const pending: Handle[] = [];
const pendingListeners = new Set<() => void>();
let saving = false;

function newToken(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, "0")).join("");
}

const isAbort = (error: unknown): boolean => error instanceof DOMException && error.name === "AbortError";
const isMissing = (error: unknown): boolean => error instanceof DOMException && error.name === "NotFoundError";

async function permitted(handle: Handle, mode: "read" | "readwrite"): Promise<boolean> {
  if (!handle.queryPermission) return true; // Engines without the permission model grant picked handles.
  if (await handle.queryPermission({ mode }) === "granted") return true;
  return await handle.requestPermission?.({ mode }) === "granted";
}

interface Snapshot { size: number; modified: number; bytes: Uint8Array; digest: string }
async function snapshot(handle: Handle, limit: number | null = null): Promise<Snapshot> {
  const file = await handle.getFile();
  if (file.size > MAX_FILE_BYTES || (limit !== null && limit + file.size > MAX_FILE_BYTES)) {
    throw new Error("This selection exceeds the 25 MB limit. Open fewer or smaller files.");
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  return { size: file.size, modified: file.lastModified, bytes, digest: await digestOf(bytes) };
}

/** Permission check without a prompt (startup restore): never calls `requestPermission`. */
async function queryOnly(handle: Handle): Promise<boolean> {
  if (!handle.queryPermission) return true; // Engines without the permission model grant picked handles.
  try { return await handle.queryPermission({ mode: "read" }) === "granted"; } catch { return false; }
}

/**
 * Bind an opened PDF to a new token. `fileKey` is that of an open PDF of this very file
 * (`isSameEntry`), or a new one. The map also yields entries added while it is walked and nothing
 * waits between the walk and the `set`, so two opens at once agree on the key.
 */
async function bindPdf(handle: Handle, size: number, modified: number): Promise<{ token: string; fileKey: string }> {
  const token = newToken();
  let fileKey = token;
  for (const binding of pdfBindings.values()) {
    try { if (await binding.handle.isSameEntry(handle)) { fileKey = binding.fileKey; break; } } catch { /* no identity: not the same */ }
  }
  pdfBindings.set(token, { handle, size, modified, fileKey });
  return { token, fileKey };
}

/** The token of an open document bound to this very file (`isSameEntry`), if any; a file without a handle has no identity. */
async function boundTo(handle: Handle): Promise<string | null> {
  for (const [token, binding] of bindings) {
    try { if (await binding.handle.isSameEntry(handle)) return token; } catch { /* no identity: not the same */ }
  }
  return null;
}

/**
 * Read one handle as a fresh bound document. `request` may prompt for permission (a picker,
 * drop, link or library click); `query` only checks an already granted permission and fails
 * for a prompt/denied handle, so automatic session restore can never raise a browser prompt.
 */
interface ReadOutcome {
  document: OpenBatch["documents"][number];
  /** Bytes charged against the 25 MB aggregate text limit: max(raw, decoded UTF-8); 0 for PDFs. */
  chargedBytes: number;
}

async function readOneWithCharge(handle: Handle, prompt: "request" | "query", limit: number | null = null): Promise<ReadOutcome> {
  if (handle.kind !== "file") throw new Error("Choose a regular file, not a folder or device.");
  if (/\.pdf$/i.test(handle.name)) {
    const allowed = prompt === "query" ? await queryOnly(handle) : await permitted(handle, "read");
    if (!allowed) {
      throw new Error(prompt === "query" ? "Open this file from the Library to grant access again."
        : "Could not read this file. Check that you have access.");
    }
    const file = await handle.getFile();
    if (file.size > MAX_PDF_BYTES) throw new Error("PDFs larger than 200 MB cannot be opened.");
    const head = new Uint8Array(await file.slice(0, 1028).arrayBuffer());
    if (!hasPdfSignature(head)) throw new Error("This file is not a PDF.");
    const { token, fileKey } = await bindPdf(handle, file.size, file.lastModified);
    return {
      document: { name: handle.name, text: "", bytes: file.size, token, path: handle.name, dir: "", encoding: "utf-8", eol: "none", kind: "pdf", fileKey },
      chargedBytes: 0,
    };
  }
  if (!documentExtension(handle.name)) {
    throw new Error("Only Markdown, PDF, data, text, HTML, source code, diff, XML, subtitle, notebook and config files are supported.");
  }
  const allowed = prompt === "query" ? await queryOnly(handle) : await permitted(handle, "read");
  if (!allowed) {
    throw new Error(prompt === "query" ? "Open this file from the Library to grant access again."
      : "Could not read this file. Check that you have access.");
  }
  const read = await snapshot(handle, limit);
  const { text, encoding, eol } = decodeText(read.bytes);
  const decodedBytes = new TextEncoder().encode(text).length;
  if (decodedBytes > MAX_FILE_BYTES || (limit !== null && limit + decodedBytes > MAX_FILE_BYTES)) {
    throw new Error("Decoded text exceeds the 25 MB limit. Open fewer or smaller files.");
  }
  const token = newToken();
  const bound = await boundTo(handle); // before this file's own binding exists
  bindings.set(token, { handle, size: read.size, textBytes: decodedBytes, modified: read.modified, digest: read.digest, encoding, eol, generation: 0 });
  return {
    document: { name: handle.name, text, bytes: read.size, token, path: handle.name, dir: "", encoding, eol, ...(bound ? { bound } : {}) },
    chargedBytes: Math.max(read.size, decodedBytes),
  };
}

async function readOne(handle: Handle, prompt: "request" | "query", limit: number | null = null): Promise<OpenBatch["documents"][number]> {
  return (await readOneWithCharge(handle, prompt, limit)).document;
}

/** Read handles as one batch, under the native read's file-type, count and size rules. */
async function readHandles(handles: readonly Handle[], options: { startedEpoch?: number; prompt?: "request" | "query"; recordRecent?: boolean } = {}): Promise<OpenBatch> {
  const batch: OpenBatch = { documents: [], errors: [], canceled: false };
  const opened: Handle[] = [];
  const record = options.recordRecent !== false;
  // Start reading the epoch alongside the files: reading picked handles never waits on the store first,
  // and the epoch still dates the start of the batch so a Clear before it is respected.
  const epoch = options.startedEpoch ?? (record && handles.length ? library.epoch() : 0);
  let total = 0;
  for (const handle of handles.slice(0, MAX_BATCH_FILES)) {
    try {
      const { document, chargedBytes } = await readOneWithCharge(handle, options.prompt ?? "request", documentExtension(handle.name) ? total : null);
      if (document.kind !== "pdf") total += chargedBytes;
      batch.documents.push(document);
      opened.push(handle);
    } catch (error) {
      batch.errors.push({ name: handle?.name ?? "Dropped file", message: error instanceof Error ? error.message : String(error) });
    }
  }
  if (handles.length > MAX_BATCH_FILES) {
    batch.errors.push({ name: "Extra files", message: `${handles.length - MAX_BATCH_FILES} more files were not opened. Open at most 32 files at once.` });
  }
  if (record && opened.length) {
    // Recording the Recent entry is best-effort and never blocks the opened document.
    void (async () => {
      const startedEpoch = await epoch;
      await library.recordOpened(opened.map(handle => ({ handle })), startedEpoch, false);
    })().catch(() => undefined);
  }
  return batch;
}

/**
 * Write `bytes` if the file still holds `expected` (a value captured when the caller started; `null`
 * expects no particular content) and `ours()` still holds right before the commit: a re-read or
 * patch that moved the binding meanwhile makes this write stale, never a write over its change.
 */
async function writeIfUnchanged(binding: Binding, expected: Readonly<Pick<Binding, "size" | "digest">> | null, bytes: Uint8Array,
  ours: () => boolean = () => true): Promise<{ ok: true; snapshot: Snapshot } | { ok: false; result: SaveResult }> {
  if (!await permitted(binding.handle, "readwrite")) return { ok: false, result: { outcome: "failed", code: "permission-denied" } };
  let current: File | null = null;
  try { current = await binding.handle.getFile(); }
  catch (error) {
    // With nothing expected (Save As, past the picker) there is nothing to compare: try the write.
    if (expected && !isMissing(error)) return { ok: false, result: { outcome: "conflict", reason: "locked" } };
    if (expected) return { ok: false, result: { outcome: "conflict", reason: "missing" } };
  }
  // The bytes decide, as natively: size first (cheap), then the digest, which catches an
  // equal-size edit with a restored time. A touched file with the same bytes is not a change.
  if (current && expected && (current.size !== expected.size
    || await digestOf(new Uint8Array(await current.arrayBuffer())) !== expected.digest)) {
    return { ok: false, result: { outcome: "conflict", reason: "changed" } };
  }
  if (!ours()) return { ok: false, result: { outcome: "failed", code: "stale" } };
  try {
    // Chromium writes to a temporary file and swaps it in on close; an abort leaves the original.
    const writable = await binding.handle.createWritable({ keepExistingData: false });
    try { await writable.write(bytes as Uint8Array<ArrayBuffer>); await writable.close(); }
    catch (error) { await writable.abort().catch(() => undefined); throw error; }
  } catch (error) {
    return { ok: false, result: isMissing(error) ? { outcome: "conflict", reason: "missing" } : { outcome: "failed", code: "write-failed" } };
  }
  // The bytes are on disk; the time is only a hint for following the file, so a failed stat is not a failed save.
  const modified = await binding.handle.getFile().then(file => file.lastModified, () => 0);
  return { ok: true, snapshot: { size: bytes.length, modified, bytes, digest: await digestOf(bytes) } };
}

/** Move the binding to the bytes just written; `eol` is what those bytes now use. */
function adopt(binding: Binding, written: Snapshot, eol: Eol): void {
  binding.size = written.size;
  binding.modified = written.modified;
  binding.digest = written.digest;
  binding.eol = eol;
}
/** An untitled or Markdown name saves as Markdown; a data or text name stays in that family. */
function familyOf(name: string): "markdown" | "data" {
  const extension = documentExtension(name);
  return extension === null || extension === "md" || extension === "markdown" ? "markdown" : "data";
}

/** A Save writes a mixed source as LF (after consent); every other style is kept. */
const savedEol = (eol: Eol): Eol => eol === "mixed" ? "lf" : eol;

function savedResult(token: string, binding: Binding): SaveResult {
  const { name } = binding.handle;
  return { outcome: "saved", token, generation: binding.generation, name, path: name, dir: "", encoding: binding.encoding, eol: binding.eol };
}

async function exclusive<T>(busy: T, run: () => Promise<T>): Promise<T> {
  if (saving) return busy;
  saving = true;
  try { return await run(); } finally { saving = false; }
}

function encodeFor(binding: Pick<Binding, "encoding" | "eol">, text: string, acceptLf: boolean): { bytes: Uint8Array } | { refused: SaveResult } {
  const encoded = encodeText(text, binding.encoding, binding.eol, acceptLf);
  if ("bytes" in encoded) return encoded;
  return { refused: encoded.error === "mixed-line-endings" ? { outcome: "mixed-line-endings" } : { outcome: "failed", code: "too-large" } };
}

// Granted folders (W4): relative links, imports, local images, templates and the project scan.
// Confinement is lexical relative to the granted handles; symlinks/junctions inside a granted
// folder cannot be detected through the File System Access API (see folders.ts / WEB_HOST.md).
const folders = createFolders({
  open: handles => readHandles(handles as Handle[]),
  handleOf: token => bindings.get(token)?.handle,
  pick: () => picker().showDirectoryPicker!({ id: "mdviewer-project", mode: "read" }),
});

// Session ownership across tabs (W5): each page holds a Web Lock for its lifetime; locks are
// released automatically when a tab closes or reloads, so stale owners are pruned without a
// heartbeat. Without Web Locks every stored owner is treated as live.
const TAB_LOCK_PREFIX = "mdviewer-tab:";
const sessionTabId = newToken();
interface WebLocks {
  request(name: string, callback: () => Promise<unknown>): Promise<unknown>;
  query(): Promise<{ held?: ReadonlyArray<{ name?: string | null }> }>;
}
function webLocks(): WebLocks | undefined {
  if (typeof navigator === "undefined") return undefined;
  const locks = (navigator as Navigator & { locks?: Partial<WebLocks> }).locks;
  return locks && typeof locks.request === "function" && typeof locks.query === "function" ? locks as WebLocks : undefined;
}
let sessionLock: Promise<void> | null = null;
function holdSessionLock(): Promise<void> {
  if (!sessionLock) {
    const locks = webLocks();
    sessionLock = locks
      ? new Promise<void>(resolve => {
        void locks.request(`${TAB_LOCK_PREFIX}${sessionTabId}`, () => {
          resolve();
          return new Promise<void>(() => {});
        }).catch(() => resolve());
      })
      : Promise.resolve();
  }
  return sessionLock;
}
async function liveSessionTabs(): Promise<ReadonlySet<string> | null> {
  const locks = webLocks();
  if (!locks) return null;
  await holdSessionLock();
  try {
    const live = new Set<string>([sessionTabId]);
    for (const lock of (await locks.query()).held ?? []) {
      const name = lock.name ?? "";
      if (!name.startsWith(TAB_LOCK_PREFIX)) continue;
      const id = name.slice(TAB_LOCK_PREFIX.length);
      if (/^[A-Za-z0-9_-]{1,128}$/.test(id)) live.add(id);
    }
    return live;
  } catch {
    return null;
  }
}

// The persisted library and session (W5): IndexedDB lazy store, handles and metadata only.
// Session restore and pin-by-token cover bound text documents; PDF tabs have their own token
// registry and stay out of the session/pin claim until the PDF workbench adds that contract.
const library = createBrowserLibrary({
  store: indexedDbStore(),
  folders,
  tabId: sessionTabId,
  liveTabs: liveSessionTabs,
  readHandle: handle => readOne(handle as Handle, "request"),
  restoreHandle: (handle, limit) => readOne(handle as Handle, "query", limit),
  openHandles: () => [...bindings.values()].map(binding => binding.handle),
  openBytes: () => [...bindings.values()].reduce((total, binding) => total + binding.textBytes, 0),
  tokenHandle: token => bindings.get(token)?.handle ?? null,
  releaseToken: token => { bindings.delete(token); pdfBindings.delete(token); },
});

export const browserHost: Host = {
  available: typeof picker().showOpenFilePicker === "function" && typeof picker().showSaveFilePicker === "function",

  async open() {
    // The epoch is captured after the picker returns (inside readHandles), so opening the
    // library store never delays the picker's user activation.
    let handles: Handle[];
    try { handles = await picker().showOpenFilePicker!({ multiple: true, types: DOCUMENT_TYPES }); }
    catch (error) { if (isAbort(error)) return { documents: [], errors: [], canceled: true }; throw error; }
    return readHandles(handles);
  },

  async takePending() {
    // Startup calls this even where File System Access is absent; never touch storage there.
    if (!browserHost.available) return { documents: [], errors: [], canceled: false };
    return readHandles(pending.splice(0));
  },

  openDropped(items) {
    type WithHandle = DataTransferItem & { getAsFileSystemHandle?(): Promise<FileSystemHandle | null> };
    const files = Array.from(items).filter(item => item.kind === "file") as WithHandle[];
    if (!browserHost.available || !files.length || !files.every(item => typeof item.getAsFileSystemHandle === "function")) return null;
    // Every handle (and the plain file, for an item without one) is taken now, inside the event:
    // drop items expire once the event ends, so neither call may wait for an await.
    const plain = files.map(item => { try { return item.getAsFile(); } catch { return null; } });
    const handles = Promise.all(files.map(item => {
      try { return item.getAsFileSystemHandle!().catch(() => null); } catch { return null; }
    }));
    return handles.then(async list => {
      const bound: Handle[] = [];
      const copies: File[] = [];
      list.forEach((handle, index) => {
        if (handle?.kind === "file" || handle?.kind === "directory") bound.push(handle as Handle);
        else if (plain[index]) copies.push(plain[index]);
      });
      // No item yielded a handle or a readable file: say so instead of opening nothing silently.
      if (!bound.length && !copies.length) {
        return { documents: [], errors: [{ name: "Dropped files", message: "The dropped files could not be read." }], canceled: false };
      }
      if (!copies.length) return readHandles(bound);
      if (!bound.length) return { copies };
      // Per item, not per drop: handled items stay bound, the rest open as copies beside them.
      return { copies, opened: await readHandles(bound) };
    });
  },

  async external(url) {
    window.open(url, "_blank", "noopener,noreferrer");
  },

  // No `save`: exports (PDF, Save a copy) stay ordinary browser downloads, as on the web today,
  // so an export can never be written over a bound document.

  patchDocument(token, patches: LinePatch[]): Promise<PatchResult> {
    // A writer like Save: a patch landing during a save (or a save during a patch) must
    // not move the binding under the other write and make it report
    // `revoked-after-write` for a write that landed.
    return exclusive<PatchResult>({ outcome: "failed", code: "busy" }, async () => {
      const binding = bindings.get(token);
      if (!binding) return { outcome: "failed", code: "revoked" };
      // The native count rule (`linepatch.rs`) applies before the file is even split.
      if (!patches.length || patches.length > MAX_PATCHES) return { outcome: "failed", code: "invalid" };
      for (let attempt = 0; attempt < 2; attempt++) {
        const generationAtRead = binding.generation;
        let read: Snapshot;
        try { read = await snapshot(binding.handle); }
        catch (error) { return { outcome: "failed", code: isMissing(error) ? "missing" : "unreadable" }; }
        let decoded: ReturnType<typeof decodeText>;
        try { decoded = decodeText(read.bytes); } catch { return { outcome: "failed", code: "encoding" }; }
        const lines = decoded.text.split(/\r\n|\r|\n/);
        // In-order validation, exactly as `linepatch.rs::apply`: each patch in turn is
        // shape-checked (a line break or NUL, or over the per-line cap, in expect or
        // replace; a line below 1), then placed only if its remembered line still holds
        // exactly `expect` and no earlier patch claimed that line. The first failure of
        // either kind decides the whole change, as natively.
        const claimed = new Set<number>();
        for (let index = 0; index < patches.length; index++) {
          const patch = patches[index]!;
          if (overLineCap(patch.expect) || overLineCap(patch.replace)
            || /[\n\r\0]/.test(patch.expect) || /[\n\r\0]/.test(patch.replace)
            || !Number.isInteger(patch.line) || patch.line < 1) {
            return { outcome: "failed", code: "invalid" };
          }
          if (claimed.has(patch.line) || lines[patch.line - 1] !== patch.expect) {
            return { outcome: "unplaced", index, text: decoded.text };
          }
          claimed.add(patch.line);
        }
        const text = applyPatches(decoded.text, patches);
        let bytes: Uint8Array;
        try { bytes = encodeRaw(text, decoded.encoding); } catch { return { outcome: "failed", code: "encoding" }; } // a lone surrogate
        if (bytes.length > MAX_FILE_BYTES) return { outcome: "failed", code: "too-large" };
        const ours = () => bindings.get(token) === binding && binding.generation === generationAtRead;
        const written = await writeIfUnchanged(binding, read, bytes, ours);
        if (!written.ok) {
          const overtaken = written.result.outcome === "conflict" ? written.result.reason === "changed"
            : written.result.outcome === "failed" && written.result.code === "stale";
          if (overtaken && attempt === 0) continue;
          return { outcome: "failed", code: patchFailure(written.result) };
        }
        if (bindings.get(token) !== binding) return { outcome: "failed", code: "revoked-after-write" };
        binding.encoding = decoded.encoding;
        adopt(binding, written.snapshot, detectEol(text));
        binding.textBytes = new TextEncoder().encode(text).length;
        binding.generation += 1;
        void library.touch([{ handle: binding.handle }]).catch(() => undefined);
        return { outcome: "saved", generation: binding.generation, text };
      }
      return { outcome: "failed", code: "conflict" };
    });
  },

  saveDocument(token, generation, text, acceptLf) {
    return exclusive<SaveResult>({ outcome: "failed", code: "busy" }, async () => {
      const binding = bindings.get(token);
      if (!binding) return { outcome: "failed", code: "revoked" };
      if (binding.generation !== generation) return { outcome: "failed", code: "stale" };
      const encoded = encodeFor(binding, text, acceptLf);
      if ("refused" in encoded) return encoded.refused;
      const { bytes } = encoded;
      const eol = binding.eol;
      // The revision this text was edited from, by value: a re-read that adopts an outside change
      // while this save waits must make the save stale, not become its baseline.
      const expected = { size: binding.size, digest: binding.digest };
      const ours = () => bindings.get(token) === binding && binding.generation === generation;
      const written = await writeIfUnchanged(binding, expected, bytes, ours);
      if (!written.ok) return written.result;
      if (bindings.get(token) !== binding || binding.generation !== generation) return { outcome: "failed", code: "revoked-after-write" };
      adopt(binding, written.snapshot, savedEol(eol));
      binding.textBytes = new TextEncoder().encode(text).length;
      binding.generation += 1;
      void library.touch([{ handle: binding.handle }]).catch(() => undefined);
      return savedResult(token, binding);
    });
  },

  saveDocumentAs(token, name, text, acceptLf) {
    return exclusive<SaveResult>({ outcome: "failed", code: "busy" }, async () => {
      const own = token ? bindings.get(token) : undefined;
      if (token && !own) return { outcome: "failed", code: "revoked" };
      const style = own ?? { encoding: "utf-8" as const, eol: "lf" as const };
      const encoded = encodeFor(style, text, acceptLf);
      if ("refused" in encoded) return encoded.refused;
      const { bytes } = encoded;
      // Like `export_destination`, the picker offers only the document's kind of extension.
      let handle: Handle;
      try {
        handle = await picker().showSaveFilePicker!({
          suggestedName: name, types: [DOCUMENT_TYPES[familyOf(name) === "markdown" ? 0 : 1]!], excludeAcceptAllOption: true,
        });
      } catch (error) { if (isAbort(error)) return { outcome: "canceled" }; throw error; }
      // The picker is the commit point. Chromium may already have created or emptied the chosen
      // file when it returns, so refusing now could leave an empty file where the user confirmed
      // a replacement: every refusal happens before the picker, and from here the text is written.
      // (Natively, Save As onto the document's own changed file is refused; here it replaces it.)
      const binding: Binding = { handle, size: 0, textBytes: 0, modified: 0, digest: "", encoding: style.encoding, eol: style.eol, generation: 0 };
      const written = await writeIfUnchanged(binding, null, bytes);
      if (!written.ok) return written.result;
      adopt(binding, written.snapshot, savedEol(style.eol));
      binding.textBytes = new TextEncoder().encode(text).length;
      // The document closed while the picker was open: the text is on disk, nothing is bound.
      if (token && bindings.get(token) !== own) return { outcome: "failed", code: "revoked-after-write" };
      if (token) bindings.delete(token);
      const next = newToken();
      bindings.set(next, binding);
      void library.touch([{ handle: binding.handle }]).catch(() => undefined);
      return savedResult(next, binding);
    });
  },

  async releaseDocument(token) {
    bindings.delete(token);
  },

  // This host has no native tail-read path (WebCrypto hashes whole bytes only), so it always
  // returns the full changed text; `tail` is accepted for the shared contract and ignored.
  async readDocument(token, adoptChange, seen): Promise<ReadResult> {
    const binding = bindings.get(token);
    if (!binding) return { outcome: "failed", code: "revoked" };
    // A writer (Save, Save As, patch) holds `exclusive` while it writes. A re-read that
    // adopted an outside change mid-write would move the generation under it and make
    // the landed write report `revoked-after-write`; report busy instead and let the
    // caller retry. A read that started before the writer began is still fenced by the
    // generation checks below.
    if (saving) return { outcome: "failed", code: "busy" };
    // A save, patch or other re-read can move the binding while this read is in flight; a read
    // that began before the move may hold older bytes and must not be adopted as newer (#256,
    // as `reload.rs` does). Retry it; after three tries report busy and change nothing.
    let read: Snapshot | null = null;
    for (let attempt = 0; attempt < 3 && !read; attempt++) {
      const before = binding.generation;
      let current: Snapshot;
      try { current = await snapshot(binding.handle); }
      catch (error) {
        if (isMissing(error)) {
          observed.set(token, "missing");
          return { outcome: "missing" };
        }
        return { outcome: "failed", code: "unreadable" };
      }
      if (bindings.get(token) !== binding) return { outcome: "failed", code: "revoked" };
      if (binding.generation === before || current.digest === binding.digest) read = current;
    }
    if (!read) return { outcome: "failed", code: "busy" };
    // A successful re-read settles the reported change; a failed one leaves the stamp
    // pending so the next look reports it again (the shell retries on that notification).
    observed.set(token, `${read.size}:${read.modified}`);
    if (read.digest === binding.digest) {
      binding.modified = read.modified; // A rewrite with the same bytes is not a change.
      if (binding.generation === seen) return { outcome: "unchanged" };
      const text = adoptChange ? safeDecode(read.bytes) : null;
      return { outcome: "changed", text, generation: binding.generation, encoding: binding.encoding, eol: binding.eol };
    }
    if (!adoptChange) return { outcome: "changed", text: null, generation: binding.generation, encoding: binding.encoding, eol: binding.eol };
    let decoded: ReturnType<typeof decodeText>;
    try { decoded = decodeText(read.bytes); } catch { return { outcome: "failed", code: "unreadable" }; }
    Object.assign(binding, { size: read.size, textBytes: new TextEncoder().encode(decoded.text).length, modified: read.modified, digest: read.digest, encoding: decoded.encoding, eol: decoded.eol });
    binding.generation += 1;
    return { outcome: "changed", text: decoded.text, generation: binding.generation, encoding: binding.encoding, eol: binding.eol };
  },

  library: {
    // Without File System Access (Firefox/Safari) no database is opened and the Library stays empty;
    // the shell does not advertise these commands there.
    list: async () => browserHost.available ? library.list() : { recent: [], pinned: [], projects: [] },
    scan: id => browserHost.available ? library.scan(id) : Promise.reject(new Error("This project is no longer in the library.")),
    open: async id => {
      if (!browserHost.available) throw new Error("This library entry is no longer available.");
      return library.open(id);
    },
    pinDocument: async token => browserHost.available ? library.pinDocument(token) : false,
    pinEntry: async id => browserHost.available ? library.pinEntry(id) : false,
    unpin: async id => { if (browserHost.available) await library.unpin(id); else folders.remove(id); },
    forget: async id => { if (browserHost.available) await library.forget(id); },
    markSeen: async id => { if (browserHost.available) await library.markSeen(id); },
    markSeenMany: async ids => { if (browserHost.available) await library.markSeenMany(ids); },
    addProject: async () => browserHost.available ? library.addProject() : null,
    clear: async () => { if (browserHost.available) await library.clear(); else folders.clear(); },
    readTemplate: id => folders.readTemplate(id),
  },
  openRelative: (token, href) => folders.openRelative(token, href),
  readAsset: (token, src) => folders.readAsset(token, src),
  async readPdf(token) {
    const binding = pdfBindings.get(token);
    if (!binding) throw new Error("revoked");
    const file = await binding.handle.getFile();
    // The file must still be the one that was opened (no digest here: comparing size and time
    // avoids reading 200 MB twice; the native host compares a digest).
    if (file.size !== binding.size || file.lastModified !== binding.modified) throw new Error("changed");
    return new Uint8Array(await file.arrayBuffer());
  },
  async releasePdf(token) {
    pdfBindings.delete(token);
  },
  session: {
    record: async (tokens, active) => { if (browserHost.available) await library.session.record(tokens, active); },
    restore: async () => browserHost.available ? library.session.restore() : { documents: [], errors: [], canceled: false },
    setting: async restore => browserHost.available ? library.session.setting(restore) : { restore: false, persisted: false },
  },
  async onFilesChanged(callback) {
    changeListeners.add(callback);
    watch();
    return () => { changeListeners.delete(callback); watch(); };
  },
  async onPending(callback) {
    pendingListeners.add(callback);
    return () => { pendingListeners.delete(callback); };
  },
  recovery: createWebRecovery(),
  async onClose(_canClose, beforeClose = async () => {}) {
    // The browser owns closing; the page's beforeunload guard asks about unsaved text.
    const hide = (): void => { void beforeClose().catch(() => undefined); };
    window.addEventListener("pagehide", hide);
    return () => window.removeEventListener("pagehide", hide);
  },
};

function patchFailure(result: SaveResult): string {
  if (result.outcome === "failed") return result.code;
  if (result.outcome === "conflict") return result.reason === "missing" ? "missing" : result.reason === "locked" ? "unreadable" : "conflict";
  return "conflict";
}

/**
 * Follow the file (web parity W3). A browser has no file watcher, so while the tab is visible the
 * host looks at each open bound document's size and last-modified time at most once a second and
 * reports the tokens whose stamp moved; the shell then re-reads them through `readDocument`, exactly
 * as it does for the native watcher. Only open documents, never a folder; nothing while hidden.
 */
const changeListeners = new Set<(tokens: string[]) => void>();
const observed = new Map<string, string>();
let timer: ReturnType<typeof setInterval> | null = null;
let looking = false;
const FOLLOW_INTERVAL_MS = 1000;

function watch(): void {
  if (changeListeners.size && !timer) {
    timer = setInterval(() => { void look(); }, FOLLOW_INTERVAL_MS);
    document.addEventListener("visibilitychange", look);
  } else if (!changeListeners.size && timer) {
    clearInterval(timer);
    timer = null;
    document.removeEventListener("visibilitychange", look);
  }
}

async function look(): Promise<void> {
  if (looking || document.visibilityState === "hidden") return;
  looking = true;
  try {
    const changed: string[] = [];
    for (const [token, binding] of [...bindings]) {
      let stamp: string;
      try {
        const file = await binding.handle.getFile();
        stamp = `${file.size}:${file.lastModified}`;
      } catch (error) {
        if (!isMissing(error)) continue; // unreadable now (permission, a lock): ask again next time
        stamp = "missing";
      }
      // First sight compares with what the document read, so a change since opening is reported.
      // `observed` advances only when readDocument settles it, so a failed re-read is retried.
      const before = observed.get(token) ?? `${binding.size}:${binding.modified}`;
      if (stamp !== before && bindings.has(token)) changed.push(token);
    }
    for (const token of observed.keys()) if (!bindings.has(token)) observed.delete(token);
    if (changed.length) for (const listener of changeListeners) listener(changed);
  } finally {
    looking = false;
  }
}

function safeDecode(bytes: Uint8Array): string | null {
  try { return decodeText(bytes).text; } catch { return null; }
}

// Files the installed app was launched with (PWA `file_handlers`).
picker().launchQueue?.setConsumer(params => {
  if (!params.files.length) return;
  pending.push(...params.files);
  for (const listener of pendingListeners) listener();
});
