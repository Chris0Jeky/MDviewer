# MDviewer 1.0 for Windows

MDviewer opens Markdown files, the plain text files that end in `.md`, as clean, readable pages. You can
edit them beside the page and turn them into a PDF. It is free. Once installed it works without the
internet, and your documents stay on your PC.

## What it does well

- **PDFs with things in one piece.** A code block, picture, table or note box that fits on a page is never cut
  by a page break. A picture that is too tall is made smaller. Longer code, tables and note boxes continue on
  the next page.
- **Reading.** Code in colour, equations, diagrams, footnotes, a list of headings, and light, dark and
  sepia colours.
- **Editing.** `Ctrl+E` shows the text beside the page. `Ctrl+S` saves into the file you opened. If another
  program changed that file in the meantime, nothing is overwritten and your text stays open.
- **Finding a note.** Pin the folders you keep notes in, open the Documents panel (`Ctrl+Shift+F`) and choose
  **Turn on**. It lists the Markdown files in them, newest first, and searches their words. The list starts with
  reports and plans; choose **All** for everything. Folders with names such as archive, backup or build are
  left out, and identical copies show once.
- **Surviving a crash.** Copies of unsaved Markdown are kept on this PC and offered back at the next start.
  This is on from the start. It is a safety net, so keep saving. Changes to a PDF are not covered.
- **Other files.** JSON, YAML, CSV, logs, notebooks and source code open as readable pages. PDFs can be
  read and searched, and you can move, turn, delete or add pages and save a copy.

## What it does not do

- It does not update itself. For a new version you download the new installer.
- It has no account, no sync and no sharing.
- It does not open Word files, and it cannot change the text inside a PDF.
- You edit the Markdown text itself, not the finished page.
- The Documents panel searches for words, in the first 2 MB of each file. It does not know that two different
  words mean the same thing.
- **Download PDF** saves each page as a picture, so its text cannot be selected. **Print / Save as PDF**
  gives a PDF with selectable text.
- There is no app for Mac, Linux or phones. The [web version](https://mdviewer-c9r.pages.dev/) runs in a
  browser and does part of this. Unlike the Windows app, the website sends data about its use, such as visits,
  timings and which functions are used, but never your documents or their names. You can turn that off there
  ([details](https://github.com/Chris0Jeky/MDviewer#privacy-and-usage-data)).

## Install

You need Windows on an ordinary (x64) PC. It was checked on Windows 11 only.

1. Download `MDviewer_1.0.0_x64-setup.exe` (8 MB) from the
   [release page](https://github.com/Chris0Jeky/MDviewer/releases/tag/v1.0.0).
2. Check the file, as described in the next section.
3. Run it. **Windows will probably warn you** that the publisher is unknown, because the installer is not
   signed. If the check was right and you trust this page, choose **More info**, then **Run anyway**. If
   Windows offers no such button, do not install it.

It installs for your Windows account only and replaces an older version. The app needs Microsoft WebView2,
which comes with Windows 11. If it is missing, the installer downloads it from Microsoft.

## Check that you have the right file

Compare the file's fingerprint, the SHA-256, with the one published on the release page. Open PowerShell and
run this. If you saved the file somewhere else, change the path.

```powershell
(Get-FileHash "$HOME\Downloads\MDviewer_1.0.0_x64-setup.exe").Hash
```

SHA-256 of the installer: see the release page.

The two long values must be the same. Capital or small letters do not matter. If they differ, delete the
file. The same value shows that you have the file published there. It does not prove who made it, as a
signature would.

## Your data

MDviewer for Windows sends no documents, no usage data and no error reports. Its window is drawn by Microsoft
WebView2. That is a Microsoft program, and what it reports to Microsoft follows your Windows privacy settings.

On this PC it keeps your settings, a list of the files you opened, copies of unsaved text, and, if you turn on
the Documents panel, an index of the words in your folders. The index holds no copy of a document, but much of
the text could be pieced back together from it. Anyone who can read the files of your Windows account can read
all of this.

- **Turn off** in the Documents panel deletes the index.
- Switching off **Keep recovery copies of unsaved edits** under **More** deletes the copies.
- Uninstalling leaves your documents alone. Your settings, the list of files and the index stay unless you tick
  **Delete the application data**. If there are copies of unsaved text, it asks whether to delete them.

## Known faults

- A table that runs over several pages shows its column names only on the first one
  ([#498](https://github.com/Chris0Jeky/MDviewer/issues/498)).
- A page filled almost completely by footnotes can be refused. The app then says so and makes no PDF
  ([#494](https://github.com/Chris0Jeky/MDviewer/issues/494)).
- How it sounds with a screen reader, and printing on a real printer, were not tried.

Something wrong? [Tell us](https://github.com/Chris0Jeky/MDviewer/issues). All changes:
[`CHANGELOG.md`](https://github.com/Chris0Jeky/MDviewer/blob/v1.0.0/CHANGELOG.md). Licence: GPL-3.0-only; the
source code of this version is on the release page.
