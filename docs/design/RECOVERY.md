# Desktop crash recovery design

Status: **R3 landed: on Windows, while the setting is on (the default), the app keeps
copies of unsaved edits.** Restoring them (R4) is not built yet. Issue
[#197](https://github.com/Chris0Jeky/MDviewer/issues/197), depending on the reviewed
[file-lifecycle design](FILE_LIFECYCLE.md) in #196. Prepared 2026-11-05; contract
rewritten with R3 on 2026-12-20 to take in the owner's decisions.

The identity, revocation, capacity and deletion contracts were independently
reviewed with #196 and merged in [#209](https://github.com/Chris0Jeky/MDviewer/pull/209),
commit `2aec9104c7f35f4ac230705e4ba6775e0ee3e7ec`. R1 (native store), R2 (admission
policy) and R3 (setting, notice, commands, lock and writer) have landed; R4 (restore)
and R5 (Windows crash tests and measurement) remain. The slices and their reconciliation
with what has shipped since (owned Save, session restore) are in the
[implementation plan](RECOVERY_IMPLEMENTATION_PLAN.md).

## User contract

The owner decided on 2026-12-20 that recovery is **on by default**, with a one-time
notice instead of a consent prompt
([decisions](RECOVERY_IMPLEMENTATION_PLAN.md#owner-decisions-2026-12-20)).

The Windows-only setting **Keep recovery copies of unsaved edits** is on for new installs
and upgrades unless the user turned it off. It is a checkbox in the reader's **More** menu
(the desktop's settings surface) and a command in the command palette. Its description and
the notice use the owner's sentence, word for word:

> MDviewer will save copies of your unsaved edits to this Windows account so you can get
> them back after a crash. Anyone or anything that can read this account's files,
> including administrators and backup tools, could read them. Nothing is sent anywhere.

followed by the limit: "Recovery keeps your edits up to the last copy, usually a few
seconds before a crash. It is not a backup of the file." Do not imply encryption or cloud
sync.

Because nobody is asked first, a one-time, non-modal notice appears the first time a
document has unsaved edits. It never takes focus from the editor or blocks typing, and it
offers **Turn off** (deletes every copy and turns the setting off) and **OK**. Either
answer is remembered; the notice does not come back.

The setting and the notice state live natively in `recovery.json` beside `library.json`
(`{version, off, noticeSeen}`). A missing file means on, notice unseen. A file that cannot
be read means off for this run, and deletes nothing: only an explicit turn-off deletes.
While the setting is off, no recovery code runs and nothing is written. Web/PWA storage
behavior is unchanged: it stores no document content.

Covered documents are every text document with unsaved edits: Markdown, plain text and
every readable data kind the editor can change (JSON, JSON Lines, YAML, TOML, CSV, TSV).
PDFs, positions, undo history, bindings and paths are never copied.

The recovery writer only preserves recoverable edits. It does not save originals,
clear dirty state, bind files, reopen arbitrary native paths, watch files or count
as a successful Save. A recovered document (R4) is a fresh, unbound, dirty document
that opens beside any reopened original as `name (recovered)`; saving it requires
explicit Save As. Restore, Discard and Discard All must be keyboard accessible and
clearly distinguish the recoverable snapshot from the on-disk original. Do not
auto-open recovered content into an ordinary reader session without a user choice.
Until R4 lands, copies left by a crash are kept unchanged (carried into every new
generation), are not offered, and are deleted only by turning the setting off.

## Bounded writer

Store data in one native-owned recovery directory under the current account's
local application data. Rust owns file creation, enumeration, integrity checks and
deletion. The frontend receives bounded snapshot metadata and opaque IDs, never a
general filesystem API. Use unpredictable internal filenames, not document names
or source paths. Do not persist original paths, native save capabilities, telemetry
IDs or writable ownership. Reject symlinks/reparse traversal and validate every
manifest name against that fixed directory before any read or deletion.

Retain at most 32 recoverable documents and 25,000,000 UTF-8 source bytes per complete
generation. Use a versioned manifest with explicit lengths and content digests,
an aggregate metadata bound of 1 MiB, and at most two committed generations plus
one temporary generation. A hard **80 MiB on-disk cap**, including all manifests
and temporary files, bounds that storage. No compression, database or full edit
history is required. At capacity, visibly pause recovery and retain the previous
valid generation; never silently remove an unreviewed recovery to make room.

Coalesce source changes: request a snapshot after one second idle, no more often
than once per five seconds, and at most every 30 seconds during continuous edits.
Those are proposed initial intervals to qualify in #202, not a durability promise.
Allow one native writer and one pending latest-state marker; never queue unbounded
source snapshots. Copy a coherent session generation when work is admitted, write
temporary payloads, flush, then atomically publish its manifest last. Retain the
previous complete generation until the new one is verified. An incomplete or
invalid generation must never supersede a valid one after restart.

The reader starts no recovery work while disabled. When enabled, use an asynchronous
bounded discovery step and start a writer only when recoverable edits exist. Native
disk work stays off WebView2's UI thread. Record source-copy/serialization cost and
retained memory as well as disk-write duration; background work is not free merely
because it runs asynchronously. Reader/workspace handoff preserves the logical
snapshot generation and never writes a transient empty session over recoverable work.

## Lifetime, consent and deletion

| Event | Required behavior |
| --- | --- |
| Start-up or enable | On by default. Start a new native epoch; take the directory lock lazily, at the first copy due, so a run without unsaved edits creates nothing. Show the one-time notice the first time a document has unsaved edits. Turning it back on snapshots existing recoverable edits within the bounds. |
| Disable | Revoke the epoch first, stop admissions, cancel/drain the current writer, delete committed and temporary recovery files, and verify deletion. A late writer cannot recreate them. If deletion fails, keep recovery disabled and offer Retry deletion with an honest warning. |
| Successful Save | Remove recovery only for the exact source revision saved; newer edits remain recoverable. Do not treat Save Copy as Save. |
| Explicit close/discard of unsaved document | After discard confirmation, remove its recovery in a committed manifest update and revoke pending snapshots for that identity. A crash during deletion must not silently resurrect dismissed content without explaining the incomplete cleanup. |
| Ordinary clean close | Write a final generation that holds only entries still undecided from an earlier crash; if none remain, delete the directory. Release the lock. Existing unsaved close protection remains. |
| Restore | Import a bounded copy as a fresh dirty document; retain the recovery until successful owned save or explicit discard so another crash during review does not lose the only copy. |
| Startup after crash | Offer valid recoveries with source name, last successful snapshot time and size. Report damaged entries separately and preserve other valid entries. No content goes to logs. |
| Disk full/access denial | Keep live editor text and the previous valid generation, show that recovery is paused, and offer retry/disable. Do not show “protected” for an unsuccessful snapshot. |

Use an enable/disable epoch plus session/document generations to reject stale
async completions, including ones crossing a settings toggle or process restart.
The on-disk enabled flag cannot outrun the revocation/cleanup ordering. An interrupted
disable must resume deletion on next launch before any recovery admission. No
background process continues after the app exits.

Keep unresolved crash recoveries for **seven days from their last successful
snapshot**, then offer explicit cleanup on the next launch. Do not silently expire
unreviewed content. The storage cap still applies: until the user restores/discards
old data or disables recovery, new snapshotting may be paused with an explanation.
This is a retention/reminder policy, not a promise of automatic secure erasure.
The uninstaller asks whether to delete the recovery folder or keep it, and says where
it is if kept (owner decision 6). As of R3 the installer's standard uninstall page offers
an unticked **Delete the application data** checkbox, which removes `recovery\` with the
rest of `%LOCALAPPDATA%\dev.chris0jeky.mdviewer\`; it does not yet name the recovery
folder or its location. A dedicated question is a tracked follow-up in the
[plan](RECOVERY_IMPLEMENTATION_PLAN.md). Because recovery is on by default, a reinstall
keeps it on unless `recovery.json` says the user turned it off.

## Trust and failure boundaries

Validate schema version, names, entry count, lengths, checksums and aggregate sizes
before allocating or importing content. Read with fixed bounds even when a manifest
lies. Unknown versions or corruption produce a recoverable notice; do not execute
HTML, open remote resources or follow embedded paths during discovery. Render only
after explicit Restore through the existing sanitization pipeline. Reject tokens
from another process, revoked epoch or arbitrary renderer-supplied filename.

Crash recovery is best-effort protection since the last completed snapshot, not
lossless autosave or an original-file backup. State that limit in the UI. Power loss,
storage damage, user deletion and external modification can still prevent recovery.
Do not add network requests, telemetry content, file paths, titles or source bytes.
R3 updated the memory-only and privacy statements (`AGENTS.md`, `CLAUDE.md`,
IMPLEMENTATION_SPEC, `docs/WINDOWS_DESKTOP.md`, README) for this Windows exception,
keeping the web rules unchanged.

## Required proof before enabling the feature

- [x] Review #196's identity/revision design first (#209). Recovery must never serialize its
      writable capabilities or change original-file behavior.
- [x] Pure generation/epoch and bounded-admission tests, with an old writer completing
      after disable, discard, Save, Save Copy and reader/workspace transitions (R2
      `tests/recovery-policy.test.ts`, R3 `tests/recovery-writer.test.ts`).
- [ ] Real native filesystem fault injection: corrupt/truncated manifests and payloads,
      length/hash mismatch, unknown versions, reparse paths, disk full, denied deletion,
      interruption before/after manifest commit, and restart during disable cleanup.
      Covered by `cargo test` on a temporary directory (R1 `recovery_tests.rs`, R3
      `commands/recovery_tests.rs`) except disk full, which is not injected yet.
- [ ] Actual Windows two-process crash/restart tests with exact Unicode source bytes,
      on by default with the notice, turn-off deletion, restore/discard, repeated restore,
      cleanup and uninstall (R5, never on the owner's account).
- [ ] Observe steady-state CPU, input latency, source-copy/retained memory and disk
      bytes on #202's workloads; preserve reader startup and use #169 for whole-process
      representative hardware acceptance.
- [x] Coordinate `AGENTS.md`, `CLAUDE.md`, implementation/native/privacy contracts,
      agent index and Windows guide (R3); exact-head CI and independent review per PR.

Keep #197 open until restore (R4) and these checks are complete.
