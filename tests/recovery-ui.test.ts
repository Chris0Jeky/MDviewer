import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RecoveryEntryMeta, RecoveryHost, RecoveryStageResult, RecoveryStatus } from "../src/desktop/native";
import { WEB_WORDS, WINDOWS_WORDS, mountRecoveryUi } from "../src/desktop/recovery/ui";

const old = (id: string): RecoveryEntryMeta => ({ id, name: `${id}.md`, bytes: 3, snapshotMs: 1_000 });

/** A shell with one place for all messages, on a host whose writes are refused until `allow`. */
function mount(first: RecoveryStageResult | "throws", { browser = true, entries = [] as RecoveryEntryMeta[], text = "a long text" } = {}) {
  const status: RecoveryStatus = { enabled: true, state: "ready", epoch: 1, noticeSeen: true, persisted: true, entries, damaged: 0 };
  let refuse = true;
  let changed = (_room?: boolean): void => undefined;
  const host: RecoveryHost = {
    status: async () => ({ ...status }),
    set: async enabled => { Object.assign(status, { enabled, state: enabled ? "ready" : "off" }); return { ...status }; },
    noticeSeen: async () => true,
    stage: async () => {
      if (!refuse) return { outcome: "staged", stage: 1 };
      if (first === "throws") throw new Error("no");
      return first;
    },
    commit: async () => ({ outcome: "published", leftovers: 0 }),
    read: async () => null,
    ...(browser ? {
      browser: true,
      discard: async (ids: string[]) => { status.entries = status.entries.filter(entry => !ids.includes(entry.id)); return true; },
      onChange: (callback: (room?: boolean) => void) => { changed = callback; return () => undefined; },
    } : {}),
  };
  const docs = [{ key: "k", name: "a.md", text, dirty: true }];
  const said: string[] = [];
  const ui = mountRecoveryUi({
    host, words: browser ? WEB_WORDS : WINDOWS_WORDS, list: () => docs.map(doc => ({ ...doc })),
    report: message => { said.push(message); }, shown: () => said.at(-1) ?? "", busy: () => false, open: () => null, focus: () => undefined,
  });
  return {
    ui, said, allow: () => { refuse = false; },
    async shorten() { docs[0]!.text = "short"; ui.writer.touch(); await vi.advanceTimersByTimeAsync(6_000); },
    async otherTab(entriesNow: RecoveryEntryMeta[]) { status.entries = entriesNow; changed(true); await vi.advanceTimersByTimeAsync(6_000); },
  };
}

const full: RecoveryStageResult = { outcome: "refused", code: "full" };
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); document.body.replaceChildren(); });

describe("messages of a pause", () => {
  it.each([
    ["full storage", full, "full"],
    ["a refused write", "throws", "write-failed"],
    ["the limit of one tab", { outcome: "refused", code: "capacity" }, "capacity"],
  ] as const)("in the browser the end of a pause from %s is said, so \"not being copied\" does not stay", async (_name, first, reason) => {
    const t = mount(first);
    await t.ui.writer.start();
    await vi.advanceTimersByTimeAsync(1_100);
    expect(t.said).toEqual([WEB_WORDS.paused[reason]]);
    t.allow();
    await t.shorten();
    expect(t.said).toEqual([WEB_WORDS.paused[reason], WEB_WORDS.on]);
  });

  it("leaves another message in its place, both during the pause and when it ends", async () => {
    const t = mount(full, { entries: [old("one"), old("two"), old("three")] });
    await t.ui.writer.start();
    await vi.advanceTimersByTimeAsync(1_100);
    const pause = `${WEB_WORDS.paused.full} ${WEB_WORDS.makeRoom}`;
    expect(t.said).toEqual([pause]);
    t.said.push("Could not save b.md.");
    await t.otherTab([old("two"), old("three")]);
    await t.otherTab([]); // The words would now be others: no old copies to discard.
    expect(t.said).toEqual([pause, "Could not save b.md."]);
    t.allow();
    await t.otherTab([]);
    expect(t.ui.writer.current).toEqual({ kind: "on" });
    expect(t.said).toEqual([pause, "Could not save b.md."]);
  });

  it("stops naming old copies to discard once there are none", async () => {
    const t = mount(full, { entries: [old("one")] });
    await t.ui.writer.start();
    await vi.advanceTimersByTimeAsync(1_100);
    await t.otherTab([]);
    expect(t.said).toEqual([`${WEB_WORDS.paused.full} ${WEB_WORDS.makeRoom}`, WEB_WORDS.paused.full]);
  });

  it.each([
    ["full storage", full, "full"],
    ["a refused write", "throws", "write-failed"],
    ["the limit of one tab", { outcome: "refused", code: "capacity" }, "capacity"],
  ] as const)("is said again by Try again while %s goes on, when the message had left the screen", async (_name, first, reason) => {
    const t = mount(first);
    await t.ui.writer.start();
    await vi.advanceTimersByTimeAsync(1_100);
    t.said.push(""); // The shell clears its notice when another document is shown.
    await t.ui.writer.retry();
    await vi.advanceTimersByTimeAsync(6_000);
    expect(t.said).toEqual([WEB_WORDS.paused[reason], "", WEB_WORDS.paused[reason]]);
  });

  it("is said again by Try again when the text is over the limit, which is not even tried", async () => {
    const t = mount({ outcome: "staged", stage: 1 }, { text: "x".repeat(25_000_001) });
    await t.ui.writer.start();
    await vi.advanceTimersByTimeAsync(1_100);
    t.said.push("");
    await t.ui.writer.retry();
    expect(t.said).toEqual([WEB_WORDS.paused.capacity, "", WEB_WORDS.paused.capacity]);
  });

  it("is not said again when its message had left the screen and room was made", async () => {
    const t = mount(full, { entries: [old("one")] });
    await t.ui.writer.start();
    await vi.advanceTimersByTimeAsync(1_100);
    t.said.push("");
    t.allow();
    t.ui.writer.discard("one");
    await vi.advanceTimersByTimeAsync(6_000);
    expect(t.ui.writer.current).toEqual({ kind: "on" });
    expect(t.said).toEqual([`${WEB_WORDS.paused.full} ${WEB_WORDS.makeRoom}`, ""]);
  });

  it("a second pause is said again", async () => {
    const t = mount(full);
    await t.ui.writer.start();
    await vi.advanceTimersByTimeAsync(1_100);
    await t.ui.turn(false);
    await t.ui.turn(true);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(t.said.filter(message => message === WEB_WORDS.paused.full)).toHaveLength(2);
    expect(t.said.at(-1)).toBe(WEB_WORDS.paused.full);
  });

  it("on Windows, Retry says nothing new", async () => {
    const t = mount({ outcome: "refused", code: "capacity" }, { browser: false });
    await t.ui.writer.start();
    await vi.advanceTimersByTimeAsync(1_100);
    t.allow();
    await t.ui.writer.retry();
    await vi.advanceTimersByTimeAsync(6_000);
    expect(t.ui.writer.current).toEqual({ kind: "on" });
    expect(t.said).toEqual([WINDOWS_WORDS.paused.capacity]);
  });

  it("nothing is said when copying was never paused", async () => {
    const t = mount({ outcome: "staged", stage: 1 });
    await t.ui.writer.start();
    await vi.advanceTimersByTimeAsync(6_000);
    expect(t.said).toEqual([]);
  });
});
