# What blocks MDviewer 1.0

The owner decided on 24 December 2026: make a new installer with the fast first list, check it, then publish it as
v1.0.0, unsigned. An agent does this for 1.0.0 only ([`RELEASE.md`](RELEASE.md)). If the
[release page](https://github.com/Chris0Jeky/MDviewer/releases/tag/v1.0.0) exists, everything under "Blocks the release"
is closed. Before it exists, the last two rows there must be closed first.

The last build checked in full before that decision, on 2026-12-23, is the one GitHub made from
[`1c555ee`](https://github.com/Chris0Jeky/MDviewer/commit/1c555eedc84becb82831b55d273f38bbe8915842):
[Windows Desktop run 51307814395](https://github.com/Chris0Jeky/MDviewer/actions/runs/51307814395), download
`mdviewer-windows-x64`, kept until 22 January 2027.

SHA-256 of the installer `MDviewer_1.0.0_x64-setup.exe`:
`bb9cea03e6698f09fe3189c9027a9835c126f5c18f175948b010af425b9b23cd`. Of `mdviewer.exe`:
`44aeedcf086eea3821b63ac479191593fee7141dc2d80a05e93bdd2c8da675ea`.

## Blocks the release

| What | Proof it is open | Who, and what closes it |
| --- | --- | --- |
| Nothing is published | `gh api repos/Chris0Jeky/MDviewer/tags` and `.../releases` both return an empty list | An agent, on the owner's answer of 24 December: tag `v1.0.0`, then create the release with the checked installer and its hash, without the portable ZIP ([steps](RELEASE_CHECKLIST.md#5-release-owner-only); inbox item `mdviewer-release-after-speed-20261223`) |
| The final installer must be the one that was checked | Every merge to `main` makes a new build, and a check counts only for the commit it names ([`RELEASE.md`](RELEASE.md)) | Publish only files that passed the [Sandbox check](../scripts/qa/sandbox/README.md), byte for byte: their SHA-256 matches the one in the check's record, and the tag is the commit they were built from. Any other build, also a second one of the same commit, is checked first. The installer above passed, but has the slow first list below, so it is not the one to publish |
| The first list takes minutes in the checked build | On the owner's 33,300 Markdown files the search engine has no document to list for the first 312 to 356 s ([numbers](design/DOCUMENT_INDEX.md), measured without the window). Fixed in [#493](https://github.com/Chris0Jeky/MDviewer/pull/493), which is not in `1c555ee` | Decided: a new build with the fix. It needs the whole Sandbox check first |

Nothing else found blocks it.

## Closed since the 20 December checklist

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

## Open, and not a reason to wait

| What | Why it can wait |
| --- | --- |
| The Windows warning about an unknown publisher was not seen | The Sandbox has no network, so SmartScreen could not answer. An unsigned installer is expected to show it, and the release notes say what to click |
| A real printer, and the Windows print dialog on this build | Print and Download PDF of one page with code, equations, a diagram, a table and footnotes were compared in Chromium and match. No agent here has a printer |
| WebView2 fetched on a PC that lacks it | The Sandbox has WebView2 and no network, so the download was not tried. Windows 11 comes with WebView2 |
| A page filled by footnotes is refused at some window positions ([#494](https://github.com/Chris0Jeky/MDviewer/issues/494)) | Seen only with a paragraph that cites 80 notes; none of 120 renders of invented essays was refused. The app then shows an error and no pages, so nothing cut is exported |
| A table longer than a page shows its header only on the first page ([#498](https://github.com/Chris0Jeky/MDviewer/issues/498)) | No row is lost, and the release notes say it |
| How Narrator sounds | Only names, roles and order were checked, not speech |
| One moderate Dependabot alert (`glib`) | Linux only: `cargo tree --target x86_64-pc-windows-msvc -i glib` prints nothing |
| AI-14, the separate Windows test account | Windows Sandbox covers the install checks. The account is still wanted for longer sessions, such as the crash-recovery charter |
| Comparison of memory and start-up time with a browser (#169) | A measurement, not a fault. The release notes make no speed claim |
