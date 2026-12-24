# Preparing a release

How an MDviewer release is prepared, who does each step, what proof each step needs and when that
proof goes stale. The step-by-step build list is the maintained template
[`RELEASE_CHECKLIST.md`](RELEASE_CHECKLIST.md). Every push to `main` starts a deploy of the web app
(owner decision 2026-12-20), subject to the `production` reviewer while one is set and to the
freshness check that uploads only `main`'s head (`docs/DEPLOYMENT.md`). No agent tags, publishes a GitHub
release or dispatches a deploy by hand. There is one exception.

**v1.0.0, one time.** On 24 December 2026 the owner chose "New installer, then publish" (inbox item
`mdviewer-release-after-speed-20261223`). An agent may create the tag `v1.0.0` and its GitHub release one single time,
after all of these hold for one installer, named by its SHA-256:

1. **CI**, **Windows Desktop** and **Deploy** are green on the commit it was built from. The tag is that commit.
2. In Windows Sandbox every pass/fail row of [`release-qa.mjs`](../scripts/qa/sandbox/README.md) passes with it, and so does a
   walk on an invented library of 50,000 files: first start, first documents within 10 seconds, search, open, edit,
   save, close, start again, and an uninstall that leaves every document as it was just before it.
3. The notes, the installer and the files of the repository were searched for private data and hold none.

What could not be checked is only what [`RELEASE_BLOCKERS_v1.0.md`](RELEASE_BLOCKERS_v1.0.md) lists under "Still open
after the release". One failed or missing check means: repair, build again, start again. The permission ends when 1.0.0 is
published. It covers no other version, no replaced file and no second try after a publication.
**Used and over:** published on 24 December 2026 ([record](RELEASE_BLOCKERS_v1.0.md)).

This workflow was written from the 1.0 preparation
([#416](https://github.com/Chris0Jeky/MDviewer/pull/416)). What went wrong there, and the fix here:

| What happened in #416 | Fix in this workflow |
| --- | --- |
| The checklist restated the owner-state rule (first as a copy, then as a stricter separate-account rule) while `AGENTS.md`, `WINDOWS_DESKTOP.md` and `scripts/qa/` still moved the owner's files aside | The stricter rule is now the one rule: every launch, install, upgrade and uninstall runs in the separate Windows QA account (or Sandbox or a VM), written only in [`WINDOWS_DESKTOP.md`, "Protect the owner's state"](WINDOWS_DESKTOP.md#protect-the-owners-state), which the checklist template links and never restates. `run-all.ps1` refuses outside that account; setting it up is AI-14 in `ACTION_ITEMS.md` |
| The pasted `agent:check` proof was older than the head after the owner's commits | Every proof names the head SHA it ran on; any head change, by anyone, makes it stale (step 4) |
| Codex reviewed only the first head; a re-review was asked for by hand | A review counts only for the head it names; getting one for the new head is a step (step 3) |
| A Linux worker cannot run the native gates | The exact-head **Windows Desktop** run is the native proof (step 2); Linux-only failures are recorded, not treated as the gate |

## Who does what

| Step | Who | Proof it needs |
| --- | --- | --- |
| 1. Prepare | Release worker (any agent; a Linux cloud worker is fine) | `npm run agent:check` output on the head, pasted in the PR body with the head SHA |
| 2. Native proof | GitHub Actions on the PR head | Green **CI** and **Windows Desktop** runs whose head SHA is the PR head |
| 3. Independent review | Codex, or a second agent that did not write the change | A review whose "Reviewed commit" is the PR head; every finding answered by a commit or a written triage |
| 4. Refresh on head change | The agent driving the PR | Steps 1 to 3 again on the new head |
| 5. Merge | The owner | All of the above on the final head, aged at least three minutes (`AGENTS.md`) |
| 6. Build and check | The owner's Windows PC, sections 1 to 3 of the checklist; the native smoke (a launch) in the separate QA account | The local build of the merge commit, its hashes and `SOURCE.txt` |
| 7. Install-type QA | Agent QA in the separate Windows QA account (or Sandbox or a VM), section 4 | Results under its charter in [`qa/ACCEPTANCE.md`](qa/ACCEPTANCE.md), within the owner-state rule |
| 8. Tag, release, deploy | The owner only, section 5 (v1.0.0: an agent, one time, see above) | The tag on the merge commit; the merge to `main` deploys the web app automatically (`DEPLOYMENT.md`) |

### 1. Prepare (release worker)

On a scoped branch off `main`:

- Set the version in `package.json`, `package-lock.json`, `src-tauri/Cargo.toml`, `src-tauri/Cargo.lock`
  and `src-tauri/tauri.conf.json`, all to the same `X.Y.Z`.
- Add the `[X.Y.Z] — unreleased` section to `CHANGELOG.md` and a draft `docs/RELEASE_NOTES_vX.Y.md` with
  a draft banner.
- Copy the checkboxes of [`RELEASE_CHECKLIST.md`](RELEASE_CHECKLIST.md) into the PR body with this
  release's version filled in. Do not add a per-release checklist file: a copy in the repository drifts
  from the template and from the rules it links. If the template is wrong, fix the template in the same
  PR. (`RELEASE_CHECKLIST_v1.0.md` predates this workflow: it stays as the record of the 1.0
  preparation in #416, and later releases use the template.)
- Run `npm run agent:check` (and, where the machine can, `npm run build` and the Playwright suites), then
  open a **ready** PR. Its body has a **Proof** section:

  ```text
  Head: <full SHA>    Ran: <date>    Where: <OS, Node, Rust>
  npm run agent:check: <pass/fail and the summary lines>
  ```

  plus a "Checked here" and "Not checked here" list. Name every environment difference (for example a
  Playwright browser build other than the locked one) and every failure, with its
  `docs/agentic/failure_ledger.jsonl` entry.

### 2. Native proof (Windows CI on the PR head)

Both workflows run on every pull request to `main`. A release PR is not ready until the runs **for its
current head** are green:

- **CI**: `Typecheck · Lint · Unit · Build` (a Node 22 and Node 24 matrix: both count), `Authoring (Firefox · production builds)`,
  `Web host (Playwright · Chromium · Firefox)` and `E2E (Playwright · Chromium · production build)`,
  which holds the no-cutoff guarantee test.
- **Windows Desktop**: `Desktop reader (production Chromium)` and `Windows build and native smoke`. The
  second is the native proof a Linux worker cannot give: `cargo fmt --check`, the Save-button and
  probe-JSON PowerShell guards in PowerShell 7 and Windows PowerShell 5.1, `cargo clippy --all-targets
  --locked -- -D warnings` on Windows, `cargo test --release --locked` including the `#[cfg(windows)]`
  tests, `npm run desktop:build` with the NSIS installer, and the native smoke
  (`scripts/desktop-smoke.ps1`).

A clippy failure on Linux alone does not block (Windows-only code is dead code there); the Windows job is
the gate. A cancelled or superseded run is not proof: only a completed run on the current head counts.

What this CI does **not** prove: install, upgrade over the previous version, uninstall, file associations,
SmartScreen, real printers, Narrator and IME. Those are step 7.

### 3. Independent review of the latest head

After every push, the agent driving the PR checks that the latest review names the current head. Codex
reviews a PR when it is opened; for a later head, start a second-lens agent on the diff. Agents do not post
review requests to bots on the PR unless the owner asks for one. Every finding gets a commit that fixes it or a written triage, and an
informational bot notice gets an explicit non-finding note.

### 4. Refresh proof on every head change

`AGENTS.md`: any head change resets review and CI evidence. That holds whoever pushes, the owner
included. After any push to the release branch, the agent driving the PR:

1. Reruns `npm run agent:check` on the new head and replaces the Proof section (new SHA, new date).
2. Waits for CI and Windows Desktop on the new head (step 2).
3. Gets a review of the new head (step 3) and triages new comments.

Proof that names an older SHA is stale and must not be presented as current.

### 5 to 8. Merge, build, QA and release

The owner merges with a merge commit (never squash). Everything after that is in sections 1 to 5 of the
[checklist](RELEASE_CHECKLIST.md). Every launch, install, upgrade and uninstall on the owner's PC follows
[`WINDOWS_DESKTOP.md`, "Protect the owner's state"](WINDOWS_DESKTOP.md#protect-the-owners-state).
