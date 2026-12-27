import { getDownloadDestination } from "./destination";
import { dataDocumentKind } from "../app/renderText";

/** Explicitly export exact source bytes; no automatic document persistence. */
export function markdownFilename(name: string): string {
  const base = Array.from(name.split(/[\\/]/).pop() ?? "").filter((char) => char.charCodeAt(0) >= 32).join("").replace(/[<>:"|?*]/g, "_").trim();
  // A data document saves its raw text under its own extension (READABLE_DATA.md, Boundaries).
  return /\.(md|markdown)$/i.test(base) || dataDocumentKind(base) ? base : `${base || "Untitled"}.md`;
}

/** Windows device names, which no file may use as the part before its first dot (file_policy.rs). */
const DEVICE = /^(con|prn|aux|nul|conin\$|conout\$|(com|lpt)[0-9\u00b9\u00b2\u00b3])$/i;

/**
 * The PDF name for a document: its name without a Markdown or data extension, plus `.pdf`,
 * made valid before any page is drawn. The Windows host refuses control characters
 * (U+0000-U+001F and U+007F-U+009F), reserved characters, a trailing space or dot, a
 * device name and more than 255 UTF-16 units (export_policy.rs), and it would refuse them
 * only after the whole document had been rendered.
 */
export function pdfFilename(name: string): string {
  const leaf = name.split(/[\\/]/).pop() ?? "";
  const stem = dataDocumentKind(leaf) || /\.(md|markdown)$/i.test(leaf) ? leaf.replace(/\.[^.]+$/, "") : leaf;
  const printable = (char: string): boolean => { const code = char.codePointAt(0)!; return code >= 32 && (code < 0x7f || code > 0x9f); };
  let base = Array.from(stem).filter(printable).join("").replace(/[<>:"|?*]/g, "_").trim();
  // ".pdf" is 4 units; cut whole code points only, so no surrogate half is left behind.
  while (base.length > 251) base = Array.from(base).slice(0, -1).join("");
  base = base.replace(/[ .]+$/, "");
  if (DEVICE.test(base.split(".")[0]!.trimEnd())) base = `_${base}`;
  return `${base || "document"}.pdf`;
}

/** Told the exact text of every Markdown file saved or downloaded here (WEB_RECOVERY.md: saving a file ends its copy). */
const savedListeners = new Set<(text: string) => void>();
export function onMarkdownSaved(listener: (text: string) => void): () => void {
  savedListeners.add(listener);
  return () => { savedListeners.delete(listener); };
}

export async function saveMarkdown(name: string, text: string): Promise<void> {
  await downloadMarkdown(name, text);
  for (const listener of savedListeners) listener(text);
}

export function downloadMarkdown(name: string, text: string): void | Promise<void> {
  const blob = new Blob([text], { type: "text/markdown;charset=utf-8" });
  const destination = getDownloadDestination();
  if (destination) return destination(blob, markdownFilename(name));
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = markdownFilename(name);
  document.body.append(link);
  try { link.click(); }
  finally {
    link.remove();
    // Allow the browser to begin consuming the Blob before revoking it.
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}
