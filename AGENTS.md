# Agent Operating Contract — MDviewer

Repo-wide operating rules for any coding agent (Claude Code via `CLAUDE.md`, Codex, or
other). Each runtime uses its native tools; the intent here is shared. See
`docs/agentic/TOOLING_PARITY.md`.

## What this project is

A local Markdown reader and editor for the web and an experimental Windows desktop app,
with a paginated **Markdown → PDF** workspace for research and code-heavy documents.
The Windows app also opens JSON, JSON Lines, YAML, TOML, CSV, TSV and plain text as readable documents
(`docs/design/READABLE_DATA.md`, slices in progress).
The Windows reader loads editing and pagination on demand. The defining export contract
keeps code blocks, figures, tables and callouts whole when they fit on a page; oversized
content uses the canonical shrink/split tiers. Vanilla TypeScript + Vite, with a bounded
Tauri/Rust host on Windows. Canonical build contract: `docs/design/IMPLEMENTATION_SPEC.md`.

## Authority Order

1. User prompt for the current turn.
2. `AGENTS.md` (this file) — repo-wide rules.
3. `ORCHESTRATOR.md` — resumable live state, queue, evidence, and next work.
4. `docs/Project_Roadmap.md` — phase status, priorities, gates.
5. `docs/design/IMPLEMENTATION_SPEC.md` — pinned signatures, render order, CSS names.
6. `autodoc/AGENT_INDEX.md` — code-seam map.
7. The relevant skill (`.claude/skills/*/SKILL.md` describes the workflow intent).

When sources conflict, follow the higher source and report the conflict.

## First 5 Minutes

The top status block of `ACTION_ITEMS.md` → `AGENTS.md` → the CURRENT CHECKPOINT block of
`ORCHESTRATOR.md` → `docs/Project_Roadmap.md` → `docs/design/IMPLEMENTATION_SPEC.md` →
`autodoc/AGENT_INDEX.md`. The rest of `ACTION_ITEMS.md` and `ORCHESTRATOR.md` is history: read it on demand. Then pick the smallest
safe, reviewable slice and state blockers, assumptions, verification target, and docs-sync
target before editing.

The issue-backed queue is [Future work](docs/FUTURE_WORK.md) and
[#195](https://github.com/Chris0Jeky/MDviewer/issues/195). Native Save/Save As
[#196](https://github.com/Chris0Jeky/MDviewer/issues/196) is implemented on Windows (companion
push S1b) on the conflict-safe replace primitive. Crash recovery
[#197](https://github.com/Chris0Jeky/MDviewer/issues/197) writes copies of unsaved edits on Windows,
on by default, and offers them back after a crash (slices R1 to R5). The web app does the same in
the browser's own storage, expiring 7 days after its tab closes (`docs/design/WEB_RECOVERY.md`).

## Project Structure

```
src/app/        controller, state, settings, dom constants, input, sample doc
src/desktop/    continuous reader, in-memory session, lazy workspace and native adapter
src-tauri/      bounded native file/link/save capabilities and Windows packaging
src/render/     markdown-it + Shiki + KaTeX + Mermaid + source builder
src/paginate/   Paged.js engine wiring, @page/break CSS builder, shrink-to-fit, handlers
src/export/     window.print path + programmatic html2canvas/jsPDF path
src/ui/         toolbar, source editor, splitter, canvas, empty state, banner
src/styles/     app / editor / preview / document / print / shiki CSS
tests/          Vitest unit tests + tests/e2e Playwright + fixtures + helpers
scripts/agent_hooks/   Python safety + validation hooks (Claude) / shared discipline (Codex)
docs/           product vision, roadmap, architecture, design, agentic protocols
autodoc/        AGENT_INDEX.md code map
```

## Build / Test Commands

- `npm run dev` — Vite dev server (port 5180).
- `npm run build` — typecheck + production build.
- `npm run typecheck` / `npm run lint` — TS + ESLint.
- `npm run test` — Vitest unit suite. `npm run test:e2e` — Playwright (real Chromium).
- Local Playwright runs (`test:e2e`, `test:authoring`, `desktop:test`, `webhost:test`, `embed:test`)
  share one host-wide lock and default to 2 workers so parallel lane worktrees cannot exhaust
  RAM; CI skips the lock. See `docs/agentic/TESTING.md` (`PLAYWRIGHT_WORKERS` overrides workers).
- `npm run agent:check` — typecheck + lint + unit tests in one shot.
- `npm run agent:hooks:smoke` / `npm run agent:skills:validate` — validate agentic tooling before handoff.
- Desktop (`.github/workflows/desktop.yml`): `npm run desktop:build:web`, `npm run desktop:test` (Playwright, desktop config).
  Native, from `src-tauri/`: `cargo fmt --check`, `cargo clippy --all-targets --locked -- -D warnings`, `cargo test --release --locked`.
  The workflow also runs the Save-button and probe-json scripts, `npm run desktop:build`, clippy/tests and the native smoke, and pins Rust 1.99.1.
- `npm run test:authoring` — production authoring and accessibility regressions (run by `.github/workflows/ci.yml`).

## The Load-Bearing Render Order (never reorder)

```
read md + capture settings → await getHighlighter() → createMarkdown(null,settings) + parse
→ await ensureLang for parsedFenceLanguages(md,tokens)
→ installMarkdownHighlighter → renderMarkdownTokens(md,tokens,env) (Shiki+KaTeX, sync)
→ buildPaginationSource (TOC + footnote transform) → await renderAllMermaid
→ await awaitFontsAndImages → fresh prepared source for this run → paginate() LAST
```
Pagination measures real heights; any earlier step changes them. Paginating early misplaces
page breaks and breaks the no-slice guarantee. This is the single most important invariant.

## Default Work Style

- Narrow diffs; preserve behavior unless asked.
- Local-first: no document network calls, and no automatic/app-managed document-content persistence
  except the recovery copies of unsaved text (#197), on Windows and in the browser. On Windows: unless the user turns **Keep recovery copies of unsaved
  edits** off (it is on by default, owner decision 2026-12-20, announced once by a non-modal notice), the
  Windows app keeps copies of unsaved document text and display names in a native-owned `recovery` folder
  beside `library.json` - random file names, never paths or tokens, at most 32 documents and 25,000,000
  bytes per generation and 80 MiB on disk. Turning it off deletes the folder and verifies it; a clean exit
  keeps only undecided entries from an earlier crash (`docs/design/RECOVERY.md`). On the web (owner decision 2026-12-22, `docs/design/WEB_RECOVERY.md`):
  unless the user presses **Turn off and delete**, copies of unsaved text and display names, never handles or paths, stay
  in this browser's IndexedDB `mdviewer.recovery.v1`, within the same limits. A copy goes when its text is saved or its
  document is closed or discarded, and expires 7 days after its tab was last open. It never leaves the browser.
  Explicit user-selected Markdown, data or text copies and PDF saves/exports are supported. Persisted app-managed
  user state is limited to `Settings`, the approved SDK keys below, on Windows `library.json` and on the browser host the IndexedDB handle store `mdviewer.library.v1` (`src/desktop/hosts/handle-store.ts`) - file/folder handles, display names, relative paths and timestamps only, never content. On Windows, once the reader turns on the Documents panel, `index.db` beside it holds the paths, sizes, times, titles and SHA-256 content hashes of the Markdown in pinned folders and a word index of it (every word with its position, so much of the text can be pieced back together) - never a copy of the text, off by default, deleted by Turn off and Clear library (`docs/design/DOCUMENT_INDEX.md` rule 5). The content-free Pulseboard SDK is reached
  only through `src/app/pulse.ts` (closed enums, size buckets, counts; never document content or names;
  `tests/pulse.test.ts`). No other telemetry.
- Don't mix render / pagination / export / UI concerns in one slice unless the seam requires it.
- Surface every failure; classify it (blocker / non-blocking risk / pre-existing noise / invalid signal).
- Record workarounds and their future-fix path.

## Git, Questions, Failures, Review

- Git: branch off `main`; `merge` not `rebase`; no force-push or history rewrite on protected
  branches; explain destructive ops first; no `Co-Authored-By` trailer. See `docs/agentic/GIT_WORKFLOW.md`.
- Publication is standing-authorized: keep commits small and logical, push scoped branches, and open
  ready-for-review PRs after relevant local checks (draft only while the work is still being written; never merged from draft). A PR is aged once an independent adversarial review has
  examined its latest head, exact-head CI has completed green, every comment is triaged, and the
  head has aged at least three minutes (global law 3f). The repository is T2 with push and merge free
  (`.agent-harness/tier.json`, owner decision 2026-10-15). Every merge to `main` deploys the web app automatically (owner decision 2026-12-20; `docs/DEPLOYMENT.md`). Actionable findings require finding → commit
  evidence, while informational/bot notices require an explicit non-finding triage. Any head change
  resets review and CI evidence. Preserve commits with a merge commit—never squash-merge.
- Deploy: `.github/workflows/deploy.yml` runs on every push to `main`, docs-only ones included. It builds, runs the
  Chromium E2E suite on those bytes and uploads them to Cloudflare Pages (owner decision 2026-12-20), unless `main`
  has moved on by then: only the head commit uploads (`scripts/deploy-is-head.sh`), and the newer push's own run
  deploys it. While the `production` environment has a required reviewer, each upload waits for that approval.
  A merge to `main` is therefore a public web release; review it as one, and confirm its Deploy run went green. A manual dispatch, with `dry_run=true` for other refs, still works. Every native launch,
  install, upgrade or uninstall on the owner's PC follows the one rule in `docs/WINDOWS_DESKTOP.md`, "Protect the
  owner's state" (no running `mdviewer`, invented files only, and every launch, install, upgrade or uninstall in
  Windows Sandbox, a VM or the separate Windows QA account, never on the owner's account; the owner's app data is
  never moved, copied or deleted). Release preparation: `docs/RELEASE.md`.
- Questions: ask only true blockers, batched; otherwise proceed with a recorded assumption. See `docs/agentic/QUESTION_PROTOCOL.md`.
- Failures: never skip a finding as "non-blocking"; fix now or seed a tracked follow-up. See `docs/agentic/FAILURE_LEDGER.md`.
- Review/merge gates: correctness (no-slice holds), CI/tests green, a post-merge agent QA acceptance
  check for UI/pagination/export on the next green build (`docs/qa/ACCEPTANCE.md`; mechanical acceptance is agent work by owner
  decision 2026-11-13, never an owner task), zero tech debt, docs sync. Detail in `CLAUDE.md` › Review & Merge Gates.

## Work classes

- **Hard:** `src-tauri` (file policy, export policy, commands, capabilities) and the render-order and pagination core.
  These take the session driver (the owner's main agent) plus a second review lens before merge.
- **Mechanical:** docs sync, fixtures, autodoc, QA charters. These suit quick mechanical changes.
- Models and effort: follow the owner's global model-routing guidance.

## Security / Privacy Guardrails

- Document content never leaves the device. Open document text and latest-close recovery stay in
  memory. There are two automatic stores of document content, both for unsaved text only. The first is the Windows crash-recovery folder (#197,
  `docs/design/RECOVERY.md`): on by default, it holds copies of unsaved text and display names (never
  paths, tokens or file bindings) under this Windows account's local app data, bounded (32 documents,
  25,000,000 bytes per generation, 80 MiB on disk), written by Rust only (`src-tauri/src/recovery.rs`,
  `commands/recovery.rs`); turning it off deletes and verifies, and it is never sent anywhere or logged.
  The second is the browser's own IndexedDB `mdviewer.recovery.v1` (`src/desktop/hosts/web-recovery.ts`,
  `docs/design/WEB_RECOVERY.md`): on by default with a one-time notice, text and display names only, the same limits, expiring 7 days after its tab closes,
  deleted by **Turn off and delete**, never sent anywhere or logged. Explicit user-selected
  Markdown, data or text copies and PDF saves/exports write the requested output. On Windows, Save (Ctrl+S) writes the open document back to its own file in place and Save As (Ctrl+Shift+S) writes it to a file the user chooses and binds it there (docs/design/FILE_LIFECYCLE.md, #196); Save Markdown stays the explicit copy and does not adopt a binding or clear the dirty baseline. Only the small `Settings` object, the
  SDK keys below, the two library stores, the recovery copies (unless turned off) and, when turned on, the Windows document index persist as app-managed user state. The Windows app keeps `library.json` in its local data folder: recent files, pinned files and project folders, and last-looked-at stamps - absolute paths and timestamps only, never content, capped (500 recents, 64 pins, 64 projects and 5,000 seen stamps), cleared by Clear library. On Windows, once the reader turns on the Documents panel, `index.db` beside it holds the paths, sizes, times, titles and SHA-256 content hashes of the Markdown in pinned folders and a word index of it (every word with its position, so much of the text can be pieced back together) - never a copy of the text, off by default, deleted by Turn off and Clear library (`docs/design/DOCUMENT_INDEX.md` rule 5). The browser host (web shell, Chromium) keeps `mdviewer.library.v1` in IndexedDB: file and folder handles plus display names, relative paths, seen stamps and timestamps only (same caps, 32 session entries), never content; Clear library empties it while keeping the reopen-on-launch preference, and browsers without File System Access do not open it. Bundle Shiki themes/langs, KaTeX fonts, and
  Mermaid locally so the tool works offline.
- The one runtime-network exception is the owner-approved Pulseboard SDK
  (`public/pulseboard.js`, called only through `src/app/pulse.ts`): closed enums, size
  buckets, and page counts to the Pulseboard collector — never document text, file names,
  titles, headings, document URLs, or export contents (`tests/pulse.test.ts` proves it).
  It stores only its own `pulseboard:*` consent/visit/region/session keys. No other
  fetch/XHR/WebSocket at runtime, and no other telemetry.
- PDFs (`src/pdf/**`, docs/design/PDF_WORKBENCH.md) are parsed and drawn on the device by PDFium
  compiled to WASM (`@embedpdf/pdfium`, lazy chunk, wasm fetched from the app's own origin; nothing
  from `src/pdf` loads before a PDF is opened). A PDF never goes through the Markdown pipeline. PDF
  JavaScript, OpenAction, Launch, SubmitForm and every action other than an internal page jump or an
  http(s) link are never run (a blocked link shows "Not followed" on hover); web links go through the shell's one `openWebLink` path. A PDF
  password stays in memory for that tab only. Only `src/pdf/engine.ts` calls PDFium. On Windows the
  host reads a PDF's bytes (200 MB cap) only for a file the user opened, by an opaque token from a
  registry separate from text documents (`commands/pdf.rs`); the webview never sends a path.
- `markdown-it` runs with `html: true`, so every rendered fragment is sanitized with DOMPurify
  before DOM insertion. Automatic remote-resource references are stripped; only embedded raster
  image data URLs are allowed. A relative image `src` is kept only as an inert `data-local-src`;
  the Windows reader loads it through the native `read_asset` (resolved relative to the
  document's folder, may climb with `../` but never to a drive root, UNC or device path; local
  image types, 20 MB) as a blob URL. Mermaid SVG output is sanitized again after rendering.
