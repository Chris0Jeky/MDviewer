/**
 * App controller — owns Settings + DocStore and drives the load-bearing render pipeline.
 *
 * Responsibilities:
 *  - Build the application shell DOM (toolbar / workspace / editor / splitter / canvas /
 *    empty-state / overlays / banner).
 *  - Coalesce render requests through the debounced scheduler (settings 120ms, content 250ms),
 *    which also serializes them: pagination owns one shared host, so runs must never overlap.
 *    Exports hold the same scheduler lock after flushing pending preparation.
 *  - Run `runPipeline` in the EXACT order mandated by IMPLEMENTATION_SPEC §3. Pagination is
 *    always last, exactly once, after every async height-affecting step settles.
 *  - Swap empty / loaded / error panes, surface render warnings, and keep the last good
 *    render on screen if a later render throws.
 *  - Apply CSS-only setting changes (screen theme, code-theme family) without repaginating.
 *
 * Local-first: no document network calls, no document persistence here — only `Settings`
 * round-trips through localStorage. Optional content-free usage events go through
 * ./pulse.ts only (enums, size buckets and page counts; never document text or names).
 */

import { ensureLang, getHighlighter } from "../render/highlight";
import { createMarkdown, installMarkdownHighlighter, parsedFenceLanguages, renderMarkdownTokens } from "../render/markdown";
import type { RenderWarning } from "../render/markdown";
import { renderAllMermaid } from "../render/mermaid";
import { markUnloaded } from "../render/missingImage";
import { readFrontMatter } from "../render/frontmatter";
import {
  buildPaginationSource,
  awaitFontsAndImages,
  stampAtomicBlocks,
} from "../render/buildSource";
import { buildStylesheet } from "../paginate/cssBuilder";
import {
  PaginationIncompleteError,
  PaginationSupersededError,
  paginate,
  teardownPagination,
} from "../paginate/paginate";
import { registerHandlersOnce, setPaginationProgress } from "../paginate/handler";
import { measurePageArea } from "../paginate/measure";
import { exportViaPrint } from "../export/print";
import { exportPaginatedToPdf } from "../export/download";
import { ExportCanceled, SaveCanceled } from "../export/destination";
import { pdfFilename } from "../export/markdown";
import { mountToolbar } from "../ui/Toolbar";
import type { RestoreAdmission } from "../ui/DocumentRecovery";
import { mountCanvas } from "../ui/Canvas";
import { mountExportStatus, type PdfExportStatus } from "../ui/ExportStatus";
import type { CanvasController, CanvasPosition } from "../ui/Canvas";
import { mountEditor } from "../ui/Editor";
import type { EditorController } from "../ui/Editor";
import { mountSplitter } from "../ui/Splitter";
import type { SplitterController } from "../ui/Splitter";
import { mountEmptyState, type EmptyStateController } from "../ui/EmptyState";
import { mountBanner } from "../ui/Banner";
import type { BannerController } from "../ui/Banner";
import { DocStore, hasProtectableWork } from "./state";
import type { Doc, RenderReason, RenderScheduler } from "./state";
import { createRenderScheduler } from "./state";
import type { DocumentPosition } from "./positions";
import { loadSettings, migrateSettings, saveChangedSettings } from "./settings";
import type { Settings } from "./settings";
import { syncThemeColor } from "./themeColor";
import { IDS, ATTRS, SPLIT_RATIO_VAR, el } from "./dom";
import { prepareRenderText, renderTextOf, showAllOf, showMoreOf } from "./renderText";
import { installInputHandlers, SIZE_HARD_BYTES, SIZE_SOFT_BYTES } from "./input";
import { installReloadGuard, storeBeforeReload, type ReloadGuard } from "./reloadGuard";
import type { PageRecovery } from "./recovery";
import { SAMPLE_MARKDOWN } from "./sampleDoc";
import {
  pulseDocOpened,
  pulsePdfCompleted,
  pulsePrintRequested,
  pulseRoute,
  pulseTheme,
  pulseViewMode,
} from "./pulse";

/** Which settings, when changed, require a full re-pagination (heights move). */
const REFLOW_KEYS: ReadonlyArray<keyof Settings> = [
  "codeTheme",
  "docFont",
  "fontSizePt",
  "paperSize",
  "margins",
  "showToc",
  "showPageNumbers",
  "titlePage",
  "runningHeader",
  "showLineNumbers",
];

type Pane = "empty" | "loaded" | "error";

/**
 * Progress budget for one rasterized page, from the start of the capture or the previous page.
 * It is a progress bound, not a document-size deadline: each page's own frame, stylesheet and font
 * waits already total at most 30 seconds, and the renderer's image waits add up to 15 more. Past
 * this, the export is stopped and Print is offered. A timer cannot preempt a synchronous
 * main-thread section, so this fires only once the page yields (docs/design/RASTER_OFFLINE_CAPTURE.md).
 */
export const PDF_PAGE_STALL_MS = 90_000;

/** One immutable in-memory request, captured before an export joins the queue. */
interface RenderInput {
  doc: Readonly<Doc> | null;
  settings: Settings;
}


/** What the export controls need to know to render themselves correctly. */
export interface ExportState {
  /** An export is in flight — both buttons must be inert until it settles. */
  busy: boolean;
  /** At least one document is open, so there is something to export at all. */
  hasDocument: boolean;
  pdf: PdfExportStatus;
}

/**
 * Points a document's inert `img[data-local-src]` images under `root` at readable URLs before
 * pagination measures them (the Windows workspace: src/desktop/localImages.ts). Must stop touching
 * `root` once `stale()` is true, and must not throw: an image it cannot load keeps its alt text.
 */
export type LocalImageFill = (docId: string, root: ParentNode, stale: () => boolean) => Promise<void>;

export class App {
  settings: Settings;
  store: DocStore;

  private root: HTMLElement;
  private toolbar!: { destroy(): void };
  private canvas!: CanvasController;
  private exportStatus!: ReturnType<typeof mountExportStatus>;
  private editor!: EditorController;
  private splitter!: SplitterController;
  private emptyState!: EmptyStateController;
  private banner!: BannerController;

  private workspaceEl!: HTMLElement;
  private emptyEl!: HTMLElement;

  private scheduler!: RenderScheduler;
  private detachInput: (() => void) | null = null;
  private filePicker: (() => void) | null = null;
  private fileInput: HTMLInputElement | null = null;
  private settingsListeners = new Set<(settings: Readonly<Settings>) => void>();
  private exportListeners = new Set<(state: ExportState) => void>();
  private reloadGuard: ReloadGuard | null = null;
  /** Copies of unsaved text in this browser; only the web app's entry point sets it. */
  unsavedCopies: PageRecovery | null = null;
  /** True between the start and the end of an export (either path). */
  private exportBusy = false;
  private pdfStatus: PdfExportStatus = { phase: "idle" };
  /** The raster export in flight: its abort handle and per-page progress watchdog (#201). */
  private pdfExport: { abort: AbortController; timer?: number } | null = null;

  /** Monotonic token so a slow render can't overwrite a newer one (last-write-wins). */
  private renderToken = 0;
  /** True once at least one successful pagination has painted (so errors keep last good). */
  private hasGoodRender = false;
  /** Why the latest render failed, until one succeeds: an export that cannot render says so. */
  private renderFailure: string | null = null;
  /** Metadata for the actual laid-out pages, never the mutable current editor. */
  private renderedSnapshot: { id: string; text: string; name: string; settings: Settings } | null = null;
  /** Owner of complete visible pages, retained while new preparation is pending/failed.
   * This is navigation state only; renderedSnapshot remains the export-readiness gate. */
  private visiblePreviewId: string | null = null;
  private currentPane: Pane = "empty";
  private editorDocumentId: string | null = null;
  /** Fills local images in the pagination source before it is measured; null in the browser app. */
  private localImages: LocalImageFill | null = null;
  private opensLocalLinks = false;

  private constructor(root: HTMLElement) {
    this.root = root;
    // Retain the real control before any authored Markdown IDs enter the page.
    this.fileInput = root.ownerDocument.querySelector<HTMLInputElement>(`body > input#${IDS.fileInput}`);
    this.settings = loadSettings();
    this.store = new DocStore();
  }

  static init(root: HTMLElement, options: {
    inputHandlers?: boolean;
    openFilePicker?: () => void;
    canRestoreDocument?: RestoreAdmission;
    createDocument?: () => void;
    layoutInitiallyOpen?: boolean;
    localImages?: LocalImageFill;
    /** The host opens links to files beside the document itself (the reader's workspace). */
    opensLocalLinks?: boolean;
  } = {}): App {
    const app = new App(root);
    app.opensLocalLinks = !!options.opensLocalLinks;
    app.filePicker = options.openFilePicker ?? null;
    app.localImages = options.localImages ?? null;
    app.buildShell(options.canRestoreDocument, options.createDocument, options.layoutInitiallyOpen);
    app.applyThemeAttributes();
    app.applyViewMode();

    // Ingestion → store. The store's "change" event triggers a content render.
    if (options.inputHandlers !== false) app.detachInput = installInputHandlers(app.store, {
      onReject: (...lists) => app.onReject(...lists),
      onLargeFile: (bytes) => app.confirmLargeFile(bytes),
      onTooLarge: (name) => app.onTooLarge(name),
    });

    app.store.on("beforechange", () => app.captureDocumentPosition());
    // An inactive import changes the picker, but cannot disturb the current source
    // selection or ask Paged.js to lay out the same document again.
    app.store.on("change", () => {
      const doc = app.store.active;
      const switched = app.editorDocumentId !== (doc?.id ?? null);
      app.editor.setDocument(doc, switched && doc ? app.store.positions.get(doc.id)?.editor : undefined);
      app.editorDocumentId = doc?.id ?? null;
      app.emitExportState();
      if (switched) app.scheduleRender("content");
    });
    // "text" = the active document was edited in the editor. The editor is already
    // showing that text, so only the pipeline needs waking.
    app.store.on("text", () => app.scheduleRender("content"));

    // Debounced + serialized scheduler wraps the async pipeline. Serialization is the
    // load-bearing half: two overlapping runPipeline calls would share one Paged.js
    // host and page counter (see createRenderScheduler).
    app.scheduler = createRenderScheduler((reason, superseded) => app.runPipeline(reason, undefined, superseded));

    // A reload closes whatever is open. Warn, but only when there is real work to lose,
    // never for the pristine bundled sample (UX-6).
    app.reloadGuard = installReloadGuard(() => app.hasWork(), {
      confirm: message => window.confirm(message),
      copies: () => app.unsavedCopies?.protects,
      prepare: () => storeBeforeReload(app.unsavedCopies, () => app.hasWork()),
      reload: () => window.location.reload(),
    });

    return app;
  }

  /**
   * Build the shell. Each `mount*` helper creates its own canonically-id'd root
   * element (#toolbar, #editor-pane, #split-handle, #canvas, #empty-state,
   * #warning-banner, #error-card), so App only decides WHERE those roots attach —
   * it never re-creates those ids itself.
   *
   * Layout (matches the CSS grids in app.css / editor.css, overlays in preview.css):
   *   #app  (grid: auto 1fr auto)
   *     #toolbar                     row 1
   *     #workspace                   row 2 (grid: editor | handle | preview)
   *       #editor-pane               Markdown source (mountEditor)
   *       #split-handle              draggable divider (mountSplitter)
   *       #canvas                    scroll container, position: relative
   *         #paged-output, page chip, zoom, paginating overlay, #status-live  (mountCanvas)
   *         #empty-state             absolute overlay (mountEmptyState)
   *         #warning-banner, #error-card  overlays (mountBanner)
   *         #drag-overlay            fixed overlay
   *     #export-status               row 3, shared by every view mode
   *
   * `data-view-mode` on #workspace decides which of the three columns are shown; the
   * panes are always mounted so switching modes never rebuilds or re-renders anything.
   */
  private buildShell(canRestoreDocument?: RestoreAdmission, createDocument?: () => void, layoutInitiallyOpen?: boolean): void {
    // Row 1 then row 2 — append order defines the grid rows.
    this.toolbar = mountToolbar(this.root, this, canRestoreDocument, createDocument, layoutInitiallyOpen);

    this.workspaceEl = el("div", { id: IDS.workspace, class: "workspace" });
    this.root.append(this.workspaceEl);

    // Column order inside the workspace: source, divider, preview.
    this.editor = mountEditor(this.workspaceEl, {
      codeTheme: this.settings.codeTheme,
      onInput: (text) => this.onEditorInput(text),
      largeInsertBytes: SIZE_SOFT_BYTES,
      hardLimitBytes: SIZE_HARD_BYTES,
      confirmLargeInsert: (bytes) => this.confirmLargeInsert(bytes),
    });
    this.splitter = mountSplitter(this.workspaceEl, {
      track: this.workspaceEl,
      initialRatio: this.settings.splitRatio,
      onPreview: (ratio) => this.applySplitRatio(ratio),
      onCommit: (ratio) => this.updateSettings({ splitRatio: ratio }),
    });
    // Zoom is CSS-only: it routes through updateSettings (persisted, aria-pressed
    // synced) but is absent from REFLOW_KEYS, so it can never trigger a re-paginate.
    this.canvas = mountCanvas(this.workspaceEl, {
      onZoom: (zoom) => this.updateSettings({ zoom }),
      ...(this.opensLocalLinks ? {} : { onLocalLink: (href: string) => this.banner.notice([{ kind: "content", message: localLinkMessage(href) }]) }),
    });

    const canvasEl = document.getElementById(IDS.canvas);
    if (!canvasEl) throw new Error("MDviewer: canvas failed to mount");

    // Overlays live inside #canvas so their absolute positioning anchors to it.
    this.emptyState = mountEmptyState(
      canvasEl,
      () => this.openFilePicker(),
      () => this.loadSample(),
      () => this.startWriting(),
    );
    const emptyEl = document.getElementById(IDS.emptyState);
    if (!emptyEl) throw new Error("MDviewer: empty-state failed to mount");
    this.emptyEl = emptyEl;

    this.banner = mountBanner(canvasEl);
    this.exportStatus = mountExportStatus(this.root, () => this.cancelPdfExport());
    this.onExportStateChange(state => this.exportStatus.update(state.pdf));

    const dragOverlay = el(
      "div",
      {
        attrs: { id: IDS.dragOverlay, "aria-hidden": "true" },
        class: "drag-overlay",
        hidden: true,
      },
      el(
        "div",
        { class: "drag-frame" },
        el("div", { class: "drag-icon", attrs: { "aria-hidden": "true" } }, "⬇"),
        el("div", { class: "drag-title" }, "Release to open"),
      ),
    );
    canvasEl.append(dragOverlay);

    this.canvas.setZoom(this.settings.zoom);
    this.showPane("empty");
  }

  /** Apply persisted zoom + theme attributes on the relevant roots. */
  private applyThemeAttributes(): void {
    document.documentElement.setAttribute(ATTRS.appTheme, this.settings.screenTheme);
    syncThemeColor(this.settings.screenTheme);
    const out = document.getElementById(IDS.pagedOutput);
    if (out) out.setAttribute(ATTRS.codeTheme, this.settings.codeTheme);
  }

  /**
   * Reflect the current view mode + split ratio as CSS state. This is screen-only
   * state: no pane is unmounted and no re-pagination is needed, because the paginated
   * sheets are sized in millimetres from the @page rules, not from the canvas width.
   */
  private applyViewMode(): void {
    this.workspaceEl.setAttribute(ATTRS.viewMode, this.settings.viewMode);
    this.emptyState.setViewMode(this.settings.viewMode);
    this.applySplitRatio(this.settings.splitRatio);
  }

  private applySplitRatio(ratio: number): void {
    this.workspaceEl.style.setProperty(SPLIT_RATIO_VAR, String(ratio));
  }

  /**
   * The editor's write path. Editing an open document mutates it in place; typing into
   * an empty app creates an untitled document so the first keystroke already produces a
   * live preview. The text is never sent anywhere; the web app may copy it into this
   * browser's storage (`recovery.ts`).
   */
  private onEditorInput(text: string): void {
    const active = this.store.active;
    if (active) {
      this.store.updateText(active.id, text);
      return;
    }
    if (!text) return;
    this.store.add("Untitled.md", text, undefined, null);
    pulseDocOpened("typed", text.length);
  }

  /** Public: request a render. Reason picks the debounce window. */
  scheduleRender(reason: RenderReason): void {
    this.scheduler.schedule(reason);
  }

  /**
   * Public: something the pages depend on outside the text changed (a document saved into another
   * folder resolves its local images there). Drop the completed render, so no export reuses it,
   * and paginate again: exports flush the scheduler first, so they wait for that render.
   */
  invalidateRender(): void {
    this.renderedSnapshot = null;
    this.scheduleRender("content");
  }

  /**
   * Public: settle the preview against the current text — run any debounced render
   * now and wait for the in-flight one. Both exports read the paginated host directly,
   * so without this an export fired within the 250ms content debounce (or while a long
   * pagination is still running) would hand out the *previous* pages: the newest edits
   * silently missing, or an empty PDF for a document that has only just been typed.
   */
  async flushRender(): Promise<void> {
    await this.scheduler.flush();
  }

  /**
   * Public: merge a settings patch, persist it, and react. CSS-only changes (screen theme,
   * same-family code light/dark flip) update attributes without repaginating; structural
   * changes schedule a settings re-pagination.
   */
  updateSettings(patch: Partial<Settings>): void {
    const prev = this.settings;
    const next = migrateSettings({ ...prev, ...patch });
    if (next.viewMode !== prev.viewMode) this.captureDocumentPosition();
    this.settings = next;
    saveChangedSettings(next, Object.keys(patch));
    for (const listener of this.settingsListeners) listener(next);

    // Always reflect theme attributes immediately (cheap, no reflow).
    if (patch.screenTheme !== undefined) {
      if (next.screenTheme !== prev.screenTheme) pulseTheme(next.screenTheme);
      document.documentElement.setAttribute(ATTRS.appTheme, next.screenTheme);
      syncThemeColor(next.screenTheme);
    }
    if (patch.codeTheme !== undefined) {
      const out = document.getElementById(IDS.pagedOutput);
      if (out) out.setAttribute(ATTRS.codeTheme, next.codeTheme);
      this.editor.setCodeTheme(next.codeTheme);
    }
    if (patch.zoom !== undefined) {
      this.canvas.setZoom(next.zoom);
    }
    // Layout-only state: pure CSS, never a reflow (see applyViewMode).
    if (patch.viewMode !== undefined) {
      if (next.viewMode !== prev.viewMode) pulseViewMode(next.viewMode);
      this.workspaceEl.setAttribute(ATTRS.viewMode, next.viewMode);
      this.emptyState.setViewMode(next.viewMode);
      this.restoreDocumentPosition();
      if (next.viewMode !== "editor" && this.visiblePreviewId && this.visiblePreviewId === this.store.activeId) {
        this.canvas.restorePosition(this.store.positions.get(this.store.activeId!)?.preview ?? null);
      }
    }
    if (patch.splitRatio !== undefined) {
      this.applySplitRatio(next.splitRatio);
      this.splitter.sync(next.splitRatio);
    }

    // Does this patch touch anything that changes laid-out heights?
    const needsReflow = REFLOW_KEYS.some(
      (k) => patch[k] !== undefined && patch[k] !== prev[k],
    );
    if (needsReflow) this.scheduleRender("settings");
  }

  /** Subscribe UI surfaces to settings changes, including programmatic updates. */
  onSettingsChange(listener: (settings: Readonly<Settings>) => void): () => void {
    this.settingsListeners.add(listener);
    return () => this.settingsListeners.delete(listener);
  }

  /**
   * Subscribe the export controls to their own availability. Mirrors the
   * onSettingsChange pattern; fires immediately with the current state so a fresh
   * subscriber never has to duplicate the initial sync.
   */
  onExportStateChange(listener: (state: ExportState) => void): () => void {
    this.exportListeners.add(listener);
    listener(this.exportState);
    return () => this.exportListeners.delete(listener);
  }

  get exportState(): ExportState {
    return { busy: this.exportBusy, hasDocument: this.store.openDocs.length > 0, pdf: this.pdfStatus };
  }

  private emitExportState(): void {
    const state = this.exportState;
    for (const listener of this.exportListeners) listener(state);
  }

  private setExportBusy(busy: boolean): void {
    if (this.exportBusy === busy) return;
    this.exportBusy = busy;
    this.emitExportState();
  }

  private setPdfStatus(status: PdfExportStatus): void {
    this.pdfStatus = status;
    this.emitExportState();
  }

  /** Open the hidden file input dialog. */
  openFilePicker(): void {
    if (this.filePicker) { this.filePicker(); return; }
    this.fileInput?.click();
  }

  /** Text a reload would destroy; a file that was emptied counts too. */
  private hasWork(): boolean {
    return hasProtectableWork(this.store.openDocs, SAMPLE_MARKDOWN) || this.store.openDocs.some(doc => this.store.isUnsaved(doc));
  }

  /** Explicit update acceptance; never abandon an in-flight export. */
  reloadForUpdate(): boolean {
    return !this.exportBusy && (this.reloadGuard?.tryReload() ?? false);
  }

  /** Load the bundled sample document through the normal store path. */
  loadSample(): void {
    this.store.add("Sample.md", SAMPLE_MARKDOWN);
    pulseDocOpened("sample", SAMPLE_MARKDOWN.length);
  }

  /** Trigger the primary (vector) print export. */
  async exportPrint(): Promise<void> {
    if (this.exportBusy) return;
    const input = this.captureRenderInput();
    this.setPdfStatus({ phase: "idle" });
    this.setExportBusy(true);
    try {
      await this.scheduler.withRenderLock(async () => {
        await this.prepareExport(input);
        if (!this.renderedSnapshot) throw this.nothingToExport();
        // A dialog request, never a claim that a PDF was saved.
        pulsePrintRequested();
        await exportViaPrint(this.canvas.host);
      });
    } catch (err) {
      this.banner.fatal(`Print export failed: ${errorMessage(err)}`);
    } finally {
      this.setExportBusy(false);
    }
  }

  /**
   * Trigger the fallback (rasterized) PDF export. Rasterizing is a long blocking
   * loop, so this owns the user-facing feedback: both export buttons go inert, the
   * global status strip reports actual capture/save phases in every view mode.
   * Its polite live region samples progress rather than announcing every page.
   */
  async exportPdf(): Promise<void> {
    if (this.exportBusy) return;
    const input = this.captureRenderInput();
    const op: NonNullable<App["pdfExport"]> = { abort: new AbortController() };
    const { signal } = op.abort;
    this.pdfExport = op;
    const watch = () => {
      window.clearTimeout(op.timer);
      op.timer = window.setTimeout(() => this.cancelPdfExport(new Error(
        "The PDF capture made no progress and was stopped. Try Print / Save as PDF.")), PDF_PAGE_STALL_MS);
    };
    this.setExportBusy(true);
    this.setPdfStatus({ phase: "preparing" });
    try {
      await this.scheduler.withRenderLock(async () => {
        // A request canceled while queued never touches the render host.
        signal.throwIfAborted();
        await this.prepareExport(input);
        signal.throwIfAborted();
        const snapshot = this.renderedSnapshot;
        if (!snapshot) throw this.nothingToExport();
        this.canvas.setBusy(true, "Preparing PDF…");
        let pages = 0;
        try {
          watch();
          const result = await exportPaginatedToPdf(this.canvas.host, snapshot.settings, {
            fileName: pdfFilename(snapshot.name),
            signal,
            // Feedback from an operation that has been told to stop is obsolete.
            onProgress: (done, total) => {
              if (signal.aborted) return;
              pages = total;
              watch();
              this.canvas.setBusy(true, `Rendering page ${done} of ${total}…`);
              this.setPdfStatus({ phase: "rendering", done, total });
            },
            onSaving: destination => {
              if (signal.aborted) return;
              window.clearTimeout(op.timer);
              this.setPdfStatus({ phase: destination === "native" ? "saving" : "downloading" });
            },
          });
          // Clear this capture's failure before a queued render can publish newer feedback.
          this.banner.clearFatal();
          this.setPdfStatus({ phase: result === "saved" ? "saved" : "download-requested" });
          pulsePdfCompleted(pages);
        } finally {
          this.canvas.setBusy(false);
        }
      });
    } catch (err) {
      if (err instanceof SaveCanceled) this.setPdfStatus({ phase: "canceled" });
      else if (signal.aborted && signal.reason instanceof ExportCanceled) this.setPdfStatus({ phase: "export-canceled" });
      else {
        this.setPdfStatus({ phase: "failed", message: errorMessage(err) });
        this.banner.fatal(`PDF export failed: ${errorMessage(err)}`);
      }
    } finally {
      window.clearTimeout(op.timer);
      this.pdfExport = null;
      this.setExportBusy(false);
    }
  }

  /**
   * Ask the running raster export to stop. Honored while it is queued, preparing or rendering;
   * a native dialog or browser download already requested cannot be recalled, so this is then a
   * no-op. The request is "cancel-requested": the export keeps the render lease and its busy
   * state until the renderer has actually settled, and only then becomes terminal and retryable.
   */
  cancelPdfExport(reason: unknown = new ExportCanceled()): void {
    const op = this.pdfExport;
    const phase = this.pdfStatus.phase;
    if (!op || op.abort.signal.aborted || (phase !== "preparing" && phase !== "rendering")) return;
    window.clearTimeout(op.timer);
    op.abort.abort(reason);
    this.setPdfStatus({ phase: "cancel-requested" });
  }

  // ---- pipeline ------------------------------------------------------------

  private captureRenderInput(): RenderInput {
    const doc = this.store.active;
    return { doc: doc ? { ...doc } : null, settings: { ...this.settings } };
  }

  /** Called only inside the render-host lease; never schedules or flushes itself. */
  /** An export found no finished render: keep the render's own reason, which the export banner replaces. */
  private nothingToExport(): Error {
    return new Error(this.renderFailure
      ? `The document could not be rendered: ${this.renderFailure}`
      : "No paginated document to export.");
  }

  private async prepareExport(input: RenderInput): Promise<void> {
    const completed = this.renderedSnapshot;
    const matches = completed && input.doc &&
      completed.id === input.doc.id && completed.name === input.doc.name &&
      completed.text === input.doc.text &&
      REFLOW_KEYS.every((key) => completed.settings[key] === input.settings[key]);
    // A queued preparation may already have consumed newer editor state. Restore
    // precisely the requested input while holding the lease, then let later work
    // catch up after export. Reuse a matching completed render without extra layout.
    if (!matches) await this.runPipeline("content", input);
  }

  /**
   * THE load-bearing render order (§3). Steps 0–6 prepare a DocumentFragment whose heights
   * are final; step 7 paginates exactly once. Resilient: on failure we surface the error
   * but keep the last good render painted.
   */
  private async runPipeline(
    _reason: RenderReason,
    input: RenderInput = this.captureRenderInput(),
    superseded: () => boolean = () => false,
  ): Promise<void> {
    const { doc, settings } = input;
    if (!doc) {
      // Closing the last document must actually clear the preview. #empty-state is a
      // transparent overlay outside its card, and it sits BELOW the page chip and zoom
      // control, so leaving the sheets in #paged-output would show the closed document
      // through the empty state while the chip kept reporting its stale "Page n / N".
      this.visiblePreviewId = null;
      teardownPagination(this.canvas.host);
      this.renderedSnapshot = null;
      this.canvas.setPageCount(0);
      this.showPane("empty");
      this.hasGoodRender = false;
      this.banner.clear();
      return;
    }

    // A settings change during an async preparation belongs to the NEXT run.
    // Mixing new margins with old source typography makes preview/export disagree.
    const name = doc.name;
    // Retain old pages for reading on preparation failure, but never export them
    // as though they represented the newly requested document.
    this.renderedSnapshot = null;
    const token = ++this.renderToken;
    const stale = (): boolean => token !== this.renderToken;

    // The empty pane sits UNDER the 70%-alpha paginating overlay (z-10 vs z-40), so
    // leaving it up during the first pagination shows the dropzone card ghosted
    // through the spinner (UX-4 iii). A document exists, so it has no business here.
    this.emptyEl.hidden = true;

    this.canvas.setPaginating(true);
    // Set when a newer request took over mid-recovery: its render clears the overlay.
    let handedOver = false;

    try {
      // 0 — raw markdown; leading front matter is document metadata, never printed
      // A data document paginates its readable view (src/app/renderText.ts, the shared seam);
      // its kind's parser loads first (D4), and a failed load is this render's error.
      const preparing = prepareRenderText(doc.name);
      if (preparing) { await preparing; if (stale()) return; }
      const view = renderTextOf(doc.name, doc.text);
      const src = readFrontMatter(view.text).body;

      // 1 — highlighter singleton (await once)
      const hl = await getHighlighter();
      if (stale()) return;

      // Parse once so grammar preparation sees the same decoded and nested fences
      // as rendering, without treating fence-shaped code examples as languages.
      const md = createMarkdown(null, settings);
      if (view.data) md.set({ typographer: false }); // data is shown as written, as in the reader
      const env = {};
      const tokens = md.parse(src, env);
      for (const lang of parsedFenceLanguages(md, tokens)) await ensureLang(hl, lang);
      if (stale()) return;

      // 2 — markdown → html (SYNC: Shiki via fromHighlighter + KaTeX inline)
      // Shiki snapshots its loaded languages when attached to this parser.
      installMarkdownHighlighter(md, hl, settings, !!view.data);
      const { html, warnings } = renderMarkdownTokens(md, tokens, env);

      // 3 — pagination source (inject TOC nav; end-of-doc footnotes → inline float spans)
      // A view's own folds stay shut on paper: tool calls, and the secrets a config view masks
      // (READABLE_DATA.md). HTML files and notebooks hold only sections their author wrote.
      const keepFolds = !!view.data && view.data.kind !== "html" && view.data.kind !== "notebook";
      const source = buildPaginationSource(html, settings, keepFolds);

      // 4 — async Mermaid → fixed-size SVG figures
      // SVG is shared by preview and print, so keep it light/theme-independent.
      const mermaidResult = await renderAllMermaid(source, "default");
      if (stale()) return;

      // Stable source identities make cross-page clone/split verification honest.
      stampAtomicBlocks(source);

      // 4b — a host that can read a document's local images (the Windows workspace) points the
      //      inert data-local-src images at them, so step 5 measures the images the pages show.
      if (this.localImages) {
        await this.localImages(doc.id, source, stale);
        if (stale()) return;
      }
      markUnloaded(source);

      // 5 — fonts + images settle so heights are final
      await awaitFontsAndImages(source);
      if (stale()) return;

      // 6 — fully prepared source. We pass it directly to paginate; the next
      //     render rebuilds a fresh fragment, so no baked transforms persist.

      // 7 — PAGINATION LAST
      await registerHandlersOnce(() => measurePageArea(settings));
      if (stale()) return;
      const css = buildStylesheet(settings);
      // Paged.js gives no progress signal; its per-page handler hook is the only one.
      setPaginationProgress((page) => {
        if (!stale()) this.canvas.setProgress(page);
      });
      let flow;
      // Preparation leaves the old complete pages readable. Sample their latest
      // coordinates immediately before pagination can replace them, including a
      // scroll or document switch while Mermaid/fonts were still pending.
      this.captureVisiblePreviewPosition();
      const restoreTo: CanvasPosition = this.store.positions.get(doc.id)?.preview ?? { page: 1, offset: 0 };
      try {
        this.renderedSnapshot = null;
        // During pagination the host may contain partial new pages. Do not assign
        // those coordinates to either document until a complete run succeeds.
        this.visiblePreviewId = null;
        // A newer request is queued behind this run, not started, so `stale()` alone
        // cannot see it while pagination recovers (#242).
        flow = await paginate(source, css, this.canvas.host, () => stale() || superseded());
      } finally {
        setPaginationProgress(null);
      }
      if (stale()) return;

      // Success: swap to loaded pane, report page count + warnings.
      this.hasGoodRender = true;
      this.renderFailure = null;
      this.renderedSnapshot = { id: doc.id, text: doc.text, name, settings };
      this.visiblePreviewId = doc.id;
      this.showPane("loaded");
      this.canvas.setPageCount(flow.total);
      // Put the reader back where they were, clamped to the new page count.
      this.canvas.restorePosition(restoreTo);
      this.announce(`Document paginated into ${flow.total} ${flow.total === 1 ? "page" : "pages"}.`);

      // UX-12: an empty / whitespace-only document paginates to one blank sheet and would
      // otherwise report plain success. Surface the hint through the banner only — putting
      // it in the paginated output would export it into the PDF.
      const allWarnings = withSplitWarning(
        withEmptyDocWarning(withMermaidWarnings(warnings, mermaidResult.failed), src),
        flow.recoveredSplits,
      );
      if (allWarnings.length > 0) this.banner.warn(allWarnings);
      else this.banner.clear();
      // A cut-short readable view offers the rest here too; the budget lives in the seam.
      this.banner.offer(view.data?.readable.truncated ? "This data view was cut short." : null, [
        { label: "Show more", run: () => { showMoreOf(name); this.scheduleRender("settings"); } },
        { label: "Show all", run: () => { showAllOf(name); this.scheduleRender("settings"); } },
      ]);
    } catch (err) {
      if (stale()) return;
      // Its incomplete pages were torn down and the queued render paints the newer request.
      if (err instanceof PaginationSupersededError) {
        handedOver = true;
        this.hasGoodRender = false;
        this.canvas.setPageCount(0);
        return;
      }
      // An incomplete layout was torn down, so no earlier render is left on screen.
      if (err instanceof PaginationIncompleteError) {
        this.hasGoodRender = false;
        this.canvas.setPageCount(0);
      }
      // Keep the last good render on screen; surface a fatal banner over it.
      this.renderFailure = errorMessage(err);
      this.banner.fatal(`Render failed: ${this.renderFailure}`);
      if (!this.hasGoodRender) this.showPane("error");
    } finally {
      if (!stale() && !handedOver) this.canvas.setPaginating(false);
    }
  }

  // ---- pane / aria helpers -------------------------------------------------

  private showPane(pane: Pane): void {
    this.currentPane = pane;
    if (pane !== "error") pulseRoute(pane === "empty" ? "home" : "editor");
    // The canvas is always present; #empty-state overlays it until a document loads.
    this.emptyEl.hidden = pane !== "empty";
    if (pane !== "error") {
      // Authored headings can reuse these IDs before the actual feedback nodes.
      const errorCard = this.workspaceEl.querySelector<HTMLElement>(`:scope > #${IDS.canvas} > #${IDS.errorCard}`);
      if (errorCard) errorCard.hidden = true;
    }
  }

  private onReject(names: string[], tooLarge: string[], unreadable: string[] = [], undecodable: string[] = []): void {
    this.banner.notice(skippedFileWarnings(names, tooLarge, unreadable, undecodable));
  }

  private async confirmLargeFile(bytes: number): Promise<boolean> {
    const mb = (bytes / 1_000_000).toFixed(1);
    return Promise.resolve(
      window.confirm(
        `This document is about ${mb} MB. Pagination may briefly freeze the page. Open it anyway?`,
      ),
    );
  }

  /** Editor-insert twin of the file gate: refuse past the hard cap, else confirm. */
  private async confirmLargeInsert(bytes: number): Promise<boolean> {
    if (bytes > SIZE_HARD_BYTES) {
      this.onTooLarge("Inserted text");
      return false;
    }
    const mb = (bytes / 1_000_000).toFixed(1);
    return Promise.resolve(
      window.confirm(
        `Inserting this would make the document about ${mb} MB. Pagination may briefly freeze the page. Insert it anyway?`,
      ),
    );
  }

  /** Size refusal (not a file-type rejection): the content never enters the store. */
  private onTooLarge(name: string): void {
    this.banner.notice(skippedFileWarnings([], [name]));
  }

  private announce(message: string): void {
    const live = this.workspaceEl.querySelector<HTMLElement>(`:scope > #${IDS.canvas} > #${IDS.statusLive}`);
    if (live) live.textContent = message;
  }

  /** Empty Preview's "Start writing" (#421): show the source pane beside the pages and focus it. */
  private startWriting(): void {
    if (this.settings.viewMode === "preview") this.updateSettings({ viewMode: "split" });
    this.focusEditor();
  }

  /** Move keyboard focus into the Markdown source pane. */
  focusEditor(): void {
    this.editor.focus();
  }

  /** Capture live coordinates before a document or desktop mode boundary. */
  captureDocumentPosition(): DocumentPosition | undefined {
    this.captureVisiblePreviewPosition();
    const doc = this.store.active;
    if (!doc || this.editorDocumentId !== doc.id) return undefined;
    const position: DocumentPosition = {};
    if (this.settings.viewMode !== "preview") position.editor = this.editor.capturePosition();
    this.store.positions.set(doc.id, position);
    return this.store.positions.get(doc.id);
  }

  /** The visible pages can still belong to A while the editor/preparation owns B. */
  private captureVisiblePreviewPosition(): void {
    const id = this.visiblePreviewId;
    if (!id || this.settings.viewMode === "editor" || !this.store.openDocs.some(doc => doc.id === id)) return;
    const preview = this.canvas.capturePosition();
    if (preview) this.store.positions.set(id, { preview });
  }

  /** Used when the lazy desktop workspace receives an existing session. */
  restoreDocumentPosition(): void {
    const id = this.store.activeId;
    const position = id ? this.store.positions.get(id) : undefined;
    if (position?.editor && this.settings.viewMode !== "preview") this.editor.restorePosition(position.editor);
  }

  /** Detach global listeners — used by tests/teardown. */
  destroy(): void {
    this.detachInput?.();
    this.detachInput = null;
    this.reloadGuard?.destroy();
    this.reloadGuard = null;
    this.toolbar.destroy();
    this.splitter.destroy();
    this.editor.destroy();
    this.emptyState.destroy();
    this.canvas.destroy();
    this.pdfExport?.abort.abort(new ExportCanceled());
    this.exportStatus.destroy();
    this.settingsListeners.clear();
    this.exportListeners.clear();
    this.store.positions.clear();
    this.visiblePreviewId = null;
  }

  get pane(): Pane {
    return this.currentPane;
  }
}

/** Why a link to a file beside the document opens nothing on the web page. */
function localLinkMessage(href: string): string {
  if (!href) return "This link has no address, so nothing was opened.";
  const shown = href.length > 80 ? `${href.slice(0, 80)}…` : href;
  return `“${shown}” was not opened: it names a file beside the document, which this page cannot reach. Open that file yourself; a web address starts with https://.`;
}

/**
 * One batch's skip notices: unsupported types, size refusals, local read errors and unknown encodings.
 */
export function skippedFileWarnings(
  rejected: string[], tooLarge: string[], unreadable: string[] = [], undecodable: string[] = [],
): RenderWarning[] {
  const warnings: RenderWarning[] = [];
  if (rejected.length > 0) {
    const list = rejected.join(", ");
    const subject = rejected.length === 1 ? `Skipped “${list}”` : `Skipped ${rejected.length} files (${list})`;
    warnings.push({
      kind: "lang",
      message: `${subject}: MDviewer cannot edit this type of file. Open Markdown, plain text, JSON, CSV, HTML or source code instead.`,
    });
  }
  if (tooLarge.length > 0) {
    const subject =
      tooLarge.length === 1
        ? `Skipped “${tooLarge[0]}”`
        : `Skipped ${tooLarge.length} files (${tooLarge.join(", ")})`;
    warnings.push({ kind: "content", message: `${subject} — over the 25 MB limit.` });
  }
  if (unreadable.length > 0) {
    const subject =
      unreadable.length === 1
        ? `Skipped "${unreadable[0]}"`
        : `Skipped ${unreadable.length} files (${unreadable.join(", ")})`;
    warnings.push({ kind: "content", message: `${subject} — could not be read. Try opening the file again.` });
  }
  if (undecodable.length > 0) {
    const subject =
      undecodable.length === 1
        ? `Skipped “${undecodable[0]}”`
        : `Skipped ${undecodable.length} files (${undecodable.join(", ")})`;
    warnings.push({
      kind: "content",
      message: `${subject}: damaged, or not UTF-8 or UTF-16 text. Save as UTF-8 in the program that made it (in Excel, “CSV UTF-8”), then open it again.`,
    });
  }
  return warnings;
}

/** Append a synthesized diagram warning when Mermaid blocks failed. */
function withMermaidWarnings(warnings: RenderWarning[], failed: number): RenderWarning[] {
  if (failed <= 0) return warnings;
  return [
    ...warnings,
    {
      kind: "diagram",
      message:
        failed === 1
          ? "One Mermaid diagram failed to render and was replaced with its source."
          : `${failed} Mermaid diagrams failed to render and were replaced with their source.`,
    },
  ];
}

/**
 * Prepend a "document is empty" hint when the source has no content at all. The pipeline
 * still runs normally (one blank sheet), so the hint lives in the banner and never in the
 * paginated output — anything added there would be exported into the PDF.
 */
export function withEmptyDocWarning(warnings: RenderWarning[], src: string): RenderWarning[] {
  if (src.trim().length > 0) return warnings;
  return [
    {
      kind: "content",
      message: "This document is empty — add some Markdown to see a page.",
    },
    ...warnings,
  ];
}

/** Name the blocks pagination had to split to recover from a stalled layout. */
export function withSplitWarning(warnings: RenderWarning[], splits?: string[]): RenderWarning[] {
  if (!splits) return warnings;
  const named = splits.slice(0, 3).join(", ");
  const more = splits.length > 3 ? ` and ${splits.length - 3} more` : "";
  const message =
    splits.length > 0
      ? `Layout was retried so nothing is lost; split across pages: ${named}${more}.`
      : "Layout was retried with relaxed page breaks so nothing is lost.";
  return [...warnings, { kind: "content", message }];
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  return "Unknown error.";
}
