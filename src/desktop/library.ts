/**
 * The seam between the library panel (shell, Experience lane) and the desktop
 * entry. The panel lists entries with `native.library.*` and opens one by id
 * through `openLibraryEntry`, which the entry wires to the same batch, admission
 * and notice path as the Open picker.
 */
let opener: ((id: string) => Promise<boolean>) | null = null;

/** Projects shown with their files; they stay so when the library re-reads. */
export const expandedProjects = new Set<string>();

export function setLibraryOpener(next: ((id: string) => Promise<boolean>) | null): void {
  opener = next;
}

/** Open a recent, pinned or scanned library entry. Whether the host handed it over; `false` without one. */
export function openLibraryEntry(id: string): Promise<boolean> {
  return opener ? opener(id) : Promise.resolve(false);
}
