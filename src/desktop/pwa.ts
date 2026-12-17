/**
 * Service-worker registration for the companion shell as the web build's second entry
 * (`/desktop.html`, web parity W2a), loaded by a script tag in `desktop.html` right
 * after the shell entry. A direct visit to the shell therefore installs the worker
 * exactly like `/` does through `src/main.ts`, and can reload offline.
 *
 * Only the web build registers: `vite.config.ts` defines `VITE_MDV_REGISTER_SW=1`, while
 * `vite.desktop.config.ts` (the Windows Tauri bundle and the `--mode webhost` test build)
 * defines it `"0"` and stubs `virtual:pwa-register`, so those builds never call
 * `registerSW`, never fetch `sw.js` and contain no worker registration at all.
 *
 * Prompt-mode precaching stays owned by `vite.config.ts`: activation and the reload are
 * separate steps, and the reload goes through the shell's own guard
 * (`window.__mdviewerReloadForUpdate`, set in `src/desktop/main.ts`) so unsaved work,
 * an in-flight mode switch/save or an export is never abandoned silently.
 */
import "../styles/pwa.css";
import { registerSW } from "virtual:pwa-register";
import { mountUpdatePrompt, type UpdatePromptController } from "../ui/UpdatePrompt";

if (import.meta.env.VITE_MDV_REGISTER_SW === "1") {
  let updatePrompt: UpdatePromptController | null = null;
  const updateSW = registerSW({
    onNeedRefresh() {
      if (updatePrompt) return;
      updatePrompt = mountUpdatePrompt({
        applyUpdate: () => updateSW(),
        requestReload: () => window.__mdviewerReloadForUpdate?.() ?? false,
        activationTarget: navigator.serviceWorker,
        onDismiss: () => { updatePrompt = null; },
      });
    },
    // As in src/main.ts: this hook suppresses the plugin's default location.reload;
    // UpdatePrompt deduplicates the native and plugin signals.
    onNeedReload() {
      updatePrompt?.notifyReady();
    },
    onRegisterError(error) {
      console.warn("MDviewer: service worker registration failed; offline support is unavailable.", error);
    },
  });
}
