# Local Playwright runs

MDviewer lanes often run Playwright in several worktrees at once. A full suite spawns many
headless browser processes, and parallel worktrees can exhaust host RAM (#362).

## Shared host lock

The Playwright npm scripts (`npm run test:e2e`, `test:authoring`, `desktop:test`, `webhost:test`,
`embed:test`) run through `scripts/e2e-lock.mjs`:

- The lock is an atomic directory in the OS temp directory shared by all worktrees of the user
  (`mdviewer-e2e-<user>.lock`). One local Playwright run executes at a time; another waits and
  prints the owner's pid, start time and worktree.
- Hosted CI is unaffected: when `CI` is set the lock is skipped.
- A lock whose owner pid is gone, or that is older than 40 minutes
  (`E2E_LOCK_STALE_MINUTES`), is reclaimed automatically.
- `MDV_E2E_NO_LOCK=1` bypasses the lock for a one-off local run; prefer the npm scripts over
  calling `npx playwright test` directly so every delegate gets the lock without a brief.

## Worker cap

Playwright configs use 2 workers locally (`PLAYWRIGHT_WORKERS` overrides it for a single run) and
2 on CI. The authoring config stays at 2. This bounds browser memory while keeping retries and
specs useful; it is not a substitute for the shared lock across worktrees.

## Ports

Each suite has its own port (`E2E_PORT`, `DESKTOP_E2E_PORT`, `WEBHOST_E2E_PORT`). Pass a free
port when another checkout or preview server already owns the default one.
