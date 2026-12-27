import { describe, expect, it } from "vitest";
import { prepare, toReadable } from "../src/data";
import { createMarkdown, renderMarkdown } from "../src/render/markdown";
import { DEFAULT_SETTINGS } from "../src/app/settings";
import { renderReaderDocument } from "../src/desktop/render";

const md = createMarkdown(null, DEFAULT_SETTINGS);
function html(text: string, parser = md): HTMLElement {
  const root = document.createElement("div");
  // renderMarkdown includes the app's DOMPurify sanitiser.
  root.innerHTML = renderMarkdown(parser, text).html;
  return root;
}
function tags(element: Element): string[] {
  return [...new Set([element.tagName, ...Array.from(element.querySelectorAll("*"), e => e.tagName)])].sort();
}
function text(element: Element): string {
  const clone = element.cloneNode(true) as Element;
  for (const br of clone.querySelectorAll("br")) br.replaceWith("\n");
  // CommonMark normalises CR and CRLF to LF. No trimming or whitespace collapsing is used:
  // the lens encodes spaces and tabs so Markdown cannot discard or reinterpret them.
  const result = (clone.textContent ?? "").replace(/\r\n|\r/g, "\n");
  return element.tagName === "CODE" ? result.replace(/\n$/, "") : result;
}
function valueTarget(root: HTMLElement): Element | null {
  return root.querySelector("tbody td:nth-child(2)") ?? root.querySelector("h2 + p") ?? root.querySelector("h2 + pre code");
}
function displayed(s: string): string {
  const quoted = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(s)
    || /^(?:true|false|null)$/.test(s) || (!/[\r\n]/.test(s) && /^\s|\s$/.test(s));
  return s === "" ? '"" (empty string)' : quoted ? `"${s}"` : s;
}
function samples(): string[] {
  let seed = 0x5eed1234;
  function random(): number { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed; }
  const pieces = ["|", "`", "#", "- [ ]", "<b>", "&amp;", "*_~[]()!\\", "   leading", "1. numbered", "\n", "😀", "مرحبا", "שלום", "$x$", "{.class}", "https://example.test", "\t", ">quote", "[[toc]]"];
  const result = [...pieces, "a\n\nb", "\n", "\n tail\n", "  x  ", "\\|`#<b>&amp;*_~[]()!", "a\r\nb\rc"];
  for (let i = 0; i < 240; i++) {
    let s = "";
    for (let j = 0, length = random() % 10 + 1; j < length; j++) s += pieces[random() % pieces.length]!;
    // The explicitly specified Markdown-in-a-string path is intentionally outside this property.
    if (/^ {0,3}#{1,6} /m.test(s) || /^ {0,3}(?:`{3,}|~{3,})/m.test(s)
      || (s.match(/^ {0,3}(?:[-+*]|\d+[.)])\s+\S/gm)?.length ?? 0) >= 2) continue;
    result.push(s);
  }
  return result;
}

describe("data escaping conformance", () => {
  it("round-trips generated CSV cells and YAML strings through the real renderer", async () => {
    await prepare("yaml");
    for (const s of samples()) {
      const normal = s.replace(/\r\n|\r/g, "\n");
      const csv = `k\n"${s.replace(/"/g, '""')}"`;
      const yaml = `k: ${JSON.stringify(s)}`;
      const csvRoot = html(toReadable(csv, "csv").markdown);
      const yamlRoot = html(toReadable(yaml, "yaml").markdown);
      const cell = csvRoot.querySelector("tbody td");
      const value = valueTarget(yamlRoot);
      expect(cell, JSON.stringify(s)).not.toBeNull();
      expect(value, JSON.stringify(s)).not.toBeNull();
      expect(text(cell!), JSON.stringify(s)).toBe(normal);
      expect(text(value!), JSON.stringify(s)).toBe(value!.tagName === "TD" ? displayed(normal) : normal);
      expect(tags(cell!)).toEqual(/[\r\n]/.test(s) ? ["BR", "TD"] : ["TD"]);
      expect(csvRoot.querySelectorAll("img, script, input, a:not(.header-anchor)")).toHaveLength(0);
      expect(yamlRoot.querySelectorAll("img, script, input, a:not(.header-anchor)")).toHaveLength(0);
    }
  }, 120_000); // pure CPU; parallel suites can slow it several-fold

  it("preserves seeded values and keys through the real renderer without extra elements", () => {
    for (const s of samples()) {
      // Same length and whitespace => same layout decisions; only the data punctuation changes.
      const plain = s.replace(/[^\r\n\t ]/g, "a");
      const valueRoot = html(toReadable(JSON.stringify({ k: s }), "json").markdown);
      expect(tags(valueRoot), JSON.stringify(s)).toEqual(tags(html(toReadable(JSON.stringify({ k: plain }), "json").markdown)));
      const target = valueTarget(valueRoot);
      expect(target, JSON.stringify(s)).not.toBeNull();
      const normal = s.replace(/\r\n|\r/g, "\n");
      expect(text(target!), JSON.stringify(s)).toBe(target!.tagName === "CODE" ? normal : displayed(normal));
      const expectedTags = [target!.tagName];
      if (target!.tagName === "P") expectedTags.push("SPAN");
      if (target!.tagName !== "CODE" && (s.includes("\n") || s.includes("\r"))) expectedTags.push("BR");
      expectedTags.sort();
      expect(tags(target!), JSON.stringify(s)).toEqual([...new Set(expectedTags)]);

      const table = html(toReadable(JSON.stringify([{ k: s }]), "json").markdown);
      expect(tags(table), JSON.stringify(s)).toEqual(tags(html(toReadable(JSON.stringify([{ k: plain }]), "json").markdown)));
      const cell = table.querySelector("tbody td")!;
      expect(cell, JSON.stringify(s)).not.toBeNull();
      expect(text(cell), JSON.stringify(s)).toBe(displayed(normal));
      expect(tags(cell)).toEqual(s.includes("\n") || s.includes("\r") ? ["BR", "TD"] : ["TD"]);

      const keyRoot = html(toReadable(JSON.stringify({ [s]: "plain" }), "json").markdown);
      expect(tags(keyRoot), JSON.stringify(s)).toEqual(tags(html(toReadable(JSON.stringify({ [plain]: "plain" }), "json").markdown)));
      const key = keyRoot.querySelector("tbody td")!;
      expect(text(key), JSON.stringify(s)).toBe(s.replace(/\r\n|\r/g, "\n"));
      expect(tags(key)).toEqual(s.includes("\n") || s.includes("\r") ? ["BR", "TD"] : ["TD"]);
    }
  }, 120_000); // pure CPU; parallel suites can slow it several-fold

  it("round-trips generated strings in inline lists, inline objects and flattened columns", () => {
    for (const s of [...samples(), "a, b", "a · b", "a: b", "true", "-0.5e+3", "null"]) {
      const normal = s.replace(/\r\n|\r/g, "\n");
      const flat = html(toReadable(JSON.stringify([{ outer: { value: s } }]), "json").markdown);
      expect(text(flat.querySelector("tbody td")!), JSON.stringify(s)).toBe(displayed(normal));
      expect(flat.querySelector("thead th")?.textContent).toBe("outer.value");
      expect(tags(flat.querySelector("tbody td")!)).toEqual(/[\r\n]/.test(s) ? ["BR", "TD"] : ["TD"]);
      // Blocks and values reaching 80 characters cannot be inline (G2); their flattened
      // cells above still exercise every generated sample without a size restriction.
      const compound = displayed(s) === s && /, | · |: /.test(s) ? `"${s}"` : displayed(s);
      if (/[\r\n]/.test(s) || compound.length + 5 >= 80) continue;
      for (const [value, expected] of [[{ k: [s, "end"] }, `${compound}, end`], [{ k: { v: s } }, `v: ${compound}`]] as const) {
        const root = html(toReadable(JSON.stringify(value), "json").markdown);
        const target = root.querySelector("tbody td:nth-child(2)")!;
        expect(text(target), JSON.stringify(s)).toBe(expected);
        expect(tags(target)).toEqual(["TD"]);
        expect(root.querySelectorAll("h2, img, script, input, a:not(.header-anchor)")).toHaveLength(0);
      }
      expect(flat.querySelectorAll("img, script, input, a:not(.header-anchor)")).toHaveLength(0);
    }
  }, 120_000);

  it("keeps deliberate Markdown within a blockquote and sanitises it", () => {
    const root = html(toReadable(JSON.stringify({ description: "# Heading\n\n**Bold** <script>alert(1)</script>",
      other: "- first\n- second" }), "json").markdown);
    expect(root.querySelector("blockquote h1")?.textContent).toContain("Heading");
    expect(root.querySelector("blockquote strong")?.textContent).toBe("Bold");
    expect(root.querySelectorAll("blockquote li")).toHaveLength(2);
    expect(root.querySelector("script")).toBeNull();
  });

  it("preserves generated conversation roles, tool names, inputs and results without data-created elements", () => {
    function conversation(s: string): HTMLElement {
      return html(toReadable(JSON.stringify([
        { role: `Role ${s}`, content: "Message" },
        { role: "assistant", content: [
          { type: "tool_use", name: s, input: { value: s } },
          { type: "tool_result", content: s },
        ] },
      ]), "json").markdown);
    }
    for (const s of [...samples(), "# heading", "# heading\n\n- one\n- two", "</summary></details><img src=x onerror=alert(1)>", "```\n</details>\n```"]) {
      const root = conversation(s);
      const plain = s.replace(/[^\r\n\t ]/g, "a");
      expect(tags(root), JSON.stringify(s)).toEqual(tags(conversation(plain)));
      expect(Array.from(root.querySelectorAll("*"), e => e.tagName), JSON.stringify(s))
        .toEqual(Array.from(conversation(plain).querySelectorAll("*"), e => e.tagName));
      const normal = s.replace(/\r\n|\r/g, "\n");
      expect(text(root.querySelector("h2")!), JSON.stringify(s)).toBe(`Role ${normal}`);
      const call = root.querySelector("details")!;
      const summary = text(call.querySelector("summary")!);
      const oneLine = Array.from(normal.replace(/\n/g, " "));
      expect(summary, JSON.stringify(s)).toBe(`Tool call: ${normal} · ${oneLine.slice(0, 80).join("")}${oneLine.length > 80 ? "…" : ""}`);
      const name = call.querySelector("details tbody td:nth-child(2)") ?? call.querySelector("details h3 + p, details h3 + pre code");
      // The complete tool name also remains in generic metadata, including whitespace.
      expect(text(name!), JSON.stringify(s)).toBe(name!.tagName === "CODE" ? normal : displayed(normal));
      const input = call.querySelector("tbody td:nth-child(2)") ?? call.querySelector("h3 + p, h3 + pre code");
      expect(text(input!), JSON.stringify(s)).toBe(input!.tagName === "CODE" ? normal : displayed(normal));
      const result = Array.from(root.querySelectorAll("details")).find(e => e.querySelector(":scope > summary")?.textContent?.startsWith("Tool result"))!;
      expect((result.querySelector("pre")!.textContent ?? "").replace(/\n$/, ""), JSON.stringify(s)).toBe(normal);
      expect(tags(root.querySelector("h2")!)).toEqual(tags(conversation(plain).querySelector("h2")!));
      expect(root.querySelectorAll("img, script, input")).toHaveLength(0);
    }
  }, 120_000); // pure CPU; parallel suites can slow it several-fold

  it("preserves a long ordinary paragraph's real line breaks", () => {
    const s = "Plain ".repeat(40) + "\nnext\n\nlast";
    const root = html(toReadable(JSON.stringify({ k: s }), "json").markdown);
    expect(text(root.querySelector("h2 + pre code")!)).toBe(s);
    expect(tags(root.querySelector("h2 + pre")!)).toEqual(["CODE", "PRE"]);
  });

  it("shows plain text literally: every sample, exactly, in one block", () => {
    for (const s of [...samples(), "# a\n- [ ] b\n    code\n\n\nend", "```\nx\n```", "````\n`"]) {
      const root = html(toReadable(s, "text").markdown);
      const blocks = root.querySelectorAll("pre");
      expect(blocks, JSON.stringify(s)).toHaveLength(1);
      const lines = s.split(/\r\n|\r|\n/);
      if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
      expect((blocks[0]!.textContent ?? "").replace(/\n$/, ""), JSON.stringify(s)).toBe(lines.join("\n"));
      expect(tags(blocks[0]!), JSON.stringify(s)).toEqual(["CODE", "PRE"]);
    }
  }, 120_000); // pure CPU; parallel suites can slow it several-fold
});

describe("data cannot create structure (review of #270)", () => {
  it("keeps a lone CR inside a deep code-like string's block", () => {
    // Code-like (not Markdown-like), four levels deep so it sits in an indented list item.
    const value = { a: { b: { c: { d: "const x = 1;\n\r[click](https://evil.example) <b>bold</b>" } } } };
    const root = html(toReadable(JSON.stringify(value), "json").markdown);
    expect(root.querySelector("a[href^='https://evil']")).toBeNull();
    expect(root.querySelector("b")).toBeNull();
    expect(root.querySelector("pre")?.textContent).toContain("[click](https://evil.example)");
  });

  it("shows values below the renderer's nesting limit literally instead of dropping them", () => {
    let value: unknown = "deep leaf";
    for (let i = 0; i < 60; i++) value = { a: value };
    const root = html(toReadable(JSON.stringify(value), "json").markdown);
    expect(root.textContent).toContain("deep leaf");
  });
});

describe("generated text in YAML keys and tags, TOML strings and keys, CSV headers (#282)", () => {
  const normalise = (s: string): string => s.replace(/\r\n|\r/g, "\n");
  const clean = (root: HTMLElement): void => {
    expect(root.querySelectorAll("img, script, input, a:not(.header-anchor)")).toHaveLength(0);
  };

  it("keeps every sample a key or a tagged scalar, with no element made from data", async () => {
    await prepare("yaml");
    for (const s of samples()) {
      const plain = s.replace(/[^\r\n\t ]/g, "a");
      const key = (text: string): HTMLElement => html(toReadable(`${JSON.stringify(text)}: plain`, "yaml").markdown);
      const keyRoot = key(s);
      expect(tags(keyRoot), JSON.stringify(s)).toEqual(tags(key(plain)));
      expect(text(keyRoot.querySelector("tbody td")!), JSON.stringify(s)).toBe(normalise(s));
      clean(keyRoot);
      const tagged = html(toReadable(`k: !custom ${JSON.stringify(s)}`, "yaml").markdown);
      expect(text(tagged.querySelector("tbody td:nth-child(2)")!), JSON.stringify(s)).toBe(`!custom ${normalise(s)}`);
      clean(tagged);
    }
  }, 120_000);

  it("keeps every sample a TOML string, a TOML key or a CSV header", () => {
    for (const s of samples()) {
      const plain = s.replace(/[^\r\n\t ]/g, "a");
      const value = html(toReadable(`k = ${JSON.stringify(s)}`, "toml").markdown);
      const target = valueTarget(value)!;
      expect(text(target), JSON.stringify(s)).toBe(target.tagName === "TD" ? displayed(normalise(s)) : normalise(s));
      clean(value);
      const key = (text: string): HTMLElement => html(toReadable(`${JSON.stringify(text)} = 1`, "toml").markdown);
      expect(tags(key(s)), JSON.stringify(s)).toEqual(tags(key(plain)));
      expect(text(key(s).querySelector("tbody td")!), JSON.stringify(s)).toBe(normalise(s));
      const header = html(toReadable(`"${s.replace(/"/g, '""')}",b` + String.fromCharCode(10) + "1,2", "csv").markdown);
      expect(text(header.querySelector("thead th")!), JSON.stringify(s)).toBe(normalise(s));
      clean(header);
    }
  }, 120_000);

  it("names a CSV column without a header as column N", () => {
    const view = html(toReadable(",b" + String.fromCharCode(10) + "1,2,3", "csv").markdown);
    expect(Array.from(view.querySelectorAll("thead th"), th => th.textContent)).toEqual(["column 1", "b", "column 3"]);
  });
});

describe("prose strings keep every word (READABLE_DATA.md, Fidelity 2)", () => {
  // As the reader renders a data document: dashes and quotes stay as they are.
  const exact = createMarkdown(null, DEFAULT_SETTINGS).set({ typographer: false });
  const prose = (text: string): HTMLElement => html(toReadable(JSON.stringify([{ role: "user", content: text }, { role: "assistant", content: "ok" }]), "json").markdown, exact).querySelector("blockquote")!;
  const shown = (text: string): string => prose(text).textContent!.trim();

  it.each([
    ["a generic type and a placeholder", "Expected Map<string, User> but got <null>\nat foo"],
    ["command usage", "Usage: tool <file> [options]\n    --out <dir>"],
    ["a line that is only a tag", "<task>\nFix the <title> tag\n</task>"],
    ["a comment", "<!-- keep this -->\nhello"],
    ["entities", "a &lt;b&gt; &copy; &#65; AT&T"],
    ["a placeholder in braces", "Dear {name}"],
    ["a shell variable", "cd ${HOME}"],
    ["an object on its own line", 'The result:\n{"ok":true}'],
    ["an object with spaces inside its braces", '{ "answer": 42 }'],
    ["such an object after words", 'Result: { "x": 1 }'],
    ["an object with an odd quote", '{"size":5","b":2}'],
    ["a placeholder in a web address", "GET https://example.test/users/{id}"],
    ["an optional placeholder in a web address", "List users:\nGET https://api.example.com/users[/{id}]"],
    ["placeholders in the brackets of a web address", "GET https://e.x/a?f[{id}]=1 and https://e.x/a[<id>] or https://e.x/a[&lt;]"],
    ["empty braces", "{ }"],
    ["a log line that looks like a link definition", "[ERROR]: timeout"],
    ["log lines that look like definitions", "[ERROR]: timeout\n[WARN]: slow (2)\n[INFO]:\ndone after [ERROR]"],
    ["log lines that name a file", "[ERROR]: timeout\n[FILE]: config.yaml"],
    ["a definition after text, with a tag in its address", "see [a]\n[a]: https://a.test/<b>x</b>?p=1&lt;2"],
    ["a mail address in angle brackets", "By Ann <ann@example.test>, <b@c..>"],
    ["a C++ name that looks like an autolink", "vector<std::string>"],
    ["a tag right after a web address", "<loc>https://example.test/a?b=1</loc>"],
    ["a tag after a tab", "Usage:\n\t<dir>"],
    ["a dollar amount beside a placeholder", "costs $5 for <name> and $6"],
    ["a backtick that opens nothing", "a ` <b>"],
  ])("shows %s exactly", (_, text) => {
    const lines = (s: string): string[] => s.split("\n").map(line => line.trim());
    expect(lines(shown(text))).toEqual(lines(text));
  });

  it("does not escape code or maths a second time", () => {
    const root = prose("Use `Vec<T>` and ``a ` <b>``.\n\n```html\n<p>&amp;</p>\n```\n\n- item\n\n  ~~~\n  <in list>\n  ~~~\n\n      <indented> {x}\n\n> ```\n> <quoted>\n> ```\n\n\t<tabbed>");
    expect(Array.from(root.querySelectorAll("code"), e => e.textContent!.trim()))
      .toEqual(["Vec<T>", "a ` <b>", "<p>&amp;</p>", "<in list>", "<indented> {x}", "<quoted>", "<tabbed>"]);
    expect(root.querySelector("p")!.textContent).toBe("Use Vec<T> and a ` <b>.");
    const maths = prose("So $x<y$ and\n\n$$\na<b\n$$");
    expect(maths.querySelectorAll(".katex")).toHaveLength(2);
    expect(maths.querySelector(".katex-error")).toBeNull();
    expect(maths.textContent).not.toContain("&lt;");
  });

  it("keeps text beside and after an equation", () => {
    const after = "Expected Map<string, User> but got <null> at /users/{id}.";
    for (const equation of ["$$E=mc^2$$.", "$$E=mc^2$$ ", "$$\na<b\n$$ where <name> is {x}", "- $$\n  a\n  $$ <name>", "> $$a$$ <name>\n> and <b>"]) {
      const root = prose(`Energy is\n\n${equation}\n\n${after}`);
      expect(root.querySelectorAll(".katex")).toHaveLength(1);
      expect(root.querySelector(".katex-error")).toBeNull();
      expect(root.textContent).toContain(after);
      for (const word of equation.match(/<\w+>|\{x\}/g) ?? []) expect(root.textContent).toContain(word);
      expect(root.textContent).not.toContain("\\");
    }
  });

  it("keeps the Markdown: emphasis, lists, tables, links and used definitions", () => {
    const root = prose("**Bold** [site](https://a.test/x?a=1&amp;b=2) <https://b.test> [ref][1]\n\n1. one\n2. two\n\n| `a|b` | c |\n| --- | --- |\n| <x> | `<y>` |\n\n[1]: https://c.test");
    expect(root.querySelector("strong")?.textContent).toBe("Bold");
    expect(root.querySelectorAll("ol li")).toHaveLength(2);
    expect(Array.from(root.querySelectorAll("a"), a => a.getAttribute("href"))).toEqual(["https://a.test/x?a=1&b=2", "https://b.test", "https://c.test"]);
    const table = prose("| k | v |\n| --- | --- |\n| <x> | `<y>` |\n| a ` b | <z> ` |");
    expect(Array.from(table.querySelectorAll("td"), td => td.textContent)).toEqual(["<x>", "<y>", "a ` b", "<z> `"]);
  });

  it("keeps an inline link with a title, a relative target, brackets or parentheses", () => {
    for (const [target, href, title] of [
      ['https://a.test/?a=1&amp;b=2 "Title"', "https://a.test/?a=1&b=2", "Title"],
      ["https://a.test/a_(b)?x=1&amp;y=2", "https://a.test/a_(b)?x=1&y=2"],
      ["guide.md?a=1&amp;b=2#part", "guide.md?a=1&b=2#part"],
      ["<my notes.md?a=1&amp;b=2> 'T <b>'", "my%20notes.md?a=1&b=2", "T <b>"],
      ["/users/{id} (T &amp;)", "/users/%7Bid%7D", "T &amp;"],
    ]) {
      const root = prose(`See [the <docs>](${target}), a <b> and [https://b.test](${target}) &lt;.`);
      const links = [...root.querySelectorAll("a")];
      expect(links.map(a => a.getAttribute("href")), target).toEqual([href, href]);
      expect(links.map(a => a.title), target).toEqual([title ?? "", title ?? ""]);
      expect(root.textContent!.trim(), target).toBe("See the <docs>, a <b> and https://b.test &lt;.");
    }
    expect(prose("![a](https://a.test/?x&amp;y 'T')").querySelector("img")?.title).toBe("T");
    expect(prose("![a [b](c)](d.png?x&amp;y)").querySelector("img")?.dataset.localSrc).toBe("d.png?x&y");
  });

  it.each([
    "foo](a?b&amp;c)", "arr[0](a &amp; b)", "[x](javascript:a&amp;b)", "\\[x](a&amp;b)", "[x](a&amp;b", '[x](a&amp;b "t)', "[see https://a.test/x] y](a&amp;b)",
    '![a](b "[c") y](a&amp;b)',
  ])("escapes what only looks like a link: %s", text => {
    expect(prose(text).querySelector('a:not([href="https://a.test/x"])')).toBeNull();
    expect(shown(text)).toBe(text.replace("\\", "").replace(/^!.*?\) /, ""));
  });

  it("links a web address with a placeholder in brackets as written", () => {
    const hrefs = (text: string) => Array.from(prose(text).querySelectorAll("a"), a => a.getAttribute("href"));
    expect(hrefs("GET https://e.x/a?f[{id}]=1 and https://e.x/users[/{id}].")).toEqual(["https://e.x/a?f%5B%7Bid%7D%5D=1", "https://e.x/users%5B/%7Bid%7D%5D"]);
    expect(hrefs("https://e.x/a[<id>]")).toEqual(["https://e.x/a"]);
  });

  it("keeps a tag in the target of a link that a note or a heading takes apart", () => {
    for (const [text, rest] of [["Note^[see](x<tool>)", "(x<tool>)"], ["See [note\n===\n](x<tool>)", "](x<tool>)"]] as const) {
      expect(shown(text), text).toContain(rest);
    }
    expect(prose("[path](logs\\\n<tool>) ends").querySelector("a")!.getAttribute("href")).toBe("logs%5C%0A%3Ctool%3E");
    const link = prose("[see](x<tool>&amp;y\\<b) <b>").querySelector("a")!;
    expect(link.getAttribute("href")).toBe("x%3Ctool%3E&y%3Cb");
    expect(prose("[see](<a/b c.md>)").querySelector("a")!.getAttribute("href")).toBe("a/b%20c.md");
  });

  it("shows a tag in place of a target as text, and a link around a link", () => {
    for (const tag of ["<b>", "</b>", "<br/>", "<img src=x.png>", "<a href=./x.md>"]) {
      expect(toReadable(JSON.stringify([{ role: "user", content: `[ERROR](${tag})` }, { role: "assistant", content: "ok" }]), "json").markdown, tag).toContain(`[ERROR](&lt;${tag.slice(1)})`);
    }
    expect(shown("[a [b](c) d](e&amp;f)")).toBe("[a b d](e&amp;f)");
  });

  it("shows lines such as [Host]: name after a blank line too, unless the text uses one as a link", () => {
    const report = "[Host]: db.internal\n[User]: ann\n[Status]: failed";
    expect(shown(`Crash report\n\n${report}`)).toBe(`Crash report\n${report}`);
    expect(shown(`Crash report: [see](https://a.test)\n\n${report}`)).toContain(report);
    expect(prose(`Crash on [Host].\n\n${report}`).querySelector("a")?.getAttribute("href")).toBe("db.internal");
  });

  it("reads the address of a definition as any document does", () => {
    const root = prose("![editor][img], [badge] and [docs]\n\n[img]: https://img.test/b?style=flat&amp;logo=ts \"Editor\"\n[unused]: <https://u.test/?a=1&amp;b=2> 'x'\n[badge]: https://b.test/?a=1&amp;b=2\n[docs]: https://docs.test/a<b");
    expect(Array.from(root.querySelectorAll("a"), a => a.getAttribute("href"))).toEqual(["https://b.test/?a=1&b=2", "https://docs.test/a%3Cb"]);
    expect(root.querySelector("img")?.title).toBe("Editor");
    expect(root.textContent!.trim()).toBe(", badge and docs");
    // The text after the definitions is prose again.
    expect(shown("[w]: https://w.test/a_(b)\n[a]: https://a.test/?x&amp;y\n&lt;tag> <b>[a]</b> {x}")).toBe("&lt;tag> <b>a</b> {x}");
    // What only looks like a definition is text: a link the renderer refuses, no label, a word too many.
    for (const line of ["[x]: javascript:<b>1</b>", "[ ]: <b>", "[x]: https://a.test/(<b>", "[x]: https://a.test/?a&lt;b <b>", "[x]: a.b '<b>' {c}"]) {
      expect(shown(`[a]\n\n[a]: ./a.md\n${line}`), line).toBe(`a\n${line}`);
    }
  });

  it("keeps reference links and badges, whatever stands beside their definitions", () => {
    const links = (text: string): (string | null)[] => Array.from(prose(text).querySelectorAll("a, img"), e => e.getAttribute("href") ?? e.getAttribute("src"));
    expect(links("See [a][a].\n\n[unused]: https://u.test\n[a]: https://a.test")).toEqual(["https://a.test"]);
    expect(links("Read the [guide][guide]: it helps.\n\n[guide]: ./guide.md\n[b]: https://b.test\n\n[b]")).toEqual(["./guide.md", "https://b.test"]);
    expect(links("[Big\n Label] and [MIT][license] and [c]\n\n[big label]: https://a.test\n[license]: license\n[c]: #part")).toEqual(["https://a.test", "license", "#part"]);
    expect(links("[Build\nStatus] and [the docs][The\n docs]\n\n[build status]: https://ci.test\n\n[the docs]: docs")).toEqual(["https://ci.test", "docs"]);
    const badges = "# pkg\n\n[![npm][npm-image]][npm-url] [![ci][ci-image]][ci-url]\n\n<!-- badges -->\n[npm-image]: https://img.test/npm.svg\n[npm-url]: https://npm.test/pkg\n[old-url]: https://old.test\n[ci-image]: https://img.test/ci.svg \"CI\"\n[ci-url]: https://ci.test/pkg\n<!-- end -->";
    const root = prose(badges);
    expect(Array.from(root.querySelectorAll("p > a"), a => a.getAttribute("href"))).toEqual(["https://npm.test/pkg", "https://ci.test/pkg"]);
    expect(root.querySelectorAll("p > a > img")).toHaveLength(2);
    expect(root.textContent).not.toContain("]:");
  });

  it("shows a callout's title as written, and its body as Markdown", () => {
    const titles = (text: string): string[] => Array.from(prose(text).querySelectorAll(".callout-title"), e => e.textContent!);
    expect(titles("::: warning Use <tool> &amp; {x} now\n<b> **y**\n:::")).toEqual(["Use <tool> &amp; {x} now"]);
    expect(titles("Before\n:::note Fix {name}\ny\n:::")).toEqual(["Fix {name}"]);
    expect(shown("::: warning Use <tool>\n<b> **y** {z}\n:::")).toContain("<b> y {z}");
    expect(shown("::: other <x> {y}")).toBe("::: other <x> {y}");
  });

  it("creates no element from HTML in the text", () => {
    const root = prose("<img src=x onerror=alert(1)> <b>x</b> <details><summary>s</summary>\n\n<style>p{}</style> [x](javascript:alert(1))");
    expect(root.querySelectorAll("img, b, details, summary, style, a")).toHaveLength(0);
    expect(root.textContent).toContain("<img src=x onerror=alert(1)> <b>x</b>");
  });

  it("loses no word of generated prose", () => {
    let seed = 0x1eed;
    const random = (n: number): number => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return (seed >>> 8) % n; };
    const pieces = ["<W>", "</W>", "<!--W-->", "{W}", '{"W":1}', "[W]", "`", "``", "`W`", "\n```\n", "\\", "|", "\n", "\n", "\n\n", "    ", "  ", "\n- ", "\n1. ",
      "\n> ", "\n# ", "\n\n[W]: W\n", '{ "W": 1 }', "\n::: tip <W> {W}\n", "W", " ", "&W;", "**", "**W**", "\n\n| W | <W> |\n|---|---|\n| <W> | W |\n\n", "\t", "https://W.test/x", "<https://W.test>", "<a href=W>"];
    for (let i = 0; i < 1500; i++) {
      const words: string[] = [];
      let s = "";
      for (let j = 0, length = 2 + random(10); j < length; j++) s += pieces[random(pieces.length)]!.replace(/W/g, () => { words.push(`w${words.length}q`); return words[words.length - 1]!; });
      if (/`{3,}[ \t]*\S/.test(s)) continue; // words on a fence's own line are its language
      const text = prose(`start ${s}`).textContent!;
      expect(words.filter(word => !text.includes(word)), JSON.stringify(s)).toEqual([]);
    }
  }, 60_000);

  it("takes time in proportion to the text", () => {
    for (const s of ["https://a[{b}", "[{b}", "{b}", "- ", "> ", "`a ``b ", "$x ", "$$ ", "<a ", "{ \"", "<a@", "[a]:\n", "][a", ":::note }\n", "<!-- -->\n[a]: #a\n", "[a]: ", "\\", "{a", "1. ", "https://a.test/<", "|-", "\t", "`\n", "- a\n", "|-|\n", " - ```\n", "[^a] [^a]: \n", "](a", "[a](b", "[a](<b", '[a](b "', "[a](b 'c", "https://a[", "[", "![a]("]) {
      const started = performance.now();
      toReadable(JSON.stringify({ description: s.repeat(200_000 / s.length) }), "json");
      toReadable(JSON.stringify({ description: `https://a.test/${s.repeat(200_000 / s.length)}<` }), "json");
      expect(performance.now() - started, JSON.stringify(s)).toBeLessThan(5_000);
    }
  }, 60_000);

  it("leaves dashes and quotes alone in the reader", async () => {
    const view = toReadable(JSON.stringify({ description: 'Run:\n--out "x" ... (c)' }), "json").markdown;
    const { document: shownDocument } = await renderReaderDocument(view, DEFAULT_SETTINGS, "a.json", undefined, { data: true });
    expect(shownDocument.querySelector("blockquote")!.textContent!.trim()).toBe('Run:\n--out "x" ... (c)');
  });
});
