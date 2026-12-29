# Keep the last good preview during pagination? (#242)

**Decision: don't ship a second same-document page tree as a quick fix.** The old preview owns more than its DOM nodes. This opt-in browser probe exercises the real web editor, Paged.js, and the print controller with two synthetic files. Nothing in this directory is imported by the app or added to CI.

## Reproduce

From the repository root with the locked dependencies installed and a local Playwright Chromium available:

```sh
node prototypes/preview-handoff/probe.mjs > preview-handoff.json
```

To use an installed Chromium instead, set `CHROMIUM_BIN` to its executable. The probe starts its own loopback Vite server, blocks nonlocal HTTP(S) browser requests, uses temporary cache/browser contexts and writes only the report to stdout. No documents, services or accounts are required. The recorded run used web source `b8a056b54d342511972b4ea01bd7c50bcdad0190`, Node 24.24.0, Paged.js 0.4.3 and Chromium 151.0.7922.34 on Linux at 1100 × 780. This is not a packaged desktop, mobile or Firefox qualification.

## What it measures

After fully rendering A (one page, two citations to the same note), the probe edits A to **Intermediate**. It holds exactly one Paged.js stylesheet-Blob read, **after** the old pages have been torn down, not while an earlier preparation step is waiting. While held it does one of three things:

1. Edits A again to **Committed** and requests print immediately. Verifies the heading at the native print callback, the note targets after pagination and the number of pages from Chromium’s real PDF compositor.
2. Switches to document B, then releases A’s in-flight layout. Records headings inserted into the live host and checks B is the settled document.
3. Injects a stylesheet read error. Forces the same failure on the print retry and checks the app shows the print error without calling the native print function.

Each case runs once normally and once with a deliberately naive negative control: immediately before editing, clone A’s accepted stack into an inert offscreen sibling. It is **not** a product renderer; it deliberately exposes shared stylesheet and fragment-ID ownership. Node disconnection and inserted headings are DOM evidence, not proof of which frame reached a person's screen.

### Recorded results

| Measurement | Real app | With retained sibling |
|---|---:|---:|
| Live sheets before edit → while held | 1 → 0 | 1 → 0 (one unrelated sibling copy remains) |
| Original Paged.js style nodes still connected, before → while held | 2 → 0 | 2 → 0 |
| Fragment destinations for each of A’s two citations before editing | 1 | 2 after cloning |
| Print requests on immediate edit-and-print | 1, Committed only | 1, Committed only |
| Chromium print pages after final edit | 1 | 1 |
| Native print calls if layout and export retry both fail | 0 | 0 |

Both runs finished at the requested heading after a document switch. A MutationObserver also saw **Intermediate** enter the real output while B was already selected, before **Switched** replaced it. The old sheet was 580 CSS px wide at fit zoom (0.73048). A connected clone outside the canvas is not fit-scaled the same way; its mere presence does not keep a faithful preview. The offscreen clone started at 794 px instead of 580 px and measured 816 px at the gated point. The injected delay is intentional: do not interpret its duration as ordinary reader latency.

The last three samples in `observations.json` are separate: no cloning, Blob stalls, or other changes to the render. Each edits a warm synthetic 24-section document in the real editor. All three renders produced nine pages. The probe observed 11, 10 and 11 frames without visible sheets; the first-to-last spans were 261, 164 and 181 ms respectively. They count animation-frame callbacks that found no page nodes or a hidden output host. The reported span runs from the first such callback to the last; it is not an exact blank-display time, a compositor recording, a cross-machine budget or a speedup.

## Contract for a useful implementation

- **Two owners, not two IDs.** Track an accepted snapshot (document id, input revision, reflow settings and scroll owner) separately from the in-progress measurement tree. Restore a prior surface only for the same document. On switch or close, never relabel or expose the previous document's content as the new one.
- **Single commit point.** After layout and audit, check the current document *and queued revision*, then commit pages, styles, footnote targets, page count and position together. The superseded *recovery* guard in `src/paginate/paginate.ts` already exists; it does not make a successful old layout an atomic visual commit. Don’t key split decisions by block position.
- **Actual layout needs a document.** A `DocumentFragment` alone has no measurable box. An isolated staging frame is one candidate, not a proven design: it must load matching print styles and fonts, keep IDs, hooks and styles scoped to the correct document, render at zoom 1, then hand off under fit zoom without a size jump. Do not drop shared styles out from under the accepted surface or insert duplicate footnote targets into the same document.
- **Fail closed for exports.** A retained same-document preview can be clearly labelled as the last successful render, never the export source for newer text or settings. Error, stale run or close must not print/export retained or partial output. Verify both vector and raster paths against the leased revision.
- **Next acceptance tests.** Repeat these races with the real candidate; invert the same-document visibility assertion to require one complete, correctly styled prior surface until commit. Test close-last-document, live scroll recovery, multi-page footnotes and keyboard focus, failed raster export/cancel, native print isolation, consecutive failures and multiple document switches. Measure overlap memory on long files and reclaim abandoned styles/frames. Do not trade a short blank interval for two unbounded full-document copies.

Refer to `src/app/App.ts` (`runPipeline`, `prepareExport`, `exportPrint`), `src/paginate/paginate.ts` (`teardownPagination`, `layoutCompletely`), `src/paginate/handler.ts` and `src/styles/preview.css`.
