# Acceptance by agent QA

Owner decision 2026-11-13: mechanical acceptance checks are agent QA work, not owner tasks (see
`ACTION_ITEMS.md`, "Delegated to agent QA"). This file maps every former human step to the strongest
check that replaces it and records the latest result. **Delegated is not accepted:** a row passes
only with evidence: a hosted CI check, a committed artifact under `evidence/`, or an explicit
**agent-reported, no artifact retained** observation. A row no agent can check says "not verified
(no agent can check it; owner decision 2026-11-13 not to be asked)" and never counts as a pass.

Check kinds, strongest first: **CI** an automated test in hosted CI (web Chromium, Firefox
authoring, desktop Chromium, native Windows smoke); **Script** a scripted local run (UI Automation
under `scripts/qa/run-all.ps1`, a real installer in an isolated place); **Session** a time-boxed
exploratory session with a written charter and recorded observations (an artifact is linked when
one was retained; otherwise the row says **agent-reported, no artifact retained**). A step about
feel or perception names its measurable proxy and what the proxy does not cover.

Status values: *pass* (CI or a recorded observation, with a linked artifact or marked **agent-reported,
no artifact retained**), *fail* (issue linked), *not run*, *not verified* (as above).

## How a QA session runs

- **Build:** the newest green Windows Desktop run on `main` (`mdviewer-windows-x64` artifact), or the
  web build at the same commit. Record the commit and run id.
- **Files:** invented only. The corpus generator models agent-written Markdown (600-line CRLF+BOM
  checklist, front matter, nested and numbered task lists, tables, callouts, code, a Unicode path,
  chat and agent JSONL transcripts, JSON, YAML with two documents, TOML, CSV, TSV, a log, an empty
  file) plus a rich file with local images, Mermaid and math above task lists
  ([make_corpus.py](make_corpus.py), [make_rich.py](make_rich.py)). Never read, copy or screenshot the owner's documents.
- **Owner state (Windows):** follow [`WINDOWS_DESKTOP.md`, "Protect the owner's state"](../WINDOWS_DESKTOP.md#protect-the-owners-state),
  the one rule for launches, installs, upgrades and uninstalls on the owner's PC: all of them run in the
  separate Windows QA account (or Windows Sandbox or a VM), never on the owner's account. (The 2026-11-13
  pass ran on the owner's account and only copied `library.json`, so one owner tab was restored on screen;
  its contents were not read, and it is cropped out of every screenshot. That is why launches left the
  owner's account.) Crop the tab strip out of screenshots anyway.
- **Live site:** read-only, in a real visible browser session (the Pulseboard SDK is inert under
  automation, on other origins and while the page is hidden). Never deploy (AI-9).
- **Findings:** one issue per finding, labelled `qa`, with build SHA, exact steps, expected, actual
  and a screenshot; product fixes go to the owning lane; a test that CI should have had is attached
  to the issue (this repository has no expected-fail marker and forbids skipped required tests).

## Latest pass

**2026-11-13.** Windows CI build `df946bc` ([run 43345194681](https://github.com/Chris0Jeky/MDviewer/actions/runs/43345194681)),
invented corpus. Live site `51b9758` (deployment `bf04155f`), read-only, in a visible real Chromium
session (`navigator.webdriver` false) and two throwaway Firefox profiles (GPC on and off).
Findings: #334 reproduced (failing test attached), #335 observed, new #341, #342, #343 (all `qa`).
Retained artifacts: [`evidence/2026-11-13/`](evidence/2026-11-13/) (screenshots for #334, #335 and
#341). Other raw captures from this pass (request bodies, Firefox HTTP logs, UI Automation logs)
stayed outside the repository and are not committed; rows based on them are marked
**agent-reported, no artifact retained**.

CI shorthand: **VERIFY** `Typecheck · Lint · Unit · Build` (Vitest), **E2E** `E2E (Playwright ·
Chromium · production build)`, **FF** `Authoring (Firefox · production builds)`, **DREAD** `Desktop
reader (production Chromium)`, **DWIN** `Windows build and native smoke`. `e2e/` is `tests/e2e/`,
`d-e2e/` is `tests/desktop-e2e/`. A *CI* result means the row passes at every green `main`; other
results are agent-run evidence beyond CI.

## AI-10 — Windows build on realistic files

Charter (60 min): on the newest green Windows build, open each corpus file with Ctrl+O or a
command-line launch (bound file); tick, untick and Undo boxes in long and rich documents; Edit and
Ctrl+S; change the file on disk while open; open every data kind; compare bytes after each write.

| # | Step | Strongest check | Coverage | Latest result |
| --- | --- | --- | --- | --- |
| 1 | Get the build, run it | DWIN builds and smoke-launches the portable exe | partial: installer never run (#169 A) | pass, portable `df946bc` (agent-reported, no artifact retained) |
| 2 | Tick a box in a bound file | DWIN `scripts/desktop-smoke.ps1` (UIA toggle); `tests/actionable-writeback.test.ts` | partial: no scroll assertion | **fail #334**: view jumps when images or diagrams sit above the box ([before](evidence/2026-11-13/334-1-before-tick.png), [after](evidence/2026-11-13/334-2-after-tick.png), [undo](evidence/2026-11-13/334-3-after-undo.png)) |
| 3 | Only that box changed on disk, endings kept | DWIN smoke exact CRLF bytes; Rust `only_the_patched_line_changes_in_every_encoding_and_ending_mix` | full | pass: one byte on LF, CRLF, CRLF+BOM (Script `scripts/qa/run-all.ps1` and Session; agent-reported, no artifact retained) |
| 4 | Second tick, Undo within 10 s, bytes restored | DWIN smoke `undoneExactBytes` | partial: discoverability and focus | pass on bytes (agent-reported, no artifact retained); **#335** hard to find ([screenshot](evidence/2026-11-13/335-undo-notice.png)), **#342** focus lost after Undo |
| 5 | Edit, change a line, Ctrl+S in place | `tests/desktop-owned-save.test.ts`; Rust round trip | partial: no native edit + Ctrl+S | pass (Session: only the edit and the earlier tick differ; agent-reported, no artifact retained) |
| 6 | `.json` readable; Edit shows raw; save unchanged | d-e2e/data.spec (two tests); DWIN smoke | full | pass (Script: JSON, YAML, TOML, CSV, JSONL, text; agent-reported, no artifact retained) |
| 7 | Transcript reads as turns | d-e2e/data.spec "a transcript-shaped JSON Lines file reads as a conversation" | full for structure | pass; thinking blocks collapsed by design (agent-reported, no artifact retained) |
| — | Live reload while open | `tests/desktop-live-reload.test.ts` "a clean document follows its file and keeps the reading position" and "a clean workspace document reloads into the editor, not only the store" | partial (Vitest with a stubbed host watcher; no native launch) | pass (Session: an external append appeared in Edit; agent-reported, no artifact retained) |
| — | Agent-written Markdown renders well | none | none | **#343** GitHub alerts render as text (agent-reported, no artifact retained); **#341** false "Blocked N" banner for local images ([screenshot](evidence/2026-11-13/local-images-false-blocked-banner.png)) |

Not verified (no agent can check it; owner decision 2026-11-13 not to be asked): how the build
feels on the owner's own documents, which stay private.

## AI-8 — Pulseboard Beta bar on the live site

Charter: live site only, read-only, a visible real browser (the SDK is inert under automation, on
other origins and while the page is hidden); a fresh profile for the GPC pair. Never deploy.

| # | Step | Strongest check | Coverage | Latest result |
| --- | --- | --- | --- | --- |
| 1 | Bar at top, toolbar below, no scroll | e2e/pulseboard-bar.spec; `tests/pulse.test.ts` | partial (SDK simulated) | pass (Chromium: bar shown, `scrollHeight` equals the viewport; Firefox control profile: bar shown; agent-reported, no artifact retained) |
| 2 | Choose, OK, Beta button, Escape | e2e/pulseboard-bar.spec (layout simulated; real SDK panel/Escape) | partial (browser harness, not the live site) | pass (three switches; OK collapses to "Beta" beside "Local session"; the button reopens the switches; Escape closes them and returns focus; live observation agent-reported, no artifact retained) |
| 3 | Payloads only closed enums, no content | `tests/pulse.test.ts`, `tests/pulse-egress.test.ts` (SDK stubbed) | partial | pass: 7 captured request bodies after sample, view, theme, Print and Download PDF hold only `doc.opened {source: sample, sizeBucket: 1-10k}`, `view.mode`, `theme.changed`, `page.view`, `export.print_requested`, `export.pdf_completed {pages: 4}` and counts with device, scheme, visit, referrer and campaign enums; no text, file name or heading; nothing sent before consent (agent-reported, no artifact retained; raw request bodies not committed) |
| 4 | No bar or Beta button in print | e2e/pulseboard-bar.spec (emulated print) | partial | partial on CSS: the live `@media print` rule hides `[data-pulseboard-bar]` and `#toolbar` (which holds the button); a real print preview was not inspected (agent-reported, no artifact retained) |
| 5 | GPC on: no bar, no request | `tests/pulse-egress.test.ts` privacy cases | full at SDK level | pass: fresh Firefox profile with GPC (`Sec-GPC: 1` sent), 384 site requests and 0 to the collector, no top bar; control profile without GPC: bar shown and 3 collector requests (agent-reported, no artifact retained) |

With GPC on, the small "Beta" privacy-choices button still shows in the toolbar; it sends nothing.
Filed upstream-bound as #353 (the button comes from the Pulseboard SDK).

Not verified (no agent can check it; owner decision 2026-11-13 not to be asked): whether
Pulseboard stores the events (a Pulseboard-side setting).

## AI-7 — QA-sweep fixes on the live site

Steps 1 to 3 were verified for `bf04155f` on 2026-10-02. E2E runs on the built bundle, not the live
site; a live Session repeats the partial rows.

| # | Step | Strongest check | Coverage | Latest result |
| --- | --- | --- | --- | --- |
| 4a | Zoom 50/100/Fit, `aria-pressed` | e2e/canvas-chrome.spec (three tests) | full | CI |
| 4b | Page chip tracks scrolling | e2e/canvas-chrome.spec; e2e/golden-path.spec | full | CI |
| 4c | `.txt` drop shows "skipped" | e2e/empty-error.spec; `tests/skippedFileWarnings.test.ts` | partial (no literal `.txt` drop) | not run live |
| 4d | Download PDF progress, both buttons disabled | e2e/export.spec; e2e/export-status.spec | partial (`.export-primary` not asserted) | Download PDF pass live (valid 4-page `%PDF-1.3` file; Session, agent-reported, no artifact retained); button states not observed live |
| 4e | Settings change keeps scroll | e2e/canvas-chrome.spec | full | CI |
| 4f | Footnotes at the page foot | e2e/footnotes.spec; e2e/footnote-targets.spec | full | CI |
| 4g | TOC after H1, leaders to right-aligned numbers | e2e/toc.spec | partial (no pixel check) | not run live |
| 4h | Task checks visible | e2e/tasklist.spec | full | CI |
| 4i | Empty `.md` notice | e2e/empty-error.spec; d-e2e/notices.spec | full | CI |
| 5a | PWA install, icon and name | `tests/head-contract.test.ts` | partial (no real install) | pass on installability: manifest `MDviewer`, `standalone`, start `/`, 192, 512 and maskable icons all 200, service worker active and controlling; the browser's install dialog was not run (Session, agent-reported, no artifact retained) |
| 5b | Offline reload, print still makes sheets | e2e/offline.spec; e2e/export-offline.spec (bundle) | full on the bundle | pass on readiness: all 85 same-origin resources the live page used are in the Workbox precache (183 entries); a true network-off reload was not achieved live (the Firefox dead-proxy attempt did not prove isolation, so it is not counted) (Session, agent-reported, no artifact retained) |
| 5c | Update toast, Reload applies | `tests/update-prompt.test.ts` (jsdom) | partial | not run: needs two live deployments (waits on AI-9) |
| 6 | Dark theme keeps print code light, also in Download PDF | e2e/theme-paper.spec | partial (no PDF assertion) | not run |
| 7 | Title page off shows header and number | e2e/running-header.spec | full | CI |

Print: `export.print_requested` fired with 4 page sheets present at the print call; the print
dialog's output was not inspected (Session, agent-reported, no artifact retained).

## AI-6 — Split workspace

Charter: Chromium and Firefox; typing bursts, long paste and scroll, mode and divider changes,
export straight after an edit. Feel is replaced by measured proxies: input-to-paint latency per
keystroke (median and p95 over a 200-character burst), caret-to-glyph offset between the textarea
and the highlighted backdrop (also after scrolling and at soft wraps), equal scroll offsets and box
metrics of both layers, and the repagination delay after typing stops.

| # | Step | Strongest check | Coverage | Latest result |
| --- | --- | --- | --- | --- |
| 1 | Opens in Split | e2e/editor.spec | full | CI |
| 2 | Continuous typing, caret exact | e2e/editor.spec (live typing, Shiki fence, backdrop aligned) | partial (no latency, no typed `:::note`) | CI for automated typing/caret checks (E2E and FF); charter proxy session not run (session interrupted) |
| 3 | Dropped file editable, preview follows | e2e/editor.spec | full | CI (E2E and FF) |
| 4 | Long paste, colours stay locked | e2e/editor.spec; e2e/editor-search.spec | full | CI (E2E and FF) |
| 5 | Markdown, Preview, Split panes | e2e/editor.spec (two tests) | full | CI (E2E and FF) |
| 6 | Divider drag persists, keys, release outside window | e2e/editor.spec; `tests/splitter.test.ts`; d-e2e/edit.spec | partial (outside-window release in jsdom only) | not run |
| 7 | Print holds only page sheets | e2e/editor.spec; e2e/export.spec | partial (emulated print) | not run |
| 8 | Edit then export at once (Print, Download PDF, empty app) | e2e/export.spec (Print); d-e2e/reader.spec | partial (web Download PDF straight after an edit) | not run |
| 9 | Print from Markdown mode not blank | e2e/editor.spec | full | CI |
| 10 | Tab then Ctrl+Z | e2e/editor-edit-safety.spec | full | CI (E2E and FF) |
| 11 | Dark theme, source colours follow | e2e/theme-paper.spec | full (Chromium) | CI |
| 12 | Steps 2, 4, 10 in a second engine | FF job (e2e/editor.spec, e2e/editor-edit-safety.spec) | partial: automated step 2/4/10 checks in Firefox CI; the step-2 latency proxy session was not run | CI; Safari not run |

Not verified (no agent can check it; owner decision 2026-11-13 not to be asked): how typing feels
to a person; Safari on macOS (no Mac on this host).

## #169 — Windows hands-on boxes

A box is ticked in #169 only when every one of its rows passed.

| Box | Strongest check | Coverage | Latest result |
| --- | --- | --- | --- |
| A Install and uninstall (per-user NSIS) | [`release-qa.mjs`](../../scripts/qa/sandbox/README.md) in Windows Sandbox: upgrade over 0.2.0, clean install, uninstall, user files kept | DWIN runs `test-desktop-uninstall.ps1` | not all passed, box stays open: install, upgrade and uninstall pass in Sandbox, [2026-12-23](evidence/2026-12-23/release-rows.json); SmartScreen not checked (no network there) |
| B Explorer Open, Open with, default for `.md` and `.markdown`, spaces and Unicode, second instance | `release-qa.mjs`; DWIN smoke (Unicode launch, UTF-16 forward, one host); Rust argument tests | partial (associations only in Sandbox) | pass in Sandbox, [2026-12-23](evidence/2026-12-23/release-rows.json): both types open MDviewer on an account with no choice of its own, `.json` is left alone, a second file goes to the open window |
| C Keyboard: Ctrl+N, Ctrl+F/H, Escape, Undo/Redo, switching, Ctrl+S | `release-qa.mjs` with real key presses in WebView2; d-e2e/shell.spec, d-e2e/authoring-accessibility.spec, d-e2e/new-document.spec, e2e/editor-search.spec, e2e/document-shortcuts.spec (also FF) | partial (CI covers browsers, not WebView2) | pass in Sandbox, [2026-12-23](evidence/2026-12-23/release-rows.json) |
| C Narrator | `release-qa.mjs`: UI Automation names, roles and Tab order in reading and editing | partial (no speech) | names pass in Sandbox, [2026-12-23](evidence/2026-12-23/release-rows.json): every control that takes focus has one. Speech not verified |
| D Print vs Download PDF: code, equations, diagrams, tables, footnotes | e2e/export-paper.spec, e2e/nocutoff.spec, e2e/pagination-completeness.spec, e2e/raster-visual.spec, e2e/raster-footnotes.spec, d-e2e/reader.spec, DWIN PDF save | partial (a Windows print driver) | pass in Chromium 2026-12-23: one page with all of them compared by eye, two faults fixed in #481. The Windows print dialog was not run on this build |

Not verified (no agent can check it; owner decision 2026-11-13 not to be asked): a physical
printer; the quality of real Narrator speech.

## #302 — Close during a slow start (Windows)

Charter (30 min), in the separate Windows QA account only: on the newest green Windows build, measure how long
a close takes when it arrives in the first 500 ms of a launch, while the webview is still starting. Measure as
[#297](https://github.com/Chris0Jeky/MDviewer/pull/297) did: from process start, PowerShell 5.1 with UI Automation
polling every 50 ms; send the close (WM_CLOSE to the main window, or the window's Close through UI Automation)
and time until the process has exited. Invented files only.

Why it matters: since #305 the page registers its close handler first, so a close during start-up still checks
unsaved work and saves the session. While that handler is registered, the host waits for the page to answer a
close, so start-up work that keeps the page busy could delay it. The owner once saw over 2 s; #297 measured
under 100 ms every time.

| # | Step | Strongest check | Coverage | Latest result |
| --- | --- | --- | --- | --- |
| 1 | Cold launch with no file, close at 100, 300 and 500 ms after process start (5 runs each) | none in CI | none | not run |
| 2 | Launch with a large invented Markdown file (the corpus's 600-line checklist), close at the same times | none in CI | none | not run |
| 3 | Launch with "Reopen last session" on and several invented files in the session, close at the same times | none in CI | none | not run |
| 4 | Dark theme (`AppsUseLightTheme` 0): no white frame before the first content | `startup_background_uses_light_only_for_value_one` (Rust, #304) | partial (the colour choice, not the paint) | not run |

Pass: every close exits in under 1 s and no white frame shows (the #302 acceptance). A close slower than 1 s
reopens #302 with the timings, the scenario and the build; the fix then belongs to the Core lane and must keep
#305's unsaved-work check.

## #197 — Crash recovery (Windows)

Charter (30 min), in the separate Windows QA account only (AI-14), on the newest green Windows build. Invented
files only. Never on the owner's account: a crash test there would leave the owner's recovery folder changed.
Rows 1 to 5 and 7 also run on every PR against the real app on a hosted Windows runner
(`scripts/desktop-crash-recovery.mjs`, `scripts/test-desktop-uninstall.ps1`); row 6 has no such check.

| # | Step | Strongest check | Coverage | Latest result |
| --- | --- | --- | --- | --- |
| 1 | First unsaved edit after install: the one-time notice shows the owner's sentence, never takes focus; OK keeps recovery on | `desktop-crash-recovery.mjs` (`crash-restore-discard`) | covered | not run |
| 2 | Type in a new note and an invented `.md`, wait 2 s, end the process in Task Manager, relaunch: **Recovered work** lists both with name, time and size | `desktop-crash-recovery.mjs` (`crash-restore-discard`, names only) | partial (time and size not checked) | not run |
| 3 | Restore one: it opens as `name (recovered).md`, unsaved and unbound, with the exact text (include `café`; a CRLF file comes back with LF lines); Save As writes it | `desktop-crash-recovery.mjs`, `recovered-work.spec.ts` | partial (no real Save As dialog) | not run |
| 4 | Discard the other, crash again, relaunch: only the restored one's latest text is offered; Discard all clears it | `desktop-crash-recovery.mjs` (Discard), writer unit tests (Discard all) | covered | not run |
| 5 | Turn recovery off in More: the `recovery` folder beside `library.json` is gone; relaunch: no panel | `desktop-crash-recovery.mjs` (`turn-off`) | covered | not run |
| 6 | Keyboard and Narrator: Tab reaches Restore, Discard, Discard all and Later; decisions are announced; focus returns to the document | `recovered-work.spec.ts` focus checks | partial (no screen reader) | not run |
| 7 | Uninstall while copies exist: it names the folder and asks; No keeps them, Yes deletes only them | `test-desktop-uninstall.ps1` with the real installer | covered | not run |

Pass: every row as described, and nothing of the invented text appears outside `%LOCALAPPDATA%\dev.chris0jeky.mdviewer\recovery`
in the QA account. A failure becomes a `qa` issue for the recovery lane.

## #197 — Unsaved text in the browser

Charter (25 min) on the live site after the deploy, in a browser profile made for the test, with invented text only.
Contract: [WEB_RECOVERY.md](../design/WEB_RECOVERY.md).

| # | Step | Strongest check | Coverage | Latest result |
| --- | --- | --- | --- | --- |
| 1 | Type in `/`: the notice appears once, never takes focus; the line beside "Local session" says text is kept, with **Turn off and delete** | `tests/e2e/recovery.spec.ts` | covered (Chromium) | 2026-12-22, live at `e2bba7e`: pass (Chromium, WebKit); focus not looked at |
| 2 | Reload, close the tab, and end the browser in Task Manager: each time **Recovered work** offers the text; Restore opens it as a new document | `tests/e2e/recovery.spec.ts`, `tests/webhost-e2e/recovery.spec.ts` | covered (Chromium; reload in Firefox) | 2026-12-22, live at `e2bba7e`: pass for reload, both pages (Chromium); closing and ending the browser not run live |
| 3 | The same file open in two tabs, edited in both: each keeps its own copy | `tests/e2e/recovery.spec.ts` | covered (Chromium) | not run |
| 4 | Save Markdown, then reload: nothing is offered. Turn off and delete, then reload: nothing is offered in either page | both specs | covered | 2026-12-22, live at `e2bba7e`: pass for Turn off, both pages (Chromium), with nothing left in the store; Save not run live |
| 5 | Private window: editing works; after closing every private window nothing is offered | none | not covered | 2026-12-22, live at `e2bba7e`: pass in a private session of Chromium and WebKit; not in the browsers' own private windows |
| 6 | Safari, and a phone (Safari or Chrome): notice and panel fit, a reload offers the text | none | not covered | 2026-12-22, live at `e2bba7e`: pass in Playwright WebKit 27.2 (desktop, iPhone 14 size) and Chromium (Pixel 7 size); real Safari and a real phone not run |
| 7 | Keyboard and a screen reader: the notice is read once; Restore, Discard and Later are reachable and announced | `recovered-work.spec.ts` (the shared panel) | partial (no screen reader) | not run |

Pass: every row as described. A failure becomes a `qa` issue for the recovery lane.

## Planned charters (features not shipped yet)

Each runs on the first green build after its lane reports the merge and names the PR.

- **AI-11 web shell (W1, W2):** Chromium and Firefox; open and Save through the File System Access
  API and its fallback; Read, Edit, PDF; Actionable Markdown in memory and bound; PWA, Beta bar and
  print exclusion unchanged. The default flip ships only after this passes.
- **AI-12 PDF (P1 to P4):** invented PDFs only (generated, or public-domain samples); open, read,
  select text, page operations, annotations other readers show, edited text stays text; untouched
  pages keep their bytes; no PDF script or action runs.
- **Documents panel (Windows):** pin a folder of invented projects (two clones of one repository, a
  linked worktree, an archive folder), turn the list on, and check: newest first, copies listed once,
  New and Changed marks follow opening and editing, search finds a word in the body, the app stays
  responsive while indexing, Turn off and Clear library leave no `index.db*`, keyboard and Narrator.
- **AI-13 new readable kinds (D7, D8) and local HTML pages:** one invented file per kind; readable
  view, Edit shows raw, an unedited save keeps the bytes, the large-file budget holds.
