/**
 * Canonical DOM IDs, class names, and Paged.js-owned selectors — the single
 * source of truth shared by the app, UI builders, CSS, and tests. The
 * dom-contract test guards against drift between these names and the stylesheets.
 */

export const IDS = {
  app: "app",
  toolbar: "toolbar",
  workspace: "workspace",
  editorPane: "editor-pane",
  editorInput: "editor-input",
  editorHighlight: "editor-highlight",
  editorMatchCue: "editor-match-cue",
  editorSearch: "editor-search",
  editorReplaceRow: "editor-replace-row",
  editorFormatting: "editor-formatting",
  splitHandle: "split-handle",
  canvas: "canvas",
  pagedOutput: "paged-output",
  emptyState: "empty-state",
  dragOverlay: "drag-overlay",
  warningBanner: "warning-banner",
  errorCard: "error-card",
  pageChip: "page-chip",
  zoomControl: "zoom-control",
  statusLive: "status-live",
  exportStatus: "export-status",
  exportStatusLive: "export-status-live",
  fileInput: "file-input",
} as const;

/** App-authored class names (no leading dot). */
export const CLASSES = {
  // chrome
  toolbarGroup: "toolbar-group",
  toolbarDivider: "toolbar-divider",
  toolbarSpacer: "toolbar-spacer",
  toolbarField: "toolbar-field",
  toolbarLabel: "toolbar-label",
  toolbarSelect: "toolbar-select",
  toolbarInput: "toolbar-input",
  docSwitcher: "doc-switcher",
  docClose: "doc-close",
  segControl: "seg-control",
  segOption: "seg-option",
  toggleBtn: "toggle-btn",
  workspaceAction: "workspace-action",
  exportPrimary: "export-primary",
  exportSecondary: "export-secondary",
  isPaginating: "is-paginating",
  isExporting: "is-exporting",
  // canvas chrome (floating affordances pinned over the preview scroller)
  canvasControls: "canvas-controls",
  canvasNotices: "canvas-notices",
  pageChipLabel: "page-chip-label",
  paginatingOverlay: "paginating-overlay",
  paginatingSpinner: "paginating-spinner",
  paginatingLabel: "paginating-label",
  // notifications
  warningBanner: "warning-banner",
  warningIcon: "warning-icon",
  warningText: "warning-text",
  warningDismiss: "warning-dismiss",
  errorCard: "error-card",
  errorIcon: "error-icon",
  errorTitle: "error-title",
  errorMessage: "error-message",
  errorReload: "error-reload",
  // editor pane
  editorHead: "editor-head",
  editorScroll: "editor-scroll",
  editorLine: "editor-line",
  editorCommand: "editor-command",
  editorSearchRow: "editor-search-row",
  editorSearchField: "editor-search-field",
  editorSearchFooter: "editor-search-footer",
  editorSearchStatus: "editor-search-status",
  editorMatchRect: "editor-match-rect",
  editorFormatStatus: "editor-format-status",
  // rendered document
  doc: "doc",
  codeFigure: "code-figure",
  withLineNumbers: "with-line-numbers",
  callout: "callout",
  calloutTitle: "callout-title",
  toc: "toc",
  tocLink: "toc-link",
  tocGenerated: "toc-generated", // listClass of markdown-it-toc-done-right: marks a [[toc]]-generated list
  tocText: "toc-text", // the entry title inside a.toc-link; leader dots fill the gap after it
  xref: "xref",
  footnote: "footnote",
  footnotes: "footnotes",
  footnoteItem: "footnote-item",
  footnoteBackref: "footnote-backref",
  taskListItem: "task-list-item",
  headerAnchor: "header-anchor",
  katexDisplay: "katex-display",
  mermaidFigure: "mermaid-figure",
  missingImage: "missing-image", // the words that stand in for a local image that did not load
  // a picture for one theme only (sanitize.ts); the pages are always light
  themeLightOnly: "theme-light-only",
  themeDarkOnly: "theme-dark-only",
  landscape: "landscape",
} as const;

/** Data attributes the app sets and reads. */
export const ATTRS = {
  appTheme: "data-app-theme", // on <html>: light | dark | sepia
  codeTheme: "data-code-theme", // on .doc: active Shiki theme family
  shrunk: "data-shrunk", // on a shrink-to-fit block: the applied scale
  githubSlug: "data-github-slug", // on a heading whose text on the page no longer gives GitHub's id for it
  localHref: "data-local-href", // on a link of the pages to a file, in place of its href
  unfolded: "data-mdv-unfolded", // on a <details> the pages show open; a click must not close it, or it prints closed
  mathFit: "data-mdv-math-fit", // on display math zoomed to the column width: the applied scale
  atomicSourceHeight: "data-mdv-source-height", // pristine pre/table height before Paged.js splits it
  viewMode: "data-view-mode", // on #workspace: editor | split | preview
  highlightState: "data-highlight", // on #editor-pane: on | off (syntax backdrop active?)
} as const;

/** CSS custom property carrying the editor pane's share of the workspace width. */
export const SPLIT_RATIO_VAR = "--split-ratio";

/**
 * CSS custom property carrying the resolved preview zoom factor (0 < z <= 1).
 * Canvas writes it on #canvas; preview.css turns it into a paint-only
 * `transform: scale()` on the page stack. Never a layout change: the paginated
 * geometry the no-slice guarantee is measured against must not depend on zoom.
 */
export const PREVIEW_ZOOM_VAR = "--preview-zoom";

/** Paged.js emits these — never rename them. */
export const PAGEDJS = {
  pagesClass: "pagedjs_pages",
  pageClass: "pagedjs_page",
  pageContentClass: "pagedjs_page_content",
  insertedStylesSelector: "style[data-pagedjs-inserted-styles]",
  pageNumberAttr: "data-page-number",
} as const;

/** `#id` selector for an entry in IDS. */
export function sel(id: keyof typeof IDS): string {
  return `#${IDS[id]}`;
}

type ElProps<K extends keyof HTMLElementTagNameMap> = Partial<
  Omit<HTMLElementTagNameMap[K], "className" | "dataset" | "style">
> & {
  class?: string;
  dataset?: Record<string, string>;
  attrs?: Record<string, string>;
};

/** Minimal typed element factory used across the UI layer. */
export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: ElProps<K> = {},
  ...children: Array<Node | string>
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  const { class: className, dataset, attrs, ...rest } = props;
  if (className) node.className = className;
  if (dataset) for (const [k, v] of Object.entries(dataset)) node.dataset[k] = v;
  if (attrs) for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  Object.assign(node, rest);
  for (const child of children) {
    node.append(typeof child === "string" ? document.createTextNode(child) : child);
  }
  return node;
}
