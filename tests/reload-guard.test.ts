import { describe, expect, it, vi } from "vitest";
import { COPIES_FAILED, installReloadGuard, storeBeforeReload } from "../src/app/reloadGuard";

function beforeUnload(): Event {
  const event = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(event);
  return event;
}

describe("update reload consent (#58)", () => {
  it("keeps normal navigation protected when explicit reload is cancelled", () => {
    const reload = vi.fn();
    const guard = installReloadGuard(() => true, { confirm: () => false, reload });
    try {
      expect(guard.tryReload()).toBe(false);
      expect(reload).not.toHaveBeenCalled();
      expect(beforeUnload().defaultPrevented).toBe(true);
    } finally { guard.destroy(); }
  });

  it("bypasses exactly the accepted reload, not later navigation", () => {
    const confirm = vi.fn(() => true);
    const guard = installReloadGuard(() => true, {
      confirm,
      reload: () => { expect(beforeUnload().defaultPrevented).toBe(false); },
    });
    try {
      expect(guard.tryReload()).toBe(true);
      expect(confirm).toHaveBeenCalledOnce();
      expect(beforeUnload().defaultPrevented).toBe(true);
    } finally { guard.destroy(); }
  });

  it("says whether unsaved text is offered again after the reload", () => {
    const confirm = vi.fn(() => false);
    let copies = false;
    const guard = installReloadGuard(() => true, { confirm, copies: () => copies, reload: vi.fn() });
    try {
      guard.tryReload();
      expect(confirm).toHaveBeenLastCalledWith(expect.stringMatching(/discard all open documents\? Unsaved text is not being kept now/));
      copies = true;
      guard.tryReload();
      expect(confirm).toHaveBeenLastCalledWith(expect.stringContaining("offered again after the reload"));
    } finally { guard.destroy(); }
  });

  it("stays protected while the text is stored, and asks once more when that failed", async () => {
    const confirm = vi.fn(() => true);
    let stored = (_question: string | null): void => {};
    const reload = vi.fn(() => { expect(beforeUnload().defaultPrevented).toBe(false); });
    const guard = installReloadGuard(() => true, { confirm, reload, prepare: () => new Promise(resolve => { stored = resolve; }) });
    try {
      expect(guard.tryReload()).toBe(true);
      expect(beforeUnload().defaultPrevented, "another navigation meanwhile").toBe(true);
      confirm.mockReturnValueOnce(false);
      stored("could not be kept");
      await vi.waitFor(() => expect(confirm).toHaveBeenLastCalledWith("could not be kept"));
      expect(reload).not.toHaveBeenCalled();
      guard.tryReload();
      stored("could not be kept");
      await vi.waitFor(() => expect(reload).toHaveBeenCalledOnce());
      guard.tryReload();
      stored(null);
      await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(2));
      expect(confirm).toHaveBeenCalledTimes(5);
      expect(beforeUnload().defaultPrevented).toBe(true);
    } finally { guard.destroy(); }
  });

  it("rechecks current work at reload time and does not nag for the pristine sample", () => {
    let hasWork = false;
    const confirm = vi.fn(() => false);
    const guard = installReloadGuard(() => hasWork, { confirm, reload: () => { beforeUnload(); } });
    try {
      expect(guard.tryReload()).toBe(true);
      expect(confirm).not.toHaveBeenCalled();
      hasWork = true;
      expect(guard.tryReload()).toBe(false);
      expect(confirm).toHaveBeenCalledOnce();
    } finally { guard.destroy(); }
  });

  it("restores protection if navigation throws or never dispatches", () => {
    vi.useFakeTimers();
    const reload = vi.fn<() => void>(() => { throw new Error("blocked"); });
    const guard = installReloadGuard(() => true, { confirm: () => true, reload });
    try {
      expect(() => guard.tryReload()).toThrow("blocked");
      expect(beforeUnload().defaultPrevented).toBe(true);
      reload.mockImplementation(() => undefined);
      guard.tryReload();
      vi.advanceTimersByTime(2100);
      expect(beforeUnload().defaultPrevented).toBe(true);
    } finally { guard.destroy(); vi.useRealTimers(); }
  });
});

describe("storeBeforeReload (#197)", () => {
  it("asks again when text a reload would lose could not be stored, also text typed meanwhile", async () => {
    vi.useFakeTimers();
    try {
      const copies = { protects: true, secure: async () => true };
      expect(await storeBeforeReload(null, () => true)).toBeNull();
      expect(await storeBeforeReload(copies, () => true)).toBeNull();
      const failing = { protects: true, secure: async () => { failing.protects = false; return false; } };
      expect(await storeBeforeReload(failing, () => true)).toBe(COPIES_FAILED);
      // The first question already said the text is not kept.
      expect(await storeBeforeReload(failing, () => true)).toBeNull();
      for (const typed of [true, false]) {
        let work = false;
        const slow = storeBeforeReload({ protects: true, secure: () => new Promise(() => {}) }, () => work);
        work = typed;
        await vi.advanceTimersByTimeAsync(1000);
        expect(await slow).toBe(typed ? COPIES_FAILED : null);
      }
    } finally { vi.useRealTimers(); }
  });
});
