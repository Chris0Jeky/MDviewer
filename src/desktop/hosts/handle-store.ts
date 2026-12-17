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

export interface StoredFile {
  id: string;
  handle: FileSystemFileHandle;
  name: string;
  dir: string;
  path: string;
  at: number;
  /** Present when the file lives inside a granted project (seeds stable scan ids and seen marks). */
  projectId?: string;
  relative?: string;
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
  recent: StoredFile[];
  pinned: StoredFile[];
  projects: StoredProject[];
  seen: StoredSeen[];
  session: StoredFile[];
  restoreOff: boolean;
}

export interface StoreSnapshot {
  state: StoredState;
  revision: number;
}

export interface LibraryStore {
  /** False when IndexedDB is not available (the coordinator then stays in memory). */
  readonly persistent: boolean;
  read(): Promise<StoreSnapshot>;
  /** Compare-and-swap by revision; false when another writer moved it first. */
  write(expectedRevision: number, state: StoredState): Promise<boolean>;
}

export function emptyState(): StoredState {
  return {
    version: STORE_VERSION, clearEpoch: 0, recent: [], pinned: [], projects: [], seen: [], session: [], restoreOff: false,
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

function cleanFile(raw: unknown): StoredFile | null {
  if (!raw || typeof raw !== "object") return null;
  const item = raw as Partial<StoredFile>;
  if (!isFileHandle(item.handle) || typeof item.id !== "string" || !item.id) return null;
  const file: StoredFile = {
    id: item.id,
    handle: item.handle,
    name: typeof item.name === "string" && item.name ? item.name : item.handle.name,
    dir: typeof item.dir === "string" ? item.dir : "",
    path: typeof item.path === "string" && item.path ? item.path : item.handle.name,
    at: finiteAt(item.at),
  };
  if (typeof item.projectId === "string" && item.projectId && typeof item.relative === "string" && item.relative) {
    file.projectId = item.projectId;
    file.relative = item.relative;
  }
  return file;
}

function cleanProject(raw: unknown): StoredProject | null {
  if (!raw || typeof raw !== "object") return null;
  const item = raw as Partial<StoredProject>;
  if (!isDirHandle(item.handle) || typeof item.id !== "string" || !item.id) return null;
  return { id: item.id, handle: item.handle, name: typeof item.name === "string" && item.name ? item.name : item.handle.name, at: finiteAt(item.at) };
}

function cleanSeen(raw: unknown): StoredSeen | null {
  if (!raw || typeof raw !== "object") return null;
  const item = raw as Partial<StoredSeen>;
  if (typeof item.key !== "string" || !item.key) return null;
  return { key: item.key, at: finiteAt(item.at) };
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

/** Keep only known handle/metadata fields, drop malformed records and re-apply the caps. */
export function sanitizeState(raw: unknown): StoredState {
  const state = raw && typeof raw === "object" ? raw as Partial<StoredState> : {};
  return {
    version: STORE_VERSION,
    clearEpoch: typeof state.clearEpoch === "number" && Number.isFinite(state.clearEpoch) && state.clearEpoch >= 0
      ? Math.floor(state.clearEpoch) : 0,
    recent: cleanList(state.recent, cleanFile, MAX_RECENT, entry => entry.id),
    pinned: cleanList(state.pinned, cleanFile, MAX_PINS, entry => entry.id),
    projects: cleanList(state.projects, cleanProject, MAX_PROJECTS, entry => entry.id),
    seen: cleanList(state.seen, cleanSeen, MAX_SEEN, entry => entry.key),
    session: cleanList(state.session, cleanFile, MAX_SESSION, entry => entry.id),
    restoreOff: state.restoreOff === true,
  };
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
      return new Promise<StoreSnapshot>((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, "readonly");
        const get = tx.objectStore(STORE_NAME).get(RECORD_KEY);
        get.onsuccess = () => {
          const record = get.result as Record | undefined;
          if (!record) { resolve({ state: emptyState(), revision: 0 }); return; }
          const revision = typeof record.revision === "number" && Number.isFinite(record.revision) && record.revision >= 0
            ? Math.floor(record.revision) : 0;
          resolve({ state: sanitizeState(record.state), revision });
        };
        get.onerror = () => reject(get.error ?? new Error("The library could not be read."));
        tx.onabort = () => reject(tx.error ?? new Error("The library could not be read."));
      });
    },
    async write(expectedRevision, state) {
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
          store.put({ revision: expectedRevision + 1, state: sanitizeState(state) }, RECORD_KEY);
        };
        get.onerror = () => reject(get.error ?? new Error("The library could not be saved."));
        tx.oncomplete = () => resolve(written);
        tx.onerror = () => reject(tx.error ?? new Error("The library could not be saved."));
        tx.onabort = () => reject(tx.error ?? new Error("The library could not be saved."));
      });
    },
  };
}
