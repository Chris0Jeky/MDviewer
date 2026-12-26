# MDviewer for Windows

The Windows app opens Markdown directly in a continuous reading view. JSON,
JSON Lines, YAML, TOML, CSV/TSV, plain text, HTML, source code, diffs, XML, `.srt`/`.vtt`
subtitles, `.ipynb` notebooks and `.env`/`.ini`/`.properties`/`.conf` config files open as a readable view of their data; Edit shows their raw text and Save writes it
unchanged ([Readable data](design/READABLE_DATA.md)).
It uses Windows' WebView2 runtime in its own window. The source editor loads when you
choose **Edit** (`Ctrl+E`) or **New**; the paginated PDF workspace when you choose
**Export PDF…** (More, `Ctrl+Shift+E`) or print (`Ctrl+P`).

## Get the app

The [qualified editor follow-up](design/2026-11-05-editor-followup-checkpoint.md) and
[Windows acceptance issue #169](https://github.com/Chris0Jeky/MDviewer/issues/169) identify
the exact installer, portable executable, source revision and checksums to exercise.

The released version is on the [release page](https://github.com/Chris0Jeky/MDviewer/releases/tag/v1.0.0), with its SHA-256 and what it does not do.

For a newer, unreleased build open the [Windows Desktop workflow](https://github.com/Chris0Jeky/MDviewer/actions/workflows/desktop.yml)
and select a successful run for the commit you want to try. Download the
`mdviewer-windows-x64` artifact and extract it. GitHub may require you to sign in to
download Actions artifacts.

- **Installer:** run the `*-setup.exe` file. It installs for your Windows account,
  registers `.md` and `.markdown` file handling, and installs the Microsoft WebView2
  Evergreen runtime if needed. Windows still controls the default application;
  choose MDviewer through **Open with** if it is not your default.
- **Portable:** keep `mdviewer.exe` together with its license, source and third-party
  notice files. Run the executable or pass it a Markdown filename. The portable
  app needs WebView2 already installed.

The release and these CI builds are unsigned. Windows may display an unknown-publisher
prompt. There is no automatic updater; install a newer release or build
over the old one to update. Download/build size is not a promise about memory use.

## Read and edit

Open a file with **Open** in the reader or **Open Markdown** in the editing workspace,
drop files into the window, or open a file from Explorer. Launching another file
reuses the existing MDviewer window. A document selector keeps multiple files open.
The reader includes a heading outline, text-size
controls (`Ctrl+=` and `Ctrl+-`; the size is remembered), and light, dark and sepia screen themes. Code highlighting, math,
diagrams, tables and footnotes use the same rendering modules as the web app.

Choose **Edit** (`Ctrl+E`) to write in the source beside the document: the preview
updates as you type, changing only the blocks you edit, and follows your cursor. Ctrl+E
again (or **Edit**) hides the source and keeps its undo history.

Choose **New document** from the empty reader, or **New** from the More menu, to
start writing a blank note in Edit. Existing files stay open. New notes use the first
available name (`Untitled.md`, `Untitled 2.md`, and so on), and the source pane is
shown and focused. An untouched blank note can close without a discard prompt.

Choose **New from template…** (More menu or the command palette) to start from a Markdown file in the
`templates/` folder of a pinned project. The picker lists those templates; a template with `{{name}}`
placeholders opens a short form that asks once for each distinct name (`{{date}}`, `{{time}}` and
`{{title}}` fill themselves). A typed value is inserted as written, and a name left empty or unknown stays as
written, so nothing is lost silently. The result opens as an untitled note in Edit and is saved through Save As.
The template itself is only read (a read-only native command, `library_read_template`; a template larger than
1 MB, or one reached through a folder shortcut, is refused). The entry is hidden outside the Windows app.

Choose **Export PDF…** in More (`Ctrl+Shift+E`) to edit with the existing page-safe preview
and export. Drag the divider between the source and the document (or focus it and use the
arrow keys) to change their widths; the split is remembered.
Use **Format** beside Find for Bold, Italic, code spans/blocks, headings, links,
bullets, numbered lists and tasks. Ctrl/Cmd+B, I and K apply Bold, Italic and Link
while writing in the source. Each command is one Undo step; selected placeholder
text is ready to replace. Unsafe or ambiguous Markdown boundaries leave source and
selection unchanged and explain the refusal. Escape closes the controls and returns
to the source. In a window between 761 and 1499 px wide the shortcut legend is the tooltip of
**Local session**. In a short window it yields space while Format is open; the memory warning, Save action and all command controls remain available.

The previous/next arrow buttons cycle open documents. On Windows/Linux, use
**Alt+Shift+P/N** to switch or **Alt+Shift+D** to focus the document picker. Equal
filenames are numbered in the picker. Source selections and source, preview and
reader scroll positions are kept for this session, including reader/workspace
round trips and Undo Close; they are not stored on disk. Apple platforms retain
native Option-key behavior and use the keyboard-reachable buttons/picker.

**Reading view** returns with your open documents and edits preserved. **Save**
(`Ctrl+S`) writes the document back to the file it was opened from, in its original
encoding (UTF-8 with or without BOM, UTF-16) and line endings, and works from reading
view and the workspace. A new document, or one opened by drag and drop, asks where to
save it. **Save As** (`Ctrl+Shift+S`) saves to a new file and keeps editing it there.

Links between Markdown files open in MDviewer: a relative link (`other.md`, `../docs/x.md`) or
an `@path` import resolves against the folder of the document you are reading. A link to a section
(`other.md#set-up`) opens the document there. **Alt+Left** and **Alt+Right** go back and forward,
in a PDF first through the links, bookmarks and page numbers you followed in it.
Images stored next to a document show in the reader. Web links open in your browser as before.

MDviewer reopens the files you had open (from disk) when you start it again, and shows the one you
looked at last. If that was a PDF or a note you had not saved, it shows the first tab. It remembers
only their paths. Turn this off with the command **Reopen last session on launch**.

**Recovery copies of unsaved edits** are on by default. MDviewer will save copies of your unsaved
edits to this Windows account so you can get them back after a crash. Anyone or anything that can
read this account's files, including administrators and backup tools, could read them. Nothing is
sent anywhere. The copies hold the text and the document's name, never its path, in a `recovery`
folder in MDviewer's local app data, at most 32 documents and 25 MB at a time. A one-time notice
says so the first time you have unsaved edits; choose **Turn off** or **OK**. Switch it later in
**More** (**Keep recovery copies of unsaved edits**) or the command palette. Turning it off deletes
every copy and checks that they are gone. Closing MDviewer normally keeps none of this run's copies;
copies are a few seconds behind your typing, are not a backup of the file, and do not replace
saving. After a crash, the next start shows **Recovered work**: each copy with its name, time and
size. **Restore** opens it as a new unsaved document named like `notes (recovered).md` (save it
with Save As), **Discard** and **Discard all** delete copies, and **Later** keeps them for the next
start (or run **Show recovered work** from the command palette). Copies older than a week are
marked, never deleted on their own. A restored copy is saved as UTF-8 with LF line ends, whatever the
original file used. If copies exist when you uninstall MDviewer, the uninstaller shows their folder and asks
whether to delete them; a silent uninstall keeps them.

The library remembers recent files and lets you pin files and project folders. A pinned
project lists its Markdown files newest first under **All Markdown**, groups agent files (CLAUDE.md, AGENTS.md,
SKILL.md, agent definitions, memory files, ACTION_ITEMS.md and similar) and marks files that
changed since you last opened them. Readable files (data such as JSON, YAML, TOML and CSV, HTML, source code, diffs, XML, subtitles, notebooks and config)
inside a `.claude`, `.codex` or `.agent-harness` folder anywhere in a project, and its root `.mcp.json`, are listed with the agent files;
credential files such as `auth.json` are never listed, and checkouts under `.claude/worktrees` are not scanned.
It stores only paths and times in `library.json` in the
app's local data folder, never file contents; **Clear library** forgets everything.

The **Documents** panel (`Ctrl+Shift+F`) shows the Markdown of all pinned project folders in one
list, newest first, with **New** and **Changed** marks, and searches all of it from one box. Pin the
folder that holds your projects to see everything at once. It is off until you choose **Turn on**.
MDviewer then builds a word index (`index.db`, next to `library.json`) in the background at the
lowest priority, gives way while the PC is busy, and afterwards reads only files that changed.
Worktree copies, dependencies, build output and archives are skipped, and a document that exists
in several copies is listed once. The index keeps no copy of a document's text, but its word index
records each word and its position, so much of the text could be pieced back together from it;
**Turn off** and **Clear library** delete it. Rules and speed limits: [Document index](design/DOCUMENT_INDEX.md).

Open files follow their changes on disk. When an agent or another program writes
a file you have open and you have not edited it, MDviewer shows the new text in
place. If you have unsaved edits, a bar offers **Reload** (take the file's text),
**Keep mine** (keep your edits; Save will then ask you to use Save As) or **Save
As**. Nothing is discarded without a click. A moved or deleted file keeps its text
open and says so. MDviewer watches only the folders of files you have open, using
Windows change notifications, and stops when you close them.

Save never overwrites outside changes: if another program changed, moved, replaced or
locked the file since MDviewer last read or saved it, nothing is written, your text
stays open, and Save As keeps it in another file. A file that mixes line ending styles
asks before converting them to LF. Read-only files, network drives and links are not
saved over; use Save As. **Save Markdown** saves a copy and leaves the open document
bound to its own file.

**Print / Save as PDF** uses the print dialog, and **Download PDF** creates the raster
fallback. Exports do not overwrite the original file automatically. Wait for an
export to finish before returning to the reader or closing the app.

PDF progress stays visible at the bottom of the workspace, including Markdown-only
and short Find layouts. It reports completed pages, then the pending native Save
dialog, and distinguishes saved, canceled and failed outcomes. Failures include a
short reason and permit retry; focus and source position stay where you left them.
The browser build reports “PDF sent to your browser. Look in its downloads.” after handing the file over.

**Document layout** starts collapsed to leave more room for writing. Open it to
adjust typography, paper, margins and page furniture; press Escape within the
controls to collapse it and return focus to its heading. Collapsing the controls
keeps every layout setting and your Markdown unchanged.

| Shortcut | Action | Available in |
| --- | --- | --- |
| `Ctrl+E` | Show or hide Edit (the source beside the document) | Reader |
| `Ctrl+Shift+E` | Export PDF…: the paginated preview and export | Reader |
| `Ctrl+N` | Start a new document in Edit, preserving open files | Reader and editing workspace |
| `Ctrl+O` | Open Markdown files | Reader and editing workspace |
| `Ctrl+S` | Save the document to its own file (Save As if it has none) | Reading view and editing workspace |
| `Ctrl+Shift+S` | Save As: choose a new file and keep editing it there | Reading view and editing workspace |
| `Ctrl+F` | Find source text | Edit, and the workspace with the source pane visible; reader and Preview-only keep WebView Find |
| `Ctrl+H` | Open source replacement controls | Edit, and the workspace with the source pane visible |
| `Ctrl+B` / `Ctrl+I` / `Ctrl+K` | Bold / Italic / Link | Source textarea |
| `Alt+Shift+P` / `Alt+Shift+N` | Previous / next document, PDFs included in the reader | Reader and editing workspace |
| `Alt+Shift+D` | Focus the document tabs or picker | Reader and editing workspace |
| `Alt+Left` / `Alt+Right` | Back / forward through the links followed: inside a document or PDF, and between documents | Reader |
| `Ctrl+K` | Search commands, files and, as you type, the sections of the document | Reader |
| `Ctrl+W` | Close the current document | Reader |

Native window controls close the app. Workspace controls stay unavailable while a
mode change is completing. New is unavailable during a mode change, export or native
save dialog.

### Find and change source text

In the editing workspace, choose **Find** above the Markdown source or press
**Ctrl+F**. Type literal text, use **Match case** when needed, and move through
results with **Enter** / **Shift+Enter** in the Find field, or the arrow buttons.
The source scrolls to the selected match while your typing stays in the search field.

Choose **Replace…** or press **Ctrl+H** to reveal replacement controls. **Replace**
changes the selected match; **Replace all** changes every result as one undoable
edit, says how many it replaced and leaves you where you were. Replacement text is used exactly as typed; **Enter** in the replacement field
replaces the selected match. **Escape** closes Find and returns to the source.
In Preview-only mode, Ctrl+F keeps the normal browser/WebView Find.

Very broad searches show a refinement notice after 10,000 results and disable
Replace all until the search is narrowed. Search text is limited to 2,000
characters. The usual document size and confirmation limits still apply to edits.
Search state stays in memory and is never added to saved Markdown or PDF output.
In short windows, Find temporarily uses the workspace for source text; closing it
restores your Split layout when Format is also closed.

The current match stays visibly marked in the source while the Find field keeps
keyboard focus, so you can follow repeated results without leaving the query.
The marker does not change your Markdown and is excluded from print and PDF output.
In forced-colors mode, the source uses system text colors and the match uses a
visible outline. Syntax colors are suppressed in that mode so the native text
surface follows the selected contrast theme.
See the [authoring checkpoint](design/2026-11-05-authoring-checkpoint.md) for verified
coverage and the remaining human Windows checks.

## Local files and limits

Open documents stay in memory until you save or export them; unsaved edits are also copied to the recovery folder described above. Save (Ctrl+S) writes a bound document
back to its own file; Save As writes it to a file you choose. The app has no account, document
uploads, autosave or document telemetry. It saves display settings and, on Windows, a Library
file (`library.json`: recent and pinned paths, pinned projects, seen times and the last session's
files; paths and timestamps only) and, if you turn on the Documents panel, the word index
`index.db` described above. Bundled rendering assets work without a network connection
after WebView2 is installed. Clicking a normal HTTP(S) link opens your default
browser; other link schemes and automatic remote resource loads are blocked.

The host accepts local Markdown (`.md`, `.markdown`), data (`.json`, `.jsonc`, `.jsonl`, `.ndjson`,
`.yaml`, `.yml`, `.toml`, `.csv`, `.tsv`), plain text (`.txt`, `.log`), HTML (`.html`, `.htm`),
common source-code files (`.ts`, `.tsx`, `.js`, `.jsx`, `.mjs`, `.cjs`, `.py`, `.rs`, `.go`, `.java`, `.c`, `.h`,
`.cc`, `.cpp`, `.hpp`, `.cs`, `.php`, `.rb`, `.kt`, `.kts`, `.swift`, `.scala`, `.sh`, `.bash`, `.zsh`, `.ps1`,
`.sql`, `.css`, `.vue`, `.svelte`, `.graphql`, `.gql`, `.r`, `.tex`, `.latex`, `.mk`, `.tf`, `.hcl`, `.nginx`,
`.dockerfile`), diffs (`.diff`, `.patch`), XML (`.xml`), subtitle (`.srt`, `.vtt`), notebook (`.ipynb`) and config (`.env`, `.ini`, `.properties`, `.conf`) files, including names containing spaces
or Unicode. It reads UTF-8, UTF-8 with a BOM, and UTF-16 LE/BE with a BOM. Malformed
text is rejected. Explicit UNC and device paths are not accepted. File batches and
open documents, including new notes, are bounded to 32 documents and 25,000,000
UTF-8 bytes at admission. Large
browser-picker/drop imports ask before rendering; native reads remain hard-bounded.
Editing a document can increase its size; returning to reading reports any exceeded
session limit and keeps the editing workspace intact so you can save or close files.

Remote images are blocked by the shared sanitizer. Embedded raster images work, and so do
local images a document references by a relative path (PNG, JPEG, GIF, WebP, SVG as an
image, 20 MB each): the app reads them from the document's own folder, in the reader and
in the Export PDF workspace alike, so the PDF holds what the reader shows. A new or copied
document with no file of its own shows none. An open, bound file is watched: a change made by another program reloads it, or offers a reload when
you have unsaved edits. There is no Explorer preview handler or shell extension.

## Build on Windows

Install Node 24, the Rust toolchain from `src-tauri/rust-toolchain.toml`, the Microsoft
C++ build tools required by Tauri, and WebView2. From a clean checkout:

```powershell
npm ci --engine-strict
npm run desktop:dev
```

For a release executable and installer:

```powershell
npm run desktop:build
```

The build uses the checked-in npm and Cargo lockfiles and generates source/license
notices. The executable is `src-tauri/target/release/mdviewer.exe`; the installer is
under `src-tauri/target/release/bundle/nsis/`. The existing source-provenance guard
requires a clean Git checkout, or an honestly labelled source-archive build.

The reader can also be inspected without Rust using `npm run desktop:dev:web` and
opening `/desktop.html` on the reported port. That mode cannot validate Explorer
integration, native dialogs, native window-close behavior or WebView2 memory use.

## Verification and measurements

The Windows workflow runs the production reader browser suite, native file/URL
policy tests, the locked release build, and a smoke test of the actual executable.
Local reader tests use port 5183 by default. Set `DESKTOP_E2E_PORT` to another
available port when testing multiple checkouts; the request audit follows that
configured origin. Tests always start their own preview server and fail if the
port is occupied, so an older checkout cannot supply a misleading passing result.
The smoke test opens ordinary and Unicode filenames, verifies rendered headings,
forwards a second launch to the original app, and records the host **and all of its
WebView2 descendants**. The `windows-desktop-smoke` artifact contains `metrics.json`
and screenshots where the runner supports capture. The same smoke enters the
editing workspace, verifies both actual native Save dialogs, compares every saved
Markdown UTF-8 byte with its fixture, and checks the saved PDF header and EOF marker.
It then edits the Save As file's source through the editor (UI Automation's
ValuePattern, the path assistive technology uses) and presses Save, and the file
must hold exactly the edited text, still UTF-16LE with its BOM (#196).
Those file checks are separate from the production browser's saved-PDF visual tests.
Browser tests cover the reading path, absent initial editor/pagination, hostile
Markdown, file limits, repeated edit/read transitions, and both PDF paths under the
production CSP.

`npm run test:authoring` checks a bounded set of the production web and desktop
authoring flows in Firefox after both frontend builds. It covers native undo,
Find/Replace, keyboard New/Open/Save, layout/focus, source scrolling, short-window
reflow and accessibility states. The CI `firefox-authoring-evidence` artifact
records screenshots, failure traces and actual browser versions. This is separate
from native WebView2, real Narrator, operating-system IME and Windows contrast-theme
acceptance. Those checks remain open in #169 and AI-6, now as agent QA charters
(`docs/qa/ACCEPTANCE.md`, owner decision 2026-11-13). See
[the coverage and limits](design/AUTHORING_QUALITY.md).

Memory figures from a hosted runner are diagnostic observations. A useful comparison
on your PC should include cold start, an ordinary file, a large code/diagram file,
the PDF workspace, and repeated opens. WebView2 uses multiple processes; measuring
only `mdviewer.exe` would understate its footprint. The app has not established a
lower-RAM claim than an additional tab in an already-running browser.

Explorer associations, install/uninstall, SmartScreen experience, keyboard/Narrator
behavior and your preferred print driver still need acceptance on a normal Windows
desktop. [Issue #169](https://github.com/Chris0Jeky/MDviewer/issues/169) tracks those
checks, representative performance measurements and the signing/distribution decision.
The hands-on checks are agent QA work (owner decision 2026-11-13, `docs/qa/ACCEPTANCE.md`);
the owner decided on 2026-12-20 that 1.0 ships unsigned. Web items AI-6/AI-7/AI-8 are delegated
the same way; AI-9 is done (2026-12-20).

## Local Windows builds and native checks

Local builds can be kept outside the repository, in a `main-<rev>` folder holding the installer and a
`portable` folder, so a later session can reuse them. The sanitized UI Automation check scripts live in
[`scripts/qa/`](../scripts/qa/README.md); its README is the reference. `scripts/qa/run-all.ps1 -Exe
<portable\mdviewer.exe>` launches that build and runs every UI Automation check (write-back and Undo, Edit,
data files) on copies of invented fixtures in the system temp directory, never on a real document. It
follows the rule below for the owner's state.

### Protect the owner's state

This is the one rule for every native launch, install, upgrade and uninstall that an agent makes on the
owner's PC. `AGENTS.md`, [`scripts/qa/`](../scripts/qa/README.md), [`docs/qa/ACCEPTANCE.md`](qa/ACCEPTANCE.md)
and the [release checklist](RELEASE_CHECKLIST.md) link here instead of restating it; change it here only.

The owner's state is the whole `%LOCALAPPDATA%\dev.chris0jeky.mdviewer\` folder of the owner's Windows
account: `library.json` (the remembered session, which the app reopens at start-up), `index.db`,
`index.db-wal` and `index.db-shm` (the Documents panel index), the `recovery` folder (copies of the
owner's unsaved edits, #197), and the WebView2 profile, which holds the reader's `Settings` and the
Pulseboard keys.

1. **Always.** The app is single-instance: before any launch, check that no `mdviewer` process is running.
   If one is, it is the owner's: stop. Open only invented files; never read, copy or screenshot the
   owner's documents.
2. **Every launch, install, upgrade, uninstall and file-association check** runs in Windows Sandbox, a
   virtual machine or the separate Windows QA account (a local account that never runs the owner's
   MDviewer; its one-time setup is AI-14 in `ACTION_ITEMS.md`), never on the owner's account. The owner's
   `%LOCALAPPDATA%\dev.chris0jeky.mdviewer\` folder is never opened, moved, copied or deleted, not even
   to put it back afterwards: moving files aside cannot isolate the WebView2 profile, and a crash
   mid-run leaves the owner's library stranded. Where no such account or machine is available, the
   check is *not run*.
3. **In the QA account** the app data is QA state. The account is marked by
   `%USERPROFILE%\mdviewer-qa-account.txt`, whose first line is its own user name; the owner creates it
   there once (AI-14), and **agents never create, copy or edit it**, because a marker on the owner's
   account would let `run-all.ps1` clear the owner's library. Every script in `scripts/qa/` that launches
   the app refuses without a matching marker; `run-all.ps1` also clears the QA state before and after
   its checks. `scripts/desktop-smoke.ps1` has no such guard: the Windows Desktop workflow runs it on a
   clean CI runner, and a local run belongs in the QA account too. `scripts/desktop-crash-recovery.mjs` and
   `scripts/test-desktop-uninstall.ps1` clear the recovery folder, so they refuse (exit 5) anywhere but a
   hosted runner, Windows Sandbox or the QA account. Agents work in that account only in a
   session the owner started there, on a build placed where that account can read it (for example
   `C:\Users\Public\mdviewer-qa\`).

### UI Automation timing

UI Automation timing is not a paint measurement. Chromium builds its accessibility tree only after the
first query, so a UI Automation poll measures that query, not when the window painted. Measure start-up
inside the app, not with these scripts.

## Future work

[Future work](FUTURE_WORK.md) and [tracker #195](https://github.com/Chris0Jeky/MDviewer/issues/195)
record the remaining improvements and product decisions. Native file saving
([#196](https://github.com/Chris0Jeky/MDviewer/issues/196)) is implemented. Crash recovery
([#197](https://github.com/Chris0Jeky/MDviewer/issues/197)) keeps copies of unsaved edits and offers them
back after a crash (above); the workflow kills and restarts the real app on every PR, and the QA charter remains.

See [the design](design/WINDOWS_READER.md) and [native host contract](../src-tauri/README.md)
for implementation details.
