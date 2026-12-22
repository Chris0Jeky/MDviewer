# Unsaved text in the browser build: options

Status: **waiting for the owner's choice** (agent-hq inbox `mdviewer-web-recovery-20261222`). Nothing here is
built, and the browser build still stores no document text. Prepared 2026-12-22 against main `58d1fde` for
[#197](https://github.com/Chris0Jeky/MDviewer/issues/197). The Windows app is covered by
[RECOVERY.md](RECOVERY.md) and does not change.

## What happens today

Reloading the web app loses the unsaved text. Measured in Chromium 160 and Firefox 162: type into the editor,
reload, accept the browser's "leave this page?" question, and the text is gone. `localStorage`, `sessionStorage` and
IndexedDB held nothing of it before or after. The question is the only protection, and a crash of the browser or the
tab skips it.

This is by contract: `AGENTS.md` says the web build stores no document content. Changing that is a privacy promise on
a public site, so it is the owner's choice.

## Options

| | Survives | Text is kept | Effort |
| --- | --- | --- | --- |
| **A. Nothing** (today) | Nothing | Nowhere | None |
| **B. A copy in the tab** (`sessionStorage`) | Reload, and a tab the browser itself restores | Until the tab closes; other tabs do not see it, but duplicating the tab copies it | Small: one slice |
| **C. Copies in the browser** (IndexedDB) | Also closing the tab and restarting the browser | Until restored, discarded or turned off | Large: about the size of Windows R2 to R5 |
| **D. A file the user picks** (File System Access) | Everything the file survives | In the user's own file | Medium; Chromium only |

### A. Nothing

The promise stays as simple as it can be: no document text is stored. People keep losing text to a reload or a crash.

### B. A copy in the tab

- **Fits the problem.** The loss reported is on reload, and this is the storage made for one tab across reloads.
- **Size.** Both browsers took 5,242,308 characters, all documents and settings of the tab together. Above that the
  copy pauses with a visible message, as on Windows. One million characters took 9.7 ms to write in Chromium.
- **Reach.** A second tab opened on its own read nothing. A duplicated tab, or one the page itself opens,
  starts with its own copy (browser rule, not measured here). The browser deletes the copy when the tab closes,
  except that "Reopen closed tab" and session restore can bring it back. The browser may write it to its profile on
  disk.
- **Reuses** the admission policy (`src/desktop/recovery/policy.ts`), the notice and the **Recovered work** panel.
- **Does not** cover closing the tab, or a browser crash without session restore.

### C. Copies in the browser

The same promise as Windows. It also brings what Windows needed: bounds, damage checks, deletion that is verified, and
one writer at a time across tabs. The browser can evict the data without asking, so the message must say so. Text stays
on a shared computer after the tab is closed, which is the main argument against it on a public site.

### D. A file the user picks

No app-managed storage at all: the user chooses a file and the app keeps writing to it. Firefox and Safari do not offer
this. The browser host of the desktop shell already saves in place this way ([WEB_HOST.md](WEB_HOST.md)), so it helps
people who start from a file and not those who paste text and reload.

## Recommendation

**B, on by default with the same one-time notice and Turn off as Windows.** It fixes the reported loss with the
smallest change to the promise: "a copy stays in this tab until you close it". C can follow if people lose work by
closing tabs; B's policy and panel would be reused.

If the owner chooses B, the slice must:

1. Change the storage statements in `AGENTS.md`, `CLAUDE.md`, README "Privacy and usage data" and
   IMPLEMENTATION_SPEC in the same PR, and keep the text out of Pulseboard (`tests/pulse.test.ts`).
2. Keep text and display name only, never a file handle or path. A restored copy opens as new unsaved text.
3. Write nothing while turned off, and remove the copy on Turn off, on a clean document and on a confirmed discard.
4. Prove reload, a second tab, a full quota and Turn off in Chromium and Firefox.
