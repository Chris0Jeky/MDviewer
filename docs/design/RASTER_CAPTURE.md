# Raster capture must not inherit preview state

PR #89's baseline production Chromium run 36188857712 reproduced a 794-pixel width shortfall at 50% preview zoom; the 79 pre-existing browser tests passed. Existing export tests observed a successful file download but did not verify image resolution.

html2canvas-pro measures its cloned reference element after awaiting DocumentCloner.toIFrame, which invokes onclone. A transformed preview ancestor therefore changes the captured bounds even though the requested capture scale remains 2. This callback sequence was inspected in v1.6.7 and is covered again by the 2.4.x migration tests (revalidated for 2.4.5 by PR #97).

The private prepareRasterClone callback in src/export/download.ts removes only the copied stack's screen transform/transition and the copied host's preview sizing/clipping. It reveals the copied sheet for capture from Markdown-only mode. Live preview styles, scroll, view mode and all transforms inside the document sheet remain untouched. No extra pagination, public API or persistence is introduced.

## Words where the preview has them (2026-12-26)

html2canvas-pro draws word by word, each at the box the browser reports for it. Two things put words in the wrong place:

- **The way of measuring.** The library first checks that a `Range` can be measured: it puts a 123px `<boundtest>` box in the live `<body>` and reads its height back through a `Range`. The body is a flex column (`app.css`), so the box shrank, and the library fell back on wrapping each word in an element and measuring that. The wrapper cannot be hyphenated or broken like the text it replaces, so the word moved to another line, over others, and the copy was laid out again for each word. `body > boundtest { flex: none }` keeps the box at its height.
- **Hyphenated words.** A `Range` over the first letter after an automatic hyphen reports the hyphen's box first (Chromium), and the library takes that one. The hyphen itself is not in the text, so it was never drawn. `src/export/hyphens.ts` breaks such a word for real in the clone, with a `<br>` where the browser broke it, and writes the hyphen out of the flow. A hyphen is written only where the line got narrower without it, so a long word that was cut to fit gets none. Table cells and flex items around such a word keep the width they had, because a break makes their text ask for less.

`tests/e2e/raster-text-measuring.spec.ts` compares the ends of every line in the saved PDF with the preview, and checks that no word is measured through a wrapper. Both are tied to the library's internals: look at them again when it is upgraded.

## Generated content in a parked preview

Run 36190089245 tightened the image check and exposed a separate repeatable omission in Markdown-only mode: the TOC's leader and page number disappeared. All 82 other production-browser tests passed. The prior artifact's image difference is confined to the TOC row, not general font antialiasing.

The library materializes ::before/::after into html2canvaspseudoelement nodes before onclone and copies computed visibility inline. A parked preview therefore freezes hidden visibility on those nodes. Revealing their ancestor cannot undo it. The callback re-reads recognized generated pseudos' visibility from their originating parent/pseudo in the revealed clone. Explicitly hidden author pseudos and ordinary hidden content remain hidden. Unrelated pages and the live DOM are unchanged.

The current adapter handles both 1.6.7 and 2.4.x clone orderings: it requires a complete set of direct generated children matching the parent's before/after marker classes, then maps their relative order. Do not rely on an after node being the final child, because 2.4.x inserts ordinary children after both generated pseudos. Unknown structures remain untouched. This vendor coupling is deliberate and must be revalidated on renderer upgrades. See [RASTER_RENDERER_2.md](RASTER_RENDERER_2.md) for the reproduced migration failure and [LIBRARY_NOTES.md](LIBRARY_NOTES.md) for current evidence.

The production regression compares the captured first-page PNG within one browser run at 100%, 50%, Fit and dark Markdown-only mode. It also checks every page's dimensions/content and the unchanged live preview transform. Unit tests pin clone isolation and both generated-content orderings, including explicitly hidden and unrelated content. Hosted final-head CI and independent review remain merge gates. Second-engine and live-PWA operator gates are unaffected; this document is not a deployment receipt.

## What a page costs

Measured by hand on 2026-12-26, a 137-page document took about 5 minutes and gave a 44 MB file: 2.2 s and 320 KB a page. Two causes:

- **Each page was drawn from a copy of all pages.** html2canvas-pro copies the document of the element it is given: it reads three computed styles for every element, copies every generated pseudo-element with all its properties, then styles and lays out the copy. So the work grew with the square of the page count. `leftOutOfCopy` in `src/export/download.ts` now leaves the content of the other sheets out through the renderer's `ignoreElements`. The sheets themselves stay: Paged.js gives them a fixed size and counts pages on them. `dependsOnOtherPages` keeps the whole copy for the raw HTML that could tell the difference.
- **Each picture was compressed twice.** The canvas made a PNG, and jsPDF decoded it in JavaScript and deflated it again on its fastest setting with the Sub filter. `src/export/pageImage.ts` now writes the canvas's pixels as PNG rows and deflates them once with the browser's `CompressionStream`. Rows of text go unfiltered, which packs repeated letters best; rows of soft shading, as in a photo, use the Paeth filter. The page goes in through jsPDF's image plugin hook (`process<format>`), with an alias of its own so that jsPDF does not hash the data.

On synthetic A4 pages at scale 2 (Node 24, Skia text, jsPDF 4.2.1, shared 4-core machine), the second change alone:

| Page | Before | After |
| --- | --- | --- |
| Prose | 0.75 s, 512 KB | 0.18 s, 420 KB |
| Code | 0.70 s, 549 KB | 0.16 s, 435 KB |
| Headings, prose, code, table, callout | 0.64 s, 385 KB | 0.21 s, 311 KB |

The first change can only be timed in a browser: `tests/e2e/raster-cost.spec.ts` exports the same document both ways, prints both costs and requires the same pixels. What is left per page is the renderer's own: a new frame, its styles and fonts, a poll of at least 50 ms, and the painting.

When upgrading, recheck that html2canvas-pro still passes children of a kept element to `ignoreElements` (`tests/raster-copy-size.test.ts` runs the real one) and that jsPDF still takes an image plugin's `data`, `filter` and `decodeParameters` as they are (`tests/raster-page-image.test.ts`).
