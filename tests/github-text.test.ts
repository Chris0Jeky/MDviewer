import { beforeAll, describe, expect, it } from "vitest";
import type { HighlighterCore } from "shiki/core";
import { DEFAULT_SETTINGS } from "../src/app/settings";
import { renderReaderDocument } from "../src/desktop/render";
import { buildPaginationSource } from "../src/render/buildSource";
import { ensureLang, getHighlighter } from "../src/render/highlight";
import { createMarkdown, renderMarkdown } from "../src/render/markdown";

/** What a file written for GitHub relies on: section links, plain letters, `www.` links, fence names. */
const html = (src: string): string => renderMarkdown(createMarkdown(null, DEFAULT_SETTINGS), src).html;
const text = (src: string): string => {
  const div = document.createElement("div");
  div.innerHTML = html(src);
  return (div.textContent ?? "").trim();
};

/** The element a click on `link` reaches: by id, or by the name of an old-style anchor. */
function destination(root: ParentNode, link: Element): Element | undefined {
  const id = decodeURIComponent(link.getAttribute("href")!.slice(1));
  return [...root.querySelectorAll("[id], a[name]")].find((el) => el.id === id || el.getAttribute("name") === id);
}

/** Per link outside headings and contents, the text of the block it leads to (null: nowhere). */
function follow(root: ParentNode): Array<string | null> {
  return [...root.querySelectorAll("p a[href^='#']:not(.footnote-backref)")]
    .filter((link) => !link.closest("nav.toc, h1, h2, h3, h4, h5, h6"))
    .map((link) => destination(root, link)?.closest("h1, h2, h3, h4, h5, h6, p, div:not(.doc)")?.textContent?.trim() ?? null);
}

async function views(src: string): Promise<Record<"reader" | "pages", ParentNode>> {
  return {
    reader: (await renderReaderDocument(src, DEFAULT_SETTINGS)).document,
    pages: buildPaginationSource(html(src), DEFAULT_SETTINGS),
  };
}

describe("section links written for GitHub", () => {
  it.each<[string, string, Array<string | null>]>([
    ["a numbered heading", "[go](#1-set-up)\n\n## 1. Set up", ["1. Set up"]],
    ["an emoji heading", "[go](#-features)\n\n## 🚀 Features", ["🚀 Features"]],
    ["an emoji with a variation selector, both spellings", "[a](#️-care) [b](#-care)\n\n## ⚠️ Care", ["⚠️ Care", "⚠️ Care"]],
    ["dashes the page shows as one", "[a](#step----two) [b](#a-----b)\n\n## Step -- two\n\n## a --- b", ["Step – two", "a — b"]],
    ["a dash typed as one", "[go](#step--two)\n\n## Step – two", ["Step – two"]],
    ["headings of level 5 and 6", "[a](#deep) [b](#2-deeper)\n\n##### Deep\n\n###### 2. Deeper", ["Deep", "2. Deeper"]],
    ["raw HTML headings", "[a](#install) [b](#2-use)\n\n<h2>Install</h2>\n\n<h3 align=\"center\">2. Use</h3>", ["Install", "2. Use"]],
    ["code and an escape", "[go](#1-c-and-foo_bar)\n\n## 1. C\\# and `foo_bar()`", ["1. C# and foo_bar()"]],
    ["a formula and a footnote number", "[a](#1-size-n2) [b](#2-notes)\n\n## 1. Size $n^2$\n\n## 2. Notes[^1]\n\n[^1]: x", ["1. Size n2", "2. Notes[1]"]],
    ["another case", "[a](#Set-Up) [b](#1-GO)\n\n## Set up\n\n## 1. Go", ["Set up", "1. Go"]],
    ["percent-encoded letters", "[a](#1-caf%C3%A9) [b](#1-Cafe%CC%81)\n\n## 1. Café", ["1. Café", "1. Café"]],
    ["a raw HTML link", "<p><a href=\"#1-go\">go</a></p>\n\n## 1. Go", ["1. Go"]],
  ])("reaches %s", async (_, src, expected) => {
    for (const [view, root] of Object.entries(await views(src))) expect(follow(root), view).toEqual(expected);
  });

  it("counts repeated headings as GitHub does, at every level", async () => {
    const src = "[a](#1-use) [b](#1-use-1) [c](#1-use-2) [d](#1-use-3)\n\n## 1. Use\n\none\n\n##### 1. Use\n\ntwo\n\n<h2>1. Use</h2>\n\nthree";
    for (const [view, root] of Object.entries(await views(src))) {
      const links = [...root.querySelectorAll("p a[href^='#']")].slice(0, 4);
      const headings = [...root.querySelectorAll("h2, h5")];
      expect(links.map((link) => headings.indexOf(destination(root, link)?.closest("h2, h5") as Element)), view).toEqual([0, 1, 2, -1]);
    }
  });

  it("gives no id twice when a heading ends in the number of another", async () => {
    // The ids github-slugger allocates for these, in order.
    const slugs = ["1-use", "1-use-1", "1-use-1-1", "1-use-1-2", "1-use-2", "2-go-1", "2-go", "2-go-2"];
    const src = `${[...slugs, "1-use-3", "2-go-1-1"].map((slug) => `[x](#${slug})`).join(" ")}\n\n${
      ["1. Use", "1. Use", "1. Use-1", "1. Use-1", "1. Use", "2. Go-1", "2. Go", "2. Go"].map((title) => `## ${title}`).join("\n\n")}`;
    for (const [view, root] of Object.entries(await views(src))) {
      const headings: Array<Element | null | undefined> = [...root.querySelectorAll("h2")];
      const reached = [...root.querySelectorAll("p a")].map((link) => headings.indexOf(destination(root, link)?.closest("h2")));
      expect(reached, view).toEqual([0, 1, 2, 3, 4, 5, 6, 7, -1, -1]);
    }
  });

  it("gives every heading it had to mark its own target and leaves existing ids alone", async () => {
    const src = "[a](#use) [b](#use-1)\n\n<h5>Use</h5>\n\n<h5>Use</h5>\n\n## Other {#use-2}";
    for (const root of Object.values(await views(src))) {
      const ids = [...root.querySelectorAll("[id]")].map((el) => el.id);
      expect(new Set(ids).size).toBe(ids.length);
      expect(ids).toContain("use-2");
      expect(follow(root)).toEqual(["Use", "Use"]);
    }
  });

  it("does not add a linked raw heading to the made contents list", () => {
    const root = buildPaginationSource(html("# Doc\n\n[a](#raw)\n\n<h2>Raw</h2>\n\n## Two"), DEFAULT_SETTINGS);
    expect([...root.querySelectorAll("nav.toc a")].map((a) => a.textContent)).toEqual(["Doc", "Two"]);
  });

  it("keeps the page number of a hand-written contents entry", () => {
    const root = buildPaginationSource(html('<nav class="toc"><a href="#1-go">Start</a></nav>\n\n## 1. Go'), DEFAULT_SETTINGS);
    const entry = root.querySelector("nav.toc a")!;
    expect(entry.className).toBe("toc-link");
    expect(destination(root, entry)?.textContent).toBe("1. Go");
  });

  it("never changes a link that works, or one no heading answers", async () => {
    const src = [
      "[a](#custom) [b](#old) [c](#sec-1-go) [d](#top) [e](#nowhere) [f](#) [g](#100%) [h](#usage-1)[^1]",
      '<a name="old"></a>Named place', "## 1. Go", "## Old", "## Custom", "Marked place {#custom}", "##### Top",
      "## Usage", "#### Usage", "## Usage 1", "[^1]: note",
    ].join("\n\n");
    for (const [view, root] of Object.entries(await views(src))) {
      const links = [...root.querySelectorAll("p a[href^='#']")].slice(0, 8);
      expect(links.map((link) => link.getAttribute("href")), view)
        .toEqual(["#custom", "#old", "#sec-1-go", "#top", "#nowhere", "#", "#100%25", "#usage-1"]);
      expect(root.querySelector("sup.footnote-ref a")?.getAttribute("href"), view).toBe("#fn1");
    }
  });

  it("stays linear on a document of thousands of broken links and repeated headings", () => {
    const src = Array.from({ length: 4000 }, (_, i) => `[x](#1-go-${i})\n\n##### 1. Go`).join("\n\n");
    const rendered = html(src);
    const start = performance.now();
    const root = buildPaginationSource(rendered, { ...DEFAULT_SETTINGS, showToc: false });
    expect(performance.now() - start).toBeLessThan(10_000);
    const ids = new Set([...root.querySelectorAll("[id]")].map((el) => el.id));
    const broken = [...root.querySelectorAll("p a")].filter((link) => !ids.has(link.getAttribute("href")!.slice(1)));
    expect(broken.map((link) => link.getAttribute("href"))).toEqual(["#1-go-0"]); // the first one has no number
    // Each number one text would take is taken already, by headings that end in it.
    const taken = Array.from({ length: 2000 }, (_, i) => `##### 1. Go-${i + 1}`).join("\n\n");
    const crowded = html(`[x](#1-go-3999)\n\n${taken}\n\n${"##### 1. Go\n\n".repeat(2000)}`);
    const again = performance.now();
    expect(buildPaginationSource(crowded, { ...DEFAULT_SETTINGS, showToc: false }).querySelector("h5:last-of-type span[id]")).not.toBeNull();
    expect(performance.now() - again).toBeLessThan(10_000);
  }, 60_000);
});

describe("letters in brackets", () => {
  it("keeps (c) and (r) in lettered lists and legal text", () => {
    expect(text("(a) x, (b) y and (c) z")).toBe("(a) x, (b) y and (c) z");
    expect(text("Section 5(c), clause (R) and (C) too")).toBe("Section 5(c), clause (R) and (C) too");
    expect(text("(q) one\n(r) two **(c)** three")).toBe("(q) one\n(r) two (c) three");
  });

  it("keeps the replacements the README names, also beside such letters", () => {
    expect(text(`(c) "Quoted" -- it's a---b... 1--2`)).toBe("(c) “Quoted” – it’s a—b… 1–2");
    expect(text("Brand(tm) +-5% wait?... no!!!!! a,,b")).toBe("Brand™ ±5% wait?.. no!!! a,,b");
    expect(text("https://example.com/a--b...c and `x -- (tm)`")).toBe("https://example.com/a--b...c and x -- (tm)");
  });
});

describe("www links", () => {
  const links = (src: string): Array<[string | null, string | null]> => {
    const div = document.createElement("div");
    div.innerHTML = html(src);
    return [...div.querySelectorAll("a")].map((a) => [a.getAttribute("href"), a.textContent]);
  };

  it("links an address that starts with www, as GitHub does", () => {
    expect(links("See www.example.com.")).toEqual([["http://www.example.com", "www.example.com"]]);
    expect(links("(www.example.com/a_(b)?q=1), **www.example.org**\nwww.example.net:8080/x"))
      .toEqual([
        ["http://www.example.com/a_(b)?q=1", "www.example.com/a_(b)?q=1"],
        ["http://www.example.org", "www.example.org"],
        ["http://www.example.net:8080/x", "www.example.net:8080/x"],
      ]);
  });

  it("leaves file names, abbreviations and parts of other words alone", () => {
    expect(links("setup.py, e.g.this, example.com, www., www.., www. example.com, awww.example.com, a.www.example.com, x/www.example.com, me@www, www.$HOST.com, `www.example.com`")).toEqual([]);
    expect(links("[www.example.com](https://example.org) <https://www.example.com> a@www.example.com"))
      .toEqual([
        ["https://example.org", "www.example.com"],
        ["https://www.example.com", "https://www.example.com"],
        ["mailto:a@www.example.com", "a@www.example.com"],
      ]);
  });
});

describe("other names of bundled languages", () => {
  let hl: HighlighterCore;
  beforeAll(async () => { hl = await getHighlighter(); }, 60_000);

  it.each([
    ["zsh", "bash", "echo \"$HOME\" # x"], ["console", "bash", "echo \"$HOME\" # x"], ["shellsession", "bash", "echo \"$HOME\" # x"],
    ["golang", "go", "func main() { return 1 }"], ["jsonc", "json", "{ \"a\": 1 } // x"], ["pwsh", "powershell", "Get-Item \"$x\" # y"],
    ["patch", "diff", "-old\n+new"], ["mjs", "javascript", "const a = 1;"], ["mts", "typescript", "const a: number = 1;"],
    ["python3", "python", "def f(): return 1"], ["postgresql", "sql", "SELECT 1 FROM t;"], ["svg", "xml", "<a b=\"c\"/>"],
    ["h", "c", "int main(void) { return 0; }"], ["containerfile", "dockerfile", "FROM alpine"], ["properties", "ini", "a=b"],
    // Named before, but shown without colours and without a warning.
    ["hpp", "cpp", "int main() { return 0; }"], ["cc", "cpp", "int main() { return 0; }"],
    ["hcl", "terraform", "a = \"b\""], ["docker", "dockerfile", "FROM alpine"],
  ])("colours %s as %s, without a warning", async (alias, language, code) => {
    const page = async (name: string): Promise<{ colours: string[]; warnings: unknown[] }> => {
      await ensureLang(hl, name);
      const { html: out, warnings } = renderMarkdown(createMarkdown(hl, DEFAULT_SETTINGS), `\`\`\`${name}\n${code}\n\`\`\``);
      const div = document.createElement("div");
      div.innerHTML = out;
      return { colours: [...div.querySelectorAll("pre.shiki span[style]")].map((span) => `${span.textContent}|${span.getAttribute("style")}`), warnings };
    };
    const [named, canonical] = [await page(alias), await page(language)];
    expect(named.warnings).toEqual([]);
    expect(named.colours).toEqual(canonical.colours);
    expect(new Set(named.colours.map((entry) => entry.split("|").at(-1))).size).toBeGreaterThan(1);
  }, 30_000);

  it("still says when a language is not bundled", () => {
    expect(renderMarkdown(createMarkdown(hl, DEFAULT_SETTINGS), "```cobol\nx\n```").warnings.map((w) => w.message))
      .toEqual(['Code language "cobol" is not bundled; rendered as plain text.']);
  });
});
