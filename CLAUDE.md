# Claude Operating Contract — MDviewer

@AGENTS.md

Compact session contract for Claude Code in `MDviewer/`. Keep it short. Put repeatable
procedures in `.claude/skills/*/SKILL.md` and deep detail in `docs/*`.

## What this project is

A local Markdown reader and editor for the web and an experimental Windows desktop app.
The desktop starts in continuous reading and loads the editing/PDF workspace on demand.
Its defining export contract keeps code blocks, figures, tables and callouts whole when
they fit on a page, with canonical shrink/split tiers for oversized content. Documents
are never uploaded or sent; the approved external runtime-network exception is the
owner's first-party, content-free Pulseboard collector — README "Privacy and usage data". Vanilla TypeScript + Vite,
with a bounded Tauri/Rust host. Full design: [`docs/design/IMPLEMENTATION_SPEC.md`](docs/design/IMPLEMENTATION_SPEC.md).

## Authority Order

1. User prompt for the current turn.
2. `AGENTS.md` — repo-wide operating rules (Claude + Codex share intent).
3. `ORCHESTRATOR.md` — resumable live state, queue, evidence, and next work.
4. `docs/Project_Roadmap.md` — active phase, priorities, gates.
5. `docs/design/IMPLEMENTATION_SPEC.md` — the canonical build contract (signatures, render order, CSS names).
6. `autodoc/AGENT_INDEX.md` — fast code-seam orientation.
7. Relevant skill under `.claude/skills/*/SKILL.md`.
8. Deeper docs and generated artifacts only when the task needs them.

When sources conflict, follow the higher source and report the conflict.

## First 5 Minutes

1. Read the top status block of `ACTION_ITEMS.md` (human-owned tasks + current-state snapshot); the rest is history, read on demand.
2. Read the CURRENT CHECKPOINT block of `ORCHESTRATOR.md` (resumable live state and next work); the rest is history, read on demand.
3. Read `docs/Project_Roadmap.md`.
4. Read `docs/design/IMPLEMENTATION_SPEC.md` and `autodoc/AGENT_INDEX.md`.
5. Pick one primary skill and at most one support skill.
6. Identify the smallest safe, reviewable change.
7. State blockers, assumptions, the verification target, and the docs-sync target before editing.

Do not bulk-read `node_modules`, `dist`, build output, or generated artifacts unless the task requires it.

Use [Future work](docs/FUTURE_WORK.md) and [#195](https://github.com/Chris0Jeky/MDviewer/issues/195)
for the issue-backed queue. Native Save/Save As [#196](https://github.com/Chris0Jeky/MDviewer/issues/196)
is implemented on Windows (companion push S1b); crash recovery [#197](https://github.com/Chris0Jeky/MDviewer/issues/197)
writes copies of unsaved edits on Windows and in the browser, on by default, and offers them back after a crash.

## Human Action Items

`ACTION_ITEMS.md` is the running list of tasks only the user (Chris) can do — credentials,
repository and environment settings, approvals, product, licence and signing decisions — plus a
verified current-state snapshot. Mechanical acceptance checks (trying a build on files, browser and
live-site passes, install, print, keyboard and Narrator) are **agent QA work** by owner decision
2026-11-13: they sit under "Delegated to agent QA" with charters in `docs/qa/ACCEPTANCE.md`. Rules:

1. **Read the top status block at session start**; read the OPEN and Delegated sections on demand. Keep the snapshot complete and accurate.
2. **Flag every OPEN / BLOCKED item** near the top of any status report, summary, or handoff, and list the delegated items with their status ("delegated, not accepted" until their charters pass). Never let an open item go unmentioned.
3. **Clear an OPEN item only on explicit user confirmation.** Move it to the Completed log with date + one-line result.
4. **Keep the current-state snapshot accurate** when verified truth changes.
5. When you discover a new human-only task, add an `AI-N` item with a step-by-step guide and tell the user.
   A check an agent can run is never a human-only task: add it to `docs/qa/ACCEPTANCE.md` instead.
6. **Delegated is not accepted.** A delegated item's status changes only with evidence (CI link, QA
   session report, issue); never record a delegated item as accepted by the owner. It closes only
   under `ACTION_ITEMS.md` rule 5.

## Git Workflow

Full detail: [`docs/agentic/GIT_WORKFLOW.md`](docs/agentic/GIT_WORKFLOW.md). Rules below are
agent-held: `scripts/agent_hooks/pre_tool_use.py` exists but is not wired as a hook.

- **Protected branches** (`main`, `master`, `develop`, `release`): no rebase, force-push, hard/soft/mixed reset, `commit --amend`, `checkout -- <path>`, `restore`, `pull --rebase`.
- **Never run**: `rm -rf`, `sudo`, `chmod -R 777`, bare force-push, `git clean -f`, `curl|sh`, `npm publish`.
- **Update branch:** `git merge main` (not rebase). **Diverged remote:** `git merge origin/<branch>`.
- **Never `git commit --amend` after pushing.** New commit instead.
- **Commits have no `Co-Authored-By` trailer** (attribution is empty in `.claude/settings.json`).
- Before any history-rewriting/discarding command: explain it in plain language, state the risk and reversibility, and let the user run it.

## Default Work Style

- Prefer narrow diffs over rewrites; preserve existing behavior unless the task asks for a change.
- Keep the app **local-first**: no document network calls or automatic/app-managed document or session persistence, except the Windows crash-recovery copies (#197, `docs/design/RECOVERY.md`): on by default (owner decision 2026-12-20, one-time non-modal notice), the Windows app keeps copies of unsaved text and display names (never paths or tokens) in a Rust-owned `recovery` folder beside `library.json`, bounded (32 documents, 25,000,000 bytes per generation, 80 MiB), deleted and verified when turned off; and the same copies on the web (`docs/design/WEB_RECOVERY.md`, owner decision 2026-12-22): unsaved text and display names in this browser's IndexedDB `mdviewer.recovery.v1`, on by default with a one-time notice, expiring 7 days after its tab closes, deleted by **Turn off and delete**, never sent anywhere. Explicit user-selected Markdown, data or text copies and PDF saves/exports write the requested output. On Windows, Save (Ctrl+S) writes the open document back to its own file in place and Save As (Ctrl+Shift+S) writes it to a file the user chooses and binds it there (docs/design/FILE_LIFECYCLE.md, #196); Save Markdown stays the explicit copy and does not adopt a binding or clear the dirty baseline. Persisted app-managed user state remains limited to `Settings`, the approved Pulseboard keys in `AGENTS.md`, on Windows `library.json` (paths and timestamps only, plus the recovery and session preferences), the recovery folder above (unless turned off) and, only when the reader turns it on, `index.db` (paths, sizes, times, titles, content hashes and a word index of pinned folders with each word's position, never a copy of the text; `docs/design/DOCUMENT_INDEX.md`), and on the browser host the IndexedDB handle store `mdviewer.library.v1` (handles, display metadata and session-entry handles only, never content) and the recovery copies above. The SDK (`public/pulseboard.js`) is reached only through `src/app/pulse.ts` with closed enums, size buckets and counts — never document text, file names, headings, URLs or export contents (`tests/pulse.test.ts`). No other telemetry.
- The **render order is load-bearing** (parse → Shiki → KaTeX → Mermaid await → fonts → paginate). Never paginate before async content settles — that defeats the no-slice guarantee.
- Do not mix render-pipeline, pagination, export, and UI concerns in one slice unless the seam requires it.
- Do not silently ignore failures. Classify as blocker, non-blocking risk, pre-existing noise, or invalid signal.
- When using a workaround, record it and the future-fix path.

## Skill Routing

- `mdv-repo-onramp`: broad or ambiguous repo work / session start.
- `mdv-repo-map`: find the exact code seam before editing.
- `mdv-safe-slice`: implement one small reviewable change.
- `mdv-render-pipeline`: markdown-it, Shiki, KaTeX, Mermaid, callouts, TOC, footnotes.
- `mdv-pagination`: Paged.js, the @page/break CSS, the no-slice guarantee (the core).
- `mdv-export`: the print and programmatic-PDF export paths.
- `mdv-ui-ux`: toolbar, dropzone, themes, empty/error states, accessibility.
- `mdv-test-harness`: Vitest, Playwright, the no-cutoff test, fixtures, sample docs.
- `mdv-question-batch`: decide whether to ask, assume, or proceed.
- `mdv-failure-capture`: classify and record failures.
- `mdv-verify-handoff`: final verification and handoff discipline.
- `mdv-roadmap-sync`: update roadmap/status docs when their truth changes.
- `mdv-interface-map`: update `autodoc/AGENT_INDEX.md` when public seams change.
- `mdv-claude-tooling`: Claude-specific tool selection and safety.

Codex has a matching intent layer via `AGENTS.md` + the shared `docs/agentic/*`. See `docs/agentic/TOOLING_PARITY.md`.

## Question Protocol

Do not ask just because something is uncertain. Ask only for true blockers: irreversible
product decision, destructive action, missing resource, or an ambiguous acceptance criterion
that cannot be inferred from code/docs. Otherwise proceed with a stated assumption and record
it. Batch blocker questions into one message. See `docs/agentic/QUESTION_PROTOCOL.md`.

## Failure Protocol

Every failed command, missing dependency, tool denial, flaky test, or workaround must appear
in the final handoff if unresolved. No finding may be skipped because it is "non-blocking."
Fix it now or seed a concrete follow-up (roadmap entry or `docs/agentic/failure_ledger.jsonl`).
Tech-debt accrual from skipped findings is not acceptable. Recurring lessons get promoted via
`docs/agentic/GUIDE_UPDATE_PROTOCOL.md`.

## Review & Merge Gates

When reviewing a change: read existing comments first, post structured findings, and act on
every finding regardless of tier. "Non-blocking" means "fix it now, not later." Before a
change is considered done:

- **Correctness**: the no-slice guarantee still holds (run the no-cutoff test for any
  render/pagination/export change). Render order intact.
- **CI/tests**: `npm run typecheck`, `npm run lint`, `npm run test` green; `npm run test:e2e`
  green for render/pagination/export/UI changes. New code has tests.
- **Acceptance (agent QA, post-merge)**: for UI/pagination/export changes, drag-drop → preview →
  Print/Save-as-PDF and Download-PDF verified in a real browser by the QA lane on the next green
  build after the merge, under its charter in `docs/qa/ACCEPTANCE.md`. It does not block the merge
  (the automated gates above do); the PR names the charter, and a failure becomes a `qa` issue the
  owning lane fixes. Not an owner task (owner decision 2026-11-13).
- **Zero tech debt**: no TODO without a tracked follow-up; no skipped required tests; no silent workarounds. Report the existing opt-in performance-ladder skips separately; they do not replace required verification.
- **Docs sync**: roadmap, `IMPLEMENTATION_SPEC.md`, and `AGENT_INDEX.md` updated if their truth changed.

## Verification Protocol

Before the final response: re-read the requested outcome; verify the exact changed seam; state
the commands you ran and their results; state what you did not verify and why; update
roadmap/spec/index docs only if their truth changed. Never claim tests passed unless they ran
in the current environment.

## Project Hot Spots

- Render pipeline: `src/render/markdown.ts`, `highlight.ts`, `math.ts`, `mermaid.ts`, `buildSource.ts`.
- Pagination (the core): `src/paginate/paginate.ts`, `cssBuilder.ts`, `handler.ts`, `shrinkToFit.ts`, `measure.ts`.
- Export: `src/export/print.ts`, `download.ts`.
- App core: `src/app/App.ts` (render order), `state.ts`, `settings.ts`, `dom.ts`, `input.ts`.
- Windows reading and workspace ownership: `src/desktop/{main,session,render,workspace,native}.ts`;
  native file/link/save boundaries: `src-tauri/src/{main,file_policy,export_policy}.rs`.
- UI: `src/ui/Toolbar.ts`, `Canvas.ts`, `EmptyState.ts`, `Banner.ts`. Styles: `src/styles/*`.
- Split workspace: `src/ui/Editor.ts`, `Splitter.ts`, `src/styles/editor.css`
  (`IMPLEMENTATION_SPEC.md` §12). The source backdrop and the textarea must keep identical box
  metrics, token text goes in via `textContent` (never `innerHTML`), and `@media print` must
  keep the editing surface off the exported PDF.
- The guarantee test: `tests/e2e/nocutoff.spec.ts` (+ fixture `tests/fixtures/nocutoff.md`).

## Local Settings

Committed `.claude/settings.json` holds allow/deny guardrails and the logging hooks; it sets no
`defaultMode` (the permission mode is the user's). Use `.claude/settings.local.json` only for machine-specific
overrides (gitignored). MCP defaults live in `.mcp.json` (credential-free: context7, playwright,
ripgrep) — verify a server is live via `/mcp` before relying on it.
