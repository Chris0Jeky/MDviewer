# Unsaved text in the browser

Status: **built, on by default** (owner decision 2026-12-22, agent-hq `mdviewer-web-recovery-20261222`: "In the
browser"). [#197](https://github.com/Chris0Jeky/MDviewer/issues/197). The Windows app has its own contract:
[RECOVERY.md](RECOVERY.md).

After a reload, a crash or a closed browser, MDviewer offers the unsaved text back. Nothing is restored without asking,
and nothing that is open is replaced.

## Contract

| | |
| --- | --- |
| Where | Both pages of the site: the web app (`/`) and the desktop web shell (`desktop.html`). They share one store. The embed keeps nothing |
| What | The text and display name of each document with unsaved text. Never a file handle, path or location |
| Unsaved means | Text that differs from the file it was opened from, or was typed, pasted or restored. A file that was only opened is not copied, and neither is the untouched sample |
| Limits | 32 documents and 25,000,000 bytes per open tab, 80 MiB for everything kept. Over a limit, or when the browser has no room, copying pauses with a message and every copy stays. Out of room, or after the browser refused a write or a deletion, it tries again by itself whenever a copy is deleted or becomes smaller in any tab, or the text that did not fit is shortened; else, and after the storage did not answer at all, with Try again |
| When it goes | At once when the text is saved or downloaded, the document is closed, the copy is discarded, or recovery is turned off |
| Expiry | None: a copy stays until its text is saved or it is deleted (the owner's choice: "until restored or deleted"). It is offered at every start; one over a week old is marked. Until 27 December 2026 copies expired 7 days after their tab was last open |
| Notice | Shown once, the first time there is unsaved text, and once more to who was told the 7 days, with **Turn off and delete** and **OK**. It never takes focus and never blocks typing |
| Off switch | **Turn off and delete** beside "Local session" in the web app's toolbar, and under **More** in the shell. It deletes every copy, in all tabs, and stays off |
| Sent anywhere | Never. No message between tabs carries text or a name |

A download counts as a save, because Firefox and Safari have no other way to save. If the person cancels the browser's
own download dialog, the page cannot know; the text is still open, and the next edit makes a new copy.

The browser's "leave this page?" question stays. A copy can be a few seconds old, off, or refused.

**Not covered.** Changes to a PDF. Text typed in the last seconds before a crash: a copy is made one second after typing stops, and at most
every five seconds. Browsers may delete a site's storage by themselves (Safari after 7 days of use
without a visit to the site), and MDviewer cannot tell that they did; private windows share theirs
and lose it when the last one closes.

## How it works

- **Store** (`src/desktop/hosts/web-recovery.ts`): IndexedDB `mdviewer.recovery.v1`, stores `copies` (id, owner, name, size,
  times), `texts` and `settings`. It implements the Windows `RecoveryHost` interface, so the admission policy and the writer
  (`src/desktop/recovery/`) are the same code on both.
- **Two tabs.** Each tab has a random id and holds a Web Lock of that name while it lives. The page gives it back when it is
  closed or left, and the browser does after a crash. Only copies whose tab is gone are offered, so two tabs with the same
  file keep one copy each and never touch the other's. Restore takes a copy over in one transaction, so two tabs cannot both
  restore it.
- **All or nothing.** Every change is one transaction that reads the setting first. A full disk leaves the previous copies,
  and nothing is written after any tab turned recovery off, also when it is turned on again meanwhile.
- **Who deletes what.** A write deletes only copies of its own tab. What a closed tab left goes by Discard or by Turn
  off, never by a write. Two open documents with exactly the same text end their copies together when one is downloaded: the
  text is in the file.
- **Versions.** Anything that changes the stored format raises the database version. Version 2 (27 December 2026) ended
  the expiry. An older MDviewer that is still open then cannot open the database: it pauses, says so, and never misreads or deletes what the newer one wrote. It cannot
  delete its own copy either: text saved in it afterwards is offered once more when its tab is closed. A damaged record is
  counted, never opened, and erased.
- **Storage that is blocked, full, missing or does not answer** (10 seconds, 30 for a change) pauses recovery with a message
  in the toolbar. Editing does not depend on it.
- **Screens** (`src/desktop/recovery/ui.ts`): the notice and the **Recovered work** panel, shared with Windows, with the
  web's own words (`WEB_WORDS`).

## Proof

- `tests/webhost-e2e/recovery-store.spec.ts`: the store alone, in Chromium and Firefox: tabs, claims, old copies, format change,
  damage, a full disk, turning off during a write.
- `tests/e2e/recovery.spec.ts`: the web app in Chromium: reload, a killed browser, two tabs with the same file, save, discard,
  turn off in one of two tabs, old copies, blocked and full storage.
- `tests/webhost-e2e/recovery.spec.ts`: the shell, in Chromium and Firefox.
- By hand, still to do: Safari, a phone, and a screen reader ([ACCEPTANCE.md](../qa/ACCEPTANCE.md)).

## The choice

The options put to the owner were: nothing; a copy in the tab only (`sessionStorage`, reload only); copies in the browser
(this one); and a file the person picks. The first loses text, the second loses it when the tab closes or the browser
crashes, and the last works in Chromium only and does not help someone who pasted text.
