# Changelog

All notable changes to MDviewer, grouped by what a reader or writer would notice. Numbers in
brackets are the pull requests that delivered each change on `main`. Dependency updates, CI and
agent-tooling changes are summarised at the end, not listed one by one.

The web app and the Windows app share one version from 1.0.0 on. Before that, the web app's
`package.json` said 0.1.0 and the Windows app's manifests said 0.2.0; no version was tagged.

## [Unreleased]

On the website now; in the Windows app with the next release.

- Text or a space after an equation on its closing `$$`, as in `$$E=mc^2$$.`, no longer turns the rest of
  the document into one red error, and text after a closing `$$` line is no longer dropped. A code block
  marked `math` now shows as an equation, as on GitHub [#521].
- Subtitles no longer lose the words of a cue that has a blank line or a line of spaces in it, as YouTube's captions
  do. nginx and Apache `.conf` files open as code instead of a broken table, with secret values still hidden and
  comments left out; they, YAML, TOML and JSON views say how many comments they leave out [#528].
- A click on a task, choice, field or chip changes its own line even when the text moved since the page was drawn (a new
  indent, typing beside it, another program's write), or changes nothing and says so. A menu closes when its page does,
  a second quick click is no longer dropped, and what you typed into a field is there again when you reopen it after a click elsewhere [#580].
- When the file of an open document is deleted or moved, Save asks where to put the text, and closing it asks first;
  before, Save said there was nothing to save [#580].
- An edit you undo while its code is still being coloured no longer shows after you switch to another tab
  and back. Only the page was wrong; the text and the file were not [#504].
- Text in braces, such as `/users/{id}` or `{1, 2, 3}`, is no longer removed from the page, and
  `{1,3}` after a code block's language highlights those lines. Two headings with the same `{#id}` no
  longer stop the document from showing: the later one gets a numbered id [#522].
- Words that vanished or changed on the page stay as typed: placeholders and types in angle brackets (`<your-name>`,
  `Array<T>`), text after a mention of a tag such as `<details>` in a sentence, options and paths (`--help`, `../docs`, `main..HEAD`),
  `a,,b`, and `^[a-z]` in a regular expression or `^[1]` as a citation. Links to a line of a file (`render.ts:12`) keep their address [#582].
- Section links written for GitHub, such as `#1-set-up` or `#-features`, reach numbered, emoji, small and repeated
  headings. "(c)" and "(r)" stay letters, `www.example.com` is a link, and code blocks marked `zsh`, `golang`,
  `jsonc`, `console`, `patch` and the like have their colours [#531].
- One very long line of minified code or base64 no longer stops the page or the editor for up to a minute: lines of code
  of 1,000 characters or more stay without colours, and in the editor lines of 3,000 [#581].
- A table longer than a page repeats its header on the pages it continues on, in the preview and both
  exports. It is left off where it would take more than a quarter of the page or push out the next row.
  A wide table (seven columns or more) keeps its smaller type wherever the header is repeated [#502].
- Headings such as "Links", "Title" or "Method" are back in the outline and the contents, and links to them
  work. A tag you mention but never close (`<title>`, `<script>`, `<!--`) or cut off in the middle is shown as
  text instead of hiding the rest of the document, and HTML comments no longer raise the notice about blocked
  HTML [#523].
- A document with a page full of footnotes is no longer refused at some zoom levels and display scales,
  and footnotes longer than a page continue on the next one instead of being cut off. Page totals now
  count the pages that hold only footnotes [#503].
- Footnotes keep all they say in the PDF. Only the first paragraph used to be printed, and a note cited in a
  heading or in another note could be missing. Notes with a list, table or code are now listed at the end of
  the document. Contents entries no longer lose words when a heading holds a link or a footnote [#524].
- On Windows, turning crash recovery off now holds in a second Windows session of the same account, instead
  of being undone by that session's next change to the library [#506].
- In the editor, Tab and Shift+Tab indent and outdent the selected lines instead of replacing them. Bold and
  Italic keep lists, headings, quotes and tables intact, Numbers counts nested lists level by level, and
  Replace all says how many it replaced and leaves you where you were [#525].
- Shortcuts work on Russian, Greek, Arabic and Hebrew keyboards wherever the key types a letter, such as Ctrl+S.
  Palette commands keep the focus they set, screen readers hear every document switch but not the word count at each
  key, and links or files that cannot open say why. A browser tab no longer offers Ctrl+N and Ctrl+W [#526].
- Data files show text such as `<name>`, `{name}`, `&lt;` and `--help` in messages, descriptions and chats exactly as
  written, instead of dropping or changing it. Comments in scripts inside YAML and JSON are no longer shown as
  headings [#527].
- Easier to read: with the Nord code theme, the Markdown source in Light and Sepia is no longer nearly
  invisible; in the reader's dark theme, links, headings, quotes and tables inside callouts stand out
  from their pale box; the word count and the hint in an empty source pane are darker [#529].
- The website's writing page opens UTF-16 files, such as those Windows PowerShell writes with `>`, as text
  instead of garbage. A file in an older encoding, such as a plain CSV from Excel, is refused with what to
  do, so saving can no longer keep damaged letters [#530].
- The Documents panel names a file by the `title:` in its front matter or by an underlined heading, no longer by a
  comment in front matter, and a search without accents (`cafe` for "café") shows the matching line. It reads
  every document once more after the update; until then the old names stay [#532].
- In Chinese, Japanese and Korean text, bold and struck words that end or start with a sign, as in `**重要：**请`, no longer
  show their asterisks; stars that mean something else (`0.45**（p<0.01）`, `张**、李**`) stay as they are [#578].
- Arabic, Hebrew, Persian and Urdu read right to left, block by block, in the reader, the preview, both
  PDFs and the source editor. List markers, quote bars and table columns start at the right, and
  sentences end where they should. Code and math stay left to right [#533].
- Notebooks show Markdown and HTML outputs and pasted images, not an object's name or nothing, progress bars as they
  ended, and all cells after an HTML tag that is cut off or never closed. In all documents, screen readers hear what
  a diagram is, a failed diagram says why, and an image that cannot be loaded leaves its name [#540].
- Long checklists, documents with thousands of footnotes, and changelogs that repeat a heading such as "Fixed"
  thousands of times open much faster: a list of 20,000 tasks by about 4 seconds [#536].
- A link to a section of another document (`other.md#set-up`) opens it at that section, and says so when it has none;
  Back returns to where you were. Parts you unfolded no longer fold up when the file changes or while you type in
  them. The reader keeps its text size for the next launch [#539].
- CSV files with semicolons and decimal commas, as Excel writes in most of Europe, open with the right columns, as
  do `.csv` files with tabs. Excel's `sep=;` first line is followed, not shown, and empty lines are no longer rows.
  The file itself stays as it was [#535].
- Two tabs of the website no longer undo each other's settings. A first visit on a dark system stays dark instead of
  turning light, scroll bars follow the chosen theme, dark `[/]`, `[!]` and `[?]` task marks stand out, and the
  embedded reader has readable text in its dark theme and the app's own font and size [#537].
- A pinned project lists all its Markdown, also what you have seen. Reload from disk shows a picture that changed. A
  restart shows the document you looked at last (after a PDF or an unsaved note: the first tab). A `.patch` file shows
  each commit's subject, author and message above its files, and notebooks show images named through a reference [#544].
- Download PDF is much faster for long documents, because drawing a page no longer copies all the others with it. The
  file is somewhat smaller too, with exactly the same pixels [#547, #551, #552].
- Download PDF no longer prints a hyphenated word over its neighbours or breaks a line in another place than the
  preview, and the hyphens at line ends are there [#551].
- Code blocks labelled with a file, such as `ts:src/app.ts` or `main.py`, have their colours. Lua, SCSS, Less, Dart, Batch,
  Objective-C, Perl, Elixir, Haskell and 21 more languages have colours too, and blocks labelled `output`, `tree` or
  `none` no longer raise a warning [#577].
- Links in Download PDF can be clicked: web and mail addresses, the contents list, footnotes and links to a section
  of the document [#558].
- Config files keep keys with spaces (`server string = Samba`), values that go on in the lines below, as in `tox.ini`
  and systemd units, and headings with a comment; `api key = …`, private keys and lists of `api_keys` are hidden too.
  A `;` or tab table below a title has its columns, subtitles without blank lines are cues again, and a chat log
  counts each reply's tokens once [#583].
- In Firefox, a document with a table that runs over a page shows its pages again, instead of "Something went
  wrong" [#553].
- Note boxes written for Obsidian (`> [!info] My title`), Docusaurus and VitePress (`:::info`, `:::note[My title]`), Quarto
  and MkDocs (`!!! note`) show as boxes. Their marks stood in the text, and MkDocs notes became code blocks in part. After
  a kind in small letters, as in `> [!note] My title`, the rest of the line is now the title [#579].
- More of what documentation sites write shows as meant. Titles of note boxes have their bold text, code and links, a
  heading that opens a Quarto note is its title, and MkDocs tabs (`=== "Python"`) are boxes, one below the other, not
  code blocks. The marks around columns, tab sets and code groups (`::: {.column}`, `::: code-group`) no longer stand in
  the text. A code block shows the file it names: `title="app.js"`, `filename=`, `[app.js]` or `ts:src/app.ts` [#PRNUM].
- Closed sections (`<details>`) are open on the pages and in the PDF. Front matter with keys such as `date created:`, or
  in Hugo's `+++` form, is no longer a giant heading. Save as PDF suggests the document's name, and links in the preview
  open in a new tab; one to a file says why it cannot open, and no longer prints as an address of this website [#538].
- In the reader's dark theme, notes, tips and warnings are dark tinted boxes instead of bright ones, and highlighted
  text and math mistakes suit the dark page. Faint comments in code are easier to read, also in the
  source pane; on the pages and in the PDF only the faintest ones (Nord, Min, One) changed [#546].
- In a PDF, links and bookmarks go to the place they name, and Back (`Alt+Left`) returns to where you were. Deleting a
  page keeps your place in the thumbnails, so `Ctrl+Z` works at once. `Alt+Shift+N/P/D` count PDF tabs, zoom steps go
  below 50%, and `Ctrl+P` says how to print a PDF [#543].
- After a link, bookmark or page number in a PDF, a button in the toolbar goes back and names the page, so a
  phone has a way back too. In a narrow window a bookmark closes the panel that covered its page, and holding Enter on
  Delete takes one page, not one after another [#549].
- Long documents keep your place. Back (`Alt+Left`, or a phone's own Back) returns to a link, footnote or outline entry
  you followed inside a document. Another text size, a narrower window or opening Edit keeps the words you were reading
  on screen. The outline marks the section you are in, and `Ctrl+K` finds a section by its title. Screen readers say a
  heading's title without the names of its two buttons, and highlighted, added and removed code lines show on the dark
  theme [#550].
- In a narrow window, a bookmark or heading chosen while the panel opens for the first time keeps the focus, so Enter
  goes there instead of leaving the panel open over the page [#556].
- Subtitles show their words without the tags and times that automatic captions put between them, and name who speaks.
  A notebook's progress bar shows how far it got, or a sentence says that a widget is not shown. In Download PDF a
  section's title has its triangle again instead of a stray "1." [#548].
- The names GitHub gives to emoji, such as `:rocket:` and `:white_check_mark:`, show as the emoji, also in raw HTML
  and the contents list. Code, addresses and data files keep them as written [#576].
- On Windows, copies of unsaved text no longer pause because a virus scanner or a backup is reading the app's list of
  copies at that moment [#566].
- A README's logo that comes in a light and a dark version shows the one for the theme you read in, instead of always the
  light one or both. Such pictures, and images listed in several sizes, no longer raise the notice about blocked
  HTML [#575].
- Long paragraphs no longer lose up to three lines at the foot of a page. It happened in the preview and both PDFs where a
  page ended inside a hyphenated word, or inside a string longer than a line such as a key or a long address. A word is
  now broken between syllables [#568, #569].
- A table cell longer than a page, such as a long listing or a long comment in a CSV file, continues on the
  next pages. Its last lines used to be missing from the preview and the PDF, or the document did not show. Long tables with
  `align="left"` or `align="right"` show whole too. Firefox still refuses most of these documents [#568].
- Equations written as `\( ... \)` or `\[ ... \]`, as LaTeX and most chat assistants write them, show as equations. They
  used to show as plain text in brackets, with some of their signs gone. That includes chat logs. An escaped bracket such as `\[1\]` stays a
  bracket [#574].

## [1.0.0] — 2026-12-24

[Released](https://github.com/Chris0Jeky/MDviewer/releases/tag/v1.0.0) on 24 December 2026. Prepared 2026-12-20 from `main` at `7978607` and brought up to date with `main` at `e78f5a6`.
Covers everything since the first commit (2026-06-25). Release notes: [`docs/RELEASE_NOTES_v1.0.md`](docs/RELEASE_NOTES_v1.0.md).

### Page-safe PDFs (the core)

- Markdown becomes a paginated A4 or US Letter preview. Code blocks, figures, tables and callouts
  stay on one page when they fit. A block taller than a page degrades on purpose: a slight
  shrink-to-fit (at most 1.15× a page), then a clean split. A split table does not repeat its header yet [#498].
- Two exports from the same pages: **Print / Save as PDF** (vector, selectable text) and
  **Download PDF** (raster fallback). The PDF is always dark-on-white, whatever the screen theme.
- Long list items and checklists break like paragraphs instead of leaving half-empty pages; inline
  and fenced code no longer hyphenate [#99, #259].
- Nothing is dropped or hidden when a block cannot stay whole [#237]; a text-level completeness
  audit, footnote pages and a pinned Paged.js version keep pagination stable [#350].
- Download PDF draws shrunk blocks where the preview does, including nested ones, and can be
  cancelled [#261, #352]. Its resolution no longer depends on preview zoom [#89], and its scale is
  bounded [#154].
- Footnotes sit at the foot of the page that cites them and keep their numbers in the PDF
  [#84, #160]. SVG diagrams, the table of contents and task boxes paint correctly in the raster
  PDF [#157].
- Page furniture: margins, body font and size, running header, page numbers, title page and code
  line numbers. Running headers with quotes, backslashes or line breaks no longer break the page
  CSS [#103, #145, #153].
- Both PDF paths work offline once the app's assets are cached, and refuse cleanly when required
  CSS or fonts are missing [#114, #178].
- Equations wider than the page or a table cell are fitted to it, and a numbered equation keeps its
  label clear [#425, #430, #433]. A shrunk code block inside a quote stays whole [#435].
- Print keeps the colours of code, which used to come out black. Download PDF has no grey frame around
  the page and no gap inside callout titles [#458, #481].
- Long documents lay out faster: a 1 MB one takes about half the time [#436, #438].

### Rendering

- Syntax highlighting (Shiki, six light/dark theme families), math (KaTeX), diagrams (Mermaid 13),
  footnotes, an automatic or author-placed table of contents, task lists and `:::note`-style
  callouts.
- GitHub alerts (`> [!NOTE]`, `[!TIP]`, `[!IMPORTANT]`, `[!WARNING]`, `[!CAUTION]`) render as
  callouts [#375].
- Heading links work with non-Latin headings across the reader, the TOC and the PDF [#351], and a
  TOC entry links the heading it names even past a same-text smaller heading [#376].
- Front matter shows as a Properties card and stays out of the PDF [#221].
- Unknown fence languages fall back to plain text with a warning [#161, #177]; grammars load only
  when a document needs them [#162, #172].

### Web app

- A split workspace: syntax-coloured source beside the live paginated preview, with Markdown,
  Split and Preview views and a draggable, keyboard-operable divider [#36].
- Installable and usable offline as a PWA, with an update prompt that never swaps the app under an
  open document [#48].
- **Open Markdown** (`Ctrl/Cmd+O`) and **Save Markdown** (`Ctrl/Cmd+S`) [#88]; undo the latest
  document close in the tab [#91].
- Phones: the welcome actions stay reachable and the toolbar is a single-row strip [#86, #101]. The
  browser's theme colour follows the screen theme [#102].
- With nothing open, Preview no longer points at the hidden source pane: it offers **Start writing**,
  which opens the editor beside the pages [#427].
- Very large documents have a measured budget: a soft confirm at 250 kB and a hard refusal at
  25 MB, including pastes into the editor [#110, #118].
- A late file read no longer steals focus from a newer document [#139]; unreadable files are
  reported as unreadable, not as the wrong type [#122].
- The companion shell also runs in Chromium browsers (`desktop.html`): open and Save over the File
  System Access API, follow open files, granted folders, and a Library and session kept across
  reloads (handles and names only, never content) [#323, #355, #357, #359, #402].
- Unsaved text is offered again after a reload, a crash or a closed browser. The copies stay in this
  browser, expire 7 days after the tab closes, and can be turned off and deleted [#464, #467].

### Windows app (preview)

- A continuous Markdown reader in its own window, with a heading outline, text size, light, dark
  and sepia themes, multiple open documents and Explorer file opening. The editor and the PDF
  workspace load only when used [#158].
- A slim bar with tabs, a More menu, a command palette, a side panel and a status line [#260].
- **Edit** (`Ctrl+E`): the source beside the live document, patched as you type [#271]. **New**
  (`Ctrl+N`) starts a blank note [#183]; **New from template…** fills `{{placeholders}}` from a
  pinned project's `templates/` folder [#286, #295].
- **Find and Replace** in the source, with the current match kept visible [#188, #191];
  **Format** for bold, italic, code, headings, links and lists with native Undo [#211].
- Session positions and keyboard document navigation (`Alt+Shift+P/N/D`) [#212].
- **Save** (`Ctrl+S`) writes back to the file in its own encoding and line endings and never
  overwrites outside changes; **Save As** (`Ctrl+Shift+S`) binds the document to a new file
  [#226, #231, #331, #394].
- Open files follow changes on disk, with a non-modal bar when you have unsaved edits; busy
  append-only logs are tail-read [#233, #311, #330, #332, #396].
- **Unsaved text survives a crash**: copies of unsaved Markdown are kept on this PC and offered back at the
  next start. On by default; turning it off deletes them, and the uninstaller asks about leftover ones
  [#446, #453, #462].
- Opening a file that is already open shows its tab, PDFs included, with the newest version when it has no
  unsaved changes [#479, #482, #483]. In a Chromium browser text files do the same [#483]. A click on a tab right after typing is no longer lost [#482].
- Reopen the last session's files on launch (paths only; can be turned off) [#241, #336].
- Relative links between Markdown files, `@path` imports, local images next to a document, and
  Back/Forward (`Alt+Left/Right`) [#239, #283, #377].
- Local images also show in the Export PDF workspace and its PDF, through the reader's scoped
  image read [#426].
- **Library**: recent files, pinned files and pinned project folders, agent files grouped, and
  marks for files changed since you last read them [#264, #290, #320, #389].
- **Documents** panel (`Ctrl+Shift+F`): one list of the Markdown in all pinned folders and a word
  search across them. Off until turned on; the index holds no copy of the document text [#413].
  Edited and deleted documents leave the index promptly, the newest copy of a document in several
  clones is the one listed, the list rechecks while it stays open, and an unpinned folder drops
  out at once [#420]. The first index of a large folder no longer crawls on a busy PC, and its progress
  stays in view [#471, #476]. In a large library the first documents show
  before the rest is read: after 3.6 seconds instead of minutes with 25,739 real files [#493].
- **Read PDFs** in their own tab: pages drawn on demand, text selection, Find, outline,
  thumbnails, zoom and password prompts. PDF scripts and launch actions never run [#322, #344, #392].
- **PDF pages**: reorder, rotate, delete, duplicate, insert blank pages, images or pages from other
  PDFs, extract, undo/redo and **Save a copy** [#356]. Zoomed out, they work on the page you asked for
  [#478]. Closed and hidden PDFs give their memory back [#475].
- Start-up paints in the theme colour, the native window follows the screen theme, and switching
  back to a tab takes about 50 ms [#294, #297, #391].
- Writing space is larger by default, and editor controls appear only once the workspace is ready
  [#187, #192]; the bars above the page take less height [#492]. PDF progress and save outcomes stay visible in every layout [#180, #210].
- Reader write-backs keep the view still; Undo is on `Ctrl+Z`, and focus returns when its notice
  closes [#345, #388].

### Readable data files

- JSON, JSON Lines and plain text open as a readable document (overview, tables, sections) while
  Edit and Save keep the raw text byte for byte [#269, #270, #272, #280].
- A conversation lens for chat and agent transcripts [#273].
- YAML (including multi-document), TOML, CSV and TSV [#281, #284, #288, #326, #387].
- Copy a value, a path or a subtree, and save a readable view as Markdown [#289, #316].
- A readability pass; wide tables scroll inside their box; collapsed tool calls still export
  [#293, #349].
- HTML shown sanitized; common source-code files as one highlighted block; `.diff`/`.patch` as
  per-file sections with line counts; XML as an element tree; `.srt`/`.vtt` subtitles as a cue
  timeline with a Problems list [#347, #400, #403].
- Jupyter notebooks (`.ipynb`, v3 and v4): Markdown cells render, code cells are highlighted with
  their execution count, and outputs show as text or checked raster images. Nothing in a notebook
  ever runs [#404].
- Config files (`.env`, `.ini`, `.properties`, `.conf`) as key/value tables with their sections.
  Values that look like secrets (passwords, tokens, keys, `user:pass@` URLs) stay masked until
  clicked and stay out of the PDF [#419].

### Actionable Markdown

- Task boxes, choices, fields and chips in the reader can be clicked, and each click writes a
  byte-exact, conflict-checked line patch back to the file, with Undo [#244, #252, #263, #268,
  #378, #398].
- An embeddable `<mdviewer-reader>` element (`npm run embed:build`) that reports the same patches
  to its host page and never writes anywhere itself [#318].

### Privacy and security

- Documents never leave the device. Every rendered fragment is sanitized; automatic remote
  resources are stripped, and Mermaid output is sanitized again [#28, #143, #148].
- The public site sends only content-free usage data (closed choices, size buckets and counts),
  behind a one-line Beta bar with Choose and OK. Global Privacy Control and Do Not Track turn it all
  off. It sends no JavaScript error reports, because an error message could quote a document
  [#105, #107, #109, #112, #123, #124]. Local runs and the Windows app send nothing.
- Settings are validated when loaded and when changed [#141, #152].
- The Windows host refuses device names and alternate-data-stream names, and bounds native PDF
  reads [#314, #392].

### Licence

- GPL-3.0-only from 2026-08-12. Versions published before that date stay available under their MIT
  grant [#46]. Builds carry the GPL text, a corresponding-source notice and third-party licences.

### Developer-facing

- Node 24 is the supported floor (Node 20 dropped) [#64, #159]. CI covers typecheck, lint, unit
  tests, the production build, Chromium e2e with the no-cutoff test, Firefox authoring, the
  browser host, and a Windows build with a native smoke of the real executable.
- `npm start` builds and serves the app locally; every merge to `main` tests and deploys the web app
  [#116, #117, #126, #445].
- Many dependency updates through Dependabot, each qualified against the PDF tests.
- The native clippy gate passes on Linux as well as Windows [#418]. The agent safety hooks
  validate their input, redact failure details and scope their exceptions more tightly
  [#408, #409, #410, #411, #412].
