# MDviewer performance budget

Large-document behavior is profiled, not guessed. The ladder below is produced by
`tests/e2e/large-doc-perf.spec.ts` (opt-in: `MDVIEWER_PERF=1`), which loads
deterministic stress documents from `tests/perf/generateLargeDoc.ts` through the
real file-input path and times load to paginated.

This budget covers the web/editing workspace's render and pagination pipeline.
The ladder table is a historical reference, not a measurement of main `203c0979` or the
native Windows process tree. [#202](https://github.com/Chris0Jeky/MDviewer/issues/202)
tracks a current production baseline, durable measurements and improvements to
measured main-thread stalls. Representative native startup, WebView2 memory and
desktop efficiency targets remain in [#169](https://github.com/Chris0Jeky/MDviewer/issues/169).

## Source-editor find navigation

Find results are sorted, non-overlapping UTF-16 spans. Forward navigation locates
the first start at or after the selection end; backward navigation locates the
last end at or before the selection start. Both wrap. Exact selection and the
active result cue use the same ordered ranges. Finding or replacing text and
the 10,000-result safety limit are unchanged.

Local Node 24.24.0 comparison with `622ffee8`: 4,096 navigation calls per sample,
alternating reference/candidate order, three warmups and median of nine samples.
Indices visited were `(i * 7919) % count`, alternating direction; every third
selection covered a match and the others were carets. All 12,288 selected indices
matched the reference. Timings exclude searching, rendering, and keyboard dispatch.

| Results | Linear lookup | Ordered lookup |
| ---: | ---: | ---: |
| 32 | 1.52 ms | 1.00 ms |
| 1,000 | 8.27 ms | 0.80 ms |
| 10,000 | 64.61 ms | 1.84 ms |

For readable-data conversion before pagination, see the separate
[JSON string benchmark and reproduction guide](qa/evidence/2026-12-26/readable-json-strings.md).
It measures synthetic JSONL and notebook conversion, not file-open-to-paginated time.

## Reference measurement (2026-09-26)

Reference machine: 13th Gen Intel i5-13600K, 32 GB RAM, Windows, headless
Chromium (Playwright 1.63). Production bundle (`E2E_TARGET=preview`) built from
the ladder at `f63cb40`. The measurements below apply to that revision and machine;
later pipeline, dependency and authoring changes require a new run before making
current performance claims. Times are wall clock from document load to pagination
settled.

| Input | Pages | Wall time | Longtasks (blocking) | JS heap | DOM nodes |
| --- | --- | --- | --- | --- | --- |
| 101 kB | 67 | 2.3 s | 3 (0.5 s) | 7.3 → 27.6 MB | 20,301 |
| 251 kB | 169 | 10.8 s | 84 (7.3 s) | 7.3 → 29.8 MB | 39,279 |
| 501 kB | 338 | 25.1 s | 193 (16.8 s) | 7.3 → 32.0 MB | 78,243 |
| 1.0 MB | 673 | 68.5 s | 505 (59.0 s) | 7.3 → 36.5 MB | 155,833 |
| 1.8 MB | 1206 | 224.5 s | 1061 (209.8 s) | 7.3 → 36.8 MB | 279,525 |

Heap is read with `--enable-precise-memory-info` (the ladder's own
`perf-chromium` project) after a CDP garbage collection, so the delta is
retained memory, not live garbage. Repeat runs vary with machine load: the
250 kB rung measured 6–11 s wall (1–8 s blocking) and the 500 kB rung 18–26 s
across runs, so treat every figure above as approximate and read the
budgets below as wide bands, not thresholds. Budgets are defined on the
production bundle; dev-target numbers are comparison only.

Dev-server comparison on the same machine and commit (unminified, HMR):

| Input | Pages | Wall time | Longtasks (blocking) | JS heap | DOM nodes |
| --- | --- | --- | --- | --- | --- |
| 101 kB | 67 | 2.3 s | 3 (0.4 s) | 24.6 → 65.0 MB | 20,270 |
| 251 kB | 169 | 6.6 s | 9 (1.4 s) | 24.6 → 66.6 MB | 39,248 |
| 501 kB | 338 | 18.5 s | 142 (10.9 s) | 24.6 → 67.5 MB | 78,212 |
| 1.0 MB | 673 | 63.5 s | 476 (53.4 s) | 24.6 → 70.4 MB | 155,802 |
| 1.8 MB | 1206 | 235.1 s | 1052 (220.1 s) | 24.6 → 75.2 MB | 279,494 |

Cost per page grows with document length (roughly 34 ms/page at 67 pages to
186 ms/page at 1206 pages on the production bundle): pagination is
superlinear, so budgets are set per size band, not per page. Main-thread
blocking grows faster still — at the top rung 210 s of 224 s wall time is
longtask blocking, i.e. the page is effectively frozen, which is why the
confirm gate below exists. Retained JS heap grows with input (+20 to
+30 MB over a 7.3 MB baseline); DOM nodes scale linearly (~230–300/page).
The dev target shows the same scaling curve (per-rung wall within ~40%,
dominated by run-to-run load variance rather than the target) — layout
dominates, not module loading — so the ladder is valid on either target.

## Long tables (2027-01-02)

Machine: a 4-vCPU Linux container, headless Chromium (Playwright), production bundle. Main is `f3c56924`. Load is
time from opening the file to pagination settled, one run each. "Rows" are tables of three short columns.

| Input | Pages | Main | After |
| --- | --- | --- | --- |
| 1,500 rows | 56 | 35.2 s | 2.8 s |
| 3,000 rows | 112 | not measured | 5.9 s |
| 6,000 rows | 223 | not measured | 15.1 s |
| ladder, 101 kB | 67 | 4.9 s | 3.6 s |
| ladder, 251 kB | 168 | 19.4 s | 8.2 s |
| ladder, 501 kB | 335 | 65.7 s | 19.8 s |
| ladder, 1.0 MB | 665 | not measured | 64.7 s |

The smaller type of wide tables was `table:has(> thead > tr > :nth-child(7)) :is(th, td)` in `print.css`. For every
cell Chromium looked at the table's rows again, and Paged.js forces about 27 style and layout passes a page: 2.4 of
the 2.5 seconds that measuring a table of 3,000 rows took once. The columns are now counted once, before layout
(`markWideTables`, `src/render/headerCells.ts`), and pages, cell sizes and type are the same to a tenth of a pixel. Firefox was not affected
(800 rows: 3 s before and after).

The desktop reader had the same kind of rule for tables of six or more columns. It now marks the table's box
(`wrapTables`), and opens 3,000 rows in 0.9 s instead of 19.8 s with six columns, and in 0.7 s instead of 3.7 s with three.

## Authoring hotspots (2026-12-20)

Machine: a 4-vCPU, 15 GB Linux container, headless Chromium (Playwright), production
bundle (`E2E_TARGET=preview`). Main is `4064e93`; "after" adds the source ref index
(#202). Each run loads a `generateLargeDoc` fixture, types 30 characters at the end of
the source 80 ms apart, then waits for the debounced re-render. Load is time to
pagination settled; re-render is last key to settled, which repaginates the whole
document. Each cell gives two runs, main and after alternating; single runs vary by
about ±15%.

| Input | Pages | Load, main → after | Re-render, main → after | Typing p95, main → after |
| --- | --- | --- | --- | --- |
| 501 kB | 335 | 19.3, 18.7 → 14.6, 18.2 s | 21.5, 18.2 → 16.7, 17.2 s | 44, 35 → 35, 41 ms |
| 1.0 MB | 665 | 54.7, 56.0 → 44.5, 48.2 s | 60.6, 63.2 → 52.7, 48.3 s | 83, 104 → 95, 86 ms |

One 251 kB pair measured 9.5 → 7.6 s load and 9.2 → 7.0 s re-render. The gain
grows with size because the cost it removes grows with pages × document size:
Paged.js's `findRef` reads `indexOfRefs` before falling back to
`querySelector("[data-ref='…']")`, but indexed only the rendered pages, so every
break token and end-token lookup scanned the whole source. `indexSourceRefs`
(handler `afterParsed`) fills the source's map with exactly the element that query
returns; the paged output is identical (normalized page HTML and heights at 101 kB,
251 kB and the no-cutoff fixture). In a 501 kB re-render profile `querySelector`
self time fell from 911 ms to 193 ms. Typing latency is unaffected.

The earlier step, #436 (`f7c859c` → `4064e93`), removed the TOC `target-counter`
rule: Paged.js's `TargetCounters` handler had re-queried every TOC link and re-read
styles on every page after each page, about 22% of a 501 kB re-render, while the
visible number was always document.css's `attr(data-page)`. That took 1 MB from
97.5 to 49.6 s load and 88.2 to 59.5 s re-render on the same container.

What remains is Paged.js layout itself (`getBoundingClientRect` in page creation
and overflow checks, about 38% of a 501 kB re-render) and the whole-document
repagination after every pause in typing.

## Typing beside the live reader (2026-12-22)

The Edit surface redraws the reader when typing pauses, and every redraw goes through the whole document. At a fixed
120 ms pause a large document was redrawn after almost every key of steady typing. Now the pause grows to what the
last redraw took, at most 2 s (`liveDelay`, #202). Main is `58d1fde`, "after" is `0d661e8`: GitHub-hosted Linux
runner, headless Chromium, production bundle without minification, a `generateLargeDoc` fixture, two alternating runs
per side.

60 keys, 200 ms apart (12 s if nothing blocks):

| Input | Time to type them, main → after | Key to next frame p95 | Long tasks | Redraws | Last key to redrawn reader |
| --- | --- | --- | --- | --- | --- |
| 300 kB | 41.8, 42.7 → 12.8, 13.0 s | 112, 110 → 41, 39 ms | 34.5, 35.5 → 0.6, 0.7 s | 61, 61 → 1, 1 | 0.7, 0.6 → 1.1, 1.3 s |
| 1.0 MB | 155.1, 153.3 → 14.8, 14.5 s | 475, 391 → 136, 131 ms | 150.8, 149.2 → 8.0, 7.6 s | 59, 60 → 1, 1 | 2.4, 2.6 → 4.5, 4.6 s |

The price is in the last two columns: the reader beside a large document follows later, and not at all while typing
goes on without a pause. In bursts of 20 keys 80 ms apart with 1.5 s between them, 300 kB behaves as before (7
redraws) and 1 MB is redrawn 2 times instead of 7. A redraw itself costs the same: about 0.4 s at 300 kB and 1.6 s at
1 MB, mostly `insertBefore`, Markdown rendering and DOMPurify.

## Stable block IDs before pagination

Document-order stamping retains only outermost keep-whole blocks. Descendants of
one such block are contiguous, so the next candidate need only be checked against
the last retained block; a subtree whose root is already protected stamps nothing.
A mark is still an identity for geometry checks, not a pagination instruction.

Local Linux Chrome 151.0.7922.34, compared to `622ffee8`. Each synthetic group
contains a short pre and a table with a single nested image; both sit inside the
stated number of neutral wrappers. Per sample, clone the unmarked document,
time only stamping, then verify its full marked DOM against the control.
Two warmups and nine paired samples, alternating execution order; medians below.
Exact output in all 88 executions. These are not whole-document pagination times.

| Groups × wrapper depth | Stable IDs | Control | Candidate |
| ---: | ---: | ---: | ---: |
| 1 × 0 | 2 | below clock resolution | below clock resolution |
| 500 × 0 | 1,000 | 22.3 ms | 13.3 ms |
| 500 × 12 | 1,000 | 45.9 ms | 24.4 ms |
| 1,500 × 6 | 3,000 | 45.7 ms | 30.5 ms |

## Page-chip lookup while scrolling (2026-12-26)

On a long PDF preview the chip used to collect every descendant sheet and measure sheets in
order up to the reader's position, every scroll frame. The preview is a single vertical
stack. Look up the first painted sheet whose bottom is more than 8 px below the viewport
top using its ordered children. Read geometry at the current zoom; do not keep rectangles
or old sheet references between calls. The first page still needs one sheet measurement.

Local Chromium 151.0.7922.34, Vite dev server, Paged.js 0.4.3, 200 generated Markdown
sections paginated into 31 real sheets. Numbers are **sheet rectangle reads per chip
update**, not elapsed time, frame rate, number of browser layouts, or pagination speed.

| Visible page | Main `37ad1fe`, 100% | Candidate, 100% | Candidate, 50% |
| --- | ---: | ---: | ---: |
| 1 | 1 | 1 | 1 |
| 4 / 5 (opposite sides of the 8 px boundary) | 4 / 5 | 7 / 7 | 7 / 7 |
| 18 | 18 | 7 | 7 |
| 31 | 31 | 6 | 6 |

The tradeoff is a few more reads on some early pages; deep reads are bounded by
`ceil(log2(sheetCount)) + 2`. The test verifies each displayed number against a separate
linear oracle on the painted page bottoms. It runs on synthetic input via the app's file
picker and instruments the actual scroll listener. It does not qualify the native package,
change exported sheets, or claim a wall-clock improvement.

Reproduce after `npm ci` and `npx playwright install chromium`: run
`npm run test:e2e -- --project=chromium canvas-scroll-cost.spec.ts`. Set
`MDVIEWER_SCROLL_RECEIPT=1` to print counts. On the base revision, copying just the test
back reproduces the failing deep-page budget.

### Painting the chip only when its values change

The page lookup and the DOM update are separate costs. In the same local Chromium version,
12 real scroll events of 2 px on page 1 of a 10-sheet fixture produced **12 label replacements
and 12 writes to `data-page`** on `1622131`, despite the chip continuing to say “Page 1 / 10”.
With the page number and total guarded independently, the same 12 events produced **zero
of either mutation**. Crossing onto page 2 still produced one of each; replacing the
document at page 1 still updated the total to 1. This counts DOM changes observed on the
chip, not browser paints or milliseconds. The live region is separate and unchanged.

Reproduce with `npm run test:e2e -- --project=chromium canvas-chip-mutations.spec.ts`
(`MDVIEWER_SCROLL_RECEIPT=1` prints the observer counts).

## The budget

- **Up to 250 kB (~170 pages):** seconds-scale on the reference machine
  (2–11 s wall depending on load). No warning; this is the comfortable band.
- **Above 250 kB:** confirm-to-proceed (`SIZE_SOFT_BYTES`) on every ingestion
  path — file picker/drop, window paste, and editor paste and text drop. The
  dialog is the honest UX for waits of tens of seconds to minutes
  (500 kB → ~18–25 s, 1 MB → ~62–69 s, 1.8 MB → ~3–4 min) during which the
  page is mostly frozen. An editor paste or text drop is confirmed when it
  crosses the gate or is itself over 250 kB; once the user has accepted a
  large document, smaller pastes and drops into it insert natively.
  Gradual in-editor growth past the gate (typing, not
  pasting or dropping) is accepted without a dialog: each debounced render
  grows incrementally, and gating keystrokes would need an async confirm
  plus a textarea revert that discards the native undo history.
- **Above 25 MB:** refused outright (`SIZE_HARD_BYTES`) on every ingestion
  path: pagination would be unusable.
- **Responsiveness:** no unguarded input may block the main thread more than
  ~10 s on the quiet reference machine. The worst unguarded rung (250 kB)
  blocks ~1–2 s quiet, up to ~8 s observed under load; everything above the
  gate carries the confirm dialog. If a future quiet ladder shows the 250 kB
  rung approaching 10 s of blocking, lower the gate — do not widen this
  budget.
- **Memory:** retained JS heap growth must stay under 50 MB at every rung on
  the bundle target (reference: +20 to +30 MB over a 7.3 MB baseline).
  DOM nodes must scale linearly with pages (~230–300/page on the reference
  mix); superlinear node growth is a leak-shaped regression.
- **CI:** the ladder is skipped by default (`MDVIEWER_PERF` unset) and asserts
  completion only, never a duration — wall times are machine-dependent. Any
  change that makes a ladder rung fail to complete, show the fatal card, or
  misplace the confirm dialog is a regression.

## Re-running

```powershell
$env:MDVIEWER_PERF = '1'
npx playwright test tests/e2e/large-doc-perf.spec.ts          # dev target
$env:E2E_TARGET = 'preview'; npm run build                    # then again
npx playwright test tests/e2e/large-doc-perf.spec.ts          # on the bundle
```

When re-measuring on new hardware or after pipeline changes, replace the
reference table above (keeping the date, machine, and commit) rather than
appending: one current table, history in git.

The follow-up in [#202](https://github.com/Chris0Jeky/MDviewer/issues/202) also covers
repeat edits, settings reflow and release/reopen cycles, with repeat counts and
retained heap/DOM measurements. Keep these workspace measurements separate from
the native acceptance scenarios in #169. Ordinary green CI, which skips this
ladder, does not refresh the reference or establish that a performance budget was
met.

### Tier-3 nested listing probes (#202)

Pre-pagination now measures up to 32 independent listings per hidden host, but
finishes each ancestor's zoom before measuring a nested listing. On Linux Chrome
151.0.7922.34 against `622ffee8`, these are shrink-phase medians, **not**
end-to-end or native Windows timings. The paired synthetic document used one
atomic blockquote per listing (a heading every fifth, a wrapping code figure
every sixth), a 640 × 1000 printable area, and listing heights cycling through
32, 914, 957, 982, 1030, 1080, 1110, and 1250 CSS pixels. Both implementations
ran in alternating order, two warmups then eight measured samples each. Source
attributes, zooms, and split markers matched after every run.

| Quotes | Before → after host attachments | Before → after ms | Shrunk blocks |
| ---: | ---: | ---: | ---: |
| 1 | 2 → 2 | 0.20 → 0.20 | 0 |
| 32 | 38 → 7 | 3.25 → 1.90 | 12 |
| 129 | 151 → 23 | 16.00 → 8.60 | 48 |
| 256 | 299 → 44 | 29.35 → 16.50 | 96 |

In the whole app the gain is small. On Linux Chromium 161, 150 quoted listings on 64 pages took
67 ms before and 46 ms after in the shrink phase, of about 2.5 to 3 s of pagination.

Each probe is laid out in a formatting context of its own, so a floated block cannot narrow the
probe after it. The regression tests cover the host-count bound, the ancestor zoom dependency and,
in `nocutoff.spec.ts`, a listing quoted after a floated table.
