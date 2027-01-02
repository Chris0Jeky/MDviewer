# MDviewer implementation specification (canonical)

This file owns the current render, export, workspace and navigation contracts. Change code and this specification together. The detailed pre-workspace specification is retained **byte-for-byte** in [IMPLEMENTATION_FOUNDATION.md](IMPLEMENTATION_FOUNDATION.md), including its original title. It is a retained foundation, not a competing current specification: its unchanged module signatures, no-slice mechanics and editor details are incorporated here; the explicit replacements and additions below take precedence. Its dependency inventory is historical, not a current installation claim.

Companions: [Product vision](../PRODUCT_VISION.md), [Architecture](../ARCHITECTURE.md), [Agent index](../../autodoc/AGENT_INDEX.md), [Workspace refresh](WORKSPACE_REFRESH.md), [Export/update lifetime](EXPORT_UPDATE_LIFETIME.md), [Offline raster capture](RASTER_OFFLINE_CAPTURE.md), [Future work](../FUTURE_WORK.md).

## 1. What MDviewer is

A local-first Markdown reader/editor and paginated PDF workspace for the web and an experimental Windows desktop app. The Windows entry starts in continuous reading and loads the shared editing/PDF workspace on demand (§14). Documents arrive through file picker, drop, paste or direct editing. Open document contents and latest-close recovery stay in memory. Automatic document-content storage is limited to recovery copies of unsaved text and display names (#197), on by default and never with paths, handles or tokens: the Windows crash-recovery folder (§14, `docs/design/RECOVERY.md`), and on the web the browser's IndexedDB `mdviewer.recovery.v1` expiring 7 days after its tab closes (`docs/design/WEB_RECOVERY.md`). Explicit user-selected Markdown copies and PDF saves/exports are supported (§5, §14). Persisted app-managed user state is limited to settings, the approved Pulseboard consent/visit/region/session keys, the Windows `library.json` (paths, timestamps, library metadata and the recovery and session preferences), the recovery copies (unless turned off) and the browser host's IndexedDB handle store `mdviewer.library.v1` (`src/desktop/hosts/handle-store.ts`: handles, display metadata and session-entry handles only, never content). No upload, remote conversion or document request is permitted.

The approved runtime-network exception is the Pulseboard SDK 3.3 (`public/pulseboard.js`, locked by `observatory.lock.json`, active only on the production origin), and product code reaches it only through `src/app/pulse.ts`, whose events carry closed enums, size buckets and page counts; error events are shielded from it (`installErrorShield`). Document text, file names, titles, headings, document URLs and export contents never reach it (`tests/pulse.test.ts`). Any other runtime request or telemetry still needs an owner decision.

[Future work](../FUTURE_WORK.md) and [#195](https://github.com/Chris0Jeky/MDviewer/issues/195) index proposed scopes. Save/Save As ownership [#196](https://github.com/Chris0Jeky/MDviewer/issues/196) is implemented on Windows (§14, `docs/design/FILE_LIFECYCLE.md`); crash recovery [#197](https://github.com/Chris0Jeky/MDviewer/issues/197) writes copies of unsaved edits, on Windows and in the browser, and offers them back after a crash.

The product invariant remains page-break-safe output: keep normal-size code blocks, figures, tables and callouts intact; use the foundation's explicit graceful-split/shrink/forced-split tiers for genuinely oversize content. Both PDF paths consume the same prepared page DOM.

## 2. Dependency authority

`package.json` and `package-lock.json` at the checked-out commit are authoritative. The foundation's dated August inventory is retained historical evidence, not a version prescription. Do not infer a successful installation, advisory clearance or supported engine from it. The supported Node range is `^24.15.0 || >=26`; production and Chromium jobs use Node 24 with strict engine checks. The exact-head Node 22 verification context remains a legacy compatibility probe until branch protection is updated, not a supported installation target. Preserve the fine-grained Shiki imports, aligned Shiki siblings, markdown-it 15 named class type, ambient Paged.js types and jsPDF image/page/save API described in foundation section 2.

The scoped `@vscode/markdown-it-katex` override uses npm's `$katex` reference to align the wrapper's fallback with the direct renderer and CSS. The app already injects the direct renderer with `trust: false`; removing the old fallback also closes [GHSA-238p-pmpm-9mq7](https://github.com/KaTeX/KaTeX/security/advisories/GHSA-238p-pmpm-9mq7) in the installed graph. `fast-uri` is locked to a patched 3.1.x release for [GHSA-hrr3-gc8f-f4qj](https://github.com/fastify/fast-uri/security/advisories/GHSA-hrr3-gc8f-f4qj). `tests/dependency-security.test.ts` checks inherited KaTeX trust and encoded-host normalization behavior. Reassess the override when the wrapper adopts a patched dependency range.

Development-only parent overrides coordinate minimatch 11.0.4 for ESLint,
config-array and typescript-estree with glob 14.0.3 for Workbox. Glob 11 cannot
consume minimatch 11's compiled matcher representation. Preserve the direct
tooling versions, production dependency graph and unaffected filelist/minimatch 5
branch. `tests/dev-dependency-compatibility.test.ts` exercises the actual installed
consumers, filesystem cancellation and precache output. See
[`DEVELOPMENT_DEPENDENCIES.md`](../DEVELOPMENT_DEPENDENCIES.md) for advisory sources,
override removal criteria and the primary rejection of deepmerge CVE-2026-93753;
raw audit results may still contain that invalid development-only residue.

## 3. The load-bearing render order (NEVER reorder)

```text
0  capture raw Markdown and settings for this render; readFrontMatter blanks leading YAML
1  await getHighlighter()
1b createMarkdown(null, settings); parse once, retaining tokens and environment
1c await ensureLang for each parsedFenceLanguages(md, tokens) label
2  installMarkdownHighlighter; synchronous renderMarkdownTokens (Shiki and KaTeX)
3  buildPaginationSource (TOC and inline footnote transformation)
4  await renderAllMermaid(source, 'default')
4b stampAtomicBlocks(source)
5  await awaitFontsAndImages(source)
6  fully prepared source for this run
7  registerHandlersOnce; await paginate(source, css, host, stale)
   inside paginate: await Previewer.preview; repairFootnoteLinks(host); return flow
```

Step 0 calls `readFrontMatter(text)` (`src/render/frontmatter.ts`) in both pipelines. A
leading `---` line closed by `---` or `...`, whose first content line looks like YAML, is
replaced by the same number of empty lines so source maps keep original line numbers; any
other document is returned unchanged, so its paginated output is identical. "Looks like YAML"
is a first plain `key:` in a block that opens on line 1, whatever follows it. A first key with a
space (`date created`, up to four words) or a sign (`$schema`, `a/b`, an emoji), and a block below empty lines, count only
when every line is a field, a list item or indented, with no empty line; and with a space or below
empty lines it takes two fields. So `---`, `Part one: the start`, `---` stays a rule and a heading,
while `---`, `Note: see below`, `---` on line 1 is front matter, as it is to GitHub. TOML between
`+++` lines (Hugo) goes the same way when it starts with `key =` or `[table]`; the card shows it as
written. `front_matter` in `search.rs` has the same rules (`tests/fixtures/document-titles.json`).
The paginated pipeline prints no front matter. The Windows reader prepends a collapsible Properties card
(`src/desktop/reader/frontmatter.ts`, text nodes only) that lists the fields read by a
tolerant line reader (flat keys, one nested level, lists, quoted strings, block scalars) or
the raw YAML in monospace. Its lint, open by default when present: an unquoted value
containing `: `, an unterminated block, and a missing `name` or `description` in a skill,
agent definition or memory file (skills by basename, memory files by path or a `metadata.type` key, agents by `.claude/agents/` path).

Grammar preparation uses decoded parser-recognized fences, including nested blockquotes,
lists and footnotes. Fence-shaped text inside code examples does not request a grammar.
Attach Shiki only after preparation settles: its Markdown plugin snapshots the loaded
languages when installed. Render the same tokens and environment after the stale-render
check, using the settings captured for this run.

The final link repair changes **href attributes only**, after Paged.js has generated destinations. It is not another layout pass and must never change geometry. All height-affecting work still precedes the single pagination call. Paged.js handlers remain globally registered once; a fresh Previewer is used per run, and stylesheet Blob URLs are revoked in `finally`.

Reflow keys are `codeTheme`, `docFont`, `fontSizePt`, `paperSize`, `margins`, `showToc`, `showPageNumbers`, `titlePage`, `runningHeader`, `showLineNumbers`. Screen theme, zoom, view mode and split ratio are screen-only. Content debounce remains 250 ms and settings debounce 120 ms. Rendering is serialized, not merely debounced.

Every scheduled content/settings render builds a fresh fragment from its captured input. Export can reuse a matching completed paginated render under the scheduler lease (§5); prepared source is not retained as a re-pagination cache.

## 4. No-slice, TOC and footnote identity

Foundation section 4 remains the detailed no-slice contract: `break-inside: avoid`, keep-with-next headings, orphans/widows, repeated table headers (below), decoration cloning and the 1.15 shrink threshold. Do not shrink reflowing tables or use a second pagination engine. Paged.js-only declarations (`float: footnote`, `string-set`, `@footnote`, `@page`) belong in `buildStylesheet`, not merely global CSS. Footnote area typography must survive relocation outside `.doc`. TOC page numbers come from `data-page`, written by `fillTocPageNumbers` after layout and shown by document.css's `attr(data-page)`; `buildStylesheet` emits no `target-counter`, because Chromium drops that declaration and Paged.js's TargetCounters pass re-styles every page after each page (#202).

**Replacement for the foundation's `li` listing:** list items are NOT keep-whole atomic blocks. `print.css` gives `li` the same `orphans: 3; widows: 3` clean-split protection as paragraphs and no `break-inside: avoid`: a long checklist item that does not fit the remaining space fragments instead of pushing itself whole onto the next page and leaving the sheet mostly blank (2026-09-26 checklist report: a 610-line todo list paginated four non-last pages over one-third blank, worst 76%; after the change the worst non-last page is 4% and the document shrank from 20 pages to 16). `ATOMIC_BLOCK_SELECTOR` (`src/render/buildSource.ts`) excludes `li` for the same reason — stamping would assert a keep-whole promise the fragmenter no longer makes — while atomics nested inside an item (`pre`, `table`, `figure`, callouts) keep their own rules and stamps. `blockquote` stays keep-whole as the foundation lists it. Cover: `tests/e2e/list-flow.spec.ts` over `tests/fixtures/checklist.md`.

**Tables that the browser does not split.** Firefox keeps a table in one piece over columns on screen. It runs out of the page at the bottom, or moves to the next column whole and leaves its heading alone. The `onOverflow` hook then breaks before the first row that runs over the page's end (`src/paginate/crossingRow.ts`), measured where the table would have started. Where the browser split the table itself (more than one box) nothing changes. Cover: `tests/e2e/table-header.spec.ts`, also run in Firefox by `playwright.authoring.config.ts`.

**Floats over several pages.** A float (`align` on a table, an inline `float`) adds no height to the block around it. Where a page holds nothing else of that block, the block's box is empty and `findOverflow` in Paged.js does not look inside: it broke before the block, which starts the page ("Layout repeated"), or missed the overflow and lost the rest of the float. `overflowFromFloat` (`src/paginate/floatOverflow.ts`, first in `onOverflow`, only for documents that float something) then gives the blocks around that float a box that holds it (`flow-root`) and looks again. The page ends in the float, so nothing beside it moves, and the next page starts from the source without the change. Still refused: several full-width floats in a row with nothing between them, and a long floated table in a table cell. Firefox keeps a table in one piece, so it still refuses most long floated tables. Cover: `tests/e2e/tall-table-cells.spec.ts`.

**A word broken at a page's end.** Paged.js cuts the text at the first letter that stands in the next column. After a hyphenation the browser's box for that letter also covers the hyphen on the line before, so Paged.js cut one letter late ("implem-entation"). On a full line the piece no longer fitted and moved to a new line, `widows: 3` took two more lines along, and all of them stood in the hidden column: Paged.js does not look for overflow after the cut, and the audit saw the paragraph start on its page. `overflowFromHyphen` (`src/paginate/brokenWord.ts`, `onOverflow`) moves the cut back to the letter whose own box is in the next column. This is Chromium's box; Firefox reports the letter alone and was cut right. A string longer than a line (a key, a hash, a long address) breaks without a hyphen, so its line is full and the hyphen that Paged.js writes at the cut had the same effect: `dropCrowdingHyphen` (`afterOverflowRemoved`) takes it back where it has no room. Cover: `tests/e2e/page-end-words.spec.ts` (46 generated documents).

**Repeated table headers (#498).** Paged.js starts a page with only the rebuilt ancestors of the node it broke at, so `thead { display: table-header-group }` has nothing to repeat. On a page's first `renderNode`, `repeatTableHeaders` (`src/paginate/repeatHeader.ts`) prepends a copy of the source `<thead>` to every table that continues there (`data-split-from`, outer and nested), before the page's first overflow check, so its height counts. A page that begins before or inside the header (a split caption) gets none: the original is still to come. The copy is marked `data-mdv-repeated-header` and carries no `data-ref`, `id` (ids inside an SVG stay, its styles address them), atomic id or footnote: Paged.js, the audit, links and notes only know the original. An empty header is not repeated. `dropCrowdingHeaders` (`onOverflow`) takes the copies off again, and measures the page anew, when together they are taller than a quarter of the page or when nothing but them precedes the overflow: the next row fits only without them, and Paged.js would otherwise give up on it. Such a page of a wide table shows the larger type, because the size rule in `print.css` looks for the header. Cover: `tests/repeat-header.test.ts`, `tests/e2e/table-header.spec.ts`.

**Links on the pages.** `buildPaginationSource` gives a link with a full address `target="_blank" rel="noopener noreferrer"`. Any other link except `#section` would lead to a path on the app's own website, in the printed PDF too, so its `href` becomes `data-local-href` (it stays in the tab order with `role="link"`). The canvas reports a click or Enter on one: the web page says why nothing opened in the warning banner, the reader's workspace follows it (`main.ts`). The browser follows `#section` links itself, except where a part of the app has the same id, and `#top`. The reader keeps links as written. Cover: `tests/preview-links.test.ts`, `tests/desktop-links.test.ts`, `tests/e2e/preview-links.spec.ts`.

**Closed sections.** `buildPaginationSource` opens every `<details>` (nested ones too), takes off its `name` (a browser keeps only one open of a group with one name) and marks it `data-mdv-unfolded`; the canvas lets no click close such a section, because Print takes the pages as they stand. The reader keeps sections as written. Folds that a data view makes itself, tool calls and masked config values, stay closed (`READABLE_DATA.md`). On a page where a section continues, `hideContinuedSummaries` (`handler.ts`) adds an undisplayed `<summary>`, or the browser would write its own "Details" there. Cover: `tests/closed-details.test.ts`, `tests/e2e/closed-details.spec.ts`.

**A page filled by footnotes (#494).** When notes do not fit, `moveFootnote` in Paged.js 0.4.3 lets their area grow to the bottom of the raised note number, up to 0.74em above the end of its line, and rounds on page coordinates. The first line of a page cannot move on, so its foot hung below the content box, and whether the audit refused the document depended on the fraction of a pixel at which the preview starts. After Paged.js has placed a node's notes (`renderNode`, our handler runs last), `keepNotedLineWhole` (`src/paginate/footnoteRoom.ts`) reads where the citing line really ends and takes what is missing from the notes, which continue on the next page as they already did. It measures only for a node that cites a note: a forced layout per node made a 90-row table with one note take over 30 s. Notes carried over from the page before had the opposite fault: `moveFootnote` gives them all the height they ask for, so notes longer than a page overflowed the sheet, which cut them off without a word (the audit does not look at notes). `capCarriedNotes` (`beforePageLayout`) holds them to the page, or to three quarters of it when text follows (a heading needs its first line beside it), and Paged.js carries the rest on. So a note can stand several pages after its call; the audit's repeat check skips the call, which carries its note's ref and was read as the same content twice. Paged.js adds the pages for notes that outlast the text (`clonePage`) without counting or numbering them; `countClonedPages` does it in `afterRendered`, so a footer no longer reads "3 / 2", and takes the first-page class off pages cloned from page 1, which left them without a footer. Cover: `tests/footnote-room.test.ts`, `tests/paginate-recovery.test.ts`, and in `pagination-completeness.spec.ts` six start offsets and notes longer than a page.

**Completeness outranks keep-whole (2026-11-11).** Keep-whole is the rule only for a block that fits one page. The tiers, all applied in the Paged.js `afterParsed` hook (`src/paginate/shrinkToFit.ts`) before layout:

- **Fit wide display math (first).** Display math cannot wrap and its block spans the column, so an equation wider than the column would scroll sideways in the preview and be clipped off the sheet in print. `fitWideMath` zooms each outermost over-wide `.katex-display` to the column width (CSS `zoom`, `data-mdv-math-fit` holds the scale; no floor, since a smaller equation is still whole). The probes are laid out and `document.fonts.ready` is awaited before measuring, because the detached parsed source has not yet requested KaTeX's web fonts, so the hook is async; the font wait is bounded to 3 s (then the fit measures with whatever has loaded), and the zoom is checked at the applied scale and stepped down until the zoomed equation does not overflow at all (no tolerance: any overflow paints a scrollbar). The smallest zoom tried is 1:1000; an equation that overflows even then is left unzoomed. It runs before heights are recorded, so the later tiers measure the fitted block. The audit does not fail a run on horizontal overflow: that would turn a slightly wide equation into a failed document. Download PDF keeps the fitted block's zoomed footprint and draws only its `.katex` as the equivalent scale transform (html2canvas misdraws inside zoomed elements, #258), so text after it does not move. Display math in a table cell is fitted against a clone of its outermost table (a cell shares the width with the other columns, an inner table with its outer table's), all of that table's equations together: each round, every equation drawn wider than the widest less the table's overrun steps toward that width (at most 10% a step, so equations sharing a row even out) until the table fits its container and every equation its cell and tag, within 300 rounds; if even the floor is not enough (the rest of the table is too wide), the table's equations are left unzoomed. An equation fits when it does not overflow at all; a tagged one must also have its pieces drawn inside the block. KaTeX's Safari strut in a tag (an empty `.vlist-s` cell after a -2px margin) reached ~2 px past the block and painted a scrollbar under every numbered equation, so `document.css` drops it in display tags (#429) and a short `equation` or `align` neither scrolls nor is shrunk. A tagged equation counts as fitting only when its body ends half an em before its `\tag` label (#424). In Download PDF a fitted block in a table cell keeps its zoomed width as well as its height, so the cell is not widened by the unscaled equation inside it. Cover: `tests/e2e/wide-display-math.spec.ts`.
- **Measure in context.** Every outermost `[data-mdv-atomic-id]` block is measured inside shallow clones of its real ancestors (up to `.doc`) at the printable width, in one batched layout, and recorded as `data-mdv-source-height`. A block that stays whole must match its laid-out height within 2 px (layout px; on-screen rects are zoomed).
- **Tier 3** shrink (≤ 1.15× page) applies to code and diagrams only, as before, but the fit now counts the keep-with-next headings directly above the block, every stacked heading, not only the nearest (a block that fits a page alone but not under its headings is shrunk too), and the scale is applied with CSS `zoom`, not a transform. A transformed block kept its unscaled content height in layout; the overflow fragmented into the next page column, so "shrunk to fit" blocks were silently split. `zoom` scales the layout box itself (and html2canvas-pro honours it for the raster export). A block nested in another keep-whole block (a listing in a quote) also leaves room for the vertical padding and border of the blocks around it, up to the outermost one: they share its page, and a shrunk listing filled to the page's last 2px was pushed over by its quote's 2.9px bottom padding, so `widows: 3` sliced its last three lines onto the next page (#434). `nocutoff.spec.ts` checks every `[data-shrunk]` element, at any depth, for fragments on more than one page.
- **Tier 4.** A code block, table, blockquote or callout still taller than the page, counting the keep-with-next headings directly above it, is marked `data-mdv-splittable`; `print.css` turns that into `break-inside: auto`, so the browser fragmenter and Paged.js agree it may break at line, row or paragraph boundaries with the cloned decoration. Only the marked block (and a code figure's own `<pre>`) is relaxed. A short fence nested in a split quote or callout stays whole. A part of the marked block that is itself taller than a page (a nested fence, quote or table, a table's row and its cells; the padding and border around it count) is marked too, by `markOverTallParts`. Before that, Paged.js could not break a row with a long listing in a cell: the rest of the listing stood in a hidden overflow column, and the audit passed it because the block's own rectangle starts on the page. Such a row is put on the page cell by cell, so its table's column widths are measured whole and restored on every page as a `<colgroup>` (`src/paginate/tableColumns.ts`). They are the browser's own widths, with narrow columns raised towards their longest word, inline code included, or their widest picture (`shareWidths`: at most to an equal share where those do not fit side by side, and never taking more than half of a wide column, or what it needs for content that cannot wrap), because cells may break a word anywhere, pictures shrink to their cell, and one long comment left the columns beside it a letter or two wide. A document's own `<colgroup>` counts for the browser's widths. Where something still runs over its cell with them (an inline fraction, whose width the browser leaves out), the browser's widths stay. The fonts of inline math in a table are awaited for this, as `fitWideMath` does for displayed math. The widths are chosen for every table with a row of more than half a page, and row heights are read with them in place: a row that just fitted in the measurement grew past the page's end where the browser sized the columns to the rows on that page. Sized to the piece on a page, a column became narrower after its last overflow check. A table with a `rowspan` is left out: a page that goes on in a row has no cell in place of the spanning one, so the widths would go to the wrong cells. Cells of a split row follow each other: the second starts on the page where the first ends. This works where the browser fragments tables; Firefox does not, so a document with a cell taller than a page is still refused there. A table that is wider than its place keeps the browser's sizing. Still refused in Chromium: a tall cell that has a `rowspan` itself or stands beside one, some tables with two tall rows that each hold a large picture, some with an equation beside a very long cell, one in a table with both `<thead>` and `<tfoot>`, and one under a `colspan` in another row when its own row has a `colspan` too. The `figure.code-figure[data-mdv-splittable] > pre` rule is live for a raw-HTML code figure (the Markdown renderer never emits one): without it the fence stays `avoid`, jumps whole past the caption and leaves a page holding only the caption. Images and Mermaid SVG cannot split and are capped to the page height by `buildStylesheet`.
- **Paged.js 0.4.3 undisplayed bug.** Its UndisplayedFilter marks every inline-styled element `data-undisplayed`, so a heading's `break-after: avoid` skipped its Shiki `<pre>` and landed on the next heading; when that heading overflowed on a page that began inside the code block, Paged.js backed up to the block's start and stopped with "Layout repeated". `restoreDisplayedElements` (handler `filter` hook) clears the bogus mark before break propagation.
- **Layout runs at zoom 1.** Paged.js 0.4.3 finds the next page column at `bounds.right + column-gap`, adding an unscaled gap to a scaled rect, so under a preview zoom below 1 blocks overflowing into the next column were never cut and stayed hidden. `paginate` sets `--preview-zoom: 1` on the host for layout and audit, then restores the canvas zoom without easing.
- **Audit and recovery.** Paged.js resolves even after it gives up, so `paginate` audits every run (`auditPagination`): each text-bearing source element rendered in full (its own text, whitespace aside, must appear across its fragments, so a tail lost inside one text node is caught), no empty page (a page whose body is empty but whose footnote area holds notes is a complete notes-only page), nothing laid out twice, nothing below a page or in a hidden overflow column (also not the end of a block that starts on the page). A failed audit re-runs from a pristine copy with the offending block splittable, then with every splittable keep-whole block, and returns `recoveredSplits` for a reader-facing warning. If that still fails, or Paged.js throws partway through a layout, the pages are torn down and `PaginationIncompleteError` puts the App in its fatal state with export ineligible. A truncated document is never presented.

**Paged.js 0.4.3 internals to recheck before any upgrade (#242).** `pagedjs` is pinned to the exact release (`tests/pagedjs-pin.test.ts`). Pagination relies on:

- `modules/filters/undisplayed.js` `removable()` marking every inline-styled element `data-undisplayed`; `restoreDisplayedElements` undoes it and depends on the handler's `filter` hook running after `UndisplayedFilter`. The marks are read by `displayedElementAfter` / `displayedElementBefore` (`utils/dom.js`).
- `utils/dom.js` `findRef` reading `doc.indexOfRefs` before its `querySelector("[data-ref='…']")` fallback; `indexSourceRefs` (end of the handler's `afterParsed`) fills the source's map with the first element per ref so break-token lookups stop scanning the source (#202). It relies on nothing restructuring the source after `afterParsed`; `tests/source-ref-index.test.ts` pins the lookup.
- `chunker/layout.js` calling `onPageLayout`, then `renderNode` once per node after `rebuildAncestors` set `data-split-from`, and taking a `null` from `onOverflow` as "no overflow"; the repeated table header (#498) relies on all three, and `tests/repeat-header.test.ts` pins them.
- The column-gap math in `chunker/layout.js` (an unscaled `column-gap` added to scaled rects), which is why `paginate` lays out at `--preview-zoom: 1`.
- `textBreak` in `chunker/layout.js` taking a letter's bounding box, which includes the hyphen before it; `overflowFromHyphen` corrects the cut.
- `layout.js` reading the computed `break-inside`, which Tier 4's `data-mdv-splittable` relies on.
- `utils/hook.js` `trigger` collecting promise-returning hooks with `Promise.all`, and `chunker.js` awaiting the `afterParsed` trigger before laying out: `fitWideMath` is async (it waits for KaTeX's fonts), so if either stops awaiting, every later tier runs before the fit.
- `chunker.js` returning "Layout repeated" while `preview()` still resolves, which is why every run is audited.
- The class names `pagedjs_page_content`, `pagedjs_blank_page`, `pagedjs_footnote_area` and the `data-ref` attribute, which the audit reads.

**Findings recorded for #242.**

- *Two stacked headings.* Measured on current main: a sweep of 9 body kinds (short and 15-line fences, a 70-line Tier 4 fence, a long paragraph, a list, a table, a callout, a quote, an image) after `## A` / `### B`, each at 27 spacer offsets across the page boundary, found no page ending on a heading. The group always moved to the next page together. What did fail was the keep-with-next lead of a fence under two headings, fixed above (`pagination-completeness.spec.ts`, "stacked headings").
- *A superseded render no longer starts a recovery layout (done).* Passing `stale()` alone into `paginate` would be inert: `createRenderScheduler` chains runs, so `renderToken` only advances when a run starts. The scheduler therefore hands each run a `superseded()`, true once a newer request waits out its debounce or is queued in the same batch; a request after an export's fence starts a new batch, so it never cancels the preparation render the export waits for. `App.runPipeline` passes `stale() || superseded()` to `paginate`. A layout in flight cannot be stopped, and a complete, audited flow is still kept. But once an audit fails, `paginate` tears the incomplete pages down and throws `PaginationSupersededError` instead of laying out again. The App reports no failure, marks no good render, and leaves the paginating overlay up for the queued render (`tests/app-superseded-render.test.ts`, `tests/state.test.ts`).
- *Splittable ids are not remembered between renders, deliberately.* `data-mdv-atomic-id` is positional (`atomic-N`), so an id remembered from the previous text can name a different block after an edit, and pre-marking a block that would have fit relaxes keep-whole for nothing. Keying on block text would still relax a block whose stall depended on its old position. A document that needs recovery therefore pays for the extra layouts on each render, bounded at three.
- *Render off-screen and swap (addendum).* Replacing the hide-and-reveal needs more than a second host: Paged.js injects one global `style[data-pagedjs-inserted-styles]` that styles old and new pages alike (a paper-size change would restyle the old pages mid-layout), the handler's `renderHost`, the audit, TOC page numbers, `restorePosition`, the page chip and both export paths all address `#paged-output`, and duplicate heading ids would coexist during the swap. It belongs with the canvas/App work, not in `src/paginate`.

Cover: `tests/e2e/pagination-completeness.spec.ts` over `tests/fixtures/long-prose-fences.md`, plus forced-stall and fatal cases; `tests/e2e/tall-table-cells.spec.ts` for long cells and floated tables.

**Display math.** `src/render/mathBlock.ts` replaces the KaTeX plugin's `$$` block rule, in the app's parser and in the actionable parser, so both see the same blocks. A line that starts with `$$` opens a block, and the next unescaped `$$` closes it wherever it stands on its line. Text after the closing `$$` becomes a paragraph that starts on that line (the line starts no field or checkbox). A line with more than one pair, or with text before the first `$$`, stays a paragraph with display math inside. An unclosed `$$` still runs to the end of its list item, quote or document: the notebook view depends on that to close a cell's math. A fence labelled `math` renders as display math, as on GitHub. Cover: `tests/math.test.ts`.

**TeX's own brackets.** `src/render/texBrackets.ts` reads `\( ... \)` as math in a line and `\[ ... \]` as display math, in both parsers. Converters write a literal bracket the same way (pandoc: `\(1\) First`, `\[Alt+F4\]`), so the rules take only what reads as a formula and leave the rest to the escape rule:

- **Beyond doubt:** a TeX command of two letters or more, or a raised or lowered part (`x^2`, `a_1`, `x_{train}`), which between `\[ \]` also needs an equation, since `\[m/s^2\]` is a unit.
- **Never:** what a `%` hides the end of, a command KaTeX does not know unless a known one stands there with its braces (`Program Files\My_App`), pandoc's raised text (`R^2^`), code, an address, a link, a class name or a path (`App\Models`, `C:\Users`), `\d` and its like; without a command also a word of four letters or more or two words (an index and a function may have a name), and an unescaped `%`, `#`, `&`, `$`, `~` or quote.
- A `%` after a digit is a percent sign (`20% = 5`), since chat assistants leave it unescaped.
- **In a line:** anything related or added (`n = 5`, `a + b`). A bare `\(x\)`, `\(2\)` or `\(f(x)\)` counts only in a document that has a formula beyond doubt between such marks, outside its code and comments.
- **Display:** always needs a relation, a sum or one of the above, never follows a word character (`dp\[i+1\]`), and without spaces inside (`\[p<0.05\]`) counts only in such a document. A reference (`\[1-3\]`) never does.
- A blank line, the end of the list item or quote, or the same opening mark before the closing one ends the search, so it stays linear.

The data views follow the same reading (`src/data/escape.ts`): a formula in a chat message passes unescaped, and a bracket of a data value that could open one is written as an entity (`&#40;`), so it stays a bracket also in a readable view saved as Markdown. Cover: `tests/tex-brackets.test.ts`.

An author-placed `[[toc]]` stays in place; a synthesized TOC follows the first h1, or starts the document when no h1 exists.

**Typography and bare links.** The typographer makes curly quotes, dashes, ellipses, `±` and `™`, but not from what has to be typed again letter by letter: options (`--help`, `key=--value`), paths, ranges and spreads (`../docs`, `main..HEAD`, `...props`), `C++-style`, `a,,b` (`tests/words-as-typed.test.ts`). `(c)` and `(r)` stay as typed: they are list letters and clause numbers far more often than signs (`replacements` in `src/render/markdown.ts` stands in for markdown-it's rule). Of addresses without a scheme only `www.` ones become links, as `http://`; linkify's `fuzzyLink` stays off because it takes `setup.py` for a site. A link to a line of a file (`[a.ts:12](a.ts:12)`) gets `./` in front, or the sanitizer would take `a.ts` for a scheme; opening it leaves the line number off. `^[1]`, `^[2,3]` and `^[a-z]` are citations and regular expressions, not inline notes (`src/render/footnotes.ts`).

**Names of emoji.** `nameEmoji` (`src/render/emojiNames.ts`, GitHub's names) turns `:rocket:` into the emoji in the same core rule, so a heading keeps GitHub's id for what was typed (`rocket-start`). It also reads the text of raw HTML outside its code and comments (`nameEmojiInHtml`; a heading there gets the attribute too), an image's description and a callout's title. A name with a digit, colon or small letter against it (`10:100:30`, `::warning::`, `core:window:open`), an unknown one, code, a bare address and a data file (which is shown as written) stay as they are. Cover: `tests/emoji-names.test.ts`.

**Long documents.** Three steps of the parser plugins looked through the whole document, or counted from 1, once per item, so a long checklist, changelog or book took time that grew with its square. In their place: `taskLists` (`src/render/actionableGlyphs.ts`) hands markdown-it-task-lists one list item at a time; `footnotes` (`src/render/footnotes.ts`), in the app's parser and in the actionable parser, moves the notes to the end in one pass, in place of the plugin's `footnote_tail` rule; `freeSlugs` (`src/render/markdown.ts`) remembers the last number each heading text got, for the ids and for a `[[toc]]`. The HTML is the plugins' own, byte for byte. Cover: `tests/long-documents.test.ts`, which counts work, not time.

**Bold in Chinese, Japanese and Korean.** Where CommonMark leaves two neighbouring `**`, `***` or `~~` over in a paragraph with such letters (`**重要：**请`, which GitHub leaves too), `cjkEmphasis` (`src/render/cjkEmphasis.ts`) pairs them if the words between them end in a sign that closes something, or are one quotation, link, formula or path. Every other mark keeps CommonMark's rule, since footnote stars, masked names, powers, `**kwargs`, globs and a drawn-out `~~` look alike; some bold runs (`**首先，**我们`) still show their asterisks for that reason. A single `*`, `_` and other scripts keep CommonMark's rule. Cover: `tests/cjk-emphasis.test.ts`.

**Heading ID and fragment contract (#204).** One `SLUGIFY` (`src/render/markdown.ts`) feeds `markdown-it-anchor`, `markdown-it-toc-done-right` and the synthesized TOC, so a heading id, its permalink and every TOC entry are the same string.

- **ID.** The heading text trimmed, lowercased, NFC-normalised, whitespace runs joined with `-`, then reduced to Unicode letters, marks, numbers, `_` and `-`. Punctuation, emoji and invisible bidi controls drop out; precomposed and decomposed spellings of one heading share an id. An id that does not start with a letter or `_` (digit, combining mark, hyphen, or empty) gets a `sec-` prefix so it stays a plain selector start. Duplicates take `-1`, `-2` ... in document order (`café`, `café-1`). ASCII headings slug exactly as before; the only compatibility change is a heading with non-ASCII letters, whose id now keeps them (`Café` was `caf`, now `café`; `日本語` was `sec-`, now `日本語`), so an external link to the old lossy id no longer resolves.
- **Stored decoded.** An id never contains `%`. A TOC or permalink `href` carries the raw id (`#日本語`) so the fragment matches the id literally; the browser percent-encodes it when it resolves the link (the reader outline writes `#${encodeURIComponent(id)}`). Every resolver compares `decodeURIComponent(fragment)` to the id: the reader's native fragment navigation, `fillTocPageNumbers`, and Chromium's print path, whose PDF destination names are the percent-encoded UTF-8 fragment.
- **Authored ids and links.** An explicit `{#id}` is used verbatim (not normalised) and still takes part in de-duplication: in document order the first heading keeps the id and a later one, authored or generated, takes `-1`, `-2` ... An id is never empty. An authored `[x](#Café)` is encoded by markdown-it and must equal the generated id after decoding, so it is case-sensitive as before.
- **Attribute lists.** `src/render/attributes.ts` lets markdown-it-attrs see only a strict list, `{#id .class name=value name="value"}`: items separated by spaces, a class that starts with a letter, `_` or `-`, and a name that has an effect here (`id`, `class`, `title`, `lang`, `dir`, `style`, `width`, `height`, `align`, `valign`, `colspan`, `rowspan`, `start`, `reversed`, `loading`, `rel`, `alt`, `role`, `data-*`, `aria-*`; on a line of its own also a bare `reversed` and `type=a`, `A`, `i`, `I` or `1`, for ordered lists). `target` is read and dropped, without a notice. It applies at the end of a block, after inline code, an image or inline markup, on a line of its own after a list, table or text, and in a fence's info string. Every other brace is text (`/users/{id}`, `{1, 2}`, `{{x}}`, `${x}`), and `{1,3-5}` after a fence's language, with or without a space (`js{1,3}`), highlights those lines. A list that only starts a line (`{.a} and then`) is text too. The sanitizer still judges every attribute. Cover: `tests/attributes.test.ts`.
- **Authored TOC vs. h4.** Anchor ids cover h1–h4 while an authored TOC lists h1–h3, and each plugin de-duplicates among its own levels, so an h4 sharing text with a later h1–h3 takes the base slug and the TOC entry would point at the h4. `retargetTocLinks` (`src/render/buildSource.ts`) re-points each authored TOC entry to the h1–h3 heading with its text, in document order and each heading used once (unmatched entries keep their href), in the paginated source and the desktop reader.
- **Links written for GitHub.** Our ids are not GitHub's (`1. Set up` is `sec-1-set-up` here and `1-set-up` there). A `#x` link that resolves to no id and no `a[name]` is pointed at the heading GitHub gives the id `x`, before the TOC steps, in the paginated source, the reader and the embedded element (`retargetSectionLinks`). GitHub's id (`githubSlug`) keeps every space, has no prefix, and repeats are counted over h1 to h6 and raw HTML headings together, and a number another heading's id already ends in is passed over, as github-slugger does. Letter case, percent-encoding and emoji variation selectors do not matter. A link that resolves, `#top`, and a link no heading answers stay as authored. A heading without an id gets an empty `<span id>` inside it, never an id of its own, so contents lists and the outline do not change. Where the page text no longer gives the id (`--` shown as a dash, a formula, a footnote number), the parser leaves it on the heading as `data-github-slug`.
- **Footnotes.** Unchanged: `transformFootnotesToInline` renames the note (`-footnote-N`), never a heading.
- **Property names.** DOMPurify strips an id that is a property name of `document` or a form (`links`, `title`, `method`). `sanitize.ts` gives it back to `h1` to `h6` only: named access on `document` and on forms never returns a heading. Every other element, and any `name`, stays stripped. A heading id can stand in for an undefined `window.<id>`, as any other heading id already could; the app reads no such global.

Cover: `tests/github-text.test.ts` (links written for GitHub), `tests/heading-ids.test.ts` (slug matrix, duplicates, TOC and permalink agreement, `fillTocPageNumbers`), `tests/e2e/unicode-headings.spec.ts` (shown TOC page numbers and the Print PDF's link destinations via `tests/helpers/pdfLinks.ts`), `tests/desktop-e2e/unicode-headings.spec.ts` (reader TOC and outline navigation). The raster Download PDF carries a link annotation over each web, mail and section link (`src/export/links.ts`, `tests/export-links.test.ts`, `tests/e2e/raster-links.spec.ts`).

**Pictures for one theme.** `settlePictures` (`src/render/sanitize.ts`) turns a `<picture>` with a `prefers-color-scheme` source into two images, and marks images whose address ends in GitHub's `#gh-dark-mode-only` or `#gh-light-mode-only`. The classes `theme-light-only` and `theme-dark-only` hide the other one in the reader (`document.css`), so the app's theme decides and a change of theme needs no render; `buildPaginationSource` drops the dark one, because the paper is light. Per theme the first source in a format the reader loads is taken; a source for narrow windows (`max-width`) goes after the image itself, except where it is the only dark file; a negated or listed media query names no theme. A relative `source` or `srcset` is dropped without counting as blocked, like a relative `src`; a remote one still counts. Cover: `tests/theme-pictures.test.ts`, `tests/desktop-e2e/workspace-images.spec.ts`.

**Raw HTML before the sanitizer.** `settleRawHtml` (`src/render/rawHtml.ts`) edits the raw HTML tokens just before `renderMarkdownTokens` renders them. A tag that takes what follows with it when left open (`title`, `textarea`, `style`, `script`, `xmp`, `iframe`, `noembed`, `noframes`, `plaintext`, `template`, `select`, `video`, `audio`, `noscript`) and an opening `<!--` are shown as text when nothing closes them, instead of hiding the rest of the document. In prose the closing tag must be in the same paragraph; in an HTML block it may come in a later block, unless the same tag opens again first. The comment a notebook view writes before each cell stops that: a tag is closed in its own cell or shown as text. Closed ones behave as before. A tag cut off in the middle (`<div class='card`, then a blank line) is shown as text too, with the opening tags after it in its HTML block. Closed comments are taken out here, because DOMPurify drops a paragraph or `<pre>` that holds both a comment and text like `<b>`. It is not a security step: the sanitizer still sees the whole result. The pass stays linear in the file's size. The security notice counts everything the sanitizer removed except comments; `sanitize.ts` has the parser start inside the body, so that a `<script>` or `<style>` opening the document is counted too and a `<frameset>` there cannot replace the body. Cover: `tests/raw-html.test.ts`.

**Words in angle brackets.** Before that, a tag in prose without `=` that can only be words is shown as text (`showPlaceholders`): one whose name is no HTML element and that is not closed (`git push <remote>`, `Array<T>`, also `<your-name>` alone in its block), a known one that nothing closes further down (`Notes on <details>.`), an element that shows nothing without attributes (`<source>`), and a part of a table or list of options outside one. Tags that work unclosed (`<br>`, `<p>`, `<li>`), a line that starts with a known block tag (`<details> is …`) and names inside an open `<svg>` or `<math>` stay markup. Cover: `tests/words-as-typed.test.ts`.

**Right-to-left text.** `applyDirection` (`src/render/direction.ts`) gives blocks a direction once per render, at the end of `buildPaginationSource` and of the reader's markup. It follows `dir="auto"`: a block runs the way its first letter does, and a list, quote or table the way its first letter inside does. The result is written as `dir="rtl"` or `dir="ltr"`, only on a block that differs from what surrounds it, and a document without right-to-left letters is returned untouched.

- **What decides.** Code, math and drawings are skipped, so a sentence that starts with a command follows its words (`dir="auto"` would count the command). A callout goes by its text, not by its title, and the title the app adds ("Note") follows the callout. The contents run one way as a whole; an entry only orders its own words. A `dir` in the document wins for everything inside it.
- **Containers stay left to right.** Paged.js finds overflow in columns that follow each other to the right (`left >= bounds.right + gap`), and compares words in reading order, so `dir` goes on blocks inside the page content, never on a page, `.doc` or the notes area. Paged.js moves a note to the page foot, where it inherits nothing, so a right-to-left note always carries its own `dir`.
- **CSS.** `document.css` and `reader.css` use logical properties for what follows direction (list and quote indents, bars, task boxes), which paint exactly as before in left-to-right text. Do not use `:dir()`: the production build rewrites it to a list of `:lang()` guesses. Code, math and SVG are held left to right inside such blocks. A table cell that runs against its table keeps the table's side, so columns stay lined up.
- **Download PDF.** html2canvas-pro draws list markers at the left of every item, so `paintRtlListMarkers` (`src/export/rightToLeft.ts`) writes disc, circle, square and decimal markers into the clone where the browser has them; other kinds (`type="a"` in raw HTML) still come out at the left. It also mirrors brackets drawn as words of their own, so `markLatinRuns` marks runs such as `Windows (x64)` as left to right there. A section's `<summary>` is a list item to it too, whose triangle it wrote as a number ("1."), so `paintSectionMarkers` (`src/export/download.ts`) makes it a plain block in the clone that starts with the triangle as text, as wide as the browser's own.
- **Editor.** The textarea and its backdrop both take `unicode-bidi: plaintext`, so each source line runs by its first letter in both, and the search cue's mirror copies it. `Editor.ts` turns this on only while the source has a right-to-left letter and is short enough to be coloured (`HIGHLIGHT_MAX_CHARS`): on a 12 MB line it made the layout take over a minute.

Cover: `tests/direction.test.ts`, `tests/e2e/right-to-left.spec.ts`, `tests/desktop-e2e/right-to-left.spec.ts`.

`transformFootnotesToInline` allocates one retained float per note. It preserves the original ID unless occupied outside the removed endnote section, then allocates a collision-free `-footnote-N` suffix. Every citation, including repeats, is rewritten before the single-float guard. Never rename a heading to make room for a note.

Paged.js replaces a floated note's ID and retains its source identity in `data-id`. `repairFootnoteLinks` maps `[data-footnote-marker][data-id][id]` back to those generated destinations. Only citation hrefs change; generated IDs, unrelated links, unmatched references, page geometry and counters stay untouched. The repair is idempotent.

**Note boxes of other tools.** `src/render/callouts.ts` maps the kinds of Obsidian, Docusaurus, VitePress, Quarto and MkDocs onto the callout colours (`example`, `quote`, `cite` and `details` have the grey one) and holds the rules for `:::kind[Title]{…}`, for `!!! kind "Title"` and for the line of `> [!kind] Title`, which becomes a paragraph before its words are read; the app's parser and the actionable parser both install them, and `githubAlerts` dresses the box. Every title is a paragraph of its own whose Markdown is formatted, but raw HTML in it stays text and it holds no control; Quarto takes a heading that comes first for the title. MkDocs' tabs are grey boxes. The marks of a wrapper without a look (`::: {.column}`, `::: code-group`) go when it is closed, and its content is read in place; an unknown name stays as typed. A quote's marker in capitals without a fold sign is GitHub's, so text on its line stays text (`> [!NOTE] text`); any other spelling is Obsidian's and that text is the title. A folded box is shown open. An unknown kind stays as typed. In a data file's view `!!!`, tabs and wrappers are off, since its text is escaped for indented code, and a title shows as it is written. Cover: `tests/callouts.test.ts`, `tests/github-alerts.test.ts`.

**The name of a code block.** `codeTitle` in `src/render/codeLabels.ts` reads `title=`, `filename=` and `file=`, VitePress' `[config.js]` and `ts:src/app.ts`; the fence rule writes it into `data-title` of the `<pre>`, and `shiki.css` shows it with `::before`, so it is no part of the code that is copied or searched, and a block that runs on over a page does not repeat it. Off in a data file's view. Cover: `tests/code-labels.test.ts`, `tests/e2e/fence-attributes.spec.ts`.

**Which notes float.** Only a note of plain paragraphs moves to the foot of its page (several are joined with line breaks), and only when the text itself cites it. The float is a span inside a paragraph, so a note with a list, table, code or quote stays whole in the end-of-document notes section, as does one cited only in a heading or in another note. Every note keeps its markdown-it number: a float carries `counter-set: footnote-marker N`, because Paged.js only counts floats, and what stays carries `<li value="N">` (and is renamed in the same way when a heading has its id). Contents and outline entries use `headingText`: all words of a heading, links included, without footnote numbers. The HTML parser takes a citation out of its `<sup>` in a heading or inside a raw HTML link, so whoever looks for citations also needs `a[id^='fnref']`. In the section each further paragraph of a note has its own line, and markdown-it's `hr.footnotes-sep` is never shown. Cover: `tests/footnote-content.test.ts`, `tests/e2e/pagination-completeness.spec.ts`.

## 5. Export ownership and source saving

Raster progress and outcomes live in the direct `#app > #export-status` shell row,
outside the hidden preview and scrolling toolbar. `ExportState.pdf` exposes
Preparing, completed-page Rendering, native Saving, browser Downloading and
Canceling/Saved/Download requested/Canceled/Export canceled/Failed outcomes. The mounted polite atomic
`#export-status-live` announces the first page and quarter milestones (at most five
progress messages); the visible count updates for every completed capture. A native
save is successful only after its destination settles; jsPDF browser handoff says
“PDF sent to your browser. Look in its downloads.”, which does not claim disk persistence. The visible failure
reason is text-only and capped at 180 characters; the existing fatal card keeps its
full detail. Status updates do not change focus, source selection/scroll or page
identity. The strip is excluded from print/capture, and selectors are scoped to the
shell so an authored `#export-status` heading remains printable. A Cancel control
(`App.cancelPdfExport`) is offered only while Preparing or Rendering; it keeps the lease until the
renderer settles (`cancel-requested`), then reports `export-canceled`, never a failure. A per-page
progress budget (`PDF_PAGE_STALL_MS`) stops a stalled capture and points to Print. See
`RASTER_OFFLINE_CAPTURE.md` "Bounded cancellation", `EXPORT_STATUS.md`,
`tests/e2e/export-status.spec.ts` and `tests/e2e/export-cancel.spec.ts`.

On the web page the document title is the open document's name and the app's (`src/app/pageTitle.ts`), and between `beforeprint` and `afterprint` the name alone, without its extension, because browsers suggest the title as the PDF's file name. Vector `exportViaPrint` remains primary. Raster `exportPaginatedToPdf` remains a best-effort fallback, one canvas per existing page. Keep print sheets dark-on-white, html2canvas logging disabled, and task checkbox pseudo-elements off form controls. Foundation section 5's rendering constraints still apply.

Raster normalization changes only html2canvas's disposable clone. Remove the preview's ancestor scale/envelope and reveal the copied sheet. Restore authored SVG visibility declarations after the cloner has inlined computed hiding from Markdown-only mode; explicit author hiding must remain hidden. Materialized TOC leaders retain an automatic flex width so copied used widths cannot wrap titles and reflow the page. Capture styled task checkboxes as static spans with their computed paint, bypassing the renderer's native-control painter. The embedded tick SVG has intrinsic dimensions for canvas resizing. The live sheet, controls, transforms and document source remain untouched.

Each capture's clone holds only the page it draws. The other sheets stay in it as empty boxes of their fixed size, and the source pane's text is left out, so positions, page counters and sibling selectors are as in the whole document. Where raw HTML can tie pages together (an inline `counter-*` style, a `url(#…)` filter), every clone holds the whole document instead. `src/export/pageImage.ts` packs the canvas's pixels straight into the PDF's image stream, without loss; jsPDF's own PNG path remains for browsers without `CompressionStream`. See "What a page costs" in [RASTER_CAPTURE.md](RASTER_CAPTURE.md).

Offline capture qualification is tracked in [#174](https://github.com/Chris0Jeky/MDviewer/issues/174) and [#178](https://github.com/Chris0Jeky/MDviewer/pull/178). It requires actual saved-PDF pixels and damaged controls after service-worker control and a failed uncached network probe are established. The earlier 2.5.2 containment pin alone does not establish offline pixel fidelity. See [Offline raster capture](RASTER_OFFLINE_CAPTURE.md) for exact-head evidence and remaining gates.

The raster adapter requires html2canvas-pro 2.6's synchronous mount contract: `html2canvas()` creates its clone Document in the supplied `iframeContainer` before returning its promise, while resource events and `onclone` run later. Each capture gets a fixed, zero-size container marked `data-html2canvas-ignore`. Immediately after calling the library, the adapter observes load/error events for every enabled, non-alternate linked stylesheet with an `href` in that owned iframe. A non-null `link.sheet` does not prove success: Chromium can retain a sheet after a failed request. Empty CSS and sheets with inaccessible rules remain valid after an observed load; the adapter never reads `cssRules`.

At `onclone`, the adapter verifies the observed Document and required link identities, then awaits their recorded outcomes before normalization. These promises resolve outcomes instead of rejecting early; a recorded failure rejects only inside the awaited callback. The library's stylesheet wait also settles on error, timeout or sheet polling, so its callback can precede a queued load/error event. Pending outcomes retain their ten-second deadline from observation at mount; entering `onclone` never restarts that wait. After CSS succeeds, the adapter normalizes and reveals the clone, forces layout, then starts a fresh ten-second font deadline and awaits `document.fonts.ready`; any font with error status also rejects the capture. Upstream font/image waits precede the callback and the whole export has no total timeout. A failure saves no PDF. An outer `finally` removes the owned container, frames, listeners and timers even if the library fails outside `onclone`; unrelated iframes remain untouched. A missing/unobserved callback fails closed. See `docs/PDF_VISUAL_REGRESSION.md` for the 2.6 compatibility regression and source references.

When the source reports `navigator.onLine === false` and has an accessible service-worker controller, `offlineCapture.ts` prepares an empty controlled `srcdoc` destination before cloning, with a ten-second navigation deadline. Chromium's initial `about:blank` frame does not inherit the controller in the observed production run. The offline path omits exact source stylesheet links from that temporary frame, then adopts the cloned root into the verified destination during `onclone`. Fresh links preserve their original positions among source inline head styles, ahead of renderer-appended adopted styles; generated pseudo styles remain in body. Source link attributes/order and clone ownership must still match the plan. Real final-document load/error events are observed in the same task as insertion and use the same fail-closed CSS/font gates. The source base URI and asset URLs are retained. This is scoped to same-origin app CSS linked directly from head, not a generalized shadow-DOM adapter. Online capture and desktop documents without a controller retain the original route; arbitrary initial failures are never retried through this path. No worker policy, document persistence, export API or print routing changes.

The fallback paints Paged.js's default native decimal footnote `::marker` as absolute text inside the cloned note, retaining the space already reserved by the native marker. Numbers come from repaired citation targets across the paginated stack, including repeated references and double digits. Continued fragments and explicit custom/hidden markers are left alone. Temporary zero-size probes measure the actual first-line baseline, including tall inline content, and are removed before capture. Both probing and final paint must preserve the note box and original content rectangles; otherwise capture rejects with the Print fallback. Generated IDs, counters, live footnotes and primary Print output remain unchanged.

**Replacement for the old flush-only export contract:** each public export captures `{ doc: copy of id/name/text or null, settings: copy }` synchronously when requested, before joining the queue. `withRenderLock` flushes pending preparation and owns the host until the entire export settles. Later renders, switches and closes queue behind it. Each lease seals the coalescing batch so later requests cannot cancel preparation on its earlier side.

Inside the lease, App compares the completed snapshot's id, name, text and reflow settings to the captured input. A matching snapshot is reused. Otherwise App runs the exact captured input through the normal pipeline under the lease. It must not re-read mutable editor input as the export request. Successful pagination publishes the exportable snapshot. Starting newer preparation invalidates that eligibility; retained older pages can remain readable after failure but cannot masquerade as current output. Both export paths release ownership on success or failure. Do not call scheduler flush from inside a lease.

Closing the final document calls `teardownPagination`, removing injected Paged.js styles and sheets. A close during export is processed after capture finishes.

`downloadMarkdown(name, text): void | Promise<void>` exports the exact captured text with a portable Markdown filename. The web path removes its transient anchor and revokes its Blob URL after download initiation. The native destination returns a promise that the source-save action awaits (§14). This explicit Save Copy does not adopt an original-file binding, clear the dirty baseline, persist a session or disable navigation protection.

## 6. File tree and ownership

The foundation section 6 tree remains the map for unchanged modules. These current seams are added:

| Path | Owner and responsibility |
| --- | --- |
| `src/paginate/footnoteLinks.ts` | Generated destination repair, called only after preview resolves |
| `src/export/footnoteMarkers.ts` | Clone-only default footnote numeral paint and baseline/layout preservation |
| `src/export/rightToLeft.ts` | Clone-only list markers and Latin runs of right-to-left text |
| `src/render/direction.ts` | `dir` on the blocks that need it, once per render |
| `src/export/offlineCapture.ts` | Offline controller predicate, owned `srcdoc` destination, source CSS-order plan and clone adoption |
| `src/export/markdown.ts` | Exact source download and portable filename |
| `src/export/hyphens.ts` | Clone-only line breaks and hyphens in the words the browser hyphenated |
| `src/app/reloadGuard.ts` | Native navigation guard and one explicitly accepted update reload |
| `src/ui/UpdatePrompt.ts` | Recoverable activation/readiness/reload presentation state |
| `src/ui/DocumentShortcuts.ts` | Ctrl/Cmd+O and Ctrl/Cmd+S adapter over the existing document buttons |
| `src/styles/workspace.css` | Screen toolbar hierarchy, disclosure, session row and preview envelope |

`App.ts` remains the only render/export orchestrator. `state.ts` owns the scheduler lease. `main.ts` connects the service-worker plugin and native readiness notifications to UpdatePrompt and App's reload decision, and mounts document keyboard shortcuts after the toolbar exists. UI modules do not paginate directly.

## 7. Module API (pinned signatures)

Unchanged exports retain the signatures in foundation section 7 and its section 12 workspace additions. The following are the current additions/replacements. `Settings`, `Doc`, `App` and imported library types mean their actual project types.

```typescript
// src/app/state.ts: DocStore additionally supports atomic imports
addBatch(docs: readonly Pick<Doc, "name" | "text">[], activate?: boolean, position?: DocumentPosition): Doc[];
// Defaults to selecting the first added document; false preserves the current selection.

// src/app/state.ts: adds to the existing scheduler surface
export interface RenderScheduler {
  schedule(reason: RenderReason): void;
  flush(): Promise<void>;
  withRenderLock<T>(task: () => Promise<T>): Promise<T>;
  readonly isPending: boolean;
}

// src/paginate/footnoteLinks.ts
export function repairFootnoteLinks(host: ParentNode): void;

// src/export/download.ts
export type PdfExportResult = "saved" | "download-requested";
// FallbackPdfOptions additionally accepts onSaving?(destination: "native" | "browser"): void;
// exportPaginatedToPdf now returns Promise<PdfExportResult>; native cancellation rejects SaveCanceled.
// FallbackPdfOptions additionally accepts signal?: AbortSignal (#201): checked before each page, before
// assembly and before the save handoff; it rejects with signal.reason, only after the renderer settles.
// src/export/destination.ts: ExportCanceled is the user-cancel abort reason (distinct from SaveCanceled).

// src/export/markdown.ts
export function markdownFilename(name: string): string;
export function downloadMarkdown(name: string, text: string): void | Promise<void>;

// src/app/reloadGuard.ts
export interface ReloadGuard {
  tryReload(): boolean;
  destroy(): void;
}
// ReloadActions is module-private; this structural shape documents the optional seam.
export function installReloadGuard(
  hasWork: () => boolean,
  actions?: { confirm(message: string): boolean; reload(): void },
): ReloadGuard;

// src/ui/UpdatePrompt.ts
export interface UpdatePromptController {
  notifyReady(): void;
  destroy(): void;
}
export interface UpdatePromptOptions {
  applyUpdate(): void | Promise<void>;
  requestReload(): boolean;
  activationTarget?: EventTarget;
  onDismiss?(): void;
}
export function mountUpdatePrompt(options: UpdatePromptOptions): UpdatePromptController;

// src/ui/DocumentShortcuts.ts: returns an idempotent teardown function
export function mountDocumentShortcuts(root: HTMLElement): () => void;

// src/app/themeColor.ts: browser chrome tracks the screen theme, never the PDF
export const THEME_COLORS: Record<ScreenTheme, string>;
export function themeColorFor(theme: ScreenTheme): string;
export function syncThemeColor(theme: ScreenTheme): void;

// Replacement for the foundation's input rejection callback: one call per batch.
// Files are decoded as the reader does it (`decodeText`, src/desktop/hosts/codec.ts): UTF-8 and UTF-16 with a
// byte order mark. Anything else is refused as `undecodable`, never opened with letters lost.
export function installInputHandlers(store: DocStore, opts: {
  onReject(names: string[], tooLarge: string[], unreadable: string[], undecodable: string[]): void;
  onLargeFile(bytes: number): Promise<boolean>;
  onTooLarge?(name: string): void;
}): () => void;

// src/ui/Banner.ts: render warnings and ingestion notices have separate lifetimes.
export interface BannerController {
  warn(warnings: RenderWarning[]): void;
  notice(warnings: RenderWarning[]): void;
  fatal(msg: string): void;
  clearFatal(): void;
  clear(): void;
}

// src/app/App.ts: category-specific messages for one skipped-file batch.
export function skippedFileWarnings(
  rejected: string[], tooLarge: string[], unreadable?: string[], undecodable?: string[],
): RenderWarning[];

// src/app/App.ts: additional public method; other public signatures unchanged
// App.reloadForUpdate(): boolean
```

`paginate(source, css, host, stale?): Promise<PagedFlow>` takes an optional `stale` check (the App passes its token check or the scheduler's `superseded()`): once it is true after a failed audit, no recovery layout starts and it throws `PaginationSupersededError` after teardown (#242). It calls `repairFootnoteLinks` between awaited preview and returning the flow. `CanvasController` signatures are unchanged. Snapshot capture and export preparation are private App details, not new global hooks.

File picks/drops report unsupported types (naming the kinds that do open), hard-cap refusals and failed local reads separately in one callback. Declined soft-cap confirmations remain silent. App sends these messages (and paste/editor hard-cap refusals) to `BannerController.notice`. The latest ingestion batch stays visible across render completion, reflow and closing the last document until the user dismisses it or another ingestion notice replaces it. `warn` replaces only render warnings; `clear` clears render warnings and fatal errors while retaining ingestion notices. `clearFatal` hides and empties only fatal feedback, preserving both warning categories. A successful raster save invokes it before releasing the export lease; a canceled or failed save does not clear existing failure feedback. Dismiss clears both warning categories, including notices dismissed during an asynchronous render. Long render-warning lists may be summarized, but ingestion details always remain explicit. Feedback stays outside the paginated/exported document. Cover: `tests/input.test.ts`, `tests/app-ingestion-notices.test.ts`, `tests/e2e/empty-error.spec.ts`.

Fatal feedback stays visible and actionable in Markdown-only mode while the preview and paged stack remain hidden and measurable. Showing a fatal error returns only the canvas scroll position to its origin instantly, restoring its prior scroll policy; it does not change view mode, Markdown text, or the source editor's selection and scroll. The error card remains excluded from print and capture. Recovery coverage: `tests/app-export-lifetime.test.ts` and `tests/e2e/raster-styles-ready.spec.ts`.

Each file pick/drop appends its accepted documents in one store notification and selects the first accepted file only while that request still owns the editor context. Newer file/paste requests, active-document changes (including switching away and back) and text edits invalidate that selection right. Superseded reads still append documents passively; unchanged active text leaves the editor's caret, focus and native undo intact. Teardown aborts further reads/confirmations in a batch and ignores pending file/paste completions and notices. An already-started `File.text()` may settle without mutating the destroyed app. Coverage: `tests/input-race.test.ts`, `tests/state.test.ts`, `tests/e2e/input-race.spec.ts`.

## 8. DOM IDs and CSS cascade

Existing IDs and named contracts stay in `src/app/dom.ts`; Paged.js-owned names must never be renamed. `workspaceAction` styles source New/Open/Save buttons and distinguishes them from `exportPrimary` and `exportSecondary`, which remain PDF-only control identities.

Import order in `main.ts` is **app → editor → preview → document → workspace → print → shiki → pwa**. Workspace styles are chrome, not document typography. Print overrides the screen envelope, and the generated Paged.js stylesheet remains independent.

The primary toolbar row contains identity, optional desktop New, Open, View, Screen and PDF actions. A native `details`/`summary` groups document formatting. The web entry starts it expanded above 760 px and collapsed at narrower widths. The experimental Windows desktop starts it collapsed at every width to preserve writing space. Escape closes it and returns focus to its summary without resetting settings. The local-session row explains the document lifetime and provides Save Markdown. The active filename is visible even with one document. Controls remain reachable at narrow widths: at widths up to 760px the primary row is a single-row horizontal strip (no wrap; swipe/focus scrolls controls into view) so the toolbar stays compact and the preview keeps its height. Cover: `tests/e2e/responsive-toolbar.spec.ts`.

Above 760px the open panel puts its name at the left and the controls beside it: one row from about 1280px with the usual UI fonts, wrapping beside the name below that or with a wider font. At every width the labels Code and Size are short, each control keeps its full accessible name, and Margins is a `<select>`. On a laptop the session strip is one line. Below 1500px its `.workspace-shortcuts` legend is visually hidden (still read by a screen reader) and is the tooltip of the "Local session" chip. Cover: `tests/e2e/layout-row.spec.ts`.

`DocumentShortcuts` requires exactly one direct `button[data-document-command="open"]` in `.workspace-actions`, one `button[data-document-command="save"]` in `.workspace-session`, and the session's `.workspace-privacy` hint host. An optional unique `button[data-document-command="new"]` in `.workspace-actions` adds desktop New. Missing required or ambiguous controls are an explicit mount error; styling classes do not determine routing. Shortcuts call these existing buttons synchronously; they do not duplicate creation/input/download logic. Ctrl/Cmd+N creates a document when supplied (no hint offers it in a browser tab, which keeps that key); Ctrl/Cmd+O opens Markdown; Ctrl/Cmd+S saves current source. A `.workspace-shortcuts` hint, button titles and `aria-keyshortcuts` expose the available actions. At viewport heights up to 600px, opening Format hides only this redundant key legend to retain usable source space with both Find and Format open; the memory warning, document count, Save action and every command remain visible. Closing Format restores the legend. Already-handled events, IME composition, Alt/Shift, unrelated keys and combined Ctrl+Meta remain untouched. Matched disabled/repeated events are prevented without clicking, so browser Save never downloads app HTML in the empty state. Teardown removes the listener/hint and restores attributes; detached roots are inert. `main.ts` owns the lifetime and registers HMR disposal. Tests: `tests/document-shortcuts.test.ts`, `tests/e2e/document-shortcuts.spec.ts`.

## 9. Persistence and navigation

`SessionPositions` holds at most 64 LRU entries of source selection/direction and
source/preview/reader scroll coordinates, keyed by document ID. It stores no source,
DOM nodes, undo history or disk/browser state. `DocStore.beforechange` captures the
outgoing identity before append, switch or remove; close prunes that entry and the
single Undo Close snapshot may transfer its coordinates to a fresh restored ID.
Same-ID selection and inactive imports do not trigger pagination. Desktop mode
handoffs transfer coordinates explicitly between owners, including failed-return
recovery, without loading the editor or paginator during reader navigation.

Previous/Next buttons and the native picker remain keyboard reachable. Windows/Linux
use Alt+Shift+P/N for previous/next and Alt+Shift+D for the picker, with visible hints
and `aria-keyshortcuts`. Apple platforms leave these Option chords unbound, preserving
native text entry and selection. Composition, handled events, held-key repeats,
detached/hidden/inert controls and disabled selection cannot navigate. Duplicate
filenames receive ordinal picker labels; identity never comes from the label.
Source restoration clamps UTF-16 offsets and browser scroll geometry in a fresh
textarea; preview positions restore only after the corresponding identity renders.
See `SESSION_NAVIGATION.md`, position/navigation units and both production
`session-navigation.spec.ts` suites. This is session navigation, not persisted recents.

Settings persist under `mdviewer.settings.v1`. A change writes only the settings it changes over what is stored at that moment (`saveChangedSettings`), so two tabs do not undo each other; an open tab keeps showing its own until it is reloaded. While nothing is saved, `loadSettings` takes light or dark from the system, as the first paint does (the script in `index.html`, `src/desktop/first-frame.css`; `tests/head-contract.test.ts` holds the script and `loadSettings` together). The approved SDK keys are the separate exception described in §1. On Windows `library.json` and on the browser host the IndexedDB handle store `mdviewer.library.v1` (`src/desktop/hosts/handle-store.ts`) keep library metadata and handles/session entries only, never content. The opt-in Windows document index `index.db` keeps paths, sizes, times, titles, content hashes and a contentless word index with each word's position, never a copy of the text (`DOCUMENT_INDEX.md` rule 5). Open document bytes, latest-close recovery, source-download state and export snapshots remain in memory; the recovery writer (`src/desktop/recovery/writer.ts`) additionally keeps copies of unsaved text unless turned off: in the native folder on Windows (§14), in IndexedDB on the web app (`src/app/recovery.ts`) and the web shell (`docs/design/WEB_RECOVERY.md`). The embed keeps none. `DocStore.isUnsaved` decides for the web app: text that differs from the file it was opened from, or that was typed, pasted or recovered. An accepted update reload first stores what is waiting, for at most three seconds. Explicit user-selected saves/exports write their requested files and add no other automatic document-content storage. Preserve validation/clamping for view mode, split ratio and title-page settings described in foundation sections 9 and 12. Preserve the pristine-sample exemption in `hasProtectableWork`; modifying the sample restores protection.

Worker activation and document reload are distinct. UpdatePrompt remains dismissible during activation; it recovers after failure or timeout. A cancelled reload can be retried without waiting for a second controllerchange. Dismissal removes owned listeners/timers and invalidates queued activation work. Plugin and native readiness converge idempotently; another tab's activation is not consent to reload this one.

`onNeedReload` explicitly suppresses vite-plugin-pwa 1.3's own reload because the legacy reloadPage argument is ignored. App refuses update reload during export. Otherwise ReloadGuard checks current work immediately before navigation and requires explicit confirmation when work would be lost. Positive confirmation bypasses native beforeunload for that single navigation only; the bypass expires and is cleared if navigation throws. Cancellation leaves normal protection armed. Where recovery copies are on, the prompt says the unsaved text is offered again; if storing it then fails, takes over three seconds, or another tab has turned recovery off, the guard asks once more before the reload. The page stays protected during that wait.

## 10. Testing and evidence

Keep foundation section 10's unit/real-browser distinction. Added regressions cover note target uniqueness after actual pagination, heading collisions, queued edit/close export races, metadata consistency, stale-output refusal, lease failure recovery, one-shot navigation consent, update retries and late callbacks, exact Unicode source-download bytes, disclosure focus, narrow controls, zoom scroll extent, horizontal access and print reset, running-header `start` semantics over pushed content, and titlePage page-1 chrome (`tests/e2e/running-header.spec.ts`).

`tests/e2e/raster-visual.spec.ts` checks independent RGB/ink expectations in the actual downloaded PDF, including HSL, a filter chain, linear/radial gradients, SVG transforms and intentional hiding, stacking, syntax colors, math, table/TOC content, and task checks. The production run deliberately delays only the clone's linked CSS and verifies the delay occurred. `raster-styles-ready.spec.ts` rejects clone CSS twice in Split and Markdown-only modes after scrolling a long preview, checks visible error/Reload geometry before interaction, no download or retained iframe, then succeeds on retry and clears the fatal card. It preserves source selection/scroll/text and view mode, keeps the hidden preview measurable, and saves failure/recovery screenshots. `raster-footnotes.spec.ts` checks numeral-only regions in a multi-page saved PDF, including repeated citations, a heading ID collision, double digits, tall inline content and a block-first note; live geometry/IDs must remain unchanged. `tests/helpers/rasterPdf.ts` follows the generated PDF's xref/page/resource/content references, requires a full-paper opaque RGB image on every page, and rewraps its PNG-predictor stream for Chromium decoding; unsupported encodings fail explicitly. Second downloads with color/code/tick or only numeral paint deliberately removed must fail the same visual criteria. `raster-cost.spec.ts` reports time and bytes per page, and compares the saved pixels with those of an export that copies the whole document for every page. This complements the zoom-state comparison in `raster-resolution.spec.ts`; it is not a general PDF renderer or a font-perfect snapshot. See `docs/PDF_VISUAL_REGRESSION.md` for reproduction and evidence scope.

Required check names remain Node 22 and 24 typecheck/lint/unit/build plus the production Chromium suite and Observatory guard. Node 24 is the supported strict-install lane; Node 22 remains a legacy compatibility probe until branch protection is updated. Chromium and deployment run on Node 24. Browser artifacts are uploaded on both success and failure. Do not weaken no-slice or export assertions to make a UI change pass.

Required tests must pass. Report the existing opt-in performance-ladder cases and their skips separately; optional measurement coverage does not replace any required gate.

`playwright.authoring.config.ts` adds a bounded production Firefox lane for native
textarea undo, source/backdrop geometry, Find/Replace, shortcuts and desktop New/
layout behavior. `authoring-accessibility.spec.ts` in both browser suites checks
accessible names/state, keyboard focus, status exposure, composition guards and
short reflow. Forced-colors mode uses native system-colored source text with the
decorative backdrop hidden, and an actual outline for Find because forced colors
can suppress translucent fills and shadows. The rule is screen-only. The lane
records actual browser versions and retains failures without retries. Synthetic
composition/paste payloads exercise application guards, not operating-system IME
or clipboard UI. See `AUTHORING_QUALITY.md`; AI-6 and #169 remain open acceptance gates, run by agent QA (owner decision 2026-11-13).

Offline capture also has real resource-loss controls: `raster-styles-ready.spec.ts` deletes the exact cached app stylesheet after the source is styled; `raster-fonts-ready.spec.ts` deletes the cached KaTeX Main-Regular woff2 after the source's corresponding font face is loaded. Each requires two no-save failures with complete iframe cleanup, restores the original cached response, and parses the actual PDF saved on retry. HTTP/memory cache is disabled so it cannot conceal the missing CacheStorage entry. The extra CDP session agrees with the context's offline emulation; the source offline hint and controller, a failed uncached request, controlled-frame resource errors, and worker-served recovery are asserted. No route supplies CSS or fonts. `raster-offline-frame.spec.ts` separately checks controller inheritance through adoption, CSS/font worker responses and a missing-cache error. That primitive proof does not replace saved-PDF pixels and damaged controls. Unit coverage in `tests/raster-offline-capture.test.ts` checks cascade order, generated styles, controller refusal, bounded navigation, inactive links and cleanup/retry. Exact-head evidence and limits are recorded in `docs/design/RASTER_OFFLINE_CAPTURE.md`.

An isolated component probe is not a production-app test. A local dependency-install failure is not a successful suite. Validation applies to the exact tested head; integration needs its own checks even when constituent heads are green. Independent latest-head review and resolved actionable threads remain merge gates.

## 11. Known risks and release gates

All foundation section 11 Paged.js, main-thread, oversize-block, fallback-raster and editor-tokenizing risks remain. The source archive provenance part of #62 is closed by the `MDVIEWER_SOURCE_ID` build labelling (a supplied release tag or archive checksum names the archive in `dist/SOURCE.txt`; runtime export fixes alone never could). #59's historical deployment-evidence inconsistency is closed; its reconciled header evidence does not close the separate AI-7 live/PWA acceptance work. Preserve the dated deployment and failure-ledger records.

**AI-6 second-engine/manual-feel, AI-7 live/PWA verification, AI-8 live Pulseboard acceptance, AI-9 production promotion, and Windows acceptance/performance #169 remain OPEN.** Hosted Chromium success does not close them. By owner decision 2026-11-13 the mechanical checks among them (AI-6, AI-7, AI-8 and the hands-on #169 boxes) are agent QA charters in `docs/qa/ACCEPTANCE.md`; AI-9 and the #169 signing decision stay with the owner. This specification makes no new deployment, Safari/Firefox acceptance, live cache-header, installed-PWA or operator-sign-off claim.

## 12. Split workspace and preview geometry

Foundation section 12 remains the detailed editor contract: mounted panes, an invisible but measurable parked canvas in Markdown mode, in-place text events, native textarea editing, synchronous backdrop freshness, matched layer metrics, glued scrolling, bounded tokenization and editor-free print output.

Workspace chrome selectors follow the mounted `#app > #workspace` parent chain;
pane, splitter and canvas rules address its direct children, and the active-match
cue belongs to the source pane's `.editor-scroll`. The app root is a direct child
of `body` on the web or the body's `#desktop-workspace` on desktop. Desktop shell
rules address the body's actual shells. These IDs are not reserved document
names: the literal 17-heading fixture in `tests/helpers/chromeHeadings.ts` retains
authored text and ordinary document flow in Split, Preview, forced colors and
print, including App, Status live, Error card and Reader shell. App feedback
lookups also target the actual canvas's direct error/live children, never a
heading inside the paginated document. Print hides only actual chrome.
Short-window Find layout matches the pane's direct search panel, never an
authored heading with the same ID. A parked canvas remains measurable and its
direct fatal card remains visible and actionable. Production web and desktop
`chrome-heading-scope.spec.ts` cases run beside the existing editor geometry,
search cue and failed-export recovery specifications.

The editor accepts `setDocument({ id?: string, name: string, text: string } | null)`;
App supplies the stable DocStore ID and legacy callers fall back to the name.
Same-document, same-text notifications preserve live selection and native undo.
A different identity fences delayed edits even when text and filename are equal;
every real identity boundary replaces the textarea to isolate native undo history.
`setDocument(doc, position?: EditorPosition)` may restore that identity's bounded
coordinates. `capturePosition()` and `restorePosition(position)` expose coordinates
without editing source or rebuilding the host; native undo remains per textarea.
The read-only `input` getter returns the current node; integrations must rebind
node listeners after a switch. App's synchronous adoption of the first typed
document preserves its node and first undo entry.

`EditorController.replaceRange(start: number, end: number, text: string,
signal?: AbortSignal, selectionAfter?: MarkdownSelection): Promise<boolean>` uses
native textarea UTF-16 offsets. The optional final selection is validated before
admission and applied only to the same editing host after its accepted command's
owned input-event sequence, with value/revision/focus fencing; reentrant input cannot redirect it. It
shares byte admission and the undo-aware insertion path with intercepted paste,
text drop and Tab. A delayed confirmation captures document identity, edit/source
revision, exact text, selection/revision/direction and focused element. Focus must
still match before commitment; document, value and selection ownership are
rechecked after focusing the source. Refusal, rejection, abortion, composition, teardown,
detachment, invalid range and unchanged replacement return false. A configured
hard limit refuses even if the host accepts; ordinary typing and small paste/drop
remain native. Abort prevents commitment but does not dismiss a host confirmation
UI or settle an unresolved host promise. Native insertText supplies the browser's
input-event sequence. The manual fallback dispatches one exact owned Event;
foreign or reentrant events cannot earn a stale final selection. Coverage:
`tests/editor-edit-safety.test.ts` and `tests/e2e/editor-edit-safety.spec.ts`.

### Source Markdown formatting

A collapsed Format disclosure beside Find exposes Bold, Italic, inline Code, Code
block, H1–H3, Link, Bullets, Numbers and Tasks. Ctrl/Cmd+B, I and K act only in the
source textarea. The labelled button group remains keyboard accessible; Escape
closes it and returns source focus. The panel wraps/scrolls within a bounded height
and uses the existing short-window measurable-preview parking behavior. Opening
controls never changes source or requests pagination; formatting stays out of print.

`MarkdownCommands.ts` produces pure UTF-16 range replacements and final selections;
`EditorFormatting.ts` applies them exclusively through guarded `replaceRange`.
Commands reject split surrogate boundaries and multiline inline code/link requests.
The exact empty-selection, multiline, indentation, toggle and placeholder rules
are pinned in `MARKDOWN_COMMANDS.md`; no parser or rich editor dependency is added.
Each accepted command makes one native undo edit in supporting engines; a native
multiline insertion can emit several input events. The manual fallback emits one
owned event and cannot supply native history. A delayed
confirmation, document switch, IME, aborted command or reentrant observer must not
modify a different host or apply a stale final selection. Coverage:
`tests/markdown-commands.test.ts`, `tests/editor-formatting.test.ts` and the real
production `tests/e2e/editor-formatting.spec.ts` Undo/geometry/keyboard matrix.

### Source Find and Replace

`EditorSearchModel.ts` owns escaped literal Unicode matching with UTF-16 offsets,
case matching, wrapping navigation and literal replacement construction. Queries
longer than 2,000 characters receive an explicit recoverable error; at most 10,000
matches are stored and a truncated set disables Replace all. Bulk UTF-8 size is
computed before allocating the replacement result, including surrogate pairs
formed across replacement boundaries.

`mountEditorSearch(pane, head, input, backdrop, options)` receives only the editor's
`replaceRange` callback and optional hard limit. Its controller exposes
`setInput(input)`, `sourceChanged(documentChanged?)`, and `destroy()`. Editor rebinds
Search after replacing its textarea, before restoring source focus. Document
changes, close and teardown abort pending replacement commitment. Rebinding removes
selection listeners from the old node; teardown removes the global shortcut.

Find opens from the source header or Ctrl/Cmd+F; Ctrl/Cmd+H reveals Replace.
Preview-only, inert, detached and composed contexts retain the host shortcuts.
Search is literal, supports Match case, and wraps through Enter/Shift+Enter, F3
and previous/next controls. Escape closes and returns to source. Navigation keeps
query focus. Delayed counting cannot replace a caret chosen after the query.
Replace all uses one native undo edit; replacement text has no substitution syntax.
It then says how many matches it replaced, until the next search, step or edit, and
puts the caret, selection and scroll back where they were in the changed text.
An accepted delayed edit or completion cannot reclaim focus after the user moves.

Closed Search does not scan source text. While open, input changes schedule a
90ms idle recomputation. `EditorMatchCue.ts` paints the active full match in one
accessibility-hidden, pointer-transparent rectangle layer while query focus stays
in Find. It measures existing backdrop ranges across syntax spans; large sources
with highlighting disabled use a temporary text-only mirror through the matched
logical line, removed immediately after measurement. Cached content-coordinate
geometry preserves the shared authored `--editor-line-height` rather than its
computed pixel serialization, which can accumulate a different row advance in
long sources. The measured
rectangles serve both reveal and paint. Scroll only translates and clips that
cache; active layout/font changes remeasure once per animation frame. Source or
query changes, close, input rebinding and destroy clear geometry and pending work.
The cue never changes source, native selection, focus or undo, and retains no
source copy after measurement. Search controls occupy their own
grid row, adapt to narrow source panes and inherit source print suppression. No
new dependencies, network traffic or document persistence are introduced.

Coverage: `tests/editor-search-model.test.ts`, `tests/editor-search.test.ts`,
`tests/editor-match-cue.test.ts`, `tests/e2e/editor-search.spec.ts`,
`tests/e2e/editor-search-cue.spec.ts` and `tests/desktop-e2e/editor-search.spec.ts`.
Native undo, source geometry and print visibility require real browser evidence.
A generated zero-width sentinel after the highlight code retains the textarea's
empty final line after a trailing newline without changing backdrop textContent;
both layers therefore have the same scroll range.
At viewport heights up to 600px, open Find temporarily gives the source the Split
workspace and hides its redundant header. The canvas remains measurable and fatal
feedback remains visible. Closing Find restores the previous split geometry;
view mode, split ratio and document layout settings are not changed or persisted.
This also keeps source text usable in the supported 560×420 desktop window.

Canvas zoom is still a paint-only transform and never a reflow key. The screen-only outer host envelope tracks the painted stack height to remove the unscaled blank scroll tail. Its width is at least the painted sheet plus gutters and viewport width so explicit 100% or 50% zoom retains horizontal access to the whole sheet. Remove the envelope before pagination. Reset height and width to auto and overflow to visible for print. Do not scale sheet layout measurements or crop exported pages.

A zero-height sticky overlay anchor keeps progress feedback in the preview viewport during deep scroll. The page chip and zoom controls retain their existing sticky behavior. Production browser tests, not jsdom rectangles, determine whether these geometry contracts hold.

## 13. Undo the latest explicit close

`src/ui/DocumentRecovery.ts` is owned by Toolbar, not a second document store or renderer. Its pinned interface is:

```typescript
export interface DocumentRecoveryController {
  closeActive(): void;
  destroy(): void;
}
export type RestoreAdmission = (doc: Readonly<Pick<Doc, "name" | "text">>) => boolean;
export function mountDocumentRecovery(
  root: HTMLElement,
  store: DocStore,
  returnFocus: () => void,
  canRestore?: RestoreAdmission,
): DocumentRecoveryController;
```

Toolbar mounts it in its own bar, delegates its Close button, and destroys it during toolbar teardown. The controller keeps only the latest explicitly closed name and exact text in memory. Another real close replaces that snapshot. Undo consumes it once and calls `DocStore.add`, yielding a fresh identity and appending to the open set without overwriting another document. Discard and teardown clear both the snapshot and filename DOM text/title. Detached or destroyed controls cannot act. The controller adds no disk/browser storage, timer or global listener; closing a document also ends its recovery copy (#197), and Undo starts a new one. Explicitly closed content is not part of the open-document navigation guard; the recovery row warns that reload or tab close clears it.

An optional synchronous admission callback runs before Undo consumes its snapshot.
Refusal leaves the source, filename and offer available for retry; a later explicit
close still replaces the offer. The ordinary web entry supplies no callback and
retains its existing restoration behavior. Desktop supplies the same open-document
count/UTF-8-byte gate used by its importer, including current edited source sizes.

The `.document-recovery` row contains `.document-recovery-status`, `.document-recovery-name`, `.document-recovery-action` buttons and `.document-recovery-hint`. It is hidden without recovery and in print. Names use text nodes, full titles and narrow-screen ellipsis. Recovery buttons must not borrow the `data-document-command` identities used by New/Open/Save. Close focuses Undo; Undo/Discard return focus to the editor when visible, the active-document selector in Preview-only mode, or Open when no document remains. View mode does not change.

Store notifications continue through App's existing render scheduler and export leases. The pipeline and DocStore signatures are unchanged; App's optional desktop admission hook is described in section 14. Coverage: `tests/document-recovery.test.ts`, `tests/e2e/undo-close.spec.ts`, and `tests/e2e/undo-close-lifetime.spec.ts`. The test-first baseline run 36192170082 failed exactly the three missing-Undo assertions while 83 existing browser tests passed. Final-head CI and independent review, not this baseline, determine readiness.


## 14. Experimental Windows reader

Owned Save (`Ctrl+S`) and Save As (`Ctrl+Shift+S`, plus workspace **Save** / **Save As**
buttons, `data-desktop-command`) run from reading view and the workspace when the
native host is present; the browser build of the desktop entry keeps today's keys.
`DesktopDocuments.saveTarget()` captures the active document's text, stable logical `key`
(survives mode transitions) and binding; `byKey()`/`byToken()` resolve an open document across
modes and Save As, while `completeSave()` applies a `saved` completion only to the same still-open document
(baseline = captured text, newer edits stay dirty, Save As renames through
`DocStore.rename`). Unbound documents go to Save As. Closing a bound document calls
`release_document`; mode transitions never do. Save Markdown remains the copy.

Links and images (S6 native half): `src/render/sanitize.ts` keeps a relative image `src` as an
inert `data-local-src` without counting it as blocked, so a kept local image raises no security
warning; only scheme or leading-slash image references are removed and counted. The desktop
reader fills those through `native.readAsset` as blob URLs (revoked on the next render), using the
shared loader `src/desktop/localImages.ts` (`LocalImages`: typed images only, 100 images and
200 MB held per owner, a failed read remembered until a folder grant). A local image that is not
loaded, for whatever reason, is hidden and followed by a boxed `.missing-image` text with its alt text,
path and reason (`src/render/missingImage.ts`), in the reader and, before measuring, in the pages; in a
heading only its alt text says so. A path over 100 characters gives its file name, cut there too. An image
that loads later loses the box and any alt text put there with it. Images that load are untouched.
Document clicks on relative links and `@path` imports call `native.openRelative`; web links keep
`open_external`. Any other link (one that starts with a slash, `mailto:`, `file:`, one with a user name
or password) stays closed, and the notice says what it is and what to do instead. `navigate.back` / `navigate.forward` (Alt+Left/Right) step through documents
reached by links or the picker, each at the place that step was left at, after the jumps made inside the PDF on screen
([PDF_WORKBENCH.md](PDF_WORKBENCH.md), "Links and bookmarks"). A relative link with a `#section` goes to
that section once its document is painted, also when the document is open already or is the one with the link
(`goToSection`): the lookup is `retargetSectionLinks`, closed `<details>` around the section open, and a link to it is
then followed so focus and the address move as for a link inside the document. A section that is not there is named in
the notice, and the document stays where it would open. A line link (`#L40`) is no section: relative links open Markdown
only, and the reader has no "go to line". Proof: `tests/desktop-links.test.ts`, `tests/webhost-e2e/folders.spec.ts`. The paginated workspace loads the same local images through its
own `LocalImages`, passed to `App.init` as `localImages(docId, root, stale)`: `runPipeline` calls
it after `stampAtomicBlocks` and before `awaitFontsAndImages`, so pagination measures the loaded
images and the PDF holds what the reader shows. It maps the App doc id to that document's own
binding token and calls the same `read_asset`, so it has no wider file access than the reader;
a document with no file of its own (a new one, say) shows none. Its URLs are revoked when
the workspace closes. A Save As that moves a workspace document to another folder calls
`App.invalidateRender()` (drop the completed render, schedule a new one), so the pages and any
export use the new folder's images. Proof: `tests/desktop-e2e/workspace-images.spec.ts`,
`tests/desktop-local-images.test.ts`.

Session restore (S7): after the first launch drain, `native.session.restore()` reopens the last
session's bound files (focus stays with launch files; unreopenable files are summarised in one
notice). `recordSession()` sends the open bound tokens, coalesced (500 ms, deduplicated) and never
during a mode transition. When the shown document is not the first of them it goes along as `active`; the restored
batch names it again (`OpenBatch.active`), and it is shown where no launch file or newer action has the view. Command
`session.toggleRestore`. Sessions keep paths only.

Crash recovery (#197, R3; `docs/design/RECOVERY.md`): `src/desktop/recovery/writer.ts`
`RecoveryWriter` drives the R2 policy (`policy.ts`) against `docs.list()`, reconciled from
`syncDocuments()` and workspace text events, debounced 300 ms (1 s at most), and reports no list
during a mode transition so a transient empty set never revokes work. Each generation is staged
natively (`native.recovery.stage`), checked with `policy.complete`, then published or abandoned
(`commit`). Startup calls `start()` after the session restore; the close guard's `beforeClose`
awaits `finalize()` (bounded with the session flush), whose final generation keeps only undecided
entries. The setting is on by default (`library.json` `recovery_off` unset); the More menu item
`#reader-recovery` and the palette command `recovery.toggle` switch it, and off deletes the folder
and verifies it (`commands/recovery.rs`). The flags are read from `library.json` before each copy and each
library write (`adopt_flags`), so another Windows session's older copy of them does not undo it; a stage refused
as `off` asks for the status again. A one-time, non-modal `.recovery-notice` (Turn off / OK)
appears on the first unsaved edit while the notice is unanswered. Paused and failed-deletion
states are reported, and `recovery.retry` resumes after a failed write.

Recovered work (#197, R4): after `start()`, undecided entries from an earlier crash
(`RecoveryWriter.offers`, oldest first, `old` past seven days, never expired) and the damaged
count drive a non-modal `section.recovered-work` (labelled "Recovered work", below the shell menus,
hidden from print) with an always-mounted `.recovered-work-announce[role=status]` beside it.
Restore reads the entry natively (`recovery_read`, verified like every read; a damaged entry is
never opened), opens it as a new unsaved, unbound document named `name (recovered).ext` (reader:
`docs.reader.append` with `dirty`; workspace: `store.add` without a baseline), then
`adoptRestored` keeps the entry on disk under the same id until that document is saved or
discarded. A Restore claims its entry while the text is read and opens nothing that was
discarded, restored or turned off meanwhile. Discard and Discard all leave entries out of the next
generation; the damaged entries' Discard (`discardDamaged`, policy `rewrite`) writes one without
them; Later hides the panel and keeps them; the palette command `recovery.review` shows it again.

Library (S4 native half): `native.library.*` lists, scans and opens entries by opaque id;
`src/desktop/library.ts` `openLibraryEntry(id)` is the panel's seam into the entry's normal
batch/admission/notice path (`openFromLibrary` in `main.ts`). Palette commands:
`library.pinDocument`, `library.addProject`, `library.clear` (confirms first). The panel
(`src/desktop/shell/library-panel.ts`, S4 panel half) shows Pinned (Unpin), Recent (Pin, Remove
from Recent), Projects (expand to Agent files, "Changed since you looked", Mark all as seen, and a closed
"All Markdown (N)" that lists every Markdown file of the scan newest first, 200 rows at a time;
the rows on show stay until a new scan is there, and focus then goes to the same file; Remove) and Activity, which scans every project
only while shown and lists changed files newest first (20 at most). Every action sends an opaque id. Proof: `tests/library-panel.test.ts` and
`tests/desktop-e2e/library.spec.ts` against an in-page fake host. On the browser host `src/desktop/hosts/library.ts` mirrors the same
rules over the IndexedDB handle store (`handle-store.ts`: handles and display metadata only; caps
500 recent, 64 pins, 64 projects, 5,000 seen, 32 session; CAS revision and clear epoch; lazy open).
`session.restore` there queries permission only (never prompts), and browsers without File System
Access register no Library tab or library command and open no Library database (`docs/design/WEB_HOST.md`,
W5).

Documents (Windows only): `native.search?` (`status(wake)`, `turn(on)`, `documents(text, filter,
limit)`, `snippets(ids, text)`, `markRead()`) backs the panel `documents` and the command
`view.documents` (`Mod+Shift+F`), both registered only when the host has it. The panel
(`src/desktop/shell/documents-panel.ts`, lazy) asks nothing until it is shown. Contract, rules and
speed budget: `DOCUMENT_INDEX.md`. Proof: `src-tauri/src/search_tests.rs`,
`src-tauri/src/commands/search.rs` tests and `tests/desktop-e2e/documents.spec.ts`.

Live reload: `native.onFilesChanged(tokens)` drives `followChange(token)` in
`main.ts`. A clean document re-reads with `adopt: true, tail: true`; `ReadResult.changed`
goes through `DesktopDocuments.applyReload` (replace text and baseline) and
`ReadResult.appended` (an append-only `.log`/`.jsonl`/`.ndjson` whose prefix SHA-256
matched) goes through `applyAppend` (grow text and baseline by the tail). The reader
re-renders; S2c's block patching and change flash will replace the full re-render. A
dirty document re-reads with `adopt: false`, is marked `disk: "changed"` and shows the
`.file-conflict` bar (Reload / Keep mine / Save As) next to the notice line; Keep mine
hides it for that token until the next change. Explicit Reload always sends
`adopt: true, tail: false` and replaces the whole text. It also reads the document's local images again
(`LocalImages.reload`): one whose bytes changed gets a new URL (the workspace then draws its pages again), the others
keep theirs, and the notice says that the pictures were reloaded when only they changed. One that cannot be read then
(any code but `missing`) keeps the old picture, and the notice names it. When the text changed too, the reader draws
the document anew, and such a picture gets the mark of a missing one. The live path does not look
at images. `missing` keeps the text and
reports it.

`desktop.html` and `vite.desktop.config.ts` build a separate `dist-desktop` entry.
`src/desktop/main.ts` starts a continuous, sanitized reader with no editor, Paged.js,
service worker or Pulseboard SDK. Rich rendering shares highlighter/Markdown/KaTeX
and sanitized Mermaid preparation, but does not call the pagination source builder;
footnotes remain natural endnotes. Reader renders are serialized because Mermaid is
not re-entrant, and generation checks prevent late results replacing newer selection.

`ReaderSession` keeps up to 32 documents / 25,000,000 UTF-8 bytes in memory. Browser
file pickers and drops, native picker results and second-instance launch batches all
pass through that session gate, including when the editing workspace is active.
Undo Close also checks the gate before consuming recovery; refusal retains the
latest offer. Editing an open document can free bytes for a later retry. Closing
another document replaces recovery, as in the web workspace.
Native reads also bound disk bytes, decoded bytes and queue length. A mode transition
queues incoming batches and preserves their focus generation. Returning from Edit &
PDF transfers exact current text, preserves dirty state and selection, flushes the
render scheduler, clears the Paged.js host and tears down the App. If edits exceed the
reader bound, the workspace remains open with a useful error so nothing is discarded.

After all documents, dirty baselines and active selection transfer successfully,
the old reader session releases its sources. Workspace baselines are pruned against
the current store on each document-set change, and cleared after successful teardown.
An unknown identity (including Undo's fresh ID) stays conservatively dirty. Title
and hidden reader document-picker metadata follow the workspace while it owns the
documents, including queued imports. Return admission runs before any removal;
a failed teardown flush restores the same document objects, IDs, selection and
baselines so the user can retry. The temporary rollback snapshot ends with that
transition. The separate one-close recovery source is released by Discard, a later
close or workspace teardown. These ownership rules do not claim a total heap cap.
The App subtree is inert during entry as well as return. Entry keeps it visible
for layout but unavailable until the initial flush completes, then releases the
guard, drains queued imports and focuses the current editor. Desktop also captures
action clicks during mode changes (including shortcut-generated clicks), so new
edits, sample loads or native saves cannot race the handoff. The interaction guard
is released in `finally`, including mount/flush failures. Reading view and New
derive availability from the same transition/export/native-save state; an immediate
idle export notification cannot expose them during entry. The Windows smoke polls
visible, enabled UI Automation controls and records/rechecks that state before
invocation, with no fixed settling delay or replayed Save action. See
`docs/design/2026-11-05-desktop-workspace-readiness.md` for the retained failure and
deterministic delayed-render regression.

`App.init(root, { inputHandlers?: boolean, openFilePicker?: () => void, canRestoreDocument?: RestoreAdmission, createDocument?: () => void, layoutInitiallyOpen?: boolean })` retains the
ordinary web defaults. Desktop disables App's second input adapter and supplies its
own picker; both modes use one bounded importer. The web fallback caches the genuine
body file input before authored IDs can collide with it. The desktop passes its
cached application root explicitly and clears the reading DOM before App mounts its
canonical IDs. Dirty document close requires confirmation; native window close and
mode return are blocked during an export or mode transition.
`tests/desktop-lifetime.test.ts` exercises real entry-point ownership with rendering
and host boundaries stubbed; `tests/desktop-e2e/recovery.spec.ts` drives actual
production controls for count/UTF-8-byte refusal, retry and dirty round trips.

Desktop owns New from the reader toolbar, empty state, workspace toolbar and
Ctrl/Cmd+N. `App.init` forwards its optional `createDocument` callback through
`buildShell` and `mountToolbar`; the ordinary web entry omits it. Desktop also
passes `layoutInitiallyOpen: false` through that same shell boundary. This is a
transient initial disclosure preference, not a persisted setting. One-click
expansion and Escape focus return retain every document layout setting, Markdown
source, paginated sheet identity and export behavior. See
`tests/desktop-toolbar.test.ts` and `tests/desktop-e2e/toolbar.spec.ts`.
`nextUntitledName(docs: readonly { name: string }[]): string` chooses the first
available case-insensitive `Untitled.md` / `Untitled N.md` name. Creation admits
through the current 32-document / 25,000,000 UTF-8-byte limits, records a clean
empty baseline and preserves prior sources. A refusal preserves selection and
content. Reader creation enters the lazy workspace; a mount failure retains its
sources for retry. New reveals a Preview-only source pane and preserves existing
Markdown/Split layout. Mode transitions, export and native save block creation;
interaction generations keep older opens passive. Save Copy baseline semantics are
unchanged. Coverage: `tests/desktop-new-document.test.ts`,
`tests/desktop-e2e/new-document.spec.ts` and the existing shortcut suites.

The optional `src/export/destination.ts` Blob destination is installed only by the
native entry. The web build retains browser source downloads and jsPDF save. Source
save awaits the native result; PDF export holds its existing render lease until that
result settles. `SaveCanceled` releases the lease and reports cancellation without a
fatal error or successful-export event. The Windows host accepts bounded raw bytes
and a safe basename through `save_export`, opens a native dialog off the WebView2
callback thread, and writes only its explicitly selected path via atomic replacement.
It never accepts a write path from JavaScript. Cancel and failed writes preserve any
existing destination. Exports over 128 MiB fail before the frontend IPC allocation;
Rust independently enforces the same cap. Generic browser downloads are denied in
the native host, avoiding modal UI inside WebView2's synchronous download callback.

Tauri capabilities expose only selected-file input, pending launch input, explicit
HTTP(S) link opening, explicit export saving, event listening and guarded window
close. There is no general filesystem, shell or network API. The host denies external
navigation and new windows; production CSP permits bundled assets, IPC and required
print blobs only. Source/Cargo locks and versioned license provenance accompany both
the per-user installer and portable artifact. Windows CI tests the actual executable
and records the complete associated WebView2 process tree. This does not establish a
comparative RAM target, install/default-app acceptance or signed-release readiness.
See `../WINDOWS_DESKTOP.md`, `WINDOWS_READER.md` and `../../src-tauri/README.md`.


Native smoke worker bootstrap has a separate bounded allowance: 30 seconds through
framework/helper readiness, then eight seconds for UI operations, always capped by
the existing 45-second action and 180-second overall defaults. Phase updates never
renew the budget; timeout fails with classified diagnostics instead of repeatedly
restarting an unknown worker. The existing Windows path runs the pure deadline
policy tests and still requires actual rendered headings, single-instance routing,
owned native Save dialogs and exact saved Markdown/PDF bytes. See
`NATIVE_SMOKE_BOOTSTRAP.md`; these are harness limits, not app performance claims.

Reader text first (`src/desktop/render.ts`). `renderReaderDocument(text, settings,
fileName?, paint?)` parses and renders synchronously with fences as plain-text
placeholders (`pre.shiki.reader-pending` holding Shiki's own `span.line` structure, so
heights match within a pixel), hands that document to `paint` and marks
`mdv:reader-text`. It then loads the reader highlighter, replaces each placeholder still
in the live root with its sanitized highlighted fence, runs `renderAllMermaid` on the live
root and marks `mdv:reader-rich`. All of this stays inside main's serialized
`renderChain`, so Mermaid is never re-entered and an obsolete render's `paint` returns
null. A highlighter failure leaves readable plain code and a warning. Without `paint`
the returned document is complete. `src/desktop/reader/patch.ts` `patchDocument(live,
next)` is the `paint` step for re-rendering an open document: top-level blocks whose
source text is unchanged keep their live node (highlighted code, figures) with line
ranges moved; only the others are replaced and upgraded. Live reload (S1c) and Edit (S5)
are its callers. A `<details>` the reader opened or closed stays that way (`carryDetails`), in the block with the same
markup, else by summary and text, else by summary and position in the one block being edited; live reload, a full
render, hands over the blocks it took off the page (`left`). In doubt it is as written, and a value in a data
document that changed is covered again. Coverage: `tests/desktop-e2e/text-first.spec.ts` (first text under
100 ms for the sample in the production build; code heights within 1 px),
`tests/reader-patch.test.ts`.

Actionable Markdown, A1 (static; `docs/design/ACTIONABLE_MARKDOWN.md`).
`src/render/actionable.ts` is DOM-free: `parseActionable(text, tokens?)` finds marks, choices
(grouped per list), fields, front matter chips and ids from the CommonMark block parse (never in
code or HTML blocks), the `marks:` cycle and the `actionable:` version; a chip's key is its id and
shares the duplicate-id pass with marks, choices and fields (#254); `planChange` and
`applyPatches` produce and apply byte-exact line patches (BOM, every terminator and the final
newline kept). `src/render/actionableGlyphs.ts`, in `createMarkdown`, draws `[/] [-] [!] [?]`
and `( ) (x)` as named static glyphs in both pipelines; `[ ]`/`[x]` stay with task lists, so
ordinary documents render unchanged. The reader (`src/desktop/reader/actionable.ts`) labels field
keys from the parser's controls (so a multi-line code span or inline HTML does not shift later
lines), shows chips above the document and reports actionable problems on the Properties card; the
paginated output keeps fields as text and omits chips with the front matter. Conformance:
`tests/fixtures/actionable/*` (byte-exact, `-text` in `.gitattributes`), `tests/actionable.test.ts`,
`tests/desktop-e2e/actionable.spec.ts`.

Actionable Markdown, A3 (interaction). `src/desktop/reader/controls.ts` `decorateControls(root,
actionable, onAction, menuHost)` runs after `decorateCopy` and turns the parsed controls (never authored HTML) into
controls: marks are `role="checkbox"` buttons (click steps the `marks:` cycle; right click, the
context-menu key or Shift+F10 opens all six, digits pick), choices are radios in a `radiogroup`
(one tab stop; arrows move; click or Space selects), field values edit inline (Enter commits,
Escape or blur cancels) and chips step their options. Only a trusted gesture writes.
`src/desktop/reader/writeback.ts` `createWriteback(deps)` owns the write: a bound, clean document
on the Windows host saves at once through `patch_document` (patches are planned from the host's
bound text, whose line endings are kept and whose bytes stay byte-exact in `linepatch.rs`),
adopts the returned text and binding
generation (so the next Save is not stale) and offers Undo (inverse patches) in a 10 s
`role="status"` notice; an unplaced patch is re-derived once from the file's current text
(`relocate`, the span must still hold the value the reader saw) or refused with nothing written;
a reload that puts the old span back shows "Another program overwrote this change." with Apply
again. Unbound, dirty or web-build documents change in memory and become dirty. Tests:
`tests/actionable-writeback.test.ts`, `tests/desktop-actionable-save.test.ts`,
`tests/desktop-e2e/actionable.spec.ts`.

Actionable Markdown, A5 (the embeddable element, #300). `decorateControls` takes its gesture handler
(`onAction(control, action)`) and its `menuHost` (the body, or a shadow root's wrapper) as arguments;
the desktop entry passes `desktopControlHandler` (the module-level handler `setControlHandler` sets,
read at gesture time) and `document.body`, so nothing changed there. Menus position against whatever
contains them, close on the composed path of a press and read focus from their own root, so they work
inside a shadow root. `renderReaderDocument(..., options)` gains `controls: { onAction, menuHost }` and
`copy: false` (no Copy buttons). `src/embed/reader.ts` defines `<mdviewer-reader>`: a shadow root holding
the reader's `reader.css`, `document.css`, `shiki.css` and KaTeX's rules (`?inline`, with `:root`
rewritten to `:host`), one `article.doc.reader-document`, the `markdown` property and attribute, and a
`change` event `{ patches }` built with `planChange` from a trusted gesture only. Renders from all
elements share one queue (Mermaid is a singleton) and a stale render is dropped by a per-element
generation. `vite.embed.config.ts` is a plain build of that one entry (not library mode, which inlines
assets as base64) into `dist-embed/` (`npm run embed:build`; gitignored); the `@font-face` rules of the
math fonts reach the page through a `<link>` to `mdviewer-reader.css`. Test:
`tests/embed-e2e/reader.spec.ts` (`npm run embed:test`, `playwright.embed.config.ts`, CI e2e job).

Reader source map and copy (`src/desktop/reader/{sourcemap,copy}.ts`). After parsing,
the reader stamps every block token with `data-src="start-end"` (1-based, inclusive,
clamped, trailing blank lines dropped) and stamps the rules that print their own tag
(fences, display math, callouts). The paginated pipeline never installs it, so its
output is unchanged. Fence bodies are captured before rendering because Shiki's notation
transformers rewrite token content. Each fenced code block gets a Copy button (shown on
hover and focus) that copies the fence body exactly; top-level headings get Copy link
(`name.md#id`) and Copy section as Markdown (to the next heading of the same or higher
level). Ctrl/Cmd+Shift+C copies the source lines of every block the selection touches;
Ctrl+C stays the browser default. Heading buttons hold no text so heading text and the
outline are unchanged. Copy path and Copy reference wait for display paths (S0) and the
command palette (S3). Coverage: `tests/reader-sourcemap.test.ts`,
`tests/desktop-e2e/copy.spec.ts` (asserts the text the app writes; the OS clipboard is
shared machine state on Windows hosts).

Reader shell (S3; `src/desktop/shell/*`, `desktop.html`). With a document open the window
shows one 40 px bar (Library and outline toggle, document tabs, Edit, More), the document
and a 24 px status line (display path or name, words, a ~4-characters-per-token estimate, save
state). Every former control is a registered command: the More menu, the Ctrl+K palette and
the shortcuts read the same registry (`commands.ts`). Tabs replace the document picker (APG
tabs with automatic activation; Delete or Ctrl+W closes; close buttons sit beside each tab);
in a browser tab the hints leave out Ctrl+W and Ctrl+N ([WEB_HOST.md](WEB_HOST.md));
a tab's filled dot means unsaved changes, while the Library's hollow diamond means changed on
disk since last viewed, each with a name and a tooltip. Ctrl+P runs the paginated Print / Save as
PDF path (entering the workspace if needed); the webview's own print of the reading view never
runs. On a PDF tab it cannot print, since only the drawn pages exist on screen, and the notice says to
save a copy and print that. Next, previous and choose document (Alt+Shift+N/P/D) count PDF tabs. The More menu offers Save only when there is something to save; Ctrl+S still explains
why not. The status line itself is not a live region, since its size changes with every key typed
in Edit: `announce` writes opening, failure and PDF messages to the hidden `#reader-announce` as
well. Switching back to a kept document or PDF says so there too, though nothing renders. A palette command that moves focus keeps it there; otherwise closing the palette gives focus
back. Letter shortcuts, here and in the editor, go through `shortcutKey` (`src/app/shortcutKey.ts`):
the letter typed, or the key's place where it types a letter of another script. Where it types
punctuation no shortcut matches (Hebrew Ctrl+W; Arabic Ctrl+Shift+C, Ctrl+Shift+F, Alt+Shift+D and
Alt+Shift+P), because the same mark can come from a Latin layout. The left panel (Library in the native app, Outline) and the palette are separate
chunks loaded on first use, after the first document paints. Below 860 px the panel is a
drawer that Escape closes. `Settings.followSystemTheme` follows Windows light or dark.
Pin on top calls `setAlwaysOnTop` and needs the window capability. The native window and
webview background follows the active screen theme through `Host.setBackgroundColor`
(`--reader-bg`: light `#f6f7f9`, dark `#181c23`, sepia `#eee8db`), including changes made
in the workspace; duplicate colours are skipped and rapid changes are serialized and
coalesced. Native creation paints the system theme before the first frame. Coverage:
`tests/desktop-e2e/shell.spec.ts`, `tests/desktop-e2e/startup.spec.ts`,
`tests/helpers/desktopTabs.ts` for the jsdom suites. `color-scheme` follows the theme shown, so
scroll bars and native controls do too.

In the dark theme of the reader and the embedded reader a callout is a deep tint of its hue, near the page, with a
lighter bar and title (at least 3:1 and 4.5:1). `reader.css` gives each kind only those three `--callout-*` colours
and makes the box its `--reader-paper`, so everything inside keeps the dark theme's colours. `<mark>`, failed math
and the note of a failed diagram are dark there too; a drawn diagram keeps its white box, because it is drawn for
white paper. Pages, PDF, Light and Sepia keep the pale boxes. Task and choice marks are drawn again in light
colours in dark, at least 3:1 on their box. Text must reach 4.5:1 against what is behind it, in callouts and in the
source pane's plain text, word count and placeholder.

Comments must reach 4.5:1 too, in the reader's code blocks and the source pane, in every code theme and screen
theme. Where a bundled theme draws them fainter, `src/render/commentColors.ts` replaces the colour with a lighter or
darker one of the same hue (Shiki's `colorReplacements`). `PAGE_COMMENTS`, for the pages and the PDF, holds only the
themes whose comments were under 3:1 there (`nord`, `min-light`, `one-light`); `SCREEN_COMMENTS` adds the others.
Other source tokens must reach 3:1, except the few colours that the bundled themes themselves draw fainter
(listed in the test). Nord has no light side: `CodeThemePair.sourceLight` lends its source pane `light-plus`
in Light and Sepia, while rendered blocks keep Nord's own dark background. Coverage: `tests/contrast.test.ts`.

**Long lines.** A line of code of `MAX_COLOURED_LINE` (1,000) characters or more stays without colours in the reader, the pages and the PDF, and a source line of `HIGHLIGHT_MAX_LINE` (3,000) in the editor, where a paragraph is often one line. One search of a grammar's pattern over such a line can take seconds on the page's own thread, and Shiki's time limit cannot stop it: `html2canvas.min.js` took 47 s. The lines around keep their colours, unless the long line itself opens or closes a string or comment of several lines; a `[!code ++]` mark at the end of a long line does nothing and stays visible. There is no limit yet for a block with many lines just below 1,000. Cover: `tests/highlight-long-lines.test.ts`.

## 15. Reader-only syntax-engine admission

The continuous reader parses once with `createMarkdown(null, settings)`. It inspects actual
`fence` tokens (including their nested children), not fence-shaped source lines. Prose,
math, Mermaid-only documents and ordinary plaintext/unknown fences do not initialize Shiki
or request its WASM, themes or grammars. Actual supported code fences await the shared
highlighter with only their requested grammar modules and those modules' embedded language
dependencies. Explicit line numbering, case-insensitive notation directives or
fence metadata also enable the existing code transformers, including for plaintext.

`getReaderHighlighter(languages)` normalizes and deduplicates grammar labels, prepares
those modules alongside the shared engine, and retains all eleven existing themes.
Plaintext transformers request an empty grammar list. Concurrent aliases share one pending
registration per engine; failed registrations can be retried. `getHighlighter()` has a
separate readiness promise that still prepares all sixteen common workspace grammars.
Reader-first, workspace-first and concurrent handoffs reuse the same engine; failed engine
or workspace preparation does not permanently cache a rejection.

`labelLanguage` (`src/render/codeLabels.ts`) reads the label first: a file name counts as its extension's language, a
language with a file as that language (`ts:src/app.ts`), `diff-js` as a diff, and names for output that is no code
(`output`, `tree`, `none`) as plain text, so they raise no warning. Each of the 67 grammars is its own chunk, loaded
when a document asks for it. Cover: `tests/code-labels.test.ts`.

Grammar modules with optional embedded languages also await the existing common workspace
set before rendering. With the pinned grammar bundle this applies to Markdown, Ruby
(through its HAML member), Vue, Svelte, LaTeX, F# and Erlang. It preserves previously available embedded
syntax colors without adding a separate language resolver. Workspace preparation bypasses
this compatibility step, avoiding a dependency on its own readiness promise.

`installMarkdownHighlighter(md, hl, settings)` installs the synchronous highlight callback
on that same parser; it does not parse or replace the structural plugin stack.
`renderMarkdownTokens(md, tokens, env)` must receive the exact tokens and environment from
that parser's parse. This retains heading, TOC, footnote and math plugin state and applies
the same sanitization and warning pass as `renderMarkdown(md, src)`. The latter remains the
public synchronous convenience path and delegates to parse plus token rendering. Unknown-language
warnings now describe real parsed fences, not examples inside code or HTML blocks.
`parsedFenceLanguages(md, tokens)` returns distinct normalized labels in parser traversal
order. Language and transformer admission decode fence-info escapes and character references
with that parser's `utils.unescapeAll`, matching markdown-it's fence renderer. Warnings use
those same decoded language labels.

Shared fence rendering applies that same case and optional `language-` prefix normalization
to Shiki and Mermaid. Shiki's highlight callback already receives a decoded label, so it
must not decode again: `&amp;#109;ermaid` stays an unknown literal label. Existing lowercase
aliases such as `cs` retain their rendered classes, and code metadata remains unchanged.

The paginated workspace uses the same parsed-fence preparation and late Shiki installation
before the unchanged no-slice layout stages in section 3. No document tokens are cached or persisted. This
change proves avoided engine initialization and asset requests, not a measured RAM or
startup-time improvement. Unit admission/transformer controls and production browser asset
checks live in `tests/desktop-lazy-highlight.test.ts` and `tests/desktop-e2e/startup.spec.ts`.
Real-engine language/dependency, handoff and retry controls live in
`tests/highlight-reader.test.ts`. The browser request audit checks that a C# reader leaves
unrelated common grammar assets unloaded until Export PDF… prepares the workspace.

Readable data, D3 webview half (`docs/design/READABLE_DATA.md`). `src/app/renderText.ts`
`renderTextOf(name, text, scale?)` is the one seam from document text to render text: Markdown
renders as written; a data document (`dataDocumentKind`: JSON, JSON Lines, YAML, TOML, CSV/TSV, plain
text, HTML, source code, diffs, XML and subtitles; READABLE_DATA.md D7) renders `toReadable(...).markdown` from `src/data/`, with budgets scaled by the reader's
"Show more" (doubles) and lifted by "Show all". The reader and the Edit preview (`main.ts`
`render`) and the PDF workspace (`App.ts`, before front matter) all call it; the document keeps
its raw text, which the editors show and Save writes (`markdownFilename` keeps a data
extension). `renderReaderDocument(…, { data: true })` turns actionable controls, the front
matter card and the parser's typographic replacements (`--`, quotes) off, and `App.ts` does the last for the
pages; caret follow is off (raw lines do not map to the derived view). The status
line names the format (`dataLabelOf`). D4: every render path (reader, Edit preview, workspace)
first awaits `prepareRenderText(name)` (`prepare(kind)`: the YAML parser loads on demand), so a
YAML file never reaches `toReadable` unprepared and a failed load is that render's error state
(`tests/desktop-data-prepare.test.ts`); admission's size check prepares too. `isMarkdownFile` admits the data extensions,
so the web and desktop pickers and drops accept them; the large-document confirmation also
counts the readable view. Tests: `tests/render-text.test.ts`, `tests/input.test.ts`,
`tests/markdown-download.test.ts`, `tests/desktop-e2e/data.spec.ts`, `tests/e2e/data.spec.ts`.

Templates (A4; `docs/design/ACTIONABLE_MARKDOWN.md` §7). `src/desktop/reader/template.ts` is pure:
`templateFields` lists each distinct `{{name}}` once (not `date`, `time`, `title`), `fillTemplate`
fills them in one pass (a typed value is inserted as plain text and is never read as a
placeholder; a field left empty keeps its `{{name}}` as written). `src/desktop/shell/templates.ts`
(lazy) `chooseTemplate(source)` lists Markdown files directly inside a pinned project's
`templates/` folder (`isTemplatePath`, from `library_scan`), reads the chosen one through the
host's read-only template read, asks the short form, and the entry opens the result as an
unsaved untitled note in Edit (Save goes through Save As). The command `document.newFromTemplate`
("New from template…", More menu and palette) needs the host's `native.library.readTemplate`
(`library_read_template`: no Recent entry, seen mark, binding or library write) and is absent in
the web build. Tests: `tests/template.test.ts`,
`tests/desktop-templates.test.ts`.

Reader performance (S9). Switching to another document keeps the DOM of the one being left
(`keepRendered`, one entry, recorded from the text and settings the render actually used); switching
back to it swaps those nodes in (`reuseRendered`) when its id, name, text and settings still match,
with the same busy-then-ready signal and `mdv:reader-text` mark as a render. The record is cleared as
soon as a render paints new text and set again when it completes, so a page left between the two is
not kept. Re-rendering the shown document never reuses; data documents (budgeted views), documents
with local images (blob URLs are released on every full render) and pages with code still waiting for
its colours are not kept. `upgradeCode` sanitizes every upgraded code block
in one DOMPurify pass (each block in its own indexed wrapper; one that does not survive intact is
sanitized alone). `content-visibility` was measured and rejected: estimated block heights break
near-end position restore. Test: `tests/desktop-tab-reuse.test.ts`.

Edit surface (S5; `src/desktop/edit.ts`, wiring in `main.ts`). Ctrl+E (command `edit.toggle`,
the bar's Edit toggle with `aria-pressed`) mounts the workspace's own `mountEditor` (Find,
Format, highlighted backdrop, paste gates; `src/ui/Editor.ts` unchanged) into `#reader-edit`
beside the reader, in a lazy chunk that loads `editor.css` and no App, preview or Paged.js code.
`editor.css` selectors read `:is(#app > #workspace, #reader-edit) > #editor-pane`, so the
workspace's specificity is unchanged; `reader.css` maps the editor's colour tokens to the
reader's. Typing sets the open text and marks it dirty at once, then renders in patch mode
once typing has paused for 120 ms, or for as long as the document's last live redraw took if that was longer
(at most 2 s; `liveDelay`, `src/desktop/reader/pace.ts`): `render([], true)` keeps the shown document and paints through `patchDocument`,
which also keys every block on a full render so the first keystroke reuses unchanged code and
diagrams; the reader then scrolls the block holding the caret into view. Another document,
settings or a reload is a full render, and the editor follows the active document
(`setDocument` keeps caret and undo for the same text). Hiding Edit keeps the editor mounted,
so undo survives; entering the workspace (Export PDF…: More, Ctrl+Shift+E, the palette; Ctrl+P
also prints) destroys it and its divider (shared ids) and opens the workspace on its source pane.
The bar has one mode button, Edit (`aria-pressed`). Edit and the reader share `.reader-split`;
the workspace's `Splitter` sits between them (pointer and arrow keys) and stores its ratio in
the existing `Settings.splitRatio`; below 760 px they stack and the divider hides. Focus in Edit
shows as an accent line on the editor header (forced colours keep the outline), and the header
does not repeat the file name. While Edit is open, an actionable control changes the open text
(saved with the document) instead of writing the file, so it cannot race the typing; patch
renders reuse loaded local images (the reader's `LocalImages`). More menu items check enablement at click
time. New in the reader opens a blank note in Edit. Without the host (web build),
Ctrl+S in the reader saves a Markdown copy. Proof: `tests/desktop-e2e/edit.spec.ts`
(patching keeps the highlighted block, undo across a toggle, Find and Ctrl+B in the source,
two patched diagrams with distinct SVG ids, no pagination code loaded),
`tests/desktop-e2e/new-document.spec.ts`, `tests/desktop-new-document.test.ts`.

## 16. PDF workbench (P1a)

Design and engine decision: [PDF_WORKBENCH.md](PDF_WORKBENCH.md). A PDF is its own tab kind, kept
apart from `ReaderSession` text documents in `src/desktop/pdfs.ts` (`PdfTabs`: 16 tabs, 200 MB per
file, 400 MB held, `%PDF-` signature check). The shell shows a PDF when one is active and no reader
document is (`pdfShown()` in `src/desktop/main.ts`); Edit, Save and Export PDF… are unavailable
while it is shown. `import("../pdf")` happens only in `showPdf()`; one view is mounted at a time.

```typescript
// src/pdf/engine.ts — the only module that calls PDFium
loadEngine(wasmBinary?: ArrayBuffer): Promise<WrappedPdfiumModule>;
openPdf(bytes: Uint8Array, password?: string): Promise<PdfDocument>; // throws PdfOpenError{code}
class PdfDocument { pageCount; pageSize(i); render(i, scale); textRuns(i); pageText(i); find(i, q);
  outline(); links(i); // a page target carries `at?: Spot`, the place it names in page space
  viewPoint(i, at): { x: number | null; y: number | null }; // that place on the page as shown
  releasePage(i); close() }
unloadEngine(): void; // drops the instance once no document is open or opening
// src/pdf/index.ts (lazy chunk; re-exports unloadEngine)
mountPdf(host: HTMLElement, options: PdfViewOptions): Promise<PdfView>;
// { pageCount, zoomBy, focusFind, go("back" | "forward"), showOutline, suspend, resume, destroy(keepDocument?) }
```

Find searches this open PDF only: editing the input invalidates the previous results immediately,
and Enter, Shift+Enter or a match arrow navigates only complete results for the displayed query.

Native open (P1b): `file_policy.rs` admits `.pdf` (`PDF_EXTENSIONS`, `MAX_PDF_BYTES` 200 MB, `%PDF-`
signature checked within the first 1 KiB — the first 1,028 bytes are read for the five-byte marker —
before the full read/hash) outside the 25 MB text budget;
`OpenBatch` documents carry `kind: "pdf"` with empty text. Their tokens live in a separate registry
capped at 16 in `commands/pdf.rs`, so `save_document`, `patch_document` and `read_document` cannot
resolve them, and PDFs are not followed by the watcher; PDFs beyond the tab cap are refused before
reading (open paths reserve tab slots before reading so concurrent opens cannot exceed the cap).
Both registries, the watcher and in-flight command results are cleared or fenced when the webview
page (re)loads, and at most two PDF reads run at once (open reads share the slots). The webview reads
bytes through `Host.readPdf(token)` (`read_pdf`,
digest-checked against the open: `changed` when the file differs) and calls `Host.releasePdf(token)`
(`release_pdf`) when the tab closes. `commitBatch` splits `kind: "pdf"` documents off to
`openNativePdfs`; only the newest open takes the view.

When the thumbnail strip opens, its current reader page has `aria-current="page"`. Navigation moves
that marker; `aria-pressed` independently identifies the pages chosen for edits.

Pages (P2): `PdfDocument` gains `movePages`, `rotatePage`, `deletePages`, `duplicatePages`,
`insertPdf`, `insertBlank`, `insertImage` (PNG/JPEG signature checked here; the view decodes the image
with `createImageBitmap` first, because PDFium traps on some malformed images), `extract` and
`save("incremental" | "full")`. `src/pdf/journal.ts`: `PdfEdit` (plain data), `Journal.record`
(applies, then records; a failure records nothing), `undo`/`redo` (reopen the original bytes, replay),
`removes` (a delete in the applied edits); caps 500 entries and 400 MB of inserted files. The view
rebuilds after each edit (zoom, page and place on it, thumbnails and their scroll, selection and jumps survive in a `PdfSession`, one per tab;
work that finishes late rebuilds through `session.refresh` and leaves a disposed session alone). Save a copy:
unchanged → the original bytes; a removal → full rewrite; otherwise incremental (the original stays
a byte prefix). The shell saves through the download destination (Windows dialog) or a download, opens
Extract results as new unsaved tabs, marks edited PDF tabs dirty and asks before closing them. A saved copy leaves the tab unsaved, as for
any document ([FILE_LIFECYCLE.md](FILE_LIFECYCLE.md), "Save Copy").

The keyboard focus survives the rebuild too, so Ctrl+Z works right after an edit: a toolbar control
keeps it, a thumbnail keeps it with its page, and the neighbour takes it when that page is gone. The
status line then says what the edit did. Delete on a thumbnail takes the selected pages, or the
focused one when none is selected; held down, it deletes once.

Weight ([PDF_WORKBENCH.md](PDF_WORKBENCH.md), "Weight"): closing the last PDF tab calls
`unloadEngine()`; a PDF hidden for 10 s (`PDF_SUSPEND_MS` in `main.ts`, armed when `render()` hides the
PDF host) is `suspend()`ed and `resume()`d when shown. Thumbnail buttons reserve their page-shaped
slots; the strip releases their canvases outside its viewport and 200 px preload margin.

Coordinates are CSS pixels at zoom 1 in the displayed orientation. Bitmaps are capped at 16,384 px
per side and 32 M pixels; at most 12 pages hold a bitmap. Links: `page` and http(s) `uri` act,
everything else is `blocked` with a reason. Proof: `tests/pdf-engine.test.ts` (synthetic corpus in
`tests/helpers/pdfCorpus.ts`, second parser pdf.js) and `tests/desktop-e2e/pdf-read.spec.ts`
(no PDF chunk before a PDF opens, text, outline, find, links, zoom, thumbnails, password,
non-PDF refusal, 1,000 pages with at most 12 drawn).
