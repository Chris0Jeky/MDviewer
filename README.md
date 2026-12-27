# MDviewer

<p align="center"><img src="docs/assets/mdviewer-loop.svg" alt="MDviewer workflow, animated" width="100%"></p>

A local Markdown reader and editor with a paginated PDF preview. Code blocks, figures, tables and callouts stay whole when they fit on a page.

[![CI](https://github.com/Chris0Jeky/MDviewer/actions/workflows/ci.yml/badge.svg)](https://github.com/Chris0Jeky/MDviewer/actions/workflows/ci.yml)
[![License: GPL-3.0-only](https://img.shields.io/badge/license-GPL--3.0--only-blue.svg)](LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-6.0-3178C6?logo=typescript&logoColor=white)](package.json)
[![Node](https://img.shields.io/badge/node-24%20%7C%2026%2B-339933?logo=nodedotjs&logoColor=white)](package.json)

**Live app:** https://mdviewer-c9r.pages.dev/

**MDviewer 1.0 for Windows:** [download the installer](https://github.com/Chris0Jeky/MDviewer/releases/tag/v1.0.0) (unsigned, x64, checked on Windows 11). Read local files in a continuous view, write in **Edit**
(`Ctrl+E`: the source beside the live document, with Find/Replace and Format), start a
blank note with **New**, or choose **Export PDF…** (More, `Ctrl+Shift+E`) for the paginated preview and export.
Session positions and keyboard document navigation help you move among open notes.
Explorer file opening, multiple documents and screen themes are built in. The source
editor loads only when you edit, and pagination only when you choose Export PDF… or print.
[Download/build instructions, shortcuts and current limits](docs/WINDOWS_DESKTOP.md).

**Saving and recovery:** on Windows, [Save and Save As](docs/design/FILE_LIFECYCLE.md) write to your own file, and the app keeps
[recovery copies of unsaved edits](docs/design/RECOVERY.md) (on by default; turn off under More); after a crash, a **Recovered work** panel offers them back. The web app keeps the same [copies in the browser](docs/design/WEB_RECOVERY.md); its Save downloads a Markdown copy.

**Next development:** [prioritized work and acceptance criteria](docs/FUTURE_WORK.md),
tracked in [#195](https://github.com/Chris0Jeky/MDviewer/issues/195).

- [What it is](#what-it-is)
- [Why it exists](#why-it-exists)
- [Privacy and usage data](#privacy-and-usage-data)
- [Features](#features)
- [Architecture](#architecture)
- [Quick start](#quick-start)
- [How export works](#how-export-works)
- [Tech stack](#tech-stack)
- [Status and roadmap](#status-and-roadmap)
- [Security](#security)
- [For contributors and agents](#for-contributors-and-agents)
- [License](#license)
- [Links](#links)

![MDviewer rendering its bundled sample as a seven-page, print-ready document.](docs/assets/mdviewer-preview.png)

*Screenshot from July 2026, preview only. The source pane, the current toolbar and the [copies of unsaved text](#unsaved-text-in-your-browser) came later.*

## What it is

MDviewer is a **local-first Markdown editor and paginated PDF preview**. Write in the source pane, drop a `.md` / `.markdown` file, paste Markdown, or use the file picker. JSON, JSON Lines, YAML, TOML, CSV/TSV and plain text files (`.json`, `.jsonc`, `.jsonl`, `.ndjson`, `.yaml`, `.yml`, `.toml`, `.csv`, `.tsv`, `.txt`, `.log`) open as a **readable view**: tables, sections and an overview derived on the device, while Edit and Save keep the raw text. HTML files (`.html`, `.htm`) show their body sanitized: no scripts, styles or remote resources ever run or load. Common source-code files (`.ts`, `.tsx`, `.js`, `.jsx`, `.mjs`, `.cjs`, `.py`, `.rs`, `.go`, `.java`, `.c`, `.h`, `.cc`, `.cpp`, `.hpp`, `.cs`, `.php`, `.rb`, `.kt`, `.kts`, `.swift`, `.scala`, `.sh`, `.bash`, `.zsh`, `.ps1`, `.sql`, `.css`, `.vue`, `.svelte`, `.graphql`, `.gql`, `.r`, `.tex`, `.latex`, `.mk`, `.tf`, `.hcl`, `.nginx`, `.dockerfile`) open as one highlighted code block in their bundled language, `.diff`/`.patch` files open as per-file diff sections with added and removed line counts, `.xml` files open as a readable element tree with attributes and namespaces, `.srt`/`.vtt` subtitles open as a cue timeline with a Problems list for malformed cues, `.ipynb` Jupyter notebooks open with Markdown cells as Markdown, code cells in fenced blocks with execution counts, and text or image outputs, and `.env`/`.ini`/`.properties`/`.conf` config files open as key/value tables where secret-like values stay masked until clicked ([Readable data](docs/design/READABLE_DATA.md)). The preview is the real page geometry — A4 or US Letter, with the breaks you will get in the PDF.

The web app runs entirely in the browser; the Windows app uses a local WebView2 window. Document text, file names, headings, URLs and exports never leave the device. PDFs you open are read and drawn on the device by a bundled PDF engine (PDFium, loaded from the app itself only when you open a PDF); scripts and launch actions inside a PDF never run. Apart from explicit user-requested Markdown/PDF saves, app-managed user state consists of a small settings object in `localStorage` (`mdviewer.settings.v1`), the public-site SDK keys described below, and on the desktop web shell in Chromium one IndexedDB handle store (`mdviewer.library.v1`: file and folder handles, display names, relative paths and timestamps only - never document content - emptied by Clear library while keeping the reopen preference). The PWA separately caches application assets for offline use. The only document text stored automatically is a copy of unsaved text, on this device, until you save it or turn that off: see [Unsaved text in your browser](#unsaved-text-in-your-browser). There is no conversion API and no account.

The public site also sends pseudonymous, content-free usage data to the owner's first-party Pulseboard collector — never document text, file names or exports. See [Privacy and usage data](#privacy-and-usage-data) for exactly what, and how to turn it off.

Same-origin application assets (Paged.js, Mermaid, extra Shiki grammars, KaTeX fonts) may load lazily as features run. The production build is an installable PWA and works offline once those assets are cached.

Production-build Chromium tests cover offline PDFs saved with **Download PDF**,
including styled output, refusal when required CSS or fonts are missing, and retry
after those cached assets are restored. See [offline capture evidence and limits](docs/design/RASTER_OFFLINE_CAPTURE.md).

## Why it exists

Typical Markdown-to-PDF converters render HTML and let the print engine break pages wherever it likes. A listing gets cut in half. A table header is stranded. A diagram is sliced down the middle. Fine for a grocery list. Not fine for a paper or a code-heavy design note.

MDviewer is built around the opposite contract: **atomic blocks stay whole**. When a block is genuinely taller than one page, it degrades on purpose — continuous frames, a tight shrink-to-fit (≤ 1.15× page height), then a clean forced split — instead of being chopped. That tiered rule is specified in [`docs/design/IMPLEMENTATION_SPEC.md`](docs/design/IMPLEMENTATION_SPEC.md) §4 and asserted in [`tests/e2e/nocutoff.spec.ts`](tests/e2e/nocutoff.spec.ts).

The full rationale is in [`docs/PRODUCT_VISION.md`](docs/PRODUCT_VISION.md).

## Privacy and usage data

Your documents stay private. Markdown text, file names, titles, headings, links or URLs that appear
in a document, and PDF or print contents **never leave your browser** - not to Pulseboard, not to
anyone. The Windows app sends nothing at all; on your own disk it keeps `library.json` (recent, pinned,
last-opened and last-session file and folder paths with timestamps, never content; capped) besides its display
settings, and **Clear library** empties it. Unless you turn off **Keep recovery copies of unsaved edits**
(on by default, under **More**), it also keeps copies of your unsaved text and the document's display name
(never its path) in a `recovery` folder beside `library.json`, so you can get your edits back after a crash;
turning it off deletes them, and the uninstaller asks whether to delete any that are left. Anyone or anything that can read this Windows account's files could read them. The web app keeps such copies too, in this
browser's own storage: see [Unsaved text in your browser](#unsaved-text-in-your-browser). If you turn on the **Documents** list, the Windows app also keeps `index.db` there:
the paths, sizes and times of the Markdown files in your pinned folders, whether you
read one that was renamed or changed since, their titles, a hash of each
file's content, and a word index: each word of their names, titles, headings, folders and text with its
position, from which much of the text could be pieced back together. It keeps no copy of the text. It is
off by default; **Turn off** and **Clear library** delete it. The desktop web shell (Chromium) keeps the same library
metadata - file and folder handles, display names, relative paths and timestamps, never content - in
the browser's IndexedDB store `mdviewer.library.v1`, and **Clear library** empties it while keeping the
reopen-on-launch preference. This is enforced in code: every usage call goes through one module
([`src/app/pulse.ts`](src/app/pulse.ts)) whose functions accept only fixed choices, and
[`tests/pulse.test.ts`](tests/pulse.test.ts) opens documents full of marker text and fails if any of
it reaches a usage call.

### Unsaved text in your browser

The web app keeps a copy of your **unsaved** text in this browser, so that a reload, a crash or a closed browser does not
lose it. The next time you open MDviewer it lists the copies under **Recovered work**, and you choose **Restore** or
**Discard**. A restored copy opens as a new document; it never replaces one that is open.

- **What is kept:** the text and the name of each document with unsaved changes, in the IndexedDB database
  `mdviewer.recovery.v1` of this browser. Not the location of a file, and not a file you only opened. At most 32 documents
  and 25 MB in one tab, 80 MB in all.
- **For how long:** until you save or download the text, close the document or discard the copy. A copy left behind
  never expires: it is offered every time you open MDviewer until you discard it, or restore it and save the text. One
  over a week old is marked. When the space is full, nothing old is deleted to make room; MDviewer says that new text is
  not being copied, and goes on once you discard enough to make room. The browser itself can delete its storage: Safari, for one,
  may after 7 days in which you use Safari but not this site.
- **Who can read it:** anyone who uses this browser profile. It is not encrypted. It is never sent anywhere.
- **How to turn it off:** **Turn off and delete** in the notice you see the first time, beside "Local session" in the
  toolbar, or under **More** in the desktop web shell. It deletes every copy at once, in all tabs, and stays off.
  Clearing this site's data in the browser does the same, but MDviewer then starts with copies on again.
- **Private windows** share their copies with each other and forget them when you close the last
  one. Where the browser blocks storage, or it is full, MDviewer says that unsaved text is not being kept, and
  everything else works.

**What is sent.** The live site (https://mdviewer-c9r.pages.dev only; local runs, previews and
self-hosted copies send nothing) loads the Pulseboard SDK 3.3.2 from its own origin
(`/pulseboard.js`) and sends data only to `https://pulseboard-observatory.commit-atlas.workers.dev`,
the owner's first-party collector. A one-line **Beta** bar at the top of the page explains it and
offers **Choose** and **OK**. There are three categories:

| Category | What MDviewer sends | Default outside the EEA | Default in the EEA (or unknown) |
| --- | --- | --- | --- |
| **Usage counts** | Daily aggregate counts: page views and the two export events (print dialog requested, PDF download completed), with device class (mobile/tablet/desktop), referral category and the referring platform from a fixed allowlist such as google.com or github.com (any other site is sent as `other`; never a path), whether a `utm_campaign` tag was present (MDviewer registers no campaign tags, so only `none` or `other` is sent, never the tag itself), light/dark preference and new/returning visit | On | On |
| **Diagnostics** | Page-load timings (web vitals) and engagement (visible seconds, deepest scroll % of the preview pane). MDviewer deliberately sends **no JavaScript error reports**, because an error message can quote document text | On | Off until you click OK |
| **Journeys and product data** | A random per-tab session id and these events only: `doc.opened` with `source` (`file`, `paste`, `sample`, `typed`) and `sizeBucket` (`<1k`, `1-10k`, `10-100k`, `>100k` characters); `view.mode` (`editor`, `split`, `preview`); `theme.changed` (`light`, `dark`, `sepia`); `export.print_requested` (a dialog request, never a claim a PDF was saved); `export.pdf_completed` with the page count; page views for the `home` and `editor` screens | On | Off until you click OK |

**Never sent:** document text, file names, titles, headings, URLs from documents, export contents,
your IP address (the collector sees it in transit and stores none), user agent (the browser
attaches it to every request and the collector stores none — the SDK never reads it), the page
URL or path, cookies, or any identifier other than the per-tab session id.

**Kept:** detailed data (diagnostics and journeys) for 90 days; aggregate counts currently for 14
days (planned to move to 400 days).

**How to turn it off.** Any of these works, and each is respected immediately:

- Click **Choose → Turn all off** in the Beta bar, or the small **Beta** button beside "Local session" in the toolbar once
  a choice is recorded. Turning a category off deletes its local keys and drops anything queued.
- Turn on **Global Privacy Control** or **Do Not Track** in your browser: every category is off,
  no bar is shown and no request of any kind is made.
- Block `/pulseboard.js` or the collector with a content blocker, or run MDviewer locally
  (`npm start`) — MDviewer works exactly the same without it.

**On your device**, besides the copies of unsaved text described above, the SDK stores your choice (`pulseboard:consent:v3:mdviewer`), a visit marker
(`pulseboard:visit:mdviewer`: in `localStorage` only the month of your last visit, and in
`sessionStorage` a copy of this tab's answer, `new` or `returning`, gone when the tab closes; neither
is written in the EEA until you click OK), a region hint (`pulseboard:region:mdviewer` in `sessionStorage`, just `eea` or `other`, gone when
the tab closes), and the per-tab session record in `sessionStorage`. Details of the SDK and collector:
[Pulseboard `observatory/docs/SDK.md`](https://github.com/Chris0Jeky/Pulseboard/blob/main/observatory/docs/SDK.md).

## Features

Only what the code actually does:

- **Readable data.** A JSON, JSON Lines, YAML, TOML, CSV, TSV or plain text file renders as a readable document (title, overview, key/value tables, small objects and lists inline, a record table for a list of objects with a Line column for JSON Lines, one section per larger object; plain text as one literal block). HTML files show their body sanitized, common source-code files open as one highlighted code block in their bundled language, `.diff`/`.patch` files open as per-file sections with added and removed line counts, XML files open as an escaped element tree with attributes and namespaces, `.srt`/`.vtt` subtitles open as a cue timeline with malformed cues listed by line and column, `.ipynb` notebooks show Markdown cells as Markdown, code cells as fenced blocks with execution counts and language, and text, traceback or raster image outputs (outputs are data and never run), and `.env`/`.ini`/`.properties`/`.conf` config files show keys and values in tables with secret-like values masked behind a closed disclosure until clicked (malformed lines are listed by line and column). An invalid file names the problem with line and column, then shows the raw text; a long view offers Show more and Show all. Edit shows the raw text beside the live view; Save writes it byte for byte; Export PDF paginates the view. Nothing is uploaded or guessed by a model.
- **Templates on Windows.** **New from template…** (More menu and command palette) lists the Markdown files in the `templates/` folder of your pinned projects, asks once for each `{{name}}` placeholder (`{{date}}`, `{{time}}` and `{{title}}` fill themselves), and opens the result as an untitled note in **Edit**; **Save As** chooses where it goes. A typed value is inserted as written, and a placeholder you leave empty stays as written. The template file is only read.
- **Library on Windows.** Recent files, pinned files and pinned project folders, with the Markdown files of a project listed newest first under **All Markdown**. Readable files (data such as JSON, YAML, TOML and CSV, HTML, source code, diffs, XML, subtitles, notebooks and config) inside a `.claude`, `.codex` or `.agent-harness` folder anywhere in a project, and its root `.mcp.json`, are listed with the agent files; credential files such as `auth.json` are never listed, and checkouts under `.claude/worktrees` are not scanned.
- **All your documents in one list on Windows.** The **Documents** panel (`Ctrl+Shift+F`) lists the Markdown of every pinned project folder newest first, marks what is new or changed since you last read it, and searches all of it from one box. You turn it on; the index is built on your PC in the background and nothing is sent anywhere. See [`docs/design/DOCUMENT_INDEX.md`](docs/design/DOCUMENT_INDEX.md).
- **Library and session on the web shell (Chromium).** The companion shell at `desktop.html` keeps Recent, Pinned, Projects and seen marks in an IndexedDB handle store across reloads and reopens bound files after a reload when the browser still grants read permission; startup restore only checks permission and never prompts. Browsers without the File System Access API (Firefox, Safari) do not offer the Library tab and keep no Library database.
- **No-slice pagination.** Code blocks, figures, tables and callouts stay on one page when they fit. Oversize blocks shrink slightly (≤ 1.15×) or split cleanly. A table that runs over several pages repeats its header on the following ones. List items fragment like paragraphs so a long checklist does not leave half-blank sheets.
- **Read PDFs (Windows app, and the web reader at `/desktop.html`).** Open a PDF (Open…, the Library, Open with, or drop it on the window) to read it in its own tab: pages drawn on demand, selectable and copyable text, Find (`Ctrl+F`), bookmarks in the outline panel, page thumbnails, zoom, page jumps, and a password prompt for protected files (the password stays in memory). Links to web pages open through the same confirm path as Markdown links; other PDF actions are never run. **Pages:** drag thumbnails to reorder, rotate, delete, duplicate, insert blank pages, images (PNG,
JPEG) or pages from other PDFs, extract pages to a new PDF, undo and redo, and **Save a copy**. Pages
are copied, never re-rendered; a copy after a delete is rewritten in full so the deleted pages are
gone from the file. More editing comes in slices ([PDF workbench](docs/design/PDF_WORKBENCH.md)).
- **Live split workspace.** Markdown / Split / Preview. A syntax-coloured source pane (`textarea` over a Shiki backdrop) beside the paginated pages. The divider is draggable and keyboard-operable; the ratio persists. Switching views does not re-render or re-paginate. The editing surface is stripped out of the printed PDF.
- **New documents on Windows.** **New** (`Ctrl+N`) opens a blank note in **Edit**, beside its live preview, with an available `Untitled.md` name, and keeps existing documents open. **Export PDF…** loads the paginated workspace on demand; **Reading view** returns with your open documents and edits preserved.
- **Find and Replace.** Choose **Find** or press `Ctrl/Cmd+F` in the source workspace. Search literal text, match case, see result counts and wrap through matches; the current match stays visibly marked while Find keeps keyboard focus. `Ctrl/Cmd+H` opens replacement controls. In the Find field, `Enter` / `Shift+Enter` moves forward / backward and `Escape` returns to the source. Replace all is one undoable edit. Reader and Preview-only modes keep the host's normal Find.
- **Markdown formatting.** Open **Format** beside Find for Bold, Italic, inline/fenced code, H1–H3, links and bullet/number/task lists. Source-only `Ctrl/Cmd+B/I/K` shortcuts preserve native Undo. Ambiguous marker boundaries are refused without changing source or selection.
- **Session navigation.** Caret, selection and source/preview/reader positions follow stable document IDs in a bounded memory cache. Equal names are distinguished; Windows/Linux use `Alt+Shift+P/N/D` for previous/next/picker. Closing the app clears session positions.
- **Visible PDF progress.** Actual completed-page counts and save outcomes remain visible and politely announced even in Markdown-only and short Find layouts, while source/Find focus stays put. Browser handoff says “PDF sent to your browser. Look in its downloads.”; native Save reports its actual result.
- **Two PDF paths from one layout.** [Print / Save as PDF](#how-export-works) is the vector path. Download PDF is the raster fallback. Both consume the same already-broken page DOM. The PDF is always dark-on-white, whatever screen theme you are using.
- **Syntax-highlighted code** via [Shiki](https://shiki.style/) — TextMate grammars, six theme families (GitHub, VS Code, Nord, Min, One, Catppuccin), each a light/dark pair. Print forces the light side. Optional CSS line numbers. Unknown fence languages fall back to plain text and surface a warning.
- **Math** via [KaTeX](https://katex.org/) (inline, display and ```` ```math ```` code blocks). Bad TeX renders as a red inline error instead of aborting the document.
- **Diagrams** via [Mermaid](https://mermaid.js.org/) — rendered to a fixed-size SVG *before* pagination measures heights, then sanitized again. Print stays on the light diagram theme.
- **Callouts** — `:::note`, `:::tip`, `:::warning`, `:::danger`, and GitHub alerts (`> [!NOTE]`, `[!TIP]`, `[!IMPORTANT]`, `[!WARNING]`, `[!CAUTION]` on a quote's first line).
- **Footnotes** collected at the foot of the page that cites them (Paged.js `float: footnote`), with citation hrefs repaired after preview. A note with a list, table or code, or one cited only in a heading or another note, is listed at the end of the document.
- **Table of contents** with real `target-counter` page numbers. An author-placed `[[toc]]` stays put; otherwise a TOC is synthesized after the first `h1`.
- **Task lists**, block quotes, and typographic quotes, dashes and ellipses. Pipe tables in the sample and fixtures render as real `<table>`s and are treated as atomic blocks.
- **Page furniture.** A4 or US Letter; narrow / normal / wide margins (12.7 / 20 / 30 mm); body font serif / sans / slab; 10–13 pt; optional running header, page numbers, title-page (blank header and folio on page 1), and code line numbers.
- **Screen chrome only:** light / dark / sepia. Does not recolour the page sheets or the PDF.
- **Preview zoom** — Fit / 100% / 50%. Paint-only (`transform: scale`); it never changes page breaks. A pinned page chip tracks which sheet you are on.
- **Ingestion.** Drag-and-drop, paste, file picker, or **Open Markdown** (`Ctrl/Cmd+O`). Markdown and the [readable data](docs/design/READABLE_DATA.md) types open; other files are skipped with a banner; reads that fail are reported as unreadable, not as the wrong type. Soft confirm at 250 kB; hard refuse at 25 MB.
- **Source download.** **Save Markdown** (`Ctrl/Cmd+S`) writes the exact text to a file, and ends the browser's copy of it. On Windows, **Save** (`Ctrl+S`) writes back to the bound file, preserving its encoding and line endings, and refuses to overwrite outside changes. **Save As** (`Ctrl+Shift+S`) saves to a chosen file and binds the open document there; **Save Markdown** stays a separate copy.
- **Close recovery.** Undo the latest close in this tab. Reload or closing the tab clears it. No history store.
- **Unsaved text survives a reload or a crash.** Kept in this browser and offered back until you save or delete it; one click turns it off and deletes it ([details](#unsaved-text-in-your-browser)).
- **Installable PWA** with a prompt-based update (never an unattended swap under a live document) and a Workbox precache of the lazy feature chunks and KaTeX fonts, so Print and math still work offline.
- **Sanitized HTML.** `markdown-it` runs with `html: true` for KaTeX/Mermaid output; every fragment is run through DOMPurify and a second pass that strips automatic remote-resource loads. Embedded raster data URLs are the only images allowed in the browser; the Windows app also shows local images a document references by a relative path (PNG, JPEG, GIF, WebP, SVG as an image; `../` may reach elsewhere on the same drive), read from disk, never fetched, and shown only in its own window: in the reader and in the Export PDF workspace, so the PDF holds them too.

## Architecture

Pagination measures real, laid-out heights. Anything that still has to load — a grammar, a diagram, a font — changes those heights. So the pipeline is strict, and **pagination runs last**.

```mermaid
flowchart TD
  ingest["Editor / drop / paste / picker<br/>ui/Editor.ts · app/input.ts"]
  store["DocStore + Settings<br/>app/state.ts · settings.ts"]
  appNode["App.runPipeline<br/>app/App.ts"]
  hl["Shiki + curated grammars<br/>render/highlight.ts"]
  md["markdown-it + KaTeX<br/>render/markdown.ts · math.ts"]
  san["DOMPurify + remote-URL strip<br/>render/sanitize.ts"]
  src["TOC + inline footnote floats<br/>render/buildSource.ts"]
  mer["Mermaid fixed-size SVG<br/>render/mermaid.ts"]
  wait["await fonts and images"]
  page["Paged.js paginate LAST<br/>paginate/paginate.ts · handler.ts<br/>cssBuilder.ts · shrinkToFit.ts"]
  repair["href-only footnote repair<br/>paginate/footnoteLinks.ts"]
  print["print.ts · vector window.print"]
  raster["download.ts · html2canvas-pro + jsPDF"]
  save["export/markdown.ts · source download"]

  ingest --> store --> appNode
  appNode --> hl --> md --> san --> src --> mer --> wait --> page --> repair
  repair --> print
  repair --> raster
  store --> save
```

Re-pagination (paper, margins, font, TOC, headers, line numbers) re-runs the full render pipeline: Markdown, Mermaid, fonts and images, then pagination. Screen theme, zoom, view mode and split ratio are CSS-only and are not reflow keys.

Renders are **serialized**, not just debounced: two overlapping pipeline runs would share one Paged.js host and page counter. Both export paths capture the document and settings at click time and `await` a render lock, so an export mid-keystroke cannot ship the previous pages.

```
src/
  main.ts          Vite entry — boots the app, wires drag/drop/paste, PWA prompt
  app/             App controller, DocStore, settings, input, Pulseboard seam
  ui/              toolbar, source editor, splitter, canvas, empty state, banner
  render/          markdown-it + Shiki + KaTeX + Mermaid + sanitize + source builder
  paginate/        Paged.js engine, @page CSS, measure, shrink-to-fit, footnote hrefs
  export/          print (vector), download (raster), Markdown source save
  data/            readable views of JSON, YAML, CSV, code, notebooks and other files
  desktop/         reader shell for the Windows app and /desktop.html on the web
  pdf/             PDF reading and page editing (PDFium)
  embed/           the <mdviewer-reader> element
  styles/          app / workspace / editor / preview / document / print / shiki / PWA
  types/           local ambient shims
src-tauri/         Windows host (Tauri, Rust) and installer
tests/             Vitest unit + Playwright Chromium e2e (incl. no-cutoff)
docs/              vision, architecture, roadmap, design contract
```

Deeper map: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) and [`autodoc/AGENT_INDEX.md`](autodoc/AGENT_INDEX.md).

## Quick start

Requires Node `^24.15.0 || >=26` ([`package.json` `engines`](package.json)). Production builds and Chromium verification use Node 24 with strict engine checks. CI retains its existing Node 22 check as a legacy compatibility probe until branch protection is updated; Node 22 is not a supported installation target.

```bash
npm install      # install dependencies
npm run dev      # Vite dev server (default http://localhost:5180 — use the URL it prints)
npm run build    # typecheck + production bundle in dist/ + licence bundle
npm start        # build, then serve dist/ on 127.0.0.1:4173 and open it
```

`npm run serve` serves an already-built `dist/` (default `127.0.0.1:4173`) without rebuilding. On Windows, `Start MDviewer.cmd` is a double-click wrapper around `npm start`.

The app opens in **Split**: source on the left, paginated preview on the right. Type, or drop a `.md` / `.markdown` file. **View** switches Markdown / Split / Preview. **Document layout** holds typography, paper and page furniture. **Print / Save as PDF** is the quality path — in the browser dialog, set the destination to **Save as PDF**.

For public hosting, Tailscale, and tunnels, see [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md). Every push to `main` builds the app, tests that build in Chromium and deploys it.

Useful checks (CI runs these on Node 24, plus the legacy Node 22 probe and Chromium against the production bundle):

```bash
npm run typecheck
npm run lint
npm run test          # Vitest
npm run build         # production dist/, which the preview e2e target serves
E2E_TARGET=preview npm run test:e2e  # Playwright Chromium against the production bundle, incl. tests/e2e/nocutoff.spec.ts
npm run agent:check   # typecheck + lint + unit + serve tests + observatory guard
```

### Embedding the reader

`npm run embed:build` writes `dist-embed/` with a `<mdviewer-reader>` element: the reading view with its
clickable marks, choices, fields and chips, for another page or tool. It never writes anywhere. A real
click dispatches `change` with `detail.patches` (the same line patches the app saves); the host applies
them and sets `markdown` again. See [`docs/design/ACTIONABLE_MARKDOWN.md`](docs/design/ACTIONABLE_MARKDOWN.md).

```html
<script type="module" src="/mdviewer-reader.js"></script>
<mdviewer-reader id="doc"></mdviewer-reader>
<script>
  const doc = document.getElementById("doc");
  doc.markdown = text;
  doc.addEventListener("change", event => {
    // Per patch: check lines[patch.line - 1] === patch.expect, set it to patch.replace, then save.
    text = applyPatches(text, event.detail.patches); // your few lines, or src/render/actionable.ts
    doc.markdown = text;
  });
</script>
```

## How export works

MDviewer paginates once with [Paged.js](https://pagedjs.org/) and feeds that single, already-broken page layout to **two** export paths:

1. **Print / Save as PDF (primary).** `window.print()` plus print-media CSS. Vector: selectable text, crisp code, smallest file. The breaks in the preview are the breaks in the PDF. In the browser print dialog, choose **Save as PDF**.
2. **Download PDF (fallback).** Rasterizes each already-paginated page with html2canvas-pro and assembles a PDF with jsPDF. Text is not selectable and the file is larger; links work. Same page-break safety. Best-effort; use the print path when you can.

The exported PDF is **always dark-on-white**, regardless of the screen theme. Closing the last document tears down injected Paged.js styles so a later print cannot pick up stale sheets.

## Tech stack

Versions from [`package.json`](package.json) at this commit. CI (`.github/workflows/ci.yml`) verifies Node 24, retains the legacy Node 22 required check, and runs Playwright Chromium against `vite preview` of the production bundle on Node 24.

| Layer | What |
| --- | --- |
| Language / build | TypeScript 6, Vite 8, ESLint 10, `engines.node` `^24.15.0 \|\| >=26` |
| UI | Vanilla TypeScript. No React/Vue/Svelte. Toolbar, editor, splitter and canvas are small DOM builders. |
| Markdown | markdown-it 15 + footnote, anchor, toc-done-right, container, attrs, task-lists. `html: true`, then DOMPurify. |
| Highlight / math / diagrams | Shiki 4 (fine-grained core + Oniguruma WASM; extra grammars on demand), KaTeX 0.19, Mermaid 13 |
| Pagination | Paged.js 0.4.3 — the only pagination engine |
| Export | `window.print()`; html2canvas-pro + jsPDF 4 as fallback; Blob download for source `.md` |
| Tests | Vitest 5 + jsdom; Playwright Chromium e2e, including the no-cutoff geometry check |
| PWA | `vite-plugin-pwa`, Workbox precache, prompt-based updates |
| Hosting | Static files on Cloudflare Pages. No document backend. |

## Status and roadmap

From [`docs/Project_Roadmap.md`](docs/Project_Roadmap.md) and the open GitHub issue list.

| Phase | Status | Notes |
| --- | --- | --- |
| P0 Scaffolding | Done | Repo, Vite/Vitest/Playwright, pinned design specs |
| P1 Core pipeline | Done | Render → paginate → both export paths; no-slice e2e; Gate 3 (manual Chrome PDF inspection) accepted |
| P2 Desktop authoring and UX | In progress | New, Format, guarded undo, Find/Replace, session positions/navigation, visible PDF progress, second-engine/accessibility regression coverage and Windows Save/Save As are shipped. Crash recovery on Windows keeps copies of unsaved edits and offers them back after a crash; see [Future work](docs/FUTURE_WORK.md) and the [QA charters](docs/qa/ACCEPTANCE.md) for remaining work. |
| P3 Hardening and distribution | In progress | Windows 1.0 (unsigned installer), sanitization, offline PDF qualification and performance tooling are shipped. [#169](https://github.com/Chris0Jeky/MDviewer/issues/169) retains native acceptance; PDF cancellation ([#201](https://github.com/Chris0Jeky/MDviewer/issues/201)) is implemented; [#202](https://github.com/Chris0Jeky/MDviewer/issues/202) tracks measured responsiveness. Live/PWA acceptance is agent QA work ([acceptance](docs/qa/ACCEPTANCE.md)); merges to `main` deploy the web app automatically ([deployment](docs/DEPLOYMENT.md)). |
| P4 Stretch | Deferred | Extra paper sizes/orientations; custom user themes |

**Windows direction:** a simple, efficient desktop Markdown reader/editor with dependable local files and page-safe PDFs. The [future-work map](docs/FUTURE_WORK.md) separates delivered writing improvements, reviewed storage designs and remaining implementation gates. Native acceptance and measured memory work remain in [#169](https://github.com/Chris0Jeky/MDviewer/issues/169); the live [issue list](https://github.com/Chris0Jeky/MDviewer/issues) owns execution status.

The first automated promotion (AI-9) is done and merges to `main` now deploy automatically ([deployment](docs/DEPLOYMENT.md)); live-site, split-workspace and Beta-bar acceptance are delegated to agent QA there ([acceptance](docs/qa/ACCEPTANCE.md)). They are not product gaps in the code path above.

## Security

- **Documents do not leave the device.** No document `fetch` / XHR / WebSocket. The only automatic document storage is a copy of unsaved text on this device ([in your browser](#unsaved-text-in-your-browser), or in a folder of your Windows account), which you can turn off; explicit user-requested local saves are supported. The one runtime network exception is the Pulseboard SDK on the production origin, reached only through [`src/app/pulse.ts`](src/app/pulse.ts) with closed enums, size buckets and counts. [`tests/pulse.test.ts`](tests/pulse.test.ts) and [`tests/pulse-egress.test.ts`](tests/pulse-egress.test.ts) guard that seam.
- **Untrusted Markdown is sanitized** before it hits the DOM (`src/render/sanitize.ts`). Executable tags, event handlers and automatic remote resource URLs are stripped; Mermaid SVG is sanitized again. User-initiated `https:` links remain clickable.
- **Error messages are kept off telemetry.** `installErrorShield` stops `error` / `unhandledrejection` reaching the SDK so a KaTeX or Mermaid parse error cannot leak document text.
- **Production `dist/` carries the GPL text**, the exact corresponding-source link, the project notice, and installed dependency licence texts (`THIRD_PARTY_NOTICES.md`; written by `npm run build`). Preserve those files when you redistribute a build.
- There is no `SECURITY.md` in this repo. Report a document-exfiltration or XSS path to the owner rather than in a public issue.

## For contributors and agents

Start with [`ACTION_ITEMS.md`](ACTION_ITEMS.md) (human-only gates + current-state snapshot) and the resumable [`ORCHESTRATOR.md`](ORCHESTRATOR.md). Repo-wide rules: [`AGENTS.md`](AGENTS.md). Then the design contract:

- [`docs/design/IMPLEMENTATION_SPEC.md`](docs/design/IMPLEMENTATION_SPEC.md) — pinned signatures, the load-bearing render order, CSS/DOM names, no-slice tiers.
- [`docs/design/LIBRARY_NOTES.md`](docs/design/LIBRARY_NOTES.md) — version-correct integration notes for each library.
- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) — pipeline, module responsibilities, CSS split.
- [`docs/Project_Roadmap.md`](docs/Project_Roadmap.md) — phase status and gates.
- [`docs/FUTURE_WORK.md`](docs/FUTURE_WORK.md) — prioritized issues, dependencies, acceptance and deferred choices.
- [`autodoc/AGENT_INDEX.md`](autodoc/AGENT_INDEX.md) — code-seam map.

Do not reorder the render pipeline or add a document network call. Current document writes are explicit user-requested saves, plus the recovery copies of unsaved text on Windows and in the browser (on by default, bounded, deleted when turned off; docs/design/RECOVERY.md and docs/design/WEB_RECOVERY.md). Any further automatic storage must update that contract and privacy documentation through review before implementation. PRs merge with a merge commit (no squash). `main` is protected: no rebase, force-push, or history rewrite.

## License

GNU General Public License version 3 only (`GPL-3.0-only`). See [`LICENSE`](LICENSE) and
[`RELICENSING.md`](RELICENSING.md). Versions published before 12 August 2026 remain available
under their existing MIT grant ([`LICENSES/MIT.txt`](LICENSES/MIT.txt)). Dependencies keep their
own licences; see [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).

## Links

- Live app: https://mdviewer-c9r.pages.dev/
- Product vision: [`docs/PRODUCT_VISION.md`](docs/PRODUCT_VISION.md)
- Architecture: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)
- Implementation spec: [`docs/design/IMPLEMENTATION_SPEC.md`](docs/design/IMPLEMENTATION_SPEC.md)
- Roadmap: [`docs/Project_Roadmap.md`](docs/Project_Roadmap.md)
- Deployment: [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md)
- Performance budget: [`docs/PERF_BUDGET.md`](docs/PERF_BUDGET.md)
- CI: [`.github/workflows/ci.yml`](.github/workflows/ci.yml)
- License: [`LICENSE`](LICENSE)
