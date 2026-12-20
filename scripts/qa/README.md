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
  `run-all.ps1` applies it: it stops if an `mdviewer` process is running (it is the owner's),
  moves `library.json`, `index.db`, `index.db-wal` and `index.db-shm` from
  `%LOCALAPPDATA%\dev.chris0jeky.mdviewer\` aside before the first launch, and after the app
  has closed puts those exact bytes back and compares their SHA-256 hashes. A file the run
  created is removed. If an earlier run left its backup behind (the app was still open), the
  next run refuses with `OUTSTANDING_BACKUP` until it is restored by hand; it never overwrites
  the backup with QA-generated state.
- Launching many files in a row piles up restored tabs; use one launch per check and restore the
  library between launches when adding checks.
- UI Automation timing is not a paint measurement: Chromium builds its accessibility tree only
  after the first query. Measure start-up inside the app, not with these scripts.

Never read, copy or screenshot the owner's documents. Fixtures in `native-check/` are invented.
