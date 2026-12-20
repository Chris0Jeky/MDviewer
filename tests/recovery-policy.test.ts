import { describe, expect, it } from "vitest";
import {
  RECOVERY_BOUNDS,
  RecoveryPolicy,
  type RecoveryDecision,
  type RecoveryTicket,
} from "../src/desktop/recovery/policy";

/**
 * #197 slice R2. One row per transition in docs/design/RECOVERY_IMPLEMENTATION_PLAN.md
 * ("Reconciliation") and the RECOVERY.md lifetime table. Each row drives the pure policy
 * with a fake clock and asserts what the next generation would hold.
 */

interface Harness {
  policy: RecoveryPolicy;
  clock: { t: number };
  /** Advance the fake clock. */
  at(t: number): void;
  /** Run the writer once: begin, then complete with `outcome`. */
  write(outcome?: "ok" | "failed"): RecoveryTicket;
  keys(ticket: RecoveryTicket): string[];
}

function harness(): Harness {
  const clock = { t: 0 };
  let id = 0;
  const policy = new RecoveryPolicy({ now: () => clock.t, newId: () => `r${++id}` });
  const at = (t: number) => {
    clock.t = t;
  };
  const write = (outcome: "ok" | "failed" = "ok") => {
    const decision = policy.next();
    if (decision.kind === "wait") at(decision.at);
    const ticket = policy.begin();
    if (!ticket) throw new Error(`nothing due: ${JSON.stringify(policy.next())}`);
    policy.complete(ticket, outcome);
    return ticket;
  };
  return { policy, clock, at, write, keys: (t) => t.documents.map((d) => d.key) };
}

const DIRTY = { dirty: true, bytes: 10 };
const CLEAN = { dirty: false, bytes: 10 };

interface Row {
  transition: string;
  plan: string;
  run(h: Harness): void;
}

const TRANSITIONS: Row[] = [
  // --- opt-in ---------------------------------------------------------------------------
  {
    transition: "disabled: nothing is tracked and nothing is due",
    plan: "RECOVERY.md: the reader starts no recovery work while disabled",
    run({ policy }) {
      policy.changed("a", DIRTY);
      policy.reopened("a", DIRTY);
      expect(policy.next()).toEqual({ kind: "off" });
      expect(policy.begin()).toBeNull();
      expect(policy.recoveryIdOf("a")).toBeUndefined();
    },
  },
  {
    transition: "enable admits the documents that are already dirty",
    plan: "RECOVERY.md lifetime: Enable snapshots existing recoverable edits",
    run(h) {
      h.policy.enable([{ key: "a", ...DIRTY }, { key: "b", ...CLEAN }]);
      expect(h.policy.next()).toEqual({ kind: "wait", at: RECOVERY_BOUNDS.idleMs });
      expect(h.keys(h.write())).toEqual(["a"]);
    },
  },
  {
    transition: "disable revokes the epoch: an in-flight write completes stale",
    plan: "RECOVERY.md lifetime: Disable revokes the epoch first; a late writer cannot recreate files",
    run(h) {
      h.policy.enable();
      h.policy.changed("a", DIRTY);
      h.at(1_000);
      const ticket = h.policy.begin()!;
      expect(h.policy.disable()).toEqual({ deleteAll: true });
      expect(h.policy.complete(ticket, "ok")).toBe("stale");
      expect(h.policy.next()).toEqual({ kind: "off" });
      h.policy.enable();
      expect(h.policy.currentEpoch).toBe(ticket.epoch + 2);
      expect(h.policy.next()).toEqual({ kind: "idle" });
    },
  },
  // --- editing and coalescing -----------------------------------------------------------
  {
    transition: "an edit is due after 1 s idle",
    plan: "Coalescing: a snapshot after one second idle",
    run(h) {
      h.policy.enable();
      h.at(100);
      h.policy.changed("a", DIRTY);
      expect(h.policy.next()).toEqual({ kind: "wait", at: 1_100 });
      h.at(600);
      h.policy.changed("a", DIRTY);
      expect(h.policy.next()).toEqual({ kind: "wait", at: 1_600 });
      h.at(1_600);
      expect(h.policy.next()).toEqual({ kind: "due" });
    },
  },
  {
    transition: "no more often than once per 5 s",
    plan: "Coalescing: no more often than once per five seconds",
    run(h) {
      h.policy.enable();
      h.policy.changed("a", DIRTY);
      const first = h.write();
      h.at(first.at + 100);
      h.policy.changed("a", DIRTY);
      expect(h.policy.next()).toEqual({ kind: "wait", at: first.at + RECOVERY_BOUNDS.minIntervalMs });
    },
  },
  {
    transition: "continuous edits are snapshotted at least every 30 s",
    plan: "Coalescing: at most every 30 seconds during continuous edits",
    run(h) {
      h.policy.enable();
      for (let t = 0; t <= 40_000; t += 200) {
        h.at(t);
        h.policy.changed("a", DIRTY);
        if (h.policy.next().kind === "due") break;
      }
      expect(h.clock.t).toBe(RECOVERY_BOUNDS.maxWaitMs);
    },
  },
  {
    transition: "one writer: a second generation waits for the first",
    plan: "RECOVERY.md: one native writer and one pending latest-state marker",
    run(h) {
      h.policy.enable();
      h.policy.changed("a", DIRTY);
      h.at(1_000);
      const ticket = h.policy.begin()!;
      h.policy.changed("a", DIRTY);
      expect(h.policy.next()).toEqual({ kind: "busy" });
      expect(h.policy.begin()).toBeNull();
      expect(h.policy.complete(ticket, "ok")).toBe("committed");
      expect(h.policy.next()).toEqual({ kind: "wait", at: ticket.at + RECOVERY_BOUNDS.minIntervalMs });
    },
  },
  {
    transition: "an edit during a write raises the generation the next ticket lists",
    plan: "RECOVERY.md: document generations reject stale completions",
    run(h) {
      h.policy.enable();
      h.policy.changed("a", DIRTY);
      h.at(1_000);
      const first = h.policy.begin()!;
      h.policy.changed("a", DIRTY);
      h.policy.complete(first, "ok");
      const second = h.write();
      expect(second.documents[0]!.generation).toBe(first.documents[0]!.generation + 1);
      expect(second.documents[0]!.recoveryId).toBe(first.documents[0]!.recoveryId);
    },
  },
  {
    transition: "a document that becomes clean leaves the next generation",
    plan: "Plan, live reload: clean documents have no recovery entry",
    run(h) {
      h.policy.enable();
      h.policy.changed("a", DIRTY);
      h.write();
      h.policy.changed("a", CLEAN);
      expect(h.keys(h.write())).toEqual([]);
    },
  },
  // --- save -----------------------------------------------------------------------------
  {
    transition: "Save `saved` removes the entry",
    plan: "Plan, Save table: saved deletes the entry in the next committed generation",
    run(h) {
      h.policy.enable();
      h.policy.changed("a", DIRTY);
      h.policy.changed("b", DIRTY);
      h.write();
      h.policy.saved("a", "saved");
      expect(h.keys(h.write())).toEqual(["b"]);
    },
  },
  {
    transition: "Save `saved-newer-edits` keeps the entry",
    plan: "Plan, Save table: saved-newer-edits keeps the entry for the newer text",
    run(h) {
      h.policy.enable();
      h.policy.changed("a", DIRTY);
      const first = h.write();
      h.policy.changed("a", DIRTY); // typed during the save
      h.policy.saved("a", "saved-newer-edits");
      const next = h.write();
      expect(h.keys(next)).toEqual(["a"]);
      expect(next.documents[0]!.recoveryId).toBe(first.documents[0]!.recoveryId);
    },
  },
  {
    transition: "Save `stale` changes nothing",
    plan: "Plan, Save table: stale leaves the document's own transitions to apply",
    run(h) {
      h.policy.enable();
      h.policy.changed("a", DIRTY);
      h.write();
      h.policy.saved("a", "stale");
      expect(h.policy.next()).toEqual({ kind: "idle" });
      expect(h.policy.recoveryIdOf("a")).toBe("r1");
    },
  },
  {
    transition: "a save during a write does not bring the entry back",
    plan: "Plan, Save: a snapshot admitted before the save but finishing after it must not resurrect the entry",
    run(h) {
      h.policy.enable();
      h.policy.changed("a", DIRTY);
      h.at(1_000);
      const inFlight = h.policy.begin()!;
      h.policy.saved("a", "saved");
      // The snapshot holds the saved document: it must not be published at all.
      expect(h.policy.complete(inFlight, "ok")).toBe("stale");
      expect(h.policy.recoveryIdOf("a")).toBeUndefined();
      expect(h.keys(h.write())).toEqual([]);
    },
  },
  {
    transition: "a close during a write revokes that snapshot",
    plan: "RECOVERY.md lifetime: close/discard removes the entry and revokes pending snapshots for that identity",
    run(h) {
      h.policy.enable();
      h.policy.changed("a", DIRTY);
      h.policy.changed("b", DIRTY);
      h.at(1_000);
      const inFlight = h.policy.begin()!;
      h.policy.closed("a");
      expect(h.policy.complete(inFlight, "ok")).toBe("stale");
      // The replacement waits only for idle after the close, not the 5 s minimum, because
      // the superseded generation was never committed.
      expect(h.policy.next()).toEqual({ kind: "wait", at: 2_000 });
      expect(h.keys(h.write())).toEqual(["b"]);
    },
  },
  {
    transition: "discarding a carried entry during a write revokes that snapshot",
    plan: "Plan, Restore UX: Discard removes the entry; a generation still listing it is not published",
    run(h) {
      h.policy.enable();
      h.policy.discovered([{ recoveryId: "old1", bytes: 5 }]);
      h.policy.changed("a", DIRTY);
      h.at(1_000);
      const inFlight = h.policy.begin()!;
      h.policy.discardCarried("old1");
      expect(h.policy.complete(inFlight, "ok")).toBe("stale");
      expect(h.write().carried).toEqual([]);
    },
  },
  {
    transition: "an edit during a write does not revoke it",
    plan: "Coalescing: the older text is still unsaved work; the next generation replaces it",
    run(h) {
      h.policy.enable();
      h.policy.changed("a", DIRTY);
      h.at(1_000);
      const inFlight = h.policy.begin()!;
      h.policy.changed("a", { dirty: true, bytes: 12 });
      expect(h.policy.complete(inFlight, "ok")).toBe("committed");
      expect(h.write().documents[0]!.generation).toBe(2);
    },
  },
  // --- close and Undo Close -------------------------------------------------------------
  {
    transition: "closing a dirty document after discard removes its entry",
    plan: "RECOVERY.md lifetime: explicit close/discard removes it in a committed manifest update",
    run(h) {
      h.policy.enable();
      h.policy.changed("a", DIRTY);
      h.write();
      h.policy.closed("a");
      expect(h.keys(h.write())).toEqual([]);
    },
  },
  {
    transition: "closing a clean document changes nothing",
    plan: "RECOVERY.md lifetime: ordinary clean close",
    run(h) {
      h.policy.enable();
      h.policy.closed("never-dirty");
      expect(h.policy.next()).toEqual({ kind: "idle" });
    },
  },
  {
    transition: "Undo Close of a dirty document re-admits it at once under a new id",
    plan: "Plan, Undo Close: admitted again at once, without waiting for another edit",
    run(h) {
      h.policy.enable();
      h.policy.changed("a", DIRTY);
      const before = h.write().documents[0]!.recoveryId;
      h.policy.closed("a");
      h.policy.reopened("a", DIRTY);
      const after = h.write();
      expect(h.keys(after)).toEqual(["a"]);
      expect(after.documents[0]!.recoveryId).not.toBe(before);
    },
  },
  {
    transition: "Undo Close of a clean document admits nothing",
    plan: "Plan, Undo Close: a clean one admits nothing",
    run(h) {
      h.policy.enable();
      h.policy.reopened("a", CLEAN);
      expect(h.policy.next()).toEqual({ kind: "idle" });
    },
  },
  // --- carried entries from an earlier crash -------------------------------------------
  {
    transition: "undecided carried entries are kept in every generation",
    plan: "RECOVERY.md: never silently remove an unreviewed recovery",
    run(h) {
      h.policy.enable();
      h.policy.discovered([{ recoveryId: "old1", bytes: 5 }]);
      h.policy.changed("a", DIRTY);
      expect(h.write().carried).toEqual(["old1"]);
    },
  },
  {
    transition: "Restore keeps the entry under its id until an owned save",
    plan: "Plan, Restore UX: keeps the entry until a successful owned Save, Save As or Discard",
    run(h) {
      h.policy.enable();
      h.policy.discovered([{ recoveryId: "old1", bytes: 5 }]);
      h.policy.restored("old1", "restored-doc");
      expect(h.policy.recoveryIdOf("restored-doc")).toBe("old1");
      expect(h.policy.undecided()).toEqual([]);
      h.policy.changed("restored-doc", DIRTY);
      const ticket = h.write();
      expect(ticket.documents.map((d) => d.recoveryId)).toEqual(["old1"]);
      h.policy.saved("restored-doc", "saved");
      expect(h.write().documents).toEqual([]);
    },
  },
  {
    transition: "Discard and Discard all remove carried entries",
    plan: "Plan, Restore UX: Discard, Discard all",
    run(h) {
      h.policy.enable();
      h.policy.discovered([
        { recoveryId: "old1", bytes: 5 },
        { recoveryId: "old2", bytes: 5 },
        { recoveryId: "old3", bytes: 5 },
      ]);
      h.policy.discardCarried("old2");
      expect(h.write().carried).toEqual(["old1", "old3"]);
      h.policy.discardAllCarried();
      expect(h.write().carried).toEqual([]);
    },
  },
  // --- clean exit ----------------------------------------------------------------------
  {
    transition: "clean exit drops this run's documents and carries undecided entries",
    plan: "Plan, Clean exit: undecided entries are carried into the final generation unchanged",
    run(h) {
      h.policy.enable();
      h.policy.discovered([
        { recoveryId: "old1", bytes: 5 },
        { recoveryId: "old2", bytes: 5 },
      ]);
      h.policy.restored("old2", "restored-doc");
      h.policy.changed("a", DIRTY);
      h.write();
      const final = h.policy.cleanExit()!;
      expect(final.final).toBe(true);
      expect(final.documents).toEqual([]);
      expect(final.carried).toEqual(["old1"]);
      expect(h.policy.complete(final, "ok")).toBe("committed");
      // Nothing is admitted after the final generation.
      h.policy.changed("b", DIRTY);
      expect(h.policy.next()).toEqual({ kind: "off" });
      expect(h.policy.cleanExit()).toBeNull();
    },
  },
  {
    transition: "clean exit with nothing undecided writes an empty generation",
    plan: "Plan, Clean exit: this run's entries are removed",
    run(h) {
      h.policy.enable();
      h.policy.changed("a", DIRTY);
      h.write();
      const final = h.policy.cleanExit()!;
      expect(final.documents).toEqual([]);
      expect(final.carried).toEqual([]);
    },
  },
  {
    transition: "clean exit supersedes a generation in flight (it finishes last)",
    plan: "Plan, Clean exit: the final generation is the last one committed; an older one never lands after it",
    run(h) {
      h.policy.enable();
      h.policy.changed("a", DIRTY);
      h.at(1_000);
      const inFlight = h.policy.begin()!;
      // No save or close revoked `a` here: only the final ticket supersedes it.
      const final = h.policy.cleanExit()!;
      expect(final.documents).toEqual([]);
      expect(h.policy.complete(final, "ok")).toBe("committed");
      expect(h.policy.complete(inFlight, "ok")).toBe("stale");
      expect(h.policy.begin()).toBeNull();
    },
  },
  {
    transition: "clean exit supersedes a generation in flight (it finishes first)",
    plan: "Plan, Clean exit: the final generation is the last one committed",
    run(h) {
      h.policy.enable();
      h.policy.changed("a", DIRTY);
      h.at(1_000);
      const inFlight = h.policy.begin()!;
      const final = h.policy.cleanExit()!;
      expect(h.policy.complete(inFlight, "ok")).toBe("stale");
      expect(h.policy.complete(final, "ok")).toBe("committed");
    },
  },
  {
    transition: "clean exit while disabled does nothing",
    plan: "RECOVERY.md: no recovery work while disabled",
    run({ policy }) {
      expect(policy.cleanExit()).toBeNull();
    },
  },
  // --- failure and capacity ------------------------------------------------------------
  {
    transition: "a failed write pauses recovery until Retry",
    plan: "RECOVERY.md lifetime: disk full or access denial shows that recovery is paused",
    run(h) {
      h.policy.enable();
      h.policy.changed("a", DIRTY);
      const failed = h.write("failed");
      expect(h.policy.next()).toEqual({ kind: "paused", reason: "write-failed" });
      h.policy.resume();
      const retried = h.write();
      expect(h.keys(retried)).toEqual(["a"]);
      expect(retried.documents[0]!.recoveryId).toBe(failed.documents[0]!.recoveryId);
    },
  },
  {
    transition: "a committed generation the host could not publish pauses and is rewritten",
    plan: "RECOVERY.md lifetime: never show protected for an unsuccessful snapshot (R3 writer)",
    run(h) {
      h.policy.enable();
      h.policy.changed("a", DIRTY);
      const lost = h.write();
      h.policy.publishFailed(lost);
      expect(h.policy.next()).toEqual({ kind: "paused", reason: "write-failed" });
      h.policy.resume();
      h.at(10_000);
      const rewritten = h.write();
      expect(rewritten.documents[0]!.recoveryId).toBe(lost.documents[0]!.recoveryId);
      // A stale or final ticket's publish failure changes nothing.
      h.policy.publishFailed({ ...rewritten, epoch: rewritten.epoch - 1 });
      expect(h.policy.next()).toEqual({ kind: "idle" });
    },
  },
  {
    transition: "over the document bound, recovery pauses instead of dropping entries",
    plan: "RECOVERY.md: at capacity, visibly pause and retain the previous valid generation",
    run(h) {
      h.policy.enable();
      h.policy.discovered([{ recoveryId: "old1", bytes: 1 }]);
      for (let i = 0; i < RECOVERY_BOUNDS.maxDocuments; i++) h.policy.changed(`d${i}`, DIRTY);
      expect(h.policy.next()).toEqual({ kind: "paused", reason: "capacity" });
      h.policy.discardCarried("old1");
      h.at(10_000);
      expect(h.policy.next()).toEqual({ kind: "due" });
    },
  },
  {
    transition: "over the byte bound, recovery pauses",
    plan: "RECOVERY.md: 25,000,000 UTF-8 source bytes per complete generation",
    run(h) {
      h.policy.enable();
      h.policy.changed("a", { dirty: true, bytes: RECOVERY_BOUNDS.maxGenerationBytes });
      h.at(1_000);
      expect(h.policy.next()).toEqual({ kind: "due" });
      h.policy.changed("b", { dirty: true, bytes: 1 });
      expect(h.policy.next()).toEqual({ kind: "paused", reason: "capacity" });
      h.policy.closed("b");
      h.at(10_000);
      expect(h.policy.next()).toEqual({ kind: "due" });
    },
  },
];

describe("RecoveryPolicy transitions (#197 R2)", () => {
  it.each(TRANSITIONS.map((row) => [row.transition, row] as const))("%s", (_name, row) => {
    expect(row.plan).not.toBe("");
    row.run(harness());
  });
});

describe("RecoveryPolicy purity", () => {
  it("never reads the real clock or creates ids itself", () => {
    const calls: string[] = [];
    const policy = new RecoveryPolicy({
      now: () => (calls.push("now"), 0),
      newId: () => (calls.push("id"), "x"),
    });
    policy.enable();
    policy.changed("a", DIRTY);
    expect(calls).toContain("id");
    expect(calls).toContain("now");
    const decision: RecoveryDecision = policy.next();
    expect(decision.kind).toBe("wait");
  });

  it("imports nothing but types: no I/O, no app modules", async () => {
    const { readFileSync } = await import("node:fs");
    const source = readFileSync("src/desktop/recovery/policy.ts", "utf8");
    expect(source).not.toMatch(/^import\s/m);
    expect(source).not.toMatch(/setTimeout|setInterval|Date\.now|performance\.now|fetch\(|localStorage|indexedDB|__TAURI__/);
  });
});
