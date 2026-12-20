# Optional desktop crash recovery design

Status: **R1 (native store), R2 (admission policy), R3 (setting, notice and writer) and R4
(Recovered work panel) landed: on Windows the app keeps copies of unsaved edits, on by default, and
offers them back after a crash. The Windows crash/measurement gates and the uninstaller prompt (R5)
remain**. Issue
[#197](https://github.com/Chris0Jeky/MDviewer/issues/197), depending on the reviewed
[file-lifecycle design](FILE_LIFECYCLE.md) in #196. Prepared 2026-11-05. Current
documents, latest-close recovery and session positions remain memory-only.

The identity, revocation, capacity and deletion contracts were independently
reviewed with #196 and merged in [#209](https://github.com/Chris0Jeky/MDviewer/pull/209),
commit `2aec9104c7f35f4ac230705e4ba6775e0ee3e7ec`. No recovery storage was enabled.
The implementation, fault-injection and measurement gates below remain open;
see the [current checkpoint](2026-11-05-editor-followup-checkpoint.md). The proposed
slices and their reconciliation with what has shipped since (owned Save, session
restore) are in the [implementation plan](RECOVERY_IMPLEMENTATION_PLAN.md), a draft.

## User contract

Owner decisions, 2026-12-20 ([plan](RECOVERY_IMPLEMENTATION_PLAN.md#owner-decisions-2026-12-20)),
implemented in R3:

Offer a Windows-only setting **Keep recovery copies of unsaved edits**, **on by default** for new
installs and upgrades, in the More menu and the command palette. Nobody is asked first: a
one-time, non-modal notice appears the first time a document has unsaved edits, never blocks
typing, and offers **Turn off** and **OK**. The notice and the setting use this wording:

> MDviewer will save copies of your unsaved edits to this Windows account so you can get them
> back after a crash. Anyone or anything that can read this account's files, including
> administrators and backup tools, could read them. Nothing is sent anywhere.

Do not imply encryption or cloud sync. While the setting is off, no recovery code runs and no
document bytes are written. Recovery is on after any install unless the user turned it off. The uninstaller
asking whether to delete the recovery folder or keep it (and saying where it is if kept) is not
built yet: it comes with R5.
Web/PWA storage behavior is unchanged: it stores no document content. Markdown, plain text and
every readable data kind the editor can change are included; PDFs are not.

The recovery writer only preserves recoverable edits. It does not save originals,
clear dirty state, bind files, reopen arbitrary native paths, watch files or count
as a successful Save. A recovered document is a fresh, unbound, dirty document, opened beside
the reopened file as `name (recovered)`; even if its former original still exists, saving it
requires explicit Save As. No path or path-derived token is stored. Restore, Discard and Discard
All must be keyboard accessible and clearly distinguish the recoverable snapshot from the on-disk
original. Do not auto-open recovered content into an ordinary reader session without a user choice.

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
| Enable (default on; or turned on again) | Enable the native epoch, then snapshot existing recoverable edits within the bounds. The one-time notice explains local storage on the first unsaved edit. |
| Disable | Revoke the epoch first, stop admissions, cancel/drain the current writer, delete committed and temporary recovery files, and verify deletion. A late writer cannot recreate them. If deletion fails, keep recovery disabled and offer Retry deletion with an honest warning. |
| Successful Save | Remove recovery only for the exact source revision saved; newer edits remain recoverable. Do not treat Save Copy as Save. |
| Explicit close/discard of unsaved document | After discard confirmation, remove its recovery in a committed manifest update and revoke pending snapshots for that identity. A crash during deletion must not silently resurrect dismissed content without explaining the incomplete cleanup. |
| Ordinary clean close | Delete recovery for clean documents; finish or visibly handle pending recovery cleanup. Existing unsaved close protection remains. |
| Restore | Import a bounded copy as a fresh dirty document; retain the recovery until successful owned save or explicit discard so another crash during review does not lose the only copy. |
| Startup after crash | Offer valid recoveries with source name, last successful snapshot time and size. Report damaged entries separately and preserve other valid entries. No content goes to logs. |
| Disk full/access denial | Keep live editor text and the previous valid generation, show that recovery is paused, and offer retry/disable. Do not show “protected” for an unsuccessful snapshot. |

Use an enable/disable epoch plus session/document generations to reject stale
async completions, including ones crossing a settings toggle or process restart.
The on-disk enabled flag cannot outrun the revocation/cleanup ordering: turning off persists
"off, deleting" before any file is removed. An interrupted disable must resume deletion on next
launch before any recovery admission. If `library.json` cannot be written at all, turning off
still deletes the copies (privacy first) and says the setting could not be saved; an
interruption in that case leaves recovery on at the next launch over what remains. The flags
are read and written only under the recovery folder's lock, so a stale read never undoes a
turn-off. The clean-exit generation is staged as the last one: an ordinary write still in flight
from before is refused and can never replace it. No background process continues after the app exits.

Keep unresolved crash recoveries for **seven days from their last successful
snapshot**, then offer explicit cleanup on the next launch. Do not silently expire
unreviewed content. The storage cap still applies: until the user restores/discards
old data or disables recovery, new snapshotting may be paused with an explanation.
This is a retention/reminder policy, not a promise of automatic secure erasure.
Uninstall must state whether recovery data remains and provide a deliberate deletion
choice; it must not leave the user guessing. Because recovery is on by default, a reinstall
keeps it on unless the user turned it off (owner decision 1).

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
The implementation PR must update all existing memory-only/privacy statements for
the narrowly opted-in desktop exception, while retaining the default and web rules.

## Required proof before enabling the feature

- [x] Review #196's identity/revision design first (#209). Recovery must never serialize its
      writable capabilities or change original-file behavior.
- [x] Pure generation/epoch and bounded-admission tests, with an old writer completing
      after disable, discard, Save, Save Copy and reader/workspace transitions
      (`tests/recovery-policy.test.ts`, R2; `tests/recovery-writer.test.ts`, R3).
- [ ] Real native filesystem fault injection: corrupt/truncated manifests and payloads,
      length/hash mismatch, unknown versions, reparse paths, disk full, denied deletion,
      interruption before/after manifest commit, and restart during disable cleanup. Done in
      Rust tests (`recovery_tests.rs`, R1; `commands/recovery.rs`, R3) except a real disk-full
      run, which R5 covers on Windows.
- [ ] Actual Windows two-process crash/restart tests with exact Unicode source bytes,
      first-run on with the notice, turning off, restore/discard, repeated restore, cleanup and
      uninstall (R5).
- [ ] Observe steady-state CPU, input latency, source-copy/retained memory and disk
      bytes on #202's workloads; preserve reader startup and use #169 for whole-process
      representative hardware acceptance.
- [x] Coordinate `AGENTS.md`, `CLAUDE.md`, implementation/native/privacy contracts,
      agent index and Windows guide (R3). Exact-head CI and independent review per PR.

R3 adds the disk persistence this contract describes and R4 the restore UX. Keep #197 open until
the remaining checks above (R5) are complete.
