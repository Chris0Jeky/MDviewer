# Chromium-only browser cache scope

The three Linux Chromium-only jobs (CI E2E, Deploy qualification, desktop-reader Chromium)
use one local composite cache action after their locked npm install. The key includes the
installed Playwright-core version, SHA-256 of its pinned browser manifest, OS, architecture
and Ubuntu runner image family. No broad restore key, no browser from a different revision and
no cross-run app artifact is restored. The first run with the new key is cold.

An unknown image, custom browser path, unsupported architecture or non-release package version
leaves the key empty and skips only the cache optimization. Each job always runs its existing
`install-playwright.sh chromium` step, including dependency installation, mirror fallback and
retry policy. Browser-host Chromium+Firefox, Windows Firefox and native Windows builds retain
their separate existing installation/testing lanes. The production credential and exact tested
artifact safeguards are unchanged.

**Observed motivation:** on main `cadc0b11` ([desktop reader](https://github.com/Chris0Jeky/MDviewer/actions/runs/51689262958/job/159783392356)),
the uncached identical Chromium/FFmpeg/headless-shell downloads took 8.25 s.
The [CI E2E job](https://github.com/Chris0Jeky/MDviewer/actions/runs/51689263013/job/159783392167)
looked up, downloaded and unpacked its existing ~308 MiB browser cache in 3.6 s, then ran the
pinned installer, so a warm cache can save the desktop reader about five seconds.
The new cache avoids the desktop reader's repeated cold download once a matching cache exists and
prevents silently reusing binaries across different architectures or Ubuntu image families.
Actual hosted hit rate, transfer time, storage and wall-clock savings remain unverified for the
new key. Compare cold vs warm on same-image successful runs before expanding the cache to
multi-engine or Windows jobs.
