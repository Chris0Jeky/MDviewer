# A small edit should not take the reader's focus

The live Markdown reader used the same element objects after an edit, but moved them out of and back into the document. Object-identity assertions passed while keyboard focus and a text selection in an unchanged block were lost. A user who types in Edit and moves to **Copy code** before the delayed preview refresh should be able to activate that button when the refresh finishes.

This candidate keeps ordered, unchanged blocks attached. It replaces obsolete slots in place, leaves equal inter-block text alone, and matches duplicate blocks in their original order without copying and shifting a growing array. Reordering actual blocks can still move elements. Editing the selected or focused block itself can replace it; this is not a cross-edit caret restoration feature.

## Production-entrypoint comparison

Base: `6895724417e84e12532edba1765246f5eba58e37`. Both checkouts used the identical dependency lockfile, a production desktop bundle served on loopback, and Chrome Headless Shell 151.0.7922.34 on Linux. For each size, five independent browser-context pairs alternated base-first/candidate-first order. The script opens a generated Markdown file through the app's file input, opens Edit with Ctrl+E, changes the first paragraph, and focuses a later code-copy button. Two of every three body paragraphs are duplicates. The observer watches the live reader root, not a detached clone or a microbenchmark of the matcher.

| Body paragraphs | Unchanged elements detached per edit, base → candidate | Root child-list records per edit | Kept Copy focus after redraw | Median input → observed DOM, ms |
| ---: | ---: | ---: | ---: | ---: |
| 20 | 22 → 0 | 94 → 1 | 0/5 → 5/5 | 149.4 → 137.8 |
| 1,200 | 1,202 → 0 | 4,814 → 1 | 0/5 → 5/5 | 516.5 → 646.2 |

Detachment and mutation counts were identical across repeats in each group. The button/text-selection regressions are correctness issues even in a short note. **No overall latency improvement is established.** Total time includes the editor debounce, full first-pass Markdown parse/render, and browser scheduling; the shared VM was busy and the large fixture's candidate median was slower. CPU usage, frames painted, native WebView2/Windows and assistive technology were not measured. [Raw observations](reader-live-patch.json).

## Reproduce

1. In separate clean checkouts of the base and candidate, run `npm ci` and `npm run desktop:build:web`. Serve each `dist-desktop` on a different loopback port (for example, `python -m http.server 5791 --bind 127.0.0.1 --directory dist-desktop`, and port 5792 for the other checkout).
2. In the candidate, run `node scripts/qa/bench-reader-live-patch.mjs http://127.0.0.1:5791 http://127.0.0.1:5792`. Uses Playwright's Chromium by default; optionally set `CHROMIUM_EXECUTABLE` to a compatible headless Chrome executable. Only synthetic fixtures and local files are used.
3. Run `npm test -- tests/reader-patch.test.ts` and `npm run desktop:test -- tests/desktop-e2e/edit.spec.ts`. The browser checks verify focus and surviving selection text; unit coverage includes no-op whitespace and 169 pairs of short block sequences with duplicates, moved source ranges, insertions, deletions and reordering.

Both new end-to-end assertions were run against both desktop bundles. With the base, the same Copy button remained present but became inactive, and the selection expected to read `Last` became the empty string. Both assertions passed with the candidate. The observer in the old unit test was also corrected to retain records delivered asynchronously, rather than inspecting only the still-pending queue.
