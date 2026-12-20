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

Rules these scripts follow, and any new one must:

- The owner's state follows the one rule in
  [`docs/WINDOWS_DESKTOP.md`, "Protect the owner's state"](../../docs/WINDOWS_DESKTOP.md#protect-the-owners-state).
  `run-all.ps1` applies it: it runs only in the separate Windows QA account, marked by
  `%USERPROFILE%\mdviewer-qa-account.txt`, and anywhere else exits 5 (`NOT_QA_ACCOUNT`) without
  launching or changing anything. It never moves the owner's app data. It stops if an `mdviewer`
  process is running (exit 3). In the QA account it clears `library.json`, `index.db`,
  `index.db-wal` and `index.db-shm` (QA state) before and after the checks; a clear that fails, or
  an app still running at the end, exits 6. A backup left in the temp folder by an older version of
  the script, which moved the owner's files aside, is reported with `OUTSTANDING_BACKUP` (exit 4)
  and never touched; an empty one is removed.
- Launching many files in a row piles up restored tabs; use one launch per check and restore the
  library between launches when adding checks.
- UI Automation timing is not a paint measurement: Chromium builds its accessibility tree only
  after the first query. Measure start-up inside the app, not with these scripts.

Never read, copy or screenshot the owner's documents. Fixtures in `native-check/` are invented.
