/**
 * Open PDF tabs (PDF_WORKBENCH.md, P1). PDFs are kept apart from the text documents in
 * ReaderSession: they have no text, no Edit, no Markdown save and no session restore yet. The
 * shell shows a PDF when one is active and no reader document is (see main.ts `pdfShown`).
 * This module stays tiny and eager; the engine and view load lazily through `import("../pdf")`.
 */
export const MAX_PDF_BYTES = 200_000_000;
export const MAX_HELD_PDF_BYTES = 400_000_000;
export const MAX_PDF_TABS = 16;

/** `token` is the host's PDF capability for a natively opened file (released on close). */
export interface PdfTab {
  id: string; name: string; bytes: Uint8Array; token?: string; dirty?: boolean;
  /** Which file this is: its path as the host reported it, or the browser host's `fileKey` (identity only; never sent back). */
  path?: string;
  /** Made here and never a file (Extract): unsaved even with every edit undone. */
  made?: boolean;
}

export function isPdfFile(name: string, mime = ""): boolean {
  return /\.pdf$/i.test(name) || mime === "application/pdf";
}

/**
 * A PDF's `%PDF-` header starts within its first 1,024 bytes (ISO 32000-2, 7.5.2, with leading
 * junk tolerated), so the five-byte marker may extend four bytes past that boundary.
 */
export function hasPdfSignature(bytes: Uint8Array): boolean {
  const head = String.fromCharCode(...bytes.subarray(0, 1028));
  return head.includes("%PDF-");
}

/** Same length and bytes: a file reopened unchanged. */
export function samePdfBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) if (a[index] !== b[index]) return false;
  return true;
}

export class PdfTabs {
  readonly tabs: PdfTab[] = [];
  activeId: string | null = null;
  /** The most recently added tab, for callers that show what they just opened. */
  lastAdded: string | null = null;
  private sequence = 0;

  get active(): PdfTab | undefined { return this.tabs.find(tab => tab.id === this.activeId); }

  /** The first tab open on exactly this file; made tabs and files read without a host have no path. */
  byPath(path: string): PdfTab | undefined {
    return path ? this.tabs.find(tab => tab.path === path) : undefined;
  }

  /** Why these bytes cannot be held, ignoring the bytes of `except` (a tab they would replace). */
  private refuse(bytes: Uint8Array, except?: PdfTab): string | null {
    if (bytes.length > MAX_PDF_BYTES) return `PDFs larger than 200 MB cannot be opened.`;
    const held = this.tabs.reduce((total, tab) => total + (tab === except ? 0 : tab.bytes.length), 0);
    if (held + bytes.length > MAX_HELD_PDF_BYTES) return `The open PDFs would exceed 400 MB. Close a PDF first.`;
    if (!hasPdfSignature(bytes)) return "This file is not a PDF.";
    return null;
  }

  /**
   * Add an opened PDF; returns an error message instead when a cap is hit. The new tab becomes the
   * active PDF only when the caller shows it (`show`), so a slow read never moves the active mark.
   */
  add(name: string, bytes: Uint8Array, token?: string, path?: string): string | null {
    if (this.tabs.length >= MAX_PDF_TABS) return `Close a PDF first — at most ${MAX_PDF_TABS} PDFs can be open.`;
    const refused = this.refuse(bytes);
    if (refused) return refused;
    const id = `pdf-${++this.sequence}`;
    this.tabs.push({ id, name, bytes, ...(token ? { token } : {}), ...(path ? { path } : {}) });
    this.lastAdded = id;
    return null;
  }

  /**
   * Put newer bytes of an open file in its tab's place: the same position in the row, a new id (so no
   * view or session of the old bytes is reused) and the active mark follows. Errors as `add`.
   */
  replace(id: string, bytes: Uint8Array, token: string): string | null {
    const index = this.tabs.findIndex(tab => tab.id === id);
    const old = this.tabs[index];
    if (!old) return "This PDF was closed.";
    const refused = this.refuse(bytes, old);
    if (refused) return refused;
    const next = `pdf-${++this.sequence}`;
    this.tabs[index] = { id: next, name: old.name, bytes, token, ...(old.path ? { path: old.path } : {}) };
    if (this.activeId === id) this.activeId = next;
    this.lastAdded = next;
    return null;
  }

  /**
   * Open a PDF the host read, or find that its file is already open. A tab with unsaved changes, or
   * one whose bytes are the same, is kept as it is; a clean one whose file changed takes the new
   * bytes in its place (`replaced` is the tab it was). Made tabs have no path and never match.
   */
  reopen(name: string, bytes: Uint8Array, token: string, path: string):
    { tab: PdfTab; kept: boolean; replaced?: PdfTab } | { problem: string } {
    const open = this.byPath(path);
    if (open && (open.dirty || samePdfBytes(open.bytes, bytes))) return { tab: open, kept: true };
    const problem = open ? this.replace(open.id, bytes, token) : this.add(name, bytes, token, path);
    const tab = this.tabs.find(candidate => candidate.id === this.lastAdded);
    if (problem || !tab) return { problem: problem ?? "This PDF was closed." };
    return { tab, kept: false, ...(open ? { replaced: open } : {}) };
  }

  /**
   * Add a PDF the browser handed over with no link to its file (a plain file input, as in Firefox);
   * returns its tab's id, or throws. Only its name and bytes can tell which file it is: with both the
   * same as an open tab's, that tab is the one, with any unsaved page changes. Made tabs never match.
   */
  addCopy(name: string, bytes: Uint8Array): string {
    const open = this.tabs.find(tab => !tab.made && tab.name === name && samePdfBytes(tab.bytes, bytes));
    if (open) return open.id;
    const problem = this.add(name, bytes);
    if (problem) throw new Error(problem);
    return this.lastAdded!;
  }

  /** Remove a tab; the active PDF moves to its neighbour. */
  close(id: string): void {
    const index = this.tabs.findIndex(tab => tab.id === id);
    if (index < 0) return;
    this.tabs.splice(index, 1);
    if (this.lastAdded === id) this.lastAdded = null;
    if (this.activeId === id) this.activeId = this.tabs[Math.max(0, index - 1)]?.id ?? null;
  }
}
