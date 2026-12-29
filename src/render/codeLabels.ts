import { isSupportedLanguage } from "./highlight";

/** Labels for a block that is no code: it is shown as it is, and there is nothing to report. */
const PLAIN_LABELS = new Set([
  "none", "plain", "raw", "no-highlight", "nohighlight", "output", "out", "stdout", "stderr", "result", "tree", "ascii",
  "ascii-art", "diagram", "pseudocode", "pseudo", "csv", "tsv", "prompt", "example", "file", "filetree", "directory", "folder", "dir",
]);

/**
 * The language of a fence label, in small letters. Besides a name the label can be a file (`main.py`), a language with
 * a file (`ts:src/app.ts`, as chat assistants write it) or a diff of a language (`diff-js`). What no rule knows stays.
 */
export function labelLanguage(label: string): string {
  if (isSupportedLanguage(label)) return label;
  if (PLAIN_LABELS.has(label)) return "text";
  const named = /^([a-z][a-z\d+#-]*):(?!:)/.exec(label)?.[1];
  if (named && (isSupportedLanguage(named) || PLAIN_LABELS.has(named))) return labelLanguage(named);
  if (label.startsWith("diff-")) return "diff";
  const extension = /[^/\\]\.([a-z\d]+)(?::\d+(?:-\d+)?)?$/.exec(label)?.[1] ?? /(?:^|[/\\])(?:\.(env|gitignore)|(dockerfile|makefile))$/.exec(label)?.slice(1).find(Boolean);
  return extension && isSupportedLanguage(extension) ? extension : label;
}
