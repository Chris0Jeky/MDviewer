import type { Settings } from "../app/settings";

declare global {
  interface Window {
    /**
     * Stable, intentional programmatic hook onto the running App, wired once in `main.ts`.
     * Used by the e2e suite to drive the app without coupling to toolbar DOM (and handy for
     * manual debugging). Local-first: this exposes only the App's existing public methods —
     * no document content is read or stored through it.
     */
    __mdviewer?: {
      updateSettings(patch: Partial<Settings>): void;
      exportPrint(): Promise<void>;
      exportPdf(): Promise<void>;
      loadSample(): void;
    };
    /**
     * Shell update reload, wired once in `src/desktop/main.ts` (web-shell builds only)
     * and consumed by `src/desktop/pwa.ts`'s update prompt. Returns false when a mode
     * switch, save or export is in flight, or the user declines to discard unsaved work.
     */
    __mdviewerReloadForUpdate?: () => boolean;
  }
}

export {};
