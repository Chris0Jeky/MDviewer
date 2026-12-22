/** Asked when a reload was accepted because the text is kept, and then it could not be stored. */
export const COPIES_FAILED = "The latest unsaved text could not be kept in this browser. Reload MDviewer and lose it? Cancel to save it first.";

/**
 * Before an accepted reload: store what is waiting, for at most three seconds (while another tab is open, looking takes half that). If that fails, ask again, unless the
 * first question already said the text is not kept. Text typed during the wait counts too.
 */
export async function storeBeforeReload(
  copies: { readonly protects: boolean; secure(): Promise<boolean> } | null,
  hasWork: () => boolean,
): Promise<string | null> {
  if (!copies) return null;
  const lossAccepted = !copies.protects && hasWork();
  const kept = await Promise.race([
    copies.secure().catch(() => false),
    new Promise<false>(resolve => { setTimeout(resolve, 3000, false); }),
  ]);
  return !kept && !lossAccepted && hasWork() ? COPIES_FAILED : null;
}

/** Navigation protection and the single explicitly accepted service-worker reload. */
export interface ReloadGuard {
  tryReload(): boolean;
  destroy(): void;
}

interface ReloadActions {
  confirm(message: string): boolean;
  /** Whether unsaved text is being kept in this browser, so the reload offers it again; none where nothing keeps copies. */
  copies?(): boolean | undefined;
  /** What an accepted reload waits for. Resolves to a question when it must be confirmed again. */
  prepare?(): Promise<string | null>;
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
  function reload(): void {
    reset();
    acceptedReload = true;
    // Usually consumed synchronously by beforeunload. Bound the bypass if a
    // host blocks navigation without dispatching that event.
    expiry = setTimeout(reset, 1000);
    try { actions.reload(); } catch (error) { reset(); throw error; }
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
      if (!actions.prepare) { reload(); return true; }
      // The page stays protected while this waits: only the reload itself passes unasked.
      void actions.prepare().then(question => {
        if (!disposed && (question === null || actions.confirm(question))) reload();
      });
      return true;
    },
    destroy(): void {
      disposed = true;
      reset();
      window.removeEventListener("beforeunload", onBeforeUnload);
    },
  };
}
