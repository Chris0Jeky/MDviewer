# The browser host (web parity)

Status: **W0, W1, W2a, W3 and W4 implemented; W2b and W5 open.** Contract: Track W in
[`2026-11-13-complete-push.md`](2026-11-13-complete-push.md). This note records how the browser host
meets the native file rules in [`FILE_LIFECYCLE.md`](FILE_LIFECYCLE.md) and where it cannot.

## Seam

Every platform call in the companion shell goes through one typed `Host` (`src/desktop/native.ts`).
Windows runs `tauriHost` (`src/desktop/hosts/tauri.ts`), and nothing else calls `invoke`. The
browser host (`src/desktop/hosts/browser.ts`) is loaded only by a web-shell build (the web build,
`vite.config.ts`, where the shell is the second entry `/desktop.html`; and the test build
`vite build --config vite.desktop.config.ts --mode webhost`) and only outside Tauri. In the Windows
build the selection folds to `tauriHost` and the browser host is not bundled; CI job `webhost` greps
`dist-desktop` to keep it that way. Where the browser lacks `showOpenFilePicker` and
`showSaveFilePicker` (Firefox and Safari today), `browserHost.available` is false and the shell keeps
its file input, Save Copy download and in-memory documents.

## Binding and Save (W1)

- A document is bound only to a handle the user picked (`showOpenFilePicker`), dropped
  (`DataTransferItem.getAsFileSystemHandle`, requested inside the drop event) or launched the
  installed app with (`file_handlers` with `launchQueue`). Tokens and handles live in page memory;
  nothing is persisted until W5.
- On open the host records the file's size, `lastModified` and SHA-256, plus its encoding and line
  endings. The rules are the native ones, mirrored in `src/desktop/hosts/codec.ts` and tested with
  the Rust cases in `tests/browser-codec.test.ts`.
- **Save** re-reads the file and compares its size and digest with what this document last read or
  wrote. Any difference refuses the save as `conflict: changed`, a missing file as
  `conflict: missing`, and nothing is written. Only then does it write through `createWritable`,
  which Chromium commits by swapping a temporary file in on `close()`.
- **What this does not promise.** The native host holds the file open from the comparison to the
  commit. A browser cannot, so a write by another program in that window is not excluded. The UI
  therefore says Save "checks for outside changes before writing", never "conflict-safe".
- **Save** compares bytes, as the native host does: the size first, then the digest. `lastModified`
  is only a hint for following the file (W3), so a touched file with the same bytes saves normally.
- **Save As** asks with `showSaveFilePicker`, offering only the document's kind of extension
  (Markdown, or data and text, as `export_destination` requires; `excludeAcceptAllOption`). The
  picker is the commit point. Chromium can create or empty the chosen file by the time the picker
  returns, so a check after it could only leave an emptied file and a refusal. Every refusal
  (unknown token, mixed endings without consent, size) therefore happens before the picker opens,
  and the text is always written to the confirmed destination. The divergence from native: choosing
  the document's own file after another program changed it replaces it (the user confirmed the
  replacement in the picker), where native refuses. On success the document moves to a new token
  and the old one is revoked; if the document closed while the picker was open, the text is
  written and nothing is bound (`revoked-after-write`). New documents are written as UTF-8 with LF.
- **Exports** (PDF, Save a copy, data copies) stay ordinary browser downloads, as on the web
  today. The browser host has no `save`, so an export can never be written over a bound document.
- **Line patches** (Actionable Markdown) read the current file, place the patches by line and
  expected text (`unplaced` otherwise), keep every line ending byte-for-byte, and write with the same
  check. They apply the main `linepatch.rs` shape rules (1 to 256 patches, one per line, no NUL, no line break in `expect`; the per-line length cap is not mirrored). One retry
  on an outside change matches the native retry. A patched file keeps its mixed endings; only Save
  converts them to LF, after consent.
- **Re-read** (`readDocument`) follows `reload.rs`: same bytes are `unchanged`; a change is held
  without `adopt` (a later Save still conflicts) and adopted with it (new baseline, generation + 1).
  The browser host has no digest-checked tail read, so it ignores `tail` and answers a change with
  the full text (`changed`), including for `.log`/`.jsonl`/`.ndjson`.
- Write permission is asked for (`requestPermission`), never assumed. A refusal reports
  `permission-denied` and keeps the text open.

## Following the file (W3)

A browser has no file watcher. While the tab is visible and the shell listens (`onFilesChanged`),
the browser host reads each open bound document's size and last-modified time at most once a second
and reports the tokens whose stamp moved since it last looked (on first sight, since the document
read the file). The shell then does exactly what it does for the native watcher: `readDocument`
adopts the change into a clean document and patches the reader; a document with unsaved edits keeps
them, shows the conflict bar and marks the file changed, and Save refuses until the change is taken.
Nothing is read while the tab is hidden; returning to the tab looks at once. Only open documents are
followed, never a folder; a deleted file is reported and the re-read answers `missing`. A file whose
metadata cannot be read for a moment (a lock, a permission) is skipped and looked at again next time.
A reported change stays pending until `readDocument` answers: a successful read settles the stamp,
while a failed re-read is reported again on the next look instead of leaving the reader stale.
The service worker's navigation fallback denies `/desktop.html`, so the companion shell entry is
served from the precache rather than `index.html` after the worker takes control.

## The shell on the web (W2a)

The web build serves the companion shell as a second entry, `/desktop.html`, on the browser host;
`/` stays the existing app until the default flip (W2b, with its human acceptance item AI-11). The
whole Windows shell suite (`tests/desktop-e2e/`) also runs on the browser host: project
`webhost-desktop` in `playwright.webhost.config.ts`, against the CSP'd `--mode webhost` build.
There the shared fixture opens real OPFS handles (one folder per file), so documents are bound and
Ctrl+S saves in place; assertions that are about the fallback (a downloaded copy, "In memory", the
file input) reach the same behaviour through its explicit command or a dropped copy, and say so.
Specs that fake the Tauri IPC (`fakeHost.ts`) keep running the Tauri host there.

Running the suite on a file host surfaced, and this slice fixes, two things that were also true
on Windows but never exercised: the workspace's session strip with Save and Save As wrapped over
the editor in a small window (it now stays one line, with the session-status line truncating
rather than hiding — it carries Save Markdown failures), and a dropped item with no file handle
failed the drop (it now opens as a copy).

PDF via Open is available on the browser host since `readPdf` landed (P1b, on main after this
branch was cut): the picker offers PDFs and the shell reads them by handle, so the suite's PDF
cases open through the picker on both hosts rather than by drop.

Not yet on the web shell (W5): the persisted Library and session restore. The browser host's
granted folders, project scan, relative links, local images and templates are in-page only (W4
below), so after a reload the Library is empty, Recent and Pinned stay empty, and session restore
returns no documents. The shell still shows the Library tab, so the default flip (W2b) must state
or hide what is not built yet.

## Granted folders, links, images and templates (W4)

- **Grant model and permissions.** A project is a folder the user picks with
  `showDirectoryPicker({ id: "mdviewer-project", mode: "read" })`; the same folder picked twice is
  one project (`isSameEntry`), up to 64 projects. Grants and scanned files live in page memory
  until W5, and the picker handle can be lost on reload, which is why the browser reports a lost or
  denied grant as "Choose it again." Reading a folder or template first queries `queryPermission`
  for `read`, then asks only through `requestPermission`; a denial, rejection or missing grant is
  reported as the same access error from `scan()`, `openRelative()` and `readTemplate()`, and as
  `unreadable` from `readAsset()`, never assumed. Project removal (`remove()`) drops that
  project's scanned entries immediately; `clear()` drops every project, scanned entry and queued
  scan, so old file ids and handles stop working (`open()`/`readTemplate()` also verify the
  project is still granted). Picked handles and grant state are never persisted.
- **Confinement, and its known limit.** References are resolved as segment lists relative to the
  document's folder inside the granted root (`paths.ts` `resolveReference`, mirroring
  `assets::resolve`): a leading `@` import marker, `/` and `\` separators, `./`/`../`, a dropped
  `#fragment`/`?query`, percent-encoding decoded exactly like `percent_encoding::percent_decode_str`
  (valid `%XX` bytes decode and must be strict UTF-8; invalid escapes such as `notes%ZZ.md`
  and literal percent signs such as `100% done.md` stay literal; invalid UTF-8 bytes such as
  `%FF` are refused), while URLs, rooted/absolute forms,
  any colon (including alternate data streams), control characters (C0, DEL and C1 U+0080-U+009F),
  Windows device names (`CON`, `PRN`, `AUX`, `NUL`, `CONIN$`, `CONOUT$`, `COM0-9`, `LPT0-9`,
  superscript forms, extensions and trailing spaces/dots) and any climb above the granted root are
  refused. **Known limit:** the File System Access API exposes no lstat or reparse-point query, and
  Chromium may follow a symlinked or junctioned directory entry inside a granted folder. A symlink
  or junction already present inside the granted folder cannot be detected or refused by this
  host; only the native host rejects redirecting reparse points (`assets::without_new_links`,
  `library.rs` scan and `read_template`). "Never above the folder" is therefore lexical
  confinement relative to the granted handles, not physical filesystem confinement. This is a
  human acceptance note for W4: grant folders without untrusted symlinks/junctions inside them,
  and do not describe the browser host as rejecting folder shortcuts.
- **Folder scan.** `scan()` mirrors `library.rs`: depth 8, 5,000 files, 10,000 directories and a
  5-second deadline (checked before each directory and inside each folder's entry loop); any bound
  stops the walk and sets `truncated`. It skips `node_modules`, `.git`, `target`, `dist`, `build`,
  `.venv` and `.claude/worktrees` (including case variants and a grant rooted at `.claude`), keeps
  dot-folders such as `.claude`, skips unreadable folders, lists Markdown plus agent data files
  (data extensions under `.claude`/`.codex`/`.agent-harness` or root `.mcp.json`, never credential
  stores), and marks agent files/templates as natively. File ids are opaque, stable per project +
  path across scans, distinct across projects and never reused after Clear (matching native
  `library::Ids`); the scanned map is updated in place per scan and entries no longer seen are
  pruned only after a complete (non-truncated) walk commits, so a truncated rescan keeps unvisited
  ids resolvable. Concurrent scans of one project are coalesced so map updates never interleave; a
  scan whose project is removed/cleared mid-walk rejects without committing entries and stops at
  the next entry or awaited read.
- **Links, images and templates.** Relative links and `@imports` open Markdown documents only
  (extensionless wiki names get `.md`); only `NotFoundError` becomes the missing-file batch error,
  while permission or type failures surface as access/unreadable errors. Local images support
  `png`, `jpg`/`jpeg`, `gif`, `webp` and `svg` only, cap at 20 MB, and resolve from the same
  document binding; failures surface as `not-local`, `unsupported-type`, `unreadable` or
  `too-large`. Templates are read-only, must be Markdown directly inside a granted project's
  `templates/` folder, cap at 1 MB in both raw bytes and decoded UTF-8 size, and go through the
  same permission query/request flow. Nothing in this path needs or makes a network request.
  A trailing-dot link name (`note.`) keeps Rust `Path::extension()` parity: it is not given `.md`
  and is refused as a non-Markdown target. The scan deadline uses a monotonic clock
  (`performance.now()`).
- **Overlapping grants.** When a document's handle is contained by more than one granted project,
  `locate()` picks the outermost project (the longest resolved segment list), so granting both
  `proj` and `proj/docs` resolves `../README.md` from `proj/docs/note.md` against `proj` rather
  than depending on grant order.
- **Offering a grant for a link.** A relative link without a covering grant raises `NeedsFolder`;
  the shell offers "Choose folder…" in place. The offer captures the source document's stable
  logical key and name (`DesktopDocuments.byKey`); after the picker the link is resolved against
  that still-open document using its current binding token (so a mode switch that assigns fresh
  reader ids or a Save As that rebinds it still follows the link, and a tab switch cannot redirect
  it), and skipped with a report if the source closed meanwhile. Back history is recorded only
  when this navigation owns the newest request and actually activated a newly opened document. Cancel, failure, a wrong folder, dismiss/timeout or a library
  clear/removal clears the offer state so the user can retry by following the link again; one
  live offer is shown per source link/attempt so repeated clicks do not stack notices. Granting a
  project from the palette or Library panel announces `mdviewer:library-changed`, which retries
  failed local images in the active reader document and clears stale folder-offer state.

## Proof

`tests/browser-host.test.ts` runs the host on in-memory handles. W4's proof lives in
`src/desktop/hosts/folders.ts` (handle grants, permissions, scan, stable ids, relative opens,
templates and images) and `src/desktop/hosts/paths.ts` (pure path/scan rules), covered by
`tests/browser-paths.test.ts` (Rust mirror cases including literal `%`,
device names and C1 controls), `tests/browser-folders.test.ts` (in-memory folder handles:
permissions, `NeedsFolder`, scan depth/file/directory/time bounds, skips, stable ids/rescan/
concurrent scans, truncated-rescan id retention, mid-walk remove/clear, template raw/decoded
limits, error mapping and overlapping grants), `tests/desktop-links.test.ts` (source capture,
Save As rebinding, folder-offer retry and timeout, no false Back entries) and
`tests/webhost-e2e/folders.spec.ts` (links, imports, images, scan, Library and templates in
Chromium). `tests/webhost-e2e/save.spec.ts` runs the built shell in Chromium on origin private file
system handles. The OS pickers cannot be driven headless, so a test-only override returns those
handles; the app reads, compares and writes them through the same calls a picked file gets. It
checks byte-for-byte round trips for UTF-8, UTF-8 with BOM, UTF-16 LE and BE, and CRLF, LF and CR,
the outside-change refusal, and Save As. In Firefox it proves the fallback: open through the file
input, Ctrl+S downloads a copy.

Not covered by automation: the real OS pickers, permission prompts, a file on a network or removable
drive, the installed PWA's `launchQueue`, and symlinks/junctions planted inside a granted folder
(the browser host cannot detect them; the native host refuses reparse points). These are human
acceptance (AI-11, added with W2; W4's folder acceptance must note the lexical-only confinement
limit).
