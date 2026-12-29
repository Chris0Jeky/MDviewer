/**
 * What a person sees of crash recovery (#197): the one-time notice, the Recovered work panel and the
 * messages of a pause. The Windows shell, the web shell and the web app (`src/app/recovery.ts`) use
 * it with their own words; the writer decides, this only shows and asks.
 */
import type { RecoveryHost, RecoveryStatus } from "../native";
import { RecoveryWriter, recoveredName, type RecoveryCondition, type RecoveryDocument } from "./writer";

type PausedReason = Extract<RecoveryCondition, { kind: "paused" }>["reason"];
export interface RecoveryWords {
  /** The notice, also said when recovery is turned on. */
  sentence: string;
  /** What a copy is worth, in the panel. */
  limit: string;
  turnOff: string;
  on: string;
  off: string;
  notStored: string;
  deletionFailed: string;
  /** A copy whose Restore found nothing; `null` where nobody else can have taken it. */
  taken: string | null;
  /** The storage did not let Restore take the copy, which is still there. */
  refused: string;
  /** Said after `paused.full` while old copies are offered: they take up some of the room. */
  makeRoom: string | null;
  paused: Record<PausedReason, string>;
}

/** The owner-approved Windows wording (RECOVERY_IMPLEMENTATION_PLAN.md, owner decision 2). */
export const WINDOWS_WORDS: RecoveryWords = {
  sentence: "MDviewer will save copies of your unsaved edits to this Windows account so you can get them back after a crash. "
    + "Anyone or anything that can read this account's files, including administrators and backup tools, could read them. Nothing is sent anywhere.",
  limit: "Recovery keeps your edits up to the last copy, usually a few seconds before a crash. It is not a backup of the file.",
  turnOff: "Turn off",
  on: "Recovery copies are on.",
  off: "Recovery copies are off. None are kept.",
  notStored: "The preference could not be saved; it applies until MDviewer closes.",
  deletionFailed: "Some recovery copies could not be deleted, so recovery stays off. Turn it off again to retry.",
  taken: null,
  refused: "This recovered copy could not be read, so it was not opened. You can discard it.",
  makeRoom: null,
  paused: {
    locked: "Recovery paused: another MDviewer window holds it.",
    capacity: "Recovery paused: over the recovery limit (32 documents, 25 MB, 80 MB on disk). Your edits are still open; save them to keep them, then run \u201cRetry recovery copies\u201d.",
    full: "Recovery paused: no room for more copies. Your edits are still open; save them to keep them.",
    "write-failed": "Recovery paused: copies could not be written. Your edits are still open. Run \u201cRetry recovery copies\u201d to try again.",
    unavailable: "Recovery paused: the recovery folder cannot be read now. Your edits are still open; save them to keep them, or run \u201cRetry recovery copies\u201d.",
    "unknown-version": "Recovery paused: the copies were made by a newer MDviewer and are kept as they are.",
  },
};

export const WEB_WORDS: RecoveryWords = {
  sentence: "MDviewer keeps a copy of your unsaved text in this browser, so you can get it back after a reload or a crash. "
    + "Anyone who uses this browser could read it. A copy stays until you save the text or delete the copy, or the browser clears this site's data. Nothing is sent anywhere.",
  limit: "A copy holds your text up to a few seconds before MDviewer closed. It stays in this browser until you discard it, or restore it and save the text.",
  turnOff: "Turn off and delete",
  on: "Copies of unsaved text are on.",
  off: "Copies of unsaved text are off, and the ones in this browser are deleted.",
  notStored: "This browser could not store the choice; it applies until you close this tab.",
  deletionFailed: "This browser could not delete the copies of unsaved text. No new ones are made in this tab. Clear this site's data in the browser settings to remove them.",
  taken: "That copy was restored or deleted in another tab.",
  refused: "This browser would not open that copy now, perhaps because its storage is full. The copy is still here: free some space on this device, or discard a copy you do not need, then choose Restore again.",
  makeRoom: "Older copies are all still here and take up room: discard those you do not need under Recovered work, and copying goes on when there is room.",
  paused: {
    locked: "Unsaved text is not being copied now. Save it to keep it.",
    capacity: "Unsaved text is not being copied: it is over the limit for one tab (32 documents, 25 MB). It is still open; save it to keep it.",
    full: "Unsaved text is not being copied: there is no room for more copies in this browser (80 MB at most). It is still open; save it to keep it.",
    "write-failed": "Unsaved text is not being copied: this browser refused. It is still open; save it to keep it.",
    unavailable: "This browser does not let MDviewer keep copies of unsaved text. Save before you close or reload.",
    "unknown-version": "Unsaved text is not being copied: a newer MDviewer is open in this browser. Reload this page after saving.",
  },
};

export interface RecoveryUiOptions {
  host: RecoveryHost;
  words: RecoveryWords;
  /** The open text documents, or `null` while a mode transition owns them. */
  list: () => RecoveryDocument[] | null;
  report: (message: string) => void;
  /** The message on screen now, which may be another feature's: a shell has one place for all of them. */
  shown: () => string;
  /** Another action owns the documents: Restore waits. */
  busy: () => boolean;
  /** Open a copy as a new unsaved document and return its key; `null` when it was refused (and said so). */
  open: (doc: { name: string; text: string }) => string | null;
  /** After a restored document was adopted: show it. */
  opened?: () => void | Promise<void>;
  /** Where focus goes when the notice or the panel closes with focus inside. */
  focus: () => void;
  /** The setting or its state changed. */
  onChange?: () => void;
}

export interface RecoveryUi {
  readonly writer: RecoveryWriter;
  /** Copies wait for a decision and the panel was put away with Later. */
  readonly waiting: boolean;
  /** Show the panel again, with focus. */
  review(): void;
  /** Turn copies on or off, and say so. */
  turn(on: boolean): Promise<RecoveryStatus>;
}

function recoveredWhen(ms: number): string {
  const when = new Date(ms);
  const time = when.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  const today = new Date();
  if (when.toDateString() === today.toDateString()) return time;
  const year = when.getFullYear() === today.getFullYear() ? {} : { year: "numeric" } as const;
  return `${when.toLocaleDateString(undefined, { day: "numeric", month: "short", ...year })}, ${time}`;
}
function recoveredSize(bytes: number): string {
  return bytes < 1024 ? `${bytes} bytes` : bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
function button(label: string, className: string, name: string | null, run: () => void): HTMLButtonElement {
  const control = document.createElement("button");
  control.type = "button";
  control.className = className;
  control.textContent = label;
  if (name) control.setAttribute("aria-label", name);
  control.addEventListener("click", run);
  return control;
}

export function mountRecoveryUi(options: RecoveryUiOptions): RecoveryUi {
  const { words, report } = options;
  // The one-time notice: non-modal, never takes focus, stays until answered.
  const notice = document.createElement("div");
  notice.className = "recovery-notice";
  notice.setAttribute("role", "group");
  notice.setAttribute("aria-label", "Copies of unsaved text");
  notice.hidden = true;
  /*
   * Recovered work (RECOVERY_IMPLEMENTATION_PLAN.md "Restore UX"): a non-modal panel that offers the undecided
   * copies from an earlier run. Restore opens one as a new unsaved, unbound document; Discard and Discard all drop
   * them. The announcement is always mounted beside the panel, never inside a hidden row
   * (DOCUMENT_RECOVERY_ACCESSIBILITY.md).
   */
  const panel = document.createElement("section");
  panel.className = "recovered-work";
  panel.setAttribute("aria-labelledby", "recovered-work-title");
  panel.hidden = true;
  const announce = document.createElement("span");
  announce.className = "recovered-work-announce";
  announce.setAttribute("role", "status");
  announce.setAttribute("aria-atomic", "true");
  document.body.append(notice, panel, announce);

  /** What was said of the pause under way. In the browser one can end by itself, and its message must not stay behind. */
  let saidPause: string | null = null;
  const writer = new RecoveryWriter({
    host: options.host,
    list: options.list,
    onCondition: condition => {
      // Not over another message, such as a save that failed.
      if (options.host.browser && saidPause !== null && options.shown() === saidPause && (condition.kind === "on" || condition.kind === "off")) {
        report(condition.kind === "on" ? words.on : words.off);
      }
      if (condition.kind !== "paused") saidPause = null;
      // Recovery states are never silent: a pause or a failed deletion is reported.
      if (condition.kind === "deletion-failed") report(words.deletionFailed);
      else if (condition.kind === "paused") reportPause(condition.reason);
      if (condition.kind === "off") hideNotice();
      options.onChange?.();
    },
    onStillPaused: () => {
      // Its message may be gone (a shell clears it when it shows another document): a try that failed is not silent.
      if (writer.current.kind === "paused" && !options.shown()) reportPause(writer.current.reason);
    },
    onNotice: showNotice,
    onOffers: offersChanged,
  });

  function reportPause(reason: PausedReason): void {
    const message = [words.paused[reason], reason === "full" && writer.offers.length ? words.makeRoom : null].filter(Boolean).join(" ");
    // Not again while it is on screen: the offers can change many times during one pause.
    if (options.shown() === message) return;
    saidPause = message;
    report(message);
  }
  function hideNotice(): void {
    const hadFocus = notice.contains(document.activeElement);
    notice.hidden = true;
    notice.replaceChildren();
    // Removing a focused button drops focus to <body>; give it back to the document.
    if (hadFocus) options.focus();
  }
  function showNotice(): void {
    const text = document.createElement("span");
    text.className = "recovery-notice-text";
    text.textContent = words.sentence;
    notice.replaceChildren(text,
      button(words.turnOff, "recovery-notice-off", null, () => { void answer(true); }),
      button("OK", "recovery-notice-ok", null, () => { void answer(false); }));
    notice.hidden = false;
    // Filling a hidden region and showing it is not announced reliably; this one is always there.
    announce.textContent = words.sentence;
  }
  async function answer(turnOff: boolean): Promise<void> {
    hideNotice();
    await writer.answerNotice(turnOff);
    if (turnOff) report(writer.current.kind === "deletion-failed" ? words.deletionFailed : words.off);
  }

  let later = false;
  const putAway = new Set<string>();
  /** Another tab decided on something: what was put away with Later stays away, only something new shows the panel. */
  function offersChanged(): void {
    // With or without old copies to discard, but only where it stands: another message, such as a save that failed, stays.
    if (writer.full && saidPause !== null && options.shown() === saidPause) reportPause("full");
    if (!notice.hidden && writer.noticeAnswered) hideNotice(); // in another tab
    if (later && writer.offers.length && writer.offers.every(offer => putAway.has(offer.id))) return;
    renderPanel();
  }
  function clearPanel(): void {
    const hadFocus = panel.contains(document.activeElement);
    panel.hidden = true;
    panel.replaceChildren();
    if (hadFocus) options.focus();
  }
  function renderPanel(): void {
    const { offers, damaged } = writer;
    later = false;
    options.onChange?.();
    if (!offers.length && !damaged) { clearPanel(); return; }
    const hadFocus = panel.contains(document.activeElement);
    const title = document.createElement("h2");
    title.id = "recovered-work-title";
    title.textContent = "Recovered work";
    const intro = document.createElement("p");
    intro.className = "recovered-work-intro";
    intro.textContent = offers.length
      ? `MDviewer closed without saving ${offers.length === 1 ? "this document" : `these ${offers.length} documents`}. ${words.limit}`
      : words.limit;
    const list = document.createElement("ul");
    list.className = "recovered-work-list";
    for (const offer of offers) {
      const row = document.createElement("li");
      row.dataset.recoveryId = offer.id;
      const name = document.createElement("span");
      name.className = "recovered-work-name";
      name.textContent = offer.name;
      const detail = document.createElement("span");
      detail.className = "recovered-work-detail";
      detail.textContent = `Unsaved edits from ${recoveredWhen(offer.snapshotMs)}, ${recoveredSize(offer.bytes)}${offer.old ? ". Over a week old" : ""}`;
      if (offer.old) row.classList.add("recovered-work-old");
      row.append(name, detail,
        button("Restore", "recovered-work-restore", `Restore ${offer.name}`, () => { void restore(offer.id); }),
        button("Discard", "recovered-work-discard", `Discard ${offer.name}`, () => {
          writer.discard(offer.id);
          announce.textContent = `${offer.name} discarded.`;
        }));
      list.append(row);
    }
    const parts: Node[] = [title, intro, list];
    if (damaged) {
      const note = document.createElement("p");
      note.className = "recovered-work-damaged";
      note.textContent = `${damaged === 1 ? "One copy" : `${damaged} copies`} could not be read and will not be opened. `
        + (writer.held ? "Another program may be using a copy: what you do not discard is tried again at the next start. " : "");
      note.append(button("Discard", "recovered-work-discard-damaged", `Discard ${damaged === 1 ? "the copy" : "the copies"} that could not be read`, () => {
        writer.discardDamaged();
        // On Windows by the next generation written (a refused write is reported as a pause).
        announce.textContent = options.host.browser ? "Unreadable copies were removed."
          : "Unreadable copies will be removed the next time recovery saves.";
      }));
      parts.push(note);
    }
    const actions = document.createElement("div");
    actions.className = "recovered-work-actions";
    if (offers.length > 1) actions.append(button("Discard all", "recovered-work-discard-all", "Discard all recovered documents", () => {
      writer.discardAll();
      announce.textContent = "All recovered documents discarded.";
    }));
    actions.append(button(offers.length ? "Later" : "Close", "recovered-work-later", offers.length ? "Decide later; the copies are kept" : "Close", () => {
      // The entries stay undecided and are offered again at the next start.
      clearPanel();
      later = offers.length > 0;
      putAway.clear();
      for (const offer of offers) putAway.add(offer.id);
      options.onChange?.();
      announce.textContent = "Recovered work kept for later.";
    }));
    parts.push(actions);
    panel.replaceChildren(...parts);
    panel.hidden = false;
    // Keep keyboard users in the panel after a decision: the next row's Restore, else the panel's last action.
    if (hadFocus) (panel.querySelector<HTMLButtonElement>(".recovered-work-restore") ?? actions.querySelector<HTMLButtonElement>("button"))?.focus();
  }

  const restoring = new Set<string>();
  async function restore(id: string): Promise<void> {
    const wait = "Wait for the current action to finish, then choose Restore again.";
    if (options.busy()) { report(wait); return; }
    if (restoring.has(id)) return; // a second click while the first Restore reads
    restoring.add(id);
    let read: Awaited<ReturnType<RecoveryWriter["readOffer"]>>;
    try { read = await writer.readOffer(id); } finally { restoring.delete(id); }
    if (read === "refused") {
      // Asked again first: the storage may be gone for good (a newer MDviewer has it), which the pause then says.
      if (words.taken) await writer.refresh();
      if (writer.isOffered(id)) report(words.refused);
      return;
    }
    if (!read) {
      // Discarded, restored or turned off meanwhile: nothing to say. Otherwise it could not be read.
      if (writer.isOffered(id)) report(words.taken ?? "This recovered copy could not be read, so it was not opened. You can discard it.");
      if (words.taken) await writer.refresh();
      return;
    }
    if (options.busy()) { report(wait); return; }
    const doc = { name: recoveredName(read.name), text: read.text };
    const key = options.open(doc);
    if (!key) return;
    writer.adoptRestored(id, { key, text: doc.text });
    announce.textContent = `${doc.name} restored as a new unsaved document.`;
    await options.opened?.();
    // The last decision hid the panel before the render showed the document: focus it now.
    if (panel.hidden && (!document.activeElement || document.activeElement === document.body)) options.focus();
  }

  return {
    writer,
    get waiting() { return later; },
    review() {
      renderPanel();
      panel.querySelector<HTMLButtonElement>("button")?.focus();
    },
    async turn(on) {
      const status = await writer.setEnabled(on);
      if (status.state === "deletion-failed") report(words.deletionFailed);
      else if (status.state !== "unavailable") {
        const kept = status.persisted ? "" : ` ${words.notStored}`;
        report(status.enabled ? `${words.on} ${words.sentence}${kept}` : `${words.off}${kept}`);
      }
      options.onChange?.();
      return status;
    },
  };
}
