# What blocks MDviewer 1.0

Checked 2026-12-23. The build checked is @@BUILD@@.

## Blocks the release

| What | Proof it is open | Who, and what closes it |
| --- | --- | --- |
| Nothing is published | `gh api repos/Chris0Jeky/MDviewer/tags` and `.../releases` both return an empty list | The owner: tag `v1.0.0`, then create the release with the installer, the portable ZIP and the hashes ([steps](RELEASE_CHECKLIST.md#5-release-owner-only); inbox item `mdviewer-release-v1-20261220`) |
| The final installer must be the one that was checked | Every merge to `main` makes a new build, and a check counts only for the commit it names ([`RELEASE.md`](RELEASE.md)) | If the tagged commit changed anything but documents since the build above, an agent runs the Sandbox check again before the tag (about 10 minutes) |

Nothing else found blocks it.

## Closed since the 20 December checklist

| What | Proof |
| --- | --- |
| Upgrade over 0.2.0, file types, clean install, uninstall | @@ROWS@@ in [Windows Sandbox](qa/evidence/2026-12-23/release-rows.json): the library and the session survive the upgrade, Windows lists one MDviewer, documents survive the uninstall |
| Keyboard in the real app | Same run, with real key presses: New, Edit, Find, Replace, Undo, Redo, Save, switching documents |
| Names and Tab order for a screen reader | Same run, read through Windows' own accessibility interface: every control that takes focus has a name, 17 while reading and 21 while editing |
| Signing | Decided by the owner on 2026-12-20: 1.0 ships unsigned ([#169](https://github.com/Chris0Jeky/MDviewer/issues/169)) |
| Automatic web deploys (AI-9) | Confirmed by the owner on 2026-12-20 |
| High Dependabot alert (`es-toolkit`) | Gone with Mermaid 13 ([#474](https://github.com/Chris0Jeky/MDviewer/pull/474)) |
| Printed code was black | Fixed in [#481](https://github.com/Chris0Jeky/MDviewer/pull/481); a browser test compares paper with preview |

## Open, and not a reason to wait

| What | Why it can wait |
| --- | --- |
| The Windows warning about an unknown publisher was not seen | The Sandbox has no network, so SmartScreen could not answer. An unsigned installer is expected to show it, and the release notes say what to click |
| A real printer, and the Windows print dialog on this build | Print and Download PDF of one page with code, equations, a diagram, a table and footnotes were compared in Chromium and match. No agent here has a printer |
| How Narrator sounds | Only names, roles and order were checked, not speech |
| One moderate Dependabot alert (`glib`) | Linux only: `cargo tree --target x86_64-pc-windows-msvc -i glib` prints nothing |
| AI-14, the separate Windows test account | Windows Sandbox covers the install checks. The account is still wanted for longer sessions, such as the crash-recovery charter |
| Comparison of memory and start-up time with a browser (#169) | A measurement, not a fault. The release notes make no speed claim |
