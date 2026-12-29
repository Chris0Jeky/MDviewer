/**
 * Recovery writer (#197, slice R3): drives the R2 admission policy against the open documents
 * and writes its generations through the native host (`commands/recovery.rs`).
 *
 * It never reads or stores a path or a token. It reconciles the open set (key, name, text,
 * dirty) against what it last saw, debounced, so the policy hears about edits, saves (a
 * document turning clean), closes (a key disappearing) and Undo Close (a key coming back
 * dirty) from one place. A mode transition (Read, Edit, PDF) reports no list at all, so a
 * transiently empty set never revokes recoverable work.
 *
 * A generation is staged natively (payloads written and flushed), then the policy decides
 * whether it is still current, and only then is it published or abandoned. On a clean exit the
 * final generation keeps only undecided entries from an earlier crash. While the setting is
 * off nothing here runs and nothing is written; turning it off deletes every copy natively.
 */
import { RecoveryPolicy, type RecoveryTicket } from "./policy";
import type { RecoveryEntryMeta, RecoveryHost, RecoveryStageDocument, RecoveryStatus } from "../native";

export interface RecoveryDocument {
  key: string;
  name: string;
  text: string;
  dirty: boolean;
  /** The key it had before it was closed, when Undo close brought it back. */
  from?: string;
}

/** An undecided entry from an earlier crash, offered by the Recovered work panel (R4). */
export interface RecoveryOffer extends RecoveryEntryMeta {
  /** Last snapshot more than seven days ago: flagged with an offer to discard, never expired. */
  old: boolean;
}

/**
 * The name a restored copy opens under (owner decision 3): `notes.md` → `notes (recovered).md`, keeping the
 * extension so a data file opens as its kind; a name that is only an extension gets `Untitled`; an
 * already-recovered name is kept as it is.
 */
export function recoveredName(name: string): string {
  const dot = name.lastIndexOf(".");
  const [base, ext] = dot >= 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
  if (base.endsWith(" (recovered)")) return name;
  return `${base || "Untitled"} (recovered)${ext}`;
}

/** Entries older than this since their last snapshot are flagged (owner decision 4). */
export const RECOVERY_REMINDER_MS = 7 * 24 * 60 * 60 * 1000;

/** What the shell shows: `paused` and `deletion-failed` are visible states, never silent. */
export type RecoveryCondition =
  | { kind: "off" }
  | { kind: "on" }
  | { kind: "paused"; reason: "locked" | "capacity" | "full" | "write-failed" | "unavailable" | "unknown-version" }
  | { kind: "deletion-failed" };

type PausedReason = Extract<RecoveryCondition, { kind: "paused" }>["reason"];

export interface RecoveryWriterOptions {
  host: RecoveryHost;
  /** The open text documents, or `null` while a mode transition owns them. */
  list: () => RecoveryDocument[] | null;
  now?: () => number;
  newId?: () => string;
  setTimer?: (run: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  /** Called on every change of condition (paused, off, deletion failed, on). */
  onCondition?: (condition: RecoveryCondition) => void;
  /** Called when a try to go on failed and the pause stays as it was. */
  onStillPaused?: () => void;
  /** Called once, the first time a document has unsaved edits while the notice is unanswered. */
  onNotice?: () => void;
  /** Called whenever the undecided entries (offers) or the damaged count change. */
  onOffers?: () => void;
}

/** Reconcile after this much quiet, and at least this often while edits keep coming. */
const SETTLE_MS = 300;
const SETTLE_MAX_MS = 1_000;

function utf8Length(text: string): number {
  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) { bytes += 4; index += 1; } else bytes += 3;
    } else bytes += 3;
  }
  return bytes;
}

function randomId(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
}

export class RecoveryWriter {
  private readonly host: RecoveryHost;
  private readonly list: () => RecoveryDocument[] | null;
  private readonly now: () => number;
  private readonly setTimer: (run: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private readonly onCondition: (condition: RecoveryCondition) => void;
  private readonly onStillPaused: () => void;
  private readonly onNotice: () => void;
  private readonly onOffers: () => void;
  private readonly policy: RecoveryPolicy;
  private offerList: RecoveryOffer[] = [];
  private damagedCount = 0;
  /** Copies on disk that could not be read at launch (held by another program): never dropped unasked. */
  private unreadable: string[] = [];
  /** Offers whose text is being read for Restore: a second Restore of one is refused. */
  private readonly reading = new Set<string>();

  private status: RecoveryStatus | null = null;
  private condition: RecoveryCondition = { kind: "off" };
  private readonly seen = new Map<string, { text: string; dirty: boolean }>();
  /** In the browser: the text a document has in its file, as opened or as last saved or downloaded (see {@link savedCopy}). */
  private readonly savedTexts = new Map<string, string>();
  /** The same for the documents closed last, by the key they had: Undo close can bring one back. */
  private closedTexts = new Map<string, string>();
  /** Restored or discarded in this run. The host lists them until the next write is on disk: never offered again.
   * By the time of their text: with a newer one, another tab restored the copy and went on writing. */
  private readonly decided = new Map<string, number | null>();
  /** The write under way, for {@link flush}. */
  private writing: Promise<void> | null = null;
  /** Copies of saved and closed documents being deleted, also for {@link flush}. */
  private ending: Promise<unknown> = Promise.resolve();
  private settleTimer: unknown = null;
  private settleSince = 0;
  private decideTimer: unknown = null;
  private noticeShown = false;
  private exiting = false;
  /** Counts deletions here and changes in other tabs: one during a write that then fails may have made the room it lacked. */
  private freed = 0;
  /** The bytes the last refused write held: less than that is worth another try. */
  private refusedBytes = 0;

  constructor(options: RecoveryWriterOptions) {
    this.host = options.host;
    this.list = () => {
      const docs = options.list();
      return docs && this.host.discard ? this.withoutSaved(docs) : docs;
    };
    this.now = options.now ?? Date.now;
    this.setTimer = options.setTimer ?? ((run, ms) => setTimeout(run, ms));
    this.clearTimer = options.clearTimer ?? (handle => clearTimeout(handle as ReturnType<typeof setTimeout>));
    this.onCondition = options.onCondition ?? (() => {});
    this.onStillPaused = options.onStillPaused ?? (() => {});
    this.onNotice = options.onNotice ?? (() => {});
    this.onOffers = options.onOffers ?? (() => {});
    this.policy = new RecoveryPolicy({ now: this.now, newId: options.newId ?? randomId, carriedApart: this.host.discard !== undefined });
    // Another tab may have made room.
    this.host.onChange?.(room => {
      this.freed += 1;
      if (this.stuck) void this.retry();
      // A status that failed once does not end the waiting for room.
      else if (!room || this.status?.state === "unavailable") void this.refresh();
    });
  }

  /** Whether the one-time notice was answered, here or in another tab. */
  get noticeAnswered(): boolean {
    return this.status?.noticeSeen === true;
  }

  /** Whether the setting is on (the folder may still be paused). */
  get enabled(): boolean {
    return this.status?.enabled ?? false;
  }

  get current(): RecoveryCondition {
    return this.condition;
  }

  /** Paused because the browser has no room for more copies, which discarding old ones can make. */
  get full(): boolean {
    return this.condition.kind === "paused" && this.condition.reason === "full";
  }

  /** In the browser: paused because a write or a deletion was refused, which any deletion that works can end. */
  private get stuck(): boolean {
    return this.host.discard !== undefined && this.condition.kind === "paused"
      && (this.condition.reason === "full" || this.condition.reason === "write-failed");
  }
  /** The browser deleted something: there may be room now. */
  private deleted(): void {
    this.freed += 1;
    if (this.stuck) void this.retry();
  }

  /** Undecided entries from an earlier crash, oldest snapshot first. */
  get offers(): readonly RecoveryOffer[] {
    return this.offerList;
  }

  /** Entries that could not be read at launch: never opened. All but {@link held} are dropped by the next generation. */
  get damaged(): number {
    return this.damagedCount;
  }

  /** How many of the damaged entries only could not be read now: kept on disk until discarded. */
  get held(): number {
    return this.unreadable.length;
  }

  /**
   * Read an offered entry's text for Restore. The caller opens it as a new unsaved document
   * and then calls {@link adoptRestored}; `null` if it can no longer be read, `"refused"` when the
   * storage would not do it now (a full disk) and the copy is still there.
   */
  async readOffer(id: string): Promise<{ name: string; text: string } | "refused" | null> {
    if (!this.isOffered(id) || this.reading.has(id)) return null;
    this.reading.add(id);
    try {
      const read = await this.host.read(id);
      // Discarded, restored or turned off while it was read: never open it.
      if (!this.isOffered(id)) return null;
      return read && typeof read.text === "string" ? read : null;
    } catch {
      return this.isOffered(id) ? "refused" : null;
    } finally {
      this.reading.delete(id);
    }
  }

  /** Whether `id` is still an undecided entry (offered, not restored or discarded). */
  isOffered(id: string): boolean {
    return this.policyOn() && this.offerList.some(offer => offer.id === id) && this.policy.undecided().includes(id);
  }

  /**
   * The offered entry now lives in the open document `key`: it stays on disk under the same
   * id until that document is saved or discarded, so a second crash during review loses nothing.
   */
  adoptRestored(id: string, doc: { key: string; text: string }): void {
    if (!this.policyOn()) return;
    // Only an entry still undecided is adopted as it is on disk; any other document is left to
    // reconcile, which admits it as new unsaved work, so it is never left unprotected.
    if (this.policy.undecided().includes(id)) {
      this.policy.restored(id, doc.key);
      this.seen.set(doc.key, { text: doc.text, dirty: true });
    }
    this.markDecided(id);
    this.dropOffers(new Set([id]));
  }

  /** Discard the damaged entries found at launch: the next generation leaves them out. */
  discardDamaged(): void {
    if (!this.policyOn() || this.damagedCount === 0) return;
    this.damagedCount = 0;
    // Through the policy, which also revokes a write in flight that still carries them.
    const ids = this.unreadable;
    this.unreadable = [];
    this.drop(ids, true);
    this.onOffers();
  }

  /** Discard one offered entry: the next generation leaves it out. */
  discard(id: string): void {
    if (!this.policyOn()) return;
    this.drop([id]);
    this.dropOffers(new Set([id]));
  }

  /** Discard every offered entry. */
  discardAll(): void {
    if (!this.policyOn()) return;
    // Offers only: a copy that could not be read was not among what the user saw.
    const ids = this.offerList.map(offer => offer.id);
    this.drop(ids);
    this.dropOffers(new Set(ids));
  }

  private forgetClosed(docs: readonly RecoveryDocument[] | null): void {
    if (!docs) return;
    const keys = new Set(docs.map(doc => doc.key));
    const closed = [...this.savedTexts].filter(([key]) => !keys.has(key));
    if (closed.length) this.closedTexts = new Map(closed);
    for (const [key] of closed) this.savedTexts.delete(key);
  }

  /** The documents, with one whose text is what its file holds (an edit undone, a download) as not unsaved. */
  private withoutSaved(docs: RecoveryDocument[]): RecoveryDocument[] {
    return docs.map(doc => {
      if (!doc.dirty) { this.savedTexts.set(doc.key, doc.text); return doc; }
      const file = doc.from && !this.savedTexts.has(doc.key) ? this.savedTexts.get(doc.from) ?? this.closedTexts.get(doc.from) : undefined;
      if (file !== undefined) this.savedTexts.set(doc.key, file);
      return this.savedTexts.get(doc.key) === doc.text ? { ...doc, dirty: false } : doc;
    });
  }

  /**
   * Nothing of these is kept. The next generation leaves them out; the browser deletes them at once, because
   * another tab could still offer them, and no generation touches what a closed tab left.
   */
  private drop(ids: readonly string[], damaged = false): void {
    for (const id of ids) {
      this.markDecided(id);
      // Through the policy, which also revokes a write in flight that still carries them.
      this.policy.discardCarried(id);
    }
    if (damaged && !this.host.discard) this.policy.rewrite();
    this.decide();
    if (!this.host.discard) return;
    const deleting = this.host.discard([...ids], damaged).catch(() => false);
    this.ending = Promise.all([this.ending, deleting]);
    void deleting.then(deleted => {
      if (deleted) { this.deleted(); return; }
      // Still there: say so, and offer them again.
      for (const id of ids) this.decided.delete(id);
      this.setCondition({ kind: "paused", reason: "write-failed" });
      void this.refresh();
    });
  }

  private markDecided(id: string): void {
    this.decided.set(id, this.offerList.find(offer => offer.id === id)?.snapshotMs ?? null);
  }

  /** What the host lists, without what was decided here since. */
  private undecided(status: RecoveryStatus): RecoveryStatus {
    return {
      ...status,
      entries: status.entries.filter(entry => !this.isDecided(entry)),
      unreadable: (status.unreadable ?? []).filter(id => !this.decided.has(id)),
    };
  }
  private isDecided({ id, snapshotMs }: RecoveryEntryMeta): boolean {
    return this.decided.has(id) && (this.decided.get(id) ?? snapshotMs) === snapshotMs;
  }
  /** What was discarded and is still listed goes from the disk with one more write (the browser deletes it itself). */
  private rewriteIfDecided(found: RecoveryStatus): void {
    if (this.host.discard) return;
    if (found.entries.some(entry => this.isDecided(entry)) || found.unreadable?.some(id => this.decided.has(id))) this.policy.rewrite();
  }

  private dropOffers(ids: ReadonlySet<string>): void {
    const before = this.offerList.length;
    this.offerList = this.offerList.filter(offer => !ids.has(offer.id));
    if (this.offerList.length !== before) this.onOffers();
  }

  private setOffers(entries: readonly RecoveryEntryMeta[], damaged: number): void {
    const undecided = new Set(this.policy.undecided());
    const now = this.now();
    this.offerList = entries
      .filter(entry => undecided.has(entry.id))
      .map(entry => ({ ...entry, old: now - entry.snapshotMs > RECOVERY_REMINDER_MS }))
      .sort((a, b) => a.snapshotMs - b.snapshotMs);
    this.damagedCount = damaged;
    this.onOffers();
  }

  /** Read the setting and the folder; when on, admit the dirty documents and carry earlier entries. */
  async start(): Promise<void> {
    const status = await this.host.status();
    // A host that answers nothing (an older native build) leaves recovery inert.
    if (status && typeof status === "object") this.apply(status);
  }

  /** Turn the setting on or off. Off revokes in memory first, then deletes natively. */
  async setEnabled(enabled: boolean): Promise<RecoveryStatus> {
    if (!enabled) {
      this.policy.disable();
      this.cancelTimers();
    }
    const status = await this.host.set(enabled);
    this.apply(status);
    return status;
  }

  /** The one-time notice was answered: OK keeps recovery on, Turn off turns it off. */
  async answerNotice(turnOff: boolean): Promise<void> {
    // Off first: when that is not stored, the notice comes again next time rather than an answer that was lost.
    if (turnOff && !(await this.setEnabled(false)).persisted) return;
    if (this.status) this.status = { ...this.status, noticeSeen: true };
    await this.host.noticeSeen().catch(() => false);
  }

  /** Something may have changed (typing, a save, a close, a mode transition ending). */
  touch(): void {
    // Looked at now, not when it settles: a file edited right after it opened still has its own text known. Also
    // while recovery is off, so that turning it on again copies nothing that is in a file.
    if (this.host.discard) this.forgetClosed(this.list());
    if (!this.policyOn()) return;
    const now = this.now();
    if (this.settleTimer === null) this.settleSince = now;
    else this.clearTimer(this.settleTimer);
    const wait = Math.max(0, Math.min(SETTLE_MS, this.settleSince + SETTLE_MAX_MS - now));
    this.settleTimer = this.setTimer(() => { this.settleTimer = null; this.reconcile(); }, wait);
  }

  /**
   * The same text was saved as a file (a download, where the browser cannot save in place): its copy
   * goes, until the next edit.
   */
  savedCopy(text: string): void {
    for (const doc of this.list() ?? []) if (doc.dirty && doc.text === text) this.savedTexts.set(doc.key, text);
    this.touch();
  }

  /** Save wrote `text` to the file of the document `key`, which may have been edited meanwhile. */
  savedText(key: string, text: string): void {
    if (this.host.discard) this.savedTexts.set(key, text);
    this.touch();
  }

  /** Whether unsaved text is being copied now: also false while a Turn off is still under way. */
  get keeping(): boolean {
    return this.condition.kind === "on" && this.policyOn() && this.policy.active;
  }

  /** The page may be going away: write what is waiting now. Resolves to whether all unsaved text is stored. */
  async flush(): Promise<boolean> {
    await this.writeWaiting();
    return this.allStored;
  }
  /** Nothing typed, written or deleted is on its way to the store. */
  private get allStored(): boolean {
    return this.keeping && this.settleTimer === null && this.writing === null && this.policy.next().kind === "idle";
  }
  /** Before an accepted reload: like {@link flush}, and asks the host whether another tab changed anything meanwhile. */
  async secure(): Promise<boolean> {
    // Again when something was typed while the host was asked.
    for (let round = 0; round < 3; round += 1) {
      if (!(await this.flush())) return false;
      await this.refresh();
      if (this.allStored) return true;
      if (!this.keeping) return false;
    }
    return false;
  }
  private async writeWaiting(): Promise<void> {
    // A write under way may hold an older text, and the one that follows it too: until nothing waits.
    for (let round = 0; round < 5; round += 1) {
      if (!this.policyOn()) return;
      if (this.settleTimer !== null) { this.clearTimer(this.settleTimer); this.settleTimer = null; }
      this.reconcile();
      await this.ending;
      if (!this.policyOn() || this.list() === null) return;
      const ticket = this.policy.begin(true);
      if (ticket) this.run(ticket);
      if (!this.writing) return;
      await this.writing;
    }
  }
  private run(ticket: RecoveryTicket): void {
    const writing: Promise<void> = this.write(ticket).finally(() => {
      if (this.writing === writing) this.writing = null;
      this.decide();
    });
    this.writing = writing;
  }

  /** Another tab changed the setting or decided on a copy: ask the host again. */
  async refresh(): Promise<void> {
    if (this.exiting || !this.status) return;
    const found = await this.host.status().catch(() => null);
    if (!found || this.exiting) return;
    if (!this.policyOn() || !found.enabled || found.state !== "ready" || found.epoch !== this.status.epoch) { this.apply(found); return; }
    const status = this.undecided(found);
    this.status = status;
    this.unreadable = status.unreadable ?? [];
    const left = new Set([...status.entries.map(entry => entry.id), ...this.unreadable]);
    this.policy.decidedElsewhere(this.policy.undecided().filter(id => !left.has(id)));
    this.policy.discovered(status.entries.map(entry => ({ recoveryId: entry.id, bytes: entry.bytes })));
    this.setOffers(status.entries, status.damaged);
    this.rewriteIfDecided(found);
    this.decide();
  }

  /**
   * The app is closing after its exit guard (every document saved or discarded): write the final
   * generation, which keeps only undecided entries from an earlier crash.
   */
  async finalize(): Promise<void> {
    if (this.exiting) return;
    this.exiting = true;
    this.cancelTimers();
    // Do not wait for a write in flight (a large one could outlast the close): the final
    // ticket supersedes it in the policy, and the host refuses any ordinary stage after the
    // final one, so it can never land afterwards and bring this run's text back.
    const ticket = this.policy.cleanExit();
    if (!ticket || !this.status) return;
    await this.write(ticket);
  }

  private policyOn(): boolean {
    return !this.exiting && this.status?.enabled === true && this.status.state === "ready";
  }

  private apply(found: RecoveryStatus): void {
    // Turned off and on again in another tab, perhaps unseen: what this tab had stored is gone, so it starts over.
    if (this.host.discard && this.status && found.epoch !== this.status.epoch) this.policy.disable();
    const status = this.undecided(found);
    this.status = status;
    this.unreadable = status.unreadable ?? [];
    if (!status.enabled) {
      this.policy.disable();
      this.seen.clear();
      this.cancelTimers();
      this.setOffers([], 0);
      this.setCondition(status.state === "deletion-failed" ? { kind: "deletion-failed" } : { kind: "off" });
      return;
    }
    if (status.state === "deletion-failed") {
      // Turned back on while copies from an earlier turn-off could not be deleted.
      this.setCondition({ kind: "deletion-failed" });
      return;
    }
    if (status.state !== "ready") {
      this.cancelTimers();
      this.setOffers([], 0); // Neither Restore nor Discard could be carried out: Retry shows them again.
      this.setCondition({ kind: "paused", reason: status.state === "locked" ? "locked" : "unavailable" });
      return;
    }
    const open = this.list() ?? [];
    // Back after a pause: what is tracked stays, and reconcile below admits what was opened or typed meanwhile.
    const resumed = this.policy.active;
    if (!resumed) {
      this.seen.clear();
      for (const doc of open) this.seen.set(doc.key, { text: doc.text, dirty: doc.dirty });
    }
    this.policy.resume();
    this.policy.enable(open.map(doc => ({ key: doc.key, dirty: doc.dirty, bytes: utf8Length(doc.text) })));
    // The size of an unreadable copy is unknown here; the host counts it against the limits.
    this.policy.discovered([...status.entries.map(entry => ({ recoveryId: entry.id, bytes: entry.bytes })),
      ...this.unreadable.map(id => ({ recoveryId: id, bytes: 0 }))]);
    this.setOffers(status.entries, status.damaged);
    this.setCondition({ kind: "on" });
    this.maybeNotice(open);
    this.rewriteIfDecided(found);
    if (resumed) this.reconcile(); else this.decide();
  }

  private reconcile(): void {
    if (!this.policyOn()) return;
    const open = this.list();
    if (!open) return; // a mode transition owns the documents; try again when it ends
    const keys = new Set<string>();
    for (const doc of open) {
      keys.add(doc.key);
      const before = this.seen.get(doc.key);
      // Same object first: an unchanged document costs nothing.
      if (before && before.dirty === doc.dirty && (before.text === doc.text)) continue;
      this.seen.set(doc.key, { text: doc.text, dirty: doc.dirty });
      if (!before && !doc.dirty) continue;
      if (!doc.dirty) this.ended(doc.key);
      this.policy.changed(doc.key, { dirty: doc.dirty, bytes: doc.dirty ? utf8Length(doc.text) : 0 });
    }
    for (const key of [...this.seen.keys()]) {
      if (keys.has(key)) continue;
      this.seen.delete(key);
      this.ended(key);
      this.policy.closed(key);
    }
    this.forgetClosed(open);
    this.maybeNotice(open);
    if (this.condition.kind === "paused") this.resumeIfSmaller(open);
    this.decide();
  }

  /** Shortened, saved or closed since a write was refused for its size, or while it was under way: it may fit now. */
  private resumeIfSmaller(open: readonly RecoveryDocument[] | null): void {
    if (this.host.discard && open && this.refusedBytes
      && open.reduce((sum, doc) => doc.dirty ? sum + utf8Length(doc.text) : sum, 0) < this.refusedBytes) this.policy.resume();
  }

  /**
   * Saved or closed: the browser deletes its copy at once, so neither a reload nor text over the limit brings it
   * back. The next generation leaves it out as well, here and on Windows.
   */
  private ended(key: string): void {
    const id = this.policy.recoveryIdOf(key);
    if (!id || !this.host.discard) return;
    const deleting = this.host.discard([id], false).catch(() => false);
    this.ending = Promise.all([this.ending, deleting]);
    void deleting.then(deleted => { if (deleted) this.deleted(); });
  }

  private maybeNotice(open: readonly RecoveryDocument[]): void {
    if (this.noticeShown || !this.status || this.status.noticeSeen || !open.some(doc => doc.dirty)) return;
    this.noticeShown = true;
    this.onNotice();
  }

  private decide(): void {
    if (this.decideTimer !== null) { this.clearTimer(this.decideTimer); this.decideTimer = null; }
    // Off or not available: nothing is written until that changes. Closing: only the final generation is.
    if (!this.policyOn()) return;
    const decision = this.policy.next();
    switch (decision.kind) {
      case "due": {
        // A mode transition owns the documents: their text is not readable now, and an empty
        // set would publish a generation without them. Wait; the transition's end touches.
        if (this.list() === null) {
          this.decideTimer = this.setTimer(() => { this.decideTimer = null; this.decide(); }, SETTLE_MS);
          return;
        }
        const ticket = this.policy.begin();
        if (ticket) this.run(ticket);
        return;
      }
      case "wait":
        this.decideTimer = this.setTimer(() => { this.decideTimer = null; this.decide(); }, Math.max(0, decision.at - this.now()));
        return;
      case "paused":
        // The write that failed already said why (over a limit, a newer build's folder): the policy
        // only knows that it failed, and must not replace that reason with a vaguer one.
        if (decision.reason === "write-failed" && this.condition.kind === "paused") return;
        this.setCondition({ kind: "paused", reason: decision.reason });
        return;
      default:
        if (this.condition.kind === "paused" && decision.kind === "idle") this.setCondition({ kind: "on" });
    }
  }

  /** Stage, ask the policy, then publish or abandon. Never throws. */
  private async write(ticket: RecoveryTicket): Promise<void> {
    const status = this.status;
    if (!status) return;
    // decide() admits a ticket only while the documents are listed, and calls this at once.
    const open = new Map((this.list() ?? []).map(doc => [doc.key, doc]));
    const documents: RecoveryStageDocument[] = [];
    for (const entry of ticket.documents) {
      const doc = open.get(entry.key);
      if (!doc) continue; // closed while admitted: the next generation drops it
      documents.push({ id: entry.recoveryId, name: doc.name, snapshotMs: ticket.at, text: doc.text });
    }
    const { freed } = this;
    const refused = (reason: PausedReason): void => {
      this.refusedBytes = documents.reduce((sum, doc) => sum + utf8Length(doc.text), 0);
      if (this.setCondition({ kind: "paused", reason }) === "same") this.onStillPaused();
      if (this.stuck && this.freed !== freed) void this.retry();
      else this.resumeIfSmaller(this.list()); // Each try holds less than the one before, so this ends.
    };
    let staged;
    try {
      staged = await this.host.stage(status.epoch, documents, ticket.carried, ticket.final);
    } catch {
      staged = { outcome: "failed" as const };
    }
    // Off can also come from another Windows session; stale there only means that this app is closing.
    if (staged.outcome === "refused" && (staged.code === "off" || (staged.code === "stale" && this.host.onChange))) {
      return this.overtaken(ticket, true);
    }
    if (staged.outcome !== "staged") {
      // An ordinary write overtaken by the clean exit is refused by design: not a failure.
      if (this.policy.complete(ticket, "failed") === "stale" && this.exiting) return;
      refused(staged.outcome === "refused" && (staged.code === "capacity" || staged.code === "full" || staged.code === "unknown-version")
        ? staged.code : "write-failed");
      return;
    }
    const verdict = this.policy.complete(ticket, "ok");
    let committed;
    try {
      committed = await this.host.commit(staged.stage, verdict === "committed");
    } catch {
      committed = { outcome: "failed" as const };
    }
    if (verdict !== "committed") return;
    if (committed.outcome === "published") {
      this.refusedBytes = 0;
      // Not when a status asked meanwhile says it is unavailable: that pause ends with Retry.
      if (this.condition.kind === "paused" && this.policyOn()) this.setCondition({ kind: "on" });
      return;
    }
    if (committed.outcome === "stale" && this.host.onChange) return this.overtaken(ticket, false);
    // Overtaken by the clean-exit generation (the host keeps that one): not a failure.
    if (this.exiting && !ticket.final) return;
    // Not on disk (or not durably): the previous generation stands, so this one, removals
    // included, is pending again behind a visible pause until Retry.
    this.policy.notPublished(ticket);
    refused(committed.outcome === "full" ? "full" : "write-failed");
  }

  /** Another tab or Windows session changed the setting while this was written: nothing was stored, and nothing failed. */
  private async overtaken(ticket: RecoveryTicket, open: boolean): Promise<void> {
    if (open) this.policy.complete(ticket, "failed"); else this.policy.notPublished(ticket);
    this.policy.resume();
    // Closing: nothing here needs the answer, but asking makes the Windows host finish the deletion.
    if (ticket.final && !this.host.onChange) await this.host.status().catch(() => null);
    await this.refresh();
  }

  /**
   * Retry after a pause. A folder that was locked or unavailable at start is asked again
   * (the other window may have closed); a failed write is written again.
   */
  async retry(): Promise<void> {
    if (this.exiting) return;
    if (this.status?.enabled && this.status.state !== "ready") {
      const status = await this.host.status().catch(() => null);
      if (status && typeof status === "object") this.apply(status);
      return;
    }
    this.policy.resume();
    this.decide();
    // Over the limit of one tab: nothing was even tried.
    if (this.condition.kind === "paused" && this.policy.next().kind === "paused") this.onStillPaused();
    await (this.host.discard && this.refresh());
  }

  private cancelTimers(): void {
    if (this.settleTimer !== null) { this.clearTimer(this.settleTimer); this.settleTimer = null; }
    if (this.decideTimer !== null) { this.clearTimer(this.decideTimer); this.decideTimer = null; }
  }

  private setCondition(condition: RecoveryCondition): "same" | "changed" {
    const same = condition.kind === this.condition.kind
      && (condition.kind !== "paused" || (this.condition.kind === "paused" && condition.reason === this.condition.reason));
    this.condition = condition;
    if (!same) this.onCondition(condition);
    return same ? "same" : "changed";
  }
}

export { randomId, utf8Length };
