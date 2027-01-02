import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS } from "../src/app/settings";
import { proseLines } from "../src/data/escape";
import { renderReaderDocument } from "../src/desktop/render";
import { parseActionable } from "../src/render/actionable";
import { buildPaginationSource } from "../src/render/buildSource";
import { createMarkdown, renderMarkdown } from "../src/render/markdown";

function render(text: string): HTMLElement {
  const root = document.createElement("div");
  root.innerHTML = renderMarkdown(createMarkdown(null, DEFAULT_SETTINGS), text).html;
  return root;
}
/** Every box as `family | title | rest of its text`. */
const boxes = (text: string): string[] => [...render(text).querySelectorAll<HTMLElement>(".callout")].map(box => {
  const title = box.querySelector(":scope > .callout-title");
  const body = [...box.children].filter(child => child !== title).map(child => child.textContent!.trim().replace(/\s+/g, " ")).join(" / ");
  return [box.className.replace("callout", "").replace(/ ?callout-/g, " ").trim(), title?.textContent ?? "-", body].join(" | ").trim();
});

describe("note boxes of other tools", () => {
  it.each([
    // Docusaurus, VitePress, Quarto
    [":::info\nBody\n:::", ["note | Info | Body"]],
    [":::note[My title]\nBody\n:::", ["note | My title | Body"]],
    [":::tip{title=\"Hey you\"}\nBody\n:::", ["tip | Hey you | Body"]],
    ["::: info A title {.wide}\nBody\n:::", ["note | A title | Body"]],
    [":::caution\n- a\n- b\n:::", ["caution danger | Caution | a b"]],
    ["::: details Click me\nBody\n:::", ["| Click me | Body"]],
    ["::: {.callout-important title=\"Read\"}\nBody\n:::", ["important warning | Read | Body"]],
    ["::: {.callout-tip}\nBody\n:::", ["tip | Tip | Body"]],
    ["::::info\n:::tip[In]\na\n:::\nb\n::::", ["note | Info | In a / b", "tip | In | a"]],
    ["- item\n\n  :::danger\n  Body\n  :::", ["danger | Danger | Body"]],
    [":::note\nBody\n:::", ["note | Note | Body"]],
    ["::: {#tip-one .callout-tip title=\"T\"}\nBody\n:::", ["tip | T | Body"]],
    ["::: {title='T' .callout-warning collapse=\"true\"}\nBody\n:::", ["warning | T | Body"]],
    ["::: callout-note\nBody\n:::", ["note | Note | Body"]],
    ["::: {.callout-note}\n## Own *heading*\n\nBody\n\n## Second\n:::", ["note | Own heading | Body / Second"]],
    ["::: {.callout-note title=\"T\"}\n## Heading\n:::", ["note | T | Heading"]],
    [":::note\n## Heading\n:::", ["note | Note | Heading"]],
    [":::note {.wide}\nBody\n:::", ["note | Note | Body"]],
    [":::note a\u2028b\nBody\n:::", ["note | a\u2028b | Body"]],
    ["::: tip {title=\"T\"}\nBody\n:::", ["tip | T | Body"]],
    ["::: {.callout-note}\n## Press <kbd>Q</kbd> <!-- omit in toc -->\nBody\n:::", ["note | Press Q  | Body"]],
    // Around a part of a text
    ["::: {.column width=\"50%\"}\n::: note\nBody\n:::\n:::", ["note | Note | Body"]],
    ["::: code-group\n!!! tip\n    Body\n:::", ["tip | Tip | Body"]],
    // MkDocs
    ["=== \"Python\"\n\n    Body\n\n=== \"C `x`\"\n    - a\n    - b\n\nAfter", ["| Python | Body", "| C x | a b"]],
    ["===+ \"Open\"\n\n    !!! note\n        In\n", ["| Open | Note In", "note | Note | In"]],
    ["!!! note \"My title\"\n    Body\n\n    Second", ["note | My title | Body / Second"]],
    ["!!! warning\n    Body\nAfter", ["warning | Warning | Body"]],
    ["??? tip \"Folded\"\n\n    Body", ["tip | Folded | Body"]],
    ["???+ bug\n\t- a\n\t- b", ["danger | Bug | a b"]],
    ["!!! info inline end \"T\"\n    Body", ["note | T | Body"]],
    ["!!! note \"\"\n    Body", ["note | - | Body"]],
    ["!!! note\n    a\n\n    !!! tip\n        b\n\n    c", ["note | Note | a / Tip b / c", "tip | Tip | b"]],
    ["1. one\n\n    !!! note\n        Body\n\n2. two", ["note | Note | Body"]],
    // Obsidian
    ["> [!info] My title\n> Body", ["note | My title | Body"]],
    ["> [!info]\n> Body", ["note | Info | Body"]],
    ["> [!note] **Bold** `title`\n> Body", ["note | Bold title | Body"]],
    ["> [!NOTE]- Folded\n> Body", ["note | Folded | Body"]],
    ["> [!warning]+ Open\n>\n> Body", ["warning | Open | Body"]],
    ["> [!question] Only a title?", ["note | Only a title? |"]],
    ["> [!quote]\n> Body", ["| Quote | Body"]],
    ["> [!tldr]\n> Body", ["note | TL;DR | Body"]],
    ["> [!bug] A\n> - one\n> - two", ["danger | A | one two"]],
    ["> [!info] **A\n> B** t", ["note | **A | B** t"]],
    ["> [!info] <!-- id: x -->\n> B", ["note | Info | B"]],
    ["> [!info]\t<!-- a --> <!-- b -->\n> B", ["note | Info | B"]],
    [":::info Use {name}\nBody\n:::", ["note | Use {name} | Body"]],
    [":::note[a]{b c}\nBody\n:::", ["note | [a]{b c} | Body"]],
    [":::info [a] and [b]\nBody\n:::", ["note | [a] and [b] | Body"]],
    // GitHub's own form keeps its text.
    ["> [!NOTE] Some text\n> and more", ["note | Note | Some text and more"]],
    ["> [!TIP]\n> Body", ["tip | Tip | Body"]],
  ])("reads %j", (text, expected) => expect(boxes(text)).toEqual(expected));

  it.each([
    ":::unknown\nBody\n:::", ":::information\nBody\n:::", "::: {.column}\nBody\n:::", ":::info-box\nBody\n:::", "> [!unknown] a\n> b", "> [!constructor]\n> b", ":::constructor\nx\n:::",
    "!!! note", "!!! note\nBody", "!!! note\n   Body", "!!!note\n    Body", "!!! hello there\n    Body", "!!! note \"a\" b\n    Body", "What???\n    Body", "    !!! note\n        Body", "> \\[!info] a\n> b",
    "::: info, not a box?\nBody", ":::info:::\nBody", "::: warning.\nBody", ":::infoé\nBody",
  ])("leaves %j as it was", text => expect(boxes(text)).toEqual([]));

  it("reads Markdown in a title, whoever wrote it, and turns no word of it into a control", () => {
    for (const text of [":::note[A **b** `c`]\nBody\n:::", ":::tip A **b** `c`\nBody\n:::", "::: info A **b** `c`\nBody\n:::", "!!! bug \"A **b** `c`\"\n    Body", "::: {.callout-tip}\n### A **b** `c`\nBody\n:::", "> [!info] A **b** `c`\n> Body"]) {
      const title = render(text).querySelector(".callout-title")!;
      expect(title.innerHTML, text).toBe("<span>A <strong>b</strong> <code>c</code></span>");
    }
    expect(parseActionable(":::note k:: v\n- [ ] a\n:::").controls.map(control => control.line)).toEqual([2]);
  });

  it("shows what stands between the marks that other tools put around a part of a text, and nothing of the marks", () => {
    for (const [text, expected] of [
      [":::: {.columns}\n::: {.column width=\"40%\"}\nLeft\n:::\n::: {.column width=\"60%\"}\nRight\n:::\n::::\nAfter", "Left Right After"],
      ["::: {.panel-tabset}\n## One\na\n## Two\nb\n:::", "One a Two b"],
      ["::: code-group\n\n```js\nlet a\n```\n\n:::", "let a"],
      ["- item\n\n  ::: {.small}\n  text\n  :::\n- next", "item text next"],
      ["Before\n::: {#fig .wide}\ntext\n:::\nafter", "Before text after"],
      ["::: raw\n:::", ""],
      ["::: code-group\n```md\n:::\n```\n~~~~\n:::\n~~~\n~~~~\n:::\n\n# After", "::: ::: ~~~ After"],
      ["::: {.column}\n- ```md\n  :::\n  ```\n- b\n:::\nafter", "::: b after"],
      ["::: {.column}\n1.  ~~~\n    :::\n    ~~~\n:::\n\n```\n:::\n```\n\nafter", "::: ::: after"],
      ["::: code-group\n```md\n:::tip\n- step\n\n    ```bash\n    x\n    ```\n:::\n```\n:::\n\nafter", ":::tip - step ```bash x ``` ::: after"],
      ["::::: {.columns}\n::: {.column}\na\n:::\n:::\nb", "a b"],
      ["::: {.column}\n- ::: note\n  x\n  :::\n- b\n:::", "Note x b"],
    ] as const) expect(render(text).textContent!.replace(/\s+/g, " ").trim(), text).toBe(expected);
    for (const text of ["::: {.column}\nnot closed", "::: unknown\nBody\n:::", "::: {not attributes}\nBody\n:::", "::: {.a}\n::: {.b}\ntext\n:::", "> ::: {.a}\n> text\n\n:::", "::: raw material\nBody\n:::"])
      expect(render(text).textContent, text).toContain(":::");
  });

  it("keeps every line of marks that nothing closes", () => {
    expect(render("::: raw\n".repeat(3_000)).textContent!.match(/::: raw/g)).toHaveLength(3_000);
  });

  it("keeps lines of what stands in them", () => {
    const text = "::: {.column}\n- [ ] one\n:::\n\n=== \"T\"\n\n    - [ ] two\n\n- [ ] three\n";
    expect(parseActionable(text).controls.map(control => control.line)).toEqual([2, 7, 9]);
  });

  it("keeps the marks out of the text, and what follows out of the box", () => {
    const root = render("!!! note \"T\"\n    Body\n\n    ```js\n    x\n    ```\n\nAfter\n\n:::info\na\n:::\n\nLast");
    expect(root.textContent!.replace(/\s+/g, " ").trim()).toBe("T Body x After Info a Last");
    expect(root.querySelector(".callout pre code.language-js")).not.toBeNull();
    expect([...root.querySelectorAll(":scope > p")].map(p => p.textContent)).toEqual(["After", "Last"]);
  });

  it("shows a title as text, and lets no markup through", () => {
    const root = render(":::info[<img src=x onerror=a> & \"b\"]\nBody\n:::\n\n!!! note \"<b>x</b>\"\n    Body");
    expect([...root.querySelectorAll(".callout-title")].map(title => title.innerHTML)).toEqual(["<span>&lt;img src=x onerror=a&gt; &amp; “b”</span>", "<span>&lt;b&gt;x&lt;/b&gt;</span>"]);
  });

  it("keeps lines and controls: the same blocks for the page and for what a click changes", async () => {
    const text = "!!! note\n    - [ ] one\n\n:::info[T]\n- [ ] two\n:::\n\n> [!info] T\n> owner:: Bob\n\n> [!todo] T\n> - [ ] three\n\n- [ ] four\n";
    expect(parseActionable(text).controls.map(control => control.line)).toEqual([2, 5, 9, 12, 14]);
    const { document: shown } = await renderReaderDocument(text, DEFAULT_SETTINGS);
    expect(shown.querySelectorAll(".callout")).toHaveLength(4);
    expect([...shown.querySelectorAll(".callout")].map(box => box.getAttribute("data-src"))).toEqual(["1-2", "4-6", "8-9", "11-12"]);
    expect([...shown.querySelectorAll<HTMLElement>("[role=checkbox], .am-box")].length).toBeGreaterThanOrEqual(4);
  });

  it("a title is one element in its row", () => {
    const titles = render("> [!info] **Bold**: `code` and [a link](a.md)\n> a\n\n> [!info] Plain title\n> b").querySelectorAll(".callout-title");
    expect([...titles].map(title => [...title.childNodes].map(node => node.nodeName))).toEqual([["SPAN"], ["SPAN"]]);
    expect(titles[0]!.textContent).toBe("Bold: code and a link");
  });

  it("each field after a title belongs to its own line, whatever the title leaves open", async () => {
    for (const title of ["**A", "`A", "[a", "$a", "<!-- a", "A"]) {
      const text = `> [!info] ${title}\n> k:: one\n> k:: two\n> k:: three\n`;
      const { document: shown } = await renderReaderDocument(text, DEFAULT_SETTINGS);
      expect([...shown.querySelectorAll("[data-am-line]")].map(field => `${field.getAttribute("data-am-line")} ${field.textContent}`), title)
        .toEqual(["2 kone", "3 ktwo", "4 kthree"]);
      expect(parseActionable(text).controls.map(control => control.line), title).toEqual([2, 3, 4]);
    }
  });

  it("the pages hold them, and Arabic text turns the box round with our title", () => {
    const source = buildPaginationSource(renderMarkdown(createMarkdown(null, DEFAULT_SETTINGS), ":::info\nمرحبا\n:::").html, DEFAULT_SETTINGS);
    const box = source.querySelector(".callout")!;
    expect([box.getAttribute("dir"), box.querySelector(".callout-title")!.getAttribute("dir")]).toEqual(["rtl", null]);
  });

  it("a chat log's message keeps its text", () => {
    const lines = proseLines("a {b}\n:::info\nc <d>\n:::\n!!! note\n    e {f}\n\n:::info Use {name}\nx\n:::\n\n:::tip{.g}\ny\n:::\n\n:::note[h]{i=\"j\"}\nz\n:::").join("\n");
    const md = createMarkdown(null, DEFAULT_SETTINGS).set({ typographer: false });
    const root = document.createElement("div");
    root.innerHTML = renderMarkdown(md, lines).html;
    for (const words of ["a {b}", "c <d>", "!!! note", "e {f}", "Use {name}", "{.g}", "[h]{i=\"j\"}"]) expect(root.textContent).toContain(words);
  });

  it("a field on an indented line under a title stays one, and a code mark in the title ends there", async () => {
    for (const text of ["> [!info] T\n>   k:: one\n> k:: two\n", "> [!info] use `x\n> k:: one\n> k:: two` c\n"]) {
      const { document: shown } = await renderReaderDocument(text, DEFAULT_SETTINGS);
      expect([...shown.querySelectorAll("[data-am-line]")].map(field => field.getAttribute("data-am-line")), text).toEqual(["2", "3"]);
      expect(parseActionable(text).controls.map(control => control.line), text).toEqual([2, 3]);
    }
  });

  it("takes time in step with the length of one long line", () => {
    for (const line of [`:::info {${"a=bb".repeat(3_000)}"`, `:::info {${"aa=".repeat(3_000)}`, `:::info {${".a ".repeat(3_000)}`, `:::info ${"[".repeat(9_000)}]`, `> [!info] ${"<!-- a -->".repeat(3_000)} T`, `:::info ${"{.a ".repeat(9_000)}`, `!!! note${" a".repeat(9_000)}!`, `??? note${" ".repeat(20_000)}!`]) {
      const started = performance.now();
      createMarkdown(null, DEFAULT_SETTINGS).render(line);
      proseLines(line);
      expect(performance.now() - started, line.slice(0, 20)).toBeLessThan(2_000);
    }
  });

  it.each(["!!! note\n    a\n", ":::info[", "> [!info] a\n\n", "!!! note a ", "!!! note\n", ":::info{", ":::info[]{}\na\n:::\n", "::: {.a}\n", "::: {.a}\na\n:::\n", "::: raw\n\n", "=== \"a\"\n    b\n", "::: {.callout-tip}\n# a\n:::\n"])(
    "takes time in step with the length of %j over and over", piece => {
      const started = performance.now();
      render(piece.repeat(4_000));
      expect(performance.now() - started).toBeLessThan(4_000);
    });
});
