# CI cost and exact-artifact qualification: proposed next steps

Status: **proposal, not a workflow change**. Do not migrate the production trigger, required-check
contexts or environment permissions without the owner decision and the shadow qualification below.
This follows the existing [deployment contract](../DEPLOYMENT.md), [testing discipline](TESTING.md)
and [Windows acceptance rules](../WINDOWS_DESKTOP.md).

## Measured baseline

Successful push workflows for exact main `cadc0b11fcf48c5c33b90563361d11648458994f` on
2026-12-24. These are the logged durations of test/build steps, not estimated billing.

| Surface | Count and logged duration |
|---|---|
| [CI Chromium job](https://github.com/Chris0Jeky/MDviewer/actions/runs/51689263013/job/159783392167) | 267 E2E, 6.2 min; then independent embed build/test, 7 tests in 2.5 s |
| [Deploy qualification job](https://github.com/Chris0Jeky/MDviewer/actions/runs/51689262987/job/159783391748) | the same 267 Chromium E2E, 6.4 min; separate static checks including unit suite, production build, exact-byte manifest, 5,717,025-byte uploaded artifact (ID 17810746701) |
| [Web host job](https://github.com/Chris0Jeky/MDviewer/actions/runs/51689263013/job/159783391839) | 241 tests, 4.7 min, Chromium real handles / Firefox fallback / browser-host shell parity |
| [Desktop reader job](https://github.com/Chris0Jeky/MDviewer/actions/runs/51689262958/job/159783392356) | 155 cases, 2.2 min, production Chromium shell |
| [Windows native job](https://github.com/Chris0Jeky/MDviewer/actions/runs/51689262958/job/159783391813) | 639 MiB compressed native cache restored in ~22 s; native release tests built in 49.61 s; Tauri release compile 2 m; separate full-volume, real executable/recovery and installer checks |

The largest avoidable cost is that two workflows each run the full shared Chromium suite
on every main push. The approximately six-minute redundant test step (plus a duplicate
Node setup, static checks, unit suite and web build) is a structural saving opportunity,
not yet an achieved improvement. The other browser and native jobs exercise distinct
entry points, engines or behaviours and must not be pruned by similarity.

The CI and Deploy Chromium jobs already reuse the Playwright browser cache; the desktop
reader downloaded Chromium/FFmpeg/headless shell from 23:52:13.54 to 23:52:21.79 UTC, and
the web-host job downloaded those engines plus Firefox from 23:52:33.04 to 23:52:43.40.
Windows authoring downloaded Firefox and support tools from 23:52:30.58 to 23:52:37.31.
These are much smaller opportunities than removing the duplicated qualification. The Linux Chromium
cache (~308 MiB) took 3.6 s to look up, download and unpack on the sampled CI job
(23:52:03.46 to 23:52:07.09), against 8.25 s of downloads without it; package installation and
fonts/OS dependencies still ran. Broader cache keys are not a reason to skip that installation.

## P0: one exact tested web artifact per main push (owner-controlled migration)

Proposed shape for an implementation, not an approved deployment topology:

1. Keep the existing ordinary `CI` matrix and browser jobs, including both verification
   versions (Node 22 remains the legacy required context). On a main push, the existing
   production Chromium job creates the deployment manifest before running E2E on its
   production bundle, verifies identical bytes after E2E, and uploads those immutable
   files/manifest with the artifact ID returned by the upload action. Embed checks remain.
2. Make the publication job downstream in the *same workflow run*, using that exact
   artifact ID. Retain the independent manual deployment/dry-run entry point with its
   own fresh qualification, sharing the publishing implementation only after qualification.
   A pull request must never enter a publishing job. Avoid a `workflow_run` trigger,
   cross-run artifact discovery, cached `dist/`, head-SHA guessing, or polling another
   job on a billed runner.
3. Preserve all deployment static checks: current CI verification already performs
   typecheck, lint, unit tests, Observatory guard and build. At the baseline commit only
   Deploy ran `test:serve`; confirm that the Node 24 CI job runs it too (#514 adds it)
   before sharing evidence.
   If the future publication job depends on matrix success, verify the consequence:
   a Node 22 failure can now hold back deployment, which is stricter than today's
   independent Node 24 deploy gate. Decide required dependencies explicitly rather
   than quietly changing that policy.
4. The publishing job, and only it, uses the main-restricted `production`
   environment. Download by **artifact ID from the same run**, fail on transport
   digest mismatch, and run `deployment-artifact.mjs verify` with the trusted
   event SHA before loading production credentials. `SOURCE.txt`, every path,
   size and digest must name the exact tested commit; reject extra, missing or changed
   files or a manifest for a different SHA. Never rebuild in the publishing job.
   Preserve least privilege and credential-free PR/manual dry-run testing.
5. Ensure automatic and manually requested live deployments share one non-cancelling
   publication concurrency group, so two uploads cannot overlap. Avoid a nested workflow
   and job holding the same group. Retain the final `deploy-is-head.sh` gate against
   the current `main` head immediately before upload and the post-upload SHA check.
   A queued/superseded commit must not replace a newer one. Every push, including docs-only,
   still runs qualification; do not add a path filter.

### Required-check inventory and decision

GitHub's public branch data for `main`, read on 2026-12-26, lists three required checks, all from
GitHub Actions (app 15368): `Typecheck · Lint · Unit · Build (22)`, `Typecheck · Lint · Unit · Build (24)`
and `E2E (Playwright · Chromium · production build)`. The other names below are observed jobs, not
required checks. An authorized maintainer must read the settings again before any change. Preserve
the existing required-check names/app IDs and actual jobs, not merely successful skipped jobs:

- CI: `Typecheck · Lint · Unit · Build (22)`, `Typecheck · Lint · Unit · Build (24)`;
  `Authoring (Firefox · production builds)`; `Web host (Playwright · Chromium · Firefox)`;
  `E2E (Playwright · Chromium · production build)`.
- Windows Desktop: `Desktop reader (production Chromium)`; `Windows build and native smoke`.
- Deploy: `Verify and test production artifact (Chromium)`; `Upload tested artifact to Pages`
  (manual mode also has `Dry run (tested bytes, no production environment)`).

The proposed same-run promotion moves automatic deployment job context(s) out of the
old workflow, while preserving functional qualification. Do not change the current
required contexts or report an alias as equivalent until the owner confirms the
migration. The current automatic trigger is itself protected by
`tests/deploy-workflow.test.ts` and must be replaced with tests of both entry points
only at the explicitly approved migration. Keep manual non-main live refusal.

### Hosted shadow qualification (future; not run by this proposal)

Use an owner-approved credential-free shadow workflow on an isolated branch. No production
environment, deployment or external credentials. Keep existing CI/Deploy active and unchanged.

- [ ] Pin the same source commit, lockfiles, Node/Playwright versions and runner image
      per control/candidate pair. Record job/check context, workflow/run IDs, restart
      attempts, cache hits and measured step durations; collect at least five paired
      observations (cold/warm separated).
- [ ] Run all existing Chromium, authoring, browser-host, desktop and native checks; compare
      enumerated test cases and existing acceptance evidence, ensuring no missing tests or
      skipped required contexts. Browser-only tests do not substitute for the packaged
      native executable, full-volume or installer checks.
- [ ] Record artifact ID, transport digest, manifest digest, full source SHA and exact file-set
      digest before tests, after tests, and after the downstream download. Compare bytes,
      not only bundle filenames; test both web entry points and the embed independently.
- [ ] Prove fail-closed transport/digest/manifest/source-SHA checks with one modified asset,
      one added/removed asset and a different SHA. A failed static/E2E/embedding gate or
      failed artifact download must prevent the publisher from starting. Test PR and
      non-main non-dry refusal and a credential-free dry run.
- [ ] Rehearse two overlapping simulated main pushes, out-of-order execution and rerunning
      an old commit with a fake head lookup and mock uploader. Only a still-current SHA is
      eligible; the active upload is never interrupted. Do not do this against live Pages.
- [ ] Verify owner-visible branch-protection context names and actual check source-app IDs on
      a candidate PR. Confirm automatic/manual promotion environment branch restrictions,
      source/head guard ordering, deployment group and secret scopes. Obtain owner approval.
- [ ] Quantify eliminated test work and added transfer time using runner-seconds and
      critical-path time separately. Expect approximately one 6.2–6.4 minute duplicated
      Chromium step to disappear per main push, not a 6-minute guaranteed lead-time gain;
      enumerate setup/static savings separately. Compare failed/retried jobs and artifacts.
- [ ] After an approved migration, follow the existing live exact-artifact/head readback on
      a real main push. If any required context, no-cutoff test, native gate or artifact
      check differs unexpectedly, revert the workflow change rather than bypass the gate.

## P1: local and small pipeline improvements (independent of P0)

The first three have their own pull requests (#510, #512, #513); check whether each is on `main`
before starting work on it.

- Unit environment-only reduction: test-only Node opt-ins (#510) preserve isolation,
  every assertion and DOM coverage. Use measured CPU as well as elapsed wall time.
- TypeScript's own incremental metadata: cold check per new runner, faster subsequent
  checks in the same checkout; no archived build outputs or skipped compiler checks.
- Browser-cache alignment: reuse a Chromium cache for the desktop-browser job after verifying
  exact Playwright package/revision, runner OS/image/architecture and engine set; distinguish
  Firefox and multi-engine sets. Run the pinned install and OS dependency step on every hit
  and miss, keep mirror fallback, never restore a browser from a different revision. Evaluate
  cache transfer vs download cost before widening the cache.
- Native builds: investigate the 639 MiB Rust cache's restore and invalidation cost using
  named cold/warm jobs and a disposable source change. The locked compiler, clippy, release
  tests, full-volume smoke, actual executable and installer checks remain separate. A cached
  executable or untested feature-profile combination is not release evidence. Native
  cache redesign and Windows timings require the hosted Windows lane.

## Not proposed

No path-based check skips, no reduced no-cutoff/render corpus, no disabled isolation,
no automatic reuse of previous-run test results, no cached release artifact used in place
of an exact-head build, no cross-platform substitution, and no paid runner increase or
production workflow change as part of this design note.
