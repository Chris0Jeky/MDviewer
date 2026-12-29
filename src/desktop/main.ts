import "../styles/document.css";
import "../styles/shiki.css";
import "./reader.css";
import "../styles/recovery.css";
import "./shell/shell.css";
import { clampReaderTextSize, loadSettings, saveSettings, type ScreenTheme } from "../app/settings";
import { SIZE_HARD_BYTES, SIZE_SOFT_BYTES, isMarkdownFile } from "../app/input";
import { SAMPLE_MARKDOWN } from "../app/sampleDoc";
import { COPIES_FAILED } from "../app/reloadGuard";
import { leaveToBrowserTab, reachesPage, shortcutKey } from "../app/shortcutKey";
import type { App } from "../app/App";
import type { Doc } from "../app/state";
import { native, type OpenBatch, type ReadResult, type SaveResult } from "./native";
import { decodeMarkdown, drainSerially, nextUntitledName } from "./session";
import { DesktopDocuments, type SaveTarget } from "./documents";
import { PdfTabs, type PdfTab, isPdfFile, MAX_PDF_BYTES, MAX_PDF_TABS } from "./pdfs";
import type { PdfSession, PdfView } from "../pdf";
import { installShortcuts, registerCommand } from "./commands";
import { registerPanel } from "./panels";
import { mountTabs } from "./shell/tabs";
import { mountMenu, type MenuEntry } from "./shell/menu";
import { statusParts } from "./shell/status";
import { selectionRange } from "./reader/sourcemap";
import { expandedProjects, setLibraryOpener } from "./library";
import { headingText, retargetSectionLinks } from "../render/buildSource";
import { imageName, markUnloaded } from "../render/missingImage";
import { renderReaderDocument } from "./render";
import { LocalImages } from "./localImages";
import { dataDocumentKind, dataLabelOf, prepareRenderText, renderTextOf, showAllOf, showMoreOf } from "../app/renderText";
import { patchDocument } from "./reader/patch";
import { liveDelay } from "./reader/pace";
import type { EditorController, SplitterController } from "./edit";
import { mountSelectionCopy } from "./reader/copy";
import { mountOutlineCursor } from "./reader/outlineCursor";
import { keepPlace, placeIn, showPlace, type Place } from "./reader/place";
import { dataCopy, dataReference, dataViewOf, hasValues, readableCopy, trackDataTarget, type DataCopyKind } from "./reader/dataCopy";
import { closeMenu, setControlHandler } from "./reader/controls";
import { createWriteback, type Notice } from "./reader/writeback";
import { WEB_WORDS, WINDOWS_WORDS, mountRecoveryUi, type RecoveryUi } from "./recovery/ui";
import { SaveCanceled, getDownloadDestination, setDownloadDestination } from "../export/destination";
import { downloadMarkdown, onMarkdownSaved, saveMarkdown } from "../export/markdown";
import { documentLabels } from "../ui/DocumentNavigation";

function element<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing reader element: ${id}`);
  return node as T;
}

const shell = element("reader-shell");
const content = element("reader-document");
const empty = element("reader-empty");
const outline = element("reader-outline");
const notice = element("reader-notice");
const workspaceNotice = element("workspace-notice");
const appRoot = element("app");
const scroll = element("reader-scroll");
const pdfHost = element("reader-pdf");
const status = element("reader-status");
const announcer = element("reader-announce");
const fileInput = element<HTMLInputElement>("reader-file-input");
const workspace = element("desktop-workspace");
const editHost = element("reader-edit");
const editToggle = element<HTMLButtonElement>("reader-edit-toggle");
const newButtons = [element<HTMLButtonElement>("reader-new-empty")];
const saveState = element("reader-save-state");
const panel = element("shell-panel");
const panelToggle = element<HTMLButtonElement>("shell-panel-toggle");
const returnButton = element<HTMLButtonElement>("reader-return");
const outlineCursor = mountOutlineCursor(scroll, content, outline);
const keepingPlace = keepPlace(scroll, content);
const settings = loadSettings();
/** The shell runs in a browser: words, commands and shortcuts of Windows do not belong there. */
const inBrowser = native.recovery?.browser === true;
if (inBrowser) leaveToBrowserTab("Mod+N", "Mod+W");
if (!reachesPage("Mod+N")) for (const button of newButtons) { button.title = "New document"; button.removeAttribute("aria-keyshortcuts"); }
// The single owner of open documents across reading and the PDF workspace.
const docs = new DesktopDocuments();
// PDF tabs (PDF_WORKBENCH.md, P1). The view loads lazily; at most one is mounted at a time.
const pdfs = new PdfTabs();
/** Edit sessions (open document, journal, view state) kept per PDF tab until the tab closes. */
const pdfSessions = new Map<string, PdfSession>();
let pdfView: { id: string; view: Promise<PdfView>; abort: AbortController; status: string } | null = null;
/** The PDF chunk, once a PDF view asked for it (never loaded just to close a tab). */
let pdfModule: Promise<typeof import("../pdf")> | null = null;
/** A PDF is shown when one is active and no reader document is. */
const pdfShown = (): boolean => !app && !!pdfs.active && !docs.reader.activeId;
/** The open tab on screen: a text document, or else a PDF. */
const shownId = (): string | null => docs.reader.activeId ?? (pdfShown() ? pdfs.activeId : null);
const isPdfTab = (id: string): boolean => pdfs.tabs.some(tab => tab.id === id);
let app: App | null = null;
let detachWorkspace: (() => void) | null = null;
/** The workspace's local images; its pages show these blob URLs until the workspace closes. */
let workspaceImages: LocalImages | null = null;
let changingMode = false;
/**
 * Crash recovery (#197): copies of unsaved edits, on by default, in a native-owned folder on Windows
 * and in this browser on the web (RECOVERY.md, WEB_RECOVERY.md).
 */
/** The key each document id had, so a document that Undo close brings back is known by the one it had before. */
const recoveryKeys = new Map<string, string>();
const recovery: RecoveryUi | null = native.recovery ? mountRecoveryUi({
  host: native.recovery,
  words: native.recovery.browser ? WEB_WORDS : WINDOWS_WORDS,
  // A mode transition owns the documents: report none rather than an empty set.
  list: () => (changingMode ? null : docs.list().docs.flatMap(({ id, key, name, text, dirty }) => {
    if (!key) return [];
    recoveryKeys.set(id, key);
    const before = app?.store.reopened.get(id);
    return [{ key, name, text, dirty, from: before && recoveryKeys.get(before) }];
  })),
  report: message => report(message),
  busy: () => changingMode || nativeSaveBusy || !!app?.exportState.busy,
  open: doc => {
    if (app) {
      if (!canRestoreDocument(doc)) return null;
      ++generation;
      // No baseline: the copy is unsaved work, so closing asks and Save goes through Save As.
      const added = app.store.add(doc.name, doc.text);
      return docs.list().docs.find(open => open.id === added.id)?.key ?? null;
    }
    const errors = docs.reader.append([{ ...doc, dirty: true }]);
    if (errors.length) { report(errors.join(" ")); return null; }
    ++generation;
    return docs.reader.active?.key ?? null;
  },
  opened: async () => {
    syncDocuments();
    if (!app) await render();
  },
  // The document, or the empty start's first action, or the workspace's Return.
  focus: () => {
    const target = !workspace.hidden ? returnButton : !content.hidden ? content : empty.querySelector<HTMLButtonElement>("button");
    target?.focus({ preventScroll: true });
  },
}) : null;
const recoveryWriter = recovery?.writer ?? null;
/** Recovery in this browser rather than in the Windows folder. */
const webRecovery = !!native.recovery?.browser;
if (webRecovery) {
  // A saved or downloaded copy of the text ends its recovery copy (WEB_RECOVERY.md).
  onMarkdownSaved(text => recoveryWriter?.savedCopy(text));
  // A phone or a crash may end the page without another event.
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") void recoveryWriter?.flush(); });
}
let generation = 0;
let renderGeneration = 0;
let noticeGeneration = 0;
let renderChain: Promise<void> = Promise.resolve();
// Edit (S5): one source editor beside the reader, kept while hidden so undo survives a toggle.
let editor: EditorController | null = null;
let editing = false;
let editTimer: ReturnType<typeof setTimeout> | undefined;
/** What each document's last live redraw cost, by id; its next one waits as long (`liveDelay`). */
const liveCost = new Map<string, number>();
let editSplitter: SplitterController | null = null;
let textSize = settings.readerTextSize;
content.style.setProperty("--reader-text-size", `${textSize}px`);
let nativeSaveBusy = false;
const queuedBatches: Array<{ batch: OpenBatch; request: number }> = [];
let renderedReaderId: string | null = null;
/** The text whose controls are on the page, for a click on one of them (writeback.ts). */
let painted: { id: string; text: string } | null = null;
/** What a full render of a document took off the page, until it paints: patchDocument's `left`. */
let leftBlocks: { id: string; blocks: Element[] } | null = null;
const tabs = mountTabs(element("shell-tabs"), { activate: activateDocument, close: closeDocumentById });

mountSelectionCopy(content);
trackDataTarget(content);

// Actionable Markdown (A3): a short non-modal notice offers Undo after a saved change.
const actionNotice = document.createElement("div");
actionNotice.className = "am-notice";
actionNotice.setAttribute("role", "status");
actionNotice.hidden = true;
document.body.append(actionNotice);
let actionNoticeTimer: ReturnType<typeof setTimeout> | undefined;
let actionFocusKey: string | null = null;
let shownActionNotice: Notice | null = null;
function restoreActionFocus(key: string | null): void {
  const inReader = !content.hidden && !scroll.hidden && !shell.hidden;
  const control = key && inReader ? content.querySelector<HTMLElement>(`[data-am-key="${key}"]`) : null;
  const target = control ?? (inReader ? content : null) ?? (workspace.hidden ? panelToggle : returnButton);
  target?.focus({ preventScroll: true });
}
function showActionNotice(notice: Notice | null): void {
  clearTimeout(actionNoticeTimer);
  const hadFocus = actionNotice.contains(document.activeElement);
  const previousKey = actionFocusKey;
  const previous = shownActionNotice;
  shownActionNotice = notice;
  actionNotice.replaceChildren();
  actionNotice.hidden = !notice;
  actionFocusKey = notice?.focusKey ?? null;
  // Removing a focused notice button drops focus to <body>, outside the reader's scroll container.
  if (hadFocus) restoreActionFocus(actionFocusKey ?? previousKey);
  if (previous && previous !== notice) previous.onDismiss?.();
  if (!notice) return;
  const text = document.createElement("span");
  text.textContent = notice.text;
  actionNotice.append(text);
  if (notice.action) {
    const action = document.createElement("button");
    action.type = "button";
    action.className = "am-notice-action";
    action.textContent = notice.action.label;
    if (notice.action.keys) {
      const keys = document.createElement("kbd");
      keys.className = "am-notice-keys";
      keys.textContent = notice.action.keys;
      action.append(" ", keys);
      action.setAttribute("aria-keyshortcuts", notice.action.keys.replace("Ctrl", "Control"));
      action.setAttribute("aria-label", notice.action.label); // the name stays "Undo"; the shortcut is its own property
    }
    action.addEventListener("click", () => notice.action!.run());
    actionNotice.append(action);
  }
  const dismiss = document.createElement("button");
  dismiss.type = "button";
  dismiss.className = "am-notice-close";
  dismiss.setAttribute("aria-label", "Dismiss");
  dismiss.textContent = "×";
  dismiss.addEventListener("click", () => { showActionNotice(null); writeback.forget(); });
  actionNotice.append(dismiss);
  // Long enough to reach Undo by keyboard; hovering or focusing it keeps it open.
  const hide = (): void => { if (actionNotice.matches(":hover, :focus-within")) { actionNoticeTimer = setTimeout(hide, 2000); return; }
    showActionNotice(null); writeback.forget(); };
  actionNoticeTimer = setTimeout(hide, 10_000);
}
const writeback = createWriteback({
  active: () => (app || changingMode ? undefined : docs.reader.active),
  painted: () => painted,
  // While Edit is open a control changes the open text, saved with the document: a direct file
  // write would race the typing (and its adopt would replace what was typed meanwhile).
  native: { get available() { return native.available && !editing; }, patchDocument: (token, patches) => native.patchDocument(token, patches) },
  // The host wrote the file: adopt its text and binding generation, or the next Save is stale.
  adopt: (doc, text, generation) => {
    const target = docs.saveTarget();
    if (!target || target.id !== doc.id || !doc.binding) return false;
    return docs.applyReload(target, { outcome: "changed", text, generation, encoding: doc.binding.encoding, eol: doc.binding.eol });
  },
  setText: (doc, text) => { doc.text = text; doc.dirty = true; ++generation; syncDocuments(); },
  // A write patches only the changed block (as Edit typing does): a full render would reset and restore the
  // offset across the code and diagram upgrades above it, and the view would jump (#334). Focus returns
  // to the same control so keyboard users keep their place.
  rerender: () => {
    const key = (document.activeElement as HTMLElement | null)?.dataset?.amKey;
    // If the render cannot patch (the shown document is not the one recorded as rendered) it falls back
    // to a full render, which restores the saved position: save this document's position first. A render
    // already in flight has emptied the reader (busy): its own saved position is the real one, not 0.
    const shown = docs.reader.active;
    if (shown && content.getAttribute("aria-busy") !== "true") {
      docs.reader.positions.set(shown.id, { ...docs.reader.positions.get(shown.id), reader: { scrollTop: scroll.scrollTop, scrollLeft: scroll.scrollLeft } });
    }
    syncEditor(); // a patch render leaves Edit's text alone; the write changed the source it shows
    void render([], true).then(() => {
      if (key && !document.querySelector(".am-menu")) content.querySelector<HTMLElement>(`[data-am-key="${key}"]`)?.focus({ preventScroll: true });
    });
  },
  notice: showActionNotice,
  report,
});
setControlHandler((control, action) => { void writeback.change(control, action); });
// Ctrl+Z in the reader undoes the last saved change (#335). Text fields keep their own undo, and Edit
// and the workspace own Ctrl+Z there; a shortcut with nothing to undo is left to the browser.
window.addEventListener("keydown", event => {
  if (event.defaultPrevented || event.isComposing || event.repeat || app || editing || modalOpen() || document.querySelector(".am-menu")) return;
  if (!(event.ctrlKey || event.metaKey) || event.shiftKey || event.altKey || shortcutKey(event) !== "z") return;
  const target = event.target as HTMLElement | null;
  if (target?.closest("input, textarea, select, [contenteditable]:not([contenteditable='false'])")) return;
  if (writeback.undoLast()) event.preventDefault();
});

// Screen theme: a fixed choice, or follow Windows (light or dark) when the setting says so.
const systemDark = window.matchMedia?.("(prefers-color-scheme: dark)");
const systemTheme = (): "light" | "dark" => systemDark?.matches ? "dark" : "light";
// Mirrors --reader-bg in src/desktop/reader.css; the native host paints behind the webview.
const BACKGROUND_COLORS: Record<ScreenTheme, string> = { light: "#f6f7f9", dark: "#181c23", sepia: "#eee8db" };
let requestedBackground: string | null = null;
let appliedBackground: string | null = null;
let backgroundQueue: Promise<void> | null = null;
function syncNativeBackground(theme: ScreenTheme): void {
  const color = BACKGROUND_COLORS[theme] ?? BACKGROUND_COLORS.light;
  // A request for the last applied colour still matters while another colour is in flight:
  // the queue must repaint after that call settles (a revert to light while dark is awaited).
  if (color === appliedBackground && requestedBackground === null && backgroundQueue === null) return;
  requestedBackground = color;
  backgroundQueue ??= (async () => {
    // Yield once so the queue is installed before a synchronous host failure can settle it.
    await Promise.resolve();
    try {
      while (requestedBackground !== null) {
        const next = requestedBackground;
        requestedBackground = null;
        if (next === appliedBackground) continue;
        try {
          await native.setBackgroundColor?.(next);
          appliedBackground = next;
        } catch {
          // The native background is cosmetic; a host rejection must never disrupt reading.
          // The window half may already have changed, so the next request must repaint.
          appliedBackground = null;
        }
      }
    } finally {
      backgroundQueue = null;
    }
  })();
}
let themeAtEntry = settings.screenTheme;
function applyTheme(): void {
  if (settings.followSystemTheme && settings.screenTheme !== systemTheme()) {
    // Stored too, so the editing workspace (which reads screenTheme) matches.
    settings.screenTheme = systemTheme();
    saveSettings({ ...loadSettings(), screenTheme: settings.screenTheme, followSystemTheme: true });
  }
  document.documentElement.dataset.appTheme = settings.screenTheme;
  syncNativeBackground(settings.screenTheme);
}
systemDark?.addEventListener?.("change", () => { if (!app) applyTheme(); });
applyTheme();
function setTheme(choice: "light" | "dark" | "sepia" | "system"): void {
  if (choice === "system") settings.followSystemTheme = true;
  else { settings.followSystemTheme = false; settings.screenTheme = choice; }
  if (choice === "system") settings.screenTheme = systemTheme();
  saveSettings({ ...loadSettings(), screenTheme: settings.screenTheme, followSystemTheme: settings.followSystemTheme });
  applyTheme();
}

// Live reload (S1c): a dirty document whose file changed on disk gets a
// non-modal bar. Nothing is discarded without a click.
const dismissedConflicts = new Set<string>();
// File events that arrived while the document owner was changing; finishMode replays them (#234).
const pendingFollow = new Set<string>();
// Bumped when a mode change starts: a re-read that spans one answers for the previous owner (#257).
let modeEpoch = 0;
// Clean documents still marked changed on disk that were asked to follow their file again (#234).
const refollowed = new Set<string>();
function conflictBar(after: HTMLElement): { bar: HTMLElement; text: HTMLElement } {
  const bar = document.createElement("div");
  bar.className = "reader-notice file-conflict";
  bar.setAttribute("role", "alert");
  bar.hidden = true;
  const text = document.createElement("span");
  const button = (label: string, action: string): HTMLButtonElement => {
    const control = document.createElement("button");
    control.type = "button";
    control.textContent = label;
    control.dataset.conflictAction = action;
    return control;
  };
  bar.append(text, " ", button("Reload", "reload"), " ", button("Keep mine", "keep"), " ", button("Save As", "save-as"));
  after.after(bar);
  return { bar, text };
}
const conflictBars = [conflictBar(notice), conflictBar(workspaceNotice)];

function report(message: string): void {
  ++noticeGeneration;
  notice.textContent = message;
  notice.hidden = !message;
  workspaceNotice.textContent = message;
  workspaceNotice.hidden = !message;
}

/** Status text a screen reader should hear. The size line is not: it changes with every key typed in Edit. */
function announce(message: string): void {
  status.textContent = announcer.textContent = message;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Remember which bound files are open and which is shown (tokens -> paths natively), coalesced.
let sessionReady = false;
let sessionTimer: ReturnType<typeof setTimeout> | undefined;
let lastSession = "";
// Records run one after another, so a flush at close can never be overtaken by an older list (#250).
let recording: Promise<void> = Promise.resolve();
function sendSession(): Promise<void> {
  const tokens = docs.boundTokens();
  // The host shows the first one unless it is told another.
  const active = docs.saveTarget()?.binding?.token;
  const shown = active && active !== tokens[0] ? [active] as const : [] as const;
  const key = [...tokens, ...shown].join(",");
  const sent = recording.then(async () => {
    if (key === lastSession) return;
    await native.session.record(tokens, ...shown);
    lastSession = key;
  });
  return recording = sent.catch(() => undefined);
}
function recordSession(): void {
  if (!native.available || !sessionReady) return;
  // A mode transition empties one owner before the other takes over: never record that.
  if (changingMode) return;
  clearTimeout(sessionTimer);
  sessionTimer = setTimeout(() => {
    if (changingMode) return; // finishMode syncs and schedules again.
    void sendSession();
  }, 500);
}

/**
 * On window close: send the current open set now, after any record still in flight. Safe before the
 * last session is restored: the host keeps every entry that has not been reopened yet (#305).
 */
// A session write that never lands (a locked or scanned library.json) must not keep the window open.
const FLUSH_WAIT_MS = 2000;
async function flushSession(): Promise<void> {
  if (!native.available) return;
  clearTimeout(sessionTimer);
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([sendSession(), new Promise<void>(resolve => { timer = setTimeout(resolve, FLUSH_WAIT_MS); })]);
  clearTimeout(timer);
}

/** Clean exit: keep only undecided recovery entries from an earlier crash, bounded like the session flush. */
async function finalizeRecovery(): Promise<void> {
  if (!recoveryWriter) return;
  // A browser page closes, reloads or crashes alike: its unsaved text is kept and offered again.
  if (webRecovery) { await recoveryWriter.flush(); return; }
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([recoveryWriter.finalize().catch(() => undefined), new Promise<void>(resolve => { timer = setTimeout(resolve, FLUSH_WAIT_MS); })]);
  clearTimeout(timer);
}

/** Back to clean while the file changed (Keep mine, then undo): follow the file, once per change (#234). */
function followIfClean(target = docs.saveTarget()): void {
  if (target?.binding?.disk === "changed" && !target.dirty && !changingMode && !refollowed.has(target.binding.token)) {
    refollowed.add(target.binding.token);
    void followChange(target.binding.token);
  }
}

function syncDocuments(): void {
  recoveryWriter?.touch();
  const { docs: open, active } = docs.list();
  const labels = documentLabels(open);
  const pdfItems = app ? [] : pdfs.tabs.map(tab => ({ id: tab.id, label: tab.name, dirty: !!tab.dirty }));
  tabs.render([...open.map(doc => ({ id: doc.id, label: labels.get(doc.id)!, dirty: doc.dirty })), ...pdfItems],
    pdfShown() ? pdfs.activeId : active?.id ?? null, changingMode);
  const target = docs.saveTarget();
  const shown = !app && active && renderedReaderId === active.id ? docs.reader.active : null;
  if (shown) {
    const parts = statusParts({ name: shown.name, path: shown.binding?.path, text: shown.text, dirty: shown.dirty, disk: shown.binding?.disk, format: dataLabelOf(shown.name) });
    status.textContent = `${parts.where} · ${parts.size}`;
  }
  saveState.textContent = target
    ? statusParts({ name: target.name, path: target.binding?.path, text: "", dirty: target.dirty, disk: target.binding?.disk }).state
    : "";
  editToggle.disabled = !!app || changingMode || pdfShown();
  editToggle.setAttribute("aria-pressed", String(editing));
  editHost.hidden = !editing;
  const divider = editHost.nextElementSibling;
  if (divider?.id === "split-handle") (divider as HTMLElement).hidden = !editing;
  document.body.classList.toggle("reader-editing", editing);
  const workspaceBusy = changingMode || nativeSaveBusy || !!app?.exportState.busy;
  returnButton.disabled = workspaceBusy;
  for (const button of newButtons) button.disabled = workspaceBusy;
  const workspaceNew = appRoot.querySelector<HTMLButtonElement>('.workspace-actions > button[data-document-command="new"]');
  if (workspaceNew) workspaceNew.disabled = workspaceBusy;
  for (const button of appRoot.querySelectorAll<HTMLButtonElement>("button[data-desktop-command]")) {
    button.disabled = workspaceBusy || !active;
  }
  const titled = pdfShown() ? pdfs.active : active;
  document.title = titled ? `${titled.name} — MDviewer` : "MDviewer";
  recordSession();
  followIfClean(target);
  const conflicted = !!target?.binding && target.binding.disk === "changed" && target.dirty
    && !dismissedConflicts.has(target.binding.token);
  for (const { bar, text } of conflictBars) {
    bar.hidden = !conflicted;
    const message = conflicted ? `${target.name} changed on disk. Your edits are kept until you choose.` : "";
    // role=alert re-announces on every text write; write only when it changes.
    if (conflicted && text.textContent !== message) text.textContent = message;
    for (const control of bar.querySelectorAll("button")) control.disabled = changingMode || nativeSaveBusy;
  }
}

function rememberReaderPosition(): void {
  if (renderedReaderId && docs.reader.documents.some(doc => doc.id === renderedReaderId)) {
    docs.reader.positions.set(renderedReaderId, { reader: { scrollTop: scroll.scrollTop, scrollLeft: scroll.scrollLeft } });
  }
}

/**
 * Render the active document. `patch` (typing in Edit) keeps the shown document in place and
 * replaces only changed blocks (S2c); anything else (another document, settings) is a full render.
 */
function render(importErrors: readonly string[] = [], patch = false): Promise<void> {
  if (pdfShown()) { ++renderGeneration; syncDocuments(); showPdf(); return Promise.resolve(); }
  if (!pdfHost.hidden) suspendPdfLater(); // only on leaving: a live redraw must not restart the wait
  pdfHost.hidden = true;
  scroll.hidden = false;
  const patching = patch && !!docs.reader.active && renderedReaderId === docs.reader.active.id;
  // A switch to another document may reuse that document's kept DOM; the one being left is kept.
  // Re-rendering the shown document (new text, settings, warnings) never reuses anything.
  const switching = !patching && !!docs.reader.active && docs.reader.active.id !== renderedReaderId;
  if (kept && !docs.reader.documents.some(open => open.id === kept!.id)) kept = null; // closed since
  const candidate = switching ? kept : null;
  if (!patching) {
    // Its item is on the page that goes away.
    if (closeMenu(document.body)) content.focus({ preventScroll: true });
    // Its open <details> go over to the new blocks. A render overtaken before it painted left them for this one.
    if (!switching && renderedReaderId) leftBlocks = { id: renderedReaderId, blocks: [...content.children] };
    else if (candidate && candidate.id === docs.reader.activeId) leftBlocks = { id: candidate.id, blocks: candidate.nodes.filter(node => node instanceof Element) };
    else if (leftBlocks?.id !== docs.reader.activeId) leftBlocks = null;
    // This paints the current text; a live redraw still due would scroll it back to the caret.
    clearTimeout(editTimer);
    editTimer = undefined;
    rememberReaderPosition();
    if (switching) keepRendered();
    renderedReaderId = null;
  }
  const current = ++renderGeneration;
  const currentNotice = noticeGeneration;
  const doc = docs.reader.active;
  syncDocuments();
  if (!patching) { outline.replaceChildren(); syncEditor(); }
  content.hidden = !doc;
  empty.hidden = !!doc;
  if (!doc) {
    kept = null; // nothing open: nothing to switch back to
    content.replaceChildren();
    releaseImages();
    announce("Local files · No uploads");
    return Promise.resolve();
  }
  if (candidate && reuseRendered(candidate, doc)) return Promise.resolve();
  if (!patching) {
    content.setAttribute("aria-busy", "true");
    content.replaceChildren(); // A failed new document must not display the previous file's contents.
    // Reset while the reader is empty (cheap); the first paint then restores a saved offset only.
    const behavior = scroll.style.scrollBehavior;
    scroll.style.scrollBehavior = "auto";
    scroll.scrollTop = 0;
    scroll.scrollLeft = 0;
    scroll.style.scrollBehavior = behavior;
    announce(`Opening ${doc.name}…`);
  }
  // Mermaid's singleton is not re-entrant; serialize and skip obsolete renders.
  renderChain = renderChain.catch(() => undefined).then(async () => {
    if (current !== renderGeneration) return;
    const startedAt = performance.now();
    let position = patching ? undefined : docs.reader.positions.get(doc.id)?.reader;
    const restore = (): void => {
      const previousBehavior = scroll.style.scrollBehavior;
      scroll.style.scrollBehavior = "auto";
      scroll.scrollTop = position?.scrollTop ?? 0;
      scroll.scrollLeft = position?.scrollLeft ?? 0;
      scroll.style.scrollBehavior = previousBehavior;
    };
    let renderedText = doc.text; // what this DOM shows (S9 reuse compares against it)
    let restoredTop = -1;
    let section = null as ReturnType<typeof goToSection>;
    // Text first: the document is readable, navigable and scrollable from this point;
    // code and diagrams upgrade in place afterwards.
    const show = (from: HTMLElement): void => {
      if (!patching) position = docs.reader.positions.get(doc.id)?.reader; // Back may have gone on meanwhile
      // Patching keeps the loaded images (readerImages); a full render releases them.
      if (patching) outline.replaceChildren();
      else releaseImages();
      // From here the page shows this text, not the last completed render's. Until this render
      // completes too, nothing may keep the page under the older text (keepRendered).
      renderedState = null;
      painted = { id: doc.id, text: renderedText };
      // Through the patcher even on a full render (into the emptied reader), so every block gets
      // its reuse key and the first keystroke in Edit replaces only the block it changed.
      patchDocument(content, from, patching ? undefined : leftBlocks?.blocks ?? [], !!dataLabelOf(doc.name));
      // A block that stays holds its line; a menu opened on another was drawn from the text before this one.
      if (closeMenu(document.body, true)) content.focus({ preventScroll: true });
      leftBlocks = null;
      // Relative images load natively into blob URLs (S6); upgrades later happen in place.
      if (native.available && doc.binding) void loadLocalImages(content, doc.binding.token, current);
      else markUnloaded(content);
      content.setAttribute("data-code-theme", settings.codeTheme);
      buildOutline();
      // The outline changes text wrapping and the maximum scroll offset. Reveal
      // it first so saved offsets clamp against the reader geometry.
      // A first open needs no reset (the emptied reader is at 0) and no forced layout.
      if (position) restore();
      renderedReaderId = doc.id;
      section = goToSection(doc);
      if (position || section?.target) restoredTop = scroll.scrollTop;
    };
    try {
      // A data document renders its readable view; its raw text stays the document (renderText.ts).
      // Its kind's parser loads first (D4: YAML on demand); a failed load is this render's error.
      const preparing = prepareRenderText(doc.name);
      if (preparing) { await preparing; if (current !== renderGeneration) return; }
      const view = renderTextOf(doc.name, doc.text);
      renderedText = doc.text;
      const renderedSettings = JSON.stringify(settings);
      const result = await renderReaderDocument(view.text, settings, doc.name, first => {
        if (current !== renderGeneration) return null;
        show(first);
        return content;
      }, { data: !!view.data });
      if (current !== renderGeneration) return;
      if (result.document !== content) show(result.document); // A renderer that did not paint early.
      // Diagrams change heights: re-clamp a saved offset unless the reader has scrolled since.
      else if (scroll.scrollTop === restoredTop) { if (section?.target) showSection(section.target); else restore(); }
      content.setAttribute("aria-busy", "false");
      if (patching) liveCost.set(doc.id, performance.now() - startedAt);
      renderedState = { id: doc.id, name: doc.name, text: renderedText, settings: renderedSettings, warnings: result.warnings };
      const parts = statusParts({ name: doc.name, path: doc.binding?.path, text: doc.text, dirty: doc.dirty, disk: doc.binding?.disk, format: view.data?.label });
      status.textContent = `${parts.where} · ${parts.size}`;
      if (!patching) announcer.textContent = `Opened ${doc.name}`;
      if (view.data?.readable.truncated) content.append(moreBar(doc.name));
      // A new open/action may have reported a newer failure while this render ran.
      const warnings = editing ? result.warnings.filter(warning => !warning.startsWith("This document is empty.")) : result.warnings;
      if ((warnings.length || section?.missing) && currentNotice === noticeGeneration) {
        report([...importErrors, ...(section?.missing ? [section.missing] : []), ...warnings].join(" "));
      }
    } catch (error) {
      if (current !== renderGeneration) return;
      content.setAttribute("aria-busy", "false");
      if (currentNotice === noticeGeneration) {
        report([...importErrors, `Could not render ${doc.name}: ${errorText(error)}`].join(" "));
      }
      announce("Rendering failed. You can still open Edit & PDF or another file.");
    }
  });
  return renderChain;
}

/**
 * Hand the view to the active PDF tab: flush and close Edit (its text stays with its document),
 * remember the reader position, and leave no reader document active, so no reader command (Save,
 * Edit, Export, copy) can act on a document that is not shown.
 */
function focusPdf(): void {
  if (editing) { flushEdit(); editing = false; }
  rememberReaderPosition();
  docs.reader.activeId = null;
}

/** A hidden PDF view gives its page bitmaps back after this long (PDF_WORKBENCH.md, "Weight"). */
const PDF_SUSPEND_MS = 10_000;
let suspendTimer = 0;
function suspendPdfLater(): void {
  window.clearTimeout(suspendTimer);
  suspendTimer = window.setTimeout(() => {
    void pdfView?.view.then(view => view.suspend(), () => undefined);
  }, PDF_SUSPEND_MS);
}

/** Show the active PDF tab, mounting its view (and loading the PDF chunk) when needed. */
function showPdf(): void {
  window.clearTimeout(suspendTimer);
  const tab = pdfs.active;
  if (!tab) return;
  scroll.hidden = true;
  pdfHost.hidden = false;
  if (pdfView?.id === tab.id) {
    if (status.textContent !== pdfView.status) announce(pdfView.status); // back from another document
    void pdfView.view.then(view => { view.showOutline(); view.resume(); }, () => undefined);
    return;
  }
  closePdfView(true);
  outline.replaceChildren();
  announce(`Opening ${tab.name}…`);
  saveState.textContent = "";
  const abort = new AbortController();
  const kept = pdfSessions.get(tab.id);
  pdfModule = import("../pdf");
  const view = pdfModule.then(module => module.mountPdf(pdfHost, {
    name: tab.name, bytes: tab.bytes, outline, openExternal: openWebLink, signal: abort.signal,
    saveCopy: savePdfCopy, openPdf: openPdfBytes,
    ...(kept ? { session: kept } : {}),
    onSession: session => { pdfSessions.set(tab.id, session); },
    onDirty: dirty => { tab.dirty = dirty || !!tab.made; syncDocuments(); },
    onJump: endForward,
    status: text => { current.status = text; if (pdfView?.id === tab.id && pdfShown()) announce(text); },
  }));
  const current = { id: tab.id, view, abort, status: `Opening ${tab.name}…` };
  pdfView = current;
  view.catch(error => {
    if (pdfView !== current) return;
    pdfView = null; // the next activation retries
    report(`Could not open ${tab.name}: ${errorText(error)}`);
  });
}

/** Save PDF bytes as a copy: the host's save dialog on Windows, a download on the web. */
async function savePdfCopy(bytes: Uint8Array, filename: string): Promise<void> {
  const blob = new Blob([bytes.slice().buffer], { type: "application/pdf" });
  const destination = getDownloadDestination();
  if (destination) return destination(blob, filename);
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.append(link);
  try { link.click(); } finally {
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

/** Open bytes made in the PDF view (Extract) as a new, unsaved PDF tab and show it. */
function openPdfBytes(name: string, bytes: Uint8Array): void {
  const problem = pdfs.add(name, bytes);
  if (problem) { report(`${name}: ${problem}`); return; }
  pdfs.activeId = pdfs.lastAdded;
  pdfs.active!.dirty = pdfs.active!.made = true;
  ++generation;
  focusPdf();
  void render();
}

/** Destroy the mounted PDF view; `keepDocument` keeps its tab's session alive for a later switch back. */
function closePdfView(keepDocument = false): void {
  const current = pdfView;
  pdfView = null;
  current?.abort.abort();
  void current?.view.then(view => view.destroy(keepDocument), () => undefined);
}

/** Fetch natively opened PDFs' bytes and add them as tabs; the last one shows unless Markdown came too. */
/** Natively opened PDFs whose bytes are still being read (session restore must not take the view). */
let pendingPdfOpens = 0;
async function openNativePdfs(documents: OpenBatch["documents"], showLast: boolean, request: number): Promise<void> {
  pendingPdfOpens += 1;
  try { await addNativePdfs(documents, showLast, request); } finally { pendingPdfOpens -= 1; }
}
const releasePdfToken = (token: string): void => { void native.releasePdf(token).catch(() => undefined); };

/**
 * A PDF that is already open keeps its one tab (FILE_LIFECYCLE.md): a tab with unsaved page changes
 * keeps them, a clean one with the same bytes is shown as it is, and a clean one whose file changed
 * on disk takes the new bytes in its place. The new token is released unless it now owns the tab.
 */
async function addNativePdfs(documents: OpenBatch["documents"], showLast: boolean, request: number): Promise<void> {
  const problems: string[] = [];
  let shown: string | null = null;
  let reshow = false;
  for (const doc of documents) {
    if (!doc.token) { problems.push(`${doc.name}: this PDF is not linked to its file.`); continue; }
    const path = doc.path && doc.dir ? doc.path : doc.fileKey ?? "";
    const open = pdfs.byPath(path);
    if (open?.dirty) { shown = open.id; releasePdfToken(doc.token); continue; }
    if (!open && pdfs.tabs.length >= MAX_PDF_TABS) {
      problems.push(`${doc.name}: Close a PDF first — at most ${MAX_PDF_TABS} PDFs can be open.`);
      releasePdfToken(doc.token);
      continue;
    }
    let replaced: PdfTab | undefined;
    try {
      const bytes = await native.readPdf(doc.token);
      // The tab may have changed or closed while the bytes were read: decide now.
      const result = pdfs.reopen(doc.name, bytes, doc.token, path);
      if ("problem" in result) { problems.push(`${doc.name}: ${result.problem}`); releasePdfToken(doc.token); continue; }
      shown = result.tab.id;
      if (result.kept) { releasePdfToken(doc.token); continue; }
      replaced = result.replaced;
    } catch (error) {
      problems.push(`${doc.name}: ${errorText(error) === "changed" ? "the file changed after it was chosen. Open it again." : errorText(error)}`);
      releasePdfToken(doc.token);
    }
    if (!replaced) continue;
    // The old bytes' view, session and capability go; a shown one is mounted again on the new bytes.
    // Outside the try: a failure here must not release the token the tab now holds.
    if (replaced.token) releasePdfToken(replaced.token);
    if (pdfView?.id === replaced.id) { closePdfView(true); reshow ||= pdfShown(); }
    pdfSessions.get(replaced.id)?.dispose();
    pdfSessions.delete(replaced.id);
  }
  if (problems.length) report(problems.join(" "));
  if (!shown) return;
  // Reading bytes takes time: only the newest open may still take the view.
  if (app && showLast) report("The PDF opened in a tab. Return to the reading view to see it.");
  if (showLast && request === generation && !app && !changingMode) { pdfs.activeId = shown; focusPdf(); void render(); }
  else if (reshow) void render();
  else { pdfs.activeId ??= shown; syncDocuments(); } // a stale read adds its tab without taking the active mark
}

function commitBatch(batch: OpenBatch, request: number, retainedErrors: readonly string[] = []): string[] {
  if (changingMode) { queuedBatches.push({ batch, request }); return []; }
  const pdfDocuments = batch.documents.filter(doc => doc.kind === "pdf");
  if (pdfDocuments.length) {
    batch = { ...batch, documents: batch.documents.filter(doc => doc.kind !== "pdf") };
    void openNativePdfs(pdfDocuments, !batch.documents.length && request === generation, request);
  }
  const errors = [...retainedErrors, ...batch.errors.map(error => `${error.name}: ${error.message}`)];
  const previousActiveId = docs.reader.activeId;
  const keepPdf = pdfShown() && request !== generation;
  errors.push(...docs.addBatch(batch.documents, request === generation, batch.active));
  if (keepPdf) docs.reader.activeId = null;
  syncDocuments(); // The workspace's addBatch emits before the imported clean baselines are recorded.
  if (errors.length) report(errors.join(" "));
  // Capture the notices for this batch only, after publishing its immediate errors.
  if (!app && batch.documents.length && docs.reader.activeId !== previousActiveId) void render(errors);
  return errors;
}

function canRestoreDocument(doc: Readonly<Pick<Doc, "name" | "text">>): boolean {
  if (!app || changingMode) return false;
  const errors = docs.admitToWorkspace([doc]);
  report(errors.join(" "));
  return errors.length === 0;
}

async function readFiles(files: File[], retainedErrors: readonly string[] = []): Promise<void> {
  const request = ++generation;
  const batch: OpenBatch = { documents: [], errors: [], canceled: false };
  let total = 0;
  let openedPdf: string | null = null; // the PDF tab this import shows
  report("");
  for (const file of files.slice(0, 32)) {
    try {
      if (isPdfFile(file.name, file.type)) {
        if (app || changingMode) throw new Error("Return to the reading view to open a PDF.");
        if (file.size > MAX_PDF_BYTES) throw new Error("PDFs larger than 200 MB cannot be opened.");
        openedPdf = pdfs.addCopy(file.name, new Uint8Array(await file.arrayBuffer()));
        continue;
      }
      if (!isMarkdownFile(file.name, file.type)) throw new Error("Only Markdown, PDF, data, text, HTML, source code, diff, XML, subtitle, notebook and config files are supported.");
      if (file.size > SIZE_HARD_BYTES || total + file.size > SIZE_HARD_BYTES) throw new Error("This batch exceeds the 25 MB limit.");
      if (file.size > SIZE_SOFT_BYTES && !window.confirm(`Open ${file.name}? Large documents can take longer to render.`)) continue;
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (bytes.length > SIZE_HARD_BYTES || total + bytes.length > SIZE_HARD_BYTES) throw new Error("This batch exceeds the 25 MB limit.");
      total += bytes.length;
      const text = decodeMarkdown(bytes);
      // A data document's readable view can outgrow its file: confirm on the view too. (If its
      // parser cannot load, the document opens and its render shows the error.)
      if (bytes.length <= SIZE_SOFT_BYTES && dataDocumentKind(file.name) && await (prepareRenderText(file.name) ?? Promise.resolve()).then(() => true, () => false)
        && new TextEncoder().encode(renderTextOf(file.name, text).text).length > SIZE_SOFT_BYTES
        && !window.confirm(`Open ${file.name}? Its readable view is large and can take longer to render.`)) continue;
      batch.documents.push({ name: file.name, text, bytes: bytes.length });
    } catch (error) {
      batch.errors.push({ name: file.name, message: errorText(error) });
    }
  }
  if (files.length > 32) batch.errors.push({ name: "Extra files", message: "Open at most 32 files at once." });
  if (openedPdf && !isPdfTab(openedPdf)) openedPdf = null; // closed while a later file was read
  // A batch of only PDFs shows the last one; Markdown in the same batch takes the view instead.
  // Only the newest import may take the view (a slow PDF read must not override a later choice).
  const showPdfNow = !!openedPdf && !batch.documents.length && request === generation && !app && !changingMode;
  if (showPdfNow) { pdfs.activeId = openedPdf; focusPdf(); }
  commitBatch(batch, request, retainedErrors);
  if (showPdfNow) void render([...retainedErrors, ...batch.errors.map(error => `${error.name}: ${error.message}`)]);
  else if (openedPdf) { pdfs.activeId ??= openedPdf; syncDocuments(); } // a stale import adds its tab without taking the active mark
}

async function open(): Promise<void> {
  if (changingMode) return;
  if (!native.available) { fileInput.click(); return; }
  const request = ++generation;
  report("");
  try { commitBatch(await native.open(), request); }
  catch (error) { report(`Could not open files: ${errorText(error)}`); }
}

/** Open a library entry exactly like a picked file (same admission and notices). */
async function openFromLibrary(id: string): Promise<boolean> {
  if (changingMode || !native.available) return false;
  const request = ++generation;
  report("");
  try {
    const batch = await native.library.open(id);
    commitBatch(batch, request);
    return batch.documents.length > 0;
  } catch (error) { report(`Could not open this file: ${errorText(error)}`); return false; }
}

/** New: an untitled note in Edit. `text` (from a template) starts it with content, unsaved. */
async function createDocument(text = ""): Promise<void> {
  if (changingMode || nativeSaveBusy || app?.exportState.busy) {
    if (text) report("Wait for the current action to finish, then choose the template again.");
    return;
  }
  const doc = { name: nextUntitledName(app ? app.store.openDocs : docs.reader.documents), text };
  if (app) {
    if (!canRestoreDocument(doc)) return;
    ++generation;
    docs.addNewToWorkspace(app, doc);
    if (app.settings.viewMode === "preview") app.updateSettings({ viewMode: "editor" });
    syncDocuments(); // add emits before the explicit clean baseline is recorded.
    app.focusEditor();
    return;
  }
  const errors = docs.reader.append([doc]);
  report(errors.join(" "));
  if (errors.length) return;
  ++generation;
  // Text from a template is unsaved work: closing asks, and Save goes through Save As.
  if (text && docs.reader.active) docs.reader.active.dirty = true;
  await setEditing(true); // before the render, so an empty note is not reported as a problem
  await render();
}

function buildOutline(): void {
  for (const heading of content.querySelectorAll<HTMLElement>("h1[id],h2[id],h3[id]")) {
    const link = document.createElement("a");
    link.href = `#${encodeURIComponent(heading.id)}`;
    link.textContent = headingText(heading);
    link.dataset.level = heading.tagName;
    outline.append(link);
  }
  if (!outline.childElementCount) outline.textContent = "This document has no headings.";
  outlineCursor.refresh();
}

/**
 * S9: the last fully rendered Markdown document's DOM, kept when another document is shown, so
 * switching back is a swap instead of a full render. Reused only for the same document, name,
 * exact text and settings. Not kept for data documents (their view depends on a budget) or for
 * documents with local images (their blob URLs are released on every full render). Nor with code
 * that never got its colours: another document's late upgrade could fill those blocks (render.ts).
 * ponytail: one entry; a small LRU if switching among three or more large documents matters.
 */
type RenderedState = { id: string; name: string; text: string; settings: string; warnings: string[] };
/** What the reader's DOM was rendered from (set when a render completes): not the current text. */
let renderedState: RenderedState | null = null;
let kept: (RenderedState & { nodes: Node[] }) | null = null;
function keepRendered(): void {
  const state = renderedState;
  kept = null;
  renderedState = null;
  if (!state || state.id !== renderedReaderId || content.getAttribute("aria-busy") !== "false" || dataLabelOf(state.name)
    || content.querySelector("img[data-local-src], pre.reader-pending") || !docs.reader.documents.some(doc => doc.id === state.id)) return;
  kept = { ...state, nodes: [...content.childNodes] };
}
function reuseRendered(entry: RenderedState & { nodes: Node[] }, doc: { id: string; name: string; text: string }): boolean {
  if ( entry.id !== doc.id || entry.name !== doc.name || entry.text !== doc.text || entry.settings !== JSON.stringify(settings)) return false;
  content.setAttribute("aria-busy", "true"); // the same busy-then-ready signal as a render
  releaseImages(); // the document left may have held local images; this one has none
  content.replaceChildren(...entry.nodes);
  painted = { id: entry.id, text: entry.text };
  content.setAttribute("data-code-theme", settings.codeTheme);
  content.setAttribute("aria-busy", "false");
  performance.mark("mdv:reader-text");
  leftBlocks = null;
  renderedState = { id: entry.id, name: entry.name, text: entry.text, settings: entry.settings, warnings: entry.warnings };
  if (entry.warnings.length) report(entry.warnings.join(" ")); // as its render reported them
  buildOutline();
  const position = docs.reader.positions.get(doc.id)?.reader;
  const behavior = scroll.style.scrollBehavior;
  scroll.style.scrollBehavior = "auto";
  scroll.scrollTop = position?.scrollTop ?? 0;
  scroll.scrollLeft = position?.scrollLeft ?? 0;
  scroll.style.scrollBehavior = behavior;
  renderedReaderId = doc.id;
  syncDocuments();
  announcer.textContent = `Opened ${doc.name}`; // no render runs, so nothing else says the switch happened
  return true;
}

/** A cut-short readable view offers the next part and everything (budgets live in renderText). */
function moreBar(name: string): HTMLElement {
  const bar = document.createElement("p");
  bar.className = "reader-data-more";
  const button = (label: string, widen: (name: string) => void): HTMLButtonElement => {
    const control = document.createElement("button");
    control.type = "button";
    control.textContent = label;
    control.addEventListener("click", () => {
      widen(name);
      void render().then(() => content.querySelector<HTMLElement>(".reader-data-more button")?.focus({ preventScroll: true }));
    });
    return control;
  };
  bar.append("This view was cut short. ", button("Show more", showMoreOf), " ", button("Show all", showAllOf));
  return bar;
}

/** Keep the editor on the active document. A same-document, same-text call keeps caret and undo. */
function syncEditor(): void {
  if (!editor || !editing) return;
  const doc = docs.reader.active;
  if (!doc) { editing = false; syncDocuments(); return; }
  editor.setDocument({ id: doc.id, name: doc.name, text: doc.text });
}

/** Show or hide the Edit surface (Ctrl+E). With nothing open it starts a new note. */
async function setEditing(on: boolean): Promise<void> {
  if (app || changingMode) return;
  if (!on) {
    flushEdit();
    editing = false;
    syncDocuments();
    content.focus({ preventScroll: true });
    return;
  }
  if (!docs.reader.active) { await createDocument(); return; }
  if (!editor) {
    try {
      const { mountEditor, mountSplitter } = await import("./edit");
      if (!editSplitter) {
        const layout = editHost.parentElement!;
        const applyRatio = (ratio: number): void => { layout.style.setProperty("--edit-ratio", String(ratio)); };
        applyRatio(settings.splitRatio);
        editSplitter = mountSplitter(layout, {
          track: layout, initialRatio: settings.splitRatio, onPreview: applyRatio,
          onCommit: ratio => { applyRatio(ratio); settings.splitRatio = ratio; saveSettings({ ...loadSettings(), splitRatio: ratio }); },
        });
        const handle = layout.lastElementChild as HTMLElement;
        handle.hidden = !editing; // shown by syncDocuments while editing
        editHost.after(handle); // the handle sits between the source and the reader
      }
      editor ??= mountEditor(editHost, {
        onInput: editInput,
        codeTheme: settings.codeTheme,
        placeholder: "Start writing Markdown…",
        largeInsertBytes: SIZE_SOFT_BYTES,
        hardLimitBytes: SIZE_HARD_BYTES,
        confirmLargeInsert: async bytes => bytes <= SIZE_HARD_BYTES && window.confirm(
          `Inserting this would make the document about ${(bytes / 1_000_000).toFixed(1)} MB. Insert it anyway?`),
      });
    } catch (error) { report(`Could not open Edit: ${errorText(error)}`); return; }
  }
  // A control write in flight would adopt the host's text after typing began: let it land first.
  await writeback.settled();
  if (app || changingMode || !docs.reader.active) return;
  editing = true;
  syncDocuments();
  syncEditor();
  editor.focus();
}

/** Typing: the open text changes at once; the reader follows by patching changed blocks. */
function editInput(text: string): void {
  const doc = docs.reader.active;
  if (!doc || !editing || app || doc.text === text) return;
  doc.text = text;
  doc.dirty = true;
  ++generation;
  if (notice.textContent?.startsWith("This document is empty.")) report("");
  syncDocuments();
  clearTimeout(editTimer);
  // The reader then follows the caret, now that the edited block exists.
  editTimer = setTimeout(() => {
    editTimer = undefined;
    const painted = render([], true);
    const own = renderGeneration;
    // Not when another render took over: that one keeps its own position.
    void painted.then(() => { if (own === renderGeneration) followCaret(); });
  }, liveDelay(liveCost.get(doc.id) ?? 0));
}

/** Paint a pending edit now (before hiding Edit, saving or leaving for the workspace). */
function flushEdit(): void {
  if (editTimer === undefined) return;
  clearTimeout(editTimer);
  editTimer = undefined;
  void render([], true);
}

// On the host, once: the editor replaces its textarea when the document changes.
editHost.addEventListener("keyup", event => { if (event.target === editor?.input) followCaret(); });
editHost.addEventListener("click", event => { if (event.target === editor?.input) followCaret(); });

/** Scroll follows the caret (S2a's line map): bring the block holding the caret line into view. */
function followCaret(): void {
  if (!editor || !editing || (docs.reader.active && dataLabelOf(docs.reader.active.name))) return;
  const input = editor.input;
  const line = input.value.slice(0, input.selectionStart).split("\n").length;
  let target: Element | null = null;
  for (const block of content.querySelectorAll(":scope > [data-src]")) {
    const [start, end] = block.getAttribute("data-src")!.split("-").map(Number);
    if (line < start!) break;
    target = block;
    if (line <= end!) break;
  }
  target?.scrollIntoView({ block: "nearest" });
}

async function enterWorkspace(revealEditor = false): Promise<void> {
  // A pending save must finish before its document changes owner (FILE_LIFECYCLE).
  if (app || changingMode || nativeSaveBusy || !docs.reader.active) return;
  flushEdit();
  revealEditor ||= editing; // from Edit, the workspace opens on its source pane
  editor?.destroy();
  editor = null;
  editSplitter?.destroy(); // the workspace mounts its own divider with the same id
  editSplitter = null;
  editing = false;
  editHost.replaceChildren();
  rememberReaderPosition();
  themeAtEntry = settings.screenTheme;
  changingMode = true; ++generation; ++renderGeneration; ++modeEpoch;
  // Layout needs a visible workspace, but its controls must not accept input
  // until the initial render and source handoff have finished.
  appRoot.inert = true;
  syncDocuments();
  let focusWhenReady = false;
  try {
    await renderChain;
    const { startWorkspace } = await import("./workspace");
    shell.hidden = true;
    workspace.hidden = false;
    document.body.classList.add("desktop-editing");
    // App's canonical IDs must not collide with authored IDs in the reading DOM.
    content.replaceChildren();
    renderedReaderId = null;
    // The paginated pages show the same local images as the reader, through the same host read
    // and scope (localImages.ts); a document without a file (New) has no folder to read from.
    const images = new LocalImages((token, src) => native.readAsset(token, src));
    workspaceImages = images;
    const localImages = native.available ? (docId: string, root: ParentNode, stale: () => boolean): Promise<void> => {
      const token = docs.baselines.get(docId)?.binding?.token;
      // A pipeline still reading when the workspace closes must not make URLs after release.
      return token ? images.fill(root, token, () => stale() || workspaceImages !== images) : Promise.resolve();
    } : undefined;
    const mounted = startWorkspace(appRoot, () => { void open(); }, canRestoreDocument, () => createDocument(),
      native.available ? { save: () => { void saveDocument(false); }, saveAs: () => { void saveDocument(true); } } : undefined,
      localImages);
    app = mounted.app;
    docs.adoptReaderInto(app);
    if (revealEditor && app.settings.viewMode === "preview") app.updateSettings({ viewMode: "editor" });
    const offText = app.store.on("text", () => { generation += 1; followIfClean(); recoveryWriter?.touch(); });
    let activeId = app.store.activeId;
    const offChange = app.store.on("change", () => {
      if (!app) return;
      // A mode transition empties the store; those documents move, they do not close.
      docs.pruneBaselines(!changingMode);
      if (app.store.activeId !== activeId) { activeId = app.store.activeId; generation += 1; }
      syncDocuments();
    });
    const offExport = app.onExportStateChange(() => syncDocuments());
    const offTheme = app.onSettingsChange(next => syncNativeBackground(next.screenTheme));
    detachWorkspace = () => { mounted.detachShortcuts(); offText(); offChange(); offExport(); offTheme(); };
    // The App, selection and dirty baselines now own every transferred source.
    // Keep the old session intact until that handoff succeeds, then release it.
    docs.releaseReader();
    content.replaceChildren(); // Release the reader DOM while the PDF workspace owns the document.
    await app.flushRender();
    focusWhenReady = true;
  } catch (error) {
    const failure = `Could not open the editing workspace: ${errorText(error)}`;
    report(failure);
    if (!app) {
      workspaceImages?.release(); workspaceImages = null;
      workspace.hidden = true; shell.hidden = false; document.body.classList.remove("desktop-editing");
      void render([failure]);
    }
  } finally { appRoot.inert = false; finishMode(); }
  // An inert textarea cannot receive focus. Also finish queued imports before
  // announcing entry by focusing the current editor.
  if (focusWhenReady) app?.focusEditor();
}

async function returnToReader(): Promise<void> {
  if (!app || changingMode || app.exportState.busy || nativeSaveBusy) return;
  changingMode = true; ++generation; ++modeEpoch;
  appRoot.inert = true; // No edits or sample actions may race the ownership snapshot.
  syncDocuments();
  try {
    await app.flushRender();
    app.captureDocumentPosition();
    const next = docs.readerSnapshot(app);
    const previousDocs = [...app.store.openDocs];
    const previousActive = app.store.activeId;
    const previousOriginals = new Map(docs.baselines);
    try {
      for (const doc of previousDocs) app.store.remove(doc.id);
      await app.flushRender(); // Tear down Paged.js while its canvas still exists.
    } catch (error) {
      // Roll back with the same identities, including unknown/Undo-restored docs.
      // This snapshot is local to the transition and is released after success.
      const previousIds = new Set(previousDocs.map(doc => doc.id));
      app.store.openDocs = [...previousDocs, ...app.store.openDocs.filter(doc => !previousIds.has(doc.id))];
      for (const [id, original] of previousOriginals) docs.baselines.set(id, original);
      for (const [index, doc] of previousDocs.entries()) {
        const position = next.positions.get(next.documents[index]!.id);
        if (position) app.store.positions.set(doc.id, position);
      }
      if (previousActive) app.store.setActive(previousActive);
      app.restoreDocumentPosition();
      throw error;
    }
    detachWorkspace?.(); detachWorkspace = null;
    app.destroy(); app = null;
    workspaceImages?.release(); workspaceImages = null; // its pages are gone
    docs.returnToReader(next);
    appRoot.replaceChildren();
    workspace.hidden = true; shell.hidden = false;
    document.body.classList.remove("desktop-editing");
    Object.assign(settings, loadSettings());
    // A theme picked in the workspace is an explicit choice: stop following Windows. A Windows
    // change while the workspace was open is not (the stored theme is then still the entry one).
    if (settings.followSystemTheme && settings.screenTheme !== themeAtEntry) {
      settings.followSystemTheme = false;
      saveSettings({ ...loadSettings(), followSystemTheme: false });
    }
    applyTheme();
    report("");
    await render();
    content.focus({ preventScroll: true });
  } catch (error) { report(`Could not return to reading: ${errorText(error)}`); }
  finally { appRoot.inert = false; finishMode(); }
}

function finishMode(): void {
  changingMode = false;
  for (const { batch, request } of queuedBatches.splice(0)) commitBatch(batch, request);
  for (const token of [...pendingFollow]) { pendingFollow.delete(token); void followChange(token); }
  syncDocuments();
}

function closeDocument(): void {
  if (docs.reader.activeId) closeDocumentById(docs.reader.activeId);
  else if (pdfShown() && pdfs.activeId) closeDocumentById(pdfs.activeId);
}

function closeDocumentById(id: string): void {
  if (isPdfTab(id)) {
    if (changingMode) return;
    const tab = pdfs.tabs.find(candidate => candidate.id === id);
    if (tab?.dirty && !window.confirm(`Discard unsaved changes to ${tab.name}?`)) return;
    const wasShown = pdfShown() && pdfs.activeId === id;
    if (pdfView?.id === id) closePdfView(true);
    pdfSessions.get(id)?.dispose();
    pdfSessions.delete(id);
    const token = pdfs.tabs.find(tab => tab.id === id)?.token;
    if (token) void native.releasePdf(token).catch(() => undefined);
    pdfs.close(id);
    // The last PDF closed: the engine goes once nothing holds a document on it (weight).
    if (!pdfs.tabs.length) void pdfModule?.then(module => module.unloadEngine(), () => undefined);
    report("");
    if (!wasShown) { syncDocuments(); return; }
    if (!pdfs.active && docs.reader.documents.length) docs.reader.activeId = docs.reader.documents.at(-1)!.id;
    void render();
    return;
  }
  const doc = docs.reader.documents.find(candidate => candidate.id === id);
  if (!doc || changingMode) return;
  if (nativeSaveBusy) { report("Wait for the save to finish before closing this document."); return; }
  if (doc.binding?.disk === "missing" ? !window.confirm(lostFileText(doc.name))
    : doc.dirty && !window.confirm(`Discard unsaved edits to ${doc.name}?`)) return;
  ++generation;
  const wasActive = docs.reader.activeId === doc.id;
  docs.closeReaderDocument(doc.id);
  report("");
  if (wasActive) void render(); else syncDocuments();
  if (!docs.reader.documents.length && (document.activeElement === document.body || !document.activeElement)) newButtons[0]?.focus();
}

function activateDocument(id: string): void {
  if (isPdfTab(id)) {
    if (changingMode || shownId() === id) return;
  } else if (changingMode || docs.reader.activeId === id || !docs.reader.documents.some(doc => doc.id === id)) return;
  visit(id, shownId());
  showDocument(id);
}

function showDocument(id: string): void {
  if (isPdfTab(id)) { focusPdf(); pdfs.activeId = id; } else docs.reader.activeId = id;
  ++generation; report(""); void render();
}

/** Every open tab, in the order of the row. */
const openIds = (): string[] => [...docs.reader.documents, ...pdfs.tabs].map(doc => doc.id);
function stepDocument(delta: number): void {
  const open = openIds();
  if (app || changingMode || open.length < 2) return;
  const at = open.findIndex(id => id === shownId());
  activateDocument(open[(at + delta + open.length) % open.length]!);
  tabs.focusActive();
}

element("reader-open-empty").addEventListener("click", () => { void open(); });
for (const button of newButtons) button.addEventListener("click", () => { void createDocument(); });
for (const input of [fileInput, element<HTMLInputElement>("file-input")]) {
  input.addEventListener("change", () => {
    const files = Array.from(input.files ?? []);
    input.value = "";
    void readFiles(files);
  });
}
appRoot.addEventListener("click", event => {
  // Inert blocks physical input; shortcuts also dispatch programmatic clicks.
  if (changingMode) { event.preventDefault(); event.stopImmediatePropagation(); return; }
  const button = (event.target as Element | null)?.closest("button.doc-close");
  const doc = app?.store.active;
  if (!button || !doc) return;
  if (nativeSaveBusy) {
    report("Wait for the save to finish before closing this document.");
    event.preventDefault(); event.stopImmediatePropagation(); return;
  }
  const lost = docs.baselines.get(doc.id)?.binding?.disk === "missing";
  if ((lost || docs.workspaceDirty(doc)) && !window.confirm(lost ? lostFileText(doc.name) : `Discard unsaved edits to ${doc.name}?`)) {
    event.preventDefault(); event.stopImmediatePropagation();
  }
}, true);
editToggle.addEventListener("click", () => { void setEditing(!editing); });
returnButton.addEventListener("click", () => { void returnToReader(); });
function openSample(): void {
  ++generation;
  const errors = docs.reader.append([{ name: "Sample.md", text: SAMPLE_MARKDOWN }]);
  report(errors.join(" "));
  void render(errors);
}
element("reader-sample").addEventListener("click", openSample);
const openFolderEmpty = element<HTMLButtonElement>("reader-folder-empty");
openFolderEmpty.hidden = !native.available;
openFolderEmpty.addEventListener("click", () => {
  void native.library.addProject().then(async id => {
    if (!id) return;
    report(""); // a folder refused before this one
    expandedProjects.add(id); // the library lists its files
    window.dispatchEvent(new Event("mdviewer:library-changed"));
    await openPanel("library", true);
  }).catch((error: unknown) => { report(errorText(error)); });
});
function resizeText(delta: number): void {
  if (pdfShown()) { void pdfView?.view.then(view => view.zoomBy(delta), () => undefined); return; }
  textSize = clampReaderTextSize(textSize + delta);
  keepingPlace(() => content.style.setProperty("--reader-text-size", `${textSize}px`));
  saveSettings({ ...loadSettings(), readerTextSize: textSize });
}
window.addEventListener("dragover", event => {
  if (event.dataTransfer?.types.includes("Files")) event.preventDefault();
});
window.addEventListener("drop", event => {
  if (!event.dataTransfer?.types.includes("Files")) return;
  event.preventDefault();
  // A host that can bind dropped files (the browser host) opens them as their files.
  const bound = changingMode ? null : native.openDropped?.(event.dataTransfer.items);
  if (bound) { void openBound(bound); return; }
  void readFiles(Array.from(event.dataTransfer.files));
});

async function openBound(dropped: Promise<OpenBatch | { copies: File[]; opened?: OpenBatch }>): Promise<void> {
  const request = ++generation;
  report("");
  try {
    const batch = await dropped;
    if ("copies" in batch) {
      // Keep the bound portion's errors visible after the copies are read (readFiles reports its own).
      const openedErrors = batch.opened ? commitBatch(batch.opened, request) : [];
      if (batch.copies.length) await readFiles(batch.copies, openedErrors);
    } else commitBatch(batch, request);
  } catch (error) { report(`Could not open files: ${errorText(error)}`); }
}

const lostFileText = (name: string): string => `${name} is not where it was: moved, renamed or deleted. The text may be only here. Close it anyway?`;
const SAVE_AS_HINT = "Use Save As (Ctrl+Shift+S) to keep your text in another file.";
function conflictText(name: string, reason: Extract<SaveResult, { outcome: "conflict" }>["reason"]): string {
  const what = reason === "missing" ? "was moved or deleted"
    : reason === "locked" ? "is open in another program or read-only"
      : "changed on disk since MDviewer last read or saved it";
  return `${name} ${what}. Nothing was written and your text is still open. ${reason === "missing" ? "Use Save As (Ctrl+Shift+S) with another name or folder." : SAVE_AS_HINT}`;
}
const FAILURES: Record<string, string> = {
  busy: "Another save or file dialog is already open.",
  revoked: "is no longer linked to its file.",
  stale: "was saved from another view since. Try Save again.",
  unsupported: "is on a network drive, link or disk MDviewer cannot save over safely.",
  "write-failed": "could not be written. Check free space and access.",
  "too-large": "is larger than the 25 MB save limit.",
  "invalid-destination": "needs a .md or .markdown file name.",
  "revoked-after-write": "was saved, but it was closed while saving.",
  "permission-denied": "could not be written because the browser did not allow it.",
};

/** Owned Save / Save As (docs/design/FILE_LIFECYCLE.md); Save Copy stays the export path. */
async function saveDocument(as: boolean): Promise<void> {
  if (!native.available || changingMode || nativeSaveBusy) return;
  if (app?.exportState.busy) { report("Wait for the PDF export to finish, then save."); return; }
  const target: SaveTarget | null = docs.saveTarget();
  if (!target) return;
  if (!as && !target.binding) return saveDocument(true);
  // An outside change the user has not taken (Keep mine, or edits typed while a
  // reload was being read) must never be overwritten in place.
  if (!as && target.binding?.disk === "changed") { report(conflictText(target.name, "changed")); return; }
  // Nothing to write over: the text goes to a place the reader chooses.
  if (!as && target.binding?.disk === "missing") return saveDocument(true);
  if (!as && !target.dirty) { report(`${target.name} has no unsaved changes.`); return; }
  let acceptLf = false;
  if (target.binding?.eol === "mixed") {
    if (!window.confirm(`${target.name} mixes line ending styles. Saving writes every line ending as LF. Continue?`)) return;
    acceptLf = true;
  }
  const captured = target.text; // Later edits, tab switches or a slow dialog never change these bytes.
  nativeSaveBusy = true;
  docs.leaving = as ? target.binding?.token ?? null : null;
  syncDocuments();
  let result: SaveResult;
  try {
    result = as || !target.binding
      ? await native.saveDocumentAs(target.binding?.token ?? null, target.name, captured, acceptLf)
      : await native.saveDocument(target.binding.token, target.binding.generation, captured, acceptLf);
  } catch (error) {
    report(`Could not save ${target.name}: ${errorText(error)} Your text is still open.`);
    return;
  } finally {
    nativeSaveBusy = false;
    docs.leaving = null;
    syncDocuments();
  }
  switch (result.outcome) {
    case "saved": {
      // The view depends on the extension, not only the kind (a CSV and a TSV split differently).
      const viewBefore = dataDocumentKind(target.name) && target.name.split(".").pop()!.toLowerCase();
      const applied = docs.completeSave(target, captured, result);
      if (target.key && applied !== "stale") recoveryWriter?.savedText(target.key, captured);
      syncDocuments();
      // Its local images now resolve in the new folder: the workspace pages (and any export
      // of them) must not keep the old folder's images.
      if (app && target.owner === "workspace" && applied !== "stale"
        && docs.baselines.get(target.id)?.binding?.dir !== target.binding?.dir) app.invalidateRender();
      const viewAfter = dataDocumentKind(result.name) && result.name.split(".").pop()!.toLowerCase();
      if (!app && viewAfter !== viewBefore && docs.reader.active?.name === result.name) void render();
      if (applied === "saved") report(`Saved ${result.name}.`);
      else if (applied === "saved-newer-edits") report(`Saved ${result.name}; newer edits remain unsaved.`);
      return;
    }
    case "canceled": report("Save canceled. Your document is still open."); return;
    case "conflict": report(conflictText(target.name, result.reason)); return;
    case "mixed-line-endings": report(`${target.name} mixes line ending styles; save again to convert them to LF.`); return;
    case "failed": {
      const detail = FAILURES[result.code] ?? "could not be saved.";
      report(`${target.name} ${detail} ${result.code === "busy" ? "" : "Your text is still open. " + SAVE_AS_HINT}`.trim());
      return;
    }
  }
}

function saveCopy(): void {
  const target = docs.saveTarget();
  // A copy shares the one native save dialog with a running PDF export: wait for it.
  if (!target || changingMode || nativeSaveBusy || app?.exportState.busy) return;
  void saveMarkdown(target.name, target.text).then(
    () => report(`Saved a copy of ${target.name}. The open document is unchanged.`),
    error => { if (!(error instanceof SaveCanceled)) report(`Could not save a copy: ${errorText(error)}`); },
  );
}

/** Handle one changed file reported by the host watcher. */
async function followChange(token: string): Promise<void> {
  if (changingMode) { pendingFollow.add(token); return; }
  const target = docs.byToken(token);
  if (!target) return;
  const epoch = modeEpoch;
  const sent = target.binding?.generation ?? 0;
  let result: ReadResult;
  try { result = await native.readDocument(token, !target.dirty, sent, true); }
  catch { return; } // A failed re-read changes nothing; the next notification retries.
  if (changingMode) { pendingFollow.add(token); return; }
  // A write-back of ours may still be in flight: its watcher echo can return the written text with
  // the new generation before the patch reply reaches us. Let the write adopt its text and patch the
  // reader first; the generation check below then asks the host again instead of full-rendering (#345).
  await writeback.settled();
  if (changingMode) { pendingFollow.add(token); return; }
  const current = docs.byToken(token);
  if (!current) return;
  // The owner changed (#257) or a Save or Reload moved the binding (#248) while this read ran, so
  // its answer describes an older state. Ask again: the host gives adopted text to a webview behind it.
  if (epoch !== modeEpoch || (current.binding?.generation ?? 0) !== sent) { void followChange(token); return; }
  if (current.id !== target.id) return;
  if (result.outcome === "unchanged") {
    refollowed.delete(token);
    if (current.binding?.disk !== "synced") { docs.markDisk(token, "synced"); syncDocuments(); }
    return;
  }
  if (result.outcome === "missing") {
    docs.markDisk(token, "missing");
    report(`${current.name} was moved or deleted. Your text is still open. ${SAVE_AS_HINT}`);
    syncDocuments();
    return;
  }
  if (result.outcome === "appended") {
    if (current.dirty) {
      // Typed meanwhile: keep the edits and mark the conflict, as for a full change.
      dismissedConflicts.delete(token);
      refollowed.delete(token);
      docs.markDisk(token, "changed");
      syncDocuments();
      return;
    }
    if (!docs.applyAppend(current, result)) return;
    refollowed.delete(token);
    if (current.owner === "reader") {
      const doc = docs.reader.documents.find(open => open.id === current.id);
      if (doc) writeback.checkOverwritten(doc);
    }
    if (current.owner === "reader" && docs.reader.activeId === current.id) void render();
    syncDocuments();
    return;
  }
  if (result.outcome !== "changed") return;
  if (result.text === null || current.dirty) {
    // Dirty: keep the edits and the old read, so Save conflicts instead of overwriting.
    dismissedConflicts.delete(token);
    refollowed.delete(token);
    docs.markDisk(token, "changed");
    syncDocuments();
    return;
  }
  // Our own write echoing back (the reply to a write can arrive after its watcher event): the text
  // is what is shown already, so only the binding moves; a full re-render would reset the view (#345).
  const same = result.text === current.text;
  if (!docs.applyReload(current, { ...result, text: result.text })) return;
  if (same) { refollowed.delete(token); syncDocuments(); return; }
  refollowed.delete(token);
  if (current.owner === "reader") {
    const doc = docs.reader.documents.find(open => open.id === current.id);
    if (doc) writeback.checkOverwritten(doc);
  }
  if (current.owner === "reader" && docs.reader.activeId === current.id) void render();
  syncDocuments();
}

/**
 * An explicit Reload reads the pictures of a document again too: a chart can change while the text that
 * shows it does not. `note` names, for the notice, those that could not be read.
 */
async function reloadImages(doc: SaveTarget, token: string): Promise<{ changed: boolean; note: string }> {
  const images = doc.owner === "workspace" ? workspaceImages : renderedReaderId === doc.id ? readerImages : null;
  const { changed, unread } = await images?.reload(token) ?? { changed: false, unread: [] };
  if (changed && doc.owner === "workspace") {
    if (workspaceImages === images && !changingMode) app?.invalidateRender(); // the pages measure them
  } else if (changed && renderedReaderId === doc.id) {
    void loadLocalImages(content, token, renderGeneration).then(() => { readerImages.dropReplaced(); });
  }
  const names = unread.slice(0, 3).map(imageName).join(", ") + (unread.length > 3 ? ` and ${unread.length - 3} more` : "");
  return { changed, note: names && ` Could not read ${names} again; the page keeps what it showed.` };
}

// Tokens with an explicit Reload in flight: a second click waits for the first.
const reloading = new Set<string>();
async function reloadFromDisk(): Promise<void> {
  const target = docs.saveTarget();
  if (!target?.binding || changingMode || nativeSaveBusy || reloading.has(target.binding.token)) return;
  const token = target.binding.token;
  const epoch = modeEpoch;
  reloading.add(token);
  let result: ReadResult | null;
  // An explicit Reload always asks for the whole file, never an incremental tail.
  try { result = await native.readDocument(token, true, target.binding.generation, false).catch(() => null); }
  finally { reloading.delete(token); }
  if (changingMode || epoch !== modeEpoch) {
    // The owner changed while this read ran: the watcher path follows it under the new owner.
    if (changingMode) pendingFollow.add(token); else void followChange(token);
    report(`Reloading ${target.name} was interrupted by the mode change. Choose Reload again if it still differs.`);
    return;
  }
  // The same document, found by its binding: switching tabs meanwhile must not drop the reload.
  const now = docs.byToken(token);
  if (!now || now.id !== target.id) { syncDocuments(); return; }
  if (result?.outcome === "changed" && result.text !== null && now.text !== target.text) {
    // Typed after the click (#255): never replace those keystrokes. The host keeps the new read, so
    // another Reload still offers the file's text.
    report(`You edited ${target.name} while it reloaded. Your edits are kept; choose Reload again to replace them.`);
  } else if (result?.outcome === "changed" && result.text !== null && docs.applyReload(now, { ...result, text: result.text })) {
    refollowed.delete(token);
    if (now.owner === "reader" && docs.reader.activeId === now.id) void render(); // a full render reads the pictures again
    const done = `Reloaded ${target.name} from disk.`;
    report(done);
    const before = noticeGeneration;
    if (now.owner === "workspace") void reloadImages(now, token).then(({ note }) => { if (note && before === noticeGeneration) report(done + note); });
  } else if (result?.outcome === "appended" && !now.dirty && docs.applyAppend(now, result)) {
    refollowed.delete(token);
    if (now.owner === "reader" && docs.reader.activeId === now.id) void render();
    report(`Reloaded ${target.name} from disk.`);
  } else if (result?.outcome === "unchanged") {
    docs.markDisk(token, "synced");
    syncDocuments();
    const before = noticeGeneration;
    const { changed, note } = await reloadImages(now, token);
    // Reading them takes a moment: a newer notice stays.
    if (before === noticeGeneration) report((changed ? `Reloaded the pictures in ${target.name} from disk.` : `${target.name} already matches the file on disk.`) + note);
  } else if (result?.outcome === "missing") {
    docs.markDisk(token, "missing");
    report(`${target.name} was moved or deleted. Your text is still open. ${SAVE_AS_HINT}`);
  } else if (!result || result.outcome === "failed" || result.outcome === "appended") {
    report(`Could not reload ${target.name} from disk. Try again.`);
  }
  syncDocuments();
}

for (const { bar } of conflictBars) {
  bar.addEventListener("click", event => {
    const action = (event.target as Element | null)?.closest<HTMLButtonElement>("button[data-conflict-action]")?.dataset.conflictAction;
    const token = docs.saveTarget()?.binding?.token;
    if (!action || !token) return;
    if (action === "reload") void reloadFromDisk();
    if (action === "keep") { dismissedConflicts.add(token); syncDocuments(); }
    if (action === "save-as") void saveDocument(true);
  });
}

// Reading-mode actions; the workspace keeps its own shortcuts while mounted.
const reading = (): boolean => !changingMode;
registerCommand({ id: "document.new", title: "New document", keys: ["Mod+N"], enabled: reading, run: () => createDocument() });
// Templates (A4) need the host's read-only template read; until it exists the entry stays hidden.
const readTemplate = (native.library as { readTemplate?: (id: string) => Promise<{ name: string; text: string }> } | undefined)?.readTemplate;
if (native.available && readTemplate) {
  registerCommand({ id: "document.newFromTemplate", title: "New from template…", enabled: () => !app && !changingMode && !nativeSaveBusy,
    run: async () => {
      let shell: typeof import("./shell/templates");
      try { shell = await import("./shell/templates"); } catch (error) { report(`Could not open templates: ${errorText(error)}`); return; }
      const result = await shell.chooseTemplate({
        list: async () => {
          const entries: Array<{ id: string; name: string; project: string }> = [];
          let incomplete = false;
          for (const project of (await native.library.list()).projects) {
            try {
              const scan = await native.library.scan(project.id);
              incomplete ||= scan.truncated;
              for (const file of scan.files) {
                if (shell.isTemplatePath(file.relative)) entries.push({ id: file.id, name: file.name, project: project.name });
              }
            } catch { incomplete = true; } // an unreadable project: the picker says some may be missing
          }
          return { entries, incomplete };
        },
        read: id => readTemplate(id),
      });
      if (result) await createDocument(result.text);
    } });
}
registerCommand({ id: "document.open", title: "Open files…", keys: ["Mod+O"], enabled: reading, run: open });
registerCommand({ id: "document.close", title: "Close document", keys: ["Mod+W"], enabled: reading, run: closeDocument });
registerCommand({ id: "edit.toggle", title: "Edit the source beside the document", keys: ["Mod+E"], enabled: () => !app && !changingMode && !pdfShown(),
  run: () => setEditing(!editing) });
registerCommand({ id: "workspace.enter", title: "Export PDF…", keys: ["Mod+Shift+E"], enabled: () => !app && !changingMode && !nativeSaveBusy && !!docs.reader.active, run: () => enterWorkspace() });
registerCommand({ id: "workspace.return", title: "Return to reading", enabled: () => !!app && !changingMode, run: returnToReader });
registerCommand({ id: "document.sample", title: "Open sample document", enabled: () => !app && !changingMode, run: openSample });
registerCommand({ id: "view.textSmaller", title: "Smaller text", keys: ["Mod+-"], enabled: () => !app, run: () => resizeText(-1) });
registerCommand({ id: "navigate.back", title: "Back", keys: ["Alt+ArrowLeft"], enabled: () => canTravel("back"), run: () => travel("back") });
registerCommand({ id: "navigate.forward", title: "Forward", keys: ["Alt+ArrowRight"], enabled: () => canTravel("forward"), run: () => travel("forward") });
registerCommand({ id: "view.textLarger", title: "Larger text", keys: ["Mod+="], enabled: () => !app, run: () => resizeText(1) });
const modalOpen = (): boolean => !!document.querySelector("dialog[open]");
// Under the open palette, Ctrl+P and Ctrl+S do nothing rather than reach the webview's own print or save.
window.addEventListener("keydown", event => {
  if (modalOpen() && (event.ctrlKey !== event.metaKey) && !event.altKey && ["p", "s"].includes(shortcutKey(event))) event.preventDefault();
}, true);
installShortcuts(window, command => !app && !modalOpen() && !command.id.startsWith("document.save"));
// In the workspace Ctrl+P is the paginated print as well, never the webview's own print.
installShortcuts(window, command => !!app && command.id === "export.pdf");
// Save works in every mode and must claim Ctrl+S before the workspace's own
// Save Markdown (copy) shortcut, so it listens in the capture phase.
const saving = (): boolean => native.available && !changingMode && !nativeSaveBusy && !app?.exportState.busy;
// The menu offers Save only when there is something to save; Ctrl+S still explains why not.
const somethingToSave = (): boolean => { const target = docs.saveTarget(); return !!target && (target.dirty || !target.binding || target.binding.disk === "missing"); };
registerCommand({ id: "document.save", title: "Save", keys: native.available ? ["Mod+S"] : [], enabled: saving, run: () => saveDocument(false) });
registerCommand({ id: "document.saveAs", title: "Save As…", keys: ["Mod+Shift+S"], enabled: saving, run: () => saveDocument(true) });
registerCommand({ id: "document.saveCopy", title: "Save a copy…", keys: native.available ? [] : ["Mod+S"], enabled: () => !changingMode && !nativeSaveBusy && !app?.exportState.busy, run: saveCopy });
installShortcuts(window, command => native.available && !modalOpen() && command.id.startsWith("document.save"), { capture: true });
// Without the host (web build), Ctrl+S in the reader or Edit downloads the Markdown, as the workspace does.
installShortcuts(window, command => !native.available && !app && !modalOpen() && command.id === "document.saveCopy");

// ---- Shell (S3): tabs, More menu, panel, palette, print. -------------------------------
registerCommand({ id: "document.next", title: "Next document", keys: ["Alt+Shift+N"], enabled: () => !app && openIds().length > 1, run: () => stepDocument(1) });
registerCommand({ id: "document.previous", title: "Previous document", keys: ["Alt+Shift+P"], enabled: () => !app && openIds().length > 1, run: () => stepDocument(-1) });
registerCommand({ id: "document.choose", title: "Go to the document tabs", keys: ["Alt+Shift+D"], enabled: () => !app && !!shownId(), run: () => tabs.focusActive() });

// The left panel and the palette load on first use, after the first document has painted.
let panelHost: { show(id: string): void } | null = null;
let panelLoading: Promise<void> | null = null;
const narrow = (): boolean => !!window.matchMedia?.("(max-width: 860px)").matches;
async function openPanel(id?: string, focus = false): Promise<void> {
  panel.hidden = false;
  panelToggle.setAttribute("aria-expanded", "true");
  document.body.classList.add("shell-panel-open");
  panelLoading ??= import("./shell/panel").then(module => {
    // The outline shows before the tabs do, and moving it under them drops the focus: a bookmark
    // or heading reached by then keeps it, or the next Enter would land on the tab.
    const chosen = panel.contains(document.activeElement) ? document.activeElement as HTMLElement : null;
    panelHost = module.mountPanelHost(panel, id ?? null);
    chosen?.focus({ preventScroll: true }); // does nothing where another tab shows
  });
  try { await panelLoading; }
  catch (error) { panelLoading = null; closePanel(); report(`Could not open the panel: ${errorText(error)}`); return; }
  if (id) panelHost?.show(id);
  if (focus || (narrow() && !panel.contains(document.activeElement))) panel.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus();
}
function closePanel(): void {
  if (panel.hidden) return;
  const hadFocus = panel.contains(document.activeElement);
  panel.hidden = true;
  panelToggle.setAttribute("aria-expanded", "false");
  document.body.classList.remove("shell-panel-open");
  if (hadFocus) panelToggle.focus();
}
// Closing the panel hands it the focus: Enter still held down on a bookmark must not open it again.
panelToggle.addEventListener("keydown", event => { if (event.repeat && event.key === "Enter") event.preventDefault(); });
panelToggle.addEventListener("click", () => { if (panel.hidden) void openPanel(); else closePanel(); });
// Below 860 px the panel is a drawer over the document: it must never hide what has focus,
// so it closes when focus leaves it, after following a link in it, and on Escape.
panel.addEventListener("focusout", event => {
  const next = event.relatedTarget as Node | null;
  if (narrow() && next && !panel.contains(next) && next !== panelToggle) closePanel();
});
panel.addEventListener("click", event => {
  if (narrow() && (event.target as Element | null)?.closest("#reader-outline :is(a, .pdf-outline-entry), .shell-library-open")) closePanel();
});
window.addEventListener("keydown", event => {
  if (event.key === "Escape" && !event.defaultPrevented && narrow() && !panel.hidden && !modalOpen()) { event.preventDefault(); closePanel(); }
});
if (native.available) {
  registerPanel({ id: "library", title: "Library", mount: host => {
    let teardown: (() => void) | null = null;
    void import("./shell/library-panel").then(module => { teardown = module.mountLibrary(host); },
      error => { host.textContent = `The library could not load: ${errorText(error)}`; });
    return () => teardown?.();
  } });
}
const documentSearch = native.available ? native.search : undefined;
if (documentSearch) {
  registerPanel({ id: "documents", title: "Documents", mount: host => {
    let teardown: (() => void) | null = null;
    void import("./shell/documents-panel").then(module => { teardown = module.mountDocuments(host, documentSearch); },
      error => { host.textContent = `The document list could not load: ${errorText(error)}`; });
    return () => teardown?.();
  } });
  registerCommand({ id: "view.documents", title: "Search all documents", keys: ["Mod+Shift+F"], enabled: () => !app, run: async () => {
    await openPanel("documents");
    try { (await import("./shell/documents-panel")).focusDocuments(); } catch { /* The panel itself says why. */ }
  } });
}
registerPanel({ id: "outline", title: "Outline", mount: host => { host.append(outline); return () => panel.append(outline); } });
registerCommand({ id: "view.panel", title: "Show or hide the library and outline", keys: ["Mod+B"], enabled: () => !app,
  run: () => { if (panel.hidden) void openPanel(undefined, true); else closePanel(); } });
registerCommand({ id: "view.outline", title: "Show the outline", enabled: () => !app, run: () => openPanel("outline", true) });
if (native.available) registerCommand({ id: "view.library", title: "Show the library", enabled: () => !app, run: () => openPanel("library", true) });

let paletteSelection: [number, number] | null = null;
registerCommand({ id: "palette.open", title: "All commands and files…", keys: ["Mod+K"], enabled: () => !app && !changingMode,
  run: async () => {
    paletteSelection = selectionRange(content, window.getSelection());
    let openPalette: typeof import("./shell/palette").openPalette;
    try { ({ openPalette } = await import("./shell/palette")); }
    catch (error) { report(`Could not open the command palette: ${errorText(error)}`); return; }
    const { docs: open, active } = docs.list();
    const labels = documentLabels(open);
    await openPalette({
      documents: () => open.map(doc => ({ id: doc.id, label: labels.get(doc.id)!, active: doc.id === active?.id,
        detail: docs.reader.documents.find(item => item.id === doc.id)?.binding?.dir || "In memory" })),
      recent: async () => native.available
        ? (await native.library.list()).recent.slice(0, 20).map(entry => ({ id: entry.id, label: entry.name, detail: entry.dir }))
        : [],
      // The outline's entries: headings, or a PDF's bookmarks. Choosing one is following it.
      sections: () => [...outline.querySelectorAll<HTMLElement>("a, .pdf-outline-entry:not(:disabled)")]
        .map(entry => ({ label: entry.textContent ?? "", run: () => entry.click() })),
      activate: activateDocument,
      openRecent: id => { void openFromLibrary(id); },
    });
  } });

/** Ctrl+P: the paginated print/PDF path. The webview's own print of the reading view must never run. */
async function printOrExport(): Promise<void> {
  if (changingMode || nativeSaveBusy) return;
  if (pdfShown()) {
    // The page on screen holds only the drawn part of the file, so a print of it would lose pages.
    report("MDviewer cannot print a PDF. Choose Save a copy… and print that file from your browser or PDF app.");
    return;
  }
  if (!app) {
    if (!docs.reader.active) return;
    await enterWorkspace();
  }
  await app?.exportPrint();
}
registerCommand({ id: "export.pdf", title: "Print…", keys: ["Mod+P"],
  enabled: () => !changingMode && !nativeSaveBusy && !!(app ? app.store.active : shownId()), run: printOrExport });
for (const [choice, title] of [["light", "Light theme"], ["dark", "Dark theme"], ["sepia", "Sepia theme"], ["system", inBrowser ? "Follow the system theme" : "Follow Windows theme"]] as const) {
  registerCommand({ id: `view.theme.${choice}`, title, run: () => setTheme(choice) });
}
const themeChecked = (choice: string) => (): boolean =>
  choice === "system" ? settings.followSystemTheme : !settings.followSystemTheme && settings.screenTheme === choice;

let pinnedOnTop = false;
// A browser page has no window of its own to keep on top.
if (native.available && !inBrowser) {
  registerCommand({ id: "view.pinOnTop", title: "Keep on top of other windows", run: async () => {
    try {
      const { getCurrentWindow } = await import("@tauri-apps/api/window");
      await getCurrentWindow().setAlwaysOnTop(!pinnedOnTop);
      pinnedOnTop = !pinnedOnTop;
      report(pinnedOnTop ? "MDviewer stays on top of other windows." : "MDviewer no longer stays on top.");
    } catch (error) { report(`Could not change pin on top: ${errorText(error)}`); }
  } });
}

/** Copy text from a command and say what was copied. */
function copyToClipboard(text: string, done: string): void {
  void navigator.clipboard.writeText(text).then(() => report(done), error => report(`Could not copy: ${errorText(error)}`));
}
const bound = () => docs.saveTarget()?.binding;
registerCommand({ id: "document.copyPath", title: "Copy file path", enabled: () => !!bound(), run: () => {
  const binding = bound();
  if (binding) copyToClipboard(binding.path, "Copied the file path.");
} });
registerCommand({ id: "document.copyReference", title: "Copy reference (path and selected lines)", enabled: () => !app && !!docs.reader.active,
  run: async () => {
    const doc = docs.reader.active;
    if (!doc) return;
    let where = doc.binding?.path ?? doc.name;
    if (doc.binding && native.available) {
      // Inside a pinned project the reference is relative to the project root.
      const projects = await native.library.list().then(view => view.projects, () => []);
      const lower = where.toLowerCase();
      const root = projects.map(project => project.path).filter(path => lower.startsWith(`${path.toLowerCase()}\\`) || lower.startsWith(`${path.toLowerCase()}/`))
        .sort((a, b) => b.length - a.length)[0];
      if (root) where = where.slice(root.length + 1).replace(/\\/g, "/");
    }
    // Run from the palette, the reader selection is the one captured when it opened.
    const range = selectionRange(content, window.getSelection()) ?? paletteSelection;
    paletteSelection = null;
    const dataRef = dataReference(doc, content); // a data document names a value path, not a readable-view line
    if (dataRef !== null) { copyToClipboard(where + dataRef, "Copied a reference to the document."); return; }
    copyToClipboard(range ? `${where}:${range[0] === range[1] ? range[0] : `${range[0]}-${range[1]}`}` : where, "Copied a reference to the document.");
  } });
// Readable data (D5): copy what the reader's selection sits on, or save the readable view itself.
const DATA_COPY: [DataCopyKind, string][] = [
  ["value", "Copy value"], ["jsonPath", "Copy path (JSONPath)"], ["jq", "Copy path (jq)"], ["subtree", "Copy subtree as JSON"],
];
const hasData = (): boolean => !app && !changingMode && hasValues(docs.reader.active && dataViewOf(docs.reader.active));
for (const [kind, title] of DATA_COPY) {
  registerCommand({ id: `data.copy.${kind}`, title, enabled: hasData, run: () => {
    const doc = docs.reader.active;
    const copied = doc && dataCopy(kind, doc, content);
    if (!copied) return;
    if ("text" in copied) copyToClipboard(copied.text, copied.done);
    else report(copied.problem);
  } });
}
const savingReadable = (): boolean => { const target = docs.saveTarget(); return !!target && !!readableCopy(target); };
registerCommand({ id: "document.saveReadable", title: "Save readable view as Markdown…", enabled: () => !changingMode && !nativeSaveBusy && !app?.exportState.busy && savingReadable(),
  run: () => {
    const target = docs.saveTarget();
    const copy = target && !changingMode && !nativeSaveBusy && !app?.exportState.busy ? readableCopy(target) : null;
    if (!copy) return;
    void Promise.resolve(downloadMarkdown(copy.name, copy.text)).then(
      () => report(`Saved the readable view of ${target!.name} as ${copy.name}. The open document is unchanged.`),
      error => { if (!(error instanceof SaveCanceled)) report(`Could not save the readable view: ${errorText(error)}`); },
    );
  } });
registerCommand({ id: "document.reload", title: "Reload from disk", enabled: () => !!bound() && !changingMode && !nativeSaveBusy, run: reloadFromDisk });

const moreMenu: MenuEntry[] = [
  { command: "document.new", id: "reader-new" },
  { command: "document.newFromTemplate" },
  { command: "document.open", id: "reader-open" },
  "separator",
  { command: "document.save", disabled: () => !somethingToSave() },
  { command: "document.saveAs", id: "reader-save-as" },
  { command: "document.saveCopy", id: "reader-save-copy" },
  { command: "document.saveReadable", id: "reader-save-readable", hidden: () => !savingReadable() },
  ...DATA_COPY.map(([kind]): MenuEntry => ({ command: `data.copy.${kind}`, id: `reader-copy-${kind}`, hidden: () => !hasData() })),
  { command: "workspace.enter", id: "reader-workspace" },
  { command: "export.pdf", disabled: () => pdfShown() }, // Ctrl+P says why
  "separator",
  { command: "view.theme.light", role: "menuitemradio", checked: themeChecked("light") },
  { command: "view.theme.dark", role: "menuitemradio", checked: themeChecked("dark") },
  { command: "view.theme.sepia", role: "menuitemradio", checked: themeChecked("sepia") },
  { command: "view.theme.system", role: "menuitemradio", checked: themeChecked("system") },
  "separator",
  { command: "view.textSmaller" },
  { command: "view.textLarger" },
  { command: "view.pinOnTop", role: "menuitemcheckbox", checked: () => pinnedOnTop },
  { command: "recovery.toggle", id: "reader-recovery", role: "menuitemcheckbox", checked: () => !!recoveryWriter?.enabled, hidden: () => !recoveryWriter || (webRecovery && recoveryWriter.current.kind !== "off") },
  { command: "recovery.turnOff", id: "reader-recovery-off", hidden: () => !webRecovery || recoveryWriter?.current.kind === "off" },
  "separator",
  { command: "palette.open" },
  { command: "document.close", id: "reader-close" },
];
mountMenu(element<HTMLButtonElement>("shell-more"), element("shell-more-menu"), moreMenu);
document.addEventListener("click", event => {
  const anchor = (event.target as Element | null)?.closest<HTMLAnchorElement>("a[href], a[data-local-href]");
  // The notes at the foot of a printed page stand outside its .doc.
  if (!anchor || !anchor.closest(".doc, #paged-output, #reader-outline")) return;
  // The pages keep a link to a file under this name (`settleLinks`), or it would print as an app address.
  const href = anchor.getAttribute("href") ?? anchor.dataset.localHref ?? "";
  if (href.startsWith("#")) {
    if (!app && !event.defaultPrevented && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey && !leaveBySection(anchor, href.slice(1))) event.preventDefault();
    return; // the browser goes there
  }
  event.preventDefault();
  if (isRelativeReference(href)) { void followRelativeLink(href); return; }
  openWebLink(href);
});

/** The one path for web links, from Markdown documents and from PDFs. */
function openWebLink(href: string): void {
  let url: URL | null = null;
  try { url = new URL(href); } catch { /* No web address: the message says what it is. */ }
  if (!url || !["https:", "http:"].includes(url.protocol) || url.username || url.password) { report(closedLink(href.trim(), url)); return; }
  try {
    if (native.available) void native.external(url.href).catch(error => report(errorText(error)));
    else window.open(url.href, "_blank", "noopener,noreferrer");
  } catch (error) { report(errorText(error)); }
}

/** Why a link did not open, and what the reader can do instead. */
function closedLink(href: string, url: URL | null): string {
  if (/^[\\/]/.test(href)) {
    return "This link starts with a slash, so it points to the top of a website or drive, and MDviewer cannot tell which. Use Open files… to open the file yourself.";
  }
  if (url?.protocol === "mailto:") {
    return `This is an email link, and MDviewer does not open those. Write to ${url.pathname || "the address"} from your mail app.`;
  }
  if (url && /^(?:file|[a-z]):$/.test(url.protocol)) {
    return "This link points to a file by its full address, and MDviewer opens only web links and links relative to the document. Use Open files… to open the file yourself.";
  }
  if (url?.username || url?.password) {
    return "This web link has a user name or password in it, so MDviewer did not open it. Copy the address without them into your browser.";
  }
  return url ? `MDviewer opens only web links (http and https), and this is a “${url.protocol}” link. It was not opened.`
    : "The web address in this link is not valid, so it was not opened. Check it in the document's source.";
}

/** A reference with no scheme and no root: resolved natively against the document's folder. */
function isRelativeReference(reference: string): boolean {
  return !/^[a-z][a-z0-9+.-]*:|^[\\/]/i.test(reference.trim());
}

// Back/forward through documents reached by links (Alt+Left / Alt+Right). Each step keeps the place it
// was left at: a link to a section can move a document that an earlier step still has to return to.
// Inside a PDF the jumps made there come first (src/pdf/view.ts keeps them with the open document).
// A link to another section of the same document is a step too: `place` is where it was followed, `link` gets the focus back.
interface Visit { id: string; reader?: { scrollTop: number; scrollLeft: number } | undefined; place?: Place; link?: HTMLElement }
const backStack: Visit[] = [];
const forwardStack: Visit[] = [];
function leftAt(id: string): Visit {
  if (isPdfTab(id)) return { id }; // it keeps its own place; the text document behind it is not on screen
  rememberReaderPosition();
  return { id, reader: docs.reader.positions.get(id)?.reader };
}
/** A new step or jump, wherever it is made, leaves nothing to go forward to: not in a PDF left by Back either. */
function endForward(): void {
  forwardStack.length = 0;
  for (const { jumps } of pdfSessions.values()) jumps.forward.length = 0;
}
function visit(id: string, from: string | null): void {
  if (from && from !== id) leave(leftAt(from));
}
function leave(from: Visit): void {
  backStack.push(from);
  endForward();
  if (backStack.length > 100) backStack.shift();
}
/** Where the document stands, for a step inside it. */
function placeAt(id: string): Visit {
  const place = placeIn(scroll, content);
  return { id, place, reader: { scrollTop: place.top, scrollLeft: place.left } };
}
/** A link, an outline entry or the palette goes to a section of the document on screen. False when it names none. */
function leaveBySection(link: HTMLElement, fragment: string): boolean {
  const id = shownId();
  if (!id || isPdfTab(id)) return true;
  const target = sectionNamed(fragment);
  if (!target) return false;
  // The palette follows an outline entry for the reader, who never had the focus there.
  const theirs = !outline.contains(link) || outline.contains(document.activeElement);
  leave({ ...placeAt(id), ...(theirs ? { link } : {}) });
  freshAddress(fragment);
  if (target === content) scroll.scrollTo({ top: 0 }); // `#top`: the browser scrolls only the window for it
  outlineCursor.aim(target);
  return true;
}
/** Following a link to the address already shown would replace its entry, number and all: so that entry gives the address up. */
function freshAddress(fragment: string): void {
  if (decodedFragment(location.hash.slice(1)) === decodedFragment(fragment)) history.replaceState(history.state, "", location.pathname + location.search);
}
type Direction = "back" | "forward";
const pdfJumps = (direction: Direction): number => (pdfShown() && pdfSessions.get(pdfs.activeId!)?.jumps[direction].length) || 0;
const canTravel = (direction: Direction): boolean =>
  !app && (pdfJumps(direction) > 0 || (direction === "back" ? backStack : forwardStack).length > 0);
async function travel(direction: Direction): Promise<void> {
  if (pdfJumps(direction) && await pdfView?.view.then(view => view.go(direction), () => false)) return;
  if (direction === "back") step(backStack, forwardStack); else step(forwardStack, backStack);
}
function step(stack: Visit[], other: Visit[]): void {
  if (app || changingMode) return;
  const open = new Set(openIds());
  while (stack.length) {
    const { id, reader, place, link } = stack.pop()!;
    const shown = shownId();
    if (!open.has(id) || (id === shown && !place)) continue;
    if (id === shown && renderedReaderId !== id) { // not on the page yet: it will open at this step's place
      const { scrollTop, scrollLeft } = docs.reader.positions.get(id)?.reader ?? { scrollTop: 0, scrollLeft: 0 };
      other.push({ id, reader: { scrollTop, scrollLeft }, place: { block: null, part: 0, gap: 0, top: scrollTop, left: scrollLeft }, ...(link ? { link } : {}) });
      if (reader) docs.reader.positions.set(id, { reader });
      return;
    }
    if (id === shown) {
      other.push({ ...placeAt(id), ...(link ? { link } : {}) });
      outlineCursor.aim(null);
      showPlace(scroll, place!);
      if (stack === backStack && link?.isConnected) link.focus({ preventScroll: true }); // reading goes on where it was left
      return;
    }
    if (shown) other.push(leftAt(shown));
    if (reader) docs.reader.positions.set(id, { reader });
    showDocument(id);
    // Shown again from behind a PDF, the document first noted where it stood; its text paints after this.
    if (reader) docs.reader.positions.set(id, { reader });
    return;
  }
}

// The browser's own Back (a phone's gesture, a mouse button) only takes the section off the address: it does not
// scroll the reader. Each entry carries its number, so that Back and Forward there are the same steps here.
// `manual`: otherwise the browser then goes on to the section in that entry's address, over the place shown here.
history.scrollRestoration = "manual";
let historyStep = typeof history.state?.mdvStep === "number" ? history.state.mdvStep as number : 0;
const numberEntry = (): void => history.replaceState({ ...history.state, mdvStep: historyStep }, "");
numberEntry();
window.addEventListener("hashchange", () => {
  if (typeof history.state?.mdvStep === "number") return; // an entry that was there before
  historyStep += 1;
  numberEntry();
});
window.addEventListener("popstate", event => {
  const at = event.state?.mdvStep as unknown;
  if (typeof at !== "number" || at === historyStep) return;
  const direction = at < historyStep ? "back" : "forward";
  historyStep = at;
  if (canTravel(direction)) void travel(direction);
});

/** The section a link into a document names. It waits here until that document is on the page. */
let pendingSection: { id: string; fragment: string; request: number } | null = null;

function showSection(target: Element): void {
  // The browser does this for a link inside the document: closed <details> around the target open.
  for (let closed = target.closest("details:not([open])"); closed; closed = closed.closest("details:not([open])")) closed.setAttribute("open", "");
  target.scrollIntoView({ block: "start", behavior: "instant" });
}

/**
 * Go to the section a link asked for in `doc`, now that `doc` is painted. The same lookup as for a link
 * inside the document, then that link itself is followed, so focus, screen readers and the address
 * get what they get there.
 */
function goToSection(doc: { id: string; name: string }): { target?: Element; missing?: string } | null {
  if (pendingSection?.id !== doc.id) return null;
  const { fragment, request } = pendingSection;
  pendingSection = null;
  if (request !== generation) return null; // the reader has gone elsewhere since
  const link = document.createElement("a");
  link.setAttribute("href", `#${fragment}`);
  retargetSectionLinks(content, [link]);
  const raw = link.getAttribute("href")!.slice(1);
  const target = sectionNamed(raw);
  const name = decodedFragment(raw);
  if (!target) return { missing: `${doc.name} has no section “${name.length > 80 ? `${name.slice(0, 80)}…` : name}”.` };
  showSection(target);
  freshAddress(raw);
  link.click();
  outlineCursor.aim(target);
  return { target };
}

function decodedFragment(raw: string): string {
  try { return decodeURIComponent(raw); } catch { return raw; /* Undecodable: only an id written just so matches. */ }
}
/** What `#raw` names in the document on screen, as a browser finds it. */
function sectionNamed(raw: string): Element | null {
  const named = (value: string): Element | null => content.querySelector(`[id="${CSS.escape(value)}"], a[name="${CSS.escape(value)}"]`);
  const name = decodedFragment(raw);
  return named(raw) ?? named(name) ?? (["", "top"].includes(name.toLowerCase()) ? content : null);
}

/** Open what `href` names from the document bound to `token`, at its section when it names one. */
async function openLinked(token: string, href: string, from: string | null): Promise<void> {
  const request = ++generation;
  const before = docs.reader.activeId;
  report("");
  const batch = await native.openRelative(token, href);
  const errors = commitBatch(batch, request);
  const doc = docs.reader.active;
  if (app || request !== generation || !doc) return;
  if (doc.id !== before) visit(doc.id, from);
  const fragment = href.includes("#") ? href.slice(href.indexOf("#") + 1).trim() : "";
  // A file that did not open leaves the document with the link in view: its section is not the one meant.
  if (!fragment || (doc.id === before && (errors.length || !batch.documents.length))) return;
  pendingSection = { id: doc.id, fragment, request };
  // Already painted (the link names its own document, or a kept one): nothing else will go there.
  if (renderedReaderId !== doc.id) return;
  const left = doc.id === before ? placeAt(doc.id) : null; // a link to its own file is a step inside it
  const gone = goToSection(doc);
  if (left && gone?.target) leave(left);
  const missing = gone?.missing;
  if (missing) report([notice.textContent, missing].filter(Boolean).join(" "));
}

/** A captured link source: the stable document key survives mode transitions and Save As. */
interface LinkSource { key: string; name: string }
interface FolderOffer extends LinkSource { href: string; phase: "offered" | "picking"; notice?: Notice }

let folderOffer: FolderOffer | null = null;
let folderNotice: Notice | null = null;

/** Forget the pending folder offer (library changed, attempt finished, notice dismissed). */
function clearFolderOffer(): void {
  const notice = folderNotice;
  folderOffer = null;
  folderNotice = null;
  if (notice && shownActionNotice === notice) showActionNotice(null);
}

/** Offer the folder grant in place, one live offer per source link until it is answered or dismissed. */
function offerFolder(source: LinkSource, href: string, message: string): void {
  if (folderOffer?.phase === "offered" && folderOffer.key === source.key
    && folderOffer.href === href) return;
  const offer: FolderOffer = { ...source, href, phase: "offered" };
  const notice: Notice = {
    text: message,
    action: { label: "Choose folder…", run: () => { void grantAndFollow(offer); } },
    onDismiss: () => {
      if (folderOffer === offer) folderOffer = null;
      if (folderNotice === offer.notice) folderNotice = null;
    },
  };
  offer.notice = notice;
  folderOffer = offer;
  folderNotice = notice;
  showActionNotice(notice);
}

/** Open a relative Markdown link or `@path` import from the active document. */
async function followRelativeLink(address: string): Promise<void> {
  const href = address.replace(/^([^#]*\.\w+)(?::\d+){1,2}(?=#|$)/, "$1"); // `notes.md:12`: the file, without the line
  const source = docs.saveTarget();
  if (!native.available || !source?.binding) {
    report(native.available ? "Local links open for documents opened from their file (Open, or drop the file)."
      : "Local links open in the Windows app for documents opened from a file.");
    return;
  }
  if (changingMode) return;
  const from = source.owner === "reader" ? source.id : null;
  try { await openLinked(source.binding.token, href, from); }
  catch (error) {
    // The browser host resolves links only inside a folder the user granted: offer it in place.
    if (error instanceof Error && error.name === "NeedsFolder") {
      offerFolder({ key: source.key, name: source.name }, href, errorText(error));
    } else report(errorText(error));
  }
}

/** Pick a folder for an offered link, then follow it from the document that was captured when offered. */
async function grantAndFollow(offer: FolderOffer): Promise<void> {
  showActionNotice(null);
  offer.phase = "picking";
  folderOffer = offer;
  let projectId: string | null;
  try { projectId = await native.library.addProject(); }
  catch (error) { clearFolderOffer(); report(errorText(error)); return; }
  if (!projectId) { clearFolderOffer(); return; }
  window.dispatchEvent(new Event("mdviewer:library-changed"));
  // A tab switch while the picker was open must not redirect the link to another document.
  // Resolve by the stable logical key: it survives mode switches and a Save As that rebinds the
  // same document, while a closed document's old mode-local id is never matched to a new one.
  const live = docs.byKey(offer.key);
  if (!live) {
    clearFolderOffer();
    report(`${offer.name} is no longer open, so the link was not followed.`);
    return;
  }
  if (!live.binding) {
    clearFolderOffer();
    report(`${offer.name} is no longer linked to its file, so the link was not followed.`);
    return;
  }
  const from = live.owner === "reader" ? live.id : null;
  try { await openLinked(live.binding.token, offer.href, from); }
  catch (error) {
    // A wrong folder (still NeedsFolder) or another failure closes this offer; the user can retry.
    report(errorText(error));
  } finally {
    clearFolderOffer();
  }
}

// Local images: the sanitizer keeps a relative src inert as data-local-src; the
// host reads it (typed, 20 MB cap) relative to this document's own folder (localImages.ts).
/** Loaded local images, until the next full render: block patches reuse them. */
const readerImages = new LocalImages((token, src) => native.readAsset(token, src));
function releaseImages(): void { readerImages.release(); }
async function loadLocalImages(root: HTMLElement, token: string, current: number): Promise<void> {
  await readerImages.fill(root, token, () => current !== renderGeneration);
}

/**
 * After the library changes (a folder grant, removal or clear), retry local images that did not
 * load: a full render releases the failure cache and reloads them against the current grants.
 */
function refreshLocalImages(): void {
  // The workspace retries its failed images on its next render.
  workspaceImages?.forgetFailures();
  if (app || changingMode) return;
  const doc = docs.reader.active;
  if (!doc?.binding || renderedReaderId !== doc.id) return;
  if (!LocalImages.hasUnloaded(content)) return;
  readerImages.forgetFailures();
  void render();
}
window.addEventListener("mdviewer:library-changed", () => {
  clearFolderOffer();
  refreshLocalImages();
});

function hasUnsavedWork(): boolean {
  return docs.hasUnsavedWork() || pdfs.tabs.some(tab => tab.dirty);
}

/**
 * Update reload for the web shell (`src/desktop/pwa.ts`): the same guards as the
 * beforeunload/close paths — never abandon a mode switch, a save or an export, and
 * confirm before discarding unsaved work. Web-shell builds only
 * (`VITE_MDV_BROWSER_HOST=1` folds this out of the Windows bundle); in the desktop
 * builds the registration module folds away (see src/desktop/pwa.ts).
 */
function reloadForUpdate(): boolean {
  if (changingMode || nativeSaveBusy || app?.exportState.busy) return false;
  // Copies hold unsaved Markdown only: changes to a PDF, or a text whose file is gone, are lost.
  const copies = recoveryWriter?.keeping && !pdfs.tabs.some(tab => tab.dirty) && !docs.hasLostFile();
  if (hasUnsavedWork() && !window.confirm(copies
    ? "Reload MDviewer? Unsaved text is kept in this browser and offered again after the reload."
    : "Reload MDviewer and discard unsaved edits? Save a copy before reloading to keep them.")) return false;
  const stored = recoveryWriter?.secure().catch(() => false) ?? Promise.resolve(false);
  void Promise.race([stored, new Promise<false>(resolve => { setTimeout(resolve, 3000, false); })]).then(kept => {
    // The answer above was given on the promise that the text is kept.
    if (copies && !kept && !window.confirm(COPIES_FAILED)) return;
    window.location.reload();
  });
  return true;
}
if (import.meta.env.VITE_MDV_BROWSER_HOST === "1") {
  window.__mdviewerReloadForUpdate = reloadForUpdate;
}
window.addEventListener("beforeunload", event => {
  // While the browser asks, what was typed last can still be stored.
  if (webRecovery) void recoveryWriter?.flush();
  if (!changingMode && !nativeSaveBusy && !app?.exportState.busy && !hasUnsavedWork()) return;
  event.preventDefault(); event.returnValue = "";
});
// Firefox and Safari have no file access (`available` is false) and still keep copies in the browser.
if (recovery && (native.available || webRecovery)) {
  const { writer } = recovery;
  registerCommand({ id: "recovery.toggle", title: webRecovery ? "Keep copies of unsaved text in this browser" : "Keep recovery copies of unsaved edits",
    // In the browser this only turns them on: deleting has its own command, which says so.
    enabled: () => !webRecovery || writer.current.kind === "off",
    // Off deletes every copy; a failed deletion keeps it off and running this again retries.
    run: async () => { await recovery.turn(writer.current.kind === "deletion-failed" ? false : !writer.enabled); } });
  if (webRecovery) registerCommand({ id: "recovery.turnOff", title: "Turn off and delete copies of unsaved text",
    enabled: () => writer.current.kind !== "off", run: async () => { await recovery.turn(false); } });
  registerCommand({ id: "recovery.retry", title: webRecovery ? "Try again to keep copies of unsaved text" : "Retry recovery copies", enabled: () => writer.current.kind === "paused",
    run: () => writer.retry() });
  registerCommand({ id: "recovery.review", title: "Show recovered work", enabled: () => writer.offers.length > 0 || writer.damaged > 0,
    run: () => recovery.review() });
}
if (native.available) {
  setLibraryOpener(openFromLibrary);
  registerCommand({ id: "library.pinDocument", title: "Pin this document to the library",
    enabled: () => !!docs.saveTarget()?.binding,
    run: async () => {
      const target = docs.saveTarget();
      if (!target?.binding) return;
      // A pin that holds only for this run (library file unwritable) is an error, never "Pinned".
      try {
        report(await native.library.pinDocument(target.binding.token)
          ? `Pinned ${target.name}.` : "Unpin a file first: at most 64 can be pinned.");
      } catch (error) { report(errorText(error)); }
      window.dispatchEvent(new Event("mdviewer:library-changed"));
    } });
  registerCommand({ id: "library.addProject", title: "Pin a project folder…", enabled: () => !changingMode && !nativeSaveBusy,
    run: async () => {
      try {
        if (await native.library.addProject()) {
          report("Project pinned to the library.");
          window.dispatchEvent(new Event("mdviewer:library-changed"));
        }
      } catch (error) { report(errorText(error)); }
    } });
  registerCommand({ id: "session.toggleRestore", title: "Reopen last session on launch (on/off)",
    run: async () => {
      const current = await native.session.setting(null);
      const next = await native.session.setting(!current.restore);
      if (!next.persisted) { report("The preference could not be saved; it applies until MDviewer closes."); return; }
      report(next.restore ? "MDviewer will reopen your open files next time." : "MDviewer will start empty next time.");
    } });
  registerCommand({ id: "library.clear", title: `Clear library (recent files, pins${documentSearch ? ", projects and the document index" : " and projects"})`,
    run: async () => {
      if (!window.confirm(documentSearch
        ? "Clear the library? Recent files, pinned files, pinned projects and the document index are forgotten. None of your files is deleted."
        : "Clear the library? Recent files, pinned files and pinned projects are forgotten. No file is deleted.")) return;
      try { await native.library.clear(); report("Library cleared."); window.dispatchEvent(new Event("mdviewer:library-changed")); }
      catch (error) { report(errorText(error)); }
    } });
  docs.onRelease = token => { void native.releaseDocument(token).catch(() => undefined); };
  docs.onReopen = token => { void followChange(token); };
  // A host without an export dialog (the browser) keeps exports as ordinary downloads.
  const exportTo = native.save?.bind(native);
  if (exportTo) setDownloadDestination(async (blob, filename) => {
    if (nativeSaveBusy) throw new Error("A save dialog is already open.");
    nativeSaveBusy = true;
    syncDocuments();
    try {
      const result = await exportTo(blob, filename);
      if (result.canceled) throw new SaveCanceled();
    } finally {
      nativeSaveBusy = false;
      syncDocuments();
    }
  });
  const drain = drainSerially(async () => {
    const startedAt = generation;
    try {
      const batch = await native.takePending();
      // Coalesced notifications may produce an empty second drain. Only a new
      // batch owns selection or notices; an empty queue must not invalidate an
      // in-flight picker. A real batch remains passive after a newer user action.
      if (!batch.documents.length && !batch.errors.length) return;
      const request = startedAt === generation ? ++generation : startedAt;
      report("");
      commitBatch(batch, request);
    }
    catch (error) { report(`Could not open launched files: ${errorText(error)}`); }
  });
  void (async () => {
    // First, before any other awaited step: a close during startup still checks unsaved work and flushes (#305).
    await native.onClose(() => {
      if (changingMode || nativeSaveBusy || app?.exportState.busy) {
        report("Please wait for the current operation to finish before closing MDviewer.");
        return false;
      }
      return !hasUnsavedWork() || window.confirm("Close MDviewer and discard unsaved edits? Use Save (Ctrl+S) to keep them.");
    }, async () => { await Promise.all([flushSession(), finalizeRecovery()]); });
    await native.onPending(() => { void drain(); });
    await native.onFilesChanged(tokens => { for (const token of tokens) void followChange(token); });
    await drain();
    // Reopen the last session's files after launch files, without taking focus
    // from them (paths only; the preference is on by default).
    try {
      const startedAt = generation;
      const restored = await native.session.restore();
      if (restored.documents.length || restored.errors.length) {
        // Like a forwarded batch: a newer user action (an Open click) keeps ownership.
        // A launched PDF (shown, or its bytes still being read) keeps the view too.
        const owns = startedAt === generation && !docs.reader.activeId && !pdfs.tabs.length && !pendingPdfOpens && !app;
        commitBatch({ ...restored, errors: restored.errors.length
          ? [{ name: "Last session", message: `${restored.errors.length} file(s) could not be reopened.` }] : [] },
        owns ? ++generation : -1);
      }
      sessionReady = true;
      recordSession();
    } catch { /* A missing or unreadable library never blocks startup; nothing is recorded. */ } finally {
      // Startup restore has settled (documents committed or none), so tests and the shell can observe it.
      document.documentElement.dataset.session = "ready";
    }
    // Crash recovery reads its setting and folder off the first paint, after the session.
    await recoveryWriter?.start().catch(() => undefined);
  })().catch(error => report(`Desktop integration failed: ${errorText(error)}`));
} else if (webRecovery) {
  void recoveryWriter?.start().catch(() => undefined);
}
syncDocuments();
// Every command and shortcut is installed: keys pressed from here on reach the shell.
document.documentElement.dataset.shell = "ready";
