# Document index: one list and one search box

Status: implemented on Windows. The browser host has no access to whole folders and has no
Documents panel. Meaning-based search is not implemented; see "Why full text" below.

## What the reader gets

A **Documents** panel (`Ctrl+Shift+F`) over every Markdown file in the pinned project folders:

- With an empty search box, documents newest first under day headings. Filters: **Reports and
  plans** (chosen by words in the file name or its folder: report, plan, audit, review and similar), **Unread**, **All**. A document is marked **New** until it is first
  opened and **Changed** when its text changed after that. **Mark all as read** resets both.
- With words in the box, the best matches and the line that matched.
- It is **off until the reader turns it on**. Turning it off, or **Clear library**, deletes the
  index. The reader chooses the folders by pinning them.

## Rules

1. **Nothing at launch.** The panel is a lazy chunk; the native side opens no file, starts no
   thread and checks no folder until the panel is first shown in a run.
2. **Background work gives way.** One thread at the lowest priority; above 85% total CPU it waits
   up to 1.5 s before each batch of 50 files. It is delayed, never stopped for good, so a PC that is
   always busy still gets a complete index.
3. **Only changed files are read.** A file is read when its size or modification time differs from
   the index. Newest files are read first, so a first run is useful within seconds. After that, OS change
   notices keep the index current; the folders are walked again when the panel is shown more than
   ten minutes after the last walk.
4. **Each document once.** Files with the same text are one document. Two clones of one repository
   (same `origin`) show the newest version of each file. Linked git worktrees, dependency, build,
   archive and backup folders, symbolic links and cloud files not on this PC are skipped. A folder
   the reader pins is always read, whatever its name.
5. **Text stays in the files.** `index.db` (SQLite FTS5, in the app's local data folder) holds
   paths, titles, times, a content hash and a word index. The table is contentless; snippets are
   read from the live file when a result is shown. The word index does reveal which words a
   document contains, so it is deleted with the library.
6. **The webview sends no path.** Results carry opaque library ids and open through
   `library_open`. Titles, names and snippets reach the page through `textContent`.
7. **Derived and disposable.** A damaged index, or one from another schema, is rebuilt.

## Speed budget

Asserted by `stays_within_the_speed_budget` in `src-tauri/src/search_tests.rs` on 4,000 invented
documents, unoptimized, on a shared CI runner:

| | Budget |
|---|---|
| First index | 60 s |
| Check with nothing changed | 5 s |
| One search | 250 ms |
| One edited file | 1 s |

`tests/desktop-e2e/documents.spec.ts` asserts that no search code is loaded and no search command
is sent before the panel is shown. `measure_real_folders` (ignored) measures real folders by hand.

## Why full text

Measured on 2026-12-19 on about 26,500 real documents (250 MB), and for quality on a 6,600-document
subset with 32 questions that a separate agent wrote from the documents: 10 keyword, 9 plain
questions and 13 paraphrases that avoid the document's own words.

| | Right document first | In the top 10 | Cost |
|---|---|---|---|
| SQLite FTS5 | 17 of 32 | 21 | 120 MB index, under 3 min, 39 MB peak memory |
| Meaning only (a 137M-parameter local embedding model) | 15 | 20 | 20 min for a quarter of the documents, and a model in memory |
| Both, merged by rank | 17 | 26 | both |

Meaning-based search did not put the right document first more often; merged with full text it
finds more of them in the top 10. Paraphrases stay weak in every variant (3 to 4 of 13 first).
That does not clearly beat full text, so it is not built. If it is added, it is a second, optional
signal merged by rank, computed only while the PC is idle, with 8-bit 256-dimension vectors
(26 of 32 in the top 10, the same as full size).

Tantivy was also measured: a smaller index (87 MB), but 2.5 times the memory and 120 ms instead of 4 ms for one
changed file, because it writes a segment per commit.

## Where it lives

- `src-tauri/src/search.rs`: the engine (walk, sync, ranking, snippets). No Tauri.
- `src-tauri/src/commands/search.rs`: the thread, the folder watcher, the five `search_*` commands.
- `src/desktop/shell/documents-panel.ts`: the panel. `native.search` exists on the Tauri host only.

## Known limits

- A linked worktree is never listed, so a document that exists only there is not found, and a
  checkout that is behind its remote shows its older text.
- The OS refuses to eject a removable drive while a pinned folder on it is being watched.
- A renamed folder is noticed at the next full check, not at once.
- Only the first 2 MB of a file are indexed.
