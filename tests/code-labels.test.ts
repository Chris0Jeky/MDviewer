import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS } from "../src/app/settings";
import { renderReaderDocument } from "../src/desktop/render";
import { labelLanguage } from "../src/render/codeLabels";
import { ensureLang, getHighlighter } from "../src/render/highlight";
import { createMarkdown, installMarkdownHighlighter, parsedFenceLanguages, renderMarkdownTokens } from "../src/render/markdown";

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

  it("takes time in step with the length of a label", () => {
    for (const piece of ["a", "a.", "a:", "/", ".a", "1-"]) {
      const started = performance.now();
      labelLanguage(piece.repeat(50_000) + "!");
      expect(performance.now() - started, piece).toBeLessThan(500);
    }
  });
});
