import type { LibraryEntry, OpenBatch, ProjectFile, ProjectScan } from "../native";
import { decodeText } from "./codec";
import {
  MAX_IMAGE_BYTES, MAX_TEMPLATE_BYTES, SCAN_DEPTH, SCAN_DIRS, SCAN_FILES, SCAN_TIME_MS, imageType, isAgentData, isAgentFile, isMarkdownName,
  isScanned, isSkippedFolder, isTemplate, resolveReference, withMarkdownExtension,
} from "./paths";

/**
 * Granted folders on the browser host (web parity W4). The user grants a folder with
 * `showDirectoryPicker`; it becomes a project. Relative links, `@imports`, `[[name]]` links,
 * local images and templates resolve lexically inside a granted folder only (`paths.ts`) and
 * never climb above that granted root, and a document opened on its own is located inside a
 * granted folder with `resolve()`. When grants overlap, the outermost containing project (the
 * longest resolved segment list) owns the document so relative references follow the outer
 * folder's tree. Nothing here is persisted yet: the handle store arrives with W5.
 *
 * Known confinement limit: the File System Access API exposes no lstat/reparse-point query and
 * Chromium may follow a symlinked or junctioned directory entry inside a granted folder. A
 * symlink/junction inside the folder cannot be detected or refused here; the native host rejects
 * redirecting reparse points (`assets::without_new_links`, `library.rs` scan/read_template).
 * Confinement is lexical relative to the granted handles, not physical filesystem confinement;
 * see `docs/design/WEB_HOST.md` (human acceptance note).
 */
type Permission = "granted" | "denied" | "prompt";
interface Permissioned {
  queryPermission?(options: { mode: "read" | "readwrite" }): Promise<Permission>;
  requestPermission?(options: { mode: "read" | "readwrite" }): Promise<Permission>;
}
export interface DirHandle extends FileSystemDirectoryHandle, Permissioned {}
interface Project { id: string; handle: DirHandle; at: number; /** Stable per-project file ids, keyed by the JSON segments. */ ids: Map<string, string> }
interface Scanned { project: Project; segments: string[]; handle: FileSystemFileHandle }
interface ScannedFound { id: string; segments: string[]; handle: FileSystemFileHandle }

/** A link from a document no granted folder holds: the shell offers to grant one. */
export class NeedsFolder extends Error {
  constructor(message: string) { super(message); this.name = "NeedsFolder"; }
}

export const MAX_PROJECTS = 64;

/** A granted project as the handle store persists it (W5). */
export interface FolderProject { id: string; handle: DirHandle; at: number }
/** Per-scan metadata from the persisted library: stored ids to reuse and seen stamps by relative path. */
export interface ScanSeeds { ids?: ReadonlyMap<string, string>; seen?: ReadonlyMap<string, number> }
/** What a scanned file id resolves to (W5). */
export interface ScannedInfo {
  handle: FileSystemFileHandle; projectId: string; projectName: string; relative: string; name: string;
}

export interface FolderDeps {
  /** Open files as bound documents (the host's ordinary open). */
  open(handles: FileSystemFileHandle[]): Promise<OpenBatch>;
  /** The file handle behind a bound document's token. */
  handleOf(token: string): FileSystemFileHandle | undefined;
  /** Ask the user for a folder; rejects with AbortError on cancel. */
  pick(): Promise<DirHandle>;
  /** Monotonic clock for the scan deadline (tests inject); defaults to `performance.now`. */
  now?: () => number;
}

const projectGone = (): Error => new Error("This project is no longer in the library.");

const errorName = (error: unknown): string =>
  typeof error === "object" && error !== null && "name" in error ? String((error as { name?: unknown }).name) : "";
const isAbort = (error: unknown): boolean => errorName(error) === "AbortError";
const isNotFound = (error: unknown): boolean => errorName(error) === "NotFoundError";

const newId = (): string => Array.from(crypto.getRandomValues(new Uint8Array(12)), byte => byte.toString(16).padStart(2, "0")).join("");

async function readable(handle: Permissioned): Promise<boolean> {
  if (!handle.queryPermission) return true;
  try {
    if (await handle.queryPermission({ mode: "read" }) === "granted") return true;
  } catch {
    return false;
  }
  // Asked, never assumed: the browser shows its own prompt (it needs a click to be allowed to).
  try {
    return await handle.requestPermission?.({ mode: "read" }) === "granted";
  } catch {
    return false;
  }
}

async function fileAt(root: DirHandle, segments: readonly string[]): Promise<FileSystemFileHandle> {
  let dir: FileSystemDirectoryHandle = root;
  for (const part of segments.slice(0, -1)) dir = await dir.getDirectoryHandle(part);
  return dir.getFileHandle(segments.at(-1)!);
}

export function createFolders(deps: FolderDeps) {
  let projects: Project[] = [];
  /** Scanned files by stable id; updated in place per scan and pruned for files no longer seen. */
  const scanned = new Map<string, Scanned>();
  /** In-flight scans by project id, coalesced so concurrent callers never interleave map updates. */
  const scans = new Map<string, Promise<ProjectScan>>();
  const clock = deps.now ?? (() => performance.now());

  /**
   * Mirror the persisted project list (W5): existing projects keep their resolved ids and
   * scanned entries, new ones get a fresh id map, and removed/cleared ones drop out. Never
   * touches permissions or handles' contents.
   */
  function sync(restored: ReadonlyArray<FolderProject>): void {
    const existing = new Map(projects.map(project => [project.id, project]));
    const next: Project[] = [];
    const keep = new Set<string>();
    for (const item of restored) {
      keep.add(item.id);
      const known = existing.get(item.id);
      if (known) {
        known.handle = item.handle;
        known.at = item.at;
        next.push(known);
      } else {
        next.push({ id: item.id, handle: item.handle, at: item.at, ids: new Map() });
      }
    }
    projects = next;
    for (const [key, file] of scanned) if (!keep.has(file.project.id)) scanned.delete(key);
    for (const id of [...scans.keys()]) if (!keep.has(id)) scans.delete(id);
  }

  const entry = (project: Project): LibraryEntry => ({ id: project.id, name: project.handle.name, dir: "", path: project.handle.name, at: project.at });

  /** The granted folder holding a bound document, and the document's place in it. Overlapping grants resolve to the outermost project. */
  async function locate(token: string): Promise<{ project: Project; segments: string[] } | null> {
    const handle = deps.handleOf(token);
    if (!handle) return null;
    let best: { project: Project; segments: string[] } | null = null;
    for (const project of projects) {
      const segments = await project.handle.resolve(handle).catch(() => null);
      if (segments?.length && (!best || segments.length > best.segments.length)) best = { project, segments };
    }
    return best;
  }

  async function located(token: string, what: string): Promise<{ project: Project; segments: string[] }> {
    if (!deps.handleOf(token)) throw new Error("This document is no longer linked to its file.");
    const place = await locate(token);
    if (!place || !projects.includes(place.project)) throw new NeedsFolder(`${what} resolve inside a folder you choose. Choose the folder that holds this document to follow them.`);
    if (!await readable(place.project.handle)) throw new Error(`MDviewer no longer has access to ${place.project.handle.name}. Choose it again.`);
    if (!projects.includes(place.project)) throw new NeedsFolder(`${what} resolve inside a folder you choose. Choose the folder that holds this document to follow them.`);
    return place;
  }

  /** The bounded walk of `library.rs` `scan`: depth 8, 5,000 files, 10,000 directories, 5 s, the same skips and listings. */
  async function runScan(project: Project, seeds?: ScanSeeds): Promise<ProjectScan> {
    if (!projects.includes(project)) throw projectGone();
    if (!await readable(project.handle)) {
      if (!projects.includes(project)) throw projectGone();
      throw new Error(`MDviewer no longer has access to ${project.handle.name}. Choose it again.`);
    }
    if (!projects.includes(project)) throw projectGone();
    const deadline = clock() + SCAN_TIME_MS;
    const files: ProjectFile[] = [];
    const found: ScannedFound[] = [];
    let truncated = false;
    let dirs = 0;
    const stack: Array<{ dir: DirHandle; segments: string[] }> = [{ dir: project.handle, segments: [] }];
    walk: while (stack.length) {
      if (!projects.includes(project)) throw projectGone();
      if (dirs >= SCAN_DIRS || clock() >= deadline) { truncated = true; break; }
      const { dir, segments } = stack.pop()!;
      dirs += 1;
      try {
        for await (const [name, child] of dir.entries()) {
          // A removed/cleared project stops the walk at the next entry (or awaited read).
          if (!projects.includes(project)) throw projectGone();
          // A huge flat folder must not outlast the deadline either (`library.rs`).
          if (clock() >= deadline) { truncated = true; break walk; }
          const path = [...segments, name];
          if (child.kind === "directory") {
            if (isSkippedFolder(path, project.handle.name)) continue;
            if (path.length >= SCAN_DEPTH) { truncated = true; continue; }
            stack.push({ dir: child as DirHandle, segments: path });
          } else if (isScanned(path)) {
            if (files.length >= SCAN_FILES) { truncated = true; break walk; }
            const handle = child as FileSystemFileHandle;
            const modified = await handle.getFile().then(file => file.lastModified, () => 0);
            if (!projects.includes(project)) throw projectGone();
            const key = JSON.stringify(path);
            let id = project.ids.get(key);
            if (!id) { id = newId(); project.ids.set(key, id); }
            const relative = path.join("/");
            const seenAt = seeds?.seen?.get(relative.toLowerCase());
            files.push({ id, name, relative, path: `${project.handle.name}/${relative}`, modified,
              agent: isAgentFile(path) || isAgentData(path), unseen: seenAt === undefined || modified > seenAt });
            found.push({ id, segments: path, handle });
          }
        }
      } catch {
        // Never swallow our own removal error as an "unreadable folder".
        if (!projects.includes(project)) throw projectGone();
        continue; // an unreadable folder is skipped, as natively
      }
    }
    if (!projects.includes(project)) throw projectGone();
    const seen = new Set<string>();
    for (const item of found) {
      seen.add(item.id);
      const existing = scanned.get(item.id);
      if (existing && existing.project === project) {
        existing.segments = item.segments;
        existing.handle = item.handle;
      } else {
        scanned.set(item.id, { project, segments: item.segments, handle: item.handle });
      }
    }
    // A truncated walk did not visit every file: keep unvisited ids resolvable (native `library::Ids`).
    if (!truncated) for (const [id, value] of scanned) if (value.project === project && !seen.has(id)) scanned.delete(id);
    files.sort((a, b) => b.modified - a.modified);
    return { files, truncated };
  }

  return {
    list: (): LibraryEntry[] => projects.map(entry),
    has: (id: string): boolean => projects.some(project => project.id === id),
    /** Mirror persisted projects without dropping ids/scans of surviving projects. */
    sync,
    projectInfo(id: string): FolderProject | undefined {
      const project = projects.find(item => item.id === id);
      return project ? { id: project.id, handle: project.handle, at: project.at } : undefined;
    },
    /** The scanned file behind an id (W5 library open/pin/mark-seen). */
    fileInfo(id: string): ScannedInfo | undefined {
      const file = scanned.get(id);
      if (!file || !projects.includes(file.project)) return undefined;
      const relative = file.segments.join("/");
      return { handle: file.handle, projectId: file.project.id, projectName: file.project.handle.name, relative, name: file.handle.name };
    },
    /** Where a file handle lives inside a granted folder (recent/pinned opens inside a project). */
    async locateHandle(handle: FileSystemFileHandle): Promise<{ projectId: string; projectName: string; relative: string } | null> {
      let best: { project: Project; segments: string[] } | null = null;
      for (const project of projects) {
        const segments = await project.handle.resolve(handle).catch(() => null);
        if (segments?.length && (!best || segments.length > best.segments.length)) best = { project, segments };
      }
      return best ? { projectId: best.project.id, projectName: best.project.handle.name, relative: best.segments.join("/") } : null;
    },

    /** Grant a folder; the same folder twice is one project. Resolves to its id, or null on cancel. */
    async add(): Promise<string | null> {
      let handle: DirHandle;
      try { handle = await deps.pick(); }
      catch (error) { if (isAbort(error)) return null; throw error; }
      for (const project of projects) if (await project.handle.isSameEntry(handle)) return project.id;
      if (projects.length >= MAX_PROJECTS) throw new Error(`The library holds at most ${MAX_PROJECTS} projects. Remove one first.`);
      const project: Project = { id: newId(), handle, at: Date.now(), ids: new Map() };
      projects = [...projects, project];
      return project.id;
    },

    remove(id: string): void {
      projects = projects.filter(project => project.id !== id);
      for (const [key, file] of scanned) if (file.project.id === id) scanned.delete(key);
    },
    clear(): void { projects = []; scanned.clear(); scans.clear(); },

    /** The bounded walk of `library.rs` `scan`: depth 8, 5,000 files, 10,000 directories, 5 s, the same skips and listings. */
    scan(id: string, seeds?: ScanSeeds): Promise<ProjectScan> {
      const project = projects.find(item => item.id === id);
      if (!project) return Promise.reject(new Error("This project is no longer in the library."));
      if (seeds?.ids) {
        for (const [relative, fileId] of seeds.ids) {
          const key = JSON.stringify(relative.split("/"));
          if (!project.ids.has(key)) project.ids.set(key, fileId);
        }
      }
      const existing = scans.get(id);
      if (existing) return existing;
      const tracked = runScan(project, seeds).finally(() => { if (scans.get(id) === tracked) scans.delete(id); });
      scans.set(id, tracked);
      return tracked;
    },

    /** Open a scanned file as a bound document; null when the id is not a scanned file of a granted project. */
    async open(id: string): Promise<OpenBatch | null> {
      const file = scanned.get(id);
      if (!file || !projects.includes(file.project)) return null;
      return deps.open([file.handle]);
    },

    /** A template's text, read-only (`read_template`): directly in `templates/`, Markdown, at most 1 MB. */
    async readTemplate(id: string): Promise<{ name: string; text: string }> {
      const file = scanned.get(id);
      if (!file || !projects.includes(file.project) || !isTemplate(file.segments)) throw new Error("This is not a template of a pinned project.");
      if (!await readable(file.project.handle)) throw new Error(`MDviewer no longer has access to ${file.project.handle.name}. Choose it again.`);
      if (!projects.includes(file.project)) throw new Error("This is not a template of a pinned project.");
      const blob = await file.handle.getFile().catch(() => { throw new Error("This template could not be read."); });
      if (blob.size > MAX_TEMPLATE_BYTES) throw new Error("This template is larger than 1 MB.");
      const text = decodeText(new Uint8Array(await blob.arrayBuffer())).text;
      // As native `read_markdown(..., MAX_TEMPLATE_BYTES)`: the decoded text (UTF-8 bytes) is capped too.
      if (new TextEncoder().encode(text).length > MAX_TEMPLATE_BYTES) throw new Error("This template is larger than 1 MB.");
      return { name: blob.name, text };
    },

    /** Open a relative Markdown link or `@import` from the bound document `token`. */
    async openRelative(token: string, href: string): Promise<OpenBatch> {
      const place = await located(token, "Local links");
      const target = resolveReference(place.segments, href);
      if (!target) throw new Error("This link does not point to a local document inside the folder you chose.");
      const segments = withMarkdownExtension(target);
      if (!isMarkdownName(segments.at(-1)!)) throw new Error("Links open Markdown documents only. Open other files with Open.");
      let handle: FileSystemFileHandle;
      try { handle = await fileAt(place.project.handle, segments); }
      catch (error) {
        if (isNotFound(error)) return { documents: [], errors: [{ name: segments.at(-1)!, message: "This linked file does not exist." }], canceled: false };
        throw new Error("This linked file could not be read. Check that you have access.", { cause: error });
      }
      return deps.open([handle]);
    },

    /** Bytes of a local image the bound document `token` references (typed, 20 MB cap). */
    async readAsset(token: string, src: string): Promise<ArrayBuffer> {
      const place = await located(token, "Local images").catch(error => { throw new Error(error instanceof NeedsFolder ? "not-local" : "unreadable"); });
      const target = resolveReference(place.segments, src);
      if (!target) throw new Error("not-local");
      if (!imageType(target.at(-1)!)) throw new Error("unsupported-type");
      const file = await fileAt(place.project.handle, target).then(handle => handle.getFile())
        .catch(error => { throw new Error(isNotFound(error) ? "missing" : "unreadable"); });
      if (file.size > MAX_IMAGE_BYTES) throw new Error("too-large");
      return file.arrayBuffer();
    },
  };
}
