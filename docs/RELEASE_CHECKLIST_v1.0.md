# MDviewer 1.0 — Windows build and release checklist

Prepared 2026-12-20 by a cloud worker on Linux. The owner's Windows PC does the merging, the
installer build, the tag and the release. Since then 1.0.0 was published, on 24 December 2026
([record](RELEASE_BLOCKERS_v1.0.md)); the lists below are kept as they were prepared.
Release notes draft: [`RELEASE_NOTES_v1.0.md`](RELEASE_NOTES_v1.0.md). Changes:
[`CHANGELOG.md`](../CHANGELOG.md).

> **For the 1.0 build itself, follow the template.** This file is the record of the 1.0
> preparation in [#416](https://github.com/Chris0Jeky/MDviewer/pull/416) and of its Linux proof.
> Its sections 1 to 5 predate the release workflow ([`RELEASE.md`](RELEASE.md)) and the one
> owner-state rule: the native smoke below does not say which account runs it, and the QA-account
> guard tests and the QA app-data reset are missing. Build, check and install 1.0 from
> [`RELEASE_CHECKLIST.md`](RELEASE_CHECKLIST.md) with `X.Y.Z` = `1.0.0` and 0.2.0 as the previous
> release. If the two lists disagree, the template wins. What blocked 1.0, and what is still open:
> [`RELEASE_BLOCKERS_v1.0.md`](RELEASE_BLOCKERS_v1.0.md).

## 1. Before building

- [ ] The 1.0 preparation PR is merged into `main` with a merge commit, and its exact-head CI and
      Windows Desktop runs are green.
- [ ] `main` after the merge is green in **CI** and **Windows Desktop**. Note the merge commit SHA;
      every step below uses it.
- [ ] **Protect the owner's state** ([`WINDOWS_DESKTOP.md`](WINDOWS_DESKTOP.md)): run every
      launch, install, upgrade and uninstall in sections 2 to 4 under a **separate Windows account**
      that has never run MDviewer. The owner's account and its
      `%LOCALAPPDATA%\dev.chris0jeky.mdviewer\` folder (library, index and the WebView2 profile)
      are never opened, moved or deleted. If no second account is available, stop here and ask
      the owner; do not move their app data aside instead.
- [ ] Toolchain: Node 24 (`^24.15.0`), Rust 1.99.1 (`src-tauri/rust-toolchain.toml`, with
      rustfmt and clippy), the Microsoft C++ build tools, WebView2, PowerShell 7 and Windows
      PowerShell 5.1.
- [ ] A **clean** checkout of the merge commit: `git status --porcelain` prints nothing. The
      licence-bundle provenance guard refuses to label a dirty tree (`scripts/lib/revision.mjs`).

## 2. Build and check (mirrors the `windows` job in `.github/workflows/desktop.yml`)

Run from the repository root unless a step says `src-tauri`.

- [ ] `npm ci --engine-strict`
- [ ] `src-tauri`: `cargo fmt --check`
- [ ] `pwsh -File scripts/test-desktop-save-button.ps1`
- [ ] `pwsh -NoProfile -File scripts/test-desktop-probe-json.ps1`
- [ ] `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File scripts/test-desktop-probe-json.ps1`
- [ ] `npm run desktop:build:web`, then `npm run desktop:licenses`
- [ ] `src-tauri`: `cargo clippy --all-targets --locked -- -D warnings`
- [ ] `src-tauri`: `cargo test --release --locked`. This runs the Windows-only tests that Linux
      skips.
- [ ] `npm run desktop:build`. It produces `src-tauri/target/release/mdviewer.exe` and
      `src-tauri/target/release/bundle/nsis/MDviewer_1.0.0_x64-setup.exe`.
- [ ] `pwsh -File scripts/desktop-smoke.ps1 -Executable src-tauri/target/release/mdviewer.exe -OutputDirectory desktop-artifacts/smoke`
      passes: Unicode open, forwarded second launch, both native Save dialogs, exact saved bytes,
      and a valid PDF header and EOF.

## 3. Check what was built

- [ ] The installer's file name says `1.0.0`. In **Properties → Details**, the executable's file
      and product version read 1.0.0.
- [ ] `SOURCE.txt` in `dist-desktop/` names the merge commit.
- [ ] Record the SHA-256 of `mdviewer.exe` and `MDviewer_1.0.0_x64-setup.exe` for the release
      page.
- [ ] Assemble the portable folder as the workflow does: `mdviewer.exe` plus `LICENSE.txt`,
      `SOURCE.txt`, `THIRD_PARTY_NOTICES.md`, `THIRD_PARTY_LICENSES.txt`,
      `NATIVE_THIRD_PARTY_NOTICES.txt`, `RUST_STDLIB_NOTICES.html` and `WINDOWS_DESKTOP.md` as
      `README.md`.

## 4. Install, upgrade and uninstall (agent QA on a Windows desktop; charters in `docs/qa/ACCEPTANCE.md`)

- [ ] Upgrade **over a 0.2.0 install**, using an **invented** library only. With the owner's files
      untouched (section 1), run 0.2.0, open and pin a few invented files, and close it so its
      `library.json` holds an invented session. Then install 1.0.0 over it (same identifier
      `dev.chris0jeky.mdviewer`). That invented library and the Reopen-last-session setting
      survive, and Apps & features shows one MDviewer at 1.0.0.
- [ ] Uninstall, confirm the test account's app list has no MDviewer, then a clean install of
      1.0.0: `.md`/`.markdown` appear under **Open with**, and WebView2 is fetched if missing.
- [ ] `SOURCE.txt` next to the installed app names the merge commit.
- [ ] Open an invented `.md`, a data file and a PDF; Edit, Save and Save As; Export PDF; print.
- [ ] Uninstall removes the app and its file association, and leaves user documents alone.
- [ ] SmartScreen shows the unknown-publisher prompt for the unsigned installer. Expected: 1.0 ships
      unsigned (owner decision 2026-12-20, [#169](https://github.com/Chris0Jeky/MDviewer/issues/169)).

## 5. Release (owner only)

For v1.0.0 an agent does this one time, on the owner's answer of 24 December 2026 ([`RELEASE.md`](RELEASE.md)).

- [ ] Tag the merge commit `v1.0.0` and push the tag.
- [ ] Create the GitHub release from `docs/RELEASE_NOTES_v1.0.md` with the installer's SHA-256 filled in. Attach
      the installer and the SHA-256 list, and the portable ZIP only if that exact ZIP was unpacked, run and
      hashed. Attach only files that passed the [Sandbox check](../scripts/qa/sandbox/README.md), byte for byte.
- [ ] Web: every merge to `main` deploys the web app (owner decision 2026-12-20). Confirm that its Deploy run went green.
- [ ] After release: update
      the `ACTION_ITEMS.md` snapshot and `ORCHESTRATOR.md`.

## What was checked on Linux (this PR)

Ubuntu container, Node 24.22.3, Rust 1.99.1, the full history of `main` at `7978607` plus this
branch.

| Check | Result |
| --- | --- |
| `npm run agent:check` (typecheck, lint, 127 unit files, serve tests, usage-SDK guard) | Pass — 2005 unit tests |
| `npm run build` (production web bundle + licence bundle) | Pass |
| Playwright Chromium e2e against the production bundle, including `nocutoff.spec.ts` | Pass — 209 passed, 5 skipped (the opt-in perf ladder) |
| `npm run desktop:build:web` + `npm run desktop:licenses` | Pass — 263 native packages noticed |
| Desktop reader browser suite (`tests/desktop-e2e`, Chromium) | Pass — 124 passed |
| `cargo fmt --check` | Pass |
| `cargo test --release --locked` | Pass after the icon fix — 124 passed, 2 ignored; Windows-only tests not compiled |
| `cargo clippy --all-targets --locked -- -D warnings` | **Fails on Linux only**: Windows-only enum variants and methods are dead code there (`src/replace.rs`, `src/watch.rs`) and two test imports are unused. Windows CI runs this gate. Recorded in `docs/agentic/failure_ledger.jsonl` |

The Playwright runs used the container's preinstalled Chromium build (1243) through a scratch
config override, because the locked `@playwright/test` expects build 1259. No repository file was
changed for that. CI installs the matching browser.

### Refreshed on `main` after #416

Ubuntu container, Node 24.22.3, Rust 1.99.1, 2026-12-20. JavaScript checks at `6b13967` (`main` at
`7e63cbc` plus the changelog, dependency and test commits of the refresh PR); the Rust checks at
`7e63cbc` (no Rust file changed after it).

| Check | Result |
| --- | --- |
| `npm run agent:check` | Pass — 129 files, 2048 unit tests |
| `npm run build` | Pass |
| Playwright Chromium e2e against the production bundle, including `nocutoff.spec.ts` | Pass — 209 passed, 5 skipped (the opt-in perf ladder) |
| `npm run desktop:build:web` + `npm run desktop:licenses` | Pass — 263 native packages noticed; `SOURCE.txt` names the built commit |
| Desktop reader browser suite (`tests/desktop-e2e`, Chromium) | Pass — 124 passed |
| `cargo fmt --check` | Pass |
| `cargo clippy --all-targets --locked -- -D warnings` | Pass on Linux too, since [#418](https://github.com/Chris0Jeky/MDviewer/pull/418) |
| `cargo test --release --locked` | Pass — 139 passed, 2 ignored; Windows-only tests not compiled |
| `npm audit` | 0 vulnerabilities after the refresh PR's dependency pins. The one remaining Dependabot alert (glib, Rust) is in the Linux GTK stack only and is not built for Windows (`docs/agentic/failure_ledger.jsonl`) |

The Playwright runs again used the preinstalled Chromium build 1243 through a scratch config
override, as above.

## What could not be checked on Linux

- The NSIS installer build, install, upgrade from 0.2.0, uninstall and file association.
- The native smoke (`scripts/desktop-smoke.ps1`) and the Save-button and probe-JSON PowerShell
  checks: they need Windows UI Automation and Win32 controls.
- Windows-only native code paths and tests (`#[cfg(windows)]`: conflict-safe replace, file
  identity, ACL preservation, device-name refusal and the watcher on Windows change notifications).
- WebView2 rendering, real Windows print drivers, Narrator, IME and contrast themes.
- Firefox runs (the authoring suite and the web host's Firefox project): Firefox is not installed
  here.
- The live site itself: its host is not reachable from this container. The e2e tests that name
  it passed with their requests handled inside the test, but the deployed site was not visited.
