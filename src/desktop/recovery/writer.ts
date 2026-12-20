/**
 * Crash-recovery writer (#197, slice R3 of docs/design/RECOVERY_IMPLEMENTATION_PLAN.md).
 *
 * Drives the pure admission policy (`policy.ts`) against the Windows host's recovery
 * commands. It watches the open documents for unsaved edits, asks the policy when a
 * generation is due, copies the listed documents' text, has the host stage it, asks the
 * policy whether it still stands, and has the host publish or abandon it. The host keeps the
 * setting (on by default, owner decision 2026-12-20), the directory and its lock; the webview
 * never sends a path.
 *
 * While the setting is off no document text is copied and no timer runs. Turning it off
 * revokes the policy first, then asks the host to delete every copy and check that they are
 * gone. A clean exit writes a final generation that keeps only entries from an earlier crash
 * that are still undecided, or deletes the directory when there are none.
 */
import { RecoveryPolicy, type RecoveryTicket } from "./policy";

/** The sentence the notice and the setting's description use (owner decision 2, 2026-12-20). */
export const RECOVERY_DESCRIPTION =
  "MDviewer will save copies of your unsaved edits to this Windows account so you can get them back after a crash. " +
  "Anyone or anything that can read this account's files, including administrators and backup tools, could read them. " +
  "Nothing is sent anywhere.";

/** The limit the UI states (RECOVERY_IMPLEMENTATION_PLAN.md "Restore UX"). */
export const RECOVERY_LIMIT =
  "Recovery keeps your edits up to the last copy, usually a few seconds before a crash. It is not a backup of the file.";

export type Deletion = "none" | "done" | "failed";

export interface RecoverySetting {
  enabled: boolean;
  noticeSeen: boolean;
  persisted: boolean;
  deletion: Deletion;
}

export type RecoveryStart =
  | { state: "off"; deletion: Deletion }
  | { state: "paused"; reason: "lock-held" | "damaged" | "failed" }
  | { state: "ready"; epoch: number; entries: Array<{ id: string; bytes: number; snapshotMs: number }> };

export interface RecoveryDocument {
  id: string;
  name: string;
  snapshotMs: number;
  text: string;
}

/** The Windows host's recovery commands (`src-tauri/src/commands/recovery.rs`). */
export interface RecoveryHost {
  /** Read the setting (`enabled` null), or change it; turning it off deletes every copy. */
  setting(enabled: boolean | null, noticeSeen?: boolean): Promise<RecoverySetting>;
  start(): Promise<RecoveryStart>;
  /** Stage a generation; rejects with "stale", "capacity", "damaged" or "failed". */
  stage(epoch: number, documents: RecoveryDocument[], carried: string[]): Promise<number>;
  publish(epoch: number, stage: number, publish: boolean, finish: boolean): Promise<{ published: boolean; leftovers: number }>;
}

/** An open document as the shell lists it. `key` is stable across Read, Edit and PDF. */
export interface OpenDocument {
  key: string;
  name: string;
  text: string;
  dirty: boolean;
}

export type RecoveryStatus =
  | { kind: "off" }
  | { kind: "on" }
  | { kind: "paused"; reason: "lock-held" | "damaged" | "capacity" | "write-failed" | "invalid-text" }
  | { kind: "deletion-failed" };

export interface RecoveryWriterOptions {
  host: RecoveryHost;
  /** The open text documents, in whichever mode owns them. PDFs are never listed. */
  documents: () => OpenDocument[];
  /** True while documents move between Read and Edit: nothing is observed or written then. */
  busy: () => boolean;
  /** The status changed (shown by the shell). */
  onStatus?: (status: RecoveryStatus) => void;
  /** The first unsaved edit while the one-time notice is still unanswered. */
  onNotice?: () => void;
  now?: () => number;
  newId?: () => string;
  setTimer?: (run: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
  /** How long after a change the open documents are looked at again. */
  observeMs?: number;
}

// An unpaired surrogate cannot be stored as exact UTF-8; Save refuses it the same way.
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** UTF-8 length without allocating a copy of the text. */
export function utf8Length(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) { bytes += 4; i++; } else bytes += 3;
    } else bytes += 3;
  }
  return bytes;
}

interface Seen { text: string; dirty: boolean }

export class RecoveryWriter {
  private readonly host: RecoveryHost;
  private readonly options: RecoveryWriterOptions;
  private readonly now: () => number;
  private readonly setTimer: (run: () => void, ms: number) => unknown;
  private readonly clearTimer: (timer: unknown) => void;
  private readonly policy: RecoveryPolicy;

  private enabled = false;
  private noticeSeen = true;
  private noticeShown = false;
  private exiting = false;
  /** The host's epoch once `start()` succeeded this run; null until the first write. */
  private hostEpoch: number | null = null;
  /** Why the host cannot write in this process (lock, damaged copies); cleared by a turn-on. */
  private blocked: "lock-held" | "damaged" | null = null;
  private lastPause: RecoveryStatus["kind"] | string = "";
  private observeTimer: unknown = null;
  private waitTimer: unknown = null;
  private running: Promise<void> | null = null;
  private again = false;
  private readonly seen = new Map<string, Seen>();
  private current: RecoveryStatus = { kind: "off" };

  constructor(options: RecoveryWriterOptions) {
    this.options = options;
    this.host = options.host;
    this.now = options.now ?? Date.now;
    this.setTimer = options.setTimer ?? ((run, ms) => setTimeout(run, ms));
    this.clearTimer = options.clearTimer ?? (timer => clearTimeout(timer as ReturnType<typeof setTimeout>));
    this.policy = new RecoveryPolicy({ now: this.now, newId: options.newId ?? (() => crypto.randomUUID()) });
  }

  get status(): RecoveryStatus {
    return this.current;
  }

  get isEnabled(): boolean {
    return this.enabled;
  }

  /** Read the setting at launch. While off, only finish a turn-off an earlier run could not. */
  async init(): Promise<void> {
    const setting = await this.host.setting(null);
    this.noticeSeen = setting.noticeSeen;
    if (!setting.enabled) {
      const start = await this.host.start();
      this.setStatus(start.state === "off" && start.deletion === "failed" ? { kind: "deletion-failed" } : { kind: "off" });
      return;
    }
    this.turnOn();
  }

  /** The open documents may have changed: look again shortly (throttled, never per keystroke). */
  poke(): void {
    if (!this.enabled || this.exiting || this.observeTimer !== null) return;
    this.observeTimer = this.setTimer(() => {
      this.observeTimer = null;
      void this.pump();
    }, this.options.observeMs ?? 300);
  }

  /** The user switched the setting. Off revokes first, then deletes every copy. */
  async setEnabled(on: boolean): Promise<RecoverySetting> {
    if (on) {
      const setting = await this.host.setting(true);
      this.noticeSeen = true;
      if (setting.enabled && !this.enabled) this.turnOn();
      return setting;
    }
    this.turnOff();
    const setting = await this.host.setting(false);
    this.noticeSeen = true;
    this.setStatus(setting.deletion === "failed" ? { kind: "deletion-failed" } : { kind: "off" });
    return setting;
  }

  /** The one-time notice was answered with OK. */
  async acknowledge(): Promise<void> {
    this.noticeSeen = true;
    await this.host.setting(null, true);
  }

  /** Retry after a failed write, or after another window let go of the directory. */
  retry(): void {
    if (!this.enabled || this.exiting) return;
    this.policy.resume();
    if (this.blocked === "lock-held") { this.blocked = null; this.hostEpoch = null; }
    this.lastPause = "";
    this.setStatus({ kind: "on" });
    void this.pump();
  }

  /**
   * The process is ending normally after the exit guard: every open document is saved or
   * discarded. Write the final generation (undecided entries only) within `timeoutMs`.
   */
  async cleanExit(timeoutMs = 2_000): Promise<void> {
    if (!this.enabled || this.exiting) return;
    this.cancelTimers();
    const ticket = this.policy.cleanExit();
    this.exiting = true;
    // Nothing was ever written by this run: there is nothing of ours to remove.
    if (!ticket || this.hostEpoch === null) return;
    let timer: unknown = null;
    // A write still in flight finishes first (its ruling is now stale, so it publishes
    // nothing); the final generation is staged after it and can never be replaced by it.
    const final = async (): Promise<void> => {
      await this.running?.catch(() => undefined);
      await this.write(ticket, true);
    };
    await Promise.race([
      final().catch(() => undefined),
      new Promise<void>(resolve => { timer = this.setTimer(resolve, timeoutMs); }),
    ]);
    if (timer !== null) this.clearTimer(timer);
  }

  private turnOn(): void {
    this.enabled = true;
    this.blocked = null;
    this.hostEpoch = null;
    this.lastPause = "";
    this.seen.clear();
    const open = this.options.busy() ? [] : this.options.documents();
    for (const doc of open) this.seen.set(doc.key, { text: doc.text, dirty: doc.dirty });
    this.policy.enable(open.map(doc => ({ key: doc.key, dirty: doc.dirty, bytes: doc.dirty ? utf8Length(doc.text) : 0 })));
    this.setStatus({ kind: "on" });
    if (open.some(doc => doc.dirty)) this.maybeNotice();
    void this.pump();
  }

  private turnOff(): void {
    this.enabled = false;
    this.policy.disable();
    this.cancelTimers();
    this.seen.clear();
    this.hostEpoch = null;
    this.blocked = null;
  }

  private cancelTimers(): void {
    if (this.observeTimer !== null) { this.clearTimer(this.observeTimer); this.observeTimer = null; }
    if (this.waitTimer !== null) { this.clearTimer(this.waitTimer); this.waitTimer = null; }
  }

  private maybeNotice(): void {
    if (this.noticeSeen || this.noticeShown) return;
    this.noticeShown = true;
    this.options.onNotice?.();
  }

  /** Tell the policy what changed since the last look. */
  private observe(): void {
    if (this.options.busy()) return;
    const open = this.options.documents();
    const keys = new Set<string>();
    for (const doc of open) {
      keys.add(doc.key);
      const before = this.seen.get(doc.key);
      if (before && before.text === doc.text && before.dirty === doc.dirty) continue;
      this.seen.set(doc.key, { text: doc.text, dirty: doc.dirty });
      if (!before && !doc.dirty) continue;
      this.policy.changed(doc.key, { dirty: doc.dirty, bytes: doc.dirty ? utf8Length(doc.text) : 0 });
      if (doc.dirty) this.maybeNotice();
    }
    for (const key of [...this.seen.keys()]) {
      if (keys.has(key)) continue;
      this.seen.delete(key);
      this.policy.closed(key);
    }
  }

  /** Run steps until nothing is due; one at a time. */
  private pump(): Promise<void> {
    if (this.running) { this.again = true; return this.running; }
    this.running = (async () => {
      try {
        do {
          this.again = false;
          await this.step();
        } while (this.again && this.enabled && !this.exiting);
      } finally {
        this.running = null;
      }
    })();
    return this.running;
  }

  private async step(): Promise<void> {
    if (!this.enabled || this.exiting || this.blocked) return;
    this.observe();
    const decision = this.policy.next();
    if (decision.kind === "wait") {
      if (this.waitTimer !== null) this.clearTimer(this.waitTimer);
      this.waitTimer = this.setTimer(() => { this.waitTimer = null; void this.pump(); }, Math.max(0, decision.at - this.now()));
      return;
    }
    if (decision.kind === "paused") {
      // A write failure already reported with its cause (disk, text, capacity) keeps it.
      if (decision.reason === "capacity" || this.current.kind !== "paused") this.pause(decision.reason);
      return;
    }
    if (decision.kind !== "due") return;
    if (this.hostEpoch === null && !(await this.startHost())) return;
    if (!this.enabled || this.exiting) return;
    this.observe();
    const ticket = this.policy.begin();
    if (!ticket) { this.again = true; return; }
    await this.write(ticket, false);
    this.again = true;
  }

  /** Take the host's lock and learn what an earlier run left undecided. */
  private async startHost(): Promise<boolean> {
    const started = await this.host.start().catch(() => ({ state: "paused", reason: "failed" }) as RecoveryStart);
    if (!this.enabled || this.exiting) return false;
    if (started.state === "ready") {
      this.hostEpoch = started.epoch;
      this.policy.discovered(started.entries.map(entry => ({ recoveryId: entry.id, bytes: entry.bytes })));
      return true;
    }
    if (started.state === "off") {
      // The setting was turned off elsewhere (another window, a reinstall): follow it.
      this.turnOff();
      this.setStatus({ kind: "off" });
      return false;
    }
    if (started.reason === "failed") { this.pause("write-failed"); return false; }
    this.blocked = started.reason;
    this.pause(started.reason);
    return false;
  }

  /** Copy, stage, rule, then publish or abandon one generation. */
  private async write(ticket: RecoveryTicket, finish: boolean): Promise<void> {
    const epoch = this.hostEpoch!;
    // Copied in the same task as begin(): a coherent generation.
    const open = new Map(this.options.documents().map(doc => [doc.key, doc]));
    const documents: RecoveryDocument[] = [];
    for (const listed of ticket.documents) {
      const doc = open.get(listed.key);
      if (!doc) continue;
      documents.push({ id: listed.recoveryId, name: doc.name, snapshotMs: ticket.at, text: doc.text });
    }
    if (documents.some(doc => LONE_SURROGATE.test(doc.text))) {
      this.policy.complete(ticket, "failed");
      this.pause("invalid-text");
      return;
    }
    let stage: number;
    try {
      stage = await this.host.stage(epoch, documents, ticket.carried);
    } catch (error) {
      const code = String(error);
      this.policy.complete(ticket, "failed");
      if (code === "stale") { this.hostEpoch = null; this.policy.resume(); return; }
      if (code === "damaged") { this.blocked = "damaged"; this.pause("damaged"); return; }
      this.pause(code === "capacity" ? "capacity" : "write-failed");
      return;
    }
    const ruling = this.policy.complete(ticket, "ok");
    try {
      await this.host.publish(epoch, stage, ruling === "committed", finish);
      if (ruling === "committed" && this.current.kind === "paused") this.setStatus({ kind: "on" });
      this.lastPause = "";
    } catch (error) {
      if (ruling !== "committed") return;
      this.policy.publishFailed(ticket);
      this.pause(String(error) === "capacity" ? "capacity" : "write-failed");
    }
  }

  private pause(reason: Extract<RecoveryStatus, { kind: "paused" }>["reason"]): void {
    if (this.lastPause === reason) return;
    this.lastPause = reason;
    this.setStatus({ kind: "paused", reason });
  }

  private setStatus(status: RecoveryStatus): void {
    this.current = status;
    this.options.onStatus?.(status);
  }
}

/** What the shell says for each status; never a name, path or text. */
export function recoveryStatusText(status: RecoveryStatus): string {
  switch (status.kind) {
    case "off": return "Recovery copies are off.";
    case "on": return "Recovery copies are on.";
    case "deletion-failed":
      return "Some recovery copies could not be deleted. Close other MDviewer windows, then run \"Retry deleting recovery copies\".";
    case "paused":
      switch (status.reason) {
        case "lock-held": return "Recovery paused: another MDviewer window holds it.";
        case "damaged": return "Recovery paused: earlier recovery copies are damaged or from a newer MDviewer. Nothing was written over them.";
        case "capacity": return "Recovery paused: the unsaved edits are larger than recovery keeps (32 documents, 25 MB). Save or close a document to resume.";
        case "invalid-text": return "Recovery paused: a document contains an invalid Unicode character and cannot be copied exactly.";
        case "write-failed": return "Recovery paused: a copy could not be written (is the disk full?). Your open documents are unchanged. Run \"Retry recovery copies\".";
      }
  }
}
