/** Navigation protection and the single explicitly accepted service-worker reload. */
export interface ReloadGuard {
  tryReload(): boolean;
  destroy(): void;
}

interface ReloadActions {
  confirm(message: string): boolean;
  /** Whether unsaved text is being kept in this browser, so the reload offers it again; none where nothing keeps copies. */
  copies?(): boolean | undefined;
  reload(): void;
}

export function installReloadGuard(
  hasWork: () => boolean,
  actions: ReloadActions = {
    confirm: (message) => window.confirm(message),
    reload: () => window.location.reload(),
  },
): ReloadGuard {
  let acceptedReload = false;
  let disposed = false;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  function reset(): void {
    acceptedReload = false;
    if (expiry !== undefined) clearTimeout(expiry);
    expiry = undefined;
  }
  const onBeforeUnload = (event: BeforeUnloadEvent): void => {
    if (acceptedReload) { reset(); return; }
    if (!hasWork()) return;
    event.preventDefault();
    event.returnValue = "";
  };
  window.addEventListener("beforeunload", onBeforeUnload);
  return {
    tryReload(): boolean {
      if (disposed) return false;
      // Check now, not when the worker was asked to activate: editing may continue
      // during that wait.
      const copies = actions.copies?.();
      if (hasWork() && !actions.confirm(
        copies
          ? "Reload MDviewer? Your open documents will close. Unsaved text is kept in this browser and offered again after the reload."
          : `Reload MDviewer and discard all open documents? ${copies === undefined ? "Your Markdown is only in memory." : "Unsaved text is not being kept now."} ` +
            "Cancel to download your Markdown before reloading.",
      )) return false;
      reset();
      acceptedReload = true;
      // Usually consumed by beforeunload within a second (the reload first stores unsaved
      // text). Bound the bypass if a host blocks navigation without dispatching that event.
      expiry = setTimeout(reset, 2000);
      try { actions.reload(); } catch (error) { reset(); throw error; }
      return true;
    },
    destroy(): void {
      disposed = true;
      reset();
      window.removeEventListener("beforeunload", onBeforeUnload);
    },
  };
}
