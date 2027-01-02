import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS } from "../src/app/settings";
import { renderReaderDocument } from "../src/desktop/render";
import { labelLanguage } from "../src/render/codeLabels";
import { ensureLang, findFenceLanguages, getHighlighter } from "../src/render/highlight";
import { createMarkdown, installMarkdownHighlighter, parsedFenceLanguages, renderMarkdown, renderMarkdownTokens } from "../src/render/markdown";

const fence = (label: string, code: string): string => `\`\`\`${label}\n${code}\n\`\`\`\n`;

/** How many colours a block gets on the pages, and what the app reports. */
async function pages(label: string, code: string): Promise<{ colours: number; text: string; warnings: string[] }> {
  const hl = await getHighlighter();
  const md = createMarkdown(null, DEFAULT_SETTINGS);
  const env = {};
  const tokens = md.parse(fence(label, code), env);
  for (const language of parsedFenceLanguages(md, tokens)) await ensureLang(hl, language);
  installMarkdownHighlighter(md, hl, DEFAULT_SETTINGS);
  const { html, warnings } = renderMarkdownTokens(md, tokens, env);
  const root = document.createElement("div");
  root.innerHTML = html;
  const colours = new Set([...root.querySelectorAll<HTMLElement>("pre span[style]")].map(span => span.getAttribute("style")));
  return { colours: colours.size, text: root.querySelector("pre")!.textContent!.trim(), warnings: warnings.map(warning => warning.message) };
}

describe("the name above a code block", () => {
  const title = (label: string, markdown = createMarkdown(null, DEFAULT_SETTINGS)): string | null => {
    const root = document.createElement("div");
    root.innerHTML = renderMarkdown(markdown, `\`\`\`${label}\nx\n\`\`\`\n`).html;
    return root.querySelector("pre")!.getAttribute("data-title");
  };

  it.each([
    ['js title="src/a b.js"', "src/a b.js"], ["js title='a.js' {1,3}", "a.js"], ["js title=a.js", "a.js"], ["js {1} title=\"a.js\" showLineNumbers", "a.js"],
    ['js {title="a.js"}', "a.js"], ['{.python filename="run.py"}', "run.py"], ['{.python .numberLines title="T"}', "T"], ["markdown file=plan.md", "plan.md"],
    ["js [config.js]", "config.js"], ["ts {2} [config.ts]", "config.ts"], ["ts:src/app.ts", "src/app.ts"], ['js title="<b> & \\"c"', "<b> &"],
    ["js", null], ["js {1}", null], ['js title=""', null], ["js subtitle=\"a\"", null], ["app.ts", null], ["c:\\a\\b.py", null], ["js [a] [b", "a"], ["http://a.b", null], ["python:3.11", null], ["ts:app.ts", "app.ts"], ["ts:src/app.ts:10-20", "src/app.ts:10-20"], ["mermaid title=\"a\"", null],
  ])("%s shows %j", (label, expected) => expect(title(label)).toBe(expected));

  it("is no tooltip as well, and stays out of a data file's view", () => {
    const root = document.createElement("div");
    root.innerHTML = renderMarkdown(createMarkdown(null, DEFAULT_SETTINGS), '```js {title="a.js"}\nx\n```').html;
    expect(root.querySelector("[title]")).toBeNull();
    expect(title('js title="a.js"', createMarkdown(null, DEFAULT_SETTINGS).set({ typographer: false }))).toBeNull();
  });

  it("is there with colours, in the pages and in the reader", async () => {
    const text = '```js title="a.js"\nlet a = 1\n```\n';
    const { document: shown } = await renderReaderDocument(text, DEFAULT_SETTINGS);
    expect(shown.querySelector("pre.shiki")?.getAttribute("data-title")).toBe("a.js");
    expect(shown.querySelector("pre")!.textContent!.trim()).toBe("let a = 1");
  });
});

describe("the label of a code block", () => {
  it.each([
    ["ts:src/app.ts", "ts"], ["python:main.py", "python"], ["main.py", "py"], ["src/render/a.test.tsx", "tsx"], ["app.js:10-20", "js"],
    ["diff-js", "diff"], [".env", "dotenv"], [".env.local", "dotenv"], ["c:\\src\\main.py", "py"], ["r:/a/b.ts", "ts"], ["typescript:/src/a.ts", "typescript"], ["file:src/app.ts", "ts"], ["example:notes", "text"],
    ["nginx.conf", "nginx"], ["conf", "text"], ["app.conf", "text"], ["data.csv", "text"], ["src/a.ts:12:14", "ts"], ["a.pl", "pl"], ["cmakelists.txt", "cmake"], [".ts", ".ts"], ["docker/dockerfile", "dockerfile"], ["c++:main.cpp", "c++"], ["mermaid:flow.mmd", "mermaid"],
    ["output", "text"], ["no-highlight", "text"], ["text:notes", "text"], ["output:result", "text"], ["readme.txt", "txt"],
    ["ts", "ts"], ["", ""], ["brainfuck", "brainfuck"], ["std::vector", "std::vector"], ["a.unknown", "a.unknown"], ["constructor", "constructor"], ["__proto__:x", "__proto__:x"],
  ])("%j is %j", (label, language) => expect(labelLanguage(label)).toBe(language));

  it("is read in linear time, however long", () => {
    const long = "a".repeat(200_000);
    const started = performance.now();
    for (const label of [`${long}/foo.ts`, `${long}\\foo.ts`, `${"a/".repeat(100_000)}foo.ts`, `x${":1".repeat(100_000)}/`, `x${".a".repeat(100_000)}!`, `.env${".a".repeat(100_000)}!`, `${long}:`]) labelLanguage(label);
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it.each([
    ["ts:src/app.ts", "const a: number = 1; // one"],
    ["main.py", "def f(x):\n    return 'x'"],
    ["diff-js", "- a\n+ b"],
    ["lua", "local x = 'a' -- note"],
    ["scss", "$a: 1px;\n.b { &:hover { color: red; } }"],
    ["less", "@a: 1px;\n.b { width: @a; }"],
    ["dart", "void main() { print('a'); }"],
    ["bat", "@echo off\nset A=1"],
    ["cmd", "REM note\nset A=1"],
    ["objc", "@interface A : NSObject\n@end"],
    ["perl", "my $a = 'b'; # note"],
    ["protobuf", "message A { string b = 1; }"],
    ["http", "GET /a HTTP/1.1\nHost: b.c"],
    [".env", "KEY=value # note"],
    ["cmake", "project(A)\n# note"],
    ["gradle", "def a = 'b' // note"],
    ["elixir", "defmodule A do\n  :ok\nend"],
    ["hs", "main = putStrLn \"a\" -- note"],
    ["clj", "(defn a [b] \"c\")"],
    ["zig", "const a: u8 = 1; // note"],
    ["matlab", "a = 'b'; % note"],
    ["julia", "function f(x)\n  \"a\"\nend"],
    ["sol", "contract A { uint b = 1; }"],
    ["prisma", "model A { id Int @id }"],
    ["fish", "set -x A 'b' # note"],
    ["json5", "{ a: 'b' } // note"],
    ["jinja", "{% if a %}{{ b }}{% endif %}"],
    ["vim", "let a = 'b' \" note"],
    ["regex", "^[a-z]+(\\d)$"],
    ["nix", "{ a = \"b\"; } # note"],
    ["asm", "mov eax, 1 ; note"],
    ["f#", "let a = \"b\" // note"],
    ["erlang", "a() -> ok. % note"],
    ["log", "2026-12-29 10:00:00 ERROR a"],
  ])("a %s block has colours, all its text and no warning", async (label, code) => {
    const shown = await pages(label, code);
    expect(shown.warnings).toEqual([]);
    expect(shown.text).toBe(code);
    expect(shown.colours).toBeGreaterThan(1);
  });

  it.each(["output", "none", "tree", "csv", "pseudocode"])("a %s block is plain, without a warning", async label => {
    expect(await pages(label, "a <b> & c")).toEqual({ colours: expect.any(Number), text: "a <b> & c", warnings: [] });
  });

  it("still names a language it does not have", async () => {
    expect((await pages("brainfuck", "+++")).warnings).toEqual(['Code language "brainfuck" is not bundled; rendered as plain text.']);
  });

  it("colours them in the reader too", async () => {
    const { document: shown, warnings } = await renderReaderDocument(fence("ts:src/app.ts", "const a = 1;") + fence("lua", "local a = 1") + fence("output", "a"), DEFAULT_SETTINGS);
    expect(warnings).toEqual([]);
    const blocks = [...shown.querySelectorAll("pre")];
    expect(blocks.map(block => block.textContent!.trim())).toEqual(["const a = 1;", "local a = 1", "a"]);
    expect(blocks.slice(0, 2).map(block => block.querySelectorAll("span[style]").length > 1)).toEqual([true, true]);
  });

  it("reads Pandoc's list, which begins with the language", async () => {
    expect((await pages("{.python .numberLines}", "def f(): return 1")).colours).toBeGreaterThan(2);
    expect((await pages('{.haskell filename="a.hs"}', "let a = 1")).warnings).toEqual([]);
    expect(findFenceLanguages("```{.haskell .wide}\n```\n```{.lua}\n```")).toEqual(["haskell", "lua"]);
  });

  it("takes time in step with the length of what follows it", () => {
    for (const label of [`{.a${" ".repeat(100_000)}x`, `js ${"title=".repeat(20_000)}`, `js ${"[a".repeat(50_000)}`, `ts:${"a/".repeat(50_000)}!`, `ts:${"a.".repeat(50_000)}!`]) {
      const started = performance.now();
      createMarkdown(null, DEFAULT_SETTINGS).render(fence(label, "x"));
      expect(performance.now() - started, label.slice(0, 12)).toBeLessThan(1_000);
    }
  });

  it("takes time in step with the length of a label", () => {
    for (const piece of ["a", "a.", "a:", "/", ".a", "1-"]) {
      const started = performance.now();
      labelLanguage(piece.repeat(50_000) + "!");
      expect(performance.now() - started, piece).toBeLessThan(500);
    }
  });
});
