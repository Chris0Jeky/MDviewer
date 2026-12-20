# Backlog

Feature ideas and improvements kept for later. Each entry came from an agent-filed `noticed` issue
that the 2026-12-18 estate sweep closed (owner decision round 11); the closed issue keeps the full detail.

## From the 2026-12-18 issue sweep

- [ ] Native window: theme background colour before the webview, and closable during a slow start (#302, filed 2026-11-12).
  The background half is done: [#304](https://github.com/Chris0Jeky/MDviewer/pull/304) paints the native window in
  the Windows theme's reader colour before the webview loads. The close half was never reproduced (every close
  in [#297](https://github.com/Chris0Jeky/MDviewer/pull/297) took under 100 ms) and is now a measurement first:
  the "Close during a slow start" charter in `docs/qa/ACCEPTANCE.md`. A fix is built only if that run reproduces
  a slow close. A native watchdog that closes without the page is ruled out: it would bypass the unsaved-work
  check and session save that run first at start-up (#305).
