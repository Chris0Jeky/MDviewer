# Release checklist (template)

The maintained Windows build and release checklist. The workflow around it (who does each step, what
proof each needs, when proof goes stale) is [`RELEASE.md`](RELEASE.md). For a release, copy the
checkboxes into the release PR body and replace `X.Y.Z` with the version. Do not keep a per-release copy
in the repository: fix this template instead.

Rules are linked, not restated. If a linked rule and this list disagree, the linked rule wins: fix this
list.

## 1. Before building (owner's Windows PC)

- [ ] The release PR is merged into `main` with a merge commit, after the proof in
      [`RELEASE.md`](RELEASE.md) steps 1 to 4 was green **on its final head**.
- [ ] `main` after the merge is green in **CI** and **Windows Desktop**. Note the merge commit SHA;
      every step below uses it.
- [ ] In `CHANGELOG.md` the release date stands instead of `unreleased`, and the notes have no draft banner. The tag
      is the commit the installer was built from, so neither can be corrected in it later.
- [ ] Every launch, install, upgrade and uninstall in sections 2 to 4 follows
      [`WINDOWS_DESKTOP.md`, "Protect the owner's state"](WINDOWS_DESKTOP.md#protect-the-owners-state).
- [ ] Toolchain: Node 24 (`engines` in `package.json`), Rust from `src-tauri/rust-toolchain.toml` (with
      rustfmt and clippy), the Microsoft C++ build tools, WebView2, PowerShell 7 and Windows
      PowerShell 5.1.
- [ ] Crash recovery: if the build writes recovery copies (#197 R3), it also offers them back (R4).
      No release carries R3 without R4 (owner decision 2026-12-20).
- [ ] A **clean** checkout of the merge commit: `git status --porcelain` prints nothing. The
      licence-bundle provenance guard refuses to label a dirty tree (`scripts/lib/revision.mjs`).

## 2. Build and check (mirrors the `windows` job in `.github/workflows/desktop.yml`)

Run from the repository root unless a step says `src-tauri`. If the workflow's steps changed, follow the
workflow and fix this list.

- [ ] `npm ci --engine-strict`
- [ ] `src-tauri`: `cargo fmt --check`
- [ ] `pwsh -File scripts/test-desktop-save-button.ps1`
- [ ] `pwsh -NoProfile -File scripts/test-desktop-probe-json.ps1`
- [ ] `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File scripts/test-desktop-probe-json.ps1`
- [ ] `pwsh -NoProfile -File scripts/qa/test-qa-account.ps1`
- [ ] `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File scripts/qa/test-qa-account.ps1`
- [ ] `npm run desktop:build:web`, then `npm run desktop:licenses`
- [ ] `src-tauri`: `cargo clippy --all-targets --locked -- -D warnings`
- [ ] `src-tauri`: `cargo test --release --locked` (runs the Windows-only tests that Linux skips)
- [ ] `npm run desktop:build`: `src-tauri/target/release/mdviewer.exe` and
      `src-tauri/target/release/bundle/nsis/MDviewer_X.Y.Z_x64-setup.exe`
- [ ] The workflow's full-volume, crash/restart and install/uninstall steps are green on this commit. They clear
      app data and refuse to run on the owner's account.
- [ ] Copy `mdviewer.exe` and the installer to `C:\Users\Public\mdviewer-qa\X.Y.Z\`, where the QA account
      can read them. Then, in the separate Windows QA account (a launch, so never on the owner's account):
      `pwsh -File scripts/desktop-smoke.ps1 -Executable C:\Users\Public\mdviewer-qa\X.Y.Z\mdviewer.exe -OutputDirectory desktop-artifacts/smoke`
      passes

## 3. Check what was built

- [ ] The installer's file name says `X.Y.Z`. In **Properties → Details**, the executable's file and
      product version read `X.Y.Z`.
- [ ] `SOURCE.txt` in `dist-desktop/` names the merge commit.
- [ ] Record the SHA-256 of `mdviewer.exe` and `MDviewer_X.Y.Z_x64-setup.exe` for the release page.
- [ ] Assemble the portable folder as the workflow's "Prepare the portable app with notices" step does.

## 4. Install, upgrade and uninstall (agent QA; charters in `docs/qa/ACCEPTANCE.md`)

In the separate Windows QA account, Windows Sandbox or a VM only, never on the owner's account.
Invented files and an invented library only. In the QA account, first uninstall any MDviewer, then clear
that account's whole app-data folder (QA state, including the WebView2 profile) so the clean-install and
upgrade checks start as from a new account. Delete it only through the guard, never by a typed path:

```powershell
. .\scripts\qa\qa-account.ps1
if (Test-QaAccount) { Remove-Item -LiteralPath (Get-QaAppDataPath) -Recurse -Force -ErrorAction Stop }
else { 'NOT_QA_ACCOUNT: stop; this is not the QA account' }
```

- [ ] Upgrade over the previous release: run it, open and pin a few invented files, close it, then
      install `X.Y.Z` over it (same identifier `dev.chris0jeky.mdviewer`). The invented library and the
      Reopen-last-session setting survive; Apps & features shows one MDviewer at `X.Y.Z`.
- [ ] Uninstall, confirm no MDviewer is listed, then a clean install of `X.Y.Z`: `.md`/`.markdown`
      appear under **Open with**, and WebView2 is fetched if missing.
- [ ] `SOURCE.txt` next to the installed app names the merge commit.
- [ ] Open an invented `.md`, a data file and a PDF; Edit, Save and Save As; Export PDF; print.
- [ ] Uninstall removes the app and its file association and leaves user documents alone. With recovery copies
      present it asks about them: No keeps them, Yes deletes them.
- [ ] SmartScreen shows the unknown-publisher prompt for the unsigned installer, and the release notes
      say so (1.0 ships unsigned, owner decision 2026-12-20 in
      [#169](https://github.com/Chris0Jeky/MDviewer/issues/169)).

## 5. Release (owner only)

For v1.0.0 an agent does this one time, on the owner's answer of 24 December 2026 ([`RELEASE.md`](RELEASE.md)).

- [ ] Tag the merge commit `vX.Y.Z` and push the tag.
- [ ] Create the GitHub release from `docs/RELEASE_NOTES_vX.Y.md` with the installer's SHA-256 filled in. Attach the
      installer and the SHA-256 list, and the portable ZIP only if that exact ZIP was unpacked, run and
      hashed. Attach only files that passed the [Sandbox check](../scripts/qa/sandbox/README.md), byte for byte.
- [ ] Web: the merge to `main` starts the live deploy (`deploy.yml` runs on every push to `main`). Approve it if `production` still has a required reviewer, confirm the run is green and
      uploaded (not skipped as superseded), then smoke the live URL (`docs/DEPLOYMENT.md`).
- [ ] After release: update the
      `ACTION_ITEMS.md` snapshot and `ORCHESTRATOR.md`.
