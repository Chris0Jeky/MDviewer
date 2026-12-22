/**
 * Recovery admission policy (#197, slice R2 of docs/design/RECOVERY_IMPLEMENTATION_PLAN.md).
 *
 * Pure and synchronous: no I/O, no timers, no settings, nothing wired into the app. It
 * decides which documents belong in the next recovery generation and when that
 * generation is due. A later slice (R3) owns the native writer, the setting and the
 * consent; it asks `next()` when to call `begin()`, copies the listed documents' text,
 * writes the generation's temporary payloads, and then asks `complete()` whether to
 * publish the manifest. Only `committed` publishes; any other answer deletes the
 * temporaries and leaves the previous generation as the one enumerated.
 *
 * Time comes from an injected clock and recovery ids from an injected generator, so
 * every transition is deterministic under test.
 *
 * Contract: docs/design/RECOVERY.md (bounds, coalescing, lifetime table) and the
 * implementation plan's "Reconciliation" section (save results, Undo Close, clean exit).
 */

/** Proposed bounds from RECOVERY.md; R5 measurements may change them. */
export const RECOVERY_BOUNDS = Object.freeze({
  /** A snapshot is requested after this much idle time following a change. */
  idleMs: 1_000,
  /** Never more often than this after the previous committed generation. */
  minIntervalMs: 5_000,
  /** During continuous changes, no change waits longer than this. */
  maxWaitMs: 30_000,
  /** Documents (including undecided carried entries) per generation. */
  maxDocuments: 32,
  /** UTF-8 source bytes per complete generation. */
  maxGenerationBytes: 25_000_000,
});

export type RecoveryBounds = typeof RECOVERY_BOUNDS;

/** `documents.ts` SaveCompletion; Save Markdown copies and conflicts never reach the policy. */
export type SaveResult = "saved" | "saved-newer-edits" | "stale";

export interface DocumentState {
  /** Whether the document has unsaved edits. */
  dirty: boolean;
  /** UTF-8 byte length of its source. */
  bytes: number;
}

/** One document listed in a generation: the writer copies `key`'s text under `recoveryId`. */
export interface TicketDocument {
  key: string;
  recoveryId: string;
  generation: number;
  bytes: number;
}

/** A coherent generation to write. Undecided carried entries are kept as they are on disk. */
export interface RecoveryTicket {
  epoch: number;
  seq: number;
  at: number;
  documents: TicketDocument[];
  carried: string[];
  /** Set on the clean-exit generation; nothing may be admitted after it. */
  final: boolean;
}

export type RecoveryDecision =
  | { kind: "off" }
  | { kind: "idle" }
  | { kind: "busy" }
  | { kind: "paused"; reason: "capacity" | "write-failed" }
  | { kind: "wait"; at: number }
  | { kind: "due" };

/**
 * `committed`: publish this generation's manifest now. `paused`: the write failed.
 * `stale`: do not publish; delete its temporaries. A ticket is stale when recovery was
 * turned off or on again since `begin()`, when a document or carried entry in it was
 * saved, closed or discarded while it was being written (the next generation, already
 * pending, replaces it), or when the clean-exit generation was issued after it.
 */
export type CompleteResult = "committed" | "paused" | "stale";

interface Tracked {
  recoveryId: string;
  generation: number;
  bytes: number;
}

interface Carried {
  bytes: number;
}

export interface RecoveryPolicyOptions {
  now: () => number;
  newId: () => string;
  bounds?: RecoveryBounds;
  /** Carried entries are not part of a generation (the browser), so they do not count against its bounds. */
  carriedApart?: boolean;
}

export class RecoveryPolicy {
  private readonly now: () => number;
  private readonly newId: () => string;
  private readonly bounds: RecoveryBounds;
  private readonly carriedApart: boolean;

  private enabled = false;
  private epoch = 0;
  private seq = 0;
  private exiting = false;
  private writeFailed = false;
  private inFlight: RecoveryTicket | null = null;
  /** Recovery ids saved, closed or discarded while `inFlight` was being written. */
  private readonly revoked = new Set<string>();

  private readonly docs = new Map<string, Tracked>();
  private readonly carried = new Map<string, Carried>();

  /** Something differs from the last committed generation. */
  private pending = false;
  private firstPendingAt = 0;
  private lastChangeAt = 0;
  private lastCommitAt = Number.NEGATIVE_INFINITY;

  constructor(options: RecoveryPolicyOptions) {
    this.now = options.now;
    this.newId = options.newId;
    this.bounds = options.bounds ?? RECOVERY_BOUNDS;
    this.carriedApart = options.carriedApart ?? false;
  }

  get currentEpoch(): number {
    return this.epoch;
  }

  /** The recovery id a document is tracked under, if any (for tests and the writer). */
  recoveryIdOf(key: string): string | undefined {
    return this.docs.get(key)?.recoveryId;
  }

  /** Undecided entries from an earlier crash, in discovery order. */
  undecided(): string[] {
    return [...this.carried.keys()];
  }

  /** Opted in and not closing: documents and carried entries are tracked. */
  get active(): boolean {
    return this.enabled && !this.exiting;
  }

  /**
   * Opt in. A new epoch rejects any completion from before; the documents that are
   * already dirty are admitted at once, under the normal coalescing bounds.
   */
  enable(open: ReadonlyArray<{ key: string } & DocumentState> = []): void {
    if (this.enabled || this.exiting) return;
    this.enabled = true;
    this.epoch += 1;
    this.writeFailed = false;
    for (const doc of open) if (doc.dirty) this.track(doc.key, doc.bytes, true);
  }

  /**
   * Opt out. The epoch is revoked first, so an in-flight write that completes later is
   * stale. The writer must delete every committed and temporary file (RECOVERY.md).
   */
  disable(): { deleteAll: true } {
    this.enabled = false;
    this.epoch += 1;
    this.inFlight = null;
    this.revoked.clear();
    this.docs.clear();
    this.carried.clear();
    this.pending = false;
    this.writeFailed = false;
    return { deleteAll: true };
  }

  /** Entries found on disk at launch that the user has not yet restored or discarded. */
  discovered(entries: ReadonlyArray<{ recoveryId: string; bytes: number }>): void {
    if (!this.enabled || this.exiting) return;
    const open = new Set([...this.docs.values()].map(doc => doc.recoveryId));
    for (const entry of entries) {
      if (!this.carried.has(entry.recoveryId) && !open.has(entry.recoveryId)) this.carried.set(entry.recoveryId, { bytes: entry.bytes });
    }
  }

  /**
   * The text of an open document changed: an edit, an undo back to the saved text, or a
   * live reload. Only dirty documents are tracked; a document that became clean leaves.
   */
  changed(key: string, state: DocumentState): void {
    if (!this.enabled || this.exiting) return;
    if (state.dirty) this.track(key, state.bytes, false);
    else this.untrack(key);
  }

  /** An owned Save or Save As finished (plan table "Save"). */
  saved(key: string, result: SaveResult): void {
    if (!this.enabled || this.exiting) return;
    // `saved-newer-edits`: the edit during the save already marked the document; the
    // next generation replaces its entry. `stale`: the document's own transitions apply.
    if (result === "saved") this.untrack(key);
  }

  /** A document closed: clean, or dirty after the user confirmed discarding it. */
  closed(key: string): void {
    if (!this.enabled || this.exiting) return;
    this.untrack(key);
  }

  /**
   * Undo Close brought a document back. A dirty one is admitted again at once under a new
   * recovery id, without waiting for another edit; a clean one admits nothing.
   */
  reopened(key: string, state: DocumentState): void {
    if (!this.enabled || this.exiting || !state.dirty) return;
    this.track(key, state.bytes, true);
  }

  /**
   * The user restored a carried entry into a new dirty document. Its entry is kept, under
   * the same recovery id, until an owned save or an explicit discard of that document.
   */
  restored(recoveryId: string, key: string): void {
    if (!this.enabled || this.exiting) return;
    const entry = this.carried.get(recoveryId);
    if (!entry) return;
    this.carried.delete(recoveryId);
    // Already on disk with this text: listed in the next generation, but not a change.
    this.docs.set(key, { recoveryId, generation: 0, bytes: entry.bytes });
  }

  /** Another tab decided on these carried entries: nothing is left here to keep or to delete. */
  decidedElsewhere(recoveryIds: Iterable<string>): void {
    for (const recoveryId of recoveryIds) this.carried.delete(recoveryId);
  }

  /** The user discarded one undecided carried entry. */
  discardCarried(recoveryId: string): void {
    if (!this.enabled || this.exiting) return;
    if (!this.carried.delete(recoveryId)) return;
    this.revoke(recoveryId);
    this.markChanged();
  }

  /**
   * Write a generation although nothing open changed: the user discarded the damaged entries
   * found at launch, which the next generation leaves out (and the store then collects).
   */
  rewrite(): void {
    if (!this.enabled || this.exiting) return;
    this.markChanged();
  }

  /** Retry after a failed write (disk full, access denied). */
  resume(): void {
    this.writeFailed = false;
  }

  /** What the writer should do now. */
  next(): RecoveryDecision {
    if (!this.enabled || this.exiting) return { kind: "off" };
    if (this.inFlight) return { kind: "busy" };
    if (this.writeFailed) return { kind: "paused", reason: "write-failed" };
    if (!this.pending) return { kind: "idle" };
    if (this.overCapacity()) return { kind: "paused", reason: "capacity" };
    const { idleMs, minIntervalMs, maxWaitMs } = this.bounds;
    const settle = Math.min(this.lastChangeAt + idleMs, this.firstPendingAt + maxWaitMs);
    const due = Math.max(this.lastCommitAt + minIntervalMs, settle);
    return this.now() >= due ? { kind: "due" } : { kind: "wait", at: due };
  }

  /** Admit the next generation; `null` unless `next()` is `due`, or `now` (the page may be going away) and only waiting. */
  begin(now = false): RecoveryTicket | null {
    const { kind } = this.next();
    if (kind !== "due" && !(now && kind === "wait")) return null;
    const ticket = this.ticket(false);
    this.inFlight = ticket;
    this.pending = false;
    return ticket;
  }

  /**
   * The writer finished a generation's payloads (`ok`) or could not (`failed`). Call it
   * before publishing the manifest: the answer says whether to publish.
   */
  complete(ticket: RecoveryTicket, outcome: "ok" | "failed"): CompleteResult {
    let revoked = false;
    if (this.inFlight?.seq === ticket.seq) {
      this.inFlight = null;
      revoked =
        ticket.documents.some((doc) => this.revoked.has(doc.recoveryId)) ||
        ticket.carried.some((recoveryId) => this.revoked.has(recoveryId));
      this.revoked.clear();
    }
    if (ticket.epoch !== this.epoch) return "stale";
    // The final generation superseded every earlier one, whatever order they finish in.
    if (this.exiting && !ticket.final) return "stale";
    if (ticket.final) return outcome === "ok" ? "committed" : "paused";
    if (outcome === "failed") {
      this.writeFailed = true;
      // The previous valid generation still stands; everything in this ticket is unwritten.
      this.markChanged(ticket.at);
      return "paused";
    }
    // The removal is already pending (untrack marked it), and with no commit here the
    // 5 s minimum still counts from the previous committed generation.
    if (revoked) return "stale";
    this.lastCommitAt = ticket.at;
    return "committed";
  }

  /**
   * A generation `complete` answered `committed` for could not be published (the manifest
   * rename failed or was not durable). The previous generation still stands on disk, so the
   * one that was meant to replace it, removals included, is pending again behind a pause.
   */
  notPublished(ticket: RecoveryTicket): void {
    if (ticket.final || ticket.epoch !== this.epoch || this.exiting) return;
    this.writeFailed = true;
    this.markChanged(ticket.at);
  }

  /**
   * The process is ending normally: the exit guard has made every open document saved or
   * discarded. The final generation drops this run's documents (restored ones included,
   * since they follow their open document) and carries undecided entries unchanged.
   * Nothing is admitted afterwards. The final ticket supersedes a generation still in
   * flight: that one completes `stale`, so it can never land after the final one and
   * bring this run's documents back.
   */
  cleanExit(): RecoveryTicket | null {
    if (!this.enabled || this.exiting) return null;
    this.docs.clear();
    const ticket = this.ticket(true);
    this.exiting = true;
    this.pending = false;
    return ticket;
  }

  private ticket(final: boolean): RecoveryTicket {
    this.seq += 1;
    return {
      epoch: this.epoch,
      seq: this.seq,
      at: this.now(),
      documents: [...this.docs].map(([key, doc]) => ({ key, ...doc })),
      carried: this.undecided(),
      final,
    };
  }

  private track(key: string, bytes: number, fresh: boolean): void {
    const existing = fresh ? undefined : this.docs.get(key);
    this.docs.set(key, {
      recoveryId: existing?.recoveryId ?? this.newId(),
      generation: (existing?.generation ?? 0) + 1,
      bytes,
    });
    this.markChanged();
  }

  private untrack(key: string): void {
    const doc = this.docs.get(key);
    if (!doc) return;
    this.docs.delete(key);
    this.revoke(doc.recoveryId);
    this.markChanged();
  }

  private revoke(recoveryId: string): void {
    if (this.inFlight) this.revoked.add(recoveryId);
  }

  private markChanged(at = this.now()): void {
    if (!this.pending) {
      this.pending = true;
      this.firstPendingAt = at;
    }
    this.lastChangeAt = Math.max(this.lastChangeAt, at);
  }

  private overCapacity(): boolean {
    let count = 0;
    let bytes = 0;
    if (!this.carriedApart) for (const entry of this.carried.values()) { count += 1; bytes += entry.bytes; }
    for (const doc of this.docs.values()) {
      count += 1;
      bytes += doc.bytes;
    }
    return count > this.bounds.maxDocuments || bytes > this.bounds.maxGenerationBytes;
  }
}
