# Source editor Find: native selection work at the match cap

The candidate changes how the source editor looks up matches, not which matches it finds.
The same sorted, non-overlapping UTF-16 ranges still drive the match cue, status,
keyboard navigation and Replace. A partial selection must never enable Replace.

## Baseline and checks

- Base: `6895724417e84e12532edba1765246f5eba58e37`.
- Candidate source: `1ed078f83a1a1a6b9427940aa3525f28fe056f1e`. No dependency or workflow changes.
- On the base, refreshing the selected last of 10,000 matches invoked the textarea's
  native `selectionStart` getter 30,000 times. The candidate reads each endpoint once
  and reuses the match index for all three controls. On an off-match caret near the end,
  moving forward probed the range table 20,000 times and backward 10,002 times on
  base. Both took 13 probes on the candidate; the regression limit is 16.
- A linear oracle checks both directions at every ordered pair of endpoints across
  adjacent matches, gaps and supplementary Unicode characters. Navigation wraps as
  before. The browser test exercises the actual native textarea and production editor,
  including cue position, focus, editing and undo.

## Chromium measurements

Both local builds opened a synthetic Markdown file through the real file input. A
100-event refresh burst or a 30-click alternating Previous/Next burst measured
synchronous work per dispatch, including browser layout when the cue reads geometry.
Each independent invocation discarded one warm-up pair and recorded seven measured
pairs in alternating order. All statuses and selection offsets were checked per batch.
Rows show median milliseconds per action, before → after, on Chromium 151.0.7922.34.
[Every pair](editor-find-navigation-samples.json) is included.

| Results | Interaction | Run 1 | Run 2 | Run 3 |
|---:|---|---:|---:|---:|
| 10 | off-match-refresh | 0.013 → 0.007 | 0.009 → 0.007 | 0.011 → 0.013 |
| 10 | last-match-refresh | 0.237 → 0.345 | 0.231 → 0.250 | 0.331 → 0.401 |
| 10 | navigation | 0.443 → 0.580 | 0.443 → 0.460 | 0.750 → 0.400 |
| 10000 | off-match-refresh | 0.891 → 0.013 | 0.785 → 0.010 | 0.884 → 0.014 |
| 10000 | last-match-refresh | 1.289 → 0.293 | 0.904 → 0.163 | 1.280 → 0.195 |
| 10000 | navigation | 1.593 → 0.477 | 1.383 → 0.477 | 1.490 → 0.617 |

At the cap, the frequent selection and navigation paths benefit. The 10-result
control has small, mixed results: do not extrapolate this to faster Find on small
documents. The fixture is an HTML comment, keeping preview rendering out of the
measurement. This does not measure time to first Find, OS input-to-paint latency,
Windows WebView, Firefox or hosted CI.

### Reproduce

Use separate clean checkouts of the base and code revisions above. In each, run
`npm ci` and `npm run build`. From the candidate checkout:

```sh
node scripts/bench/editor-find-navigation.mjs /path/to/base/dist ./dist
```

By default the script uses the Chromium installed for Playwright. Set
`CHROMIUM_PATH` to an installed Chromium executable if needed. Both servers bind to
fresh loopback ports; nothing needs to be deployed. To run the assertions alone:

```sh
npx vitest run tests/editor-search-model.test.ts tests/editor-search.test.ts
E2E_TARGET=preview npm run test:e2e -- tests/e2e/editor-search.spec.ts tests/e2e/editor-search-cue.spec.ts --project=chromium
```

Verification: both focused regression tests failed first on the base; all 30
focused tests passed after the change. Lint, typechecking and both production
builds passed. Eight production Chromium search/cue E2Es passed, including
keyboard navigation, focus, undo, narrow viewports and cue geometry.
The full Vitest suite passed (2,282 tests in 144 files). All four static-server
tests and the observatory artifact check also passed. No hosted workflow was
dispatched; no Windows build or packaged-app acceptance is implied.
