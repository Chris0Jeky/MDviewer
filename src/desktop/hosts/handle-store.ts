/**
 * The browser handle store (web parity W5): one IndexedDB record holds the library metadata
 * and File System Access handles. Only handles and display metadata (names, relative paths,
 * timestamps, seen stamps, session entries, the reopen preference) are stored: never document
 * text, bytes, digests, sizes, encodings or other content-derived state. The database is opened
 * lazily on the first library or session call, never at module load; without IndexedDB the
 * store is unavailable and the host degrades to memory for the session.
 */
export const DB_NAME = "mdviewer.library.v1";
export const STORE_NAME = "state";
export const RECORD_KEY = "library";
export const STORE_VERSION = 1;

export const MAX_RECENT = 500;
export const MAX_PINS = 64;
export const MAX_PROJECTS = 64;
export const MAX_SEEN = 5_000;
export const MAX_SESSION = 32;
const MAX_OWNERS = 64;

export interface StoredFile {
  id: string;
  handle: FileSystemFileHandle;
  name: string;
  dir: string;
  path: string;
  at: number;
  /** Random per-handle tag shared by every stored entry for the same handle (sanitize reconciliation). */
  handleKey?: string;
  /** Present when the file lives inside a granted project (seeds stable scan ids and seen marks). */
  projectId?: string;
  relative?: string;
  /** Session entries only: ephemeral owner-tab ids that currently have this file open. */
  owners?: string[];
}

export interface StoredProject {
  id: string;
  handle: FileSystemDirectoryHandle;
  name: string;
  at: number;
}

export interface StoredSeen {
  key: string;
  at: number;
}

export interface StoredState {
  version: typeof STORE_VERSION;
  /** Bumped by every Clear so an open or record started before it cannot write back. */
  clearEpoch: number;
  /** Bumped whenever the stored session is emptied (Clear or reopen-off), invalidating carried entries. */
  sessionEpoch: number;
  recent: StoredFile[];
  pinned: StoredFile[];
  projects: StoredProject[];
  seen: StoredSeen[];
  session: StoredFile[];
  /** The session entry (by id) that was shown last; absent when it is the first. */
  sessionActive?: string;
  restoreOff: boolean;
}

export interface StoreSnapshot {
  state: StoredState;
  revision: number;
}

export interface LibraryStore {
  /** False when IndexedDB is not available (the coordinator then stays in memory). */
  readonly persistent: boolean;
  /** Returns a sanitized snapshot (`sanitizeState` runs in the store, once per read). */
  read(): Promise<StoreSnapshot>;
  /** Sanitizes and writes with compare-and-swap by revision; false when another writer moved it first. */
  write(expectedRevision: number, state: StoredState): Promise<boolean>;
}

export function emptyState(): StoredState {
  return {
    version: STORE_VERSION, clearEpoch: 0, sessionEpoch: 0, recent: [], pinned: [], projects: [], seen: [], session: [], restoreOff: false,
  };
}

const isFileHandle = (value: unknown): value is FileSystemFileHandle => {
  const handle = value as Partial<FileSystemFileHandle> | null;
  return !!handle && typeof handle === "object" && handle.kind === "file" && typeof handle.name === "string" && typeof handle.getFile === "function";
};
const isDirHandle = (value: unknown): value is FileSystemDirectoryHandle => {
  const handle = value as Partial<FileSystemDirectoryHandle> | null;
  return !!handle && typeof handle === "object" && handle.kind === "directory" && typeof handle.name === "string" && typeof handle.entries === "function";
};
const finiteAt = (value: unknown): number => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
const MAX_ID = 128;
const MAX_NAME = 1024;
const MAX_PATH = 4096;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

const bounded = (value: unknown, fallback: string, max: number): string => {
  const text = typeof value === "string" && value ? value : fallback;
  return text.slice(0, max);
};

/** A stored relative path is display/seed metadata: plain `/` segments with no climbs or drive syntax. */
function safeRelative(value: unknown): string | null {
  if (typeof value !== "string" || !value || value.length > MAX_PATH) return null;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(value) || value.includes("\\") || value.startsWith("/") || value.includes(":")) return null;
  const parts = value.split("/");
  if (parts.some(part => part === "" || part === "." || part === "..")) return null;
  return value;
}

function cleanFile(raw: unknown, projectIds: ReadonlySet<string>, allowOwners = false): StoredFile | null {
  if (!raw || typeof raw !== "object") return null;
  const item = raw as Partial<StoredFile>;
  if (!isFileHandle(item.handle) || typeof item.id !== "string" || !ID_PATTERN.test(item.id)) return null;
  const handleName = item.handle.name.slice(0, MAX_NAME);
  const file: StoredFile = {
    id: item.id,
    handle: item.handle,
    name: bounded(item.name, handleName, MAX_NAME),
    dir: bounded(item.dir, "", MAX_PATH),
    path: bounded(item.path, handleName, MAX_PATH),
    at: finiteAt(item.at),
  };
  if (typeof item.handleKey === "string" && ID_PATTERN.test(item.handleKey)) file.handleKey = item.handleKey;
  // A file's project scope is valid only while that project exists; unpinned-project entries keep
  // their display metadata but no live scope, so opens cannot stamp seen marks for a dead project.
  if (typeof item.projectId === "string" && projectIds.has(item.projectId)) {
    const relative = safeRelative(item.relative);
    if (relative) {
      file.projectId = item.projectId;
      file.relative = relative;
    }
  }
  if (allowOwners && Array.isArray(item.owners)) {
    const owners: string[] = [];
    for (const owner of item.owners) {
      if (typeof owner === "string" && ID_PATTERN.test(owner) && !owners.includes(owner)) owners.push(owner);
      if (owners.length >= MAX_OWNERS) break;
    }
    if (owners.length) file.owners = owners;
  }
  return file;
}

function cleanProject(raw: unknown): StoredProject | null {
  if (!raw || typeof raw !== "object") return null;
  const item = raw as Partial<StoredProject>;
  if (!isDirHandle(item.handle) || typeof item.id !== "string" || !ID_PATTERN.test(item.id)) return null;
  const handleName = item.handle.name.slice(0, MAX_NAME);
  return { id: item.id, handle: item.handle, name: bounded(item.name, handleName, MAX_NAME), at: finiteAt(item.at) };
}

function cleanSeen(raw: unknown, projectIds: ReadonlySet<string>): StoredSeen | null {
  if (!raw || typeof raw !== "object") return null;
  const item = raw as Partial<StoredSeen>;
  if (typeof item.key !== "string" || !item.key.startsWith("p:") || item.key.length > MAX_PATH + MAX_ID + 4) return null;
  const rest = item.key.slice(2);
  const colon = rest.indexOf(":");
  if (colon <= 0) return null;
  const projectId = rest.slice(0, colon);
  const relative = rest.slice(colon + 1);
  if (!projectIds.has(projectId) || !safeRelative(relative) || relative !== relative.toLowerCase()) return null;
  // A future stamp (corrupt or from a clock that moved back) would hide every later change.
  return { key: item.key, at: Math.min(finiteAt(item.at), Date.now()) };
}

function cleanList<T>(raw: unknown, clean: (value: unknown) => T | null, cap: number, key: (value: T) => string): T[] {
  if (!Array.isArray(raw)) return [];
  const out: T[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const cleaned = clean(item);
    if (!cleaned) continue;
    const id = key(cleaned);
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(cleaned);
    if (out.length >= cap) break;
  }
  return out;
}

async function sameHandle(a: FileSystemFileHandle, b: FileSystemFileHandle): Promise<boolean> {
  if (a === b) return true;
  try {
    const compare = (a as FileSystemFileHandle & { isSameEntry?(other: FileSystemFileHandle): Promise<boolean> }).isSameEntry;
    return typeof compare === "function" && await compare.call(a, b) === true;
  } catch {
    return false;
  }
}

interface CanonicalHandle { id: string; handle: FileSystemFileHandle; tag: string }
const newHandleKey = (): string =>
  Array.from(crypto.getRandomValues(new Uint8Array(12)), byte => byte.toString(16).padStart(2, "0")).join("");

/**
 * Give every occurrence of one entry one canonical id and handle reference, using real handle
 * identity. Entries written by the coordinator carry `handleKey` (one random tag per handle, shared
 * across lists), so distinct same-named files need no pairwise `isSameEntry` calls; legacy or
 * hand-written entries without a tag fall back to real identity comparison.
 */
async function reconcileHandles(state: StoredState): Promise<StoredState> {
  const byId = new Map<string, CanonicalHandle>();
  const byRef = new Map<FileSystemFileHandle, CanonicalHandle>();
  const byTag = new Map<string, CanonicalHandle>();
  const buckets = new Map<string, CanonicalHandle[]>();
  const bucketKey = (handle: FileSystemFileHandle): string => `${handle.kind}\u0000${handle.name}`;
  const tagKey = (handle: FileSystemFileHandle, tag: string): string => `${bucketKey(handle)}\u0000${tag}`;
  const remember = (canonical: CanonicalHandle): void => {
    byId.set(canonical.id, canonical);
    byRef.set(canonical.handle, canonical);
    byTag.set(tagKey(canonical.handle, canonical.tag), canonical);
    const key = bucketKey(canonical.handle);
    const bucket = buckets.get(key);
    if (bucket) bucket.push(canonical); else buckets.set(key, [canonical]);
  };
  const reconcileList = async (list: StoredFile[]): Promise<StoredFile[]> => {
    const out: StoredFile[] = [];
    const listed = new Set<CanonicalHandle>();
    for (const entry of list) {
      let canonical = byId.get(entry.id);
      if (canonical) {
        // Same id must name the same underlying entry; a colliding different handle (even with the
        // same file name) is dropped instead of aliasing two entries under one id.
        if (!await sameHandle(canonical.handle, entry.handle)) continue;
      } else {
        let tag = entry.handleKey;
        if (tag) {
          const tagged = byTag.get(tagKey(entry.handle, tag));
          if (tagged) {
            if (await sameHandle(tagged.handle, entry.handle)) canonical = tagged;
            else tag = newHandleKey(); // a colliding tag on a different handle gets its own key
          }
        } else {
          // Legacy entry without a tag: find its canonical handle by real identity, checking only
          // entries that share its kind and name.
          canonical = byRef.get(entry.handle);
          if (!canonical) {
            for (const candidate of buckets.get(bucketKey(entry.handle)) ?? []) {
              if (await sameHandle(candidate.handle, entry.handle)) { canonical = candidate; break; }
            }
          }
          tag = canonical?.tag;
        }
        if (!canonical) {
          canonical = { id: entry.id, handle: entry.handle, tag: tag ?? newHandleKey() };
          remember(canonical);
        }
      }
      // The same handle listed twice in one list is one entry (first wins); across lists it
      // shares the canonical id, handle reference and tag.
      if (listed.has(canonical)) continue;
      listed.add(canonical);
      out.push(entry.id === canonical.id && entry.handle === canonical.handle && entry.handleKey === canonical.tag
        ? entry : { ...entry, id: canonical.id, handle: canonical.handle, handleKey: canonical.tag });
    }
    return out;
  };
  const recent = await reconcileList(state.recent);
  const pinned = await reconcileList(state.pinned);
  const session = await reconcileList(state.session);
  return { ...state, recent, pinned, session };
}

/**
 * Keep only known handle/metadata fields, drop malformed records and re-apply the caps. File ids
 * are canonical across Recent, Pinned and Session: the same handle (checked with `isSameEntry`,
 * including structured-clone handle instances) shares one id and canonical handle reference, one
 * list keeps the first occurrence of a handle, and an id collision with a different handle or a
 * project id is dropped; file scopes must name a surviving project and a safe relative path;
 * seen keys must belong to a surviving project and carry a past stamp.
 */
export async function sanitizeState(raw: unknown): Promise<StoredState> {
  const state = raw && typeof raw === "object" ? raw as Partial<StoredState> : {};
  const projects = cleanList(state.projects, cleanProject, MAX_PROJECTS, entry => entry.id);
  const projectIds = new Set(projects.map(project => project.id));
  const cleanFiles = (rawList: unknown, cap: number, allowOwners: boolean): StoredFile[] => {
    if (!Array.isArray(rawList)) return [];
    const out: StoredFile[] = [];
    const ids = new Set<string>();
    for (const item of rawList) {
      const cleaned = cleanFile(item, projectIds, allowOwners);
      if (!cleaned || ids.has(cleaned.id) || projectIds.has(cleaned.id)) continue;
      ids.add(cleaned.id);
      out.push(cleaned);
      if (out.length >= cap) break;
    }
    return out;
  };
  const structural: StoredState = {
    version: STORE_VERSION,
    clearEpoch: typeof state.clearEpoch === "number" && Number.isFinite(state.clearEpoch) && state.clearEpoch >= 0
      ? Math.floor(state.clearEpoch) : 0,
    sessionEpoch: typeof state.sessionEpoch === "number" && Number.isFinite(state.sessionEpoch) && state.sessionEpoch >= 0
      ? Math.floor(state.sessionEpoch) : 0,
    recent: cleanFiles(state.recent, MAX_RECENT, false),
    pinned: cleanFiles(state.pinned, MAX_PINS, false),
    projects,
    seen: cleanList(state.seen, item => cleanSeen(item, projectIds), MAX_SEEN, entry => entry.key),
    session: cleanFiles(state.session, MAX_SESSION, true),
    restoreOff: state.restoreOff === true,
  };
  if (structural.session.some(entry => entry.id === state.sessionActive)) structural.sessionActive = state.sessionActive!;
  return reconcileHandles(structural);
}

interface Record {
  revision: number;
  state: unknown;
}

const unavailable = (): Error => new Error("IndexedDB is not available.");

export function indexedDbStore(factory: IDBFactory | undefined = typeof indexedDB === "undefined" ? undefined : indexedDB): LibraryStore {
  let opening: Promise<IDBDatabase> | null = null;
  const open = (): Promise<IDBDatabase> => {
    if (!factory) return Promise.reject(unavailable());
    if (!opening) {
      const request = factory.open(DB_NAME, 1);
      const promise = new Promise<IDBDatabase>((resolve, reject) => {
        request.onupgradeneeded = () => {
          const db = request.result;
          if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME);
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error ?? new Error("The library store could not be opened."));
        request.onblocked = () => reject(new Error("The library store is blocked by another tab."));
      });
      opening = promise;
      promise.catch(() => { if (opening === promise) opening = null; });
    }
    return opening;
  };

  return {
    persistent: !!factory,
    async read() {
      const db = await open();
      const raw = await new Promise<Record | undefined>((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, "readonly");
        const get = tx.objectStore(STORE_NAME).get(RECORD_KEY);
        get.onsuccess = () => resolve(get.result as Record | undefined);
        get.onerror = () => reject(get.error ?? new Error("The library could not be read."));
        tx.onabort = () => reject(tx.error ?? new Error("The library could not be read."));
      });
      if (!raw) return { state: emptyState(), revision: 0 };
      const revision = typeof raw.revision === "number" && Number.isFinite(raw.revision) && raw.revision >= 0
        ? Math.floor(raw.revision) : 0;
      return { state: await sanitizeState(raw.state), revision };
    },
    async write(expectedRevision, state) {
      const clean = await sanitizeState(state);
      const db = await open();
      return new Promise<boolean>((resolve, reject) => {
        let written = false;
        const tx = db.transaction(STORE_NAME, "readwrite");
        const store = tx.objectStore(STORE_NAME);
        const get = store.get(RECORD_KEY);
        get.onsuccess = () => {
          const record = get.result as Record | undefined;
          const revision = record && typeof record.revision === "number" && Number.isFinite(record.revision) && record.revision >= 0
            ? Math.floor(record.revision) : 0;
          if (record && revision !== expectedRevision) return;
          if (!record && expectedRevision !== 0) return;
          written = true;
          store.put({ revision: expectedRevision + 1, state: clean }, RECORD_KEY);
        };
        get.onerror = () => reject(get.error ?? new Error("The library could not be saved."));
        tx.oncomplete = () => resolve(written);
        tx.onerror = () => reject(tx.error ?? new Error("The library could not be saved."));
        tx.onabort = () => reject(tx.error ?? new Error("The library could not be saved."));
      });
    },
  };
}
