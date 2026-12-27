# Document index: one list and one search box

Status: implemented on Windows. The browser host has no access to whole folders and has no
Documents panel. Meaning-based search is not implemented; see "Why full text" below.

## What the reader gets

A **Documents** panel (`Ctrl+Shift+F`) over every Markdown file in the pinned project folders:

- With an empty search box, documents newest first under day headings. Filters: **Reports and
  plans** (chosen by words in the file name or its folder: report, plan, audit, review and similar), **Unread**, **All**. A document
  written since the list was turned on is marked **New** until it is first opened, and any document is
  marked **Changed** when its text changed after it was last opened. The reader's own writes (Save,
  Save As and the actionable controls) count as opening it, so they mark nothing. A document that is
  renamed or moved outside MDviewer keeps its mark: read stays read (owner decision 2026-12-23). What was there
  before counts as read; **Mark all as read** moves that line to now.
- With words in the box, the best matches and the line that matched.
- It is **off until the reader turns it on**. Turning it off, or **Clear library**, deletes the
  index. The reader chooses the folders by pinning them.

## Rules

1. **Nothing at launch.** The panel is a lazy chunk; the native side opens no file, starts no
   thread and checks no folder until the panel is first shown, or a project is pinned or unpinned, in
   a run.
2. **Background work gives way.** One thread at the lowest priority; above 85% total CPU it pauses
   before each batch of 50 files for as long as it worked since the last pause, at most 1.5 s. So on
   a PC that is always busy the index takes about twice as long, and is still complete.
3. **Only changed files are read.** A file is read when its size or modification time differs from
   the index. Newest files are read first. What is newest is known only once every folder was walked, so a
   first index first looks around for 2 seconds and indexes the newest 200 files it met, then walks and
   replaces those. After that, OS change notices keep the index current; the folders are walked again
   when a project is pinned or unpinned,
   when the panel is shown more than ten minutes after the last walk or after the OS reported lost
   notices, and every ten minutes while the panel stays on screen. Windows does not report every
   lost notice (its notice buffer can overflow without a signal), so the walk on time is what catches up.
   Pinning or unpinning a single file does not start a walk: only folders are indexed. A clone whose
   `origin` changed is compared with other clones again at the next walk, although its files did not change.
4. **Each document once.** Files with the same text are one document. Two clones of one repository
   (same `origin`) show the newest version of each file, in the list and in a search; a copy outside those clones
   stays listed whatever its version. Git dates every file it writes by the checkout, so a file git
   wrote and nobody changed since (its time and size still match git's index, and it is not newer
   than the clone's last checkout) counts as written when its commit was made; any other file counts
   by its own time. Of several
   copies, one named or filed as a report stands for the document. Linked git worktrees, dependency, build,
   archive and backup folders, symbolic links and cloud files not on this PC are skipped. A folder
   the reader pins is always read, whatever its name.
5. **Text stays in the files.** `index.db` (SQLite FTS5, in the app's local data folder) holds
   exactly this: the paths, sizes and times of the files, each document's title, a SHA-256 hash of
   each file's content, whether a text that has since left a path was read there, the earliest time each
   path can have held its text, when the last full walk began, the pinned
   folders, and a word index. The hash and times of a document whose last file went stay until the end of
   the next full walk, to recognise it under a new name. The word index holds every word of
   each document's file name, title, headings, last five folder names and text, in lower case and
   with common endings cut, with the position of each word in its document. It keeps no copy of the
   text (the table is contentless, and snippets are read from the live file when a result is shown),
   but from the words and their positions much of a document's text can be pieced back together.
   So it is off by default and deleted by Turn off and Clear library. The words of an edited or
   deleted document, and the path and title of a removed one, can stay in the file until the word
   index is merged and the file is written anew: at the end of every walk, and once the indexer has
   had nothing to do for 30 seconds (at most once every ten minutes, because this rewrites the
   whole index). Writing it anew (`VACUUM`) is needed because SQLite clears a deleted row where it
   is, but not a copy it left behind in the unused part of a page when it moved the row before. It
   needs free disk space for two more copies of the index for a moment: one in the index's own log,
   and one in a temporary file in the system's temporary folder, which goes when it is done (a power
   cut at that moment can leave it there). The clean file replaces the old one only once no search
   holds an older view of it; until then, or when the disk is full or the index is busy, the next clean-up tries again. Unpinning a folder leaves its
   files out of the list and the search at once (another pinned copy then stands for a document)
   and removes their words at the walk it starts.
6. **The webview sends no path.** Results carry opaque library ids and open through
   `library_open`. Each result also carries its display path, which the panel shows and never sends back. An id opens only while its file is a library entry or really inside a pinned
   folder (compared after links and junctions are resolved). Git's own files are read only when no
   folder between the checkout's `.git` and the file is a link or junction.
   Titles, names and snippets reach the page through `textContent`.

   A document's title is what the reader shows first: `title:` in its front matter, else its first
   heading (`#`, or underlined with `===` or `---`) outside code fences. The indexer finds it without a
   Markdown parser (`headings` in `search.rs`), so a heading inside raw HTML, a quote or a list may be
   missed. A fence opened on a list item's first line ends with that item; one opened on a later line
   and never closed hides the headings after it. A title keeps what the reader draws in another way:
   the Markdown of badges and links, `{#id}` and entities such as `&amp;`. The reader shows front matter
   it cannot take apart, such as a `title:` over several lines, as text; the list still takes the title
   from it. Hugo's TOML front matter is skipped, its title too. `tests/fixtures/document-titles.json` holds the texts on which both sides must agree. A
   snippet leaves the title's own lines out and marks words as the index has them: without case,
   accents or common endings.
7. **Derived and disposable.** When the indexer opens the file, it is deleted and rebuilt if SQLite
   reports it as damaged or not a database, or if it was written for another schema version. The
   exceptions are the three versions before, which are brought up to date by whoever opens the file
   first, the indexer or the panel, and what was read stays read. They took titles by other rules, so
   the file that stands for each document is read once more at the next walk; the list keeps the old
   titles until then, and no copy read before that file takes its place. The oldest one's hashes covered
   only a file's first 2 MB: all its files of 2 MB or more are read again too. Damage
   found later, while listing or searching, is reported and not repaired; turning the list off and on
   rebuilds it. A rebuild counts everything as read. The indexer's writes take the write lock when
   they begin, so **Mark all as read** waits for a batch and never stops the indexer. A thread that
   cannot be started is reported as a failed list, not as indexing.

## Speed budget

Asserted by `stays_within_the_speed_budget` in `src-tauri/src/search_tests.rs` on 4,000 invented
documents; CI runs it on a release build on a shared runner:

| | Budget |
|---|---|
| First index | 60 s |
| Check with nothing changed | 5 s |
| One search | 250 ms |
| One edited file | 1 s |
| Merging the word index and writing the file anew after an edit (when idle, off the reader's path) | 15 s |

`tests/desktop-e2e/documents.spec.ts` asserts that no search code is loaded and no search command
is sent before the panel is shown. `measure_real_folders` (ignored) measures real folders by hand.

## Large folders

Measured on 2026-12-23 with invented files (`src-tauri/src/search_scale_tests.rs`, by hand): a few
common words and many rare ones, a median of 4 KB and a mean of 9 KB a file, ten files to a folder,
every fourth project a second clone. One desktop PC with an NVMe disk and a virus scanner, 50 to 100%
busy with other work, so an idle PC is faster. This is the engine, not the window.

| Files | 1,000 | 10,000 | 50,000 |
|---|---|---|---|
| First index, without pauses | 0.9 s | 17 s | 104 s |
| The newest 1,000 can be found after | 0.8 s | 1.2 s | 1.9 s |
| Check with nothing changed | 15 ms | 0.2 s | 0.8 s |
| `index.db` | 7 MB | 53 MB | 248 MB |
| Peak memory of the engine | 16 MB | 20 MB | 29 MB |
| The newest 100 documents | under 1 ms | under 1 ms | under 1 ms |
| Search, three words | 2 ms | 8 ms | 31 ms |
| Search, one word that is in nearly every document | 2 ms | 20 ms | 80 ms |
| Search, a question of ten common words | 7 ms | 64 ms | 279 ms |
| Search while typing, two letters | 4 ms | 42 ms | 169 ms |
| The matching line of 30 results | 27 ms | 21 ms | 15 ms |
| One edited file | 6 ms | 27 ms | 5 ms |
| 500 files edited at once | 1.8 s | 1.9 s | 1.5 s |
| Merging the word index after one edit (idle, off the reader's path) | 0.1 s | 5 s | 7.5 s |

What it showed, worst first:

- **On a busy PC the pauses took far longer than the work.** Fixed. The indexer slept up to 1.5 s
  before every 50 files, whatever they had taken. The whole first index with other work keeping the
  processor busy, before and after: 1,000 files 32 s and 2.5 s; 10,000 files 394 s and 48 s; 50,000
  files 804 s and 241 s. The newest file could be found after 18 s in the last of them, now 1.7 s.
- **Looking up the folder of every match cost more than ranking the matches.** Fixed: the best are
  ranked first and only their folders are looked up. While a folder that was just unpinned is still
  in the index both ways may run, which takes longer than the old one alone. At 50,000 files a search for three words took 82 ms before and
  31 ms after, one common word 163 ms and 80 ms.
- **Common words stay the slowest search:** a word in nearly every document is ranked in every one
  of them. At 50,000 files a long question of such words takes over a quarter of a second.
- **One edit rewrites the whole word index** at the next idle moment, at most every ten minutes, so
  that the old words leave the file. At 50,000 files that is about 250 MB written in 7.5 s, at the
  lowest priority. Not changed: a longer wait would leave deleted words in the file for longer.

One real git checkout of 10,000 files gave the same times, except 500 edited files (3 s).

**The whole app.** The same files in Windows Sandbox (Windows 11, 6 GB, WebView2 159), on the PC above at
100% processor use, so these are close to a worst case. Search is timed from the last letter typed to
the drawn list and includes the 120 ms wait for more typing; middle of five.

| Files | 1,000 | 10,000 | 50,000 |
|---|---|---|---|
| First rows after **Turn on** | 0.2 s | 2.8 s | 3.7 s |
| Whole first index (processor time) | 0.6 s (0.5 s) | 84 s (52 s) | 405 s (299 s) |
| Longest gap between two drawn frames meanwhile | 32 ms | 188 ms | 219 ms |
| Search, three words | 135 ms | 149 ms | 165 ms |
| Search, a question of ten common words | 135 ms | 190 ms | 478 ms |
| Search while typing, two letters | 134 ms | 183 ms | 354 ms |
| Next run: rows after opening the panel | 0.2 s | 0.9 s | 0.2 s |
| A new file can be found after | 2.0 s | 4.5 s | 3.3 s |
| Most memory of `mdviewer.exe` | 38 MB | 46 MB | 65 MB |

Rule 1 holds: before the panel is opened the app uses 26 MB and 0.2 to 0.4 s of processor time, the
same with no folder and with 50,000 files. Start-up time was not measured: in that Sandbox WebView2
itself took 5 to 60 s to start, whatever the folder.

**Real folders.** Measured on 2026-12-23 with `measure_real_folders` on the owner's project folders, read only: 33,300
Markdown files (266 MB, 17,800 different documents) in 66,000 folders, about one file in ten there. The engine without the window, on the PC above while other work kept it 40 to 100% busy. The four runs
met different loads, so compare the size of the times, not the exact numbers.

| | Before | First version of `glimpse` | As merged (#493) |
|---|---|---|---|
| First documents can be listed after | 312 s and 356 s | 6.5 s | 2.1 s |
| Every folder walked after | 312 s and 356 s | 91 s | 28 s |
| Full index after | 1,120 s and 714 s | 201 s | 137 s |
| Check with nothing changed | 163 s and 74 s | 40 s | 10 s |
| Peak memory of the engine | 38 MB | 39 MB | 38 MB |
| `index.db` | 81 MB | 81 MB | 81 MB |
| Search, one word: median, worst of 200 | 6 to 14 ms, 167 ms | 6 ms, 29 ms | 3 ms, 24 ms |
| Search, a whole question: median, worst of 65 | 40 to 80 ms, 2.5 s | 27 to 30 ms, 249 ms | 16 ms, 46 ms |
| The same, with the matching lines of every hit | 179 to 364 ms, 3.0 s | 84 to 104 ms, 342 ms | 61 to 63 ms, 210 ms |

What the invented files had not shown: **walking the folders alone can take minutes**, and
nothing was listed until it ended. A first index now shows the newest 200 of what it meets in two seconds and
goes on. The other times differ because of the load and because Windows still held the files in
memory from the runs before, not because of that change.

**Real folders in the whole app.** Measured on 2026-12-23 with the installer built from `e78f5a6`, in Windows Sandbox, on a
copy of 25,739 real files: the first documents were listed 3.6 s after **Turn on**, and all could be found after 6 minutes.
Each of 42 searches in between had hits. The longest pause between two drawn frames was 0.34 s.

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
These smaller models did not clearly beat full text, so it was not built then. If it is added, it is a second, optional
signal merged by rank, computed only while the PC is idle, with 8-bit 256-dimension vectors
(26 of 32 in the top 10, the same as full size).

Tried again on 2026-12-23 with two larger models, on this PC only: 65 questions over 6,622 documents
(24,000 pieces). The number of questions with the right document first, and in the first three:

| | First | First three | Download |
|---|---|---|---|
| SQLite FTS5 | 26 of 65 | 38 | none |
| EmbeddingGemma 300M, 8 bits | 36 | 49 | 334 MB |
| merged with FTS5 | 36 | 47 | |
| Harrier 0.6B, 8 bits | 33 | 40 | 639 MB |
| merged with FTS5 | 34 | 44 | |

EmbeddingGemma ranked the right document higher than FTS5 on 34 questions and lower on 11 (p = 0.001). The
larger model was not better. Preparing 1,000 files took about 7 minutes on a graphics card (RX 9070 XT) and
8 hours (EmbeddingGemma) or 14 (Harrier) on four processor threads, on a PC full of other work. Whether it is
built is the owner's choice (`mdviewer-meaning-after-trial-20261223`).

Tantivy was also measured: a smaller index (87 MB), but 2.5 times the memory and 120 ms instead of 4 ms for one
changed file, because it writes a segment per commit.

## Where it lives

- `src-tauri/src/search.rs`: the engine (walk, sync, ranking, snippets). No Tauri.
- `src-tauri/src/commands/search.rs`: the thread, the folder watcher, the five `search_*` commands.
- `src-tauri/src/search_scale_tests.rs`: the measurements on large folders, invented and real, run by hand.
- `src/desktop/shell/documents-panel.ts`: the panel. `native.search` exists on the Tauri host only.

## Known limits

- A clone whose log of checkouts is empty (logs turned off, or emptied by `git gc` when its checkout
  has not moved for 90 days), whose index cannot be read, or whose commit is stored as a change to
  another object, is compared by file times, so a fresh checkout of older text there can still stand
  for the document. A change staged before the clone's last checkout counts as that commit's text.
- A clone's files count by the time of its current commit, not of the last commit that changed each
  file. Of two clones that went separate ways, one that kept an older version of a file but committed
  something else later counts as newer for that file.
- A file's version is taken when the file is read. A checkout that leaves a file as it was does not
  read it again, so the file keeps the version of the commit it was read under, even after its
  clone moves to a later commit.
- Until the walk that unpinning starts has run, a document whose name and folders were taken from a
  copy in the unpinned folder is still found by those words; it is shown at its copy in a pinned
  folder.
- A linked worktree is not listed unless it is pinned itself, so a document that exists only there is not found, and a
  checkout that is behind its remote shows its older text.
- The OS refuses to eject a removable drive while a pinned folder on it is being watched.
- A renamed folder, or one moved to the Recycle Bin, is noticed at the next full check, not at once.
- While the file is written anew, **Turn off**, **Clear library** and **Mark all as read** wait, and
  the list and search wait behind **Mark all as read**. Measured on Linux with
  invented files: 0.2 s of the 0.9 s clean-up for 10,000 files (50 MB index), and 1 s of 4.2 s for
  50,000 (240 MB). A slow disk takes longer; after five seconds **Mark all as read** gives up and
  says so.
- When a document's file is removed while none of its other copies can be read (on a drive that is not
  plugged in, or locked), the document stays listed at one of them but is not found by search until a
  walk has read any copy of it, a new one included.
- Only the first 2 MB of a file are indexed. An edit anywhere in its first 32 MB still marks the
  document changed; past that, only a change of the file's size does.
- A rename or a move is recognised by the text, of files the index had seen. A document renamed before
  MDviewer first indexed it, or renamed and edited before it looks again, is marked **New**. So are
  one that comes back after a full walk has ended without it, and an empty file.
- Opening a path counts for the text it held then, as far as that can be known. When MDviewer knows it
  is not certain, the document is marked **Changed** or **New**, although it may have been read.
- A text that was never opened can show as read when its name held more than one text between two looks
  at the folder, or when it was moved to a name that was opened before, keeping its older date. For
  example: `report.md` is renamed, another program writes a new `report.md`, you open that one, and it
  is renamed too before the panel looks again. The first text then counts as the one you read.
- An index from before version 4 did not note when a path got its text. Files that were given a newer
  date after they were read, with the same text, are marked **Changed** once after the update. So is a
  document that was edited and then read before the first look after it, and, from an index of version 2,
  a file over 2 MB.
