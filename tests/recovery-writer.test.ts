import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RecoveryWriter, recoveredName, utf8Length, type RecoveryCondition, type RecoveryDocument } from "../src/desktop/recovery/writer";
import type { RecoveryCommitResult, RecoveryHost, RecoveryStageDocument, RecoveryStageResult, RecoveryStatus } from "../src/desktop/native";

/**
 * #197 slice R3: the writer drives the R2 policy against the open documents and the native
 * host. The host here is an in-memory fake of `commands/recovery.rs`: staged generations
 * become the published one only on `commit(stage, true)`.
 */

interface Published { documents: RecoveryStageDocument[]; carried: string[] }

function fakeHost(initial: Partial<RecoveryStatus> = {}) {
  const status: RecoveryStatus = {
    enabled: true, state: "ready", epoch: 1, noticeSeen: true, persisted: true, entries: [], damaged: 0, ...initial,
  };
  let nextStage = 0;
  /** Like the native slot: one staged generation at a time; a new stage abandons the old. */
  let pending: { id: number; generation: Published } | null = null;
  const host = {
    status,
    published: [] as Published[],
    stages: [] as Published[],
    abandoned: 0,
    sets: [] as boolean[],
    noticeAnswers: 0,
    stageResult: null as RecoveryStageResult | null,
    /** While set, ordinary (not last) stages wait for it: a slow write still in flight. */
    hold: null as Promise<void> | null,
    /** While set, publishing an ordinary stage waits for it. */
    commitHold: null as Promise<void> | null,
    closed: false,
    reads: [] as string[],
    /** While set, `read` waits for it: a Restore whose read is still in flight. */
    readHold: null as Promise<void> | null,
    /** What `read` returns per entry id (the text on disk). */
    texts: new Map<string, { name: string; text: string }>(),
    commitResult: null as RecoveryCommitResult | null,
    api: {
      status: async (): Promise<RecoveryStatus> => ({ ...status }),
      set: async (enabled: boolean): Promise<RecoveryStatus> => {
        host.sets.push(enabled);
        status.enabled = enabled;
        status.state = enabled ? "ready" : "off";
        status.epoch += 1;
        if (!enabled) { host.published.length = 0; status.entries = []; }
        return { ...status };
      },
      noticeSeen: async (): Promise<boolean> => { host.noticeAnswers += 1; status.noticeSeen = true; return true; },
      stage: async (epoch: number, documents: RecoveryStageDocument[], carried: string[], last = false): Promise<RecoveryStageResult> => {
        if (!last && host.hold) await host.hold;
        if (host.stageResult) return host.stageResult;
        if (!status.enabled) return { outcome: "refused", code: "off" };
        // Like commands/recovery.rs: nothing ordinary after the clean-exit stage.
        if (epoch !== status.epoch || (host.closed && !last)) return { outcome: "refused", code: "stale" };
        if (last) host.closed = true;
        const generation = { documents: documents.map(doc => ({ ...doc })), carried: [...carried] };
        host.stages.push(generation);
        if (pending) host.abandoned += 1;
        pending = { id: ++nextStage, generation };
        return { outcome: "staged", stage: nextStage };
      },
      commit: async (stage: number, publish: boolean): Promise<RecoveryCommitResult> => {
        if (publish && host.commitHold && !host.closed) { const wait = host.commitHold; host.commitHold = null; await wait; }
        if (!pending || pending.id !== stage) return { outcome: "stale" }; // superseded: keep the newer one
        const { generation } = pending;
        pending = null;
        if (!publish) { host.abandoned += 1; return { outcome: "abandoned" }; }
        if (host.commitResult) return host.commitResult;
        host.published.push(generation);
        return { outcome: "published", leftovers: 0 };
      },
      read: async (id: string): Promise<{ name: string; text: string } | null> => {
        host.reads.push(id);
        if (host.readHold) await host.readHold;
        return host.texts.get(id) ?? null;
      },
    } satisfies RecoveryHost,
  };
  return host;
}

function setup(initial: Partial<RecoveryStatus> = {}, docs: RecoveryDocument[] = []) {
  const host = fakeHost(initial);
  const open = { docs, transitioning: false };
  const conditions: RecoveryCondition[] = [];
  let notices = 0;
  let id = 0;
  const writer = new RecoveryWriter({
    host: host.api,
    list: () => (open.transitioning ? null : open.docs.map(doc => ({ ...doc }))),
    newId: () => `r${++id}`,
    onCondition: condition => conditions.push(condition),
    onNotice: () => { notices += 1; },
  });
  return { host, open, writer, conditions, notices: () => notices };
}

const latest = (host: ReturnType<typeof fakeHost>): Published | undefined => host.published.at(-1);
const names = (generation: Published | undefined): string[] => (generation?.documents ?? []).map(doc => doc.name).sort();

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_000_000); });
afterEach(() => { vi.useRealTimers(); });

describe("recovery writer (R3)", () => {
  it("writes a dirty document after the idle time, with its exact text", async () => {
    const t = setup({}, [{ key: "k1", name: "notes.md", text: "caf\u00e9\r\n", dirty: true }]);
    await t.writer.start();
    expect(t.host.published).toEqual([]);
    await vi.advanceTimersByTimeAsync(1_100);
    expect(latest(t.host)?.documents).toEqual([{ id: "r1", name: "notes.md", snapshotMs: expect.any(Number), text: "caf\u00e9\r\n" }]);
  });

  it("coalesces typing: one generation after the edits settle, not one per keystroke", async () => {
    const t = setup({}, [{ key: "k1", name: "a.md", text: "a", dirty: false }]);
    await t.writer.start();
    for (const text of ["ab", "abc", "abcd"]) {
      t.open.docs[0] = { key: "k1", name: "a.md", text, dirty: true };
      t.writer.touch();
      await vi.advanceTimersByTimeAsync(100);
    }
    await vi.advanceTimersByTimeAsync(2_000);
    expect(t.host.stages).toHaveLength(1);
    expect(latest(t.host)?.documents[0]?.text).toBe("abcd");
  });

  it("drops a document once it is saved (clean) or closed", async () => {
    const t = setup({}, [
      { key: "k1", name: "saved.md", text: "x", dirty: true },
      { key: "k2", name: "closed.md", text: "y", dirty: true },
      { key: "k3", name: "kept.md", text: "z", dirty: true },
    ]);
    await t.writer.start();
    await vi.advanceTimersByTimeAsync(1_100);
    expect(names(latest(t.host))).toEqual(["closed.md", "kept.md", "saved.md"]);
    t.open.docs = [{ key: "k1", name: "saved.md", text: "x", dirty: false }, { key: "k3", name: "kept.md", text: "z", dirty: true }];
    t.writer.touch();
    await vi.advanceTimersByTimeAsync(6_000);
    expect(names(latest(t.host))).toEqual(["kept.md"]);
  });

  it("never revokes work while a mode transition owns the documents", async () => {
    const t = setup({}, [{ key: "k1", name: "a.md", text: "edited", dirty: true }]);
    await t.writer.start();
    await vi.advanceTimersByTimeAsync(1_100);
    const before = t.host.stages.length;
    t.open.transitioning = true;
    t.writer.touch();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.host.stages).toHaveLength(before);
    t.open.transitioning = false;
    t.writer.touch();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(names(latest(t.host))).toEqual(["a.md"]);
  });

  it("carries undecided entries from an earlier run unchanged", async () => {
    const t = setup({ entries: [{ id: "crash1", name: "old.md", bytes: 12, snapshotMs: 5 }] }, [{ key: "k1", name: "a.md", text: "new", dirty: true }]);
    await t.writer.start();
    await vi.advanceTimersByTimeAsync(1_100);
    expect(latest(t.host)?.carried).toEqual(["crash1"]);
  });

  it("writes nothing while the setting is off, and turning off stops further writes", async () => {
    const off = setup({ enabled: false, state: "off" }, [{ key: "k1", name: "a.md", text: "x", dirty: true }]);
    await off.writer.start();
    off.writer.touch();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(off.host.stages).toEqual([]);

    const on = setup({}, [{ key: "k1", name: "a.md", text: "x", dirty: true }]);
    await on.writer.start();
    await vi.advanceTimersByTimeAsync(1_100);
    await on.writer.setEnabled(false);
    expect(on.host.sets).toEqual([false]);
    on.open.docs[0] = { key: "k1", name: "a.md", text: "xy", dirty: true };
    on.writer.touch();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(on.host.stages).toHaveLength(1);
    expect(on.conditions.at(-1)).toEqual({ kind: "off" });
  });

  it("a generation staged before turning off is never published", async () => {
    const t = setup({}, [{ key: "k1", name: "a.md", text: "x", dirty: true }]);
    await t.writer.start();
    // Stage resolves, then the setting flips before the commit decision is applied.
    const stage = t.host.api.stage;
    t.host.api.stage = async (...args) => { const result = await stage(...args); await t.writer.setEnabled(false); return result; };
    await vi.advanceTimersByTimeAsync(1_100);
    expect(t.host.published).toEqual([]);
    expect(t.host.abandoned).toBe(1);
  });

  it("shows the one-time notice on the first unsaved edit, and Turn off turns recovery off", async () => {
    const t = setup({ noticeSeen: false }, [{ key: "k1", name: "a.md", text: "x", dirty: false }]);
    await t.writer.start();
    expect(t.notices()).toBe(0);
    t.open.docs[0] = { key: "k1", name: "a.md", text: "xy", dirty: true };
    t.writer.touch();
    await vi.advanceTimersByTimeAsync(400);
    t.writer.touch();
    await vi.advanceTimersByTimeAsync(400);
    expect(t.notices()).toBe(1);
    await t.writer.answerNotice(true);
    expect(t.host.noticeAnswers).toBe(1);
    expect(t.host.sets).toEqual([false]);
    expect(t.writer.enabled).toBe(false);

    const seen = setup({ noticeSeen: true }, [{ key: "k1", name: "a.md", text: "x", dirty: true }]);
    await seen.writer.start();
    expect(seen.notices()).toBe(0);
  });

  it("on a clean exit keeps only the undecided entries from an earlier crash", async () => {
    const t = setup({ entries: [{ id: "crash1", name: "old.md", bytes: 3, snapshotMs: 5 }] }, [{ key: "k1", name: "a.md", text: "x", dirty: true }]);
    await t.writer.start();
    await vi.advanceTimersByTimeAsync(1_100);
    expect(names(latest(t.host))).toEqual(["a.md"]);
    // The exit guard discarded the edit; the final generation drops this run's documents.
    await t.writer.finalize();
    expect(latest(t.host)).toEqual({ documents: [], carried: ["crash1"] });
    t.writer.touch();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(latest(t.host)).toEqual({ documents: [], carried: ["crash1"] });
  });

  it("pauses visibly when the host refuses for capacity, and resumes after a retry", async () => {
    const t = setup({}, [{ key: "k1", name: "a.md", text: "x", dirty: true }]);
    await t.writer.start();
    t.host.stageResult = { outcome: "refused", code: "capacity" };
    await vi.advanceTimersByTimeAsync(1_100);
    expect(t.conditions).toContainEqual({ kind: "paused", reason: "capacity" });
    t.host.stageResult = null;
    t.writer.retry();
    await vi.advanceTimersByTimeAsync(6_000);
    expect(names(latest(t.host))).toEqual(["a.md"]);
    expect(t.writer.current).toEqual({ kind: "on" });
  });

  it("on Windows a pause ends only with Retry, also when the text is shortened or another document closed", async () => {
    const long = { key: "k1", name: "a.md", text: "a long text", dirty: true };
    const t = setup({}, [long, { ...long, key: "k2" }]);
    await t.writer.start();
    t.host.stageResult = { outcome: "refused", code: "capacity" };
    await vi.advanceTimersByTimeAsync(1_100);
    t.host.stageResult = null;
    t.open.docs = [{ ...long, text: "short" }];
    t.writer.touch();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(t.writer.current).toEqual({ kind: "paused", reason: "capacity" });
    expect(t.host.published).toEqual([]);
  });

  it("shows recovery as off when another Windows session turned it off, not as a failed write", async () => {
    const t = setup({}, [{ key: "k1", name: "a.md", text: "one", dirty: true }]);
    await t.writer.start();
    t.host.status.enabled = false;
    t.host.status.state = "off";
    await vi.advanceTimersByTimeAsync(1_100);
    expect(t.writer.current).toEqual({ kind: "off" });
    expect(t.writer.enabled).toBe(false);
    expect(t.conditions.some(condition => condition.kind === "paused")).toBe(false);
  });

  it("lets the host finish that deletion when the app closes before its next copy", async () => {
    const t = setup({}, [{ key: "k1", name: "a.md", text: "one", dirty: true }]);
    await t.writer.start();
    await vi.advanceTimersByTimeAsync(1_100);
    t.host.status.enabled = false;
    const status = vi.spyOn(t.host.api, "status");
    t.open.docs = [];
    await t.writer.finalize();
    expect(status).toHaveBeenCalledOnce();
  });

  it("goes on when another Windows session turned recovery off and on again", async () => {
    // Refused while that deletion is unfinished; asking for the status finishes it.
    const t = setup({}, [{ key: "k1", name: "a.md", text: "one", dirty: true }]);
    await t.writer.start();
    t.host.stageResult = { outcome: "refused", code: "off" };
    const status = t.host.api.status;
    t.host.api.status = async () => { t.host.stageResult = null; return status(); };
    await vi.advanceTimersByTimeAsync(10_000);
    expect(latest(t.host)?.documents.map(doc => doc.text)).toEqual(["one"]);
    expect(t.writer.current).toEqual({ kind: "on" });
  });

  it.each(["capacity", "unknown-version"] as const)("keeps showing why the host refused (%s)", async code => {
    const t = setup({}, [{ key: "k1", name: "a.md", text: "x", dirty: true }]);
    await t.writer.start();
    t.host.stageResult = { outcome: "refused", code };
    await vi.advanceTimersByTimeAsync(20_000);
    expect(t.conditions.at(-1)).toEqual({ kind: "paused", reason: code });
    expect(t.writer.current).toEqual({ kind: "paused", reason: code });
  });

  it("is paused when another window holds the folder, and reports a failed deletion", async () => {
    const locked = setup({ state: "locked" }, [{ key: "k1", name: "a.md", text: "x", dirty: true }]);
    await locked.writer.start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(locked.host.stages).toEqual([]);
    expect(locked.writer.current).toEqual({ kind: "paused", reason: "locked" });

    const failed = setup({ enabled: false, state: "deletion-failed" });
    await failed.writer.start();
    expect(failed.writer.current).toEqual({ kind: "deletion-failed" });
  });

  it("writes again after a publish that was not durable", async () => {
    const t = setup({}, [{ key: "k1", name: "a.md", text: "x", dirty: true }]);
    await t.writer.start();
    t.host.commitResult = { outcome: "not-durable" };
    await vi.advanceTimersByTimeAsync(1_100);
    expect(t.writer.current).toEqual({ kind: "paused", reason: "write-failed" });
    t.host.commitResult = null;
    // Paused visibly: nothing more is written until Retry.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.host.published).toEqual([]);
    await t.writer.retry();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(names(latest(t.host))).toEqual(["a.md"]);
    expect(t.writer.current).toEqual({ kind: "on" });
  });

  it("retries a failed removal-only generation, so saved text does not stay on disk", async () => {
    const t = setup({}, [{ key: "k1", name: "a.md", text: "secret", dirty: true }]);
    await t.writer.start();
    await vi.advanceTimersByTimeAsync(1_100);
    expect(names(latest(t.host))).toEqual(["a.md"]);
    // Saved: the next generation only removes it, and its publish fails.
    t.open.docs = [{ key: "k1", name: "a.md", text: "secret", dirty: false }];
    t.host.commitResult = { outcome: "failed" };
    t.writer.touch();
    await vi.advanceTimersByTimeAsync(6_000);
    expect(names(latest(t.host))).toEqual(["a.md"]);
    expect(t.writer.current).toEqual({ kind: "paused", reason: "write-failed" });
    t.host.commitResult = null;
    await t.writer.retry();
    await vi.advanceTimersByTimeAsync(6_000);
    expect(latest(t.host)).toEqual({ documents: [], carried: [] });
    expect(t.writer.current).toEqual({ kind: "on" });
  });

  it("defers a due generation while a mode transition owns the documents, then writes them", async () => {
    const t = setup({}, [{ key: "k1", name: "a.md", text: "x", dirty: true }]);
    await t.writer.start();
    // The generation becomes due mid-transition: nothing is staged, least of all an empty set.
    t.open.transitioning = true;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(t.host.stages).toEqual([]);
    t.open.transitioning = false;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(names(latest(t.host))).toEqual(["a.md"]);
    expect(t.host.stages.every(stage => stage.documents.length > 0)).toBe(true);
  });

  it("asks the host again on Retry after the folder was locked at start", async () => {
    const t = setup({ state: "locked" }, [{ key: "k1", name: "a.md", text: "x", dirty: true }]);
    await t.writer.start();
    expect(t.writer.current).toEqual({ kind: "paused", reason: "locked" });
    // The other window closed.
    t.host.status.state = "ready";
    await t.writer.retry();
    expect(t.writer.current).toEqual({ kind: "on" });
    await vi.advanceTimersByTimeAsync(1_100);
    expect(names(latest(t.host))).toEqual(["a.md"]);
  });

  it("writes the clean-exit generation without waiting for a slow write, which can never land after it", async () => {
    const t = setup({ entries: [{ id: "crash1", name: "old.md", bytes: 3, snapshotMs: 5 }] }, [{ key: "k1", name: "a.md", text: "x", dirty: true }]);
    await t.writer.start();
    let release = (): void => {};
    t.host.hold = new Promise<void>(resolve => { release = resolve; });
    await vi.advanceTimersByTimeAsync(1_100); // the first generation is due and now stuck staging
    expect(t.host.published).toEqual([]);
    await t.writer.finalize(); // resolves although the earlier write has not finished
    expect(latest(t.host)).toEqual({ documents: [], carried: ["crash1"] });
    release();
    await vi.advanceTimersByTimeAsync(60_000);
    // The late ordinary stage was refused outright: only the final generation was ever staged.
    expect(t.host.stages).toEqual([{ documents: [], carried: ["crash1"] }]);
    expect(t.host.published).toHaveLength(1);
    expect(latest(t.host)).toEqual({ documents: [], carried: ["crash1"] });
    expect(t.writer.current).toEqual({ kind: "on" });
  });

  it("shows no pause when an ordinary publish is overtaken by the clean-exit generation", async () => {
    const t = setup({}, [{ key: "k1", name: "a.md", text: "x", dirty: true }]);
    await t.writer.start();
    let release = (): void => {};
    t.host.commitHold = new Promise<void>(resolve => { release = resolve; });
    await vi.advanceTimersByTimeAsync(1_100); // staged and admitted; the publish is now waiting
    await t.writer.finalize();
    release();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(latest(t.host)).toEqual({ documents: [], carried: [] });
    expect(t.conditions.some(condition => condition.kind === "paused")).toBe(false);
  });

  it("reports copies left from a failed deletion when recovery is turned back on", async () => {
    const t = setup({ enabled: true, state: "deletion-failed" });
    await t.writer.start();
    expect(t.writer.current).toEqual({ kind: "deletion-failed" });
  });

  describe("Recovered work (R4)", () => {
    const DAY = 24 * 60 * 60 * 1000;
    const crashed = (now: number) => ({
      entries: [
        { id: "old1", name: "old.md", bytes: 3, snapshotMs: now - 8 * DAY },
        { id: "new1", name: "new.md", bytes: 3, snapshotMs: now - 60_000 },
      ],
      damaged: 1,
    });

    it("offers the undecided entries, oldest first, flags those over seven days, and counts damaged ones", async () => {
      const t = setup(crashed(Date.now()));
      let changes = 0;
      const writer = new RecoveryWriter({ host: t.host.api, list: () => [], onOffers: () => { changes += 1; } });
      await writer.start();
      expect(writer.offers.map(offer => [offer.id, offer.name, offer.old])).toEqual([["old1", "old.md", true], ["new1", "new.md", false]]);
      expect(writer.damaged).toBe(1);
      expect(changes).toBe(1);
    });

    it("restores an entry into a document and keeps it on disk under the same id until that document is saved", async () => {
      const t = setup(crashed(Date.now()));
      t.host.texts.set("new1", { name: "new.md", text: "recovered text" });
      await t.writer.start();
      const read = await t.writer.readOffer("new1");
      expect(read).toEqual({ name: "new.md", text: "recovered text" });
      // The shell opens it as a new unsaved document, then hands it over.
      t.open.docs = [{ key: "k9", name: "new (recovered).md", text: "recovered text", dirty: true }];
      t.writer.adoptRestored("new1", { key: "k9", text: "recovered text" });
      expect(t.writer.offers.map(offer => offer.id)).toEqual(["old1"]);
      t.writer.touch();
      t.open.docs[0] = { key: "k9", name: "new (recovered).md", text: "recovered text, edited", dirty: true };
      t.writer.touch();
      await vi.advanceTimersByTimeAsync(2_000);
      // Written under the same id, with the undecided entry still carried.
      expect(latest(t.host)).toEqual({
        documents: [{ id: "new1", name: "new (recovered).md", snapshotMs: expect.any(Number), text: "recovered text, edited" }],
        carried: ["old1"],
      });
      // Saved: its entry goes.
      t.open.docs[0] = { key: "k9", name: "new (recovered).md", text: "recovered text, edited", dirty: false };
      t.writer.touch();
      await vi.advanceTimersByTimeAsync(6_000);
      expect(latest(t.host)).toEqual({ documents: [], carried: ["old1"] });
    });

    it("discards one entry, then all, and writes generations without them", async () => {
      const t = setup(crashed(Date.now()));
      await t.writer.start();
      t.writer.discard("old1");
      expect(t.writer.offers.map(offer => offer.id)).toEqual(["new1"]);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(latest(t.host)).toEqual({ documents: [], carried: ["new1"] });
      t.writer.discardAll();
      expect(t.writer.offers).toEqual([]);
      await vi.advanceTimersByTimeAsync(6_000);
      expect(latest(t.host)).toEqual({ documents: [], carried: [] });
    });

    it("reads nothing for an entry it does not offer, and nothing while off", async () => {
      const t = setup(crashed(Date.now()));
      t.host.texts.set("new1", { name: "new.md", text: "x" });
      await t.writer.start();
      expect(await t.writer.readOffer("someone-else")).toBeNull();
      await t.writer.setEnabled(false);
      expect(t.writer.offers).toEqual([]);
      expect(await t.writer.readOffer("new1")).toBeNull();
      expect(t.host.reads).toEqual([]);
    });

    it("reads an entry once for a double Restore, and opens nothing discarded while it was read", async () => {
      const t = setup(crashed(Date.now()));
      t.host.texts.set("new1", { name: "new.md", text: "x" });
      await t.writer.start();
      let release = (): void => {};
      t.host.readHold = new Promise<void>(resolve => { release = resolve; });
      const first = t.writer.readOffer("new1");
      expect(await t.writer.readOffer("new1")).toBeNull(); // the second click while the first reads
      t.writer.discard("new1"); // Discard wins the race
      release();
      expect(await first).toBeNull();
      expect(t.host.reads).toEqual(["new1"]);
      expect(t.writer.isOffered("new1")).toBe(false);
    });

    it("never leaves a document unprotected when its entry was no longer undecided", async () => {
      const t = setup(crashed(Date.now()));
      await t.writer.start();
      t.writer.discard("new1");
      // A document opened anyway is admitted as new unsaved work under a fresh id.
      t.open.docs = [{ key: "k9", name: "new (recovered).md", text: "late", dirty: true }];
      t.writer.adoptRestored("new1", { key: "k9", text: "late" });
      t.writer.touch();
      await vi.advanceTimersByTimeAsync(6_000);
      const written = latest(t.host)!;
      expect(written.documents.map(doc => doc.text)).toEqual(["late"]);
      expect(written.documents[0]!.id).not.toBe("new1");
    });

    it("carries a copy that only could not be read now, also at a clean exit, until it is discarded", async () => {
      const start = async () => {
        const t = setup({ damaged: 1, unreadable: ["held"] });
        await t.writer.start();
        return t;
      };
      const kept = await start();
      expect(kept.writer.held).toBe(1);
      await kept.writer.finalize();
      expect(kept.host.published.at(-1)?.carried).toEqual(["held"]);
      const discarded = await start();
      discarded.writer.discardDamaged();
      await vi.advanceTimersByTimeAsync(6_000);
      expect(discarded.host.published.at(-1)?.carried).toEqual([]);
      // Discard all is about the offered copies, so it leaves this one.
      const all = setup({ ...crashed(Date.now()), unreadable: ["held"] });
      await all.writer.start();
      all.writer.discardAll();
      await vi.advanceTimersByTimeAsync(6_000);
      expect(latest(all.host)).toEqual({ documents: [], carried: ["held"] });
    });

    it("never publishes a write in flight that still carries a copy discarded meanwhile", async () => {
      const t = setup({ damaged: 1, unreadable: ["held"] }, [{ key: "k1", name: "a.md", text: "x", dirty: true }]);
      await t.writer.start();
      let release = (): void => {};
      t.host.hold = new Promise<void>(resolve => { release = resolve; });
      await vi.advanceTimersByTimeAsync(1_100); // the write is staged with "held", and waits
      t.writer.discardDamaged();
      t.host.hold = null;
      release();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(t.host.stages[0]?.carried).toEqual(["held"]);
      expect(t.host.published.map(generation => generation.carried)).toEqual([[]]);
    });

    it("discards the damaged entries by writing a generation without them", async () => {
      const t = setup(crashed(Date.now()));
      await t.writer.start();
      expect(t.host.published).toEqual([]);
      t.writer.discardDamaged();
      expect(t.writer.damaged).toBe(0);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(latest(t.host)).toEqual({ documents: [], carried: ["old1", "new1"] });
    });

    it("keeps offers undecided across a clean exit", async () => {
      const t = setup(crashed(Date.now()));
      await t.writer.start();
      await t.writer.finalize();
      expect(latest(t.host)).toEqual({ documents: [], carried: ["old1", "new1"] });
    });
  });

  describe("in the browser: other tabs, downloads and a page that goes away", () => {
    /** A host that reports changes made by other tabs. */
    function setupTabs(initial: Partial<RecoveryStatus> = {}, docs: RecoveryDocument[] = []) {
      const t = setup(initial, docs);
      let changed = (_room?: boolean): void => {};
      const store = {
        discards: [] as string[][],
        afterStage: async (): Promise<void> => undefined,
        beforeCommit: async (): Promise<void> => undefined,
        /** What the browser answers to a discard. */
        discard: async (ids: string[]): Promise<boolean> => {
          t.host.status.entries = t.host.status.entries.filter(entry => !ids.includes(entry.id));
          return true;
        },
      };
      const look = { status: t.host.api.status };
      const writer = new RecoveryWriter({
        host: {
          ...t.host.api,
          status: () => look.status(),
          onChange: callback => { changed = callback; return () => {}; },
          stage: async (...args) => { const result = await t.host.api.stage(...args); await store.afterStage(); return result; },
          commit: async (stage, publish) => { await store.beforeCommit(); return t.host.api.commit(stage, publish); },
          discard: ids => { store.discards.push(ids); return store.discard(ids); },
        },
        list: () => t.open.docs.map(doc => ({ ...doc })),
        newId: () => "mine",
        onCondition: condition => t.conditions.push(condition),
      });
      return { ...t, store, look, writer, hear: (room?: boolean) => { changed(room); }, changed: async (room?: boolean) => { changed(room); await vi.advanceTimersByTimeAsync(0); } };
    }
    const mine = { key: "k1", name: "a.md", text: "typed", dirty: true };
    const left = { id: "old", name: "old.md", bytes: 3, snapshotMs: 900_000 };

    it("a downloaded text ends its copy until the next edit", async () => {
      const t = setupTabs({}, [mine, { ...mine, key: "k2", name: "b.md", text: "other" }]);
      await t.writer.start();
      await vi.advanceTimersByTimeAsync(1_100);
      expect(names(latest(t.host))).toEqual(["a.md", "b.md"]);
      t.writer.savedCopy("typed");
      await vi.advanceTimersByTimeAsync(6_000);
      expect(names(latest(t.host))).toEqual(["b.md"]);
      t.open.docs[0] = { ...mine, text: "typed more" };
      t.writer.touch();
      await vi.advanceTimersByTimeAsync(6_000);
      expect(names(latest(t.host))).toEqual(["a.md", "b.md"]);
    });

    it("a downloaded document that is closed and brought back is not copied again until it is edited", async () => {
      const t = setupTabs({}, [mine]);
      await t.writer.start();
      await t.writer.flush();
      t.writer.savedCopy("typed");
      await vi.advanceTimersByTimeAsync(400);
      t.open.docs = [];
      t.writer.touch();
      await vi.advanceTimersByTimeAsync(400);
      t.open.docs = [{ ...mine, key: "k9", from: "k1" }];
      t.writer.touch();
      await vi.advanceTimersByTimeAsync(6_000);
      expect(latest(t.host)?.documents).toEqual([]);
      t.open.docs = [{ ...mine, key: "k9", text: "typed on", from: "k1" }];
      t.writer.touch();
      await vi.advanceTimersByTimeAsync(6_000);
      expect(latest(t.host)?.documents.map(doc => doc.text)).toEqual(["typed on"]);
    });

    it("a downloaded document closed and brought back before the writer looked is not copied again", async () => {
      const t = setupTabs({}, [mine]);
      await t.writer.start();
      await t.writer.flush();
      t.writer.savedCopy("typed");
      await t.writer.flush();
      t.open.docs = [{ ...mine, key: "k9", from: "k1" }];
      t.writer.touch();
      await vi.advanceTimersByTimeAsync(6_000);
      expect(latest(t.host)?.documents).toEqual([]);
    });

    it("an edit that is undone ends the copy, and so does closing and bringing back an untouched file", async () => {
      const file = { ...mine, text: "as opened", dirty: false };
      const t = setupTabs({}, [file]);
      await t.writer.start();
      t.open.docs = [mine];
      await t.writer.flush();
      expect(names(latest(t.host))).toEqual(["a.md"]);
      t.open.docs = [{ ...file, dirty: true }];
      await t.writer.flush();
      expect(latest(t.host)?.documents).toEqual([]);
      t.open.docs = [];
      await t.writer.flush();
      t.open.docs = [{ ...file, key: "k9", dirty: true, from: "k1" }];
      await t.writer.flush();
      expect(latest(t.host)?.documents).toEqual([]);
      t.open.docs = [{ ...file, key: "k9", text: "edited", dirty: true, from: "k1" }];
      await t.writer.flush();
      expect(latest(t.host)?.documents.map(doc => doc.text)).toEqual(["edited"]);
    });

    it("a file edited right after it opened, before recovery had started, still ends its copy when undone", async () => {
      const file = { ...mine, text: "as opened", dirty: false };
      const t = setupTabs({}, [file]);
      t.writer.touch();
      t.open.docs = [mine];
      await t.writer.start();
      await t.writer.flush();
      expect(names(latest(t.host))).toEqual(["a.md"]);
      t.open.docs = [{ ...file, dirty: true }];
      await t.writer.flush();
      expect(latest(t.host)?.documents).toEqual([]);
    });

    it("text undone to what the file held before Save is copied again once Save wrote another", async () => {
      const file = { ...mine, text: "A", dirty: false };
      const t = setupTabs({}, [file]);
      await t.writer.start();
      t.open.docs = [{ ...file, text: "B", dirty: true }];
      await t.writer.flush();
      t.open.docs = [{ ...file, text: "A", dirty: true }];
      t.writer.savedText("k1", "B");
      await t.writer.flush();
      expect(latest(t.host)?.documents.map(doc => doc.text)).toEqual(["A"]);
    });

    it("edited, downloaded and closed at once: Undo close does not copy it, also later", async () => {
      const t = setupTabs({}, [mine]);
      await t.writer.start();
      await t.writer.flush();
      t.open.docs = [{ ...mine, text: "typed more" }];
      t.writer.savedCopy("typed more");
      t.open.docs = [];
      t.writer.touch();
      await vi.advanceTimersByTimeAsync(1_000);
      t.open.docs = [{ ...mine, key: "k9", text: "typed more", from: "k1" }];
      await t.writer.flush();
      expect(latest(t.host)?.documents).toEqual([]);
    });

    it("closing another file does not touch a document that Undo close brought back", async () => {
      const empty = { key: "e", name: "empty.md", text: "", dirty: false };
      const t = setupTabs({}, [empty, { ...mine, text: "# Notes", dirty: false }]);
      await t.writer.start();
      t.open.docs = [empty, { ...mine, text: "" }];
      await t.writer.flush();
      t.open.docs = [empty];
      await t.writer.flush();
      t.open.docs = [empty, { ...mine, key: "k9", text: "", from: "k1" }];
      await t.writer.flush();
      t.open.docs = [{ ...mine, key: "k9", text: "", from: "k1" }];
      await t.writer.flush();
      expect(latest(t.host)?.documents.map(doc => doc.text)).toEqual([""]);
      // Back to what its own file holds: nothing to keep.
      t.open.docs = [{ ...mine, key: "k9", text: "# Notes", from: "k1" }];
      await t.writer.flush();
      expect(latest(t.host)?.documents).toEqual([]);
    });

    it.each(["before", "while"])("a text downloaded %s recovery was off is not copied when it is on again", async when => {
      const t = setupTabs({}, [mine]);
      await t.writer.start();
      await t.writer.flush();
      if (when === "before") t.writer.savedCopy("typed");
      await t.writer.setEnabled(false);
      if (when === "while") t.writer.savedCopy("typed");
      t.open.docs.push({ key: "k2", name: "b.md", text: "opened", dirty: false });
      t.writer.touch();
      await t.writer.setEnabled(true);
      await t.writer.flush();
      expect(latest(t.host)?.documents ?? []).toEqual([]);
    });

    it("a file that changed while recovery was off is not taken for what it held before", async () => {
      const file = { ...mine, text: "A", dirty: false };
      const t = setupTabs({}, [file]);
      await t.writer.start();
      await t.writer.flush();
      await t.writer.setEnabled(false);
      t.open.docs = [{ ...file, text: "B" }]; // reloaded from disk
      t.writer.touch();
      t.open.docs = [{ ...file, text: "A", dirty: true }];
      t.writer.touch();
      await t.writer.setEnabled(true);
      await t.writer.flush();
      expect(latest(t.host)?.documents.map(doc => doc.text)).toEqual(["A"]);
    });

    it("says text is not kept from the moment Turn off is chosen, and flush says whether all is stored", async () => {
      const t = setupTabs({}, [mine]);
      await t.writer.start();
      expect(t.writer.keeping).toBe(true);
      expect(await t.writer.flush()).toBe(true);
      const off = t.writer.setEnabled(false);
      expect(t.writer.keeping).toBe(false);
      expect(await t.writer.flush()).toBe(false);
      await off;
      await t.writer.setEnabled(true);
      expect(await t.writer.flush()).toBe(true);
      t.host.commitResult = { outcome: "failed" };
      t.open.docs = [{ ...mine, text: "typed more" }];
      expect(await t.writer.flush()).toBe(false);
      expect(t.writer.keeping).toBe(false);
    });

    it("before a reload it notices that another tab turned recovery off, or off and on", async () => {
      for (const on of [false, true]) {
        const t = setupTabs({}, [mine]);
        await t.writer.start();
        expect(await t.writer.secure()).toBe(true);
        t.host.status.epoch += on ? 2 : 1;
        t.host.status.enabled = on;
        t.host.status.state = on ? "ready" : "off";
        expect(await t.writer.flush(), "nothing waits here").toBe(true);
        const writes = t.host.published.length;
        // On again: what the other tab deleted is written once more.
        expect(await t.writer.secure()).toBe(on);
        expect(t.host.published.length - writes).toBe(on ? 1 : 0);
      }
    });

    it("before a reload it waits for what was typed while the store was asked", async () => {
      for (const fails of [false, true]) {
        const t = setupTabs({}, [mine]);
        await t.writer.start();
        await t.writer.flush();
        // Typed during the look: its write begins and its commit takes a while.
        const status = t.host.api.status;
        t.look.status = async () => {
          t.look.status = status;
          t.open.docs = [{ ...mine, text: "typed meanwhile" }];
          if (fails) t.host.commitResult = { outcome: "failed" };
          await new Promise<void>(begun => {
            t.store.beforeCommit = () => { begun(); return new Promise(resolve => { setTimeout(resolve, 500); }); };
            void t.writer.flush();
          });
          return status();
        };
        const secured = t.writer.secure();
        await vi.advanceTimersByTimeAsync(2_000);
        expect(await secured).toBe(!fails);
        if (!fails) expect(latest(t.host)?.documents[0]?.text).toBe("typed meanwhile");
      }
    });

    it("a new document with the text of a file closed before has its own copy", async () => {
      const t = setupTabs({}, [{ ...mine, text: "# Notes", dirty: false }]);
      await t.writer.start();
      await t.writer.flush();
      t.open.docs = [];
      await t.writer.flush();
      t.open.docs = [{ ...mine, key: "k9", text: "# Notes" }];
      await t.writer.flush();
      expect(latest(t.host)?.documents.map(doc => doc.text)).toEqual(["# Notes"]);
    });

    // The web app looks at a document as it opens, the shell only after it is adopted.
    it.each([true, false])("a restored copy with the text of a file closed before is kept until it is saved (looked at first: %s)", async lookedAt => {
      const t = setupTabs({ entries: [{ ...left }] }, [{ ...mine, text: "same", dirty: false }]);
      await t.writer.start();
      await t.writer.flush();
      t.open.docs = [];
      await t.writer.flush();
      t.open.docs = [{ key: "r", name: "old (recovered).md", text: "same", dirty: true }];
      if (lookedAt) t.writer.touch();
      t.writer.adoptRestored("old", { key: "r", text: "same" });
      await t.writer.flush();
      expect(t.store.discards.flat()).not.toContain("old");
      t.open.docs = [{ key: "r", name: "old (recovered).md", text: "same, edited", dirty: true }];
      await t.writer.flush();
      expect(latest(t.host)?.documents.map(doc => doc.id)).toEqual(["old"]);
    });

    it("the notice counts as answered here once another tab answered it", async () => {
      const t = setupTabs({ noticeSeen: false }, [mine]);
      await t.writer.start();
      expect(t.writer.noticeAnswered).toBe(false);
      t.host.status.noticeSeen = true;
      await t.changed();
      expect(t.writer.noticeAnswered).toBe(true);
    });

    it("flush writes what is waiting at once, and nothing when nothing waits", async () => {
      const t = setupTabs({}, [mine]);
      await t.writer.start();
      await t.writer.flush();
      expect(latest(t.host)?.documents[0]?.text).toBe("typed");
      t.open.docs[0] = { ...mine, text: "typed, then left" };
      t.writer.touch();
      await t.writer.flush();
      expect(latest(t.host)?.documents[0]?.text).toBe("typed, then left");
      const written = t.host.published.length;
      await t.writer.flush();
      expect(t.host.published).toHaveLength(written);
    });

    it("flush during a write also writes what was typed since", async () => {
      const t = setupTabs({}, [mine]);
      await t.writer.start();
      const first = t.writer.flush();
      t.open.docs[0] = { ...mine, text: "newest" };
      t.writer.touch();
      await Promise.all([first, t.writer.flush()]);
      expect(latest(t.host)?.documents[0]?.text).toBe("newest");
    });

    it("flush also writes a document opened during a slow write after which another was due", async () => {
      const t = setupTabs({}, [mine]);
      let release = (): void => {};
      await t.writer.start();
      const slow = new Promise<void>(resolve => { release = resolve; });
      t.store.beforeCommit = () => slow;
      await vi.advanceTimersByTimeAsync(1_100);
      t.open.docs[0] = { ...mine, text: "typed more" };
      t.writer.touch();
      await vi.advanceTimersByTimeAsync(10_000);
      t.open.docs = [...t.open.docs, { ...mine, key: "k2", name: "b.md", text: "opened last" }];
      const flushed = t.writer.flush();
      t.store.beforeCommit = async () => undefined;
      release();
      await flushed;
      expect(latest(t.host)?.documents.map(doc => doc.text)).toEqual(["typed more", "opened last"]);
    });

    it("another tab turning recovery off or on is followed", async () => {
      const t = setupTabs({}, [mine]);
      await t.writer.start();
      Object.assign(t.host.status, { enabled: false, state: "off" });
      await t.changed();
      expect(t.writer.current).toEqual({ kind: "off" });
      t.writer.touch();
      await vi.advanceTimersByTimeAsync(6_000);
      expect(t.host.stages).toEqual([]);
      Object.assign(t.host.status, { enabled: true, state: "ready" });
      await t.changed();
      await vi.advanceTimersByTimeAsync(6_000);
      expect(names(latest(t.host))).toEqual(["a.md"]);
    });

    it("a copy decided on in another tab is no longer offered or carried", async () => {
      const t = setupTabs({ entries: [left] }, []);
      await t.writer.start();
      expect(t.writer.offers).toHaveLength(1);
      t.host.status.entries = [];
      await t.changed();
      expect(t.writer.offers).toEqual([]);
      t.open.docs = [mine];
      t.writer.touch();
      await vi.advanceTimersByTimeAsync(6_000);
      expect(latest(t.host)?.carried).toEqual([]);
    });

    it("a discarded copy the host still lists is not offered again", async () => {
      const t = setupTabs({ entries: [left, { ...left, id: "other" }] }, []);
      t.store.discard = () => new Promise(() => undefined);
      await t.writer.start();
      t.writer.discard("old");
      await t.changed(); // Another tab decided on something else before that was on disk.
      expect(t.writer.offers.map(offer => offer.id)).toEqual(["other"]);
    });

    it("a discard the browser could not store is said, and the copy is offered again", async () => {
      const t = setupTabs({ entries: [left] }, []);
      t.store.discard = async () => false;
      await t.writer.start();
      t.writer.discardAll();
      expect(t.writer.offers).toEqual([]);
      await vi.advanceTimersByTimeAsync(0);
      expect(t.conditions.at(-1)).toEqual({ kind: "paused", reason: "write-failed" });
      expect(t.writer.offers.map(offer => offer.id)).toEqual(["old"]);
    });

    it("copies of closed tabs do not count against this tab's limit, and can be discarded when it is reached", async () => {
      const large = Array.from({ length: 40 }, (_, at) => ({ ...left, id: `old${at}`, bytes: 1_000_000 }));
      const t = setupTabs({ entries: large }, [mine]);
      await t.writer.start();
      await vi.advanceTimersByTimeAsync(1_100);
      expect(names(latest(t.host))).toEqual(["a.md"]);
      t.open.docs = [{ ...mine, text: "x".repeat(25_000_001) }];
      t.writer.touch();
      await vi.advanceTimersByTimeAsync(6_000);
      expect(t.writer.current).toEqual({ kind: "paused", reason: "capacity" });
      t.writer.discard("old3");
      expect(t.store.discards).toEqual([["old3"]]);
    });

    it.each(["this tab", "another tab"])("goes on copying by itself once a copy discarded in %s made room", async where => {
      const t = setupTabs({ entries: [left] }, [mine]);
      t.host.stageResult = { outcome: "refused", code: "full" };
      await t.writer.start();
      await vi.advanceTimersByTimeAsync(1_100);
      expect(t.writer.current).toEqual({ kind: "paused", reason: "full" });
      t.host.stageResult = null;
      if (where === "this tab") t.writer.discard("old");
      else { t.host.status.entries = []; await t.changed(); }
      await vi.advanceTimersByTimeAsync(6_000);
      expect(names(latest(t.host))).toEqual(["a.md"]);
      expect(t.writer.current).toEqual({ kind: "on" });
    });

    /** A tab without room whose first Discard the browser refused. */
    async function refusedDiscard() {
      const t = setupTabs({ entries: [left] }, [mine]);
      t.host.stageResult = { outcome: "refused", code: "full" };
      await t.writer.start();
      await vi.advanceTimersByTimeAsync(1_100);
      const works = t.store.discard;
      t.store.discard = async () => false;
      t.writer.discard("old");
      await vi.advanceTimersByTimeAsync(6_000);
      expect(t.writer.current).toEqual({ kind: "paused", reason: "write-failed" });
      expect(t.writer.offers.map(offer => offer.id)).toEqual(["old"]);
      t.store.discard = works;
      t.host.stageResult = null;
      return t;
    }
    it.each(["this tab discards it again", "another tab saves something"])("goes on copying after a refused discard once %s", async how => {
      const t = await refusedDiscard();
      if (how.startsWith("this")) t.writer.discard("old"); else await t.changed(true);
      await vi.advanceTimersByTimeAsync(6_000);
      expect(names(latest(t.host))).toEqual(["a.md"]);
      expect(t.writer.current).toEqual({ kind: "on" });
    });

    it.each(["stage", "commit"])("goes on copying when room was made while the %s that failed was under way", async at => {
      const t = setupTabs({}, [mine]);
      await t.writer.start();
      const other = async () => { t.host.stageResult = null; t.store.afterStage = t.store.beforeCommit = async () => undefined; t.hear(true); };
      if (at === "stage") {
        t.host.stageResult = { outcome: "refused", code: "full" };
        t.store.afterStage = other;
      } else t.store.beforeCommit = async () => { await other(); throw new Error("refused"); };
      await vi.advanceTimersByTimeAsync(12_000);
      expect(names(latest(t.host))).toEqual(["a.md"]);
      expect(t.writer.current).toEqual({ kind: "on" });
    });

    it.each(["full", "capacity"] as const)("tries again by itself when the text refused as %s is shortened, not when it grows", async code => {
      const t = setupTabs({}, [{ ...mine, text: "a long text" }]);
      t.host.stageResult = { outcome: "refused", code };
      await t.writer.start();
      await vi.advanceTimersByTimeAsync(1_100);
      expect(t.writer.current).toEqual({ kind: "paused", reason: code });
      t.host.stageResult = null;
      t.open.docs = [{ ...mine, text: "a longer text" }];
      t.writer.touch();
      await vi.advanceTimersByTimeAsync(6_000);
      expect(t.writer.current).toEqual({ kind: "paused", reason: code });
      t.open.docs = [{ ...mine, text: "short" }];
      t.writer.touch();
      await vi.advanceTimersByTimeAsync(6_000);
      expect(latest(t.host)?.documents.map(doc => doc.text)).toEqual(["short"]);
      expect(t.writer.current).toEqual({ kind: "on" });
    });

    it.each(["stage", "commit"])("goes on copying when the text is shortened while the %s that failed is under way", async at => {
      const long = { ...mine, text: "x".repeat(100) };
      const t = setupTabs({}, [long]);
      await t.writer.start();
      let fails = 0;
      // Room for 20 letters. The first try takes two seconds, and the text is shortened meanwhile.
      const slow = async (): Promise<void> => {
        const { length } = t.open.docs[0]!.text;
        if (fails === 0) await new Promise(resolve => { setTimeout(resolve, 2_000); });
        if (fails === 0 || length > 20) fails += 1;
      };
      if (at === "stage") {
        t.host.stageResult = { outcome: "refused", code: "full" };
        t.store.afterStage = async () => { await slow(); if (t.open.docs[0]!.text.length <= 20) t.host.stageResult = null; };
      } else t.store.beforeCommit = async () => { const before = fails; await slow(); if (fails > before) throw new Error("no room"); };
      await vi.advanceTimersByTimeAsync(1_200);
      t.open.docs = [{ ...mine, text: "short" }];
      t.writer.touch();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(t.writer.current).toEqual({ kind: "on" }); // Still under way, and the shorter text was already looked at.
      await vi.advanceTimersByTimeAsync(8_000);
      expect(fails).toBe(1);
      expect(latest(t.host)?.documents.map(doc => doc.text)).toEqual(["short"]);
      expect(t.writer.current).toEqual({ kind: "on" });
    });

    it("goes on copying when a copy was deleted here, although the text left is longer than what was refused", async () => {
      const t = setupTabs({}, [mine]);
      await t.writer.start();
      await vi.advanceTimersByTimeAsync(1_100);
      t.host.commitResult = { outcome: "full" };
      const next = { ...mine, key: "k2", name: "b.md", text: "waiting" };
      t.open.docs = [mine, next];
      t.writer.touch();
      await vi.advanceTimersByTimeAsync(6_000);
      expect(t.writer.current).toEqual({ kind: "paused", reason: "full" });
      t.host.commitResult = null;
      t.open.docs = [{ ...mine, dirty: false }, { ...next, text: "waiting, and grown meanwhile" }];
      t.writer.touch();
      await vi.advanceTimersByTimeAsync(6_000);
      expect(names(latest(t.host))).toEqual(["b.md"]);
      expect(t.writer.current).toEqual({ kind: "on" });
    });

    it("room made in another tab ends a pause after the storage once did not answer", async () => {
      const t = setupTabs({}, [mine]);
      t.host.stageResult = { outcome: "refused", code: "full" };
      await t.writer.start();
      await vi.advanceTimersByTimeAsync(1_100);
      const { status } = t.look;
      t.look.status = async () => ({ ...await status(), state: "unavailable", persisted: false });
      await t.changed(true);
      expect(t.writer.current).toEqual({ kind: "paused", reason: "unavailable" });
      t.look.status = status;
      t.host.stageResult = null;
      await t.changed(true);
      await vi.advanceTimersByTimeAsync(6_000);
      expect(names(latest(t.host))).toEqual(["a.md"]);
      expect(t.writer.current).toEqual({ kind: "on" });
    });

    it("does not try over and over when the text was not shortened, or the shorter one does not fit either", async () => {
      const t = setupTabs({}, [{ ...mine, text: "x".repeat(100) }]);
      let tries = 0;
      t.host.stageResult = { outcome: "refused", code: "full" };
      t.store.afterStage = async () => {
        tries += 1;
        if (tries === 1) t.open.docs = [{ ...mine, text: "x".repeat(50) }];
        if (tries === 2) t.open.docs = [{ ...mine, text: "x".repeat(60) }];
      };
      await t.writer.start();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(tries).toBe(2);
      expect(t.writer.current).toEqual({ kind: "paused", reason: "full" });
    });

    it("goes on copying by itself once saving another document here made room", async () => {
      const t = setupTabs({}, [mine]);
      await t.writer.start();
      await vi.advanceTimersByTimeAsync(1_100);
      expect(names(latest(t.host))).toEqual(["a.md"]);
      t.host.stageResult = { outcome: "refused", code: "full" };
      const next = { ...mine, key: "k2", name: "b.md", text: "waiting" };
      t.open.docs = [mine, next];
      t.writer.touch();
      await vi.advanceTimersByTimeAsync(6_000);
      expect(t.writer.current).toEqual({ kind: "paused", reason: "full" });
      t.store.discard = async () => { t.host.stageResult = null; return true; };
      t.open.docs = [{ ...mine, dirty: false }, next];
      t.writer.touch();
      await vi.advanceTimersByTimeAsync(6_000);
      expect(names(latest(t.host))).toEqual(["b.md"]);
      expect(t.writer.current).toEqual({ kind: "on" });
    });

    it("another tab's save asks nothing of a tab that has room", async () => {
      const t = setupTabs({ entries: [left] }, []);
      await t.writer.start();
      t.host.status.entries = [];
      await t.changed(true);
      expect(t.writer.offers.map(offer => offer.id)).toEqual(["old"]);
      await t.changed();
      expect(t.writer.offers).toEqual([]);
    });

    it("a discarded copy that another tab restored and went on writing is offered again when that tab closes", async () => {
      const t = setupTabs({ entries: [left] }, []);
      await t.writer.start();
      t.writer.discard("old");
      t.host.status.entries = [{ ...left, snapshotMs: left.snapshotMs + 5_000 }];
      await t.changed();
      expect(t.writer.offers.map(offer => offer.id)).toEqual(["old"]);
      t.open.docs = [mine];
      t.writer.touch();
      await vi.advanceTimersByTimeAsync(6_000);
      expect(latest(t.host)?.carried).toEqual(["old"]);
    });

    it("a discard goes to the browser at once, also right after a write", async () => {
      const t = setupTabs({ entries: [left] }, [mine]);
      await t.writer.start();
      await vi.advanceTimersByTimeAsync(1_100);
      t.writer.discard("old");
      expect(t.store.discards).toEqual([["old"]]);
    });

    it("saving or closing a document deletes its copy at once, also while the rest is over the limit", async () => {
      const t = setupTabs({}, [mine]);
      await t.writer.start();
      await vi.advanceTimersByTimeAsync(1_100);
      t.open.docs = [{ ...mine, dirty: false }, { ...mine, key: "k2", text: "x".repeat(25_000_001) }];
      t.writer.touch();
      await vi.advanceTimersByTimeAsync(400);
      expect(t.store.discards).toEqual([["mine"]]);
    });

    it("a Turn off from the notice that could not be stored leaves the notice for the next visit", async () => {
      const t = setupTabs({ noticeSeen: false }, [mine]);
      await t.writer.start();
      t.host.status.persisted = false;
      await t.writer.answerNotice(true);
      expect(t.host.sets).toEqual([false]);
      expect(t.host.noticeAnswers).toBe(0);
    });

    it("flush waits until a closed document's copy is deleted", async () => {
      const t = setupTabs({}, [mine]);
      await t.writer.start();
      await t.writer.flush();
      let deleted = false;
      t.store.discard = () => new Promise(resolve => { setTimeout(() => { deleted = true; resolve(true); }, 50); });
      t.open.docs = [];
      const flushed = t.writer.flush();
      await vi.advanceTimersByTimeAsync(60);
      await flushed;
      expect(deleted).toBe(true);
    });

    it("an unavailable status while a write is waiting or under way stays a pause, and Retry writes the rest", async () => {
      const t = setupTabs({}, [mine]);
      let release = (): void => {};
      t.store.beforeCommit = () => new Promise(resolve => { release = resolve; });
      await t.writer.start();
      await vi.advanceTimersByTimeAsync(1_100);
      t.host.status.state = "unavailable";
      await t.changed();
      release();
      t.store.beforeCommit = async () => undefined;
      await vi.advanceTimersByTimeAsync(0);
      expect(t.writer.current).toEqual({ kind: "paused", reason: "unavailable" });
      t.open.docs = [{ ...mine, text: "newest" }];
      t.writer.touch();
      await vi.advanceTimersByTimeAsync(6_000);
      t.host.status.state = "ready";
      await t.writer.retry();
      await vi.advanceTimersByTimeAsync(6_000);
      expect(latest(t.host)?.documents[0]?.text).toBe("newest");
      expect(t.writer.current).toEqual({ kind: "on" });
    });

    it("offers are not shown while the storage does not answer, and come back with Retry", async () => {
      const t = setupTabs({ entries: [left] }, []);
      await t.writer.start();
      t.host.status.state = "unavailable";
      await t.changed();
      expect(t.writer.offers).toEqual([]);
      t.host.status.state = "ready";
      await t.writer.retry();
      expect(t.writer.offers.map(offer => offer.id)).toEqual(["old"]);
    });

    it("flush writes nothing once the storage is unavailable", async () => {
      const t = setupTabs({}, [mine, { ...mine, key: "k2", text: "to close" }]);
      await t.writer.start();
      await t.writer.flush();
      const written = t.host.published.length;
      let release = (): void => {};
      t.store.discard = () => new Promise(resolve => { release = () => { resolve(true); }; });
      t.open.docs = [{ ...mine, text: "edited" }];
      const flushed = t.writer.flush();
      t.host.status.state = "unavailable";
      await t.changed();
      release();
      await flushed;
      expect(t.host.published).toHaveLength(written);
    });

    it("one Retry is enough after a failed write and an unavailable status", async () => {
      const t = setupTabs({}, [mine]);
      await t.writer.start();
      t.store.beforeCommit = async () => { throw new Error("full"); };
      await vi.advanceTimersByTimeAsync(1_100);
      expect(t.writer.current).toEqual({ kind: "paused", reason: "write-failed" });
      t.host.status.state = "unavailable";
      await t.changed();
      t.store.beforeCommit = async () => undefined;
      t.host.status.state = "ready";
      await t.writer.retry();
      await vi.advanceTimersByTimeAsync(6_000);
      expect(names(latest(t.host))).toEqual(["a.md"]);
      expect(t.writer.current).toEqual({ kind: "on" });
    });

    it("turned off and on again elsewhere during a pause: Retry writes what is unsaved again", async () => {
      const t = setupTabs({}, [mine]);
      await t.writer.start();
      await vi.advanceTimersByTimeAsync(1_100);
      const written = t.host.published.length;
      t.host.status.state = "unavailable";
      await t.changed();
      Object.assign(t.host.status, { state: "ready", epoch: t.host.status.epoch + 1 });
      await t.writer.retry();
      await vi.advanceTimersByTimeAsync(6_000);
      expect(t.host.published).toHaveLength(written + 1);
      expect(names(latest(t.host))).toEqual(["a.md"]);
    });

    it("text typed while the storage did not answer is written after Retry", async () => {
      const t = setupTabs({}, [mine]);
      await t.writer.start();
      await vi.advanceTimersByTimeAsync(1_100);
      t.host.status.state = "unavailable";
      await t.changed();
      expect(t.writer.current).toEqual({ kind: "paused", reason: "unavailable" });
      t.open.docs = [mine, { ...mine, key: "k2", name: "b.md", text: "typed in the pause" }];
      t.writer.touch();
      await vi.advanceTimersByTimeAsync(6_000);
      t.host.status.state = "ready";
      await t.writer.retry();
      await vi.advanceTimersByTimeAsync(6_000);
      expect(names(latest(t.host))).toEqual(["a.md", "b.md"]);
    });

    it("a restored copy the host still lists is not offered a second time", async () => {
      const t = setupTabs({ entries: [left] }, []);
      await t.writer.start();
      t.open.docs = [{ ...mine, text: "old" }];
      t.writer.adoptRestored("old", { key: "k1", text: "old" });
      await t.changed();
      expect(t.writer.offers).toEqual([]);
      t.open.docs = [{ ...mine, text: "old, edited" }];
      t.writer.touch();
      await vi.advanceTimersByTimeAsync(6_000);
      expect(latest(t.host)?.documents.map(doc => doc.id)).toEqual(["old"]);
      expect(latest(t.host)?.carried).toEqual([]);
      expect(t.store.discards).toEqual([]);
    });

    it("turned off and on again elsewhere, unseen: what is unsaved is written again", async () => {
      const t = setupTabs({}, [mine]);
      await t.writer.start();
      await vi.advanceTimersByTimeAsync(1_100);
      const written = t.host.published.length;
      t.host.status.epoch += 1;
      await t.changed();
      await vi.advanceTimersByTimeAsync(6_000);
      expect(t.host.published).toHaveLength(written + 1);
      expect(names(latest(t.host))).toEqual(["a.md"]);
    });

    it("a write overtaken by another tab's Turn off is not shown as a failure", async () => {
      const t = setupTabs({}, [mine]);
      await t.writer.start();
      Object.assign(t.host.status, { enabled: false, state: "off" });
      await vi.advanceTimersByTimeAsync(1_100);
      expect(t.host.published).toEqual([]);
      expect(t.conditions.map(condition => condition.kind)).not.toContain("paused");
      expect(t.writer.current).toEqual({ kind: "off" });
    });
  });

  it("names a restored copy beside its original, keeping the extension", () => {
    expect(recoveredName("notes.md")).toBe("notes (recovered).md");
    expect(recoveredName("data.v2.json")).toBe("data.v2 (recovered).json");
    expect(recoveredName("README")).toBe("README (recovered)");
    expect(recoveredName(".md")).toBe("Untitled (recovered).md");
    expect(recoveredName("notes (recovered).md")).toBe("notes (recovered).md");
  });

  it("counts UTF-8 bytes the way the native store does", () => {
    expect(utf8Length("caf\u00e9\r\n")).toBe(7);
    expect(utf8Length("\u{1F600}")).toBe(4);
    expect(utf8Length("\u6587")).toBe(3);
  });
});
