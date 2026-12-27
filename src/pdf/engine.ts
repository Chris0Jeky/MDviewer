/**
 * The only module that calls PDFium (docs/design/PDF_WORKBENCH.md, ADR-P0). Everything else in
 * src/pdf uses the small typed API below. Coordinates are CSS pixels at scale 1 (one PDF point)
 * in the page's displayed orientation, origin top-left.
 */
import { init, type WrappedPdfiumModule } from "@embedpdf/pdfium";

export interface Rect { x: number; y: number; width: number; height: number }
export interface TextRun extends Rect { text: string }
/**
 * The place on its page that a destination names, in the page's own space (points, origin bottom left,
 * not turned): finding where it shows needs the page loaded, so `viewPoint` does that when it is followed.
 */
export interface Spot { left?: number; top?: number }
export interface OutlineItem { title: string; page: number | null; at?: Spot; children: OutlineItem[] }
/** Only `page` and http(s) `uri` targets act (design, security rule 2); every other kind is shown, never followed. */
export type LinkTarget =
  | { kind: "page"; page: number; at?: Spot }
  | { kind: "uri"; uri: string }
  | { kind: "blocked"; reason: string };
export interface PageLink { rect: Rect; target: LinkTarget }

/** Why a document did not open; `password` means a (correct) password is needed. */
export class PdfOpenError extends Error {
  constructor(readonly code: "password" | "format" | "file" | "security" | "memory" | "unknown") {
    super(OPEN_MESSAGES[code]);
    this.name = "PdfOpenError";
  }
}
const OPEN_MESSAGES: Record<PdfOpenError["code"], string> = {
  password: "This PDF needs a password.",
  format: "This file is not a readable PDF.",
  file: "This PDF could not be read.",
  security: "This PDF uses an unsupported security handler.",
  memory: "This PDF is too large to open here.",
  unknown: "This PDF could not be opened.",
};
const ERROR_CODES: Record<number, PdfOpenError["code"]> = { 2: "file", 3: "format", 4: "password", 5: "security" };

/** Bitmap caps (design, "Caps"). */
export const MAX_BITMAP_SIDE = 16_384;
export const MAX_BITMAP_PIXELS = 32_000_000;
const URI_SCHEMES = /^https?:/i;
const ACTION_NAMES: Record<number, string> = { 2: "a link to another file", 4: "a launch action", 5: "an embedded-file link" };
/** `FPDFDest_GetView` kinds: XYZ carries a left and a top; FitH and FitBH a top; FitR a left, bottom, right and top. */
const XYZ = 1;
const FIT_WIDTH = new Set([3, 7]);
const FIT_RECT = 5;
const FPDF_ANNOT = 0x01;
const FPDF_REVERSE_BYTE_ORDER = 0x10;

let engine: Promise<WrappedPdfiumModule> | null = null;
/** Documents open, plus opens still waiting for the engine. */
let users = 0;
let unloadWanted = false;

/**
 * Drop the engine so its WASM memory (which a running instance can never shrink) becomes garbage and
 * the next PDF starts a fresh, small instance (PDF_WORKBENCH.md, "Weight"). While a document is open
 * or opening, the drop waits for the last one to close. A new open cancels the request. Each
 * PdfDocument keeps the instance that made its pointers, so none can reach another instance.
 */
export function unloadEngine(): void {
  unloadWanted = true;
  dropIdleEngine();
}

function dropIdleEngine(): void {
  if (!unloadWanted || users > 0) return;
  unloadWanted = false;
  engine = null;
}

/** The module's byte view of WASM memory (present at runtime, missing from the package's types). */
export function heap(P: WrappedPdfiumModule): Uint8Array {
  return (P.pdfium as unknown as { HEAPU8: Uint8Array }).HEAPU8;
}

/** Load PDFium once. `wasmBinary` is for tests (Node); the app fetches the wasm from its own origin. */
export function loadEngine(wasmBinary?: ArrayBuffer): Promise<WrappedPdfiumModule> {
  engine ??= (async () => {
    const binary = wasmBinary ?? await fetchWasm();
    const module = await startModule(binary);
    module.PDFiumExt_Init();
    return module;
  })();
  const loading = engine;
  loading.catch(() => { if (engine === loading) engine = null; });
  return loading;
}

/**
 * The package is an Emscripten build with assertions: starting it defines debug getters on
 * `globalThis`, and those of the first instance keep its whole memory reachable for the life of the
 * page, so dropping the engine would free nothing. Remove what the start added. The package defines
 * them synchronously inside `init` (before any await), so no other code's globals can be among them.
 */
function startModule(wasmBinary: ArrayBuffer): Promise<WrappedPdfiumModule> {
  const before = new Set(Object.getOwnPropertyNames(globalThis));
  const starting = init({ wasmBinary });
  for (const name of Object.getOwnPropertyNames(globalThis)) {
    const added = before.has(name) ? undefined : Object.getOwnPropertyDescriptor(globalThis, name);
    if (added?.get && !added.set) Reflect.deleteProperty(globalThis, name);
  }
  return starting;
}

async function fetchWasm(): Promise<ArrayBuffer> {
  const { default: url } = await import("@embedpdf/pdfium/pdfium.wasm?url");
  const response = await fetch(url);
  if (!response.ok) throw new Error("The PDF engine could not be loaded.");
  return response.arrayBuffer();
}

export async function openPdf(bytes: Uint8Array, password = ""): Promise<PdfDocument> {
  unloadWanted = false;
  users += 1;
  try {
    return new PdfDocument(await loadEngine(), bytes, password);
  } finally {
    users -= 1;
    dropIdleEngine();
  }
}

export class PdfDocument {
  pageCount: number;
  private readonly memory: number;
  private doc: number;
  private readonly pages = new Map<number, number>();
  private readonly texts = new Map<number, number>();

  constructor(private readonly P: WrappedPdfiumModule, bytes: Uint8Array, password: string) {
    const M = P.pdfium;
    this.memory = M.wasmExports.malloc(Math.max(1, bytes.length));
    if (!this.memory) throw new PdfOpenError("memory");
    heap(P).set(bytes, this.memory);
    this.doc = P.FPDF_LoadMemDocument(this.memory, bytes.length, password);
    if (!this.doc) {
      const code = ERROR_CODES[P.FPDF_GetLastError()] ?? "unknown";
      M.wasmExports.free(this.memory);
      throw new PdfOpenError(code);
    }
    this.pageCount = P.FPDF_GetPageCount(this.doc);
    users += 1;
  }

  /** Displayed page size in points (the page's own rotation applied). */
  pageSize(index: number): { width: number; height: number } {
    this.check(index);
    const out = this.scratch(16);
    try {
      if (!this.P.FPDF_GetPageSizeByIndexF(this.doc, index, out)) throw new Error(`Page ${index + 1} has no size.`);
      const M = this.P.pdfium;
      return { width: M.getValue(out, "float"), height: M.getValue(out + 4, "float") };
    } finally { this.free(out); }
  }

  /** RGBA pixels of one page at `scale` device pixels per point, clamped to the bitmap caps. */
  render(index: number, scale: number): { width: number; height: number; data: Uint8ClampedArray<ArrayBuffer> } {
    const { width, height } = this.pageSize(index);
    const fit = Math.min(scale, MAX_BITMAP_SIDE / width, MAX_BITMAP_SIDE / height, Math.sqrt(MAX_BITMAP_PIXELS / (width * height)));
    const w = Math.max(1, Math.floor(width * fit)), h = Math.max(1, Math.floor(height * fit));
    const P = this.P;
    const bitmap = P.FPDFBitmap_Create(w, h, 1);
    if (!bitmap) throw new Error("Not enough memory to draw this page.");
    try {
      P.FPDFBitmap_FillRect(bitmap, 0, 0, w, h, 0xffffffff);
      P.FPDF_RenderPageBitmap(bitmap, this.page(index), 0, 0, w, h, 0, FPDF_ANNOT | FPDF_REVERSE_BYTE_ORDER);
      const stride = P.FPDFBitmap_GetStride(bitmap), buffer = P.FPDFBitmap_GetBuffer(bitmap);
      const pixels = new Uint8ClampedArray(w * h * 4);
      for (let row = 0; row < h; row++) pixels.set(heap(P).subarray(buffer + row * stride, buffer + row * stride + w * 4), row * w * 4);
      return { width: w, height: h, data: pixels };
    } finally { P.FPDFBitmap_Destroy(bitmap); }
  }

  /** Text runs (one per line segment) for the selection layer, find and copy. */
  textRuns(index: number): TextRun[] {
    const P = this.P, tp = this.text(index);
    const count = P.FPDFText_CountRects(tp, 0, -1);
    const runs: TextRun[] = [];
    const box = this.scratch(32);
    try {
      for (let i = 0; i < count; i++) {
        if (!P.FPDFText_GetRect(tp, i, box, box + 8, box + 16, box + 24)) continue;
        const [left, top, right, bottom] = this.doubles(box);
        const text = this.wide((buf, len) => P.FPDFText_GetBoundedText(tp, left, top, right, bottom, buf, len / 2) * 2);
        if (!text.trim()) continue;
        runs.push({ text, ...this.toView(index, left, top, right, bottom) });
      }
    } finally { this.free(box); }
    return runs;
  }

  /**
   * Run `use` on a page's text handle. A page the view already holds stays cached; any other page is
   * closed again afterwards, so a whole-document find does not keep every page parsed in WASM memory.
   */
  private withText<T>(index: number, use: (tp: number) => T): T {
    const cached = this.texts.has(index);
    const hadPage = this.pages.has(index);
    try { return use(this.text(index)); } finally { if (!cached && !hadPage) this.releasePage(index); }
  }

  /** All of a page's text, in reading order as PDFium extracts it. */
  pageText(index: number): string {
    return this.withText(index, tp => this.pageTextOf(tp));
  }

  private pageTextOf(tp: number): string {
    const P = this.P;
    const n = P.FPDFText_CountChars(tp);
    if (n <= 0) return "";
    return this.wide((buf, len) => P.FPDFText_GetText(tp, 0, Math.min(n, len / 2 - 1), buf) * 2, (n + 1) * 2);
  }

  /** Every match of `query` on a page, each as its rectangles. Case-insensitive. */
  find(index: number, query: string): Rect[][] {
    if (!query) return [];
    return this.withText(index, tp => this.findIn(index, tp, query));
  }

  private findIn(index: number, tp: number, query: string): Rect[][] {
    const P = this.P, M = P.pdfium;
    const needle = this.wstr(query);
    const handle = P.FPDFText_FindStart(tp, needle, 0, 0);
    const matches: Rect[][] = [];
    const box = this.scratch(32);
    try {
      while (handle && P.FPDFText_FindNext(handle) && matches.length < 1000) {
        const start = P.FPDFText_GetSchResultIndex(handle), length = P.FPDFText_GetSchCount(handle);
        const rects: Rect[] = [];
        const n = P.FPDFText_CountRects(tp, start, length);
        for (let i = 0; i < n; i++) {
          if (!P.FPDFText_GetRect(tp, i, box, box + 8, box + 16, box + 24)) continue;
          const [l, t, r, b] = this.doubles(box);
          rects.push(this.toView(index, l, t, r, b));
        }
        matches.push(rects);
      }
    } finally {
      if (handle) P.FPDFText_FindClose(handle);
      M.wasmExports.free(needle);
      this.free(box);
    }
    return matches;
  }

  outline(): OutlineItem[] {
    const P = this.P;
    let budget = 10_000;
    const walk = (parent: number, depth: number): OutlineItem[] => {
      const items: OutlineItem[] = [];
      const seen = new Set<number>();
      for (let mark = P.FPDFBookmark_GetFirstChild(this.doc, parent); mark && budget-- > 0 && !seen.has(mark); mark = P.FPDFBookmark_GetNextSibling(this.doc, mark)) {
        seen.add(mark);
        const title = this.wide((buf, len) => P.FPDFBookmark_GetTitle(mark, buf, len)).trim() || "Untitled";
        let dest = P.FPDFBookmark_GetDest(this.doc, mark);
        if (!dest) {
          const action = P.FPDFBookmark_GetAction(mark);
          if (action && P.FPDFAction_GetType(action) === 1) dest = P.FPDFAction_GetDest(this.doc, action);
        }
        items.push({ title, page: null, ...this.destination(dest), children: depth < 16 ? walk(mark, depth + 1) : [] });
      }
      return items;
    };
    return walk(0, 0);
  }

  links(index: number): PageLink[] {
    const P = this.P, M = P.pdfium, page = this.page(index);
    const links: PageLink[] = [];
    const pos = this.scratch(4), link = this.scratch(4), rect = this.scratch(16);
    try {
      M.setValue(pos, 0, "i32");
      while (links.length < 5000 && P.FPDFLink_Enumerate(page, pos, link)) {
        const handle = M.getValue(link, "i32");
        if (!P.FPDFLink_GetAnnotRect(handle, rect)) continue;
        const [l, t, r, b] = [0, 1, 2, 3].map(i => M.getValue(rect + 4 * i, "float")) as [number, number, number, number];
        // FS_RECTF is left, top, right, bottom; some writers swap top and bottom.
        links.push({ rect: this.toView(index, l, Math.max(t, b), r, Math.min(t, b)), target: this.linkTarget(handle) });
      }
    } finally { this.free(pos); this.free(link); this.free(rect); }
    return links;
  }

  // ---- Page edits (P2). Each leaves the document consistent; callers re-read sizes afterwards. ----

  /** Move the pages at `indices` (current order) so they start at `dest` (an index in the result). */
  movePages(indices: readonly number[], dest: number): void {
    const sorted = [...new Set(indices)].sort((a, b) => a - b);
    sorted.forEach(index => this.check(index));
    if (!sorted.length || dest < 0 || dest > this.pageCount - sorted.length) throw new RangeError("No such position.");
    this.withInts(sorted, (ptr, n) => {
      if (!this.P.FPDF_MovePages(this.doc, ptr, n, dest)) throw new Error("The pages could not be moved.");
    });
    this.resetPages();
  }

  /** Turn a page by quarter turns (positive is clockwise). */
  rotatePage(index: number, quarterTurns: number): void {
    const page = this.page(index);
    const next = (((this.P.FPDFPage_GetRotation(page) + quarterTurns) % 4) + 4) % 4;
    this.P.FPDFPage_SetRotation(page, next);
    this.resetPages();
  }

  /** Delete pages; at least one page must remain. Content stays in the file until a full rewrite. */
  deletePages(indices: readonly number[]): void {
    const sorted = [...new Set(indices)].sort((a, b) => b - a);
    sorted.forEach(index => this.check(index));
    if (sorted.length >= this.pageCount) throw new Error("A PDF needs at least one page.");
    this.resetPages();
    for (const index of sorted) this.P.FPDFPage_Delete(this.doc, index);
    this.pageCount = this.P.FPDF_GetPageCount(this.doc);
  }

  /** Copy pages of this document, inserted right after the last of them. */
  duplicatePages(indices: readonly number[]): void {
    const sorted = [...new Set(indices)].sort((a, b) => a - b);
    sorted.forEach(index => this.check(index));
    const at = sorted[sorted.length - 1]! + 1;
    this.importFrom(this.doc, sorted, at);
  }

  /** Insert pages of another PDF (all when `pages` is omitted) at `at`. */
  insertPdf(bytes: Uint8Array, at: number, pages?: readonly number[], password = ""): void {
    this.checkInsert(at); // a closed document must not start work on its old engine instance
    const other = new PdfDocument(this.P, bytes, password);
    try {
      const chosen = pages ?? Array.from({ length: other.pageCount }, (_, i) => i);
      chosen.forEach(index => other.check(index));
      this.importFrom(other.doc, chosen, at);
    } finally { other.close(); }
  }

  /** Insert a blank page of the given size in points. */
  insertBlank(at: number, width: number, height: number): void {
    this.checkInsert(at);
    const page = this.P.FPDFPage_New(this.doc, at, width, height);
    if (!page) throw new Error("The page could not be added.");
    this.P.FPDF_ClosePage(page);
    this.resetPages();
    this.pageCount = this.P.FPDF_GetPageCount(this.doc);
  }

  /** Insert a PNG or JPEG as a page of its own size (96 px per inch). */
  insertImage(at: number, bytes: Uint8Array, kind: "png" | "jpeg", pixelWidth: number, pixelHeight: number): void {
    this.checkInsert(at);
    if (!(pixelWidth > 0 && pixelHeight > 0)) throw new Error("The image has no size.");
    // PDFium's decoders trap on some malformed input: admit only a recognised signature here, and
    // callers decode the image in the browser first (view.ts) so only valid images reach PDFium.
    const png = [137, 80, 78, 71, 13, 10, 26, 10].every((byte, i) => bytes[i] === byte);
    const jpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    if (kind === "png" ? !png : !jpeg) throw new Error("This image could not be read.");
    const width = pixelWidth * 0.75, height = pixelHeight * 0.75;
    const P = this.P;
    const page = P.FPDFPage_New(this.doc, at, width, height);
    if (!page) throw new Error("The page could not be added.");
    const data = this.scratch(Math.max(1, bytes.length));
    try {
      heap(P).set(bytes, data);
      const image = P.FPDFPageObj_NewImageObj(this.doc);
      const set = kind === "png" ? P.EPDFImageObj_SetPng : P.EPDFImageObj_SetJpeg;
      if (!image || !set(0, 0, image, data, bytes.length)) {
        if (image) P.FPDFPageObj_Destroy(image);
        P.FPDF_ClosePage(page);
        P.FPDFPage_Delete(this.doc, at);
        throw new Error("This image could not be read.");
      }
      P.FPDFImageObj_SetMatrix(image, width, 0, 0, height, 0, 0);
      P.FPDFPage_InsertObject(page, image);
      P.FPDFPage_GenerateContent(page);
    } finally {
      this.free(data);
      P.FPDF_ClosePage(page);
    }
    this.resetPages();
    this.pageCount = P.FPDF_GetPageCount(this.doc);
  }

  /** A new PDF holding copies of `indices`, in that order. */
  extract(indices: readonly number[]): Uint8Array {
    indices.forEach(index => this.check(index));
    const P = this.P;
    const target = P.FPDF_CreateNewDocument();
    if (!target) throw new Error("The engine is out of memory.");
    try {
      this.withInts(indices, (ptr, n) => {
        if (!P.FPDF_ImportPagesByIndex(target, this.doc, ptr, n, 0)) throw new Error("The pages could not be copied.");
      });
      return this.write(target, 2);
    } finally { P.FPDF_CloseDocument(target); }
  }

  /**
   * Serialize the document. `incremental` appends an update to the original bytes (they stay a
   * prefix); `full` rewrites the file, dropping earlier revisions (PDF_WORKBENCH.md, save model).
   */
  save(mode: "incremental" | "full"): Uint8Array {
    if (!this.doc) throw new Error("This PDF is closed.");
    return this.write(this.doc, mode === "incremental" ? 1 : 2);
  }

  private write(doc: number, flags: number): Uint8Array {
    const P = this.P;
    const writer = P.PDFiumExt_OpenFileWriter();
    if (!writer) throw new Error("The engine is out of memory.");
    try {
      if (!P.FPDF_SaveAsCopy(doc, writer, flags)) throw new Error("The PDF could not be written.");
      const size = P.PDFiumExt_GetFileWriterSize(writer);
      const out = this.scratch(Math.max(1, size));
      try {
        P.PDFiumExt_GetFileWriterData(writer, out, size);
        return heap(P).slice(out, out + size);
      } finally { this.free(out); }
    } finally { P.PDFiumExt_CloseFileWriter(writer); }
  }

  private importFrom(source: number, indices: readonly number[], at: number): void {
    this.checkInsert(at);
    this.withInts(indices, (ptr, n) => {
      if (!this.P.FPDF_ImportPagesByIndex(this.doc, source, ptr, n, at)) throw new Error("The pages could not be copied.");
    });
    this.resetPages();
    this.pageCount = this.P.FPDF_GetPageCount(this.doc);
  }

  private checkInsert(at: number): void {
    if (!this.doc) throw new Error("This PDF is closed.");
    if (!Number.isInteger(at) || at < 0 || at > this.pageCount) throw new RangeError("No such position.");
  }

  private withInts(values: readonly number[], use: (ptr: number, count: number) => void): void {
    const ptr = this.scratch(Math.max(4, values.length * 4));
    try {
      values.forEach((value, i) => this.P.pdfium.setValue(ptr + 4 * i, value, "i32"));
      use(ptr, values.length);
    } finally { this.free(ptr); }
  }

  /** Page indices shift after an edit: drop every cached handle. */
  private resetPages(): void {
    for (const index of [...this.pages.keys()]) this.releasePage(index);
  }

  close(): void {
    if (!this.doc) return;
    const P = this.P;
    for (const tp of this.texts.values()) P.FPDFText_ClosePage(tp);
    for (const page of this.pages.values()) P.FPDF_ClosePage(page);
    this.texts.clear();
    this.pages.clear();
    P.FPDF_CloseDocument(this.doc);
    P.pdfium.wasmExports.free(this.memory);
    this.doc = 0;
    users -= 1;
    dropIdleEngine();
  }

  /** Release a page's handles (the view calls this for pages scrolled far away). */
  releasePage(index: number): void {
    const tp = this.texts.get(index);
    if (tp) { this.P.FPDFText_ClosePage(tp); this.texts.delete(index); }
    const page = this.pages.get(index);
    if (page) { this.P.FPDF_ClosePage(page); this.pages.delete(index); }
  }

  private linkTarget(link: number): LinkTarget {
    const P = this.P;
    const action = P.FPDFLink_GetAction(link);
    // Decide by the action's type first: remote and embedded GoTo actions also carry a /D that
    // FPDFLink_GetDest would resolve against this document.
    if (!action) {
      const place = this.destination(P.FPDFLink_GetDest(this.doc, link));
      return place ? { kind: "page", ...place } : { kind: "blocked", reason: "a link with no action" };
    }
    const type = P.FPDFAction_GetType(action);
    if (type === 1) {
      const place = this.destination(P.FPDFAction_GetDest(this.doc, action));
      return place ? { kind: "page", ...place } : { kind: "blocked", reason: "a link to a missing page" };
    }
    if (type === 3) {
      const uri = this.ascii((buf, len) => P.FPDFAction_GetURIPath(this.doc, action, buf, len)).trim();
      return URI_SCHEMES.test(uri) ? { kind: "uri", uri } : { kind: "blocked", reason: "a link with an unsupported address" };
    }
    return { kind: "blocked", reason: ACTION_NAMES[type] ?? "an unsupported action" };
  }

  /** The page a destination names, and the place on it when it names one; null when there is no such page. */
  private destination(dest: number): { page: number; at?: Spot } | null {
    const P = this.P, M = P.pdfium;
    const page = dest ? P.FPDFDest_GetDestPageIndex(this.doc, dest) : -1;
    if (page < 0 || page >= this.pageCount) return null;
    const out = this.scratch(24);
    const float = (i: number): number => M.getValue(out + 4 * i, "float");
    const at: Spot = {};
    try {
      if (P.FPDFDest_GetLocationInPage(dest, out, out + 4, out + 8, out + 12, out + 16, out + 20)) {
        // The zoom it may carry is left out on purpose: the reader keeps theirs.
        if (M.getValue(out, "i32")) at.left = float(3);
        if (M.getValue(out + 4, "i32")) at.top = float(4);
      } else {
        // The kinds that fit a width or a rectangle name a place too, and so does /XYZ written without its
        // zoom. PDFium reports a null as 0 and writes nothing for a number that is not there: `out` says how many are.
        const kind = P.FPDFDest_GetView(dest, out, out + 4), count = M.getValue(out, "i32");
        const nth = (i: number): number => i <= count ? float(i) : 0;
        const [left, top] = kind === FIT_RECT ? [nth(1), nth(4)] : kind === XYZ ? [nth(1), nth(2)]
          : [0, FIT_WIDTH.has(kind) ? nth(1) : 0];
        if (left) at.left = left;
        if (top) at.top = top;
      }
    } finally { this.free(out); }
    return at.left === undefined && at.top === undefined ? { page } : { page, at };
  }

  /** Where `at` shows on the displayed page (turned and cropped as drawn), kept on the page; null for a side it does not name. */
  viewPoint(index: number, at: Spot): { x: number | null; y: number | null } {
    const held = this.pages.has(index);
    try {
      const { width, height } = this.pageSize(index);
      // The engine counts in whole device units: a senseless number must not wrap round to the other side.
      const [left, top] = [at.left ?? 0, at.top ?? 0].map(n => Math.min(1e6, Math.max(-1e6, n))) as [number, number];
      const point = this.toView(index, left, top, left, top);
      // On a page turned on its side, how far down a place shows is how far from the left it was written.
      const sideways = this.P.FPDFPage_GetRotation(this.page(index)) % 2 === 1;
      const [across, down] = sideways ? [at.top, at.left] : [at.left, at.top];
      return {
        x: across === undefined ? null : Math.min(width, Math.max(0, point.x)),
        y: down === undefined ? null : Math.min(height, Math.max(0, point.y)),
      };
    } finally { if (!held) this.releasePage(index); }
  }

  /** Page space (points, bottom-left origin) to view space (top-left origin, rotation applied). */
  private toView(index: number, left: number, top: number, right: number, bottom: number): Rect {
    const P = this.P, M = P.pdfium, page = this.page(index);
    const { width, height } = this.pageSize(index);
    // Device units at 64 px per point keep rounding error under 1/64 pt.
    const k = 64, out = this.scratch(16);
    try {
      P.FPDF_PageToDevice(page, 0, 0, Math.round(width * k), Math.round(height * k), 0, left, top, out, out + 4);
      P.FPDF_PageToDevice(page, 0, 0, Math.round(width * k), Math.round(height * k), 0, right, bottom, out + 8, out + 12);
      const [x1, y1, x2, y2] = [0, 1, 2, 3].map(i => M.getValue(out + 4 * i, "i32") / k) as [number, number, number, number];
      return { x: Math.min(x1, x2), y: Math.min(y1, y2), width: Math.abs(x2 - x1), height: Math.abs(y2 - y1) };
    } finally { this.free(out); }
  }

  private check(index: number): void {
    if (!this.doc) throw new Error("This PDF is closed.");
    if (!Number.isInteger(index) || index < 0 || index >= this.pageCount) throw new RangeError(`No page ${index + 1}.`);
  }

  private page(index: number): number {
    this.check(index);
    let page = this.pages.get(index);
    if (!page) {
      page = this.P.FPDF_LoadPage(this.doc, index);
      if (!page) throw new Error(`Page ${index + 1} could not be read.`);
      this.pages.set(index, page);
    }
    return page;
  }

  private text(index: number): number {
    let tp = this.texts.get(index);
    if (!tp) {
      tp = this.P.FPDFText_LoadPage(this.page(index));
      if (!tp) throw new Error(`The text of page ${index + 1} could not be read.`);
      this.texts.set(index, tp);
    }
    return tp;
  }

  private scratch(bytes: number): number {
    const p = this.P.pdfium.wasmExports.malloc(bytes);
    if (!p) throw new Error("The PDF engine is out of memory.");
    return p;
  }
  private free(p: number): void { this.P.pdfium.wasmExports.free(p); }
  /** Four doubles: left, top, right, bottom. */
  private doubles(p: number): [number, number, number, number] {
    const at = (i: number): number => this.P.pdfium.getValue(p + 8 * i, "double");
    return [at(0), at(1), at(2), at(3)];
  }
  private wstr(s: string): number {
    const n = (s.length + 1) * 2, p = this.scratch(n);
    this.P.pdfium.stringToUTF16(s, p, n);
    return p;
  }
  /** Call a PDFium getter that fills a UTF-16LE buffer; `fill(buf, byteLength)` returns bytes needed. */
  private wide(fill: (buf: number, bytes: number) => number, size?: number): string {
    const bytes = size ?? fill(0, 0);
    if (bytes <= 0) return "";
    const p = this.scratch(bytes + 2);
    try {
      heap(this.P).fill(0, p, p + bytes + 2);
      fill(p, bytes);
      return this.P.pdfium.UTF16ToString(p);
    } finally { this.free(p); }
  }
  private ascii(fill: (buf: number, bytes: number) => number): string {
    const bytes = fill(0, 0);
    if (bytes <= 1) return "";
    const p = this.scratch(bytes + 1);
    try {
      heap(this.P).fill(0, p, p + bytes + 1);
      fill(p, bytes);
      return this.P.pdfium.UTF8ToString(p);
    } finally { this.free(p); }
  }
}
