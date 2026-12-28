import { fence } from "./escape";
import { budget, count, type Lens } from "./lens";
import { linePrefix } from "./lines";
import type { Readable, ReadableOptions } from "./types";

/**
 * Source code by extension (READABLE_DATA.md, D7). One fenced block in the bundled Shiki language
 * this extension maps to, with an overview line naming the format, its size and its logical line
 * count. The content is never interpreted: the fence is longer than every backtick run in the
 * shown lines, and the display budget cuts at `maxLines` (default 20,000) with an explicit
 * count and a closed fence. Edit shows the raw text, which Save writes unchanged.
 */

export interface CodeLanguage {
  /** Bundled Shiki language id used as the fence info string. */
  language: string;
  /** Human-readable format name in the overview line. */
  format: string;
}

/** Extension (lower-case, no dot) -> bundled Shiki language and display format. */
export const CODE_LANGUAGES: Readonly<Record<string, CodeLanguage>> = {
  ts: { language: "typescript", format: "TypeScript" },
  tsx: { language: "tsx", format: "TSX" },
  js: { language: "javascript", format: "JavaScript" },
  jsx: { language: "jsx", format: "JSX" },
  mjs: { language: "javascript", format: "JavaScript" },
  cjs: { language: "javascript", format: "JavaScript" },
  py: { language: "python", format: "Python" },
  rs: { language: "rust", format: "Rust" },
  go: { language: "go", format: "Go" },
  java: { language: "java", format: "Java" },
  c: { language: "c", format: "C" },
  h: { language: "c", format: "C" },
  cc: { language: "cpp", format: "C++" },
  cpp: { language: "cpp", format: "C++" },
  hpp: { language: "cpp", format: "C++" },
  cs: { language: "csharp", format: "C#" },
  php: { language: "php", format: "PHP" },
  rb: { language: "ruby", format: "Ruby" },
  kt: { language: "kotlin", format: "Kotlin" },
  kts: { language: "kotlin", format: "Kotlin" },
  swift: { language: "swift", format: "Swift" },
  scala: { language: "scala", format: "Scala" },
  sh: { language: "bash", format: "Bash" },
  bash: { language: "bash", format: "Bash" },
  zsh: { language: "bash", format: "Bash" },
  ps1: { language: "powershell", format: "PowerShell" },
  sql: { language: "sql", format: "SQL" },
  css: { language: "css", format: "CSS" },
  vue: { language: "vue", format: "Vue" },
  svelte: { language: "svelte", format: "Svelte" },
  graphql: { language: "graphql", format: "GraphQL" },
  gql: { language: "graphql", format: "GraphQL" },
  r: { language: "r", format: "R" },
  tex: { language: "latex", format: "LaTeX" },
  latex: { language: "latex", format: "LaTeX" },
  mk: { language: "makefile", format: "Makefile" },
  tf: { language: "terraform", format: "Terraform" },
  hcl: { language: "terraform", format: "HCL" },
  nginx: { language: "nginx", format: "Nginx" },
  dockerfile: { language: "dockerfile", format: "Dockerfile" },
};

/** Extensions owned by the source-code kind, in the order every host list uses. */
export const CODE_EXTENSIONS: readonly string[] = Object.keys(CODE_LANGUAGES);

export function codeLanguageOf(fileName: string | undefined): CodeLanguage | undefined {
  const extension = /\.([^.\\/]+)$/.exec(fileName ?? "")?.[1]?.toLowerCase();
  return extension && Object.hasOwn(CODE_LANGUAGES, extension) ? CODE_LANGUAGES[extension] : undefined;
}

export function codeView(text: string, size: string, lens: Lens, options: ReadableOptions): Readable {
  // Direct toReadable calls without a known extension still get a literal, unlabelled fence.
  const style = codeLanguageOf(options.fileName) ?? { format: "Source code", language: "" };
  return fencedPreview(text, size, lens, options, style);
}

export function plainTextView(text: string, size: string, lens: Lens, options: ReadableOptions): Readable {
  return fencedPreview(text, size, lens, options, "plain");
}

/** Shared literal-block layout. Only plain text maps fence lines back to line 1 and counts an empty source as one line. */
function fencedPreview(text: string, size: string, lens: Lens, options: ReadableOptions, style: CodeLanguage | "plain"): Readable {
  const plain = style === "plain";
  const preview = linePrefix(text, budget(options.maxLines, 20000), plain ? 1 : 0);
  lens.line(`${plain ? "Plain text" : style.format} · ${size} · ${count(preview.total, "line")}`); lens.line();
  lens.line(fence(preview.text, plain ? "" : style.language), plain ? "line 1" : undefined);
  const truncated = preview.shown < preview.total;
  if (truncated) {
    lens.line();
    lens.line(`Showing ${preview.shown.toLocaleString("en-US")} of ${preview.total.toLocaleString("en-US")} lines.`);
  }
  return { markdown: lens.finish(), problems: [], truncated, map: lens.map };
}
