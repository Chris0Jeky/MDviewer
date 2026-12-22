# MDviewer 1.0 — release notes (draft)

> **Draft, not published.** Prepared 2026-12-20 from `main` at `7978607` and brought up to date
> with `main` at `7e63cbc`. No tag, GitHub release or deployment exists for 1.0 yet. The owner
> tags and publishes after the Windows build in
> [`RELEASE_CHECKLIST.md`](RELEASE_CHECKLIST.md) passes for 1.0.0. Full list of changes:
> [`CHANGELOG.md`](../CHANGELOG.md).

MDviewer is a local Markdown reader and editor with a paginated PDF preview. Its promise is simple:
**code blocks, figures, tables and callouts stay whole when they fit on a page.** 1.0 is the first
numbered release. It brings the web app and the Windows app to one version.

## Highlights

- **PDFs that don't slice your content.** The preview shows the real A4 or US Letter pages you will
  get. A block that is taller than a page degrades on purpose (repeated table headers, a small
  shrink, then a clean split) instead of being cut mid-line. Export as a vector PDF through the
  print dialog, or download a raster PDF. Both work offline.
- **A Windows app for reading and writing.** It opens Markdown straight into a continuous reading
  view, with **Edit** (`Ctrl+E`) for the source beside the live document. **Save** writes back to
  the file in its own encoding and line endings and never overwrites outside changes. Open
  files follow edits made by other programs.
- **One place for your notes.** On Windows, the **Library** keeps recent and pinned files and
  project folders. The **Documents** panel (`Ctrl+Shift+F`, off until you turn it on) lists the
  Markdown of every pinned folder and searches all of it. The index keeps no copy of your text
  (see Privacy for exactly what it holds).
- **More than Markdown.** JSON, JSON Lines, YAML, TOML, CSV/TSV, plain text, HTML, source code,
  diffs, XML, subtitles, Jupyter notebooks and config files open as readable views. Edit and Save
  keep the raw text byte for byte. Notebooks never run, and secret-looking config values stay
  masked until clicked.
- **PDFs too (Windows).** Read PDFs with text selection, Find, outline and thumbnails. Reorder,
  rotate, delete, insert and extract pages, then **Save a copy**. Scripts inside a PDF never run.
- **Clickable Markdown.** Task boxes and simple fields in the reader write a small, checked edit
  back to the file, with Undo.

## Privacy

Documents never leave your device. The Windows app sends nothing. The public web app sends only
content-free usage counts behind a Beta bar you can turn off; Global Privacy Control and Do Not
Track switch it off entirely. On Windows the app keeps a small library file of paths and times. If
you turn on the Documents panel, it also keeps a word index: each word of your documents and its
position, but no copy of their text. See
the README section "Privacy and usage data".

## Get it

- **Web:** the live app linked from the README. It is installable as an app and works offline once
  loaded.
- **Windows (x64):** `MDviewer_1.0.0_x64-setup.exe` installs for your account and registers `.md`
  and `.markdown`. A portable `mdviewer.exe` comes with its licence and notice files. Needs
  Microsoft WebView2 (the installer fetches it if missing).

## Known limitations

- **The Windows installer is unsigned.** Windows SmartScreen may warn about an unknown publisher.
  The signing decision is open
  ([#169](https://github.com/Chris0Jeky/MDviewer/issues/169)). There is no automatic updater.
- **Recovery copies are a safety net, not a save.** Unsaved Markdown is copied on this device and
  offered again after a crash or a reload, on Windows and on the website
  ([#197](https://github.com/Chris0Jeky/MDviewer/issues/197)). The website offers a copy for up to 7
  days after MDviewer was last open and deletes it at the next visit after that. Unsaved changes to
  a PDF are not copied. Save before closing.
- **Documents panel speed.** Start-up, memory and search speed have not yet been measured on large
  real folders ([#414](https://github.com/Chris0Jeky/MDviewer/issues/414)).
- **Hands-on Windows acceptance is still open.** Install and uninstall, Explorer default-app
  behaviour, print drivers, Narrator and IME checks are tracked in #169 and the QA charters in
  [`docs/qa/ACCEPTANCE.md`](qa/ACCEPTANCE.md). They are delegated to agent QA and not yet accepted.
- **Download PDF is a raster fallback.** Its text is not selectable. Prefer Print / Save as PDF.
- PDF editing is limited to pages. The browser shell's Library needs a Chromium browser.

## Licence

GPL-3.0-only. Versions published before 12 August 2026 remain available under MIT. Builds include
the licence text, a corresponding-source notice and third-party licences.
