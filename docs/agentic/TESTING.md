# Local Playwright runs

MDviewer lanes often run Playwright in several worktrees at once. A full suite spawns many
headless browser processes, and parallel worktrees can exhaust host RAM (#362).

## Testing the local production server

Playwright preview is not the server used by `npm start`. After `npm run build`, run
`node --test scripts/serve.test.mjs scripts/serve-dist.test.mjs` for its HTTP contract
and a real GET/HEAD of the built PDFium engine. The test compiles the served WebAssembly
response; it does not time PDF rendering or replace the browser/Windows PDF tests. The
existing Node 24 verification job runs these checks against the build it already produced.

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

## Unit-test environments

Vitest retains per-file isolation, its existing process pool and jsdom by default. A
file that exercises only a parser, data model, strings, scheduling, filesystem checks or
Node-side tooling may use `// @vitest-environment node` to avoid constructing a browser
environment. Keep jsdom in tests of sanitization, HTML/DOM parsing, browser integration,
rendering or UI. Do not disable isolation or replace real DOM checks with mocks for speed.

**2026-12-25 local experiment** (unchanged main `cadc0b11`, Node 24.24.0, the locked
Vitest 5.1.2, Linux VM, four workers): retested the same 26 files (745 tests) before and
after annotating 22 of them. Four files retain jsdom after checks exposed their actual
DOMPurify/DOMParser dependency. Two unmodified runs took 14.67 and 24.63 s elapsed
(52.15 and 62.09 aggregate user+system CPU seconds); three annotated runs took
7.92, 8.48 and 10.26 s (21.60, 23.82 and 27.23 CPU seconds). Concurrency on the VM
varied. All 144 files and 2,259 tests passed; whole-suite elapsed time was noisy
(90.02 s before, 100.40 s after), while recorded total CPU went from 371.02 to
321.66 s. These are development-machine measurements, not hosted-CI billing savings.
A full `vmThreads` experiment was rejected because it changed the result of tests in
several renderer, WASM and other suites. The process pool and isolation are unchanged.

The raster-copy-size regression uses the real html2canvas cloner on every page, including
both 2-page and 30-page documents with 20 paragraphs per sheet. It reads the mounted
copy before preparation, calls the app's clone callback on that same sheet, and stops
before painting (jsdom has no canvas layout). Do not add a second simulated iframe or
reparse serialized snapshots to count nodes. Across those 32 captures the old fixture
constructed 64 iframes and reparsed 32 snapshots; the in-place fixture constructed
32 iframes and reparsed none (Node 24.24, jsdom 31.3). This measures the test harness,
not PDF export speed. Actual painted page equivalence is covered
by `tests/e2e/raster-cost.spec.ts` in Chromium.
