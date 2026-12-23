# Local Windows native QA checks

UI Automation checks for a locally built `mdviewer.exe` on invented files only. They are a
sanitized repository copy of the maintainer's local scripts; machine-specific build paths and
other tools stayed outside the repository.

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/qa/run-all.ps1 -Exe <portable\mdviewer.exe>
```

| Script | Checks |
| --- | --- |
| `run-all.ps1` | Everything below, on copies of `native-check/` in the system temp directory |
| `writeback-check.ps1` | Toggle the first checkbox: one character changes; Undo restores the bytes |
| `edit-check.ps1` | Edit opens an editor holding the source; the file is unchanged |
| `data-check.ps1` | Open one data file: expected texts visible, problems line, file unchanged |
| `qa-account.ps1` | Dot-sourced first by every script that launches the app: refuses outside the QA account; holds the junction check and the close helper |
| `sandbox/` | Upgrade, associations, keyboard, accessible names, uninstall and clean install, in Windows Sandbox only ([README](sandbox/README.md)) |
| `test-qa-account.ps1` | Guard test (Windows Desktop workflow): a faked `USERPROFILE`, `USERNAME` or `LOCALAPPDATA` must not pass it, every launching script exits 5 on an account without the marker, and the junction check finds a junction on a path |

Rules these scripts follow, and any new one must (`sandbox/` runs in Windows Sandbox instead of the QA
account: both its files refuse every account but the Sandbox's own, `WDAGUtilityAccount`):

- The owner's state follows the one rule in
  [`docs/WINDOWS_DESKTOP.md`, "Protect the owner's state"](../../docs/WINDOWS_DESKTOP.md#protect-the-owners-state).
  Every script here that launches the app dot-sources `qa-account.ps1` and runs only in the
  separate Windows QA account: `%USERPROFILE%\mdviewer-qa-account.txt` must exist and its first
  line must be that account's user name. The profile folder, user name and app-data folder are read
  from the signed-in account, never from environment variables, so a spoofed environment cannot
  pass the guard. Anywhere else it exits 5 (`NOT_QA_ACCOUNT`) without launching anything. **Agents never create, copy or edit that file**; only the owner does, in the
  QA account (AI-14). None of these scripts moves, copies or deletes the owner's app data.
- Every script that launches the app or deletes anything (`run-all.ps1` and the three check
  scripts; not `test-qa-account.ps1`, which tests the guard on an account without the marker) sets
  `$ErrorActionPreference = 'Stop'` and runs the account guard as its first statement. A guard that cannot load or run refuses too (exit 5), so nothing launches, is read or
  is deleted; `run-all.ps1` checks the account before it even looks for leftover backups.
- Each check script exits 1 (`CHECK_FAILED`, naming what failed) when an expectation is false, the
  file changed, an error stopped it, or the window stayed open after the check (it is then
  stopped); a printed `False` alone never counts as a pass. A check that passes exits 0.
- Before any delete, `run-all.ps1` refuses a path that is, or sits under, a junction or symbolic
  link (`Get-QaReparsePoint`): a junction from a QA folder to the owner's would make the delete
  follow it. Deletes name their paths literally, and the temp work folder is removed with
  `[IO.Directory]::Delete`, which never follows a link inside it. Every fixture is checked
  (`Get-StagingProblem`) before it is copied, and the copies once more before any is opened: a link
  or folder among them, or a work folder behind a link, exits 6 (`REPARSE_POINT`). Found before
  any fixture opens: exit 6, nothing opened. Found only at cleanup: exit 6, the work folder is not
  deleted.
- Extra arguments to `run-all.ps1` name more fixtures to open: plain file names of ordinary files
  inside `native-check/` only, never paths, junctions or links. Anything else fails that check.
- `run-all.ps1` exit codes: 0 every check passed and QA state was cleared; 1 the run itself failed
  (an error escaped, or the temp work folder could not be removed: `WORK_FOLDER_NOT_REMOVED`);
  3 an `mdviewer` is running; 4 an older version of this script left the owner's state in the temp
  folder (`OUTSTANDING_BACKUP`: reported for the owner, never touched; an empty leftover folder is
  removed); 5 not the QA account; 6 QA state could not be cleared, the app stayed open, or a folder
  to clean is behind a junction or link (`REPARSE_POINT`); 7 a check failed or skipped
  (`CHECKS_FAILED` names them). In the QA account it clears `library.json`, `index.db`,
  `index.db-wal` and `index.db-shm` (QA state) before and after the checks.
- Launching many files in a row piles up restored tabs; use one launch per check and clear the QA
  state between launches when adding checks.
- UI Automation timing is not a paint measurement: Chromium builds its accessibility tree only
  after the first query. Measure start-up inside the app, not with these scripts.

Never read, copy or screenshot the owner's documents. Fixtures in `native-check/` are invented.
