import { describe, it, expect, vi } from "vitest";
import { DocStore, createRenderScheduler, hasProtectableWork } from "../src/app/state";

describe("DocStore: open, switch, close", () => {
  it("appends passive batches atomically without changing the active document", () => {
    const store = new DocStore();
    const current = store.add("current.md", "Current");
    const snapshots: string[][] = [];
    store.on("change", () => snapshots.push(store.openDocs.map((doc) => doc.name)));
    const added = store.addBatch([{ name: "a.md", text: "A" }, { name: "b.md", text: "B" }], false);
    expect(snapshots).toEqual([["current.md", "a.md", "b.md"]]);
    expect(store.active).toBe(current);
    expect(new Set(store.openDocs.map((doc) => doc.id)).size).toBe(3);
    expect(added).toEqual(store.openDocs.slice(1));
    expect(store.addBatch([])).toEqual([]);
    expect(snapshots).toHaveLength(1);
    expect(store.active).toBe(current);
  });

  it("knows an emptied file that comes back as unsaved, and a new empty document as not", () => {
    const store = new DocStore();
    const emptied = store.add("notes.md", "", undefined, null);
    const newline = store.add("notes.md", "\n", undefined, null);
    expect(store.isUnsaved(newline)).toBe(true);
    const blank = store.add("Untitled.md", "");
    expect(store.isUnsaved(emptied)).toBe(true);
    expect(store.isUnsaved(blank)).toBe(false);
  });

  it("keeps an empty selection for a passive batch", () => {
    const store = new DocStore();
    store.addBatch([{ name: "a.md", text: "A" }], false);
    expect(store.openDocs).toHaveLength(1);
    expect(store.activeId).toBeNull();
  });

  it("add() makes the new document active and emits change", () => {
    const store = new DocStore();
    const onChange = vi.fn();
    store.on("change", onChange);

    const doc = store.add("a.md", "# A");
    expect(store.active).toEqual(doc);
    expect(store.openDocs).toHaveLength(1);
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it("setActive() switches only to a known id", () => {
    const store = new DocStore();
    const a = store.add("a.md", "# A");
    const b = store.add("b.md", "# B");
    expect(store.active?.id).toBe(b.id);

    store.setActive(a.id);
    expect(store.active?.id).toBe(a.id);

    store.setActive("nope");
    expect(store.active?.id).toBe(a.id);
  });

  it("remove() falls back to a neighbouring document", () => {
    const store = new DocStore();
    const a = store.add("a.md", "# A");
    const b = store.add("b.md", "# B");
    store.remove(b.id);
    expect(store.active?.id).toBe(a.id);
    store.remove(a.id);
    expect(store.active).toBeNull();
  });
});

describe("DocStore: updateText — the editor write path", () => {
  it("replaces the text in place and emits 'text', never 'change'", () => {
    const store = new DocStore();
    const doc = store.add("a.md", "# A");
    const onChange = vi.fn();
    const onText = vi.fn();
    store.on("change", onChange);
    store.on("text", onText);

    expect(store.updateText(doc.id, "# A edited")).toBe(true);
    expect(store.active?.text).toBe("# A edited");
    expect(onText).toHaveBeenCalledTimes(1);
    // Identity UI (document switcher, editor seeding) must not churn per keystroke.
    expect(onChange).not.toHaveBeenCalled();
  });

  it("is a no-op for an unknown id or unchanged text", () => {
    const store = new DocStore();
    const doc = store.add("a.md", "# A");
    const onText = vi.fn();
    store.on("text", onText);

    expect(store.updateText("missing", "x")).toBe(false);
    expect(store.updateText(doc.id, "# A")).toBe(false);
    expect(onText).not.toHaveBeenCalled();
  });

  it("edits a background document without changing which one is active", () => {
    const store = new DocStore();
    const a = store.add("a.md", "# A");
    const b = store.add("b.md", "# B");
    store.updateText(a.id, "# A edited");
    expect(store.active?.id).toBe(b.id);
    expect(store.openDocs.find((d) => d.id === a.id)?.text).toBe("# A edited");
  });

  it("unsubscribing removes only that listener from its own event", () => {
    const store = new DocStore();
    const doc = store.add("a.md", "# A");
    const onText = vi.fn();
    const off = store.on("text", onText);
    off();
    store.updateText(doc.id, "changed");
    expect(onText).not.toHaveBeenCalled();
  });
});

describe("createRenderScheduler", () => {
  it("coalesces rapid calls and never downgrades a queued content render", async () => {
    vi.useFakeTimers();
    try {
      const run = vi.fn(async () => {});
      const scheduler = createRenderScheduler(run);

      scheduler.schedule("content");
      scheduler.schedule("settings");
      scheduler.schedule("settings");
      await vi.advanceTimersByTimeAsync(300);

      expect(run).toHaveBeenCalledTimes(1);
      expect(run).toHaveBeenCalledWith("content", expect.any(Function));
    } finally {
      vi.useRealTimers();
    }
  });

  /**
   * The pagination host and Paged.js's handler/page counter are global, so a render
   * that outlives its debounce window must not have the next one start underneath it.
   */
  it("never runs two renders concurrently", async () => {
    vi.useFakeTimers();
    try {
      let active = 0;
      let maxActive = 0;
      const release: Array<() => void> = [];
      const run = vi.fn(async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise<void>((resolve) => release.push(resolve));
        active -= 1;
      });
      const scheduler = createRenderScheduler(run);

      // First render starts and stays in flight (a slow pagination).
      scheduler.schedule("content");
      await vi.advanceTimersByTimeAsync(300);
      expect(run).toHaveBeenCalledTimes(1);
      expect(active).toBe(1);

      // The user keeps typing; a second render comes due while the first is running.
      scheduler.schedule("content");
      await vi.advanceTimersByTimeAsync(300);
      expect(run).toHaveBeenCalledTimes(1); // queued behind, not started

      release[0]?.();
      await vi.advanceTimersByTimeAsync(0);
      expect(run).toHaveBeenCalledTimes(2);

      release[1]?.();
      await vi.advanceTimersByTimeAsync(0);
      expect(maxActive).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops a queued render that a newer one has already superseded", async () => {
    vi.useFakeTimers();
    try {
      const release: Array<() => void> = [];
      const run = vi.fn(async () => {
        await new Promise<void>((resolve) => release.push(resolve));
      });
      const scheduler = createRenderScheduler(run);

      scheduler.schedule("content");
      await vi.advanceTimersByTimeAsync(300);
      expect(run).toHaveBeenCalledTimes(1);

      // Two more renders come due while the first is still in flight. They paginate
      // the same latest text, so only the newest needs to run.
      scheduler.schedule("content");
      await vi.advanceTimersByTimeAsync(300);
      scheduler.schedule("content");
      await vi.advanceTimersByTimeAsync(300);

      release[0]?.();
      await vi.advanceTimersByTimeAsync(0);
      expect(run).toHaveBeenCalledTimes(2);

      release[1]?.();
      await vi.advanceTimersByTimeAsync(0);
      expect(run).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  // #242: runs never overlap, so a running render learns of a newer request only from here.
  it("tells a running render once a newer request is waiting or queued", async () => {
    vi.useFakeTimers();
    try {
      let release!: () => void;
      const blocked = new Promise<void>((resolve) => { release = resolve; });
      const seen: boolean[] = [];
      let check: () => boolean = () => false;
      const run = vi.fn(async (_reason: string, superseded: () => boolean) => {
        if (run.mock.calls.length > 1) return;
        check = superseded;
        seen.push(superseded());
        await blocked;
      });
      const scheduler = createRenderScheduler(run);
      scheduler.schedule("content");
      await vi.advanceTimersByTimeAsync(300);
      expect(seen, "nothing newer yet").toEqual([false]);

      scheduler.schedule("content");
      expect(check(), "a newer request waits out its debounce").toBe(true);
      await vi.advanceTimersByTimeAsync(300);
      expect(check(), "a newer run is queued behind this one").toBe(true);
      release();
      await vi.advanceTimersByTimeAsync(0);
      expect(run).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never counts a request after an export's fence against the render the export waits for", async () => {
    vi.useFakeTimers();
    try {
      let release!: () => void;
      const blocked = new Promise<void>((resolve) => { release = resolve; });
      let check: () => boolean = () => true;
      const run = vi.fn(async (_reason: string, superseded: () => boolean) => {
        if (run.mock.calls.length > 1) return;
        check = superseded;
        await blocked;
      });
      const scheduler = createRenderScheduler(run);
      scheduler.schedule("content");
      const exported = scheduler.withRenderLock(async () => "pdf");
      await vi.advanceTimersByTimeAsync(0);
      // The reader edits while the export's preparation render is still running.
      scheduler.schedule("content");
      expect(check()).toBe(false);
      release();
      await expect(exported).resolves.toBe("pdf");
    } finally {
      vi.useRealTimers();
    }
  });

  it("flush() runs a debounced render immediately and resolves after it settles", async () => {
    let settled = false;
    const run = vi.fn(async () => {
      await Promise.resolve();
      settled = true;
    });
    const scheduler = createRenderScheduler(run);

    scheduler.schedule("content");
    expect(scheduler.isPending).toBe(true);

    // No timer advance: flush must not wait out the 250ms debounce.
    await scheduler.flush();

    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith("content", expect.any(Function));
    expect(settled).toBe(true);
    expect(scheduler.isPending).toBe(false);
  });

  it("flush() awaits an in-flight render even with nothing debounced", async () => {
    let release!: () => void;
    let finished = false;
    const run = vi.fn(async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      finished = true;
    });
    const scheduler = createRenderScheduler(run);

    await scheduler.flush().then(() => {
      // nothing pending yet — resolves immediately
    });
    expect(run).not.toHaveBeenCalled();

    scheduler.schedule("content");
    const flushed = scheduler.flush();
    // Runs are chained, so the run starts a microtask after flush() is called.
    await Promise.resolve();
    expect(run).toHaveBeenCalledTimes(1);
    expect(finished).toBe(false);

    // A second flush with no timer pending must still wait for the running render.
    const second = scheduler.flush();
    release();
    await Promise.all([flushed, second]);
    expect(finished).toBe(true);
  });

  it("keeps running later renders after one throws, and surfaces the rejection", async () => {
    const run = vi
      .fn<(reason: "content" | "settings") => Promise<void>>()
      .mockRejectedValueOnce(new Error("pagination exploded"))
      .mockResolvedValue(undefined);
    const scheduler = createRenderScheduler(run);

    scheduler.schedule("content");
    await expect(scheduler.flush()).rejects.toThrow("pagination exploded");

    // The chain is not poisoned: the next render still happens.
    scheduler.schedule("content");
    await scheduler.flush();
    expect(run).toHaveBeenCalledTimes(2);
  });
});

/**
 * The reload guard (UX-6). MDviewer persists no document text, so a reload destroys
 * whatever is open — but nagging about the untouched bundled sample would train the
 * user to dismiss the dialog reflexively, which is worse than not having one.
 */
describe("hasProtectableWork: what a reload would actually destroy", () => {
  const SAMPLE = "# Sample\n\nBundled demo text.\n";

  it("is false with nothing open", () => {
    expect(hasProtectableWork([], SAMPLE)).toBe(false);
  });

  it("is false for the pristine bundled sample alone", () => {
    expect(hasProtectableWork([{ id: "1", name: "Sample.md", text: SAMPLE }], SAMPLE)).toBe(false);
  });

  it("is true once the sample has been edited", () => {
    expect(
      hasProtectableWork([{ id: "1", name: "Sample.md", text: `${SAMPLE}my notes` }], SAMPLE),
    ).toBe(true);
  });

  it("is true for any user-supplied document", () => {
    expect(hasProtectableWork([{ id: "1", name: "paper.md", text: "# Paper" }], SAMPLE)).toBe(true);
  });

  it("is true when a real document sits alongside the pristine sample", () => {
    expect(
      hasProtectableWork(
        [
          { id: "1", name: "Sample.md", text: SAMPLE },
          { id: "2", name: "paper.md", text: "# Paper" },
        ],
        SAMPLE,
      ),
    ).toBe(true);
  });

  it("ignores blank documents — typing then clearing must not arm the prompt", () => {
    expect(hasProtectableWork([{ id: "1", name: "Untitled.md", text: "   \n\n " }], SAMPLE)).toBe(
      false,
    );
  });
});
