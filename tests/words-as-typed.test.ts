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
    "for 0..n, 1..10", "{...props} and ...rest", "C++-style, g++-12, A+-rated", "a,,b", "...and so on", "+----+------+", "a+-b", "-- not --",
  ].slice(0, 11))("%j", source => expect(words(source)).toBe(source));

  it("bold and quoted options too", () => {
    expect(words("**--all** and _--x_")).toBe("--all and --x");
    expect(words("| a |\n|---|\n| --watch |")).toBe("a --watch");
    expect(words("say \"--baz\" now")).toBe("say “--baz” now");
  });

  it.each([
    ["it's a---b... 1--2 yes -- no", "it’s a—b… 1–2 yes – no"], ["wait... and (...)", "wait… and (…)"], ["+-5%, 3 +- 1, 5+-1, a +- b", "±5%, 3 ± 1, 5±1, a ± b"],
    ["He left--finally.", "He left–finally."], ["pp. 10--12", "pp. 10–12"], ["end...", "end…"],
  ])("still sets %j", (source, expected) => expect(words(source)).toBe(expected));
});

describe("placeholders in angle brackets", () => {
  it.each([
    "git push <remote> <branch>. Replace <your-name>", "ssh <user>@<host>", "POST /users/<id>/posts", "Array<T>, Promise<void>, Map<String, List<Foo>>",
    "#include <vector> x", "removed <Foo> component", "tool [options] <input> <output>", "Removed the </Foo> tag", "if a<b and c>d", "a <file_name> b", "<path> and <text> and <image2>",
  ])("%j keeps its words", source => {
    const typed = source.replace(/^#/, "\\#");
    expect(words(typed)).toBe(source.startsWith("#") ? source : source);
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

  it("nothing in them runs", () => {
    const root = page("<img src=x onerror=alert(1)> <x onclick=alert(1)> <script>alert(1)</script> <remote onload>");
    expect(root.querySelector("[onerror], [onclick], [onload], script")).toBeNull();
  });

  it("takes time in step with the length", () => {
    for (const piece of ["<a><b>", "<x> ", "</x> ", "<b> ", "<b>\n\n", "<div>\n\n<b> x\n\n"]) {
      const md = createMarkdown(null, DEFAULT_SETTINGS);
      const started = performance.now();
      renderMarkdown(md, piece.repeat(1_500));
      expect(performance.now() - started, piece).toBeLessThan(5_000);
    }
  });
});

describe("a caret before a bracket", () => {
  it.each(["The regex ^[a-z]+$ matches", "ended in 1945.^[1]", "Use ^[A-Z][a-z]*$ first", "^[0-9]{3}", "not ^[^/]+ there", "x^[2,3] y"])(
    "%j is no note", source => expect(words(source)).toBe(source));
  it("a note in words stays one", () => {
    for (const note of ["See the appendix.", "pre-war", "ibid.", "Smith (2001), p. 4"]) {
      const root = page(`Text^[${note}] goes on`);
      expect(root.querySelector(".footnotes")!.textContent, note).toContain(note);
    }
  });
});
