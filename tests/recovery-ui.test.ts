import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RecoveryHost, RecoveryStageResult, RecoveryStatus } from "../src/desktop/native";
import { WEB_WORDS, mountRecoveryUi } from "../src/desktop/recovery/ui";

/** A host whose first write is refused in one of the ways a browser can. */
function mount(first: RecoveryStageResult | "throws") {
  const status: RecoveryStatus = { enabled: true, state: "ready", epoch: 1, noticeSeen: true, persisted: true, entries: [], damaged: 0 };
  let refuse = true;
  const host: RecoveryHost = {
    status: async () => ({ ...status, entries: [] }),
    set: async enabled => { Object.assign(status, { enabled, state: enabled ? "ready" : "off" }); return { ...status }; },
    noticeSeen: async () => true,
    stage: async () => {
      if (!refuse) return { outcome: "staged", stage: 1 };
      if (first === "throws") throw new Error("no");
      return first;
    },
    commit: async () => ({ outcome: "published", leftovers: 0 }),
    read: async () => null,
    browser: true,
    discard: async () => true,
    onChange: () => () => undefined,
  };
  const docs = [{ key: "k", name: "a.md", text: "a long text", dirty: true }];
  const said: string[] = [];
  const ui = mountRecoveryUi({
    host, words: WEB_WORDS, list: () => docs.map(doc => ({ ...doc })),
    report: message => { said.push(message); }, busy: () => false, open: () => null, focus: () => undefined,
  });
  return { ui, docs, said, allow: () => { refuse = false; } };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); document.body.replaceChildren(); });

describe("messages of a pause", () => {
  it.each([
    ["full storage", { outcome: "refused", code: "full" }, "full"],
    ["a refused write", "throws", "write-failed"],
    ["the limit of one tab", { outcome: "refused", code: "capacity" }, "capacity"],
  ] as const)("in the browser the end of a pause from %s is said, so \"not being copied\" does not stay", async (_name, first, reason) => {
    const t = mount(first);
    await t.ui.writer.start();
    await vi.advanceTimersByTimeAsync(1_100);
    expect(t.said).toEqual([WEB_WORDS.paused[reason]]);
    t.allow();
    t.docs[0]!.text = "short";
    t.ui.writer.touch();
    await vi.advanceTimersByTimeAsync(6_000);
    expect(t.said).toEqual([WEB_WORDS.paused[reason], WEB_WORDS.on]);
  });

  it("nothing is said when copying was never paused", async () => {
    const t = mount({ outcome: "staged", stage: 1 });
    await t.ui.writer.start();
    await vi.advanceTimersByTimeAsync(6_000);
    expect(t.said).toEqual([]);
  });
});
