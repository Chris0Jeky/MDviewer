# Opening data with long JSON strings

The JSON reader used to append one UTF-16 code unit at a time. It can copy a run
up to the next quote, backslash or forbidden control in one slice. Line breaks
cannot occur in an ordinary run, so advancing the source column by the slice
length preserves the coordinates, even for surrogate pairs. Empty strings,
escapes and their error locations still take their own paths. No record or
out-of-budget content is skipped. For the 128 long JSONL value strings below the
change replaces 1,048,576 ordinary-character appends with 128 ordinary-run
appends, excluding keys and escapes; that is a count from the fixture, not a
measurement of allocations.

## Paired local measurements

Two runs in separate Chromium 151.0.7922.34 sessions, baseline
`37ad1fe59d93df8f8a60951967411ca20bc5cafe` against the candidate parser.
Milliseconds per call to the **complete `toReadable` conversion**; medians of
seven alternating-order pairs after two warm-up pairs. Each measured sample
calls the entry three times (24 for small records). Fixtures and inputs are
created before timing, results compared outside timing.

| Synthetic input | Run 1: base → candidate (ms) | Run 2: base → candidate (ms) |
| --- | ---: | ---: |
| Notebook, one 1 MiB synthetic image string with a PNG signature | 45.10 → 18.30 | 34.00 → 14.97 |
| JSONL, 128 long strings, 1 MiB in value text; show first two records | 82.10 → 14.83 | 113.70 → 12.93 |
| JSONL, 48 escape-heavy records; show first two | 8.40 → 8.27 | 6.50 → 6.77 |
| JSONL, 96 short records; show first four | 1.02 → 0.83 | 0.48 → 0.56 |

The two long-string workloads improved in both runs. The controls moved both
ways; **no speed-up claimed for short or escape-dense records**. The first
implementation also searched for a delimiter when the current character was
already a backslash; the dense-escape control motivated skipping that search.
Shared-VM timings fluctuate. No acceptance threshold, CI change, or claim
about whole-file-open latency, preview pagination, visual image decoding,
memory, Windows/WebView2 or other engines. Slices can share backing storage
with the original input; retained heap was not measured.

## Reproduce

Use two checkouts and install the dependencies matching their lockfiles. From
the candidate checkout, with Playwright Chromium installed:

```sh
node scripts/bench-readable-json-strings.mjs ../MDviewer-baseline
```

Set `CHROMIUM_EXECUTABLE` to test a particular local Chromium binary. Each
reader entry is bundled from its own checkout and exercised on an isolated
page with networking blocked. No private input files, app storage or hosted
runs are used. The script rejects a fixture that does not hit its intended
path (e.g. omitted notebook image) and compares the **entire Markdown, ordered
line map, problems and truncation flag**, not just lengths. The digest printed
after equality is a summary of that comparison. This is an opt-in developer
experiment, not part of ordinary CI.

For correctness, `tests/json-string-spans.test.ts` exercises keys and values,
astral and lone-surrogate data, escapes and every literal C0 control, EOF,
JSONL line offsets and display-budgeted tail errors. The existing data fixtures
exercise additional formats, duplicate keys and invalid inputs.

Local acceptance: the complete unit suite passed (2,280 tests / 145 files),
TypeScript and changed-source ESLint checks passed, and the production web build
completed. Three production-preview Chromium file-drop tests passed: raw JSON
source plus its paginated view, showing omitted JSONL records and retaining
literal plain text, and loading YAML. The local browser executable override
selected Chromium 151; the lockfile's preferred browser was unavailable on this
machine. No hosted tests or native Windows package were run for this candidate.
