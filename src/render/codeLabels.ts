import { isSupportedLanguage } from "./highlight";

/** Labels for a block that is no code: it is shown as it is, and there is nothing to report. */
const PLAIN_LABELS = new Set([
  "none", "plain", "raw", "no-highlight", "nohighlight", "output", "out", "stdout", "stderr", "result", "tree", "ascii",
  "ascii-art", "diagram", "pseudocode", "pseudo", "csv", "tsv", "conf", "prompt", "example", "file", "filetree", "directory", "folder", "dir",
]);

/** Files whose name says more than their ending. */
const FILES: Readonly<Record<string, string>> = { "nginx.conf": "nginx", "cmakelists.txt": "cmake", dockerfile: "dockerfile", makefile: "makefile", ".gitignore": "gitignore" };

/** The language of a file, with or without folders and line numbers (`src/app.ts:10-20`). */
function fileLanguage(path: string): string | undefined {
  const file = path.replace(/(?::\d+(?:-\d+)?){1,2}$/, "");
  const name = file.slice(Math.max(file.lastIndexOf("/"), file.lastIndexOf("\\")) + 1);
  if (Object.hasOwn(FILES, name)) return FILES[name];
  if (/^\.env(?:\.[a-z]+)*$/.test(name)) return "dotenv";
  const extension = /.\.([a-z\d]+)$/.exec(name)?.[1];
  if (!extension) return undefined;
  return isSupportedLanguage(extension) ? extension : PLAIN_LABELS.has(extension) ? "text" : undefined;
}

/**
 * The language of a fence label, in small letters. Besides a name the label can be a file (`main.py`), a language with
 * a file (`ts:src/app.ts`, as chat assistants write it) or a diff of a language (`diff-js`). What no rule knows stays.
 */
export function labelLanguage(label: string): string {
  if (isSupportedLanguage(label)) return label;
  if (PLAIN_LABELS.has(label)) return "text";
  // Not the drive of `C:\src\main.py`.
  const named = /^[a-z]:[\\/]/.test(label) ? undefined : /^([a-z][a-z\d+#-]*):(?!:)/.exec(label)?.[1];
  if (named && isSupportedLanguage(named)) return named;
  if (named && PLAIN_LABELS.has(named)) return fileLanguage(label.slice(named.length + 1)) ?? "text";
  if (label.startsWith("diff-")) return "diff";
  return fileLanguage(label) ?? label;
}

const TITLE = /(?:^|[\s{])(?:title|filename|file)=(?:"([^"]*)"|'([^']*)'|([^\s"'{}]+))/;

/**
 * The file or title that an author gives a block of code: `js title="src/app.js"` (Docusaurus, MkDocs), `{.python
 * filename="run.py"}` (Quarto), `js [config.js]` (VitePress) and `ts:src/app.ts` (chat assistants).
 */
export function codeTitle(info: string): string | undefined {
  const named = TITLE.exec(info)?.slice(1).find((value) => value !== undefined);
  if (named !== undefined) return named.trim() || undefined;
  const [label = ""] = info.trim().split(/\s+/, 1);
  const rest = info.trim().slice(label.length).trim();
  const tab = /^(?:\{[\d,-]*\}\s*)?\[([^[\]]+)\]/.exec(rest)?.[1]?.trim();
  if (tab) return tab;
  const [, language = "", file = ""] = /^([a-z][a-z\d+#-]*):((?!:|\/\/)\S+)$/i.exec(label) ?? [];
  const name = language.toLowerCase();
  return language.length > 1 && (isSupportedLanguage(name) || PLAIN_LABELS.has(name)) && /\.[a-z]\w*(?::\d+(?:-\d+)?){0,2}$/i.test(file) ? file : undefined;
}
