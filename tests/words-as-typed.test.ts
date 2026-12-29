import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS } from "../src/app/settings";
import { createMarkdown, renderMarkdown } from "../src/render/markdown";

const page = (source: string): HTMLElement => {
  const root = document.createElement("div");
  root.innerHTML = renderMarkdown(createMarkdown(null, DEFAULT_SETTINGS), source).html;
  return root;
};
const words = (source: string): string => page(source).textContent!.replace(/\s+/g, " ").trim();

describe("words that have to be typed again stay as typed", () => {
  it.each([
    "--verbose: talk more", "Use --all, (--foo) or key=--value", "Open ../docs/a.md, then cd ../..", "main..HEAD and main...dev",
    "for 0..n, 1..10", "{...props} and ...rest", "C++-style, g++-12, A+-rated", "a,,b", "...and so on", "+----+------+", "a+-b",
  ])("%j", source => expect(words(source)).toBe(source));

  it("bold and quoted options too", () => {
    expect(words("**--all** and _--x_, <b>--all</b>")).toBe("--all and --x, --all");
    expect(words("| a |\n|---|\n| --watch |")).toBe("a --watch");
    expect(words("say \"--baz\" now")).toBe("say “--baz” now");
  });

  it.each([
    ["it's a---b... 1--2 yes -- no", "it’s a—b… 1–2 yes – no"], ["wait... and (...)", "wait… and (…)"], ["+-5%, 3 +- 1, 5+-1, a +- b", "±5%, 3 ± 1, 5±1, a ± b"],
    ["He left--finally.", "He left–finally."], ["He left--\nfinally", "He left– finally"], ["**Bold**--text--*it*, `code`--x", "Bold–text–it, code–x"],
    ["\"Yes\"--he said", "“Yes”–he said"], ["$5--$10, 10°--20°", "$5–$10, 10°–20°"], ["<b>x</b>--y, a--`b`", "x–y, a–b"], ["हिन्दी--भाषा", "हिन्दी–भाषा"], ["等等...然后", "等等…然后"], ["pp. 10--12", "pp. 10–12"], ["end...", "end…"],
  ])("still sets %j", (source, expected) => expect(words(source)).toBe(expected));
});

describe("placeholders in angle brackets", () => {
  it.each([
    "git push <remote> <branch>. Replace <your-name>", "ssh <user>@<host>", "POST /users/<id>/posts", "Array<T>, Promise<void>, Map<String, List<Foo>>",
    "#include <vector> x", "removed <Foo> component", "tool [options] <input> <output>", "Removed the </Foo> tag", "if a<b and c>d", "a <file_name> b", "<path> and <text> and <image2>",
    "cp <source> <destination>", "git rebase --onto <base> <branch>", "tool <option> <param> <link> <image> <head>", "- [ ] Set the <label> text".slice(6), "<your-name>",
  ])("%j keeps its words", source => {
    const typed = source.replace(/^#/, "\\#");
    expect(words(typed)).toBe(source);
    expect(page(typed).querySelector("input, b, foo")).toBeNull();
  });

  it.each(["details", "dialog", "svg", "b", "s", "a", "h2", "table", "code", "sup", "button", "div", "center"])("a mention of <%s> does not swallow what follows", tag => {
    const root = page(`Notes on <${tag}>.\n\n## Rest\n\nAll the **rest**.`);
    expect(root.querySelector("p")!.textContent).toBe(`Notes on <${tag}>.`);
    expect(root.querySelector(":scope > h2")!.textContent).toBe("Rest");
    expect(root.querySelector(":scope > p strong")!.textContent).toBe("rest");
  });

  it("leaves markup alone: closed, with attributes, in HTML blocks, across paragraphs, in drawings", () => {
    expect(page("a <b>bold</b> <sub>2</sub> <kbd>K</kbd><br>x").querySelectorAll("b, sub, kbd, br")).toHaveLength(4);
    expect(page("<b>one\n\ntwo</b>").querySelector("b")).not.toBeNull();
    expect(words("one <b>two\n\nthree</b> four")).toBe("one two three four");
    expect(words("<think>a</think> b <answer>c</answer>")).toBe("a b c");
    expect(page("Text <a name=\"top\"> here\n\nMore").textContent).not.toContain("name=");
    expect(page("<details>\n<summary>S</summary>\n\nBody with <details> named\n\n</details>\n\nAfter").querySelector(":scope > p")!.textContent).toBe("After");
    expect(page("Icon <svg width=\"9\"><g><path d=\"M0 0\"/></g></svg> end").querySelector("svg g path")).not.toBeNull();
    expect(words("A <Icon name=\"x\"/> b")).toBe("A b");
  });

  it("leaves what goes without a closing tag where it belongs", () => {
    expect(words("Pick <select><option>a<option>b</select> x")).not.toContain("<");
    expect(page("Text <table><tr><td>a<td>b</table> x").querySelectorAll("td")).toHaveLength(2);
    expect(words("<my-box>\n\ninner\n\n</my-box>")).toBe("inner");
    expect(words("Use Array<T> here.\n\n```html\n<svg width=\"1\">\n```\n\n<svg width=\"1\"><path d=\"M0 0\"/></svg>\n\nAnd <remote>.")).toContain("Array<T> here.");
  });

  it("a mention of <svg> or <table> hides nothing after it", () => {
    for (const source of ["Use <svg> icons.\n\nThen run git push <remote>.", "The <table> element holds <tr> and <td> cells.", "Supports <math>, Array<T>.", "Use <select> with <option>."]) {
      expect(words(source)).toBe(source.replace(/\s+/g, " "));
    }
    expect(page("<!-- <details> -->\n\n1. Step <details>\n\n   body\n\n   </details>").querySelector("details")).not.toBeNull();
  });

  it("a tick box written by hand stays one", () => {
    expect(page("Done: <input checked disabled> x").querySelectorAll("input")).toHaveLength(1);
    expect(words("tool <input file> x")).toBe("tool <input file> x");
  });

  it("a task keeps its label", () => {
    const root = page("- [ ] Set the <label> text");
    expect(root.querySelector("li > label > input[type=checkbox], li label input[type=checkbox]")).not.toBeNull();
    expect(root.querySelector("li")!.textContent!.trim()).toBe("Set the <label> text");
  });

  it("a heading keeps GitHub's id, which leaves the tag out", () => {
    expect(page("## Use <remote>").querySelector("h2")!.getAttribute("data-github-slug")).toBe("use-");
  });

  it("nothing in them runs", () => {
    const root = page("<img src=x onerror=alert(1)> <x onclick=alert(1)> <script>alert(1)</script> <remote onload>");
    expect(root.querySelector("[onerror], [onclick], [onload], script")).toBeNull();
  });

  it("takes time in step with the length", () => {
    for (const piece of ["<a><b>", "<x> ", "</x> ", "<b> ", "<b>\n\n", "<div>\n\n<b> x\n\n", "^[a", "^[ab-", "^[1,", "x^[a-", "a--", "wait..."]) {
      const md = createMarkdown(null, DEFAULT_SETTINGS);
      const started = performance.now();
      renderMarkdown(md, piece.repeat(1_500));
      expect(performance.now() - started, piece).toBeLessThan(5_000);
    }
  }, 60_000);
});

describe("a caret before a bracket", () => {
  it.each(["The regex ^[a-z]+$ matches", "ended in 1945.^[1]", "Use ^[A-Z][a-z]*$ first", "^[0-9]{3}", "not ^[^/]+ there", "x^[2,3] y"])(
    "%j is no note", source => expect(words(source)).toBe(source));
  it("a note in words stays one", () => {
    for (const note of ["See the appendix.", "pre-war", "ibid.", "Smith (2001), p. 4", "1984", "https://example.com/a-zebra", "data-zone rules apply", "https://example.com/report/2010-9"]) {
      const root = page(`Text^[${note}] goes on`);
      expect(root.querySelector(".footnotes")!.textContent, note).toContain(note);
    }
    for (const source of ["**Term^[ibid.]**", "Really^[ibid.]?", "**Term ^[Smith2001]** rest", "Really ^[ibid.]?", "text ^[ibid.][^1]\n\n[^1]: One", "**术语 ^[见附录一]** 后", "4 ^[0-9 months] x", "x^[ibid.][^1]\n\n[^1]: One", "x^[$\\alpha$ is the rate.]", "x^[\\*Not significant.]", "x^[`\\d` matches a digit]"]) {
      expect(page(source).querySelector(".footnotes"), source).not.toBeNull();
    }
  });
});
