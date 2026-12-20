# Crash recovery and session restore: implementation plan

Status: **R1 (native store, `src-tauri/src/recovery.rs`), R2 (pure admission policy, `src/desktop/recovery/policy.ts`) and R3 (setting, notice, Tauri commands, lock and writer) landed. On Windows the app keeps copies of unsaved edits while the setting is on (the default); restoring them (R4) is next.**
Issue [#197](https://github.com/Chris0Jeky/MDviewer/issues/197). Prepared 2026-12-20
against main `57bef69`.

[RECOVERY.md](RECOVERY.md) stays the reviewed contract (merged in #209): the setting,
storage bounds, write coalescing, lifetime/deletion table, trust boundaries and the
proof gates. This plan does not restate or change it. It does three things the
contract could not do when it was written on 2026-11-05:

1. Reconcile it with what has shipped since: owned Save/Save As ([FILE_LIFECYCLE.md](FILE_LIFECYCLE.md),
   #196, companion push S1a/S1b), path-only session restore (#305), live reload of
   changed files, and PDF tabs.
2. Cut the work into slices, each one reviewable on its own, with the first slice and
   its tests spelled out.
3. List the choices only the owner can make.

Where this plan and RECOVERY.md disagree, RECOVERY.md wins until a reviewed PR changes it. R3 rewrote RECOVERY.md's user contract with the owner's decisions.

## What exists today

| Capability | State on Windows | What survives a crash |
| --- | --- | --- |
| Session restore (#305) | Shipped, on by default, command **Reopen last session on launch**. `library.json` keeps the open bound files' paths only. | The files as they are on disk. |
| Undo Close (IMPLEMENTATION_SPEC §13) | Shipped, memory only, latest close. | Nothing. |
| Owned Save / Save As (#196) | Shipped. `documents.ts` save returns `saved` or `saved-newer-edits` against the captured text. | Whatever was saved. |
| Unsaved and untitled text | Before R3: memory only. Since R3: copied to `recovery/` while the setting is on (the default). | Before R3, nothing. Since R3, the last copy, but nothing offers it until R4. |

So "session restore" for saved files is done. The gap #197 covers is unsaved text: new
documents, and edits on top of a reopened file.

## The contract in one screen

Only a summary; RECOVERY.md has the authoritative text.

- **What is snapshotted:** the source text and display name of each open text document
  with unsaved edits. Clean documents, PDFs, positions, undo history, bindings and paths
  are not snapshotted.
- **Where:** one Rust-owned directory under this Windows account's local application
  data, beside `library.json`, with random file names and a versioned manifest.
- **How often:** after 1 s idle, no more than once per 5 s, at least every 30 s while
  typing continues. One writer and one pending latest state.
- **Limits:** 32 documents, 25,000,000 source bytes per generation, 80 MiB on disk.
- **Setting:** **Keep local recovery copies**. The contract drafted it off by default.
  The owner decided on 2026-12-20 that it is **on by default** with a one-time notice
  (see [Owner decisions](#owner-decisions-2026-12-20)). While it is off, no recovery code
  runs and no document bytes are written.
- **Privacy:** local only, never on the network or in telemetry. No paths or tokens are
  stored. A clean exit leaves only entries the user has not yet decided on from an earlier
  crash; turning the setting off deletes the directory and verifies the deletion.
- **Restore:** the user chooses at start-up. A restored copy opens as a fresh, unbound,
  dirty document that needs Save As.

## Reconciliation with what shipped

### Identity

The in-memory document `key` (`nextDocumentKey`, `session.ts`) is process-scoped, and
the native binding token is a per-window capability that must never be serialized
(FILE_LIFECYCLE "Ownership and bounded state").

- Each recoverable document gets a third identity: a random recovery id. It is created
  the first time the document is admitted to recovery and kept in memory next to the
  document's `key` until that document is closed.
- The manifest stores the recovery id, the display name, the source length and digest,
  and the time of the last successful snapshot. Nothing else.

### Save

`documents.ts` already reports the result against the captured text:

| Save result | Recovery action |
| --- | --- |
| `saved` (text equals what was written) | Delete that document's entry in the next committed generation. |
| `saved-newer-edits` (typed during the save) | Keep the entry; the next coalesced snapshot replaces it with the newer text. |
| Save Markdown (copy) or a PDF export | No change. They do not adopt a binding or clear the dirty baseline. |
| `stale` (the document moved on or closed during the save) | No change from the save; the document's own close or edit transitions apply. |
| Save conflict (external change) | No change; the editor text stays recoverable. |

A snapshot admitted before the save but finishing after it must not bring back an entry
the save removed. The document generation in RECOVERY.md handles this: the save bumps
it, and a late completion with an older generation is discarded.

### Session restore after a crash

Session restore reopens bound file `notes.md` from disk at launch. Recovery then offers
"notes.md, unsaved edits from 14:32". Recovery stores no path, so the app cannot tell
these are the same document.

- Proposed default: show them as two documents. The recovered copy opens beside the
  reopened file with the title `notes.md (recovered)`, unbound and dirty.
- Comparing the two is the user's job, possibly helped later by a diff command. This
  keeps the no-paths rule.
- Owner decision 3 (2026-12-20) confirmed this: two documents, no paths or path-derived
  tokens stored.

Order at start-up: session restore runs first, as today, and does not wait for recovery.
Recovery discovery runs asynchronously afterwards and only shows the offer. Reader
startup stays as lazy as today.

### Live reload of a changed file

Live reload applies only to clean documents, and clean documents have no recovery
entry. A dirty document whose file changed on disk keeps its editor text, so recovery
keeps snapshotting it as usual. The snapshot never records the disk version.

### Undo Close and discard

- Closing a dirty document after the discard confirmation deletes its entry (RECOVERY.md
  lifetime table).
- Undo Close brings back a dirty document whose entry was deleted. It is admitted again
  at once, under a new recovery id and the normal coalescing bounds, without waiting for
  another edit. Otherwise text that is only read or compared after Undo Close would stay
  unprotected until the next keystroke. Undo Close of a clean document admits nothing.

### Clean exit

- The existing exit guard stays: the `beforeunload` handler in `src/desktop/main.ts`
  holds the close while there is unsaved work.
- When the process ends normally, every open document is either saved or explicitly
  discarded. The exit path removes the entries of this run's documents in a final
  committed generation and waits up to a bound, proposed 2 s, for that to finish.
- Entries still undecided in the **Recovered work** panel (from an earlier crash, neither
  restored nor discarded) are carried into that final generation unchanged. The exit
  guard does not track them, so a clean exit is not a decision about them; they are
  offered again at the next launch, under RECOVERY.md's explicit-cleanup retention.
  Restored entries follow their open document.
- If deletion fails, the next launch says so and offers Retry deletion before admitting
  any new snapshot.

### Two processes

The app runs `tauri-plugin-single-instance`, so a second launch hands its arguments to
the first. Recovery does not rely on that alone. The writer takes an exclusive native
lock on the recovery directory. A process that cannot get the lock never writes or
deletes, and shows "Recovery paused: another MDviewer window holds it".

### Scope

- Markdown, plain text and the readable data kinds the editor can change are included.
- PDFs are excluded: they have no source text and no Save.
- The web/PWA is unchanged: no IndexedDB or OPFS content storage.

## Restore UX

- At launch, when valid entries exist, a non-modal **Recovered work** panel lists each
  entry. It shows the display name, the last snapshot time ("unsaved edits from 14:32")
  and the size.
- Actions are **Restore**, **Discard** and **Discard all**. They are reachable by
  keyboard, and focus returns to the reader after the last decision.
- Damaged or unknown-version entries are listed separately with **Discard**, and never
  opened.
- The panel uses the same pattern as the Undo Close offer
  ([DOCUMENT_RECOVERY_ACCESSIBILITY.md](DOCUMENT_RECOVERY_ACCESSIBILITY.md)): an
  always-mounted `role=status` announcement next to the offer, not inside a hidden row.
- Restore opens the copy as a new dirty tab and keeps the entry until a successful owned
  Save, Save As or an explicit Discard. A second crash during review therefore loses
  nothing.
- Entries older than seven days since their last snapshot are flagged on launch, with an
  offer to discard them. Nothing expires silently.
- The panel names the limit plainly: "Recovery keeps your edits up to the last snapshot,
  usually a few seconds before a crash. It is not a backup of the file."

## Failure modes

These are in addition to the RECOVERY.md table, for the seams above.

| Case | Behaviour |
| --- | --- |
| Crash during Save, before the native replace commits | The file is unchanged and the entry is still there; restore offers the edits. |
| Crash after the replace commits, before the entry is deleted | Both the saved file and the entry exist; the offer shows edits equal to the file. Proposed: an entry whose digest equals the reopened file's bytes is still offered, because recovery cannot pair them (see question 3). |
| Session restore cannot reopen the file (moved, deleted) | Unrelated to recovery; the recovered copy still restores as unbound text. |
| Disk full while snapshotting | Recovery pauses visibly; the previous valid generation and the editor text are kept. |
| Turning the setting off while a snapshot is in flight | The epoch is revoked first, so the late completion is discarded; the directory is deleted and the deletion verified. |
| A 25 MB document | Admitted up to the per-generation bound; above it, recovery for that document pauses with a notice instead of failing silently. |
| Lock held by a stuck process | Recovery stays paused; nothing is deleted from under the other process. |

## Slices

Each slice is its own PR: hard-class (src-tauri), driven by the main session, with a
second review lens.

1. **R1: native store, not reachable from the webview.** Described below.
2. **R2: pure admission policy in TypeScript.** Coalescing (1 s idle, 5 s minimum, 30 s
   maximum), epochs, document generations and the save/discard/close, Undo Close re-admission and
   clean-exit (carry undecided entries) transitions as a
   pure module with an injected clock. No I/O.
3. **R3: setting, notice and writer.** The setting, on by default, in Settings and the
   command palette, with the one-time notice (owner decisions 1 and 2), the Tauri
   commands, the lock, writer wiring behind the setting, and deletion on disable and on
   clean exit.
   - Ships together with the privacy and operating-contract updates (`AGENTS.md`,
     `CLAUDE.md`, IMPLEMENTATION_SPEC, `docs/WINDOWS_DESKTOP.md`, AGENT_INDEX), because
     this is the first slice that can write document bytes.
   - Owner questions 1 and 2 were decided on 2026-12-20; R3 is unblocked by them.
   - **Landed.** Native: `src-tauri/src/commands/recovery.rs` (`recovery_setting`,
     `recovery_start`, `recovery_stage`, `recovery_publish`; `recovery.json`; lazy lock;
     two-phase stage then publish guarded by an epoch and a stage id). Frontend:
     `src/desktop/recovery/writer.ts` (`RecoveryWriter`), wired in `src/desktop/main.ts`
     (More menu checkbox, palette commands, the notice in `desktop.html`, clean exit in
     the window's before-close). Assumption recorded: the desktop has no separate
     Settings screen, so "Settings" is the More menu, which holds the reader's settings.
   - **Follow-ups from R3**, tracked here until each lands:
     - Uninstaller question (owner decision 6). The standard Tauri NSIS uninstall page
       has an unticked **Delete the application data** checkbox that removes the whole
       app-data folder, `recovery\` included, but it does not name the recovery folder
       or say where it is. A custom uninstall page that asks about recovery by name is
       still to do.
     - Disk-full fault injection is not tested; a failed publish pauses recovery and is
       covered with an injected failure.
     - The QA state reset in `scripts/qa/run-all.ps1` now clears `recovery.json` and
       `recovery\`; it has not been run (no PowerShell in the agent container) and is
       checked on the next QA-account pass.
4. **R4: restore UX**, discovery and the seven-day flag. Until it lands, copies from a
   crash are carried unchanged into each new generation, never offered, and deleted only
   by turning the setting off.
5. **R5: two-process crash tests on Windows and measurement** on #202's workloads, then
   acceptance. These run under the QA account (AI-14) or in Sandbox, never on the
   owner's account (`docs/WINDOWS_DESKTOP.md` "Protect the owner's state").

### R1 in detail

**Scope**
- Add `src-tauri/src/recovery.rs`. It owns:
  - the manifest format (version, entries, lengths, SHA-256 digests, aggregate bounds);
  - writing a generation (temporary payloads, flush, then publish the manifest
    atomically through the existing `replace.rs` primitive or a sibling of it);
  - enumeration with bounded reads that do not trust the manifest's sizes;
  - deletion and verification of deletion;
  - the directory lock.
- No Tauri command, no capability entry and no frontend change. The module is
  exercised only by `cargo test`. The product therefore persists nothing after R1.

**Tests** (Rust unit tests on a temporary directory):
- Round trip: write a generation of three entries (one empty, one with Unicode and
  CRLF, one at a size bound), enumerate it, and get the exact bytes back.
- Atomic publish: stop after the payloads and before the manifest, and the previous
  generation is still the one enumerated. Stop after the manifest, and the new one is.
- Corrupt input: truncated manifest, truncated payload, length mismatch, digest
  mismatch, unknown version, duplicate ids, and a payload name outside the directory.
  Each is reported as damaged without allocating past the bound; other entries still
  enumerate.
- Bounds: 33 entries, 25,000,001 bytes, and the 80 MiB on-disk cap including temporary
  files. Each is refused before writing, and the previous generation is kept.
- Reparse and symlink: a junction or symlink inside the directory, or as the directory
  itself, is refused for reading and for deletion. On non-Windows CI this runs as a
  symlink test.
- Deletion: delete-all removes committed and temporary files and verifies an empty
  directory. A file held open makes the delete fail visibly rather than reporting
  success.
- Lock: a second lock attempt fails, and dropping the first lock releases it.
- Retention: never automatic. The module exposes snapshot times and never deletes on
  age.
- Measurement (recorded in the PR, not asserted): write and enumerate time for 1 MB and
  25 MB generations.

**Docs for R1:** AGENT_INDEX (new module), and the RECOVERY.md status line ("native
store landed, unreachable"). No privacy-contract change, because nothing can write in
the product yet.

## Owner decisions (2026-12-20)

The owner answered the seven open questions in a Q&A session on 2026-12-20. Where a
decision differs from RECOVERY.md, the decision wins and R3 updates RECOVERY.md with it.

1. **The exception is approved, on by default.** Crash recovery may write unsaved
   document text to this Windows account's local application data. The setting is on by
   default, for new installs and for upgrades. This replaces RECOVERY.md's "off by
   default", its "first-run off" proof item and its rule that a reinstall cannot enable
   recovery from an old settings file: recovery is on after any install unless the user
   turned it off. The rest of the contract is unchanged. While the setting is off, no
   recovery code runs and nothing is written. Turning it off deletes the directory and
   verifies the deletion. The web/PWA stores no content.
2. **Setting, wording and notice.** The switch lives in Settings and in the command
   palette. Because the setting starts on, nobody is asked first. Instead, a one-time,
   non-modal notice appears the first time a document has unsaved edits after the
   update. It never blocks typing, and it offers **Turn off** and **OK**. The notice and
   the setting's description use this sentence:
   "MDviewer will save copies of your unsaved edits to this Windows account so you can
   get them back after a crash. Anyone or anything that can read this account's files,
   including administrators and backup tools, could read them. Nothing is sent anywhere."
3. **Pairing: two documents, no paths.** A recovered copy opens beside the reopened file
   as `name (recovered)`, unbound and dirty. No path or path-derived token is stored.
4. **Retention: the seven-day reminder** from the contract. Undecided entries are flagged
   after seven days, and nothing is deleted automatically.
5. **Bounds: the draft numbers** (32 documents, 25,000,000 bytes per generation, 80 MiB
   on disk; 1 s / 5 s / 30 s) ship with R3. R5's measurements may change them.
6. **Uninstall asks.** The uninstaller asks whether to delete the recovery folder or keep
   it, and says where it is if kept.
7. **Readable data kinds are included.** The first release covers Markdown, plain text
   and every readable data kind the editor can change (JSON, JSON Lines, YAML, TOML, CSV,
   TSV).

## Verification for this draft

This is docs only. Links are checked by `npm run agent:check` (docs link checks run in
the unit suite). No behaviour changes, so there are no new tests here; R1 lists its own.
