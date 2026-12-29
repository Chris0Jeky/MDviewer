// @vitest-environment node
import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS } from "../src/app/settings";
import { CODE_THEME_PAIRS, MAX_COLOURED_LINE, ensureLang, getHighlighter } from "../src/render/highlight";
import { createMarkdown, installMarkdownHighlighter } from "../src/render/markdown";
import { HIGHLIGHT_MAX_LINE } from "../src/ui/Editor";

/** A block as the pages and the reader show it, and how long the colours took. */
async function coloured(language: string, code: string): Promise<{ html: string; ms: number }> {
  const hl = await getHighlighter();
  await ensureLang(hl, language);
  const md = createMarkdown(null, DEFAULT_SETTINGS);
  installMarkdownHighlighter(md, hl, DEFAULT_SETTINGS);
  md.render(`\`\`\`${language}\na\n\`\`\``); // the grammar is compiled once
  const started = performance.now();
  const html = md.render(`\`\`\`${language}\n${code}\n\`\`\``);
  return { html, ms: performance.now() - started };
}
const text = (html: string): string => html.replace(/<[^>]+>/g, "").replace(/&#x3C;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&#x26;|&amp;/g, "&").trim();

// Of mixed bytes: only then has it the lower-case words that the shell's grammar searches so long.
const base64 = Buffer.from(Array.from({ length: 30_000 }, (_, i) => (i * i * 31 + i * 7_919) % 251)).toString("base64");
const minified = Array.from({ length: 6_000 }, (_, i) => `function a${i}(b,c){return b?(c=>c+${i})(c):[b,c].map(d=>d<e.f)}`).join(";");

describe("long lines of code", () => {
  it.each([
    ["bash", `echo "${base64}" | base64 -d`],
    ["bash", `curl -d '${base64}' example.com`],
    ["js", minified],
    ["css", ".a{color:red;margin:0 auto}.b>.c:hover{top:1px}".repeat(6_000)],
    ["cpp", "{[<".repeat(1_000)],
  ])("a %s block with one keeps all its text and does not hold the page", async (language, code) => {
    const { html, ms } = await coloured(language, code);
    expect(text(html)).toBe(code);
    expect(ms).toBeLessThan(1_500);
  });

  it("colours the lines around one", async () => {
    const { html } = await coloured("js", `const a = 1; // one\nconst b = "${"x".repeat(MAX_COLOURED_LINE)}";\nconst c = 2; // two`);
    const lines = html.trimEnd().split("\n");
    expect(lines).toHaveLength(3);
    expect(lines.map(line => (line.match(/style="/g) ?? []).length > 1)).toEqual([true, false, true]);
  });

  it("colours lines of ordinary length", async () => {
    const { html } = await coloured("ts", `const names = [${Array.from({ length: 60 }, (_, i) => `"name ${i}"`).join(", ")}];`);
    expect((html.match(/<span style/g) ?? []).length).toBeGreaterThan(60);
  });

  it("the editor does not wait for one either, and still colours a long paragraph", async () => {
    const hl = await getHighlighter();
    for (const language of ["bash", "js"]) await ensureLang(hl, language);
    const tokens = (source: string): number => hl.codeToTokens(source, { lang: "markdown", themes: { light: CODE_THEME_PAIRS.github.light, dark: CODE_THEME_PAIRS.github.dark }, tokenizeMaxLineLength: HIGHLIGHT_MAX_LINE }).tokens.flat().length;
    tokens("a");
    const started = performance.now();
    tokens(`Text.\n\n\`\`\`bash\necho "${base64}"\n\`\`\`\n\n\`\`\`js\n${minified.slice(0, 60_000)}\n\`\`\``);
    expect(performance.now() - started).toBeLessThan(1_500);
    expect(tokens("A paragraph on one line, with **bold** words and `code` in it. ".repeat(40))).toBeGreaterThan(80);
  });
});
