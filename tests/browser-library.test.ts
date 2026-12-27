import { describe, expect, it, vi } from "vitest";
import type { OpenBatch } from "../src/desktop/native";
import { createFolders, type DirHandle } from "../src/desktop/hosts/folders";
import { createBrowserLibrary } from "../src/desktop/hosts/library";
import { MAX_FILE_BYTES } from "../src/desktop/hosts/codec";
import { emptyState, MAX_PINS, MAX_PROJECTS, MAX_RECENT, MAX_SEEN, MAX_SESSION, sanitizeState, type LibraryStore, type StoredState } from "../src/desktop/hosts/handle-store";

/**
 * The browser library and session coordinator (web parity W5) on in-memory handles and a
 * revisioned in-memory store shaped like IndexedDB. Real handles, IDB and reloads are exercised
 * in tests/webhost-e2e/library.spec.ts.
 */
type PermissionResult = "granted" | "denied" | "prompt";
const encoder = new TextEncoder();

class FakeFileHandle {
  readonly kind = "file" as const;
  parent: FakeDirHandle | null = null;
  /** Shared per underlying file, like a structured-cloned File System Access handle. */
  identity: object = this;
  modified: number;
  error?: Error;
  queryResult: PermissionResult = "granted";
  requestResult: PermissionResult = "granted";
  queryPermission = vi.fn(async (_options: { mode: "read" | "readwrite" }): Promise<PermissionResult> => this.queryResult);
  requestPermission = vi.fn(async (_options: { mode: "read" | "readwrite" }): Promise<PermissionResult> => this.requestResult);
  constructor(public name: string, public bytes: Uint8Array, options: { modified?: number } = {}) {
    this.modified = options.modified ?? 1_000;
  }
  async getFile(): Promise<File> {
    if (this.error) throw this.error;
    const bytes = this.bytes;
    return {
      name: this.name, size: bytes.length, lastModified: this.modified, type: "",
      arrayBuffer: async () => bytes.slice().buffer as ArrayBuffer,
    } as unknown as File;
  }
  async isSameEntry(other: unknown): Promise<boolean> { return other instanceof FakeFileHandle && other.identity === this.identity; }
}

class FakeDirHandle {
  readonly kind = "directory" as const;
  parent: FakeDirHandle | null = null;
  children = new Map<string, FakeDirHandle | FakeFileHandle>();
  queryResult: PermissionResult = "granted";
  requestResult: PermissionResult = "granted";
  queryPermission = vi.fn(async (_options: { mode: "read" | "readwrite" }): Promise<PermissionResult> => this.queryResult);
  requestPermission = vi.fn(async (_options: { mode: "read" | "readwrite" }): Promise<PermissionResult> => this.requestResult);
  constructor(public name: string) {}
  addDir(name: string): FakeDirHandle {
    const child = new FakeDirHandle(name);
    child.parent = this;
    this.children.set(name, child);
    return child;
  }
  addFile(name: string, text: string, options: { modified?: number } = {}): FakeFileHandle {
    const child = new FakeFileHandle(name, encoder.encode(text), options);
    child.parent = this;
    this.children.set(name, child);
    return child;
  }
  async *entries(): AsyncIterableIterator<[string, FakeDirHandle | FakeFileHandle]> {
    for (const entry of [...this.children.entries()]) yield entry;
  }
  async getDirectoryHandle(name: string): Promise<FakeDirHandle> {
    const child = this.children.get(name);
    if (!child) throw new DOMException("missing", "NotFoundError");
    if (child.kind !== "directory") throw new DOMException("type mismatch", "TypeMismatchError");
    return child;
  }
  async getFileHandle(name: string): Promise<FakeFileHandle> {
    const child = this.children.get(name);
    if (!child) throw new DOMException("missing", "NotFoundError");
    if (child.kind !== "file") throw new DOMException("type mismatch", "TypeMismatchError");
    return child;
  }
  async isSameEntry(other: unknown): Promise<boolean> { return other === this; }
  async resolve(possibleDescendant: FakeDirHandle | FakeFileHandle): Promise<string[] | null> {
    if (possibleDescendant === this) return [];
    const segments: string[] = [];
    let current: FakeDirHandle | FakeFileHandle | null = possibleDescendant;
    while (current && current !== this) {
      segments.unshift(current.name);
      current = current.parent;
    }
    return current === this ? segments : null;
  }
}

function addFileAt(root: FakeDirHandle, path: string, text: string, options: { modified?: number } = {}): FakeFileHandle {
  const parts = path.split("/");
  let current = root;
  for (const part of parts.slice(0, -1)) {
    const existing = current.children.get(part);
    current = existing instanceof FakeDirHandle ? existing : current.addDir(part);
  }
  return current.addFile(parts.at(-1)!, text, options);
}

class MemoryStore implements LibraryStore {
  readonly persistent = true;
  revision = 0;
  state: StoredState = emptyState();
  writes = 0;
  reads = 0;
  failReads = false;
  failWrites = false;
  private writing: Promise<unknown> = Promise.resolve();
  async read() {
    this.reads += 1;
    if (this.failReads) throw new Error("read failed");
    return { state: await sanitizeState(this.state), revision: this.revision };
  }
  write(expected: number, next: StoredState): Promise<boolean> {
    this.writes += 1;
    const task = this.writing.then(async () => {
      if (this.failWrites) throw new Error("write failed");
      if (expected !== this.revision) return false;
      this.state = await sanitizeState(next);
      this.revision += 1;
      return true;
    });
    this.writing = task.then(() => undefined, () => undefined);
    return task;
  }
}

interface HostOptions {
  pick?: FakeDirHandle[];
  idSeq?: { value: number };
  clock?: { value: number };
  onRestore?: () => Promise<void>;
}

/** Live tabs per store, so a reload/closed page can drop its session ownership like Web Locks. */
const liveTabsByStore = new WeakMap<LibraryStore, { tabs: Set<string>; next: number }>();
function liveTabsFor(store: LibraryStore) {
  let entry = liveTabsByStore.get(store);
  if (!entry) {
    entry = { tabs: new Set<string>(), next: 0 };
    liveTabsByStore.set(store, entry);
  }
  return entry;
}

function makeHost(store: LibraryStore, options: HostOptions = {}) {
  const tokens = new Map<string, FakeFileHandle>();
  const pick = options.pick ?? [];
  const ids = options.idSeq ?? { value: 0 };
  const clock = options.clock ?? { value: 1_000 };
  let tokenSeq = 0;
  const live = liveTabsFor(store);
  const tabId = `tab${++live.next}`;
  live.tabs.add(tabId);
  const permission = async (handle: FakeFileHandle, request: boolean): Promise<boolean> => {
    if (await handle.queryPermission({ mode: "read" }) === "granted") return true;
    if (!request) return false;
    try { return await handle.requestPermission({ mode: "read" }) === "granted"; } catch { return false; }
  };
  const read = async (handle: FileSystemFileHandle, request: boolean, limit: number | null = null): Promise<OpenBatch["documents"][number]> => {
    const file = handle as unknown as FakeFileHandle;
    if (!await permission(file, request)) {
      throw new Error(request ? "Could not read this file. Check that you have access." : "Open this file from the Library to grant access again.");
    }
    const blob = await file.getFile();
    if (limit !== null && limit + blob.size > MAX_FILE_BYTES) throw new Error("This selection exceeds the 25 MB limit. Open fewer or smaller files.");
    const text = new TextDecoder().decode(await blob.arrayBuffer());
    if (limit !== null && limit + new TextEncoder().encode(text).length > MAX_FILE_BYTES) {
      throw new Error("Decoded text exceeds the 25 MB limit. Open fewer or smaller files.");
    }
    const token = `t${++tokenSeq}`;
    tokens.set(token, file);
    return { name: file.name, text, bytes: blob.size, token, path: file.name, dir: "", encoding: "utf-8", eol: "lf" };
  };
  const folders = createFolders({
    open: async handles => ({ documents: await Promise.all(handles.map(handle => read(handle, true))), errors: [], canceled: false }),
    handleOf: token => tokens.get(token) as unknown as FileSystemFileHandle | undefined,
    pick: async () => {
      const next = pick.shift();
      if (!next) throw new DOMException("canceled", "AbortError");
      return next as unknown as DirHandle;
    },
  });
  const library = createBrowserLibrary({
    store, folders,
    now: () => ++clock.value,
    newId: () => `id${++ids.value}`,
    tabId,
    liveTabs: async () => new Set(live.tabs),
    readHandle: handle => read(handle, true, null),
    restoreHandle: async (handle, limit) => {
      await options.onRestore?.();
      return read(handle, false, limit);
    },
    openHandles: () => [...tokens.values()] as unknown as FileSystemFileHandle[],
    openBytes: () => [...tokens.values()].reduce((sum, handle) => sum + handle.bytes.length, 0),
    tokenHandle: token => (tokens.get(token) as unknown as FileSystemFileHandle | undefined) ?? null,
    releaseToken: token => { tokens.delete(token); },
  });
  return {
    library, folders, tokens, pick, tabId,
    bind(token: string, handle: FakeFileHandle): void { tokens.set(token, handle); },
    close(): void { live.tabs.delete(tabId); },
  };
}

const fileA = (text = "# A\n"): FakeFileHandle => new FakeFileHandle("a.md", encoder.encode(text));

describe("browser library: metadata, pins, projects and seen marks (W5)", () => {
  it("round-trips recent, pins, projects, seen marks and session across a fresh host without storing content", async () => {
    const store = new MemoryStore();
    const ids = { value: 0 };
    const clock = { value: 1_000 };
    const root = new FakeDirHandle("proj");
    const a = addFileAt(root, "docs/a.md", "SECRET-CONTENT-MARKER A", { modified: 100 });
    addFileAt(root, "docs/b.md", "SECRET-CONTENT-MARKER B", { modified: 200 });
    addFileAt(root, ".claude/settings.json", "{\"secret\":\"marker\"}", { modified: 50 });
    const pick = [root];
    const first = makeHost(store, { pick, idSeq: ids, clock });
    const epoch = await first.library.epoch();
    await first.library.recordOpened([{ handle: a as unknown as FileSystemFileHandle }], epoch, false);
    first.bind("ta", a);
    expect(await first.library.pinDocument("ta")).toBe(true);

    const projectId = (await first.library.addProject())!;
    expect(first.folders.has(projectId)).toBe(true);
    const scan = await first.library.scan(projectId);
    expect(scan.files.map(file => file.relative).sort()).toEqual([".claude/settings.json", "docs/a.md", "docs/b.md"]);
    expect(scan.files.every(file => file.unseen)).toBe(true);
    const scannedA = scan.files.find(file => file.relative === "docs/a.md")!;
    expect(await first.library.pinEntry(scannedA.id)).toBe(true);

    // Opening a scanned entry marks it seen, records it as recent with its project scope, and reuses its id.
    const opened = await first.library.open(scannedA.id);
    expect(opened.documents[0]?.name).toBe("a.md");
    const afterOpen = await first.library.scan(projectId);
    expect(afterOpen.files.find(file => file.relative === "docs/a.md")?.unseen).toBe(false);
    expect(afterOpen.files.find(file => file.relative === "docs/b.md")?.unseen).toBe(true);
    expect(afterOpen.files.find(file => file.relative === "docs/a.md")?.id).toBe(scannedA.id);

    // Batching seen marks writes once and updates only the listed files.
    const scannedB = afterOpen.files.find(file => file.relative === "docs/b.md")!;
    const writesBefore = store.writes;
    await first.library.markSeenMany([scannedA.id, scannedB.id, scannedA.id, "unknown"]);
    expect(store.writes).toBe(writesBefore + 1);
    const third = await first.library.scan(projectId);
    expect(third.files.find(file => file.relative === "docs/a.md")?.unseen).toBe(false);
    expect(third.files.find(file => file.relative === "docs/b.md")?.unseen).toBe(false);
    expect(third.files.find(file => file.relative === ".claude/settings.json")?.unseen).toBe(true);

    const sessionToken = opened.documents[0]!.token!;
    await first.library.session.record([sessionToken]);

    const stored = store.state;
    expect(stored.recent.map(entry => entry.name)).toContain("a.md");
    expect(stored.pinned.length).toBeGreaterThan(0);
    expect(stored.projects.map(project => project.id)).toEqual([projectId]);
    expect(stored.session).toHaveLength(1);
    const serialized = JSON.stringify({ ...stored, recent: stored.recent.map(entry => ({ ...entry, handle: undefined })), pinned: stored.pinned.map(entry => ({ ...entry, handle: undefined })), projects: stored.projects.map(entry => ({ ...entry, handle: undefined })), session: stored.session.map(entry => ({ ...entry, handle: undefined })) });
    expect(serialized).not.toContain("SECRET-CONTENT-MARKER");
    for (const entry of [...stored.recent, ...stored.pinned, ...stored.session]) {
      expect(Object.keys(entry).sort()).toEqual(expect.arrayContaining(["at", "dir", "handle", "id", "name", "path"]));
      for (const forbidden of ["text", "bytes", "digest", "size", "encoding", "eol"]) expect(entry).not.toHaveProperty(forbidden);
    }

    // A fresh host over the same store (page reload) lists the metadata and restores the session.
    const second = makeHost(store, { idSeq: ids, clock });
    const view = await second.library.list();
    expect(view.projects.map(project => project.name)).toEqual(["proj"]);
    expect(view.recent.map(entry => entry.name)).toContain("a.md");
    expect(view.pinned.map(entry => entry.name)).toContain("a.md");
    expect(view.recent.find(entry => entry.name === "a.md")?.dir).toBe("proj\\docs");
    expect(view.recent.find(entry => entry.name === "a.md")?.path).toBe("proj/docs/a.md");

    const restored = await second.library.session.restore();
    expect(restored.errors).toEqual([]);
    expect(restored.documents.map(doc => doc.name)).toEqual(["a.md"]);
    expect(restored.documents[0]?.token).toBeTruthy();
    expect(second.tokens.has(restored.documents[0]!.token!)).toBe(true);

    // Recent and Pinned share one canonical id; after reload a restored project seeds that id
    // from the stored scope, so scan rows match the persisted entries.
    const recentId = view.recent.find(entry => entry.name === "a.md")!.id;
    expect(view.pinned.find(entry => entry.name === "a.md")?.id).toBe(recentId);
    const rescanned = await second.library.scan(projectId);
    expect(rescanned.files.find(file => file.relative === "docs/a.md")?.id).toBe(recentId);
    expect(rescanned.files.find(file => file.relative === "docs/a.md")?.unseen).toBe(false);
    expect(rescanned.files.find(file => file.relative === "docs/b.md")?.unseen).toBe(false);
    expect(rescanned.files.find(file => file.relative === ".claude/settings.json")?.unseen).toBe(true);
  });

  it("caps Recent and Pinned lists and dedupes by handle", async () => {
    const store = new MemoryStore();
    const host = makeHost(store);
    const handles = Array.from({ length: MAX_RECENT + 5 }, (_, index) => new FakeFileHandle(`f${index}.md`, encoder.encode(`# ${index}\n`)));
    const epoch = await host.library.epoch();
    await host.library.recordOpened(handles.map(handle => ({ handle: handle as unknown as FileSystemFileHandle })), epoch, false);
    let view = await host.library.list();
    expect(view.recent).toHaveLength(MAX_RECENT);
    expect(view.recent[0]?.name).toBe(`f${MAX_RECENT + 4}.md`);
    expect(view.recent.some(entry => entry.name === "f0.md")).toBe(false);

    // Re-opening an older file moves it to the front without duplicating it.
    await host.library.recordOpened([{ handle: handles[1] as unknown as FileSystemFileHandle }], epoch, false);
    view = await host.library.list();
    expect(view.recent[0]?.name).toBe("f1.md");
    expect(view.recent.filter(entry => entry.name === "f1.md")).toHaveLength(1);

    for (let index = 0; index < MAX_PINS; index++) {
      const token = `pin-token-${index}`;
      host.bind(token, handles[index]!);
      expect(await host.library.pinDocument(token)).toBe(true);
    }
    const extra = new FakeFileHandle("extra.md", encoder.encode("# x\n"));
    host.bind("extra-token", extra);
    expect(await host.library.pinDocument("extra-token")).toBe(false);
    // Re-pinning a file already pinned is still true at the cap.
    host.bind("again", handles[0]!);
    expect(await host.library.pinDocument("again")).toBe(true);
    expect((await host.library.list()).pinned).toHaveLength(MAX_PINS);
    expect(await host.library.pinDocument("missing-token")).toBe(false);
  });

  it("pins and unpins entries, forgets recent entries, and unpinning a project removes its grant", async () => {
    const store = new MemoryStore();
    const root = new FakeDirHandle("proj");
    const a = addFileAt(root, "a.md", "# A\n");
    const host = makeHost(store, { pick: [root] });
    const epoch = await host.library.epoch();
    await host.library.recordOpened([{ handle: a as unknown as FileSystemFileHandle }], epoch, false);
    const recent = (await host.library.list()).recent[0]!;

    expect(await host.library.pinEntry(recent.id)).toBe(true);
    let view = await host.library.list();
    expect(view.pinned.map(entry => entry.id)).toEqual([recent.id]);
    // Pinning again keeps one row.
    expect(await host.library.pinEntry(recent.id)).toBe(true);
    expect((await host.library.list()).pinned).toHaveLength(1);

    await host.library.forget(recent.id);
    view = await host.library.list();
    expect(view.recent).toEqual([]);
    expect(view.pinned).toHaveLength(1);

    await host.library.unpin(recent.id);
    view = await host.library.list();
    expect(view.pinned).toEqual([]);
    // Unknown ids are harmless no-ops.
    await host.library.unpin("nope");
    await host.library.forget("nope");
    await host.library.markSeen("nope");

    const projectId = (await host.library.addProject())!;
    await host.library.scan(projectId);
    await host.library.unpin(projectId);
    expect((await host.library.list()).projects).toEqual([]);
    expect(host.folders.has(projectId)).toBe(false);
    await expect(host.library.scan(projectId)).rejects.toThrow("This project is no longer in the library.");
    await expect(host.library.open(projectId)).rejects.toThrow("This library entry is no longer available.");
  });

  it("clears everything except the restore preference, wins over opens in flight, and invalidates stale ids", async () => {
    const store = new MemoryStore();
    const root = new FakeDirHandle("proj");
    const a = addFileAt(root, "a.md", "# A\n");
    const b = new FakeFileHandle("b.md", encoder.encode("# B\n"));
    const host = makeHost(store, { pick: [root] });
    const epoch = await host.library.epoch();
    await host.library.recordOpened([{ handle: a as unknown as FileSystemFileHandle }], epoch, false);
    await host.library.addProject();
    const projectId = (await host.library.list()).projects[0]!.id;
    await host.library.scan(projectId);
    host.bind("ta", a);
    await host.library.pinDocument("ta");
    await host.library.session.record(["ta"]);
    expect(await host.library.session.setting(false)).toEqual({ restore: false, persisted: true });

    const inFlight = await host.library.epoch();
    const staleId = (await host.library.list()).recent[0]!.id;
    await host.library.clear();
    const view = await host.library.list();
    expect(view).toEqual({ recent: [], pinned: [], projects: [] });
    expect(host.folders.has(projectId)).toBe(false);
    expect(await host.library.session.setting(null)).toEqual({ restore: false, persisted: true });
    expect(store.state.seen).toEqual([]);
    expect(store.state.session).toEqual([]);
    expect(store.state.clearEpoch).toBeGreaterThan(inFlight);

    // An open that began before Clear must not write its path back afterward.
    await host.library.recordOpened([{ handle: b as unknown as FileSystemFileHandle }], inFlight, true);
    expect((await host.library.list()).recent).toEqual([]);
    await expect(host.library.open(staleId)).rejects.toThrow("This library entry is no longer available.");
    expect(await host.library.session.restore()).toEqual({ documents: [], errors: [], canceled: false });

    // With restore off, recording keeps no session.
    await host.library.session.record(["ta"]);
    expect(store.state.session).toEqual([]);
  });

  it("keeps scans bounded by the seen cap and sanitizes malformed stored data", async () => {
    const now = Date.now();
    const future = now + 1_000_000;
    const parsed = await sanitizeState({
      version: 99, clearEpoch: -3, sessionEpoch: -2, restoreOff: true,
      recent: [
        { id: "ok", handle: fileA(), name: "ok.md", dir: "", path: "ok.md", at: 5 },
        { id: "ok", handle: fileA(), name: "dupe.md", dir: "", path: "dupe.md", at: 6 },
        { id: "bad", handle: { kind: "file" }, name: "bad.md", dir: "", path: "bad.md", at: 1 },
        { id: "bad id", handle: fileA(), name: "space.md", dir: "", path: "space.md", at: 1 },
        null,
      ],
      pinned: "nope",
      projects: [{ id: "p", handle: new FakeDirHandle("p"), name: "p", at: 2 }, { id: "p2", handle: { kind: "directory" }, name: "bad", at: 1 }],
      seen: [
        { key: "p:p:a.md", at: 10 }, { key: "p:p:a.md", at: 11 }, { key: "", at: 1 },
        { key: "p:gone:a.md", at: 5 },               // no such project
        { key: "p:p:../escape.md", at: 5 },          // unsafe relative
        { key: "p:p:UPPER.md", at: 5 },              // not case-folded
        { key: "p:p:future.md", at: future },        // future stamp would hide changes
      ],
      session: [],
    });
    expect(parsed.version).toBe(1);
    expect(parsed.clearEpoch).toBe(0);
    expect(parsed.sessionEpoch).toBe(0);
    expect(parsed.restoreOff).toBe(true);
    expect(parsed.recent.map(entry => entry.id)).toEqual(["ok"]);
    expect(parsed.pinned).toEqual([]);
    expect(parsed.projects.map(project => project.id)).toEqual(["p"]);
    expect(parsed.seen.map(stamp => stamp.key)).toEqual(["p:p:a.md", "p:p:future.md"]);
    expect(parsed.seen[0]!.at).toBe(10);
    expect(parsed.seen[1]!.at).toBeGreaterThanOrEqual(now);
    expect(parsed.seen[1]!.at).toBeLessThanOrEqual(Date.now());
    const many = await sanitizeState({
      projects: [{ id: "p", handle: new FakeDirHandle("p"), name: "p", at: 1 }],
      seen: Array.from({ length: MAX_SEEN + 10 }, (_, index) => ({ key: `p:p:f${index}.md`, at: index })),
    });
    expect(many.seen).toHaveLength(MAX_SEEN);

    // Cross-list ids: the same handle shares its canonical id, but a conflicting handle or a
    // project id is dropped; a dead project scope and unsafe relative path are stripped.
    const a = fileA("# A\n");
    const b = new FakeFileHandle("b.md", encoder.encode("# B\n"));
    const c = new FakeFileHandle("c.md", encoder.encode("# C\n"));
    const d = new FakeFileHandle("d.md", encoder.encode("# D\n"));
    const scoped = await sanitizeState({
      projects: [{ id: "p", handle: new FakeDirHandle("p"), name: "p", at: 1 }],
      recent: [
        { id: "same", handle: a, name: "a.md", dir: "", path: "a.md", at: 1, projectId: "p", relative: "docs/a.md" },
        { id: "p", handle: a, name: "a.md", dir: "", path: "a.md", at: 1 },
        { id: "dead", handle: c, name: "c.md", dir: "proj", path: "proj/c.md", at: 1, projectId: "gone", relative: "c.md" },
        { id: "trav", handle: d, name: "d.md", dir: "", path: "d.md", at: 1, projectId: "p", relative: "../out.md" },
      ],
      pinned: [
        { id: "same", handle: b, name: "b.md", dir: "", path: "b.md", at: 1 },
      ],
      session: [
        { id: "same", handle: a, name: "a.md", dir: "", path: "a.md", at: 1, projectId: "p", relative: "docs/a.md" },
      ],
    });
    expect(scoped.recent.map(entry => entry.id)).toEqual(["same", "dead", "trav"]);
    expect(scoped.recent[0]).toMatchObject({ projectId: "p", relative: "docs/a.md" });
    expect(scoped.recent[1]).not.toHaveProperty("projectId");
    expect(scoped.recent[1]).toMatchObject({ name: "c.md", path: "proj/c.md" });
    expect(scoped.recent[2]).not.toHaveProperty("projectId");
    expect(scoped.pinned).toEqual([]);
    expect(scoped.session.map(entry => entry.id)).toEqual(["same"]);

    // Identity, not file name: a different handle with the same name and id is a collision;
    // a structured clone of the same entry (isSameEntry true) shares the canonical id/handle,
    // a duplicate handle in one list is dropped, and session owners are validated.
    const base = new FakeFileHandle("notes.md", encoder.encode("# N\n"));
    const clone = new FakeFileHandle("notes.md", encoder.encode("# N\n"));
    clone.identity = base.identity;
    const namesake = new FakeFileHandle("notes.md", encoder.encode("# Other\n"));
    const identity = await sanitizeState({
      recent: [
        { id: "canon", handle: base, name: "notes.md", dir: "", path: "notes.md", at: 1 },
        { id: "second", handle: base, name: "notes.md", dir: "", path: "notes.md", at: 2 },
      ],
      pinned: [
        { id: "otherid", handle: clone, name: "notes.md", dir: "proj", path: "proj/notes.md", at: 1 },
        { id: "canon", handle: namesake, name: "notes.md", dir: "", path: "notes.md", at: 1 },
      ],
      session: [
        { id: "canon", handle: clone, name: "notes.md", dir: "", path: "notes.md", at: 1, owners: ["tabA", "bad id", "tabA"] },
      ],
    });
    expect(identity.recent.map(entry => entry.id)).toEqual(["canon"]);
    expect(identity.pinned.map(entry => entry.id)).toEqual(["canon"]);
    expect(identity.pinned[0]!.handle).toBe(base);
    expect(identity.session.map(entry => entry.id)).toEqual(["canon"]);
    expect(identity.session[0]!.handle).toBe(base);
    expect(identity.session[0]!.owners).toEqual(["tabA"]);

    // Extra content-like fields on a stored record never survive a read/write round trip.
    const store = new MemoryStore();
    (store.state.recent as unknown[]).push({
      id: "extra", handle: fileA(), name: "x.md", dir: "", path: "x.md", at: 1, text: "SECRET", bytes: 10, digest: "abc",
    });
    const host = makeHost(store);
    const view = await host.library.list();
    expect(view.recent).toHaveLength(1);
    expect(view.recent[0]).not.toHaveProperty("text");
    expect(store.writes).toBe(0);
  });
});

describe("browser library: session restore and permission (W5)", () => {
  it("names the document that was shown last, and forgets it with the session", async () => {
    const store = new MemoryStore();
    const ids = { value: 0 };
    const clock = { value: 1_000 };
    const handles = ["a.md", "b.md", "c.md"].map(name => new FakeFileHandle(name, encoder.encode(`# ${name}\n`)));
    const first = makeHost(store, { idSeq: ids, clock });
    handles.forEach((handle, index) => first.bind(`t${index}`, handle));
    await first.library.session.record(["t0", "t1", "t2"], "t1");
    const second = makeHost(store, { idSeq: ids, clock });
    const batch = await second.library.session.restore();
    expect(batch.documents.map(doc => doc.name)).toEqual(["a.md", "b.md", "c.md"]);
    expect(batch.active).toBe(batch.documents[1]!.token);
    // One that needs permission again is not there to show: the first one is.
    handles[1]!.queryResult = "prompt";
    expect(await makeHost(store, { idSeq: ids, clock }).library.session.restore()).not.toHaveProperty("active");
    handles[1]!.queryResult = "granted";
    // The first document needs no note: hosts and stores without one show it.
    await second.library.session.record(batch.documents.map(doc => doc.token!));
    expect(store.state).not.toHaveProperty("sessionActive");
    await second.library.session.record(batch.documents.map(doc => doc.token!), batch.documents[2]!.token!);
    expect(store.state).toHaveProperty("sessionActive");
    await second.library.clear();
    expect(store.state).not.toHaveProperty("sessionActive");
  });

  it("queries permission during restore, never prompts, carries blocked files, and restores after re-grant", async () => {
    const store = new MemoryStore();
    const ids = { value: 0 };
    const clock = { value: 1_000 };
    const a = fileA("# A\n");
    const b = new FakeFileHandle("b.md", encoder.encode("# B\n"));
    const first = makeHost(store, { idSeq: ids, clock });
    first.bind("ta", a);
    first.bind("tb", b);
    const firstEpoch = await first.library.epoch();
    await first.library.recordOpened([{ handle: a as unknown as FileSystemFileHandle }, { handle: b as unknown as FileSystemFileHandle }], firstEpoch, false);
    await first.library.session.record(["ta", "tb"]);
    expect(store.state.session.map(entry => entry.name)).toEqual(["a.md", "b.md"]);

    // Reload: A now needs permission; automatic restore must not ask the browser.
    a.queryResult = "prompt";
    a.requestResult = "granted";
    a.queryPermission.mockClear();
    a.requestPermission.mockClear();
    const second = makeHost(store, { idSeq: ids, clock });
    const batch = await second.library.session.restore();
    expect(batch.documents.map(doc => doc.name)).toEqual(["b.md"]);
    expect(batch.errors.map(error => error.name)).toEqual(["a.md"]);
    expect(batch.errors[0]?.message).toContain("grant access again");
    expect(a.queryPermission).toHaveBeenCalledWith({ mode: "read" });
    expect(a.requestPermission).not.toHaveBeenCalled();

    // The shell records the open bound file afterwards; A stays unrestored and carried in the session.
    await second.library.session.record([batch.documents[0]!.token!]);
    expect(store.state.session.map(entry => entry.name)).toEqual(["b.md", "a.md"]);

    // A user action (Library open) may request permission and settles the file; seen is stamped too.
    a.queryResult = "prompt";
    a.requestResult = "granted";
    const view = await second.library.list();
    const recentA = view.recent.find(entry => entry.name === "a.md")!;
    const opened = await second.library.open(recentA.id);
    expect(opened.errors).toEqual([]);
    expect(opened.documents[0]?.name).toBe("a.md");
    expect(a.requestPermission).toHaveBeenCalledWith({ mode: "read" });

    // Restore with a denied handle reports the error and keeps the entry; a granted one reopens.
    a.queryResult = "granted";
    b.queryResult = "denied";
    b.requestPermission.mockClear();
    const third = makeHost(store, { idSeq: ids, clock });
    const denied = await third.library.session.restore();
    expect(denied.documents.map(doc => doc.name)).toEqual(["a.md"]);
    expect(denied.errors.map(error => error.name)).toEqual(["b.md"]);
    expect(b.requestPermission).not.toHaveBeenCalled();
  });

  it("skips already open files, respects the free batch slots, and honours the restore toggle", async () => {
    const store = new MemoryStore();
    const host = makeHost(store);
    const handles = Array.from({ length: MAX_SESSION + 2 }, (_, index) => new FakeFileHandle(`s${index}.md`, encoder.encode(`# ${index}\n`)));
    for (let index = 0; index < handles.length; index++) host.bind(`t${index}`, handles[index]!);
    await host.library.session.record(handles.map((_, index) => `t${index}`));
    expect(store.state.session).toHaveLength(MAX_SESSION);

    // Fill all 32 slots with already open documents: restore has no room and returns nothing.
    const busy = makeHost(store);
    for (let index = 0; index < MAX_SESSION; index++) busy.bind(`open${index}`, handles[index]!);
    expect((await busy.library.session.restore()).documents).toEqual([]);

    // Two slots open: the other 30 session files restore, ordered.
    const partial = makeHost(store);
    partial.bind("open0", handles[0]!);
    partial.bind("open1", handles[1]!);
    const restored = await partial.library.session.restore();
    expect(restored.documents).toHaveLength(MAX_SESSION - 2);
    expect(restored.documents[0]?.name).toBe("s2.md");
    expect(restored.documents.every(doc => doc.name !== "s0.md" && doc.name !== "s1.md")).toBe(true);

    expect(await host.library.session.setting(null)).toEqual({ restore: true, persisted: true });
    expect(await host.library.session.setting(false)).toEqual({ restore: false, persisted: true });
    expect(store.state.restoreOff).toBe(true);
    expect(store.state.session).toEqual([]);
    expect(await host.library.session.restore()).toEqual({ documents: [], errors: [], canceled: false });
    expect(await host.library.session.setting(true)).toEqual({ restore: true, persisted: true });
  });

  it("reports persistence failure for the restore setting while applying it in memory, and degrades on an unreadable store", async () => {
    const store = new MemoryStore();
    const host = makeHost(store);
    store.failWrites = true;
    expect(await host.library.session.setting(false)).toEqual({ restore: false, persisted: false });
    expect(await host.library.session.setting(null)).toEqual({ restore: false, persisted: true });
    store.failWrites = false;
    expect(await host.library.session.setting(true)).toEqual({ restore: true, persisted: true });
    expect(store.state.restoreOff).toBe(false);

    const unreadable = new MemoryStore();
    unreadable.failReads = true;
    const degraded = makeHost(unreadable);
    const a = fileA("# A\n");
    expect(await degraded.library.list()).toEqual({ recent: [], pinned: [], projects: [] });
    await expect(degraded.library.recordOpened([{ handle: a as unknown as FileSystemFileHandle }], 0, false)).resolves.toBeUndefined();
    degraded.bind("ta", a);
    await expect(degraded.library.pinDocument("ta")).rejects.toThrow("could not be saved");
    expect((await degraded.library.list()).recent.map(entry => entry.name)).toEqual(["a.md"]);
    expect(unreadable.writes).toBe(0);
  });

  it("clears even after an unreadable load once storage answers again, as native Clear does", async () => {
    const store = new MemoryStore();
    const old = fileA("# Old\n");
    store.state.recent.push({ id: "old", handle: old as unknown as FileSystemFileHandle, name: "a.md", dir: "", path: "a.md", at: 1 });
    store.state.projects.push({ id: "p1", handle: new FakeDirHandle("proj") as unknown as FileSystemDirectoryHandle, name: "proj", at: 1 });
    store.state.restoreOff = true;
    store.revision = 4;
    store.failReads = true;
    const host = makeHost(store);
    expect(await host.library.list()).toEqual({ recent: [], pinned: [], projects: [] });
    expect(host.folders.has("p1")).toBe(false);

    // The next read succeeds: Clear re-reads the current revision, then overwrites it.
    store.failReads = false;
    await host.library.clear();
    expect(store.writes).toBe(1);
    expect(store.revision).toBe(5);
    expect(store.state.recent).toEqual([]);
    expect(store.state.projects).toEqual([]);
    expect(store.state.clearEpoch).toBe(1);
    expect(store.state.restoreOff).toBe(true);
    expect(await host.library.list()).toEqual({ recent: [], pinned: [], projects: [] });

    // Still unreadable: Clear clears memory, writes nothing and reports the failure.
    const stuck = new MemoryStore();
    stuck.state.recent.push({ id: "keep", handle: old as unknown as FileSystemFileHandle, name: "a.md", dir: "", path: "a.md", at: 1 });
    stuck.failReads = true;
    const degraded = makeHost(stuck);
    await degraded.library.list();
    await expect(degraded.library.clear()).rejects.toThrow("The library could not be cleared");
    expect(stuck.writes).toBe(0);
    expect((await degraded.library.list()).recent).toEqual([]);
  });

  it("reports explicit write failures without losing the in-memory change, then retries on the next change", async () => {
    const store = new MemoryStore();
    const host = makeHost(store);
    const a = fileA("# A\n");
    host.bind("ta", a);
    await host.library.recordOpened([{ handle: a as unknown as FileSystemFileHandle }], await host.library.epoch(), false);
    store.failWrites = true;
    await expect(host.library.pinDocument("ta")).rejects.toThrow("could not be saved");
    expect((await host.library.list()).pinned.map(entry => entry.name)).toEqual(["a.md"]);
    const revision = store.revision;
    store.failWrites = false;
    await host.library.unpin("missing");
    const recent = (await host.library.list()).recent[0]!;
    await host.library.forget(recent.id);
    expect(store.revision).toBe(revision + 1);
    expect(store.state.pinned.map(entry => entry.name)).toEqual(["a.md"]);
    expect(store.state.recent).toEqual([]);
  });

  it("merges concurrent tab writes by revision and lets another tab's Clear win over an in-flight open", async () => {
    const base = new MemoryStore();
    let release!: () => void;
    let reach!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const reached = new Promise<void>(resolve => { reach = resolve; });
    let armed = true;
    const delayed: LibraryStore = {
      persistent: true,
      read: () => base.read(),
      write: async (expected, state) => {
        if (armed) {
          armed = false;
          reach();
          await gate;
        }
        return base.write(expected, state);
      },
    };
    const a = fileA("# A\n");
    const b = new FakeFileHandle("b.md", encoder.encode("# B\n"));
    const hostA = makeHost(delayed);
    const hostB = makeHost(base);
    const epochA = await hostA.library.epoch();
    const epochB = await hostB.library.epoch();

    // Tab A reads revision 0 and stalls inside its write; tab B writes revision 1 meanwhile.
    const pending = hostA.library.recordOpened([{ handle: a as unknown as FileSystemFileHandle }], epochA, false);
    await reached;
    await hostB.library.recordOpened([{ handle: b as unknown as FileSystemFileHandle }], epochB, false);
    expect(base.revision).toBe(1);
    release();
    await pending;
    // Tab A's compare-and-swap failed, so it re-read and re-applied its change on top of B's.
    expect(base.revision).toBe(2);
    expect(base.state.recent.map(entry => entry.name).sort()).toEqual(["a.md", "b.md"]);
    expect((await hostA.library.list()).recent.map(entry => entry.name).sort()).toEqual(["a.md", "b.md"]);

    // Clear in tab A bumps the epoch; tab B's open started before it must not write its path back.
    const staleEpoch = await hostB.library.epoch();
    await hostA.library.clear();
    const writes = base.writes;
    await hostB.library.recordOpened([{ handle: b as unknown as FileSystemFileHandle }], staleEpoch, false);
    expect(base.writes).toBe(writes);
    expect(base.state.recent).toEqual([]);
    expect((await hostB.library.list()).recent).toEqual([]);
  });

  it("queues an epoch capture before a same-tab Clear while the first store read is pending", async () => {
    const base = new MemoryStore();
    let release!: () => void;
    let reached!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { reached = resolve; });
    let first = true;
    const delayed: LibraryStore = {
      persistent: true,
      read: async () => {
        if (first) { first = false; reached(); await gate; }
        return base.read();
      },
      write: (expected, state) => base.write(expected, state),
    };
    const host = makeHost(delayed);
    const a = fileA("# A\n");
    // Open starts and captures its epoch; Clear is issued before the delayed initial read returns.
    const epochPromise = host.library.epoch();
    await started;
    const clearPromise = host.library.clear();
    release();
    const [startedEpoch] = await Promise.all([epochPromise, clearPromise]);
    expect(startedEpoch).toBe(0);
    expect(base.state.clearEpoch).toBe(1);
    expect(base.state.recent).toEqual([]);

    // The open that began before Clear must not repopulate Recent afterwards.
    const writes = base.writes;
    await host.library.recordOpened([{ handle: a as unknown as FileSystemFileHandle }], startedEpoch, false);
    expect(base.writes).toBe(writes);
    expect(base.state.recent).toEqual([]);
    expect((await host.library.list()).recent).toEqual([]);
  });

  it("keeps a scanned project file's id when opened unpinned and seeds the same id after reload", async () => {
    const store = new MemoryStore();
    const root = new FakeDirHandle("proj");
    addFileAt(root, "notes/a.md", "# A\n");
    const host = makeHost(store, { pick: [root], idSeq: { value: 0 }, clock: { value: 1_000 } });
    const projectId = (await host.library.addProject())!;
    const scan = await host.library.scan(projectId);
    const row = scan.files.find(file => file.relative === "notes/a.md")!;
    const opened = await host.library.open(row.id);
    expect(opened.documents[0]?.name).toBe("a.md");
    const recent = (await host.library.list()).recent;
    expect(recent.map(entry => entry.id)).toEqual([row.id]);
    expect(recent[0]?.path).toBe("proj/notes/a.md");
    expect((await host.library.scan(projectId)).files.find(file => file.relative === "notes/a.md")?.id).toBe(row.id);

    const reloaded = makeHost(store, { clock: { value: 1_000 } });
    expect((await reloaded.library.list()).recent.map(entry => entry.id)).toEqual([row.id]);
    expect((await reloaded.library.scan(projectId)).files.find(file => file.relative === "notes/a.md")?.id).toBe(row.id);
  });

  it("unpinning a project drops its seen stamps and dead scopes while keeping display metadata", async () => {
    const store = new MemoryStore();
    const root = new FakeDirHandle("proj");
    const file = addFileAt(root, "docs/a.md", "# A\n", { modified: 100 });
    const host = makeHost(store, { pick: [root], idSeq: { value: 0 }, clock: { value: 1_000 } });
    const projectId = (await host.library.addProject())!;
    const row = (await host.library.scan(projectId)).files[0]!;
    await host.library.open(row.id);
    expect(store.state.seen.map(stamp => stamp.key)).toContain(`p:${projectId}:docs/a.md`);
    await host.library.unpin(projectId);
    expect(store.state.projects).toEqual([]);
    expect(host.folders.has(projectId)).toBe(false);
    expect(store.state.seen).toEqual([]);
    expect(store.state.recent[0]).not.toHaveProperty("projectId");
    expect(store.state.recent[0]).toMatchObject({ name: "a.md", path: "proj/docs/a.md" });
    // Opening the remaining Recent entry still works and writes no dead-project seen stamp;
    // its stored display metadata survives the reopen and a later pin.
    const recent = (await host.library.list()).recent[0]!;
    const reopened = await host.library.open(recent.id);
    expect(reopened.documents[0]?.name).toBe("a.md");
    expect(store.state.seen).toEqual([]);
    expect(store.state.recent[0]).toMatchObject({ id: recent.id, name: "a.md", dir: "proj\\docs", path: "proj/docs/a.md" });
    expect(await host.library.pinEntry(recent.id)).toBe(true);
    expect(store.state.pinned[0]).toMatchObject({ id: recent.id, name: "a.md", dir: "proj\\docs", path: "proj/docs/a.md" });
    expect(file.name).toBe("a.md");
  });

  it("merges session records across tabs and removes files closed by their own tab", async () => {
    const store = new MemoryStore();
    const x = new FakeFileHandle("x.md", encoder.encode("# X\n"));
    const a = new FakeFileHandle("a.md", encoder.encode("# A\n"));
    const c = new FakeFileHandle("c.md", encoder.encode("# C\n"));
    const seed = makeHost(store, { idSeq: { value: 0 }, clock: { value: 1_000 } });
    seed.bind("tx", x);
    await seed.library.session.record(["tx"]);
    expect(store.state.session.map(entry => entry.name)).toEqual(["x.md"]);

    // Both tabs load session [x.md]; B opens c.md, then A opens a.md: neither open drops the other.
    const tabA = makeHost(store, { idSeq: { value: 100 }, clock: { value: 1_000 } });
    const tabB = makeHost(store, { idSeq: { value: 200 }, clock: { value: 1_000 } });
    await tabA.library.list();
    await tabB.library.list();
    tabA.bind("ta", a);
    tabB.bind("tc", c);
    await tabB.library.session.record(["tc"]);
    expect(store.state.session.map(entry => entry.name)).toEqual(["c.md", "x.md"]);
    await tabA.library.session.record(["ta"]);
    expect(store.state.session.map(entry => entry.name).sort()).toEqual(["a.md", "c.md", "x.md"]);

    // Closing a.md in tab A removes it from the shared session; c.md and the carried x.md stay.
    await tabA.library.session.record([]);
    expect(store.state.session.map(entry => entry.name).sort()).toEqual(["c.md", "x.md"]);
  });

  it("keeps a shared session file while another live tab still owns it", async () => {
    const store = new MemoryStore();
    const x = new FakeFileHandle("x.md", encoder.encode("# X\n"));
    const tabA = makeHost(store, { clock: { value: 1_000 } });
    const tabB = makeHost(store, { clock: { value: 1_000 } });
    await tabA.library.list();
    await tabB.library.list();
    tabA.bind("txa", x);
    tabB.bind("txb", x);
    await tabA.library.session.record(["txa"]);
    await tabB.library.session.record(["txb"]);
    expect(store.state.session.map(entry => entry.name)).toEqual(["x.md"]);
    expect(store.state.session[0]!.owners?.sort()).toEqual([tabA.tabId, tabB.tabId].sort());

    // Closing in one tab releases only that tab's ownership; B still has x open.
    await tabA.library.session.record([]);
    expect(store.state.session.map(entry => entry.name)).toEqual(["x.md"]);
    expect(store.state.session[0]!.owners).toEqual([tabB.tabId]);
    await tabB.library.session.record([]);
    expect(store.state.session).toEqual([]);
  });

  it("prunes ownership of a tab that closed or unloaded when another tab records", async () => {
    const store = new MemoryStore();
    const x = new FakeFileHandle("x.md", encoder.encode("# X\n"));
    const a = makeHost(store);
    a.bind("ta", x);
    await a.library.session.record(["ta"]);
    expect(store.state.session[0]!.owners).toEqual([a.tabId]);
    a.close();
    const b = makeHost(store);
    await b.library.session.record([]);
    // x stays as a carried entry (a tab was closed with it open), without the dead owner id.
    expect(store.state.session.map(entry => entry.name)).toEqual(["x.md"]);
    expect(store.state.session[0]).not.toHaveProperty("owners");
  });

  it("drops stale owned entries when another tab clears and reopens x", async () => {
    const store = new MemoryStore();
    const x = new FakeFileHandle("x.md", encoder.encode("# X\n"));
    const tabA = makeHost(store);
    const tabB = makeHost(store);
    tabA.bind("txa", x);
    tabB.bind("txb", x);
    await tabA.library.list();
    await tabB.library.list();
    await tabA.library.session.record(["txa"]);
    await tabB.library.session.record(["txb"]);
    await tabA.library.clear();
    // B opens x into the new library and owns it; A's stale ownedOpen must not delete it on close.
    await tabB.library.session.record([]);
    await tabB.library.session.record(["txb"]);
    expect(store.state.session.map(entry => entry.name)).toEqual(["x.md"]);
    await tabA.library.session.record([]);
    expect(store.state.session.map(entry => entry.name)).toEqual(["x.md"]);
  });

  it("invalidates carried session entries when reopen is turned off then on", async () => {
    const store = new MemoryStore();
    const y = new FakeFileHandle("y.md", encoder.encode("# Y\n"));
    const tabA = makeHost(store);
    const holder = makeHost(store);
    holder.bind("ty", y);
    await holder.library.session.record(["ty"]);
    const stale = makeHost(store);
    await stale.library.list();
    await stale.library.session.record([]);
    expect(store.state.session.map(entry => entry.name)).toEqual(["y.md"]);
    expect(await tabA.library.session.setting(false)).toEqual({ restore: false, persisted: true });
    expect(await tabA.library.session.setting(true)).toEqual({ restore: true, persisted: true });
    expect(store.state.session).toEqual([]);
    await stale.library.session.record([]);
    expect(store.state.session).toEqual([]);
  });

  it("preserves a pending unsaved change when another tab moves the store", async () => {
    const store = new MemoryStore();
    const a = new FakeFileHandle("a.md", encoder.encode("# A\n"));
    const b = new FakeFileHandle("b.md", encoder.encode("# B\n"));
    const tabA = makeHost(store);
    const tabB = makeHost(store);
    tabA.bind("ta", a);
    tabB.bind("tb", b);
    await tabA.library.recordOpened([{ handle: a as unknown as FileSystemFileHandle }], await tabA.library.epoch(), false);
    store.failWrites = true;
    await expect(tabA.library.pinDocument("ta")).rejects.toThrow("could not be saved");
    expect((await tabA.library.list()).pinned.map(entry => entry.name)).toEqual(["a.md"]);
    store.failWrites = false;
    // Tab B writes and moves the stored revision while tab A still has the failed pin pending.
    await tabB.library.recordOpened([{ handle: b as unknown as FileSystemFileHandle }], await tabB.library.epoch(), false);
    expect(store.state.recent.map(entry => entry.name)).toEqual(["b.md"]);
    const recentA = (await tabA.library.list()).recent[0]!;
    await expect(tabA.library.forget(recentA.id)).rejects.toThrow("could not be saved");
    // The pending pin and the attempted change both stay in memory instead of vanishing.
    const view = await tabA.library.list();
    expect(view.pinned.map(entry => entry.name)).toEqual(["a.md"]);
    expect(view.recent).toEqual([]);
    expect(store.state.pinned).toEqual([]);
  });

  it("lets a Clear that lands during a slow restore win over its state update", async () => {
    const store = new MemoryStore();
    const x = new FakeFileHandle("x.md", encoder.encode("# X\n"));
    const seed = makeHost(store);
    seed.bind("tx", x);
    await seed.library.session.record(["tx"]);
    seed.close();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let entered!: () => void;
    const reached = new Promise<void>(resolve => { entered = resolve; });
    let armed = true;
    const reader = makeHost(store, {
      onRestore: async () => {
        if (!armed) return;
        armed = false;
        entered();
        await gate;
      },
    });
    const restoring = reader.library.session.restore();
    await reached;
    await reader.library.clear();
    release();
    const batch = await restoring;
    expect(batch).toEqual({ documents: [], errors: [], canceled: false });
    expect(reader.tokens.size).toBe(0);
    expect(store.state.session).toEqual([]);
    await reader.library.session.record([]);
    expect(store.state.session).toEqual([]);
    expect(store.state.clearEpoch).toBe(1);
  });

  it("enforces the aggregate 25 MB limit during restore and carries over-budget files", async () => {
    const store = new MemoryStore();
    const big = (name: string, size: number) => new FakeFileHandle(name, new Uint8Array(size).fill(0x61));
    const first = big("big1.md", 13_000_000);
    const second = big("big2.md", 13_000_000);
    const small = big("small.md", 500);
    const writer = makeHost(store);
    writer.bind("t1", first);
    writer.bind("t2", second);
    writer.bind("t3", small);
    await writer.library.session.record(["t1", "t2", "t3"]);
    writer.close();

    const reader = makeHost(store);
    const batch = await reader.library.session.restore();
    expect(batch.documents.map(doc => doc.name)).toEqual(["big1.md", "small.md"]);
    expect(batch.errors.map(error => error.name)).toEqual(["big2.md"]);
    expect(batch.errors[0]!.message).toContain("25 MB");
    await reader.library.session.record(batch.documents.map(doc => doc.token!));
    expect(store.state.session.map(entry => entry.name)).toEqual(["big1.md", "small.md", "big2.md"]);
  });

  it("counts already-open text against the restore budget and keeps over-budget entries", async () => {
    const store = new MemoryStore();
    const ids = { value: 0 };
    const clock = { value: 1_000 };
    const launch = new FakeFileHandle("launch.md", new Uint8Array(20_000_000).fill(0x61));
    const remembered = new FakeFileHandle("remembered.md", new Uint8Array(10_000_000).fill(0x61));
    const writer = makeHost(store, { idSeq: ids, clock });
    writer.bind("tr", remembered);
    await writer.library.session.record(["tr"]);
    writer.close();

    // A launched file is already open when startup restore runs; its bytes leave only 5 MB free.
    const reader = makeHost(store, { idSeq: ids, clock });
    reader.bind("tl", launch);
    const batch = await reader.library.session.restore();
    expect(batch.documents).toEqual([]);
    expect(batch.errors.map(error => error.name)).toEqual(["remembered.md"]);
    expect(batch.errors[0]!.message).toContain("25 MB");
    await reader.library.session.record(["tl"]);
    expect(store.state.session.map(entry => entry.name).sort()).toEqual(["launch.md", "remembered.md"]);
    // The entry stays carried: the next startup still reports it instead of dropping it.
    reader.close();
    const next = makeHost(store, { idSeq: ids, clock });
    next.bind("tl", launch);
    const later = await next.library.session.restore();
    expect(later.documents).toEqual([]);
    expect(later.errors.map(error => error.name)).toEqual(["remembered.md"]);
  });

  it("does not resurrect a carried entry that another tab opened and closed", async () => {
    const store = new MemoryStore();
    const x = new FakeFileHandle("x.md", encoder.encode("# X\n"));
    const seed = makeHost(store);
    seed.bind("tx", x);
    const epoch = await seed.library.epoch();
    await seed.library.recordOpened([{ handle: x as unknown as FileSystemFileHandle }], epoch, false);
    await seed.library.session.record(["tx"]);
    seed.close();

    // Both tabs start with x in their carried (unrestored) session and cannot query permission.
    x.queryResult = "prompt";
    x.requestResult = "granted";
    const tabA = makeHost(store);
    const tabB = makeHost(store);
    expect((await tabA.library.session.restore()).documents).toEqual([]);
    expect((await tabB.library.session.restore()).documents).toEqual([]);

    // B opens x from Recent, records it, then closes it: x leaves the stored session.
    const recent = (await tabB.library.list()).recent.find(entry => entry.name === "x.md")!;
    const opened = await tabB.library.open(recent.id);
    await tabB.library.session.record([opened.documents[0]!.token!]);
    expect(store.state.session.map(entry => entry.name)).toEqual(["x.md"]);
    await tabB.library.session.record([]);
    expect(store.state.session).toEqual([]);

    // A still carries x from startup, but recording from A must not put it back.
    await tabA.library.session.record([]);
    expect(store.state.session).toEqual([]);
  });

  it("does not carry a restored file back after it is closed before the next record", async () => {
    const store = new MemoryStore();
    const x = new FakeFileHandle("x.md", encoder.encode("# X\n"));
    const first = makeHost(store, { idSeq: { value: 0 }, clock: { value: 1_000 } });
    first.bind("tx", x);
    await first.library.session.record(["tx"]);
    first.close(); // the page unloads: its Web Lock/ownership is gone
    const second = makeHost(store, { idSeq: { value: 100 }, clock: { value: 1_000 } });
    const restored = await second.library.session.restore();
    expect(restored.documents.map(doc => doc.name)).toEqual(["x.md"]);
    await second.library.session.record([]);
    expect(store.state.session).toEqual([]);
  });

  it("stores one project when two tabs add the same folder concurrently", async () => {
    const store = new MemoryStore();
    const root = new FakeDirHandle("proj");
    let release!: () => void;
    let reached!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const entered = new Promise<void>(resolve => { reached = resolve; });
    let armed = true;
    const delayed: LibraryStore = {
      persistent: true,
      read: () => store.read(),
      write: async (expected, state) => {
        if (armed) {
          armed = false;
          reached();
          await gate;
        }
        return store.write(expected, state);
      },
    };
    const tabA = makeHost(delayed, { pick: [root], idSeq: { value: 100 }, clock: { value: 2_000 } });
    const tabB = makeHost(delayed, { pick: [root], idSeq: { value: 200 }, clock: { value: 2_000 } });
    const pendingA = tabA.library.addProject();
    await entered;
    const idB = await tabB.library.addProject();
    expect(idB).toBeTruthy();
    release();
    const idA = await pendingA;
    expect(idA).toBe(idB);
    expect(store.state.projects.map(project => project.id)).toEqual([idB]);
    expect(tabA.folders.list().map(project => project.id)).toEqual([idB]);
    expect(tabB.folders.list().map(project => project.id)).toEqual([idB]);
  });

  it("keeps existing projects when two tabs add folders past capacity", async () => {
    const store = new MemoryStore();
    const existing = Array.from({ length: MAX_PROJECTS - 1 }, (_, index) => new FakeDirHandle(`p${index}`));
    store.state.projects = existing.map((handle, index) => ({
      id: `p${index}`, handle: handle as unknown as FileSystemDirectoryHandle, name: handle.name, at: index,
    }));
    const rootA = new FakeDirHandle("a");
    const rootB = new FakeDirHandle("b");
    const tabA = makeHost(store, { pick: [rootA], idSeq: { value: 1000 }, clock: { value: 2_000 } });
    const tabB = makeHost(store, { pick: [rootB], idSeq: { value: 2000 }, clock: { value: 2_000 } });
    await Promise.all([tabA.library.list(), tabB.library.list()]);
    const results = await Promise.allSettled([tabA.library.addProject(), tabB.library.addProject()]);
    expect(results.map(result => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    const rejected = results.find(result => result.status === "rejected") as PromiseRejectedResult;
    expect((rejected.reason as Error).message).toContain(`at most ${MAX_PROJECTS} projects`);
    const winner = results.find(result => result.status === "fulfilled") as PromiseFulfilledResult<string | null>;
    expect(winner.value).toBeTruthy();
    expect(store.state.projects).toHaveLength(MAX_PROJECTS);
    expect(store.state.projects.map(project => project.id)).toEqual(expect.arrayContaining(existing.map((_, index) => `p${index}`)));
    expect(store.state.projects[0]?.id).toBe(winner.value);
    // Neither tab keeps a stray local folder grant: both lists match the persisted projects.
    const persisted = store.state.projects.map(project => project.id).sort();
    expect(tabA.folders.list().map(project => project.id).sort()).toEqual(persisted);
    expect(tabB.folders.list().map(project => project.id).sort()).toEqual(persisted);
  });

  it("reconciles tagged same-name handles without pairwise handle comparisons", async () => {
    const handles = Array.from({ length: MAX_RECENT }, (_, index) => new FakeFileHandle("index.md", encoder.encode(`# ${index}\n`)));
    const spies = handles.map(handle => vi.spyOn(handle, "isSameEntry"));
    const state = await sanitizeState({
      ...emptyState(),
      recent: handles.map((handle, index) => ({
        id: `f${index}`, handle: handle as unknown as FileSystemFileHandle, name: "index.md", dir: "", path: `p${index}/index.md`, at: index, handleKey: `k${index}`,
      })),
    });
    expect(state.recent).toHaveLength(MAX_RECENT);
    expect(state.recent.map(entry => entry.handleKey)).toEqual(handles.map((_, index) => `k${index}`));
    expect(spies.reduce((total, spy) => total + spy.mock.calls.length, 0)).toBe(0);

    // A forged tag shared by different handles never aliases them.
    const first = new FakeFileHandle("index.md", encoder.encode("# A\n"));
    const second = new FakeFileHandle("index.md", encoder.encode("# B\n"));
    const collided = await sanitizeState({
      ...emptyState(),
      recent: [
        { id: "a", handle: first as unknown as FileSystemFileHandle, name: "index.md", dir: "", path: "a/index.md", at: 1, handleKey: "shared" },
        { id: "b", handle: second as unknown as FileSystemFileHandle, name: "index.md", dir: "", path: "b/index.md", at: 2, handleKey: "shared" },
      ],
    });
    expect(collided.recent.map(entry => entry.id)).toEqual(["a", "b"]);
    expect(collided.recent[0]!.handleKey).toBe("shared");
    expect(collided.recent[1]!.handleKey).not.toBe("shared");
  });

  it("serializes snapshot reads with mutations so a stale read never overwrites a write", async () => {
    const base = new MemoryStore();
    let reads = 0;
    let release!: () => void;
    let stalled!: () => void;
    const stalledPromise = new Promise<void>(resolve => { stalled = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const store: LibraryStore = {
      persistent: true,
      read: async () => {
        reads += 1;
        if (reads === 2) {
          const snapshot = await base.read();
          stalled();
          await gate;
          return snapshot;
        }
        return base.read();
      },
      write: (expected, state) => base.write(expected, state),
    };
    const host = makeHost(store);
    const listed = host.library.list();
    await stalledPromise;
    const opened = host.library.recordOpened([{ handle: fileA() as unknown as FileSystemFileHandle }], 0, false);
    release();
    await Promise.all([listed, opened]);
    expect(((await host.library.list()).recent ?? []).map(entry => entry.name)).toEqual(["a.md"]);
    expect(base.state.recent.map(entry => entry.name)).toEqual(["a.md"]);
  });

  it("registers a project another tab added so a refresh can scan it", async () => {
    const store = new MemoryStore();
    const root = new FakeDirHandle("proj");
    addFileAt(root, "notes/a.md", "# A\n");
    const tabA = makeHost(store, { pick: [root], idSeq: { value: 0 }, clock: { value: 1_000 } });
    const tabB = makeHost(store, { idSeq: { value: 100 }, clock: { value: 1_000 } });
    await tabB.library.list();
    const projectId = (await tabA.library.addProject())!;
    // Tab B sees the stored project on refresh and its folder resolver knows the handle.
    const listed = await tabB.library.list();
    expect(listed.projects.map(project => project.id)).toEqual([projectId]);
    const scan = await tabB.library.scan(projectId);
    expect(scan.files.map(file => file.relative)).toEqual(["notes/a.md"]);
  });

  it("drops carried session entries when another tab clears the library", async () => {
    const store = new MemoryStore();
    const a = fileA("# A\n");
    const first = makeHost(store, { idSeq: { value: 0 }, clock: { value: 1_000 } });
    first.bind("ta", a);
    await first.library.session.record(["ta"]);

    // Tab A reloads while A needs permission: restore carries it without reopening or prompting.
    a.queryResult = "prompt";
    a.requestResult = "granted";
    const tabA = makeHost(store, { idSeq: { value: 0 }, clock: { value: 1_000 } });
    const blocked = await tabA.library.session.restore();
    expect(blocked.documents).toEqual([]);
    expect(blocked.errors.map(error => error.name)).toEqual(["a.md"]);
    await tabA.library.session.record([]);
    expect(store.state.session.map(entry => entry.name)).toEqual(["a.md"]);

    // Tab B clears; the carried handle in tab A must not bring the forgotten entry back.
    const tabB = makeHost(store, { idSeq: { value: 0 }, clock: { value: 1_000 } });
    await tabB.library.clear();
    expect(store.state.session).toEqual([]);
    await tabA.library.session.record([]);
    expect(store.state.session).toEqual([]);
    expect(store.state.clearEpoch).toBe(1);
    expect(a.requestPermission).not.toHaveBeenCalled();
  });

  it("lists metadata without touching permissions or writing, and reads templates read-only", async () => {
    const store = new MemoryStore();
    const root = new FakeDirHandle("proj");
    addFileAt(root, "templates/T.md", "# {{title}}\n");
    addFileAt(root, "notes.md", "# Notes\n");
    const first = makeHost(store, { pick: [root] });
    const projectId = (await first.library.addProject())!;

    const second = makeHost(store);
    const writes = store.writes;
    root.queryPermission.mockClear();
    root.requestPermission.mockClear();
    const view = await second.library.list();
    expect(view.projects.map(project => project.name)).toEqual(["proj"]);
    expect(root.queryPermission).not.toHaveBeenCalled();
    expect(root.requestPermission).not.toHaveBeenCalled();
    expect(store.writes).toBe(writes);

    // Scanning and reading a template still never writes to the store or records a recent/seen entry.
    const scan = await second.library.scan(projectId);
    const templateId = scan.files.find(file => file.relative === "templates/T.md")!.id;
    expect(await second.library.readTemplate(templateId)).toEqual({ name: "T.md", text: "# {{title}}\n" });
    expect(store.writes).toBe(writes);
    expect(store.state.recent).toEqual([]);
    expect(store.state.seen).toEqual([]);
    await expect(second.library.list()).resolves.toMatchObject({ recent: [] });
  });
});
