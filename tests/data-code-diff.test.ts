import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { dataKindOf, prepare, toReadable } from "../src/data";
import { CODE_EXTENSIONS, CODE_LANGUAGES } from "../src/data/code";
import { DOCUMENT_EXTENSIONS } from "../src/desktop/hosts/codec";
import { createMarkdown, renderMarkdown } from "../src/render/markdown";
import { findFenceLanguages, isSupportedLanguage } from "../src/render/highlight";
import { DEFAULT_SETTINGS } from "../src/app/settings";

const md = createMarkdown(null, DEFAULT_SETTINGS);
function rendered(markdown: string): HTMLElement {
  const root = document.createElement("div");
  root.innerHTML = renderMarkdown(md, markdown).html;
  return root;
}
function codeText(pre: Element): string {
  return (pre.textContent ?? "").replace(/\r\n|\r/g, "\n").replace(/\n$/, "");
}
function clean(root: Element): void {
  expect(root.querySelectorAll("script, img, iframe, form, input, link, style")).toHaveLength(0);
}
function sizeOf(text: string): string {
  const bytes = new TextEncoder().encode(text).length;
  return bytes < 1000 ? `${bytes} B` : bytes < 1e6 ? `${(bytes / 1000).toFixed(1)} KB` : `${(bytes / 1e6).toFixed(1)} MB`;
}

const CODE_CASES: Array<[string, string, string]> = [
  ["ts", "typescript", "TypeScript"], ["tsx", "tsx", "TSX"],
  ["js", "javascript", "JavaScript"], ["jsx", "jsx", "JSX"], ["mjs", "javascript", "JavaScript"], ["cjs", "javascript", "JavaScript"],
  ["py", "python", "Python"], ["rs", "rust", "Rust"], ["go", "go", "Go"], ["java", "java", "Java"],
  ["c", "c", "C"], ["h", "c", "C"], ["cc", "cpp", "C++"], ["cpp", "cpp", "C++"], ["hpp", "cpp", "C++"],
  ["cs", "csharp", "C#"], ["php", "php", "PHP"], ["rb", "ruby", "Ruby"], ["kt", "kotlin", "Kotlin"], ["kts", "kotlin", "Kotlin"],
  ["swift", "swift", "Swift"], ["scala", "scala", "Scala"], ["sh", "bash", "Bash"], ["bash", "bash", "Bash"], ["zsh", "bash", "Bash"],
  ["ps1", "powershell", "PowerShell"], ["sql", "sql", "SQL"], ["css", "css", "CSS"], ["vue", "vue", "Vue"], ["svelte", "svelte", "Svelte"],
  ["graphql", "graphql", "GraphQL"], ["gql", "graphql", "GraphQL"], ["r", "r", "R"], ["tex", "latex", "LaTeX"], ["latex", "latex", "LaTeX"],
  ["mk", "makefile", "Makefile"], ["tf", "terraform", "Terraform"], ["hcl", "terraform", "HCL"], ["nginx", "nginx", "Nginx"],
  ["dockerfile", "dockerfile", "Dockerfile"],
];

describe("source code readable view (D7)", () => {
  it("keeps every host extension list in step across TypeScript, Rust and HTML", () => {
    const documents = [...DOCUMENT_EXTENSIONS];
    expect(new Set(documents).size, "duplicate document extension").toBe(documents.length);
    const sorted = [...documents].sort();
    const rust = readFileSync("src-tauri/src/file_policy.rs", "utf8");
    const rustList = (name: string): string[] => {
      const start = rust.indexOf(`pub const ${name}: &[&str] = &[`);
      expect(start, name).toBeGreaterThanOrEqual(0);
      const end = rust.indexOf("];", start);
      return [...rust.slice(start, end).matchAll(/"([a-z0-9]+)"/g)].map(match => match[1]!);
    };
    expect([...rustList("MARKDOWN_EXTENSIONS"), ...rustList("DATA_EXTENSIONS")].sort()).toEqual(sorted);
    const browser = readFileSync("src/desktop/hosts/browser.ts", "utf8");
    const typesStart = browser.indexOf("const DOCUMENT_TYPES");
    const types = browser.slice(typesStart, browser.indexOf("const MAX_PDF_BYTES", typesStart));
    const picked = [...types.matchAll(/"\.([a-z0-9]+)"/g)].map(match => match[1]!).filter(ext => ext !== "pdf");
    expect([...picked].sort()).toEqual(sorted);
    for (const html of ["index.html", "desktop.html"]) {
      const accepts = [...readFileSync(html, "utf8").matchAll(/accept="([^"]+)"/g)].map(match => match[1]!);
      expect(accepts.length, html).toBeGreaterThan(0);
      for (const accept of accepts) {
        const exts = accept.split(",").filter(token => token.startsWith(".")).map(token => token.slice(1))
          .filter(ext => ext !== "pdf").sort();
        expect(exts, html).toEqual(sorted);
      }
    }
  });

  it("maps every source extension to a bundled Shiki language and a valid fenced view", async () => {
    expect(CODE_EXTENSIONS).toEqual(CODE_CASES.map(([extension]) => extension));
    for (const extension of CODE_EXTENSIONS) expect(DOCUMENT_EXTENSIONS, extension).toContain(extension);
    for (const [extension, language, format] of CODE_CASES) {
      expect(dataKindOf(`sample.${extension}`)).toBe("code");
      expect(dataKindOf(`sample.${extension.toUpperCase()}`)).toBe("code");
      expect(CODE_LANGUAGES[extension]).toEqual({ language, format });
      expect(isSupportedLanguage(language), language).toBe(true);
      const source = `// ${extension}\nconst value = 1;\n`;
      const view = toReadable(source, "code", { fileName: `sample.${extension}` });
      expect(view.truncated).toBe(false);
      expect(view.markdown).toMatch(new RegExp(`^# sample\\\\?\\.${extension}\\b`, "m"));
      expect(view.markdown).toContain(`${format} · `);
      expect(view.markdown).toContain(" · 2 lines\n");
      expect(view.markdown).toContain(`\`\`\`${language}\n// ${extension}\nconst value = 1;\n\`\`\``);
      await expect(prepare("code")).resolves.toBeUndefined();
    }
  });

  it("does not claim extensions owned by other kinds or images", () => {
    for (const name of ["a.json", "a.jsonc", "a.jsonl", "a.ndjson", "a.yaml", "a.yml", "a.toml", "a.csv", "a.tsv", "a.txt", "a.log", "a.html", "a.htm", "a.md", "a.markdown", "a.xml", "a.srt", "a.vtt", "a.ini", "a.env", "a.svg", "a.png", "a.ipynb"]) {
      expect(dataKindOf(name), name).not.toBe("code");
      expect(dataKindOf(name), name).not.toBe("diff");
    }
    expect(dataKindOf("a.xml")).toBe("xml");
    expect(dataKindOf("a.SRT")).toBe("subtitle");
    expect(dataKindOf("a.vtt")).toBe("subtitle");
    expect(dataKindOf("a.ipynb")).toBe("notebook");
    expect(dataKindOf("a.IPYNB")).toBe("notebook");
    expect(dataKindOf("a.env")).toBe("config");
    expect(dataKindOf(".env")).toBe("config");
    expect(dataKindOf("a.ini")).toBe("config");
    expect(dataKindOf("a.INI")).toBe("config");
    expect(dataKindOf("a.properties")).toBe("config");
    expect(dataKindOf("a.conf")).toBe("config");
    expect(dataKindOf("a.svg")).toBeNull();
    expect(dataKindOf("a.md")).toBeNull();
  });

  it("counts CRLF and missing final newlines, handles an empty file, and normalises line endings inside the fence", () => {
    const crlfSource = "first\r\nsecond\r\n";
    const crlf = toReadable(crlfSource, "code", { fileName: "x.py" });
    expect(crlf.markdown).toContain(`Python · ${sizeOf(crlfSource)} · 2 lines\n`);
    expect(crlf.markdown).toContain("```python\nfirst\nsecond\n```");
    expect(crlf.markdown).not.toContain("\r");
    const noNewline = toReadable("one\ntwo", "code", { fileName: "x.js" });
    expect(noNewline.markdown).toContain(`JavaScript · ${sizeOf("one\ntwo")} · 2 lines\n`);
    expect(noNewline.markdown).toContain("```javascript\none\ntwo\n```");
    const empty = toReadable("", "code", { fileName: "empty.rs" });
    expect(empty.truncated).toBe(false);
    expect(empty.markdown).toContain("Rust · 0 B · 0 lines\n");
    expect(empty.markdown).toContain("```rust\n\n```");
    // A lone newline is one empty line, not two.
    expect(toReadable("\n", "code", { fileName: "x.c" }).markdown).toContain("C · 1 B · 1 line\n");
  });

  it("chooses a fence longer than every backtick run and keeps long lines whole", () => {
    const source = "const ticks = ````;\n// `` and ``` inside\n";
    const view = toReadable(source, "code", { fileName: "x.ts" });
    expect(view.markdown).toContain("`````typescript\nconst ticks = ````;\n// `` and ``` inside\n`````");
    const long = "x".repeat(120_000);
    const lineView = toReadable(`${long}\n`, "code", { fileName: "x.ts" });
    expect(lineView.markdown).toContain(`\n${long}\n`);
    expect(lineView.truncated).toBe(false);
    const started = performance.now();
    const hostile = toReadable(`${"`".repeat(150_000)}\n${"x".repeat(50_000)}`, "code", { fileName: "x.ts" });
    expect(hostile.markdown).toContain("`".repeat(150_001));
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  it("cuts at maxLines, closes the fence, reports the whole count, and sets truncated", () => {
    const source = "one\ntwo\nthree\nfour\n";
    const view = toReadable(source, "code", { fileName: "x.js", maxLines: 2 });
    expect(view.truncated).toBe(true);
    expect(view.markdown).toContain(`JavaScript · ${sizeOf(source)} · 4 lines\n`);
    expect(view.markdown).toContain("```javascript\none\ntwo\n```");
    expect(view.markdown).not.toContain("three");
    expect(view.markdown).toContain("Showing 2 of 4 lines.");
    const zero = toReadable("one\ntwo\n", "code", { fileName: "x.js", maxLines: 0 });
    expect(zero.truncated).toBe(true);
    expect(zero.markdown).toContain("Showing 0 of 2 lines.");
    expect(zero.markdown).toContain("```javascript\n\n```");
    const defaultBudget = toReadable(Array.from({ length: 20_001 }, (_, i) => `line ${i}`).join("\n"), "code", { fileName: "x.ts" });
    expect(defaultBudget.truncated).toBe(true);
    expect(defaultBudget.markdown).toContain("Showing 20,000 of 20,001 lines.");
    expect(defaultBudget.markdown.trimEnd().endsWith("Showing 20,000 of 20,001 lines.")).toBe(true);
  });

  it("renders through the normal sanitized renderer as one literal block, never Markdown or HTML", () => {
    const source = [
      "# not a heading",
      "- [ ] not a task",
      "<script>alert(1)</script>",
      "</code></pre><img src=x onerror=alert(1)>",
      "code ```not-a-fence attempt",
      "const x = 1;",
    ].join("\n");
    const view = toReadable(source, "code", { fileName: "evil `<img src=x>`.ts" });
    const root = rendered(view.markdown);
    clean(root);
    expect(root.querySelector("h1")?.textContent).toBe("evil `<img src=x>`.ts");
    expect(root.querySelectorAll("h2, h3")).toHaveLength(0);
    expect(root.querySelectorAll("pre")).toHaveLength(1);
    expect(root.querySelectorAll("input[type=checkbox]")).toHaveLength(0);
    expect(codeText(root.querySelector("pre")!)).toBe(source);
    expect(findFenceLanguages(view.markdown)).toEqual(["typescript"]);
  });
});

const GIT_DIFF = [
  "diff --git a/src/app.ts b/src/app.ts",
  "index 1111111..2222222 100644",
  "--- a/src/app.ts",
  "+++ b/src/app.ts",
  "@@ -1,3 +1,3 @@",
  " const a = 1;",
  "-const b = 2;",
  "+const b = 3;",
  " export { a, b };",
  "diff --git a/new.md b/new.md",
  "new file mode 100644",
  "index 0000000..3333333",
  "--- /dev/null",
  "+++ b/new.md",
  "@@ -0,0 +1,2 @@",
  "+# New",
  "+hello",
  "diff --git a/old.txt b/old.txt",
  "deleted file mode 100644",
  "index 4444444..0000000",
  "--- a/old.txt",
  "+++ /dev/null",
  "@@ -1,2 +0,0 @@",
  "-bye",
  "-later",
  "\\ No newline at end of file",
  "",
].join("\n");

describe("diff readable view (D7)", () => {
  it("renders a multi-file git patch with stats, escaped per-file headings and raw diff fences", async () => {
    expect(dataKindOf("changes.diff")).toBe("diff");
    expect(dataKindOf("changes.PATCH")).toBe("diff");
    await expect(prepare("diff")).resolves.toBeUndefined();
    const view = toReadable(GIT_DIFF, "diff", { fileName: "changes.patch" });
    expect(view.truncated).toBe(false);
    expect(view.problems).toEqual([]);
    expect(view.markdown).toContain("# changes\\.patch\n");
    expect(view.markdown).toContain(`Diff · ${sizeOf(GIT_DIFF)} · 3 files · +3 −3 lines\n`);
    expect(view.markdown).toContain("## src\\/app\\.ts\n\n+1 −1 lines\n\n```diff\ndiff --git a/src/app.ts b/src/app.ts");
    expect(view.markdown).toContain("## new\\.md\n\n+2 −0 lines · new file\n\n```diff\ndiff --git a/new.md b/new.md");
    expect(view.markdown).toContain("## old\\.txt\n\n+0 −2 lines · deleted file\n\n```diff\ndiff --git a/old.txt b/old.txt");
    expect(view.markdown).toContain("\\ No newline at end of file\n```");
    expect(view.markdown.match(/^```diff$/gm)).toHaveLength(3);
    expect(findFenceLanguages(view.markdown)).toEqual(["diff"]);
    const root = rendered(view.markdown);
    clean(root);
    expect(root.querySelector("h1")?.textContent).toBe("changes.patch");
    expect([...root.querySelectorAll("h2")].map(h => h.textContent)).toEqual(["src/app.ts", "new.md", "old.txt"]);
    expect(root.querySelectorAll("pre")).toHaveLength(3);
    expect(codeText(root.querySelector("pre")!)).toBe(GIT_DIFF.split("\n").slice(0, 9).join("\n"));
    expect(root.querySelector("pre:last-of-type")?.textContent).toContain("-bye\n-later\n\\ No newline at end of file");
  });

  it("supports renames, copies, binary files and GIT binary patches", () => {
    const patch = [
      "diff --git a/old/name.ts b/new/name.ts",
      "similarity index 88%",
      "rename from old/name.ts",
      "rename to new/name.ts",
      "index aaa..bbb 100644",
      "--- a/old/name.ts",
      "+++ b/new/name.ts",
      "@@ -1,2 +1,2 @@",
      "-old",
      "+new",
      " same",
      "diff --git a/copy.ts b/copied.ts",
      "similarity index 100%",
      "copy from copy.ts",
      "copy to copied.ts",
      "diff --git a/img.png b/img.png",
      "index 123..456 100644",
      "Binary files a/img.png and b/img.png differ",
      "diff --git a/data.bin b/data.bin",
      "new file mode 100644",
      "index 0000000..789",
      "GIT binary patch",
      "literal 3",
      "KcmZQz0003000000",
      "",
    ].join("\n");
    const view = toReadable(patch, "diff", { fileName: "mixed.diff" });
    expect(view.markdown).toContain("4 files · +1 −1 lines · 2 binary files");
    expect(view.markdown).toContain("## new\\/name\\.ts\n\n+1 −1 lines · renamed from old\\/name\\.ts");
    expect(view.markdown).toContain("## copied\\.ts\n\n+0 −0 lines · copied from copy\\.ts");
    expect(view.markdown).toContain("## img\\.png\n\n+0 −0 lines · binary");
    expect(view.markdown).toContain("## data\\.bin\n\n+0 −0 lines · new file · binary");
    expect(view.markdown).toContain("GIT binary patch\nliteral 3\nKcmZQz0003000000\n```");
    const renderedView = rendered(view.markdown);
    clean(renderedView);
    expect(renderedView.querySelectorAll("h2")).toHaveLength(4);
    expect(renderedView.querySelectorAll("pre")).toHaveLength(4);
  });

  it("decodes quoted Git path octal bytes as UTF-8", () => {
    const patch = [
      'diff --git "a/caf\\303\\251.txt" "b/caf\\303\\251.txt"',
      "similarity index 100%",
      'rename from "caf\\303\\251 old.txt"',
      'rename to "caf\\303\\251 new.txt"',
      "",
    ].join("\n");
    const view = toReadable(patch, "diff", { fileName: "quoted.diff" });
    expect(view.markdown).toContain("## café new\\.txt");
    expect(view.markdown).toContain("renamed from café old\\.txt");
    const plain = [
      '--- "a/caf\\303\\251.txt"',
      '+++ "b/caf\\303\\251.txt"',
      "@@ -1 +1 @@",
      "-x",
      "+y",
      "",
    ].join("\n");
    const plainView = toReadable(plain, "diff", { fileName: "quoted-plain.diff" });
    expect(plainView.markdown).toContain("## café\\.txt\n\n+1 −1 lines");
  });

  it("keeps a git path containing ' b/' whole when old and new paths are identical", () => {
    const patch = [
      "diff --git a/notes b/report.png b/notes b/report.png",
      "new file mode 100644",
      "index 0000000..1111111",
      "Binary files /dev/null and b/notes b/report.png differ",
      "",
    ].join("\n");
    const view = toReadable(patch, "diff", { fileName: "embedded.diff" });
    expect(view.markdown).toContain("1 file · +0 −0 lines · 1 binary file");
    expect(view.markdown).toContain("## notes b\\/report\\.png\n\n+0 −0 lines · new file · binary");
  });

  it("gives each standalone plain binary record its own recognised file section", () => {
    const patch = [
      "Binary files old/image.png and new/image.png differ",
      "Binary files /dev/null and b/added.png differ",
      "Binary files a/rock and roll.png and b/rock and roll.png differ",
      'Binary files "a/quote and name.png" and "b/quote and name.png" differ',
      "",
    ].join("\n");
    const view = toReadable(patch, "diff", { fileName: "plain-binary.diff" });
    expect(view.markdown).toContain("4 files · +0 −0 lines · 4 binary files");
    expect(view.markdown).toContain("## new\\/image\\.png\n\n+0 −0 lines · binary");
    expect(view.markdown).toContain("## added\\.png\n\n+0 −0 lines · new file · binary");
    expect(view.markdown).toContain("## rock and roll\\.png\n\n+0 −0 lines · binary");
    expect(view.markdown).toContain("## quote and name\\.png\n\n+0 −0 lines · binary");
    expect(view.markdown).not.toContain("Unrecognised content");
    expect(view.markdown.match(/^```diff$/gm)).toHaveLength(4);
    const gitPatch = [
      "diff --git a/rock and roll.png b/rock and roll.png",
      "index 111..222 100644",
      "Binary files a/rock and roll.png and b/rock and roll.png differ",
      "",
    ].join("\n");
    const gitView = toReadable(gitPatch, "diff", { fileName: "rock.patch" });
    expect(gitView.markdown).toContain("## rock and roll\\.png\n\n+0 −0 lines · binary");
  });

  it("keeps an interleaved plain hunk together when a removed line looks like a file header", () => {
    const patch = [
      "--- a/inter.txt",
      "+++ b/inter.txt",
      "@@ -1,2 +1 @@",
      "--- foo",
      "+++ bar",
      "--- baz",
      "",
    ].join("\n");
    const view = toReadable(patch, "diff", { fileName: "interleaved.diff" });
    expect(view.markdown).toContain("Diff · ");
    expect(view.markdown).toContain(" · 1 file · +1 −2 lines\n");
    expect(view.markdown).toContain("## inter\\.txt\n\n+1 −2 lines");
    expect(view.markdown).not.toContain("## foo");
    expect(view.markdown.match(/^```diff$/gm)).toHaveLength(1);
  });

  it("keeps repeated header-like pairs inside one valid plain hunk together", () => {
    const patch = [
      "--- a/f.txt",
      "+++ b/f.txt",
      "@@ -1,2 +1,2 @@",
      "--- foo",
      "+++ bar",
      "--- baz",
      "+++ qux",
      "",
    ].join("\n");
    const view = toReadable(patch, "diff", { fileName: "pairs.diff" });
    expect(view.markdown).toContain(" · 1 file · +2 −2 lines\n");
    expect(view.markdown).toContain("## f\\.txt\n\n+2 −2 lines");
    expect(view.markdown).not.toContain("## foo");
    expect(view.markdown).not.toContain("## baz");
    expect(view.markdown.match(/^```diff$/gm)).toHaveLength(1);
  });

  it("reads plain ---/+++ multi-file patches with CRLF, timestamps, multiple hunks and header-like hunk lines", () => {
    const patch = [
      "--- a/one.txt\t2026-01-01 00:00:00 +0000",
      "+++ b/one.txt\t2026-01-01 00:00:01 +0000",
      "@@ -1,2 +1,2 @@",
      " keep",
      "-old",
      "+new",
      "@@ -10,1 +10,3 @@",
      " c",
      "+d",
      "+e",
      "--- two.txt",
      "+++ two.txt",
      "@@ -1,2 +1,2 @@",
      "--- not a file header (removed line starting with --)",
      "+++ not a file header (added line starting with ++)",
      "\\ No newline at end of file",
      "",
    ].join("\r\n");
    const view = toReadable(patch, "diff", { fileName: "plain.diff" });
    expect(view.markdown).not.toContain("\r");
    expect(view.markdown).toContain(`Diff · ${sizeOf(patch)} · 2 files · +4 −2 lines\n`);
    expect(view.markdown).toContain("## one\\.txt\n\n+3 −1 lines\n");
    expect(view.markdown).toContain("## two\\.txt\n\n+1 −1 lines\n");
    expect(view.markdown).toContain("@@ -10,1 +10,3 @@");
    expect(view.markdown).toContain("--- not a file header (removed line starting with --)\n+++ not a file header (added line starting with ++)");
    expect(view.markdown.match(/^## /gm)).toHaveLength(2);
    const root = rendered(view.markdown);
    clean(root);
    expect([...root.querySelectorAll("h2")].map(h => h.textContent)).toEqual(["one.txt", "two.txt"]);
    // Plain new, deleted and binary sections, including a header-like content pair at the end of a hunk.
    const plain = [
      "--- /dev/null",
      "+++ b/created.txt",
      "@@ -0,0 +1 @@",
      "+hello",
      "--- a/gone.txt",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-bye",
      "--- a/img.png",
      "+++ b/img.png",
      "Binary files a/img.png and b/img.png differ",
      "",
    ].join("\n");
    const plainView = toReadable(plain, "diff", { fileName: "lifecycle.diff" });
    expect(plainView.markdown).toContain("3 files · +1 −1 lines · 1 binary file");
    expect(plainView.markdown).toContain("## created\\.txt\n\n+1 −0 lines · new file");
    expect(plainView.markdown).toContain("## gone\\.txt\n\n+0 −1 lines · deleted file");
    expect(plainView.markdown).toContain("## img\\.png\n\n+0 −0 lines · binary");
    const headerPairAtEnd = "--- f.txt\n+++ f.txt\n@@ -1,2 +1,2 @@\n keep\n--- removed option\n+++ added option\n";
    const pairView = toReadable(headerPairAtEnd, "diff", { fileName: "pair.diff" });
    expect(pairView.markdown).toContain("1 file · +1 −1 lines");
    expect(pairView.markdown).toContain("--- removed option\n+++ added option\n```");
  });

  it("handles a pure rename without hunks and a 100% rename from git", () => {
    const patch = [
      "diff --git a/old.txt b/new.txt",
      "similarity index 100%",
      "rename from old.txt",
      "rename to new.txt",
      "",
    ].join("\n");
    const view = toReadable(patch, "diff", { fileName: "rename.patch" });
    expect(view.markdown).toContain("1 file · +0 −0 lines\n");
    expect(view.markdown).toContain("## new\\.txt\n\n+0 −0 lines · renamed from old\\.txt");
    expect(view.markdown).toContain("```diff\ndiff --git a/old.txt b/new.txt\nsimilarity index 100%\nrename from old.txt\nrename to new.txt\n```");
  });

  it("shows malformed and truncated input without crashing, dropping lines or hanging", () => {
    const garbage = "not a diff at all\nstill just text\n";
    const garbageView = toReadable(garbage, "diff", { fileName: "bad.diff" });
    expect(garbageView.markdown).toContain("0 files · +0 −0 lines");
    expect(garbageView.markdown).toContain("## Unrecognised content");
    expect(garbageView.markdown).toContain("not a diff at all\nstill just text\n```");
    const truncated = [
      "diff --git a/x.js b/x.js",
      "--- a/x.js",
      "+++ b/x.js",
      "@@ -1,5 +1,5 @@",
      " line",
      "-old",
      "+new",
      "",
    ].join("\n");
    const cut = toReadable(truncated, "diff", { fileName: "cut.diff" });
    expect(cut.markdown).toContain("1 file · +1 −1 lines");
    expect(cut.markdown).toContain("+new\n```");
    const malformedHunk = "--- f.txt\n+++ f.txt\n@@ nonsense @@\n+x\n-y\n";
    const badHunk = toReadable(malformedHunk, "diff", { fileName: "weird.diff" });
    expect(badHunk.markdown).toContain("## f\\.txt");
    expect(badHunk.markdown).toContain("+1 −1 lines");
    // A hunk count that claims more lines than are present must not swallow the next file.
    const sloppy = [
      "--- a/first.txt",
      "+++ b/first.txt",
      "@@ -1,3 +1,3 @@",
      "-old",
      "+new",
      "--- a/second.txt",
      "+++ b/second.txt",
      "@@ -1 +1 @@",
      "-x",
      "+y",
      "",
    ].join("\n");
    const sloppyView = toReadable(sloppy, "diff", { fileName: "sloppy.diff" });
    expect(sloppyView.markdown).toContain("2 files · +2 −2 lines");
    expect(sloppyView.markdown).toContain("## first\\.txt");
    expect(sloppyView.markdown).toContain("## second\\.txt");
    const started = performance.now();
    const manyHeaders = "--- a\n".repeat(60_000);
    const hostile = toReadable(manyHeaders, "diff", { fileName: "hostile.diff", maxLines: 100 });
    expect(hostile.truncated).toBe(true);
    expect(hostile.markdown).toContain("1 file · +0 −0 lines");
    expect(hostile.markdown).toContain("Showing 100 of 60,000 lines.");
    expect(performance.now() - started).toBeLessThan(5_000);

    // Repeated bare `diff --git` headers, blank-separated or alternating with plain headers,
    // fold into one section instead of allocating one per line or per pair of lines.
    const gitStarted = performance.now();
    const manyGit = toReadable("diff --git x y\n".repeat(60_000), "diff", { fileName: "hostile.git", maxLines: 100 });
    expect(manyGit.truncated).toBe(true);
    expect(manyGit.markdown).toContain("1 file · +0 −0 lines");
    expect(manyGit.markdown).toContain("Showing 100 of 60,000 lines.");
    const blankGit = toReadable("diff --git x\n\n".repeat(30_000), "diff", { fileName: "blank.git", maxLines: 100 });
    expect(blankGit.markdown).toContain("1 file · +0 −0 lines");
    expect(blankGit.markdown).toContain("Showing 100 of 60,000 lines.");
    const alternating = toReadable("diff --git x\n--- a\n".repeat(30_000), "diff", { fileName: "mixed.headers", maxLines: 100 });
    expect(alternating.markdown).toContain("1 file · +0 −0 lines");
    expect(alternating.markdown).toContain("Showing 100 of 60,000 lines.");
    expect(performance.now() - gitStarted).toBeLessThan(5_000);

    // A folded run still hands a following real git section to its own parser.
    const mixed = toReadable([
      "diff --git a/one.ts b/one.ts",
      "diff --git a/two.ts b/two.ts",
      "--- a/two.ts",
      "+++ b/two.ts",
      "@@ -1 +1 @@",
      "-x",
      "+y",
      "",
    ].join("\n"), "diff", { fileName: "mixed.patch" });
    expect(mixed.markdown).toContain("2 files · +1 −1 lines");
    expect(mixed.markdown).toContain("## one\\.ts");
    expect(mixed.markdown).toContain("## two\\.ts\n\n+1 −1 lines");

    // Thousands of tiny complete hunks stay bounded: whole-file stats count every file, while
    // only the first 10,000 sections are kept for display and the view says so.
    const tiny = "--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n";
    const manyFiles = toReadable(tiny.repeat(10_050), "diff", { fileName: "many.diff", maxLines: 20 });
    expect(manyFiles.truncated).toBe(true);
    expect(manyFiles.markdown).toContain(`Diff · ${sizeOf(tiny.repeat(10_050))} · 10,050 files · +10050 −10050 lines`);
    expect(manyFiles.markdown).toContain("Showing 20 of 50,250 lines.");
    expect(manyFiles.markdown).toContain("Showing the first 10,000 of 10,050 files; the rest are counted, not shown.");
  });

  it("bounds shown patch lines across files while keeping whole-file stats", () => {
    const patch = [
      "diff --git a/a.ts b/a.ts",
      "--- a/a.ts",
      "+++ b/a.ts",
      "@@ -1 +1 @@",
      "-a",
      "+b",
      "diff --git a/b.ts b/b.ts",
      "--- a/b.ts",
      "+++ b/b.ts",
      "@@ -1 +1 @@",
      "-x",
      "+y",
      "",
    ].join("\n");
    const view = toReadable(patch, "diff", { fileName: "two.diff", maxLines: 7 });
    expect(view.truncated).toBe(true);
    expect(view.markdown).toContain(`Diff · ${sizeOf(patch)} · 2 files · +2 −2 lines`);
    expect(view.markdown).toContain("## a\\.ts\n\n+1 −1 lines");
    // The first section is complete (6 lines); the second has only its first line, and its fence closes.
    expect(view.markdown).toContain("## b\\.ts\n\n+1 −1 lines\n\n```diff\ndiff --git a/b.ts b/b.ts\n```");
    expect(view.markdown).toContain("Showing 7 of 12 lines.");
    expect(view.markdown).not.toContain("--- a/b.ts");
    const none = toReadable(patch, "diff", { fileName: "two.diff", maxLines: 0 });
    expect(none.truncated).toBe(true);
    expect(none.markdown).toContain(`Diff · ${sizeOf(patch)} · 2 files · +2 −2 lines`);
    expect(none.markdown).toContain("Showing 0 of 12 lines.");
    expect(none.markdown).not.toContain("```diff");
    const all = toReadable(patch, "diff", { fileName: "two.diff" });
    expect(all.truncated).toBe(false);
    expect(all.markdown).not.toContain("Showing");
    const empty = toReadable("", "diff", { fileName: "empty.patch" });
    expect(empty.truncated).toBe(false);
    expect(empty.markdown).toBe("# empty\\.patch\nDiff · 0 B · 0 files · +0 −0 lines\n");
  });

  it("never lets a diff path or hunk content escape into Markdown or HTML, and picks a safe fence", () => {
    const patch = [
      "diff --git a/x b/x",
      "--- a/x",
      "+++ b/<img src=x onerror=alert(1)>|**bold**|`tick`.ts",
      "@@ -1,2 +1,2 @@",
      "-</code></pre><script>alert(1)</script>",
      "+``` closing fence attempt",
      "\\ No newline at end of file",
      "",
    ].join("\n");
    const view = toReadable(patch, "diff", { fileName: "<script>alert(1)</script>.patch" });
    expect(view.markdown).toContain("````diff\n");
    expect(view.markdown).toContain("+``` closing fence attempt");
    const root = rendered(view.markdown);
    clean(root);
    expect(root.querySelector("h1")?.textContent).toBe("<script>alert(1)</script>.patch");
    expect(root.querySelector("h2")?.textContent).toBe("<img src=x onerror=alert(1)>|**bold**|`tick`.ts");
    expect(root.querySelectorAll("h2")).toHaveLength(1);
    expect(root.querySelectorAll("pre")).toHaveLength(1);
    expect(codeText(root.querySelector("pre")!)).toContain("+``` closing fence attempt");
    expect(codeText(root.querySelector("pre")!)).toContain("</code></pre><script>alert(1)</script>");
  });

  describe("commits (git format-patch, git show, git log -p)", () => {
    const patchFile = (path: string, was: string, now: string): string[] =>
      [`diff --git a/${path} b/${path}`, "index 1..2 100644", `--- a/${path}`, `+++ b/${path}`, "@@ -1 +1 @@", `-${was}`, `+${now}`];
    const mail = (id: string, subject: string[], body: string[], path: string): string[] => [
      `From ${id.repeat(40)} Mon Sep 17 00:00:00 2001`, "From: Ada <ada@example.org>", "Date: Thu, 24 Dec 2026 10:00:00 +0100", ...subject,
      "MIME-Version: 1.0", "Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: 8bit", "", ...body, "---",
      ` ${path} | 2 +-`, " 1 file changed, 1 insertion(+), 1 deletion(-)", "", ...patchFile(path, "b", "c"), "-- ", "2.43.0", "",
    ];
    const show = (lines: string[], fileName: string): { view: ReturnType<typeof toReadable>; root: HTMLElement; outline: string[] } => {
      const view = toReadable(lines.join("\n"), "diff", { fileName });
      const root = rendered(view.markdown);
      return { view, root, outline: [...root.querySelectorAll("h1, h2, h3")].map(node => `${node.tagName} ${node.textContent}`) };
    };
    /** What stands between a heading and the next one. */
    const under = (root: HTMLElement, heading: string): string => {
      let text = "";
      const at = [...root.querySelectorAll("h2, h3")].find(node => node.textContent === heading);
      for (let node = at?.nextElementSibling; node && !/^H[1-3]$/.test(node.tagName); node = node.nextElementSibling) text += `${node.textContent}\n`;
      return text;
    };

    it("shows each patch of a series under its own subject, author and message", () => {
      const { view, root, outline } = show([
        ...mail("a", ["Subject: [PATCH 1/2] First <b>*step*</b> with a subject that is folded over", " two lines"], ["Why it is needed.", "", "- one", "- two <script>alert(1)</script>", "", "Signed-off-by: Ada <ada@example.org>"], "one.ts"),
        ...mail("b", ["Subject: [PATCH 2/2] Second"], ["Because."], "two.ts"),
      ], "series.patch");
      expect(outline).toEqual(["H1 series.patch", "H2 [PATCH 1/2] First <b>*step*</b> with a subject that is folded over two lines", "H3 one.ts",
        "H2 [PATCH 2/2] Second", "H3 two.ts"]);
      expect(view.markdown).toContain("2 commits · 2 files · +2 −2 lines");
      const first = under(root, outline[1]!.slice(3));
      expect(first).toContain("Ada <ada@example.org> · Thu, 24 Dec 2026 10:00:00 +0100 · aaaaaaaaaaaa\n");
      expect(first).toContain("Why it is needed.\n");
      expect(first).toContain("- two <script>alert(1)</script>");
      expect(first).toContain("one.ts | 2 +-");
      expect(first).not.toContain("MIME-Version");
      expect(under(root, "one.ts")).not.toContain("Second"); // it stood in the previous file's patch
      expect(under(root, "one.ts")).not.toContain("From bbbb");
      expect(under(root, "[PATCH 2/2] Second")).toContain("Because.");
      expect(root.textContent).not.toContain("Unrecognised content");
      expect(root.querySelectorAll("b, em, ul")).toHaveLength(0);
      clean(root);
    });

    it("decodes subjects and names that git encodes for mail", () => {
      const { root, outline } = show([
        `From ${"c".repeat(40)} Mon Sep 17 00:00:00 2001`, "From: =?UTF-8?q?Ren=C3=A9e?= <r@example.org>", "Date: Thu, 24 Dec 2026 10:00:00 +0100",
        "Subject: [PATCH] =?x-nope?q?=FF?= and =?UTF-8?q?un_caff=C3=A8=20=E2=80=94=20pi=C3=B9?=", " =?UTF-8?B?IGZvcnRl?=", "", "---", "", ...patchFile("a.txt", "x", "y"),
      ], "0001.patch");
      expect(outline[1]).toBe("H2 [PATCH] =?x-nope?q?=FF?= and un caffè — più forte");
      expect(under(root, outline[1]!.slice(3))).toContain("Renée <r@example.org>");
    });

    it("reads headers without a space after the colon, and folded ones with their own name", () => {
      const { root, outline } = show([
        `From ${"c".repeat(40)} Mon Sep 17 00:00:00 2001`, "Message-ID:", " <20261224.1@example.org>", "From:Ada <ada@example.org>", "Date:", "\tThu, 24 Dec 2026 10:00:00 +0100",
        "Subject:Fix the leak", "Message-Id:", " <2@example.org>", "", "Why.", "---", "", ...patchFile("a.txt", "x", "y"),
      ], "0001.patch");
      expect(outline).toEqual(["H1 0001.patch", "H2 Fix the leak", "H3 a.txt"]);
      expect(under(root, "Fix the leak")).toBe("Ada <ada@example.org> · Thu, 24 Dec 2026 10:00:00 +0100 · cccccccccccc\nWhy.\n");
    });

    it("keeps a commit that a mail quotes in the mail's message", () => {
      const quoted = ["This reverts:", "", "commit 1234567890ab", "Author: Bob <bob@example.org>", "Date: yesterday", "", "    Old change", "", "It broke the build."];
      const { root, view, outline } = show([...mail("a", ["Subject: Revert it"], quoted, "one.ts"), ...mail("b", ["Subject: Next"], ["x"], "two.ts")], "series.patch");
      expect(outline).toEqual(["H1 series.patch", "H2 Revert it", "H3 one.ts", "H2 Next", "H3 two.ts"]);
      expect(view.markdown).toContain("2 commits · 2 files");
      for (const line of quoted.filter(Boolean)) expect(under(root, "Revert it")).toContain(line.trim());
    });

    const commit = (id: string, header: string[], message: string[], rest: string[]): string[] =>
      [`commit ${id.repeat(40)}${id === "d" ? " (HEAD -> main, tag: v1)" : ""}`, ...header, "Author: Ada <ada@example.org>", "Date:   Thu Dec 24 10:00:00 2026 +0100", "",
        ...message.map(line => line && `    ${line}`), "", ...rest];

    it("shows git log -p and git show commit by commit, also those without a hunk or a file", () => {
      const { view, root, outline } = show([
        ...commit("d", [], ["Rename the page", "", "Its old name was", "  not clear."], ["diff --git a/old.md b/new.md", "similarity index 100%", "rename from old.md", "rename to new.md", ""]),
        ...commit("e", ["Merge: 111 222"], ["Merge branch 'topic'"], []),
        ...commit("f", [], ["Last"], [...patchFile("x.ts", "commit x", "From y")]),
      ], "log.diff");
      expect(outline).toEqual(["H1 log.diff", "H2 Rename the page", "H3 new.md", "H2 Merge branch 'topic'", "H2 Last", "H3 x.ts"]);
      expect(view.markdown).toContain("3 commits · 2 files · +1 −1 lines");
      expect(under(root, "Rename the page")).toMatch(/^Ada <ada@example\.org> · Thu Dec 24 10:00:00 2026 \+0100 · dddddddddddd \(HEAD -> main, tag: v1\)\nIts old name was/);
      expect(under(root, "Rename the page")).toContain("  not clear."); // its own indent stays
      expect(under(root, "Merge branch 'topic'")).toContain("Merge: 111 222");
      expect(under(root, "new.md")).not.toContain("Merge");
      expect(under(root, "x.ts")).toContain("-commit x\n+From y");
    });

    it("reads a message only where a commit starts", () => {
      const plain = [...patchFile("a.md", "b", "c"), "commit to it", "", "From here on", "From x Mon Sep 17 00:00:00 2001", "nothing", "commit abcdef1", "no author"];
      const { view, outline } = show(plain, "plain.diff");
      expect(outline).toEqual(["H1 plain.diff", "H2 a.md"]);
      expect(view.markdown).toContain("Diff · ");
      expect(view.markdown).not.toContain("commits");
      expect(view.markdown).toContain("commit abcdef1\nno author\n```");
    });

    it("counts a message in the line budget, and stays linear", () => {
      const series = [...mail("a", ["Subject: Long"], Array.from({ length: 50 }, (_, i) => `line ${i}`), "a.ts"), ...mail("b", ["Subject: Never shown"], ["x"], "b.ts")];
      const cut = toReadable(series.join("\n"), "diff", { fileName: "cut.patch", maxLines: 20 });
      expect(cut.truncated).toBe(true);
      expect(cut.markdown).toContain("line 11");
      expect(cut.markdown).not.toContain("line 12");
      expect(cut.markdown).not.toContain("Never shown");
      expect(cut.markdown).toMatch(/Showing 20 of \d+ lines\./);
      const started = performance.now();
      const starts = toReadable("commit abcdef1\nAuthor: a\n\n".repeat(60_000), "diff", { fileName: "many.diff" });
      expect(starts.markdown).toContain("60,000 commits");
      expect(starts.truncated).toBe(true);
      toReadable("commit abcdef1\n".repeat(100_000), "diff", { fileName: "bare.diff" });
      toReadable(`From x Mon Sep 17 00:00:00 2001\nSubject: a\n${" b\n".repeat(100_000)}`, "diff", { fileName: "fold.diff" });
      toReadable(`From x Mon Sep 17 00:00:00 2001\nSubject: a\n\nx${" ".repeat(200_000)}y\n---\nz${" ".repeat(200_000)}y`, "diff", { fileName: "spaces.diff" });
      toReadable(`From x Mon Sep 17 00:00:00 2001\nSubject: ${"=?UTF-8?q?".repeat(100_000)}`, "diff", { fileName: "words.diff" });
      expect(performance.now() - started).toBeLessThan(5_000);
    });
  });
});
