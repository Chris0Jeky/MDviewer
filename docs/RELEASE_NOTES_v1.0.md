# MDviewer 1.0 for Windows

> **Draft, not published yet.** What is still open: [`RELEASE_BLOCKERS_v1.0.md`](RELEASE_BLOCKERS_v1.0.md).

MDviewer opens Markdown files, the plain text files that end in `.md`, as clean, readable pages. You can
edit them beside the page and turn them into a PDF. It is free, it works without the internet, and your
documents stay on your PC.

## What it does well

- **PDFs that do not cut things in half.** A code block, picture, table or note box that fits on a page
  stays whole. One that is taller than a page is shrunk a little or split cleanly.
- **Reading.** Code in colour, equations, diagrams, footnotes, a list of headings, and light, dark and
  sepia colours.
- **Editing.** `Ctrl+E` shows the text beside the page. `Ctrl+S` saves into the file you opened. If another
  program changed that file in the meantime, nothing is overwritten and your text stays open.
- **Finding a note.** Pin the folders you keep notes in, and the Documents panel (`Ctrl+Shift+F`) lists
  every Markdown file in them, newest first, and searches their words. It is off until you turn it on.
- **Surviving a crash.** Copies of unsaved Markdown are kept on this PC and offered back at the next start.
  They are a safety net, so keep saving. Changes to a PDF are not covered.
- **Other files.** JSON, YAML, CSV, logs, notebooks and source code open as readable pages. PDFs can be
  read and searched, and you can move, turn, delete or add pages and save a copy.

## What it does not do

- It does not update itself. For a new version you download the new installer.
- It has no account, no sync and no sharing.
- It does not open Word files, and it cannot change the text inside a PDF.
- You edit the Markdown text itself, not the finished page.
- Search looks for words, in the first 2 MB of each file. It does not know that two different words mean
  the same thing.
- **Download PDF** saves each page as a picture, so its text cannot be selected. **Print / Save as PDF**
  gives a PDF with selectable text.
- There is no app for Mac, Linux or phones. The [web version](https://mdviewer-c9r.pages.dev/) runs in a
  browser and does part of this. The website sends a few usage counts, never your documents.

## Install

You need a 64-bit PC with Windows. It was checked on Windows 11 only.

1. Download `MDviewer_1.0.0_x64-setup.exe` below (8 MB).
2. Check the file, as described in the next section.
3. Run it. **Windows will probably warn you** that the publisher is unknown, because the installer is not
   signed. Choose **More info**, then **Run anyway**.

It installs for your Windows account only and replaces an older version. MDviewer is shown through
Microsoft WebView2, which comes with Windows 11. If it is missing, the installer downloads it from Microsoft.

## Check that you have the right file

A signature would tell you that nobody changed the installer. Because there is none, compare its
fingerprint, the SHA-256. Open PowerShell and run:

```powershell
Get-FileHash "$HOME\Downloads\MDviewer_1.0.0_x64-setup.exe"
```

The long value must be the same as this one. Capital letters do not matter. If it differs, delete the file.

```text
SHA256-OF-THE-INSTALLER
```

## Your data

MDviewer sends nothing. WebView2 is part of Windows and follows your Windows privacy settings.

On this PC the app keeps your settings, a list of the files you opened, copies of unsaved text, and, if you
turn on the Documents panel, an index of the words in your folders. That index holds no copy of a document,
but much of the text could be pieced back together from it. Anyone who can read the files of your Windows account can
read the copies and the index. **Turn off** in the Documents panel deletes the index; **Keep recovery copies of
unsaved edits** under **More** deletes the copies when you switch it off. Uninstalling leaves your documents
alone. It asks what to do with copies of unsaved text, and the list of recent files stays unless you tick
**Delete the application data**.

## Known faults

- A page filled almost completely by footnotes can be refused. The app then says so and makes no PDF
  ([#494](https://github.com/Chris0Jeky/MDviewer/issues/494)).
- How it sounds with a screen reader, and printing on a real printer, were not tried.

Something wrong? [Tell us](https://github.com/Chris0Jeky/MDviewer/issues). All changes:
[`CHANGELOG.md`](https://github.com/Chris0Jeky/MDviewer/blob/v1.0.0/CHANGELOG.md). Licence: GPL-3.0-only; the source
code of this version is attached below.
