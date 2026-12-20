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
| `qa-account.ps1` | Dot-sourced by every script that launches the app: refuses outside the QA account |
| `test-qa-account.ps1` | Spoof test for the guard (Windows Desktop workflow): a faked `USERPROFILE`, `USERNAME` or `LOCALAPPDATA` must not pass it |

Rules these scripts follow, and any new one must:

- The owner's state follows the one rule in
  [`docs/WINDOWS_DESKTOP.md`, "Protect the owner's state"](../../docs/WINDOWS_DESKTOP.md#protect-the-owners-state).
  Every script here that launches the app dot-sources `qa-account.ps1` and runs only in the
  separate Windows QA account: `%USERPROFILE%\mdviewer-qa-account.txt` must exist and its first
  line must be that account's user name. The profile folder, user name and app-data folder are read
  from the signed-in account, never from environment variables, so a spoofed environment cannot
  pass the guard. Anywhere else it exits 5 (`NOT_QA_ACCOUNT`) without launching anything. **Agents never create, copy or edit that file**; only the owner does, in the
  QA account (AI-14). None of these scripts moves, copies or deletes the owner's app data.
- Each check script exits 1 (`CHECK_FAILED`, naming what failed) when an expectation is false or
  the file changed; a printed `False` alone never counts as a pass.
- `run-all.ps1` exit codes: 0 every check passed and QA state was cleared; 1 the run itself failed;
  3 an `mdviewer` is running; 4 an older version of this script left the owner's state in the temp
  folder (`OUTSTANDING_BACKUP`: reported for the owner, never touched; an empty leftover folder is
  removed); 5 not the QA account; 6 QA state could not be cleared, or the app stayed open; 7 a
  check failed or skipped (`CHECKS_FAILED` names them). In the QA account it clears
  `library.json`, `index.db`, `index.db-wal` and `index.db-shm` (QA state) before and after the
  checks.
- Launching many files in a row piles up restored tabs; use one launch per check and clear the QA
  state between launches when adding checks.
- UI Automation timing is not a paint measurement: Chromium builds its accessibility tree only
  after the first query. Measure start-up inside the app, not with these scripts.

Never read, copy or screenshot the owner's documents. Fixtures in `native-check/` are invented.
