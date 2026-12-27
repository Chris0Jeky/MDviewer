# What blocked MDviewer 1.0

**Nothing any more: v1.0.0 was published on 24 December 2026.** [Release page](https://github.com/Chris0Jeky/MDviewer/releases/tag/v1.0.0). The owner had chosen "New
installer, then publish" that day ([`RELEASE.md`](RELEASE.md)).

| | |
| --- | --- |
| File | `MDviewer_1.0.0_x64-setup.exe`, 7,609,438 bytes, unsigned |
| SHA-256 | `f2b78cf2c7fb641ce7f51e86e1d7b4516578e155b7a49265a42e8439047185e4` |
| Built from | [`f32cedf`](https://github.com/Chris0Jeky/MDviewer/commit/f32cedf21dad748045051416d8973a4872f631c1), the tag `v1.0.0`, by [Windows Desktop run 51490660087](https://github.com/Chris0Jeky/MDviewer/actions/runs/51490660087) |
| Release check in Windows Sandbox | [42 of 42](qa/evidence/2026-12-24/release-rows.json): upgrade from 0.2.0, file types, keyboard, names for a screen reader, uninstall, clean install |
| First hour with 50,000 invented files | [19 of 19](qa/evidence/2026-12-24/large-library-rows.json): first documents after 2.9 s |
| The file downloaded from the public page | Same bytes; [19 of 19](qa/evidence/2026-12-24/public-file-rows.json) |

The first Sandbox run had 7 failed rows and does not count. The check waited for every WebView2 process to end, and Windows'
own Search was running one. It now counts MDviewer's processes only, and the whole run was repeated in a fresh Sandbox. The fault was in the check and not
in the installer, so no new build was made.

## Closed between the 20 December checklist and the release

| What | Proof |
| --- | --- |
| Upgrade over 0.2.0, file types, clean install, uninstall | 42 of 42 checks passed in [Windows Sandbox](qa/evidence/2026-12-23/release-rows.json): the library and the session survive the upgrade, Windows lists one MDviewer, documents survive the uninstall |
| Keyboard in the real app | Same run, with real key presses: New, Edit, Find, Replace, Undo, Redo, Save, switching documents |
| A file opened twice, PDFs included | Same run: one tab, and unsaved page changes stay |
| Names and Tab order for a screen reader | Same run, read through Windows' own accessibility interface: every control that takes focus has a name (WebView2's own frame around the page has none). While reading, Tab reaches the panel, the tabs, Edit and More and comes round again; in the source it types a tab, and Shift+Tab leaves |
| Unsaved text after a crash, and what uninstalling does with it | Both run on the real app and installer in every Windows Desktop run: [`desktop-crash-recovery.mjs`](../scripts/desktop-crash-recovery.mjs) kills and restarts it, [`test-desktop-uninstall.ps1`](../scripts/test-desktop-uninstall.ps1) answers the uninstaller's question both ways |
| Signing | Decided by the owner on 2026-12-20: 1.0 ships unsigned ([#169](https://github.com/Chris0Jeky/MDviewer/issues/169)) |
| Automatic web deploys (AI-9) | Confirmed by the owner on 2026-12-20 |
| High Dependabot alert (`es-toolkit`) | Gone with Mermaid 13 ([#474](https://github.com/Chris0Jeky/MDviewer/pull/474)) |
| Printed code was black, and a click on a tab could be lost | Fixed in [#482](https://github.com/Chris0Jeky/MDviewer/pull/482) and [#481](https://github.com/Chris0Jeky/MDviewer/pull/481); a browser test compares paper with preview |

## Still open after the release

| What | Why it can wait |
| --- | --- |
| The Windows warning about an unknown publisher was not seen | The Sandbox has no network, so SmartScreen could not answer. An unsigned installer is expected to show it, and the release notes say what to click |
| A real printer, and the Windows print dialog on this build | Print and Download PDF of one page with code, equations, a diagram, a table and footnotes were compared in Chromium and match. No agent here has a printer |
| WebView2 fetched on a PC that lacks it | The Sandbox has WebView2 and no network, so the download was not tried. Windows 11 comes with WebView2 |
| A page filled by footnotes is refused at some window positions ([#494](https://github.com/Chris0Jeky/MDviewer/issues/494)) | Seen only with a paragraph that cites 80 notes; none of 120 renders of invented essays was refused. The app then shows an error and no pages. Fixed on `main` after 1.0.0 ([#503](https://github.com/Chris0Jeky/MDviewer/pull/503)), with notes longer than a page, which were cut off |
| A table longer than a page shows its header only on the first page ([#498](https://github.com/Chris0Jeky/MDviewer/issues/498)) | No row is lost, and the release notes say it. Fixed on `main` after 1.0.0 ([#502](https://github.com/Chris0Jeky/MDviewer/pull/502)) |
| How Narrator sounds | Only names, roles and order were checked, not speech |
| One moderate Dependabot alert (`glib`) | Linux only: `cargo tree --target x86_64-pc-windows-msvc -i glib` prints nothing |
| AI-14, the separate Windows test account | Windows Sandbox covers the install checks. The account is still wanted for longer sessions, such as the crash-recovery charter |
| Comparison of memory and start-up time with a browser (#169) | A measurement, not a fault. The release notes make no speed claim |
