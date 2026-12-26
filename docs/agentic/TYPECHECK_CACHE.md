# Local TypeScript incremental check

The complete strict TypeScript project keeps its normal `tsc --noEmit` command in
`typecheck` and every build. TypeScript can now reuse the compiler's own incremental
metadata in `.mdviewer-typecheck.tsbuildinfo`; no generated JavaScript is reused and no
check is skipped by the CI workflow. The file is covered by the existing
`*.tsbuildinfo` ignore rule, local to this checkout (not a shared node_modules
directory), not included in an artifact, and not restored by a cross-run CI cache.
A fresh hosted job still performs its cold check; a later build in the same job
rechecks using the compiler's inputs, versions and diagnostics. Delete the ignored
metadata or use `npm run typecheck -- --incremental false` to run a cold check.

## Evidence (2026-12-25)

At main `cadc0b11` (Node 24.24.0, TypeScript 6.0.3, Linux VM), alternated the
same TypeScript project with `--incremental false` and the default (already-warm)
metadata. External load on the VM varies; these are local measurements of the
compiler and its children, not hosted time or billing.

| Run | Cache | Wall (s) | CPU (s) |
|---|---|---:|---:|
| A1 | Off | 12.380 | 21.743 |
| B1 | Warm | 4.511 | 8.190 |
| B2 | Warm | 3.349 | 6.094 |
| A2 | Off | 14.428 | 23.039 |
| B3 | Warm | 4.886 | 6.212 |

The warm runs use about 6–8 CPU seconds instead of 22–23. A separate cold incremental
check took 15.829 s under variable load, so don't claim cold-speed savings.
The metadata occupies approximately 252 KiB for this checkout. Observed duplicate
checks on main cover both verification matrix jobs, Firefox authoring, web-host
and embed bundles, deployment verification/build and the native Tauri preparation/
beforeBuild commands; no job or build step was removed.

Invalidation proof in a disposable checkout:
- Warm clean cache; add a new typed assignment with a number where a string is
  required: TS2322. Check again without touching it: TS2322 again, nonzero exit.
  Correct it and check: success. Remove the file: success.
- Warm a two-file importer/exporter graph, change only the exported type from string
  to number: TS2322 in the **unchanged importer**, including on a repeat check.
  Restore the dependency: success.
- Keep a file with an unused local unchanged, temporarily relax `noUnusedLocals`:
  success. Restore the real option: TS6133. Remove both fixtures: success.
- A production build run while an invalid canary was present refused to continue
  at `tsc --noEmit`; the clean follow-up builds succeeded.

The compiler can report exit 2 on a newly detected error and exit 1 when a cached
diagnostic is still present; both are failures and both stop the build. Never infer
success from the existence of a build-info file. This does not replace hosted exact-head
CI, browser tests or native Windows gates.
