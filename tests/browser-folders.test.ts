import { describe, expect, it, vi } from "vitest";
import type { OpenBatch } from "../src/desktop/native";
import { createFolders, NeedsFolder, type DirHandle, type FolderDeps } from "../src/desktop/hosts/folders";
import { MAX_IMAGE_BYTES, MAX_TEMPLATE_BYTES, SCAN_DIRS, SCAN_FILES, SCAN_TIME_MS } from "../src/desktop/hosts/paths";

type PermissionResult = "granted" | "denied" | "prompt";
const encoder = new TextEncoder();
const bytesOf = (text: string): Uint8Array => encoder.encode(text);

/** In-memory File System Access handles shaped for the W4 folder host (web parity W4). */
class FakeFileHandle {
  readonly kind = "file" as const;
  parent: FakeDirHandle | null = null;
  modified: number;
  sizeOverride?: number;
  getFileError?: Error;
  constructor(public name: string, public bytes: Uint8Array, options: { modified?: number; size?: number } = {}) {
    this.modified = options.modified ?? 1_000;
    this.sizeOverride = options.size;
  }
  async getFile(): Promise<File> {
    if (this.getFileError) throw this.getFileError;
    const bytes = this.bytes;
    return {
      name: this.name,
      size: this.sizeOverride ?? bytes.length,
      lastModified: this.modified,
      type: "",
      arrayBuffer: async () => bytes.slice().buffer as ArrayBuffer,
    } as unknown as File;
  }
  async isSameEntry(other: unknown): Promise<boolean> { return other === this; }
}

class FakeDirHandle {
  readonly kind = "directory" as const;
  parent: FakeDirHandle | null = null;
  children = new Map<string, FakeDirHandle | FakeFileHandle>();
  entriesCalls = 0;
  entriesError?: Error;
  entriesGate?: Promise<void>;
  lookupError?: string;
  queryPermission?: (options: { mode: "read" | "readwrite" }) => Promise<PermissionResult>;
  requestPermission?: (options: { mode: "read" | "readwrite" }) => Promise<PermissionResult>;
  constructor(public name: string) {}
  addDir(name: string): FakeDirHandle {
    const child = new FakeDirHandle(name);
    child.parent = this;
    this.children.set(name, child);
    return child;
  }
  addFile(name: string, bytes: Uint8Array | string, options: { modified?: number; size?: number } = {}): FakeFileHandle {
    const child = new FakeFileHandle(name, typeof bytes === "string" ? bytesOf(bytes) : bytes, options);
    child.parent = this;
    this.children.set(name, child);
    return child;
  }
  async *entries(): AsyncIterableIterator<[string, FakeDirHandle | FakeFileHandle]> {
    this.entriesCalls += 1;
    if (this.entriesGate) await this.entriesGate;
    if (this.entriesError) throw this.entriesError;
    for (const entry of [...this.children.entries()]) yield entry;
  }
  async getDirectoryHandle(name: string): Promise<FakeDirHandle> {
    if (this.lookupError) throw new DOMException("denied", this.lookupError);
    const child = this.children.get(name);
    if (!child) throw new DOMException("missing", "NotFoundError");
    if (child.kind !== "directory") throw new DOMException("type mismatch", "TypeMismatchError");
    return child;
  }
  async getFileHandle(name: string): Promise<FakeFileHandle> {
    if (this.lookupError) throw new DOMException("denied", this.lookupError);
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

const permission = (result: PermissionResult) =>
  vi.fn(async (_options: { mode: "read" | "readwrite" }): Promise<PermissionResult> => result);
const rejectingPermission = () =>
  vi.fn(async (_options: { mode: "read" | "readwrite" }): Promise<PermissionResult> => {
    throw new DOMException("boom", "NotAllowedError");
  });

function openBatch(handles: FileSystemFileHandle[]): OpenBatch {
  return {
    documents: handles.map((handle, index) => ({
      name: handle.name, text: "", bytes: 0, token: `open-${index}`, path: handle.name, dir: "",
    })),
    errors: [], canceled: false,
  };
}

interface Harness {
  root: FakeDirHandle & DirHandle;
  folders: ReturnType<typeof createFolders>;
  deps: FolderDeps;
  pick: FakeDirHandle[];
  tokens: Map<string, FakeFileHandle>;
  opened: FakeFileHandle[];
  bind(token: string, handle: FakeFileHandle): void;
}

function addFileAt(root: FakeDirHandle, path: string, bytes: Uint8Array | string, options: { modified?: number; size?: number } = {}): FakeFileHandle {
  const parts = path.split("/");
  let current = root;
  for (const part of parts.slice(0, -1)) {
    const existing = current.children.get(part);
    current = existing instanceof FakeDirHandle ? existing : current.addDir(part);
  }
  return current.addFile(parts.at(-1)!, bytes, options);
}

function harness(root = new FakeDirHandle("proj"), now?: () => number): Harness {
  const pick: FakeDirHandle[] = [];
  const tokens = new Map<string, FakeFileHandle>();
  const opened: FakeFileHandle[] = [];
  const deps: FolderDeps = {
    open: vi.fn(async handles => { opened.push(...handles as FakeFileHandle[]); return openBatch(handles); }),
    handleOf: token => tokens.get(token) as unknown as FileSystemFileHandle | undefined,
    pick: vi.fn(async () => {
      const next = pick.shift();
      if (!next) throw new DOMException("canceled", "AbortError");
      return next as unknown as DirHandle;
    }),
    ...(now ? { now } : {}),
  };
  const folders = createFolders(deps);
  const dirHandler = root as FakeDirHandle & DirHandle;
  return {
    root: dirHandler, folders, deps, pick, tokens, opened,
    bind: (token, handle) => { tokens.set(token, handle); },
  };
}

const relativeSet = (scan: { files: Array<{ relative: string; agent: boolean }> }): string[] =>
  scan.files.map(file => `${file.relative}:${file.agent}`).sort();

describe("browser folders: grant model and permissions (W4)", () => {
  it("treats a canceled picker as no project, dedupes the same folder and lists it", async () => {
    const h = harness();
    expect(await h.folders.add()).toBeNull();
    h.pick.push(h.root);
    const id = await h.folders.add();
    expect(id).toMatch(/^[0-9a-f]{24}$/);
    h.pick.push(h.root);
    expect(await h.folders.add()).toBe(id);
    expect(h.folders.list()).toEqual([{ id, name: "proj", dir: "", path: "proj", at: expect.any(Number) }]);
    expect(h.folders.has(id!)).toBe(true);
  });

  it("queries and requests read permission: granted skips request, prompt asks once, deny/reject is an access error", async () => {
    // query granted: request is never called
    const granted = harness();
    granted.root.addFile("a.md", "# A\n");
    granted.root.queryPermission = permission("granted");
    granted.root.requestPermission = permission("denied");
    granted.pick.push(granted.root);
    const id = (await granted.folders.add())!;
    expect((await granted.folders.scan(id)).files.map(file => file.name)).toEqual(["a.md"]);
    expect(granted.root.queryPermission).toHaveBeenCalledWith({ mode: "read" });
    expect(granted.root.requestPermission).not.toHaveBeenCalled();

    // prompt then request granted
    const asked = harness();
    asked.root.addFile("a.md", "# A\n");
    asked.root.queryPermission = permission("prompt");
    asked.root.requestPermission = permission("granted");
    asked.pick.push(asked.root);
    const askedId = (await asked.folders.add())!;
    expect((await asked.folders.scan(askedId)).files).toHaveLength(1);
    expect(asked.root.requestPermission).toHaveBeenCalledWith({ mode: "read" });

    // prompt then request denied: reported as the same access error
    const denied = harness();
    denied.root.queryPermission = permission("prompt");
    denied.root.requestPermission = permission("denied");
    denied.pick.push(denied.root);
    const deniedId = (await denied.folders.add())!;
    await expect(denied.folders.scan(deniedId)).rejects.toThrow("MDviewer no longer has access to proj. Choose it again.");

    // query or request rejection: also the access error, never a raw DOMException
    const queryReject = harness();
    queryReject.root.queryPermission = rejectingPermission();
    queryReject.root.requestPermission = permission("granted");
    queryReject.pick.push(queryReject.root);
    const queryId = (await queryReject.folders.add())!;
    await expect(queryReject.folders.scan(queryId)).rejects.toThrow("MDviewer no longer has access to proj. Choose it again.");
    expect(queryReject.root.requestPermission).not.toHaveBeenCalled();

    const requestReject = harness();
    requestReject.root.queryPermission = permission("prompt");
    requestReject.root.requestPermission = rejectingPermission();
    requestReject.pick.push(requestReject.root);
    const requestId = (await requestReject.folders.add())!;
    await expect(requestReject.folders.scan(requestId)).rejects.toThrow("MDviewer no longer has access to proj. Choose it again.");
  });

  it("raises NeedsFolder for links/images outside every grant and resolves once the folder is granted", async () => {
    const root = new FakeDirHandle("proj");
    const docs = root.addDir("docs");
    const guide = docs.addFile("guide.md", "Guide");
    docs.addFile("next.md", "Next");
    const h = harness(root);
    h.bind("guide", guide);
    await expect(h.folders.openRelative("guide", "next.md")).rejects.toBeInstanceOf(NeedsFolder);
    await expect(h.folders.openRelative("guide", "next.md")).rejects.toMatchObject({ name: "NeedsFolder" });
    await expect(h.folders.readAsset("guide", "img/pic.png")).rejects.toThrow("not-local");
    await expect(h.folders.scan("missing")).rejects.toThrow("This project is no longer in the library.");
    h.pick.push(root);
    await h.folders.add();
    expect((await h.folders.openRelative("guide", "next.md")).documents[0]?.name).toBe("next.md");
  });
});

describe("browser folders: bounded scan and stable ids (W4)", () => {
  it("scans Markdown and agent data, skips build folders/worktrees and reports depth truncation", async () => {
    const root = new FakeDirHandle("proj");
    for (const [path, modified] of [
      ["README.md", 10], ["CLAUDE.md", 20], [".claude/agents/reviewer.md", 30], [".claude/settings.json", 40],
      [".codex/config.toml", 50], [".mcp.json", 60], ["docs/memory/note.md", 70], ["src/notes.markdown", 80],
      ["src/code.rs", 90], ["node_modules/pkg/README.md", 100], [".git/info.md", 110], ["target/doc.md", 120],
      ["dist/a.md", 130], ["build/b.md", 140], [".venv/c.md", 150], [".claude/worktrees/copy/README.md", 160],
      [".claude/worktrees/copy/.claude/settings.json", 170], [".codex/auth.json", 180], [".claude/.credentials.json", 190],
      ["docs/.mcp.json", 200],
    ] as const) {
      const parts = path.split("/");
      let dirHandle = root;
      for (const part of parts.slice(0, -1)) dirHandle = dirHandle.children.get(part) as FakeDirHandle ?? dirHandle.addDir(part);
      dirHandle.addFile(parts.at(-1)!, "x", { modified });
    }
    // A directory at relative depth 8 is skipped and marks the scan truncated.
    let deep: FakeDirHandle = root;
    for (let level = 0; level < 8; level++) deep = deep.addDir(`d${level}`);
    deep.addFile("too-deep.md", "x");
    let edge: FakeDirHandle = root;
    for (let level = 0; level < 7; level++) edge = edge.addDir(`e${level}`);
    edge.addFile("edge.md", "x", { modified: 5 });
    const h = harness(root);
    h.pick.push(root);
    const id = (await h.folders.add())!;
    const scan = await h.folders.scan(id);
    expect(scan.truncated).toBe(true);
    expect(relativeSet(scan)).toEqual([
      ".claude/agents/reviewer.md:true", ".claude/settings.json:true", ".codex/config.toml:true", ".mcp.json:true",
      "CLAUDE.md:true", "README.md:false", "docs/memory/note.md:true", "src/notes.markdown:false",
      "e0/e1/e2/e3/e4/e5/e6/edge.md:false",
    ].sort());
  });

  it("stops at the 5,000-file bound and reports truncated", async () => {
    const root = new FakeDirHandle("proj");
    for (let index = 0; index < SCAN_FILES + 5; index++) root.addFile(`${index}.md`, "");
    const h = harness(root);
    h.pick.push(root);
    const id = (await h.folders.add())!;
    const scan = await h.folders.scan(id);
    expect(scan.files).toHaveLength(SCAN_FILES);
    expect(scan.truncated).toBe(true);
  });

  it("stops at the 10,000-directory bound and reports truncated", async () => {
    const root = new FakeDirHandle("proj");
    for (let index = 0; index < SCAN_DIRS; index++) root.addDir(`d${index}`);
    root.addFile("a.md", "x");
    const h = harness(root);
    h.pick.push(root);
    const id = (await h.folders.add())!;
    const scan = await h.folders.scan(id);
    expect(scan.truncated).toBe(true);
  });

  it("stops inside one large folder when the 5-second deadline passes", async () => {
    const root = new FakeDirHandle("proj");
    for (let index = 0; index < 6; index++) root.addFile(`n${index}.md`, "x");
    let calls = 0;
    // Call 1 computes the deadline; calls 2-3 pass the directory and first entry checks; after that the deadline passed.
    const now = (): number => {
      calls += 1;
      return calls <= 3 ? 0 : SCAN_TIME_MS + 1;
    };
    const h = harness(root, now);
    h.pick.push(root);
    const id = (await h.folders.add())!;
    const scan = await h.folders.scan(id);
    expect(scan.truncated).toBe(true);
    expect(scan.files.map(file => file.name)).toEqual(["n0.md"]);
  });

  it("keeps stable ids across rescans, coalesces concurrent scans, prunes deleted files and cleans up remove/clear", async () => {
    const root = new FakeDirHandle("proj");
    const a = root.addFile("a.md", "A");
    root.addFile("b.md", "B");
    root.addFile("sub/c.md", "C");
    const h = harness(root);
    h.pick.push(root);
    const projectId = (await h.folders.add())!;
    const first = await h.folders.scan(projectId);
    const idsByRelative = (scan: typeof first) => new Map(scan.files.map(file => [file.relative, file.id]));
    const firstIds = idsByRelative(first);
    expect(new Set(firstIds.values()).size).toBe(3);
    const second = await h.folders.scan(projectId);
    expect(idsByRelative(second)).toEqual(firstIds);

    // Concurrent scans coalesce into one walk, not interleaved map updates.
    let release!: () => void;
    root.entriesGate = new Promise<void>(resolve => { release = resolve; });
    root.entriesCalls = 0;
    const p1 = h.folders.scan(projectId);
    const p2 = h.folders.scan(projectId);
    expect(p1).toBe(p2);
    await vi.waitFor(() => expect(root.entriesCalls).toBe(1));
    release();
    const [left, right] = await Promise.all([p1, p2]);
    expect(idsByRelative(left)).toEqual(firstIds);
    expect(idsByRelative(right)).toEqual(firstIds);
    root.entriesGate = undefined;

    // Open uses the scanned handle; a deleted file is pruned on rescan and its old id stops resolving.
    const oldA = firstIds.get("a.md")!;
    const oldB = firstIds.get("b.md")!;
    expect((await h.folders.open(oldA))?.documents[0]?.name).toBe("a.md");
    expect(h.opened.at(-1)).toBe(a);
    root.children.delete("b.md");
    const third = await h.folders.scan(projectId);
    expect(idsByRelative(third).get("a.md")).toBe(oldA);
    expect(idsByRelative(third).has("b.md")).toBe(false);
    expect(await h.folders.open(oldB)).toBeNull();
    expect(await h.folders.open(oldA)).not.toBeNull();
    expect((await h.folders.open(oldA))?.documents[0]?.name).toBe("a.md");

    // Removing the project drops its scanned handles and ids.
    h.folders.remove(projectId);
    expect(h.folders.has(projectId)).toBe(false);
    expect(await h.folders.open(oldA)).toBeNull();
    await expect(h.folders.scan(projectId)).rejects.toThrow("This project is no longer in the library.");
    // Re-adding the same folder gets a fresh project and fresh ids (ids are never reused after removal).
    h.pick.push(root);
    const nextProject = (await h.folders.add())!;
    const readded = await h.folders.scan(nextProject);
    expect(idsByRelative(readded).get("a.md")).not.toBe(oldA);

    // Clearing the library drops everything and leaves old ids unresolved.
    h.folders.clear();
    expect(h.folders.list()).toEqual([]);
    expect(await h.folders.open(idsByRelative(readded).get("a.md")!)).toBeNull();
    await expect(h.folders.scan(nextProject)).rejects.toThrow("This project is no longer in the library.");
  });

  it("a project removed mid-scan rejects without committing scanned entries", async () => {
    const root = new FakeDirHandle("proj");
    root.addFile("a.md", "A");
    const h = harness(root);
    h.pick.push(root);
    const projectId = (await h.folders.add())!;
    let release!: () => void;
    root.entriesGate = new Promise<void>(resolve => { release = resolve; });
    const scanning = h.folders.scan(projectId);
    await vi.waitFor(() => expect(root.entriesCalls).toBe(1));
    h.folders.remove(projectId);
    release();
    await expect(scanning).rejects.toThrow("This project is no longer in the library.");
  });

  it("removing or clearing mid-walk stops at the next entry instead of reading the whole folder", async () => {
    for (const action of ["remove", "clear"] as const) {
      const root = new FakeDirHandle("proj");
      root.addFile("a.md", "A");
      const b = root.addFile("b.md", "B");
      let bReads = 0;
      const read = b.getFile.bind(b);
      b.getFile = async () => { bReads += 1; return read(); };
      let firstYielded!: () => void;
      const reached = new Promise<void>(resolve => { firstYielded = resolve; });
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      root.entries = async function* () {
        let first = true;
        for (const entry of [...root.children.entries()]) {
          yield entry;
          if (first) { first = false; firstYielded(); await gate; }
        }
      };
      const h = harness(root);
      h.pick.push(root);
      const projectId = (await h.folders.add())!;
      const scanning = h.folders.scan(projectId);
      await reached;
      if (action === "remove") h.folders.remove(projectId); else h.folders.clear();
      release();
      await expect(scanning).rejects.toThrow("This project is no longer in the library.");
      expect(bReads, action).toBe(0);
    }
  });

  it("a truncated rescan keeps ids for unvisited files; a complete rescan still prunes", async () => {
    const root = new FakeDirHandle("proj");
    root.addFile("a.md", "A");
    root.addFile("b.md", "B");
    let cut = false;
    let calls = 0;
    const now = (): number => {
      calls += 1;
      return cut && calls > 3 ? SCAN_TIME_MS + 1 : 0;
    };
    const h = harness(root, now);
    h.pick.push(root);
    const projectId = (await h.folders.add())!;
    const first = await h.folders.scan(projectId);
    expect(first.truncated).toBe(false);
    const ids = new Map(first.files.map(file => [file.relative, file.id]));
    // Deadline passes after the first entry was read: b.md is never visited.
    calls = 0;
    cut = true;
    const partial = await h.folders.scan(projectId);
    expect(partial.truncated).toBe(true);
    expect(partial.files.map(file => file.relative)).toEqual(["a.md"]);
    expect((await h.folders.open(ids.get("b.md")!))?.documents[0]?.name).toBe("b.md");
    expect((await h.folders.open(ids.get("a.md")!))?.documents[0]?.name).toBe("a.md");

    // A complete walk prunes a file that is really gone, keeping ids stable for the rest.
    cut = false;
    calls = 0;
    root.children.delete("b.md");
    const complete = await h.folders.scan(projectId);
    expect(complete.truncated).toBe(false);
    expect(await h.folders.open(ids.get("b.md")!)).toBeNull();
    expect((await h.folders.open(ids.get("a.md")!))?.documents[0]?.name).toBe("a.md");
  });

  it("skips .claude/worktrees when the granted root itself is .claude", async () => {
    const root = new FakeDirHandle(".claude");
    root.addFile("README.md", "x");
    addFileAt(root, "worktrees/copy/README.md", "x");
    addFileAt(root, "agents/reviewer.md", "x");
    const h = harness(root);
    h.pick.push(root);
    const id = (await h.folders.add())!;
    const scan = await h.folders.scan(id);
    expect(relativeSet(scan)).toEqual(["README.md:false", "agents/reviewer.md:false"]);
  });
});

describe("browser folders: templates, images and relative links (W4)", () => {
  it("reads templates read-only with the 1 MB cap and the same permission query/request flow", async () => {
    const root = new FakeDirHandle("proj");
    addFileAt(root, "templates/Meeting.md", "# Hi\n");
    addFileAt(root, "templates/big.md", "x", { size: MAX_TEMPLATE_BYTES + 1 });
    addFileAt(root, "templates/sub/deep.md", "# deep\n");
    addFileAt(root, "notes.md", "# note\n");
    const h = harness(root);
    h.pick.push(root);
    const projectId = (await h.folders.add())!;
    const scan = await h.folders.scan(projectId);
    const id = (relative: string) => scan.files.find(file => file.relative === relative)!.id;
    expect(await h.folders.readTemplate(id("templates/Meeting.md"))).toEqual({ name: "Meeting.md", text: "# Hi\n" });
    await expect(h.folders.readTemplate(id("templates/big.md"))).rejects.toThrow("This template is larger than 1 MB.");
    await expect(h.folders.readTemplate(id("templates/sub/deep.md"))).rejects.toThrow("This is not a template of a pinned project.");
    await expect(h.folders.readTemplate(id("notes.md"))).rejects.toThrow("This is not a template of a pinned project.");
    await expect(h.folders.readTemplate("missing")).rejects.toThrow("This is not a template of a pinned project.");

    // Permission is queried and requested for the template read too.
    root.queryPermission = permission("prompt");
    root.requestPermission = permission("denied");
    await expect(h.folders.readTemplate(id("templates/Meeting.md"))).rejects.toThrow("MDviewer no longer has access to proj. Choose it again.");
    expect(root.queryPermission).toHaveBeenCalledWith({ mode: "read" });
    expect(root.requestPermission).toHaveBeenCalledWith({ mode: "read" });
    root.requestPermission = permission("granted");
    expect(await h.folders.readTemplate(id("templates/Meeting.md"))).toEqual({ name: "Meeting.md", text: "# Hi\n" });

    h.folders.remove(projectId);
    await expect(h.folders.readTemplate(id("templates/Meeting.md"))).rejects.toThrow("This is not a template of a pinned project.");
  });

  it("caps a template by decoded UTF-8 size, not only raw bytes", async () => {
    const root = new FakeDirHandle("proj");
    // 400,000 CJK characters: 800,002 raw UTF-16 bytes (under 1 MB) but 1,200,000 UTF-8 bytes (over 1 MB).
    const wide = new Uint8Array(2 + 400_000 * 2);
    wide[0] = 0xff; wide[1] = 0xfe;
    const view = new DataView(wide.buffer);
    for (let index = 0; index < 400_000; index++) view.setUint16(2 + index * 2, 0x6c49, true);
    addFileAt(root, "templates/wide.md", wide);
    const h = harness(root);
    h.pick.push(root);
    const projectId = (await h.folders.add())!;
    const scan = await h.folders.scan(projectId);
    const id = scan.files.find(file => file.relative === "templates/wide.md")!.id;
    await expect(h.folders.readTemplate(id)).rejects.toThrow("This template is larger than 1 MB.");
  });

  it("reads typed bounded local images and refuses types, size, escapes, missing files and denied access", async () => {
    const root = new FakeDirHandle("proj");
    const docs = root.addDir("docs");
    const guide = docs.addFile("guide.md", "Guide");
    const img = root.addDir("img");
    const png = img.addFile("pic.png", new Uint8Array([137, 80, 78, 71]));
    img.addFile("big.png", new Uint8Array([1]), { size: MAX_IMAGE_BYTES + 1 });
    img.addFile("x.bmp", new Uint8Array([1, 2]));
    docs.addFile("local.png", new Uint8Array([9]));
    const h = harness(root);
    h.bind("guide", guide);
    h.pick.push(root);
    await h.folders.add();
    expect(new Uint8Array(await h.folders.readAsset("guide", "../img/pic.png"))).toEqual(new Uint8Array([137, 80, 78, 71]));
    expect(new Uint8Array(await h.folders.readAsset("guide", "local.png"))).toEqual(new Uint8Array([9]));
    await expect(h.folders.readAsset("guide", "../img/x.bmp")).rejects.toThrow("unsupported-type");
    await expect(h.folders.readAsset("guide", "../img/big.png")).rejects.toThrow("too-large");
    await expect(h.folders.readAsset("guide", "../../outside.png")).rejects.toThrow("not-local");
    await expect(h.folders.readAsset("guide", "../img/missing.png")).rejects.toThrow("missing");
    await expect(h.folders.readAsset("guide", "../none/a.png")).rejects.toThrow("missing");
    await expect(h.folders.readAsset("guide", "../CON.png")).rejects.toThrow("not-local");
    root.queryPermission = permission("prompt");
    root.requestPermission = permission("denied");
    await expect(h.folders.readAsset("guide", "../img/pic.png")).rejects.toThrow("unreadable");
    expect(png.parent).toBe(img);
  });

  it("opens Markdown links, maps only NotFound to the missing batch and surfaces access/type failures", async () => {
    const root = new FakeDirHandle("proj");
    const docs = root.addDir("docs");
    const guide = docs.addFile("guide.md", "Guide");
    const next = docs.addFile("next.md", "Next");
    const plan = docs.addFile("Plan.md", "Plan");
    docs.addFile("rows.csv", "a,b\n");
    const h = harness(root);
    h.bind("guide", guide);
    h.pick.push(root);
    await h.folders.add();
    expect((await h.folders.openRelative("guide", "next.md#part")).documents[0]?.name).toBe("next.md");
    expect(h.opened.at(-1)).toBe(next);
    expect((await h.folders.openRelative("guide", "Plan")).documents[0]?.name).toBe("Plan.md");
    expect(h.opened.at(-1)).toBe(plan);
    await expect(h.folders.openRelative("guide", "rows.csv")).rejects.toThrow("Links open Markdown documents only. Open other files with Open.");
    docs.addFile("note..md", "Trap");
    await expect(h.folders.openRelative("guide", "note.")).rejects.toThrow("Links open Markdown documents only. Open other files with Open.");
    await expect(h.folders.openRelative("guide", "../../outside.md")).rejects.toThrow("inside the folder you chose");
    expect(await h.folders.openRelative("guide", "missing.md")).toEqual({
      documents: [], errors: [{ name: "missing.md", message: "This linked file does not exist." }], canceled: false,
    });
    docs.lookupError = "NotAllowedError";
    await expect(h.folders.openRelative("guide", "next.md")).rejects.toThrow("This linked file could not be read. Check that you have access.");
    docs.lookupError = "TypeMismatchError";
    await expect(h.folders.openRelative("guide", "next.md")).rejects.toThrow("This linked file could not be read. Check that you have access.");
    docs.lookupError = undefined;
    await expect(h.folders.openRelative("unbound", "next.md")).rejects.toThrow("This document is no longer linked to its file.");
    root.queryPermission = permission("prompt");
    root.requestPermission = permission("denied");
    await expect(h.folders.openRelative("guide", "next.md")).rejects.toThrow("MDviewer no longer has access to proj. Choose it again.");
  });

  it("prefers the outermost overlapping grant regardless of grant order", async () => {
    for (const order of ["inner-first", "outer-first"] as const) {
      const proj = new FakeDirHandle("proj");
      const docs = proj.addDir("docs");
      const next = docs.addFile("next.md", "Next");
      const readme = proj.addFile("README.md", "Readme");
      const img = proj.addDir("img");
      const pic = img.addFile("pic.png", new Uint8Array([137, 80, 78, 71]));
      const h = harness(proj);
      h.bind("next", next);
      h.pick.push(...(order === "inner-first" ? [docs, proj] : [proj, docs]));
      await h.folders.add();
      await h.folders.add();
      expect((await h.folders.openRelative("next", "../README.md")).documents[0]?.name).toBe("README.md");
      expect(h.opened.at(-1)).toBe(readme);
      expect(new Uint8Array(await h.folders.readAsset("next", "../img/pic.png"))).toEqual(new Uint8Array([137, 80, 78, 71]));
      expect(pic.parent).toBe(img);
    }
  });
});
