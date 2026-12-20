import { describe, expect, it } from "vitest";
import {
  RECOVERY_DESCRIPTION,
  RecoveryWriter,
  recoveryStatusText,
  utf8Length,
  type OpenDocument,
  type RecoveryDocument,
  type RecoveryHost,
  type RecoverySetting,
  type RecoveryStart,
  type RecoveryStatus,
} from "../src/desktop/recovery/writer";

/**
 * #197 slice R3: the writer between the pure policy (R2) and the host's recovery commands.
 * The fake host keeps the native contract that matters here: an epoch bumped by start and by
 * turn-off, one staged generation, publish-or-abandon, and the setting.
 */

interface FakeHost extends RecoveryHost {
  enabled: boolean;
  noticeSeen: boolean;
  /** The published generation: recovery id -> [name, text]. Null when the directory is gone. */
  published: Map<string, [string, string]> | null;
  calls: string[];
  epoch: number;
  failStage?: string;
  failPublish?: string;
  startResult?: RecoveryStart;
  deletion?: "done" | "failed";
  /** Resolve the next stage only when released (an in-flight write). */
  holdStage?: { release: () => void } | null;
}

function fakeHost(seed: Partial<Pick<FakeHost, "enabled" | "noticeSeen" | "published">> = {}): FakeHost {
  let staged: { id: number; epoch: number; documents: RecoveryDocument[]; carried: string[] } | null = null;
  let sequence = 0;
  const host: FakeHost = {
    enabled: seed.enabled ?? true,
    noticeSeen: seed.noticeSeen ?? false,
    published: seed.published ?? null,
    calls: [],
    epoch: 0,
    async setting(enabled, noticeSeen): Promise<RecoverySetting> {
      host.calls.push(`setting:${enabled}:${noticeSeen ?? ""}`);
      let deletion: RecoverySetting["deletion"] = "none";
      if (enabled !== null) { host.enabled = enabled; host.noticeSeen = true; }
      if (noticeSeen) host.noticeSeen = true;
      if (enabled === false) {
        host.epoch += 1;
        staged = null;
        deletion = host.deletion ?? "done";
        if (deletion === "done") host.published = null;
      }
      return { enabled: host.enabled, noticeSeen: host.noticeSeen, persisted: true, deletion };
    },
    async start(): Promise<RecoveryStart> {
      host.calls.push("start");
      if (!host.enabled) return { state: "off", deletion: "none" };
      if (host.startResult) return host.startResult;
      host.epoch += 1;
      staged = null;
      host.published ??= new Map();
      return {
        state: "ready", epoch: host.epoch,
        entries: [...host.published].map(([id, [, text]]) => ({ id, bytes: utf8Length(text), snapshotMs: 1 })),
      };
    },
    async stage(epoch, documents, carried) {
      host.calls.push(`stage:${documents.map(doc => doc.text).join("|")}:${carried.join(",")}`);
      if (host.holdStage !== undefined) {
        await new Promise<void>(resolve => { host.holdStage = { release: resolve }; });
      }
      if (epoch !== host.epoch || !host.enabled) throw "stale";
      if (host.failStage) throw host.failStage;
      for (const id of carried) if (!host.published?.has(id)) throw "damaged";
      staged = { id: ++sequence, epoch, documents: documents.map(doc => ({ ...doc })), carried };
      return sequence;
    },
    async publish(epoch, stage, publish, finish) {
      host.calls.push(`publish:${publish}:${finish}`);
      if (!staged || staged.id !== stage || staged.epoch !== epoch || epoch !== host.epoch) throw "stale";
      const next = staged;
      staged = null;
      if (!publish) return { published: false, leftovers: 0 };
      if (host.failPublish) throw host.failPublish;
      const generation = new Map<string, [string, string]>();
      for (const doc of next.documents) generation.set(doc.id, [doc.name, doc.text]);
      for (const id of next.carried) generation.set(id, host.published!.get(id)!);
      host.published = finish && generation.size === 0 ? null : generation;
      if (finish) host.epoch += 1;
      return { published: true, leftovers: 0 };
    },
  };
  return host;
}

interface Harness {
  host: FakeHost;
  writer: RecoveryWriter;
  docs: OpenDocument[];
  busy: { value: boolean };
  statuses: RecoveryStatus[];
  notices: number;
  /** Advance the fake clock, running every timer that falls due, then let promises settle. */
  advance(ms: number): Promise<void>;
  texts(): string[];
}

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

async function harness(host = fakeHost(), docs: OpenDocument[] = []): Promise<Harness> {
  let clock = 1_000_000;
  let timerId = 0;
  const timers = new Map<number, { at: number; run: () => void }>();
  const busy = { value: false };
  const result = { statuses: [] as RecoveryStatus[], notices: 0 };
  let id = 0;
  const writer = new RecoveryWriter({
    host,
    documents: () => docs,
    busy: () => busy.value,
    onStatus: status => result.statuses.push(status),
    onNotice: () => { result.notices += 1; },
    now: () => clock,
    newId: () => `r${++id}`,
    setTimer: (run, ms) => { timers.set(++timerId, { at: clock + ms, run }); return timerId; },
    clearTimer: timer => { timers.delete(timer as number); },
  });
  const advance = async (ms: number): Promise<void> => {
    const end = clock + ms;
    await settle();
    for (;;) {
      const due = [...timers].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      timers.delete(due[0]);
      clock = Math.max(clock, due[1].at);
      due[1].run();
      await settle();
    }
    clock = end;
    await settle();
  };
  await writer.init();
  await settle();
  return {
    host, writer, docs, busy, advance,
    get statuses() { return result.statuses; },
    get notices() { return result.notices; },
    texts: () => [...(host.published?.values() ?? [])].map(([, text]) => text).sort(),
  };
}

const edit = (h: Harness, key: string, text: string, dirty = true): void => {
  const doc = h.docs.find(open => open.key === key);
  if (doc) { doc.text = text; doc.dirty = dirty; } else h.docs.push({ key, name: `${key}.md`, text, dirty });
  h.writer.poke();
};

describe("RecoveryWriter (#197 R3)", () => {
  it("starts on by default but creates nothing until there are unsaved edits", async () => {
    const h = await harness();
    expect(h.writer.isEnabled).toBe(true);
    await h.advance(60_000);
    expect(h.host.calls).toEqual(["setting:null:"]);
    expect(h.host.published).toBeNull();
  });

  it("keeps a copy of unsaved edits after the idle delay, and only of dirty documents", async () => {
    const h = await harness();
    edit(h, "clean", "saved text", false);
    edit(h, "a", "draft");
    await h.advance(500);
    expect(h.host.calls).not.toContain("start");
    await h.advance(1_500);
    expect(h.texts()).toEqual(["draft"]);
    const names = [...h.host.published!.values()].map(([name]) => name);
    expect(names).toEqual(["a.md"]);
  });

  it("coalesces continuous typing: at most every 5 s, never longer than 30 s", async () => {
    const h = await harness();
    edit(h, "a", "v0");
    await h.advance(2_000);
    let stages = h.host.calls.filter(call => call.startsWith("stage")).length;
    expect(stages).toBe(1);
    for (let i = 1; i <= 40; i++) { edit(h, "a", `v${i}`); await h.advance(500); }
    stages = h.host.calls.filter(call => call.startsWith("stage")).length - 1;
    // 20 s of typing every 500 ms: the 30 s ceiling has not passed, so nothing yet...
    expect(stages).toBe(0);
    for (let i = 41; i <= 66; i++) { edit(h, "a", `v${i}`); await h.advance(500); }
    // ...and by 33 s exactly one generation was written despite the typing.
    expect(h.host.calls.filter(call => call.startsWith("stage")).length - 1).toBe(1);
  });

  it("removes a document's copy once it is saved or closed", async () => {
    const h = await harness();
    edit(h, "a", "draft a");
    edit(h, "b", "draft b");
    await h.advance(2_000);
    expect(h.texts()).toEqual(["draft a", "draft b"]);
    edit(h, "a", "draft a", false); // saved: clean again
    await h.advance(6_000);
    expect(h.texts()).toEqual(["draft b"]);
    h.docs.splice(h.docs.findIndex(doc => doc.key === "b"), 1); // discarded and closed
    h.writer.poke();
    await h.advance(6_000);
    expect(h.texts()).toEqual([]);
  });

  it("never observes documents while they move between Read and Edit", async () => {
    const h = await harness();
    edit(h, "a", "draft");
    await h.advance(2_000);
    h.busy.value = true;
    h.docs.length = 0; // the store empties during the handoff
    h.writer.poke();
    await h.advance(10_000);
    expect(h.texts()).toEqual(["draft"]);
  });

  it("carries entries from an earlier crash unchanged and keeps them on a clean exit", async () => {
    const host = fakeHost({ published: new Map([["old", ["crash.md", "from the crash"]]]) });
    const h = await harness(host);
    edit(h, "a", "this run");
    await h.advance(2_000);
    expect(h.texts()).toEqual(["from the crash", "this run"]);
    await h.writer.cleanExit();
    expect(h.texts()).toEqual(["from the crash"]);
    expect(h.host.calls.at(-1)).toBe("publish:true:true");
  });

  it("deletes everything on a clean exit when nothing earlier is undecided", async () => {
    const h = await harness();
    edit(h, "a", "discarded at exit");
    await h.advance(2_000);
    await h.writer.cleanExit();
    expect(h.host.published).toBeNull();
    // Nothing is admitted after the final generation.
    edit(h, "b", "late");
    await h.advance(10_000);
    expect(h.host.published).toBeNull();
  });

  it("a clean exit writes nothing when this run never wrote", async () => {
    const h = await harness();
    await h.writer.cleanExit();
    expect(h.host.calls).toEqual(["setting:null:"]);
  });

  it("a write in flight at exit cannot land after the final generation", async () => {
    const h = await harness();
    edit(h, "a", "first");
    await h.advance(2_000);
    edit(h, "a", "second");
    h.host.holdStage = null; // the next stage waits
    await h.advance(6_000);
    expect(h.host.holdStage).not.toBeNull();
    const exit = h.writer.cleanExit();
    h.host.holdStage!.release();
    h.host.holdStage = undefined;
    await exit;
    await settle();
    expect(h.host.published).toBeNull();
  });

  it("turning recovery off revokes first, deletes every copy and stops all work", async () => {
    const h = await harness();
    edit(h, "a", "draft");
    await h.advance(2_000);
    const setting = await h.writer.setEnabled(false);
    expect(setting.deletion).toBe("done");
    expect(h.host.published).toBeNull();
    const calls = h.host.calls.length;
    edit(h, "a", "more");
    await h.advance(60_000);
    expect(h.host.calls.length).toBe(calls);
    expect(h.writer.status).toEqual({ kind: "off" });
  });

  it("a failed deletion is reported, never shown as off and clean", async () => {
    const h = await harness();
    edit(h, "a", "draft");
    await h.advance(2_000);
    h.host.deletion = "failed";
    await h.writer.setEnabled(false);
    expect(h.writer.status).toEqual({ kind: "deletion-failed" });
    expect(recoveryStatusText(h.writer.status)).toMatch(/could not be deleted/);
  });

  it("while off at launch, only finishes an interrupted turn-off", async () => {
    const host = fakeHost({ enabled: false, noticeSeen: true });
    const h = await harness(host);
    edit(h, "a", "draft");
    await h.advance(60_000);
    expect(h.host.calls).toEqual(["setting:null:", "start"]);
  });

  it("turning it back on admits the documents that are already dirty", async () => {
    const host = fakeHost({ enabled: false, noticeSeen: true });
    const h = await harness(host, [{ key: "a", name: "a.md", text: "already dirty", dirty: true }]);
    await h.writer.setEnabled(true);
    await h.advance(2_000);
    expect(h.texts()).toEqual(["already dirty"]);
  });

  it("shows the one-time notice at the first unsaved edit until it is answered", async () => {
    const h = await harness();
    edit(h, "a", "clean", false);
    await h.advance(2_000);
    expect(h.notices).toBe(0);
    edit(h, "a", "dirty");
    await h.advance(500);
    expect(h.notices).toBe(1);
    edit(h, "b", "also dirty");
    await h.advance(500);
    expect(h.notices).toBe(1);
    await h.writer.acknowledge();
    expect(h.host.noticeSeen).toBe(true);
    const answered = await harness(fakeHost({ noticeSeen: true }));
    edit(answered, "a", "dirty");
    await answered.advance(2_000);
    expect(answered.notices).toBe(0);
  });

  it("a second window pauses visibly and resumes on Retry once the lock is free", async () => {
    const host = fakeHost();
    host.startResult = { state: "paused", reason: "lock-held" };
    const h = await harness(host);
    edit(h, "a", "draft");
    await h.advance(2_000);
    expect(h.writer.status).toEqual({ kind: "paused", reason: "lock-held" });
    expect(recoveryStatusText(h.writer.status)).toBe("Recovery paused: another MDviewer window holds it.");
    delete host.startResult;
    h.writer.retry();
    await h.advance(6_000);
    expect(h.texts()).toEqual(["draft"]);
  });

  it("a failed write pauses, keeps the previous copy and is rewritten on Retry", async () => {
    const h = await harness();
    edit(h, "a", "kept");
    await h.advance(2_000);
    h.host.failPublish = "failed";
    edit(h, "a", "newer");
    await h.advance(6_000);
    expect(h.writer.status).toEqual({ kind: "paused", reason: "write-failed" });
    expect(h.texts()).toEqual(["kept"]);
    delete h.host.failPublish;
    h.writer.retry();
    await h.advance(6_000);
    expect(h.texts()).toEqual(["newer"]);
    expect(h.writer.status).toEqual({ kind: "on" });
  });

  it("damaged copies on disk pause recovery and nothing is written over them", async () => {
    const host = fakeHost();
    host.startResult = { state: "paused", reason: "damaged" };
    const h = await harness(host);
    edit(h, "a", "draft");
    await h.advance(10_000);
    expect(h.writer.status).toEqual({ kind: "paused", reason: "damaged" });
    expect(h.host.calls.some(call => call.startsWith("stage"))).toBe(false);
  });

  it("a document that cannot be copied exactly pauses instead of being altered", async () => {
    const h = await harness();
    edit(h, "a", "bad \uD800 text");
    await h.advance(2_000);
    expect(h.writer.status).toEqual({ kind: "paused", reason: "invalid-text" });
    expect(h.texts()).toEqual([]);
    expect(h.host.calls.some(call => call.startsWith("stage"))).toBe(false);
  });

  it("the stated wording is the owner's sentence", () => {
    expect(RECOVERY_DESCRIPTION).toBe(
      "MDviewer will save copies of your unsaved edits to this Windows account so you can get them back after a crash. "
      + "Anyone or anything that can read this account's files, including administrators and backup tools, could read them. "
      + "Nothing is sent anywhere.",
    );
  });

  it("counts UTF-8 bytes exactly without encoding", () => {
    for (const text of ["", "abc", "é", "€", "😀", "a\uD800b", "\uDC00", "\r\n", "x".repeat(1000)]) {
      const replaced = text.replace(/[\uD800-\uDFFF](?![\uDC00-\uDFFF])/g, "\uFFFD");
      expect(utf8Length(text)).toBe(text.includes("😀") ? new TextEncoder().encode(text).length : new TextEncoder().encode(replaced).length);
    }
  });
});
