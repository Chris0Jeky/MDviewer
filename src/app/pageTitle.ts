import type { DocStore } from "./state";
import { pdfFilename } from "../export/markdown";

/**
 * The web page's title names the open document, as the reader's does, and is the page's own again when
 * nothing is open. A browser suggests the title as the file name in "Save as PDF", so while it prints
 * the title is the name alone. The title stays in this browser: the SDK never reads it.
 */
export function mountPageTitle(store: DocStore): void {
  const own = document.title;
  const show = (): void => { document.title = store.active ? `${store.active.name} — MDviewer` : own; };
  store.on("change", show);
  window.addEventListener("beforeprint", () => {
    if (store.active) document.title = pdfFilename(store.active.name).replace(/\.pdf$/, "");
  });
  window.addEventListener("afterprint", show);
}
