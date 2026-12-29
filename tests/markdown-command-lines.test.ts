// @vitest-environment node
import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS } from "../src/app/settings";
import { createMarkdown } from "../src/render/markdown";
import { indentLines, markdownCommand } from "../src/ui/MarkdownCommands";
import type { MarkdownCommand, MarkdownEdit } from "../src/ui/MarkdownCommands";

// Whole-line commands are judged by what the app renders, not by where the markers sit.
const md = createMarkdown(null, DEFAULT_SETTINGS);
const html = (source: string): string => md.render(source).replace(/\n/g, "");
const count = (source: string, part: string): number => html(source).split(part).length - 1;

function patch(source: string, change: MarkdownEdit | null): string {
  if (!change) throw new Error("The command was refused");
  return source.slice(0, change.start) + change.text + source.slice(change.end);
}

function run(source: string, command: MarkdownCommand, start = 0, end = source.length): string {
  return patch(source, markdownCommand(source, { start, end, direction: "forward" }, command));
}

/** The items' text by nesting depth, so a list that broke apart or flattened shows. */
function outline(source: string): string[] {
  const items: string[] = [];
  let depth = 0;
  for (const [, tag, text] of html(source).matchAll(/<(\/?(?:ul|ol))[^>]*>|<li[^>]*>(?:<p>)?([^<]*)/g)) {
    if (tag) depth += tag.startsWith("/") ? -1 : 1;
    else items.push(`${depth}:${text}`);
  }
  return items;
}

describe("emphasis on whole lines", () => {
  it.each([
    ["a bulleted list", "- one\n- two", "- **one**\n- **two**", 2],
    ["one bullet", "- one", "- **one**", 1],
    ["a numbered list", "1. one\n12) two", "1. **one**\n12) **two**", 2],
    ["task boxes", "- [ ] one\n- [x] two", "- [ ] **one**\n- [x] **two**", 2],
    ["a heading", "# Title", "# **Title**", 1],
    ["a closed heading", "## Title ##", "## **Title** ##", 1],
    ["a quote", "> one\n>two", "> **one**\n>**two**", 2],
    ["nested prefixes", "> - one\n>   1. # two", "> - **one**\n>   1. # **two**", 2],
    ["a footnote", "See[^1].\n\n[^1]: Note", "**See[^1].**\n\n[^1]: **Note**", 2],
    ["a GitHub alert", "> [!NOTE]\n> text", "> [!NOTE]\n> **text**", 1],
    ["an Obsidian box that is folded", "> [!note]- Title\n> text", "> [!note]- **Title**\n> **text**", 2],
    ["an MkDocs box", "??? note \"Title\"\n\ntext", "??? note \"Title\"\n\n**text**", 1],
    ["an alert with its text on one line", "> [!TIP] text", "> [!TIP] **text**", 1],
    ["a heading with an id", "# Title {#top}", "# **Title** {#top}", 1],
    ["a rule between paragraphs", "one\n\n---\n\ntwo", "**one**\n\n---\n\n**two**", 2],
    ["an underlined heading", "Title\n=====", "**Title**\n=====", 1],
    ["a table", "| a | b |\n|---|:-:|\n| 1 |  |", "| **a** | **b** |\n|---|:-:|\n| **1** |  |", 3],
    ["one table row", "| a\\|b | c |\n|---|---|", "| **a\\|b** | **c** |\n|---|---|", 2, 0, 12],
    ["a table without outer pipes", "a | b\n---|---\n1 | 2", "**a** | **b**\n---|---\n**1** | **2**", 4],
  ] as const)("bolds the text of %s and keeps its structure", (_name, source, expected, strong, start?: number, end?: number) => {
    const bold = run(source, "bold", start, end);
    expect(bold).toBe(expected);
    expect(count(bold, "<strong>")).toBe(strong);
    expect(html(bold).replace(/<\/?strong>/g, "")).toBe(html(source));
    expect(run(bold, "bold", start, end === undefined ? undefined : bold.indexOf("\n"))).toBe(source);
  });

  it("uses the same places for italic", () => {
    expect(run("- [ ] one\n- [ ] two", "italic")).toBe("- [ ] *one*\n- [ ] *two*");
  });

  it("starts after the prefix when the selection begins inside it, and leaves a bare prefix alone", () => {
    expect(run("- [ ] one", "bold", 3, 9)).toBe("- [ ] **one**");
    expect(run("- one", "bold", 0, 2)).toBe("- one");
  });

  it("bolds a selection inside one table cell, and a pipe that belongs to no table, as plain text", () => {
    expect(run("| a word |\n|---|", "bold", 4, 8)).toBe("| a **word** |\n|---|");
    expect(run("a | b", "bold")).toBe("**a | b**");
  });

  it.each([
    ["a heading", "# A | B", "# **A | B**"],
    ["a list", "- A | B\n- C", "- **A | B**\n- **C**"],
    ["a list from 2", "2. A | B", "2. **A | B**"],
    ["a quote", "> A | B", "> **A | B**"],
    ["text after a rule", "***\nA | B", "***\n**A | B**", 4],
    ["text after a fence", "```\nx | y\n```\nA | B", "```\nx | y\n```\n**A | B**", 14],
    ["text after a sum", "$$\nx\n$$\nA | B", "$$\nx\n$$\n**A | B**", 8],
    ["text in a callout", "::: tip\nA | B\n:::", "::: tip\n**A | B**\n:::", 8, 13],
  ])("a table ends at %s right below it", (_name, below, bolded, from = 0, to = below.length) => {
    for (const table of ["| x | y |\n|---|---|\n| 1 | 2 |\n", "| x | y |\n|---|---|\n"]) {
      const bold = run(table + below, "bold", table.length + from, table.length + to);
      expect(bold).toBe(table + bolded);
      expect(html(bold).replace(/<\/?strong>/g, "").replace(/ id="[^"]*"| href="[^"]*"/g, "")).toBe(html(table + below).replace(/ id="[^"]*"| href="[^"]*"/g, ""));
      expect(run(bold, "bold", table.length + from, bold.length - below.length + to)).toBe(table + below);
    }
  });

  it("a table goes on at a row that only looks like the start of a block", () => {
    const table = "x | y\n---|---\n";
    for (const row of ["#a | b", "-- | b", "*a* c | b", "1.5 | b"]) {
      expect(run(table + row, "bold", table.length + row.length - 1), row).toBe(`${table}${row.slice(0, -1)}**b**`);
    }
    const quoted = "> x | y\n> ---|---\n> a | b\n";
    expect(run(`${quoted}> c | d`, "bold", quoted.length)).toBe(`${quoted}> **c** | **d**`);
    expect(run(`${quoted}> > c | d`, "bold", quoted.length)).toBe(`${quoted}> > **c | d**`);
  });

  it("takes the wrapped list that older versions made apart again", () => {
    expect(run("**- one**\n**- two**", "bold")).toBe("- one\n- two");
  });

  it.each(["```js\ncode\n```", "$$\nx\n$$", "\\[\nx = 1\n\\]"])("refuses a selection that holds the fence of %j instead of breaking the block", source => {
    expect(markdownCommand(source, { start: 0, end: source.length, direction: "none" }, "bold")).toBeNull();
  });

  it("stays quick on a long selection", () => {
    for (const source of ["| a | b |\n".repeat(20_000), " ".repeat(200_000) + "a", "- ".repeat(100_000), "# a" + " #".repeat(100_000)]) {
      const started = performance.now();
      markdownCommand(source, { start: 0, end: source.length, direction: "none" }, "bold");
      expect(performance.now() - started).toBeLessThan(2_000);
    }
  });
});

describe("numbers on nested lists", () => {
  it("counts each level on its own and keeps the nesting", () => {
    const numbered = run("- a\n  - b\n  - c\n- d\n  - e", "ordered-list");
    expect(numbered).toBe("1. a\n   1. b\n   2. c\n2. d\n   1. e");
    expect(outline(numbered)).toEqual(["1:a", "2:b", "2:c", "1:d", "2:e"]);
    expect(run(numbered, "unordered-list")).toBe("- a\n  - b\n  - c\n- d\n  - e");
  });

  it("does not count nested bullets into the outer list", () => {
    expect(run("1. a\n   - b\n   - c\n2. d", "ordered-list")).toBe("1. a\n   1. b\n   2. c\n2. d");
  });

  it("keeps a third level and the item after a two-digit number", () => {
    const source = Array.from({ length: 10 }, (_, index) => `- i${index}`).join("\n") + "\n  - x\n    - y";
    const numbered = run(source, "ordered-list");
    expect(numbered.endsWith("10. i9\n    1. x\n       1. y")).toBe(true);
    expect(outline(numbered).slice(-3)).toEqual(["1:i9", "2:x", "3:y"]);
  });

  it("keeps tab-indented levels as they are", () => {
    const numbered = run("- a\n\t- b\n\t\t- c", "ordered-list");
    expect(numbered).toBe("1. a\n\t1. b\n\t\t1. c");
    expect(outline(numbered)).toEqual(["1:a", "2:b", "3:c"]);
  });

  it("moves an item's own text and code with it instead of numbering them", () => {
    const source = "- a\n\n  more\n\n  ```\n    code\n  ```\n- b";
    const numbered = run(source, "ordered-list");
    expect(numbered).toBe("1. a\n\n   more\n\n   ```\n     code\n   ```\n2. b");
    expect(html(numbered)).toBe(html(source).replace("<ul>", "<ol>").replace("</ul>", "</ol>"));
  });

  it("keeps the children of a single changed line that are not selected", () => {
    const source = "- a\n  - b\n\n    text\n- c";
    const numbered = run(source, "ordered-list", 3, 3);
    expect(numbered).toBe("1. a\n   - b\n\n     text\n- c");
    expect(outline(numbered)).toEqual(["1:a", "2:b", "1:c"]);
    const change = markdownCommand(source, { start: 3, end: 3, direction: "none" }, "ordered-list");
    expect(change?.selection).toEqual({ start: 4, end: 4, direction: "none" });
  });

  it.each([
    ["Bullets on Go code", "1. Write main.go:\n\n   ```go\n   func main() {\n   \tfmt.Println(1)\n   }\n   ```\n2. Run it", "unordered-list"],
    ["Numbers on a Makefile", "- Build:\n\n  ```make\n  all:\n  \tgcc a.c\n  ```", "ordered-list"],
    ["Numbers on a tabbed line that opens the code", "- Copy:\n\n  ```\n  \tx\n  \t\ty\n  ```", "ordered-list"],
  ] as const)("%s in an item leaves the code's tabs alone", (_name, source, command) => {
    const code = (text: string) => /<code[^>]*>([^]*?)<\/code>/.exec(md.render(text))?.[1];
    expect(code(source)).toContain("\t");
    for (const end of [0, source.length]) expect(code(run(source, command, 0, end))).toBe(code(source));
  });

  it.each([
    ["Bullets on YAML below a tab", "1. Add the job:\n\n\t```yaml\n\tjobs:\n\t  - name: x\n\t    run: y\n\t```\n2. Push", "unordered-list"],
    ["Bullets on deeper YAML below a tab", "1. Add:\n\n\t```yaml\n\tjobs:\n\t  build:\n\t    steps:\n\t      - run: a\n\n\t      - run: b\n\t```", "unordered-list"],
    ["Numbers on YAML", "- Add:\n\n  ```yaml\n  jobs:\n  - name: x\n    run: y\n  ```\n- Push", "ordered-list"],
    ["Tasks on a list in the code of a nested item", "- a\n  1. b\n\n     ~~~~\n     - x\n     ~~~\n     - y\n     ~~~~\n  2. c\n- d", "task-list"],
    ["Numbers on code that opens with its item", "- ```\n  - x\n  1. y\n  ```\n- b", "ordered-list"],
  ] as const)("%s in an item keeps the code as written", (_name, source, command) => {
    const code = (text: string) => [...md.render(text).matchAll(/<code[^>]*>([^]*?)<\/code>/g)].map((match) => match[1]);
    expect(code(source)).toHaveLength(1);
    for (const end of [0, source.length]) {
      const changed = run(source, command, 0, end);
      expect(changed).not.toBe(source);
      expect(code(changed)).toEqual(code(source));
    }
  });

  it.each([
    ["Numbers", "- a\n\n  ```\n  x\n    \n \n  \n\n  \ty\n      \n  ```\n- b", "ordered-list"],
    ["Bullets", "1. a\n\n   ```\n   x\n     \n  \n   \n\n   ```", "unordered-list"],
    ["Bullets on two digits", "10. a\n\n    ```\n    x\n   \n     \n    ```", "unordered-list"],
    ["Numbers on a nested item", "- a\n  - b\n\n    ~~~\n        \n    ~~~", "ordered-list"],
    ["Numbers on CRLF", "- a\r\n\r\n  ```\r\n    \r\n  x\r\n  ```", "ordered-list"],
    ["Numbers on a fence after a tab", "-\tt0\n\t```\n     \n    \n\t```", "ordered-list"],
    ["Numbers on text in an item", "- a\n\n  b\n\n  ```\n     \n  ```", "ordered-list"],
  ] as const)("%s in an item keeps the spaces of the code's blank lines", (name, source, command) => {
    const code = (text: string) => /<code[^>]*>([^]*?)<\/code>/.exec(md.render(text))?.[1];
    expect(code(source)).toMatch(/^ +$/m);
    for (const start of name.endsWith("text in an item") ? [0, source.indexOf("b")] : [0]) {
      for (const end of [start, source.length]) {
        const changed = run(source, command, start, end);
        expect(changed).not.toBe(source);
        expect(code(changed)).toBe(code(source));
      }
    }
  });

  it("moves the lists after an item's code as lists again", () => {
    const source = "- a\n\n  ```\n  - x\n  ```\n\n  - b\n- c";
    expect(run(source, "ordered-list")).toBe("1. a\n\n   ```\n   - x\n   ```\n\n   1. b\n2. c");
    // A line left of the item's content ends the code too.
    expect(run("- a\n  ```\n  - x\n- c", "ordered-list")).toBe("1. a\n   ```\n   - x\n2. c");
  });

  it("leaves the rest of the code alone when the selection starts inside it, and formats a selection of code only", () => {
    const source = "1. a\n\n   ```yaml\n   jobs:\n   - x\n   ```\n\n   1. b\n2. c";
    const jobs = source.indexOf("jobs");
    expect(run(source, "unordered-list", jobs)).toBe("1. a\n\n   ```yaml\n   jobs:\n   - x\n   ```\n\n   - b\n- c");
    expect(run(source, "unordered-list", jobs, jobs + 5)).toBe(source.replace("jobs:", "- jobs:"));
    expect(run(source, "ordered-list", jobs + 9, jobs + 13)).toBe(source.replace("- x", "1. x"));
  });

  it.each([
    ["a tab, then spaces", "- a\n\t- b\n  - c\n\t- d", "ordered-list"],
    ["spaces, then a tab", "2. a\n   1. b\n\t2. c", "unordered-list"],
    ["a tab after spaces", "- a\n   \t- b", "ordered-list"],
    ["a tab below another child", "- a\n  - b\n\t- c", "ordered-list"],
  ] as const)("keeps every level where the children mix tabs and spaces: %s", (_name, source, command) => {
    for (const end of [0, source.length]) expect(outline(run(source, command, 0, end))).toEqual(outline(source));
  });

  it("removes the numbers of a nested list again", () => {
    expect(run("1. a\n   1. b\n   2. c", "ordered-list")).toBe("a\n   b\n   c");
  });
});

describe("indenting the selected lines", () => {
  const shift = (source: string, outdent: boolean, start = 0, end = source.length) =>
    indentLines(source, { start, end, direction: "backward" }, outdent);

  it("adds a tab to every line that has text, and takes it off again", () => {
    const source = "- one\n\n- two\nafter";
    const change = shift(source, false, 3, 10);
    const indented = patch(source, change);
    expect(indented).toBe("\t- one\n\n\t- two\nafter");
    expect(change?.selection).toEqual({ start: 0, end: 14, direction: "backward" });
    expect(patch(indented, shift(indented, true, 0, 14))).toBe(source);
  });

  it("nests the lines under the item above them", () => {
    const source = "- a\n- b\n- c";
    expect(outline(patch(source, shift(source, false, 4, 11)))).toEqual(["1:a", "2:b", "2:c"]);
  });

  it("does not touch the line after a selection that ends at its start, and stays a multi-line selection", () => {
    const change = shift("a\nb", false, 0, 2);
    expect(patch("a\nb", change)).toBe("\ta\nb");
    expect(change?.selection).toMatchObject({ start: 0, end: 3 });
  });

  it("outdents by the smallest indent, so deeper lines keep their level", () => {
    expect(patch("  - b\n    - c", shift("  - b\n    - c", true))).toBe("- b\n  - c");
    expect(patch("- a\n  - b", shift("- a\n  - b", true))).toBe("- a\n- b");
    expect(patch("      x\n  \ty", shift("      x\n  \ty", true))).toBe("  x\ny");
    expect(patch("\tx\n  y", shift("\tx\n  y", true))).toBe("x\ny");
  });

  it("has nothing to do without indentation", () => {
    expect(shift("a\nb", true)).toBeNull();
    expect(shift("\n\n", false)).toBeNull();
  });
});
