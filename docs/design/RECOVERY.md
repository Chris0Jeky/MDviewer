# Optional desktop crash recovery design

Status: **shipped on Windows (R1 to R5): the app keeps copies of unsaved edits, on by default, and offers
them back after a crash. The real app is killed and restarted in the Windows Desktop workflow on every PR
([results](#what-r5-proved)). Still open: the QA charter in [ACCEPTANCE.md](../qa/ACCEPTANCE.md), Narrator
included, which needs the QA account (AI-14)**. The browser build has its own contract:
[WEB_RECOVERY.md](WEB_RECOVERY.md). Issue
[#197](https://github.com/Chris0Jeky/MDviewer/issues/197), depending on the reviewed
[file-lifecycle design](FILE_LIFECYCLE.md) in #196. Prepared 2026-11-05. Current
documents, latest-close recovery and session positions remain memory-only.

The identity, revocation, capacity and deletion contracts were independently
reviewed with #196 and merged in [#209](https://github.com/Chris0Jeky/MDviewer/pull/209),
commit `2aec9104c7f35f4ac230705e4ba6775e0ee3e7ec`. The slices and their reconciliation with
owned Save and session restore are in the [implementation plan](RECOVERY_IMPLEMENTATION_PLAN.md).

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
document bytes are written. Recovery is on after any install unless the user turned it off. When copies
exist, the uninstaller names the folder and asks whether to delete them; No, and any silent, passive or
update run, keeps them (`src-tauri/installer/hooks.nsh`).
The web app keeps its copies in the browser, with its own wording ([WEB_RECOVERY.md](WEB_RECOVERY.md)). Markdown, plain text and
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
temporary payloads, flush, then atomically publish its manifest last. An entry whose id and bytes did not
change keeps its payload file, and undecided entries are carried on without being read, so an untouched 20 MB copy
is not written again. Files that no manifest names
(a crashed or failed write) are removed before the disk cap is checked, never while the manifest is damaged or missing
or its flush failed. While it runs, the app remembers the number of the manifest it last read or wrote: one that is
gone or older was moved by another program, so recovery pauses and nothing is written or removed until the newest is back
or recovery is turned off. Beyond that, a program that moves this folder's files about while MDviewer runs is outside the
contract. Windows refuses to replace a manifest that any other program has open, even one that only reads it
(a virus scanner, a backup), so each step of a write that is refused (reading, creating, replacing) is tried again, for up to three
seconds in the stage and three in the commit. After that it fails visibly, the previous generation stands, and stderr
names the step and the system's error code. Turning recovery off ends such a wait at once, and its own deletion waits half
a second in all for held files. Closing the app also ends every wait, and everything after that, the final write
included, shares half a second, because the exit has two. Opening the lock file waits up to half a second. Retain the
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
lies. A file the system will not open now is not corruption: a copy in that state is kept until the user discards it, and without a readable manifest recovery pauses. Unknown versions or corruption produce a recoverable notice; do not execute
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
- [x] Real native filesystem fault injection: corrupt/truncated manifests and payloads,
      length/hash mismatch, unknown versions, reparse paths, disk full, denied deletion,
      interruption before/after manifest commit, and restart during disable cleanup.
      Rust tests (`recovery_tests.rs`, R1; `commands/recovery.rs`, R3), and a really full volume in
      the Windows Desktop workflow (R5).
- [x] Actual Windows two-process crash/restart tests with exact Unicode source bytes,
      first-run on with the notice, turning off, restore/discard, repeated restore, cleanup and
      uninstall (R5: `scripts/desktop-crash-recovery.mjs`, `scripts/test-desktop-uninstall.ps1`).
- [x] Observe steady-state CPU, input latency, source-copy/retained memory and disk
      bytes on #202's workloads; preserve reader startup and use #169 for whole-process
      representative hardware acceptance. Measured below on a hosted runner; representative hardware
      stays with #169.
- [x] Coordinate `AGENTS.md`, `CLAUDE.md`, implementation/native/privacy contracts,
      agent index and Windows guide (R3). Exact-head CI and independent review per PR.

## What R5 proved

`scripts/desktop-crash-recovery.mjs` ends the real app with `TerminateProcess`, checks the folder's bytes
without the app, then starts a second process. It runs on a hosted Windows runner on every PR, and ran in Windows
Sandbox, and refuses any account that is not throw-away. Nothing was run on the owner's account.

| Scenario | Checked |
| --- | --- |
| Crash, restore, discard | Exact Unicode bytes, the original file untouched, a second crash while the restored copy is open, discarded text never offered again, the one-time notice |
| Clean exit | This run's copies are gone; an undecided one from an earlier crash is unchanged |
| Turn off, and a turn-off that was cut short | The folder is gone and stays gone, also after a restart. The interruption is set up on disk between two runs, not by a kill |
| Page reload | The text is offered back |
| Seven crashes while 16 MB is being written | The earlier copy stands, no partial generation is offered, no leftovers pile up, copies keep working afterwards |
| Folder held by another process; unreadable `library.json`; damaged and missing copies | A visible pause and nothing changed, a working Retry for a held folder; good copies are offered, damaged ones counted |
| Full disk | The earlier generation stands, the editor keeps its text, Retry works once there is room (full `C:` in Sandbox, full 64 MB volume in the workflow) |
| Uninstall with the real installer | Silent keeps, No keeps, Yes deletes only the app's own files and nothing through a linked folder, no question without copies |

R5 found and fixed three defects, each with a test. The tests for the first and third were also run against the old
code and failed there; the second was measured before and after.

1. **Crashes during large writes stopped recovery.** Each one left its files behind. After five crashes with
   16 MB documents the folder was at its cap and every later copy was refused.
2. **Unchanged copies were written again each time.** Editing 10 kB beside an undecided 20 MB copy wrote 180 MB
   in 9 snapshots. It now writes 0.1 MB.
3. **The wrong reason was shown.** A refused copy said "could not be written" in place of the host's reason.

The review found a fourth: **a copy another program was holding counted as damaged**, so the next write left it
out and deleted it. It is now kept until the user discards it, and offered at the next launch that can read it.

### Cost while editing

Two runs on hosted Windows runners (22 Dec 2026, `--measure`): 12 bursts of 20 letters with a pause after each,
copies on and then off.

| Document | Key to frame, 95% (on / off) | CPU time (on / off) | Copies | Written |
| --- | --- | --- | --- | --- |
| 10 kB prose | 11.5 / 11.3 and 9.2 / 9.1 ms | 2.2 / 2.2 and 3.6 / 2.5 s | 9 | 0.1 MB |
| 100 kB with code, tables and diagrams | 23 / 23 and 34 / 33 ms | 15.5 / 15.5 and 32.2 / 33.2 s | 9 and 11 | 1 MB |
| 1 MB of the same mix | 485 / 414 and 642 / 590 ms | 101 / 83 and 179 / 107 s | 14 and 22 | 14 and 22 MB |
| 10 kB beside an undecided 20 MB copy | 11.2 and 9.3 ms | 2.1 and 2.9 s | 9 | 0.1 MB |

- Up to 100 kB, copies cost nothing that shows. Nothing is written in 20 idle seconds.
- Asking for a copy blocks typing for 11 ms at most, at 1 MB.
- At 1 MB the reader is slow without copies (over 0.2 s a key), and copies make a session with the same typing
  24% and 72% longer. The likely cause is extra redraws of the reader beside the editor, not the copy itself: a redraw
  takes seconds and starts a fixed 120 ms after a key, so a short delay between two keys lets another one in (one run
  counted 17 redraws with copies and 12 without). Tracked in
  [#202](https://github.com/Chris0Jeky/MDviewer/issues/202). The owner's limits and intervals stay as they are.

### Limits

- A restored copy of a file that had CRLF line ends or UTF-16 text is saved as UTF-8 with LF line ends. The
  original file keeps its own bytes unless you choose it in Save As.
- Text typed since the last copy is lost. A copy is taken after one second without typing, at least five
  seconds after the one before, and every 30 seconds while typing goes on.
- Discard takes effect with the next copy, about a second later: a crash before that offers the text once more.
- While `library.json` cannot be read, recovery is paused with a notice: it may have been turned off there.
- A program that blocks the deletion of a discarded copy delays it until the next copy, exit or start.
- Two Windows sessions of the same account share the folder. The recovery flags are read from `library.json`
  before each copy is written and before each library write, so turning recovery off in one holds in the other.
  While the other holds the folder, Turn off reports that the copies could not be deleted. The other deletes them
  when it would next write a copy, which also shows recovery as off there, or when it closes; if it is ended
  before that, the next start deletes them. While `library.json` cannot be read, the flags last read count.
  Two writes at the very same moment can still cross: the file has no lock between sessions.
- Power loss was not tested: ending a process does not lose data Windows has already accepted.
