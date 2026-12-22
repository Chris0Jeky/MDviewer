import { describe, expect, it, vi } from "vitest";
import { installReloadGuard } from "../src/app/reloadGuard";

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

  it("asks once more when the text could not be stored, and a refusal protects the page again", () => {
    const confirm = vi.fn(() => true);
    const guard = installReloadGuard(() => true, { confirm, copies: () => true, reload: vi.fn() });
    try {
      guard.tryReload();
      confirm.mockReturnValueOnce(false);
      expect(guard.confirmAgain("could not be kept")).toBe(false);
      expect(confirm).toHaveBeenLastCalledWith("could not be kept");
      expect(beforeUnload().defaultPrevented).toBe(true);
      guard.tryReload();
      expect(guard.confirmAgain("could not be kept")).toBe(true);
      expect(beforeUnload().defaultPrevented).toBe(false);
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
