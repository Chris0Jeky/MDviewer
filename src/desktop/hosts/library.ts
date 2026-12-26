import type { LibraryEntry, LibraryView, OpenBatch, ProjectScan } from "../native";
import {
  emptyState, MAX_PINS, MAX_PROJECTS, MAX_RECENT, MAX_SEEN, MAX_SESSION,
  type LibraryStore, type StoredFile, type StoredProject, type StoredState,
} from "./handle-store";
import type { FolderProject, ScannedInfo, ScanSeeds } from "./folders";

/**
 * The browser library and session coordinator (web parity W5). Mirrors the native store rules
 * in `src-tauri/src/library.rs` and `commands/library.rs` over the handle store: Recent, Pinned,
 * Projects, seen marks, Activity and session restore. Only handles and display metadata are
 * written; content never reaches the store. Automatic restore only queries permission (never
 * prompts); user actions may request it. Mutations are serialized in-page and compare-and-swap
 * on the stored revision so a Clear in another tab is not undone by an in-flight open.
 */
const NOT_SAVED = "The library file could not be saved, so this change lasts only until MDviewer closes.";
const CLEAR_FAILED = "The library could not be cleared. Check that the browser allows site storage.";

const errorMessage = (error: unknown): string => error instanceof Error ? error.message : String(error);

async function sameEntry(a: FileSystemHandle | undefined, b: FileSystemHandle | undefined): Promise<boolean> {
  if (!a || !b || a.kind !== b.kind) return false;
  if (a === b) return true;
  try {
    const compare = (a as FileSystemHandle & { isSameEntry?(other: FileSystemHandle): Promise<boolean> }).isSameEntry;
    return typeof compare === "function" && await compare.call(a, b) === true;
  } catch {
    return false;
  }
}

export interface LibraryFolders {
  sync(projects: ReadonlyArray<FolderProject>): void;
  clear(): void;
  remove(id: string): void;
  has(id: string): boolean;
  add(): Promise<string | null>;
  projectInfo(id: string): FolderProject | undefined;
  fileInfo(id: string): ScannedInfo | undefined;
  locateHandle(handle: FileSystemFileHandle): Promise<{ projectId: string; projectName: string; relative: string } | null>;
  scan(id: string, seeds?: ScanSeeds): Promise<ProjectScan>;
  readTemplate(id: string): Promise<{ name: string; text: string }>;
  list(): LibraryEntry[];
}

export interface OpenedInput {
  handle: FileSystemFileHandle;
  /** Canonical id to keep when no stored entry names this handle yet (a scanned Library open). */
  id?: string;
  scope?: { projectId: string; relative: string; projectName?: string } | null;
}

export interface BrowserLibraryDeps {
  store: LibraryStore;
  folders: LibraryFolders;
  now?: () => number;
  newId?: () => string;
  /** Stable per-page owner id for session entries (generated when omitted). */
  tabId?: string;
  /** Live owner-tab ids for this origin; null or omitted treats every stored owner as live. */
  liveTabs?: () => Promise<ReadonlySet<string> | null>;
  /** Open a handle as a fresh bound document, requesting permission (a click or picker). */
  readHandle(handle: FileSystemFileHandle): Promise<OpenBatch["documents"][number]>;
  /**
   * Reopen a persisted handle at startup: query permission only, never request it. `limit` is
   * the batch text size already reopened, so the host enforces the aggregate 25 MB limit before
   * reading or decoding more.
   */
  restoreHandle(handle: FileSystemFileHandle, limit: number | null): Promise<OpenBatch["documents"][number]>;
  /** Handles of the session-managed documents currently open in this tab. */
  openHandles(): FileSystemFileHandle[];
  /** Decoded text bytes of the session-managed documents already open in this tab. */
  openBytes?(): number;
  /** The bound handle behind a session-managed document token, if any. */
  tokenHandle(token: string): FileSystemFileHandle | null;
  /** Drop a bound document token whose restore was overtaken by a Clear or reopen-off. */
  releaseToken(token: string): void;
}

interface Change<T> { changed: boolean; value: T }

function cloneState(state: StoredState): StoredState {
  return {
    ...state,
    recent: state.recent.map(entry => ({ ...entry })),
    pinned: state.pinned.map(entry => ({ ...entry })),
    projects: state.projects.map(entry => ({ ...entry })),
    seen: state.seen.map(entry => ({ ...entry })),
    session: state.session.map(entry => ({ ...entry, ...(entry.owners ? { owners: [...entry.owners] } : {}) })),
  };
}

const timeOf = (): number => Date.now();
const idOf = (): string => Array.from(crypto.getRandomValues(new Uint8Array(12)), byte => byte.toString(16).padStart(2, "0")).join("");
const seenKey = (projectId: string, relative: string): string => `p:${projectId}:${relative.toLowerCase()}`;

export function createBrowserLibrary(deps: BrowserLibraryDeps) {
  const store = deps.store;
  const folders = deps.folders;
  const now = deps.now ?? timeOf;
  const newId = deps.newId ?? idOf;
  const tabId = deps.tabId ?? idOf();

  let memory: StoredState = emptyState();
  let revision = 0;
  let writable = true;
  let dirty = false;
  let initial: Promise<void> | null = null;
  /** Carried session entries restore could not reopen yet, captured under the carried epochs. */
  let unrestored: StoredFile[] = [];
  let carriedEpoch = 0;
  let carriedSessionEpoch = 0;
  /** Session entries this tab restored or recorded as open; closing one removes it from the session. */
  let ownedOpen: StoredFile[] = [];
  let queue: Promise<unknown> = Promise.resolve();

  function serial<T>(task: () => Promise<T>): Promise<T> {
    const result = queue.then(task, task);
    queue = result.then(() => undefined, () => undefined);
    return result;
  }

  const folderProjects = (state: StoredState): FolderProject[] =>
    state.projects.map(project => ({ id: project.id, handle: project.handle, at: project.at }));

  function apply(state: StoredState, rev: number, first: boolean): void {
    memory = state;
    revision = rev;
    // Every adopted state (including another tab's projects) keeps the folder resolver in step,
    // so a project that appears after load can be scanned without a reload.
    folders.sync(folderProjects(memory));
    if (first) {
      unrestored = memory.session.slice();
      carriedEpoch = memory.clearEpoch;
      carriedSessionEpoch = memory.sessionEpoch;
      ownedOpen = [];
    } else if (memory.clearEpoch !== carriedEpoch || memory.sessionEpoch !== carriedSessionEpoch) {
      // Another tab cleared the library or emptied the session: carried handles must not be
      // written back on our next record, and stale local ownership must not delete new entries.
      unrestored = [];
      ownedOpen = [];
      carriedEpoch = memory.clearEpoch;
      carriedSessionEpoch = memory.sessionEpoch;
    }
    if (memory.restoreOff) {
      unrestored = [];
      ownedOpen = [];
      carriedEpoch = memory.clearEpoch;
      carriedSessionEpoch = memory.sessionEpoch;
    }
  }

  /** Adopt a new in-memory state and keep the folder resolver in step with its projects. */
  function remember(next: StoredState): void {
    memory = next;
    folders.sync(folderProjects(next));
  }

  /** One shared load, so concurrent startup reads and mutations never apply stale state. */
  function loadInitial(): Promise<void> {
    if (!initial) {
      initial = (async () => {
        if (!store.persistent) {
          memory = emptyState();
          revision = 0;
          writable = false;
          folders.sync([]);
          return;
        }
        try {
          const snapshot = await store.read();
          apply(snapshot.state, snapshot.revision, true);
          writable = true;
        } catch {
          // An unreadable store is a read-only session, as native `library::load`; never overwrite it blindly.
          memory = emptyState();
          revision = 0;
          writable = false;
          unrestored = [];
          ownedOpen = [];
          carriedEpoch = 0;
          carriedSessionEpoch = 0;
          folders.sync([]);
        }
      })();
    }
    return initial;
  }

  /**
   * Latest state for reads: serialized with mutations and refreshed from the store when possible.
   * The task is queued before awaiting initialization, so an epoch read cannot be overtaken by a
   * Clear issued after it while the first store read is still pending.
   */
  async function snapshot(): Promise<StoredState> {
    return serial(async () => {
      await loadInitial();
      if (store.persistent && writable && !dirty) {
        try {
          const fresh = await store.read();
          apply(fresh.state, fresh.revision, false);
        } catch {
          // Keep the last known state; reads never fail because storage hiccuped.
        }
      }
      return memory;
    });
  }

  async function mutate<T>(
    fn: (state: StoredState, at: number) => Promise<Change<T>> | Change<T>,
    options: { bestEffort?: boolean; recover?: boolean } = {},
  ): Promise<T> {
    return serial(async () => {
      for (let attempt = 0; attempt < 5; attempt++) {
        await loadInitial();
        // An explicit Clear still tries to write after an unreadable load, like native Clear.
        if (options.recover && !writable && store.persistent) {
          try {
            const fresh = await store.read();
            apply(fresh.state, fresh.revision, false);
            writable = true;
            dirty = false;
          } catch {
            // Still unreadable: the change stays in memory and the write fails below.
          }
        }
        let base: { state: StoredState; revision: number };
        let offline = false;
        let baseWasDirty = false;
        if (!writable || !store.persistent) {
          base = { state: memory, revision };
        } else if (dirty) {
          // A previous write failed and is still pending in memory: write the combined state.
          baseWasDirty = true;
          base = { state: memory, revision };
        } else {
          try {
            const fresh = await store.read();
            apply(fresh.state, fresh.revision, false);
            base = { state: memory, revision };
          } catch {
            offline = true;
            base = { state: memory, revision };
          }
        }
        const next = cloneState(base.state);
        const outcome = await fn(next, now());
        if (!outcome.changed) return outcome.value;
        if (!store.persistent) {
          remember(next);
          revision = base.revision + 1;
          return outcome.value;
        }
        if (!writable) {
          remember(next);
          revision = base.revision + 1;
          if (options.bestEffort) return outcome.value;
          throw new Error(NOT_SAVED);
        }
        if (offline) {
          remember(next);
          dirty = true;
          if (options.bestEffort) return outcome.value;
          throw new Error(NOT_SAVED);
        }
        let written: boolean;
        try {
          written = await store.write(base.revision, next);
        } catch {
          remember(next);
          dirty = true;
          if (options.bestEffort) return outcome.value;
          throw new Error(NOT_SAVED);
        }
        if (written) {
          remember(next);
          revision = base.revision + 1;
          dirty = false;
          return outcome.value;
        }
        if (baseWasDirty && !options.recover) {
          // Another tab moved the store while an earlier change was still unsaved here. Keeping
          // both changes in memory is the only way not to silently drop the pending one; report
          // that they are not on disk instead of claiming success.
          remember(next);
          dirty = true;
          if (options.bestEffort) return outcome.value;
          throw new Error(NOT_SAVED);
        }
        // Another tab moved the store: re-read and re-apply the change on the next attempt.
        dirty = false;
        continue;
      }
      if (options.bestEffort) return undefined as T;
      throw new Error(NOT_SAVED);
    });
  }

  async function findEntry(lists: ReadonlyArray<ReadonlyArray<StoredFile>>, handle: FileSystemFileHandle): Promise<StoredFile | undefined> {
    for (const list of lists) {
      for (const entry of list) {
        if (entry.id && await sameEntry(entry.handle, handle)) return entry;
      }
    }
    return undefined;
  }

  async function scopeFor(input: OpenedInput, state: StoredState): Promise<{ projectId: string; relative: string; projectName: string } | null> {
    const projectOf = (id: string | undefined): { id: string; name: string } | undefined =>
      id === undefined ? undefined : state.projects.find(item => item.id === id);
    if (input.scope?.projectId && input.scope.relative) {
      const project = projectOf(input.scope.projectId);
      if (project) return { projectId: input.scope.projectId, relative: input.scope.relative, projectName: input.scope.projectName ?? project.name };
    }
    const located = await folders.locateHandle(input.handle);
    if (located && projectOf(located.projectId)) return located;
    const existing = await findEntry([state.recent, state.pinned, state.session], input.handle);
    if (existing?.projectId && existing.relative) {
      const project = projectOf(existing.projectId);
      if (project) return { projectId: existing.projectId, relative: existing.relative, projectName: project.name };
    }
    return null;
  }

  function fileEntry(handle: FileSystemFileHandle, id: string, scope: { projectId: string; relative: string; projectName?: string } | null,
    state: StoredState, at: number): StoredFile {
    const entry: StoredFile = { id, handle, name: handle.name, dir: "", path: handle.name, at, handleKey: id };
    if (scope?.projectId && scope.relative) {
      const projectName = scope.projectName || state.projects.find(item => item.id === scope.projectId)?.name || "";
      const parts = scope.relative.split("/");
      entry.projectId = scope.projectId;
      entry.relative = scope.relative;
      entry.name = parts.at(-1) ?? handle.name;
      entry.path = projectName ? `${projectName}/${scope.relative}` : scope.relative;
      entry.dir = [projectName, ...parts.slice(0, -1)].filter(Boolean).join("\\");
    }
    return entry;
  }

  function keepScope(entry: StoredFile, existing: StoredFile | undefined): void {
    if (existing?.handleKey) entry.handleKey = existing.handleKey;
    if (!existing || (entry.projectId && entry.relative)) return;
    if (existing.projectId && existing.relative) {
      entry.projectId = existing.projectId;
      entry.relative = existing.relative;
    }
    // Keep stored display metadata even after its project scope was removed (unpinning a
    // project keeps `proj/docs/a.md` on Recent/Pinned entries until they are forgotten).
    entry.name = existing.name;
    entry.dir = existing.dir;
    entry.path = existing.path;
  }

  function stampSeen(state: StoredState, key: string, at: number): void {
    state.seen = [{ key, at }, ...state.seen.filter(stamp => stamp.key !== key)].slice(0, MAX_SEEN);
  }

  async function recordInputs(inputs: readonly OpenedInput[], startedEpoch: number | undefined, seen: boolean): Promise<void> {
    if (!inputs.length) return;
    await mutate(async (state, at) => {
      if (startedEpoch !== undefined && state.clearEpoch !== startedEpoch) return { changed: false, value: undefined };
      for (const input of inputs) {
        const existing = await findEntry([state.recent, state.pinned, state.session], input.handle);
        const scope = await scopeFor(input, state);
        const entry = fileEntry(input.handle, existing?.id ?? input.id ?? newId(), scope, state, at);
        keepScope(entry, existing);
        const recent: StoredFile[] = [entry];
        for (const old of state.recent) {
          if (old.id === entry.id || await sameEntry(old.handle, input.handle)) continue;
          recent.push(old);
        }
        state.recent = recent.slice(0, MAX_RECENT);
        if (seen && entry.projectId && entry.relative) stampSeen(state, seenKey(entry.projectId, entry.relative), at);
      }
      return { changed: true, value: undefined };
    }, { bestEffort: true });
  }

  async function recordOpened(inputs: readonly OpenedInput[], startedEpoch: number, seen: boolean): Promise<void> {
    return recordInputs(inputs, startedEpoch, seen);
  }

  async function touch(inputs: readonly OpenedInput[]): Promise<void> {
    return recordInputs(inputs, undefined, false);
  }

  async function pinHandle(handle: FileSystemFileHandle, scope: OpenedInput["scope"], preferredId?: string, idHint?: string): Promise<boolean> {
    return mutate(async (state, at) => {
      const existingPinned = await findEntry([state.pinned], handle);
      if (state.pinned.length >= MAX_PINS && !existingPinned) return { changed: false, value: false };
      const canonical = await findEntry([state.recent, state.pinned, state.session], handle);
      const canonicalScope = canonical?.projectId && canonical.relative && state.projects.some(project => project.id === canonical.projectId)
        ? { projectId: canonical.projectId, relative: canonical.relative } : null;
      const fallbackScope = scope ?? canonicalScope;
      const id = canonical?.id ?? preferredId ?? idHint ?? newId();
      const entry = fileEntry(handle, id, fallbackScope ? { ...fallbackScope, projectName: state.projects.find(item => item.id === fallbackScope.projectId)?.name } : null, state, at);
      keepScope(entry, canonical);
      const pinned: StoredFile[] = [entry];
      for (const old of state.pinned) {
        if (old.id === entry.id || await sameEntry(old.handle, handle)) continue;
        pinned.push(old);
      }
      state.pinned = pinned.slice(0, MAX_PINS);
      return { changed: true, value: true };
    });
  }

  async function markSeenIds(ids: readonly string[]): Promise<void> {
    if (!ids.length) return;
    await mutate((state, at) => {
      const entries = new Map<string, StoredFile>();
      for (const list of [state.recent, state.pinned, state.session]) for (const entry of list) if (!entries.has(entry.id)) entries.set(entry.id, entry);
      const keys: string[] = [];
      const unique = new Set<string>();
      for (const id of ids.slice(0, MAX_SEEN)) {
        const info = folders.fileInfo(id);
        let key: string | undefined;
        if (info) key = seenKey(info.projectId, info.relative);
        else {
          const entry = entries.get(id);
          if (entry?.projectId && entry.relative) key = seenKey(entry.projectId, entry.relative);
        }
        if (key && !unique.has(key)) { unique.add(key); keys.push(key); }
      }
      if (!keys.length) return { changed: false, value: undefined };
      const fresh = keys.map(key => ({ key, at }));
      state.seen = [...fresh, ...state.seen.filter(stamp => !unique.has(stamp.key))].slice(0, MAX_SEEN);
      return { changed: true, value: undefined };
    }, { bestEffort: true });
  }

  return {
    /** The epoch an open/read started under; Clear bumps it so a late open cannot write back. */
    async epoch(): Promise<number> {
      return (await snapshot()).clearEpoch;
    },

    recordOpened,
    touch,

    async list(): Promise<LibraryView> {
      const state = await snapshot();
      const entryOf = (entry: StoredFile): LibraryEntry => ({ id: entry.id, name: entry.name, dir: entry.dir, path: entry.path, at: entry.at });
      return {
        recent: state.recent.map(entryOf),
        pinned: state.pinned.map(entryOf),
        projects: state.projects.map(project => ({ id: project.id, name: project.handle.name || project.name, dir: "", path: project.handle.name || project.name, at: project.at })),
      };
    },

    async open(id: string): Promise<OpenBatch> {
      const state = await snapshot();
      const startedEpoch = state.clearEpoch;
      const stored = [...state.recent, ...state.pinned, ...state.session].find(entry => entry.id === id);
      const scanned = stored ? undefined : folders.fileInfo(id);
      let handle: FileSystemFileHandle | undefined;
      let scope: OpenedInput["scope"] = null;
      if (stored) {
        handle = stored.handle;
        const project = stored.projectId ? state.projects.find(item => item.id === stored.projectId) : undefined;
        if (project && stored.relative) {
          scope = { projectId: project.id, relative: stored.relative, projectName: project.name };
        }
      } else if (scanned) {
        handle = scanned.handle;
        if (state.projects.some(project => project.id === scanned.projectId)) {
          scope = { projectId: scanned.projectId, relative: scanned.relative, projectName: scanned.projectName };
        }
      }
      if (!handle) throw new Error("This library entry is no longer available.");
      try {
        const document = await deps.readHandle(handle);
        // A scanned file keeps the opaque id the scan gave it, so the scan row and Recent agree.
        await recordOpened([{ handle, scope, id }], startedEpoch, true);
        return { documents: [document], errors: [], canceled: false };
      } catch (error) {
        return { documents: [], errors: [{ name: handle.name, message: errorMessage(error) }], canceled: false };
      }
    },

    async scan(id: string): Promise<ProjectScan> {
      const state = await snapshot();
      if (!state.projects.some(project => project.id === id)) throw new Error("This project is no longer in the library.");
      const ids = new Map<string, string>();
      for (const list of [state.recent, state.pinned, state.session]) for (const entry of list) {
        if (entry.projectId === id && entry.relative && !ids.has(entry.relative)) ids.set(entry.relative, entry.id);
      }
      const seen = new Map<string, number>();
      const prefix = `p:${id}:`;
      for (const stamp of state.seen) if (stamp.key.startsWith(prefix)) seen.set(stamp.key.slice(prefix.length), stamp.at);
      return folders.scan(id, { ids, seen });
    },

    async pinDocument(token: string): Promise<boolean> {
      const handle = deps.tokenHandle(token);
      if (!handle) return false;
      return pinHandle(handle, undefined);
    },

    async pinEntry(id: string): Promise<boolean> {
      const state = await snapshot();
      const stored = [...state.recent, ...state.pinned].find(entry => entry.id === id);
      if (stored) {
        const project = stored.projectId ? state.projects.find(item => item.id === stored.projectId) : undefined;
        const scope = project && stored.relative ? { projectId: project.id, relative: stored.relative } : null;
        return pinHandle(stored.handle, scope, stored.id);
      }
      const scanned = folders.fileInfo(id);
      if (scanned && state.projects.some(project => project.id === scanned.projectId)) {
        return pinHandle(scanned.handle, { projectId: scanned.projectId, relative: scanned.relative, projectName: scanned.projectName }, undefined, id);
      }
      return false;
    },

    async unpin(id: string): Promise<void> {
      await mutate(state => {
        let changed = false;
        if (state.projects.some(project => project.id === id)) {
          state.projects = state.projects.filter(project => project.id !== id);
          // Seen stamps are keyed by project id in the browser (no absolute paths): drop them with
          // the project and remove the dead scope from entries, keeping their display metadata.
          const prefix = `p:${id}:`;
          state.seen = state.seen.filter(stamp => !stamp.key.startsWith(prefix));
          for (const list of [state.recent, state.pinned, state.session]) {
            for (const entry of list) {
              if (entry.projectId !== id) continue;
              delete entry.projectId;
              delete entry.relative;
            }
          }
          changed = true;
        }
        if (state.pinned.some(entry => entry.id === id)) {
          state.pinned = state.pinned.filter(entry => entry.id !== id);
          changed = true;
        }
        return { changed, value: undefined };
      });
    },

    async forget(id: string): Promise<void> {
      await mutate(state => {
        if (!state.recent.some(entry => entry.id === id)) return { changed: false, value: undefined };
        state.recent = state.recent.filter(entry => entry.id !== id);
        return { changed: true, value: undefined };
      });
    },

    markSeen(id: string): Promise<void> { return markSeenIds([id]); },
    markSeenMany(ids: string[]): Promise<void> { return markSeenIds(ids); },

    async addProject(): Promise<string | null> {
      await snapshot();
      const id = await folders.add();
      if (!id) return null;
      const info = folders.projectInfo(id);
      if (!info) return id;
      const full = `The library holds at most ${MAX_PROJECTS} projects. Remove one first.`;
      let canonical: string;
      try {
        canonical = await mutate(async state => {
          // Another tab may already hold this folder under its own id: reuse that project instead
          // of persisting a duplicate grant, and check capacity against the latest state so a
          // concurrent addition at the cap never evicts an existing project.
          for (const existing of state.projects) {
            if (await sameEntry(existing.handle, info.handle)) return { changed: false, value: existing.id };
          }
          if (state.projects.length >= MAX_PROJECTS) throw new Error(full);
          const project: StoredProject = { id: info.id, handle: info.handle, name: info.handle.name, at: info.at };
          state.projects = [project, ...state.projects];
          return { changed: true, value: project.id };
        });
      } catch (error) {
        if (error instanceof Error && error.message === full) folders.remove(id);
        throw error;
      }
      if (canonical !== id) folders.remove(id);
      return canonical;
    },

    async clear(): Promise<void> {
      try {
        await mutate(state => {
          state.clearEpoch += 1;
          state.sessionEpoch += 1;
          state.recent = [];
          state.pinned = [];
          state.projects = [];
          state.seen = [];
          state.session = [];
          delete state.sessionActive;
          unrestored = [];
          ownedOpen = [];
          carriedEpoch = state.clearEpoch;
          carriedSessionEpoch = state.sessionEpoch;
          return { changed: true, value: undefined };
        }, { recover: true });
      } catch {
        throw new Error(CLEAR_FAILED);
      }
    },

    readTemplate(id: string): Promise<{ name: string; text: string }> {
      return folders.readTemplate(id);
    },

    session: {
      async record(tokens: readonly string[], active?: string): Promise<void> {
        const inputs: OpenedInput[] = [];
        for (const token of tokens) {
          const handle = deps.tokenHandle(token);
          if (handle) inputs.push({ handle });
        }
        const mentions = async (list: ReadonlyArray<StoredFile>, handle: FileSystemFileHandle): Promise<boolean> => {
          for (const entry of list) if (entry.id && await sameEntry(entry.handle, handle)) return true;
          return false;
        };
        const shown = active ? deps.tokenHandle(active) : null;
        const result = await mutate(async (state, at) => {
          const epoch = state.clearEpoch;
          const sessionEpoch = state.sessionEpoch;
          const epochChanged = epoch !== carriedEpoch || sessionEpoch !== carriedSessionEpoch;
          const carried = epochChanged ? [] : unrestored;
          const priorOwned = epochChanged ? [] : ownedOpen;
          if (state.restoreOff) {
            return { changed: false, value: { remaining: [] as StoredFile[], owned: [] as StoredFile[], epoch, sessionEpoch } };
          }
          // Ownership is per tab: prune ids of tabs that are no longer live (a closed tab's files
          // stay as carried entries; a file another live tab still has open stays owned by it).
          const live = deps.liveTabs ? await deps.liveTabs() : null;
          const ownerAlive = (id: string): boolean => live === null || live.has(id) || id === tabId;
          const cleanOwners = (owners: readonly string[] | undefined): string[] => {
            const out: string[] = [];
            for (const id of owners ?? []) if (ownerAlive(id) && !out.includes(id)) out.push(id);
            return out;
          };
          const openEntries: StoredFile[] = [];
          for (const input of inputs) {
            const existing = await findEntry([state.recent, state.pinned, state.session], input.handle);
            const scope = await scopeFor(input, state);
            const entry = fileEntry(input.handle, existing?.id ?? newId(), scope, state, at);
            keepScope(entry, existing);
            if (!await mentions(openEntries, entry.handle)) openEntries.push(entry);
          }
          const remaining: StoredFile[] = [];
          for (const entry of carried) {
            if (await mentions(openEntries, entry.handle)) continue;
            // A carried entry survives only while it is still in the stored session: if another
            // tab closed it (removing it from state.session), this tab must not resurrect it.
            if (await findEntry([state.session], entry.handle)) remaining.push(entry);
          }
          // Files this tab previously had open and just closed release this tab's ownership; an
          // entry another live tab still owns stays, and carried unrestored files stay.
          const closed: StoredFile[] = [];
          for (const entry of priorOwned) {
            if (!await mentions(openEntries, entry.handle)) closed.push(entry);
          }
          const combined: StoredFile[] = [];
          const add = async (candidate: StoredFile, owners: readonly string[]): Promise<void> => {
            if (combined.length >= MAX_SESSION) return;
            for (const existing of combined) {
              if (existing.id === candidate.id || await sameEntry(existing.handle, candidate.handle)) {
                const merged = cleanOwners([...(existing.owners ?? []), ...owners]);
                if (merged.length) existing.owners = merged; else delete existing.owners;
                return;
              }
            }
            const copy: StoredFile = { ...candidate };
            const clean = cleanOwners(owners);
            if (clean.length) copy.owners = clean; else delete copy.owners;
            combined.push(copy);
          };
          for (const entry of openEntries) {
            const current = await findEntry([state.session], entry.handle);
            const owners = [...cleanOwners(current?.owners), tabId];
            await add(entry, owners);
          }
          for (const entry of remaining) {
            const current = await findEntry([state.session], entry.handle);
            await add(entry, cleanOwners((current ?? entry).owners));
          }
          for (const candidate of state.session) {
            if (await mentions(openEntries, candidate.handle) || await mentions(remaining, candidate.handle)) continue;
            if (await mentions(closed, candidate.handle)) {
              const owners = cleanOwners(candidate.owners).filter(id => id !== tabId);
              if (!owners.length) continue;
              await add(candidate, owners);
            } else {
              await add(candidate, cleanOwners(candidate.owners));
            }
          }
          state.session = combined;
          // The tab that recorded last says what is shown; its first file needs no note, it comes first.
          if (openEntries.length) {
            const entry = shown && await findEntry([combined], shown);
            if (entry) state.sessionActive = entry.id; else delete state.sessionActive;
          }
          return { changed: true, value: { remaining, owned: openEntries, epoch, sessionEpoch } };
        }, { bestEffort: true });
        if (result) {
          unrestored = result.remaining;
          ownedOpen = result.owned;
          carriedEpoch = result.epoch;
          carriedSessionEpoch = result.sessionEpoch;
        }
      },

      async restore(): Promise<OpenBatch> {
        const state = await snapshot();
        const startedEpoch = state.clearEpoch;
        const startedSessionEpoch = state.sessionEpoch;
        const batch: OpenBatch = { documents: [], errors: [], canceled: false };
        if (state.restoreOff) return batch;
        const openHandles = deps.openHandles();
        const free = Math.max(0, MAX_SESSION - openHandles.length);
        if (!free) return batch;
        const alreadyOpen = async (entry: StoredFile): Promise<boolean> => {
          for (const handle of openHandles) if (await sameEntry(entry.handle, handle)) return true;
          return false;
        };
        const candidates: StoredFile[] = [];
        for (const entry of state.session) {
          if (await alreadyOpen(entry)) continue;
          candidates.push(entry);
          if (candidates.length >= free) break;
        }
        const reopened: StoredFile[] = [];
        // Documents already open (launch files drained before restore) count against the same
        // aggregate limit as the batch, so restore never reopens a file the shell must then reject.
        let total = Math.max(0, deps.openBytes?.() ?? 0);
        for (const entry of candidates) {
          try {
            const document = await deps.restoreHandle(entry.handle, total);
            batch.documents.push(document);
            reopened.push(entry);
            if (entry.id === state.sessionActive && document.token) batch.active = document.token;
            if (document.kind !== "pdf") {
              total += Math.max(document.bytes, new TextEncoder().encode(document.text).length);
            }
          } catch (error) {
            batch.errors.push({ name: entry.name, message: errorMessage(error) });
          }
        }
        if (batch.documents.length || batch.errors.length) {
          let stale = false;
          await serial(async () => {
            if (store.persistent && writable && !dirty) {
              try {
                const fresh = await store.read();
                apply(fresh.state, fresh.revision, false);
              } catch {
                // Keep the in-memory state when storage hiccups.
              }
            }
            // A Clear or reopen-off that landed while files were rereading wins over this
            // startup: never let its documents repopulate the cleared session.
            if (memory.clearEpoch !== startedEpoch || memory.sessionEpoch !== startedSessionEpoch) {
              stale = true;
              return;
            }
            if (reopened.length) {
              const done = new Set(reopened.map(entry => entry.id));
              unrestored = unrestored.filter(entry => !done.has(entry.id));
              // Reopened files are owned by this tab's open set: closing one before the next record
              // must remove it from the session, not carry it back.
              for (const entry of reopened) {
                if (!ownedOpen.some(open => open.id === entry.id)) ownedOpen.push(entry);
              }
              carriedEpoch = memory.clearEpoch;
              carriedSessionEpoch = memory.sessionEpoch;
            }
          });
          if (stale) {
            for (const document of batch.documents) if (document.token) deps.releaseToken(document.token);
            return { documents: [], errors: [], canceled: false };
          }
        }
        return batch;
      },

      async setting(restore: boolean | null): Promise<{ restore: boolean; persisted: boolean }> {
        if (restore === null) {
          const state = await snapshot();
          return { restore: !state.restoreOff, persisted: true };
        }
        return serial(async () => {
          await loadInitial();
          for (let attempt = 0; attempt < 5; attempt++) {
            let base: { state: StoredState; revision: number };
            let offline = false;
            let baseWasDirty = false;
            if (!writable || !store.persistent) {
              base = { state: memory, revision };
            } else if (dirty) {
              baseWasDirty = true;
              base = { state: memory, revision };
            } else {
              try {
                const fresh = await store.read();
                apply(fresh.state, fresh.revision, false);
                base = { state: memory, revision };
              } catch {
                offline = true;
                base = { state: memory, revision };
              }
            }
            const next = cloneState(base.state);
            next.restoreOff = !restore;
            if (!restore) {
              next.session = [];
              delete next.sessionActive;
              next.sessionEpoch += 1;
            }
            const applyChoice = (): void => {
              remember(next);
              if (!restore) {
                unrestored = [];
                ownedOpen = [];
                carriedEpoch = next.clearEpoch;
                carriedSessionEpoch = next.sessionEpoch;
              }
            };
            if (!writable || !store.persistent) {
              applyChoice();
              revision = base.revision + 1;
              return { restore: !memory.restoreOff, persisted: false };
            }
            if (offline) {
              applyChoice();
              dirty = true;
              return { restore: !memory.restoreOff, persisted: false };
            }
            let written: boolean;
            try {
              written = await store.write(base.revision, next);
            } catch {
              applyChoice();
              dirty = true;
              return { restore: !memory.restoreOff, persisted: false };
            }
            if (written) {
              applyChoice();
              revision = base.revision + 1;
              dirty = false;
              return { restore: !memory.restoreOff, persisted: true };
            }
            if (baseWasDirty) {
              applyChoice();
              dirty = true;
              return { restore: !memory.restoreOff, persisted: false };
            }
            dirty = false;
            continue;
          }
          return { restore: !memory.restoreOff, persisted: false };
        });
      },
    },
  };
}
