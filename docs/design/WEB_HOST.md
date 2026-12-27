# The browser host (web parity)

Status: **W0, W1, W2a, W3, W4 and W5 implemented; W2b open.** Contract: Track W in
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
  installed app with (`file_handlers` with `launchQueue`). Document tokens live in page memory;
  the handles and display metadata are kept by the W5 handle store below.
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

A browser tab keeps Ctrl+W and Ctrl+N for itself, so there the menu, the palette, the tabs and the
New button do not show them (`leaveToBrowserTab`, `src/app/shortcutKey.ts`). Close is the tab's ×,
Delete on a focused tab, or the command; New is its button or the command. An installed app runs in
its own window, where the page does get both keys: the hints show, as in the Windows app. The
commands keep both keys in either case.

PDF via Open is available on the browser host since `readPdf` landed (P1b, on main after this
branch was cut): the picker offers PDFs and the shell reads them by handle, so the suite's PDF
cases open through the picker on both hosts rather than by drop.

## Unsaved text

The shell keeps copies of unsaved text in the browser and offers them back after a reload or a crash, with or without
the File System Access API: [WEB_RECOVERY.md](WEB_RECOVERY.md). The store is separate from the library's, and
**Clear library** does not touch it.

## Library and session (W5)

- **Store.** One IndexedDB database, `mdviewer.library.v1` (object store `state`, key `library`),
  holds a single record `{ revision, state }`. `src/desktop/hosts/handle-store.ts` opens it lazily
  on the first library or session call, never at page load or first paint. `state` is only File
  System Access handles and display metadata: Recent (up to 500), Pinned (up to 64), Projects (up to
  64), seen stamps (up to 5,000), the session list (up to 32) and the reopen-on-launch preference.
  It never holds document text, bytes, digests, sizes, encodings or line endings; session entries
  also carry only ephemeral owner-tab ids, and entries carry an opaque random `handleKey` shared by
  every stored reference to one handle. `sanitizeState` (async, so handle identity uses
  `isSameEntry`) drops unknown fields and malformed records on every read and write, caps metadata
  string lengths, gives each underlying handle one canonical id and handle reference across lists
  (dropping a duplicate handle in one list and an id collision with a different handle - even one
  with the same file name - or with a project id), strips project scopes and seen stamps whose
  project no longer exists (or whose relative path climbs), validates session owner ids, and
  clamps future seen stamps. Distinct same-named files are reconciled by their stored `handleKey`
  without pairwise `isSameEntry` calls; only legacy/hand-written entries without a key fall back
  to real identity comparisons. The store sanitizes once per read/write; the coordinator does not
  repeat the pass on adopted snapshots. Clear library does not delete the database: it writes an empty state
  (keeping the preference) with bumped `clearEpoch` and `sessionEpoch`.
  `tests/browser-library.test.ts` asserts the stored record carries no content marker or
  content-derived fields and covers the sanitize rules; `tests/handle-store-idb.test.ts` covers
  the store against a minimal IndexedDB (lazy open, blocked retry, CAS, sanitized writes, aborted
  transactions); `tests/webhost-e2e/library.spec.ts` inspects the record in Chromium.
- **Coordinator.** `src/desktop/hosts/library.ts` mirrors the native rules of `library.rs` and
  `commands/library.rs` over the store: `list`, `scan`, `open`, `pinDocument`/`pinEntry`, `unpin`,
  `forget`, `markSeen`/`markSeenMany` (one store write), `addProject`, `clear`, `readTemplate`, and
  `session.record`/`restore`/`setting`, with `browser.ts` wiring them to the `Host`. The store is
  loaded once through a shared promise, and snapshot reads are serialized with mutations, so a
  concurrent startup read cannot apply stale state over a write; writes are compare-and-swap on
  the stored revision, so two tabs' list changes merge and a Clear in one tab is not undone by an
  open or carried session entry from before it in another tab; every adopted state also keeps
  the folder resolver in step, so a project another tab added is scannable after a refresh. A failed write keeps
  the change in memory and reports the native errors (`The library file could not be saved...`,
  `The library could not be cleared...`); if another tab moves the store while such a pending
  change is still unsaved, the pending change is kept in memory and reported unsaved instead of
  being discarded (an explicit Clear still wins and clears both). `session.setting` returns
  `persisted: false` when the preference only lasts this run. Without IndexedDB the coordinator
  degrades to memory for the page. Clear still tries to write after an unreadable load once
  storage answers, as native Clear does. Picker, drop, link and Save recording is best-effort
  without holding the picker or the opened document (the epoch read starts alongside reading the
  chosen files; the Recent write is not awaited). Session recording and pin-by-token cover bound
  text documents only: PDF tabs have their own token registry and stay out of the session/pin
  claim until the PDF workbench adds that contract, though PDFs still appear in Recent and can be
  pinned from the Library list by id. A Library open records Recent and marks a project file seen
  before it returns; a scanned file keeps the opaque id the scan gave it, so the scan row and
  Recent agree.
- **Display metadata limits.** The browser exposes only a handle's name, not an absolute path, so
  a project's `path` and a file's `dir`/`path` show the granted folder name (`proj`, `proj\docs`,
  `proj/docs/a.md`) rather than a drive path. Seen stamps use `p:<projectId>:<relative lowercase>`
  (case-folded as native `seen_key`); because the browser has no absolute path to key them by,
  unpinning a project drops its seen stamps and scopes (keeping entry display metadata), and
  re-pinning the same folder starts its files unseen, unlike native path-keyed marks. Stored
  recent/pinned/session entries share one canonical id per handle and keep their project id and
  relative path so a rescan seeds the same opaque id; scan ids are random per project + path and
  never reused after Clear or project removal.
- **Session restore and permission.** `session.record` writes this tab's open bound tokens first,
  then files carried from the last session that were not reopened, then entries another tab
  recorded (up to 32, deduplicated by handle), so two tabs' sessions merge instead of replacing
  each other. The entry that was shown, when it is not this tab's first, is kept by id as
  `sessionActive`; the tab that recorded last decides. Session entries carry the owner-tab ids of the tabs that have them open: each page
  holds a Web Lock `mdviewer-tab:<id>` for its lifetime, and recording prunes owner ids whose
  locks are gone (a browser without Web Locks treats stored owners as live). Closing a file
  releases only this tab's ownership, so a file another live tab still has open stays; closing
  the last owning tab removes it, while a tab closed with a file open leaves the file as a
  carried entry; a reload's released lock cannot leave a stale owner behind. Files this tab
  restored or recorded as open are in its open set, matching native
  `record_session`/`settle_restore`; a Clear or turning reopen-off/on bumps `sessionEpoch` (Clear
  also `clearEpoch`) and drops carried entries and stale ownership in other tabs. A carried entry
  is kept only while it is still in the stored session, so a file another tab opens and closes is
  not resurrected by a stale tab. If a Clear or reopen-off lands while `session.restore` is rereading
  files, the restore discards those documents, releases their host tokens and returns an empty
  batch. `session.restore`
  reopens only handles whose permission still `queryPermission` reports `granted`; it never calls
  `requestPermission`, so startup cannot raise a browser prompt. Restore and ordinary batch opens
  enforce the aggregate
  25 MB text limit as native `read_batch_with_pdf_limit` does - charging the larger of raw bytes
  and decoded UTF-8 per file, starting from the text bytes of documents already open in the tab
  (launch files are drained before restore) — passing the already-used size to the host before it
  reads or decodes the next file; an over-budget file is reported in the batch and left carried,
  not marked reopened. Its carried/owned update is serialized and epoch-checked, so a Clear during a
  slow restore wins. A blocked or denied file is reported in the batch and stays in the carried
  list until it reopens (a Library click may request permission, and the next session record
  then owns it) or the library is cleared. With reopen-on-launch off, no session is recorded, an
  existing stored session is emptied and restore returns nothing. `main.ts` sets
  `data-session="ready"` on `<html>` once startup restore has settled, so tests need no timeout
  to know it did not run.
- **Browsers without File System Access (Firefox and Safari today).** `browserHost.available` is
  false; the shell registers no Library tab and no library command, and `takePending`, `session`
  and `library` methods return empty results without touching IndexedDB. The file input and Save
  Copy fallbacks stay in use. `tests/webhost-e2e/library.spec.ts` asserts in Firefox that no
  Library tab is offered and the Library database is never opened.

## Granted folders, links, images and templates (W4)

- **Grant model and permissions.** A project is a folder the user picks with
  `showDirectoryPicker({ id: "mdviewer-project", mode: "read" })`; the same folder picked twice is
  one project (`isSameEntry`), up to 64 projects. The handle identity and capacity are re-checked
  inside the persisted mutation, so two tabs picking the same folder converge on one stored project
  id and two tabs adding different folders at the limit reject the later addition instead of
  evicting an existing project; a rejected or duplicate local grant is dropped. Resolved grants and scanned ids live in host page
  memory, synced from the W5 handle store's persisted project handles; a scan is seeded with the
  stored ids and seen stamps of the project's remembered files. A picker handle can still be lost
  or denied on reload, which is why the browser reports a lost or denied grant as "Choose it
  again." Reading a folder or template first queries `queryPermission`
  for `read`, then asks only through `requestPermission`; a denial, rejection or missing grant is
  reported as the same access error from `scan()`, `openRelative()` and `readTemplate()`, and as
  `unreadable` from `readAsset()`, never assumed. Project removal (`remove()`) drops that
  project's scanned entries immediately; `clear()` drops every project, scanned entry and queued
  scan, so old file ids and handles stop working (`open()`/`readTemplate()` also verify the
  project is still granted). Only handles and display metadata are persisted (W5); permission
  itself is never assumed and is queried (or, for a user action, requested) again after reload.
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
  dot-folders such as `.claude`, skips unreadable folders, lists Markdown plus readable agent files
  (data, HTML, source code and diff extensions under `.claude`/`.codex`/`.agent-harness` or root
  `.mcp.json`, never credential stores), and marks agent files/templates as natively. File ids are
  opaque random ids, stable per project + path across scans (seeded from stored scope on reload),
  distinct across projects and never reused after Clear or project removal (matching native
  `library::Ids`); the scanned map is updated in place per scan and entries no longer seen are
  pruned only after a complete (non-truncated) walk commits, so a truncated rescan keeps unvisited
  ids resolvable. Concurrent scans of one project are coalesced so map updates never interleave; a
  scan whose project is removed/cleared mid-walk rejects without committing entries and stops at
  the next entry or awaited read.
- **Links, images and templates.** Relative links and `@imports` open Markdown documents only
  (extensionless wiki names get `.md`); only `NotFoundError` becomes the missing-file batch error,
  while permission or type failures surface as access/unreadable errors. Local images support
  `png`, `jpg`/`jpeg`, `gif`, `webp` and `svg` only, cap at 20 MB, and resolve from the same
  document binding; failures surface as `not-local`, `unsupported-type`, `missing` (no such file), `unreadable` or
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

`tests/browser-host.test.ts` runs the host on in-memory handles, including the W5 wiring
(recents from opens and saves, memory-only setting fallback, inert library/session without File
System Access). `tests/browser-library.test.ts` proves the W5 coordinator on a revisioned in-memory
store shaped like IndexedDB: round trip across a reload, caps, canonical ids and same-name handle
identity conflicts, pin/unpin/forget, seen marks and batched mark-seen, Clear and off/on epochs,
Clear after an unreadable load, session carry, per-tab ownership across two live tabs, query-only
restore, the 25 MB restore budget, persistence failures and pending-change conflicts across tabs,
templates read-only, and no stored content. `tests/webhost-e2e/library.spec.ts` proves in Chromium with real OPFS handles:
Recent, Pinned, Projects and seen marks across reloads; session restore reopening a bound file;
restore off and Clear keeping the preference; the stored record shape without content; and (with
a prototype permission override) that startup restore queries only while a Library click requests
and opens. In Firefox it proves no Library tab is offered and the Library database is never opened. W4's proof lives in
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

Not covered by automation: the real OS pickers, real permission prompts, a file on a network or
removable drive, the installed PWA's `launchQueue`, and symlinks/junctions planted inside a
granted folder (the browser host cannot detect them; the native host refuses reparse points).
Two-tab races are unit-tested with two coordinators over one revisioned store, not driven across
two real tabs. These are human acceptance (AI-11, added with W2; W4's folder acceptance must note
the lexical-only confinement limit).
