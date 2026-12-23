# MDviewer 1.0 for Windows

> **Draft, not published.** No tag or GitHub release exists for 1.0. What still blocks it:
> [`RELEASE_BLOCKERS_v1.0.md`](RELEASE_BLOCKERS_v1.0.md). Remove this box when publishing.

MDviewer opens Markdown as a clean page, lets you edit it, and turns it into a PDF that does not cut
code, tables or pictures in half when they fit on a page. Your documents stay on your PC.

## What it does

- **Save writes your file.** `Ctrl+S` saves into the file you opened, `Ctrl+Shift+S` into a new one.
  If another program changed the file in the meantime, nothing is overwritten and your text stays
  open.
- **Edit beside the page.** `Ctrl+E` shows the source next to the document.
- **Unsaved text survives a crash (new in 1.0).** MDviewer keeps copies of unsaved Markdown on this PC and offers
  them back at the next start. This is on by default; turn it off under **More**. It is a safety
  net, so keep saving. Changes to a PDF are not covered.
- **Tabs, a library and your last session.** Recent files, pinned files and project folders are one
  click away, and the files you had open come back. Opening a file twice shows its tab.
- **One search for all your notes.** The Documents panel (`Ctrl+Shift+F`) lists the Markdown in your
  project folders, newest first, and searches the first 2 MB of each file. It is off until you turn it on.
- **More kinds of files.** JSON, YAML, TOML, CSV, logs, notebooks, source code and more open as
  readable pages.
- **PDFs too.** Read and search them, move, turn, delete, add or take out pages, then save a copy.
- **Boxes you can tick.** A click on a task box is written to the file, and you can undo it.

## Install

Run `MDviewer_1.0.0_x64-setup.exe` (8 MB). It installs for your account only and goes over an older
version. **Windows may warn about an unknown publisher**, because 1.0 is not signed: choose
**More info**, then **Run anyway**. The app does not update itself. If Microsoft WebView2 is missing,
the installer downloads it.

## Your data

The Windows app sends nothing. It keeps a list of file paths and times, the unsaved text described
above, and, if you turn the Documents panel on, a word index of those folders. The index holds no
copy of a document, but much of the text could be pieced back together from it. Turning the panel or
the copies off deletes them. Uninstalling leaves your documents alone and asks what to do with copies
of unsaved text if there are any. The list of recent files stays unless you tick **Delete the application data**.

## Good to know

- **Download PDF** makes a picture of each page, so its text cannot be selected. For selectable text
  use **Print / Save as PDF**.
- PDF editing is about whole pages, not the text on them.

All changes: [`CHANGELOG.md`](../CHANGELOG.md). Licence: GPL-3.0-only.
