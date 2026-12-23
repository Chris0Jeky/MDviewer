# What blocks MDviewer 1.0

Checked 2026-12-23. The build checked is the one GitHub made from
[`9c7382a`](https://github.com/Chris0Jeky/MDviewer/commit/9c7382af4eb195e6edab679e9d57c7e2a74bbe61):
[Windows Desktop run 51295440542](https://github.com/Chris0Jeky/MDviewer/actions/runs/51295440542), download
`mdviewer-windows-x64`, kept until 22 January 2027.

SHA-256 of the installer `MDviewer_1.0.0_x64-setup.exe`:
`a0e4f8032b36b728c16c10af828d01c172e49f127114566429aee3031c4526e9`. Of `mdviewer.exe`:
`ecccdf11096975fdf4ac518009fda458e2ebf1c4303f6f71c413a8a72eb7c93e`.

## Blocks the release

| What | Proof it is open | Who, and what closes it |
| --- | --- | --- |
| Nothing is published | `gh api repos/Chris0Jeky/MDviewer/tags` and `.../releases` both return an empty list | The owner: tag `v1.0.0`, then create the release with the installer, the portable ZIP and the hashes ([steps](RELEASE_CHECKLIST.md#5-release-owner-only); inbox item `mdviewer-release-v1-20261220`) |
| The final installer must be the one that was checked | Every merge to `main` makes a new build, and a check counts only for the commit it names ([`RELEASE.md`](RELEASE.md)) | Tag `9c7382a` and attach the files above. What was merged later is not in that build. For a later commit, or an installer built on another PC, an agent first runs the [Sandbox check](../scripts/qa/sandbox/README.md) on that build |

Nothing else found blocks it.

## Closed since the 20 December checklist

| What | Proof |
| --- | --- |
| Upgrade over 0.2.0, file types, clean install, uninstall | 37 of 37 checks passed in [Windows Sandbox](qa/evidence/2026-12-23/release-rows.json): the library and the session survive the upgrade, Windows lists one MDviewer, documents survive the uninstall |
| Keyboard in the real app | Same run, with real key presses: New, Edit, Find, Replace, Undo, Redo, Save, switching documents |
| Names and Tab order for a screen reader | Same run, read through Windows' own accessibility interface: every control that takes focus has a name, 17 while reading and 21 while editing. Tab goes round all of them; in the source it types a tab, and Shift+Tab leaves |
| Signing | Decided by the owner on 2026-12-20: 1.0 ships unsigned ([#169](https://github.com/Chris0Jeky/MDviewer/issues/169)) |
| Automatic web deploys (AI-9) | Confirmed by the owner on 2026-12-20 |
| High Dependabot alert (`es-toolkit`) | Gone with Mermaid 13 ([#474](https://github.com/Chris0Jeky/MDviewer/pull/474)) |
| Printed code was black, and a click on a tab could be lost | Fixed in [#482](https://github.com/Chris0Jeky/MDviewer/pull/482) and [#481](https://github.com/Chris0Jeky/MDviewer/pull/481); a browser test compares paper with preview |

## Open, and not a reason to wait

| What | Why it can wait |
| --- | --- |
| The Windows warning about an unknown publisher was not seen | The Sandbox has no network, so SmartScreen could not answer. An unsigned installer is expected to show it, and the release notes say what to click |
| A real printer, and the Windows print dialog on this build | Print and Download PDF of one page with code, equations, a diagram, a table and footnotes were compared in Chromium and match. No agent here has a printer |
| How Narrator sounds | Only names, roles and order were checked, not speech |
| One moderate Dependabot alert (`glib`) | Linux only: `cargo tree --target x86_64-pc-windows-msvc -i glib` prints nothing |
| AI-14, the separate Windows test account | Windows Sandbox covers the install checks. The account is still wanted for longer sessions, such as the crash-recovery charter |
| Comparison of memory and start-up time with a browser (#169) | A measurement, not a fault. The release notes make no speed claim |
