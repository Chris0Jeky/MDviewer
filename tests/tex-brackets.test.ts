import { describe, expect, it } from "vitest";
import { createMarkdown, renderMarkdown } from "../src/render/markdown";
import { parseActionable } from "../src/render/actionable";
import { cellText, escapeText, proseLines } from "../src/data/escape";
import { toReadable } from "../src/data";
import { DEFAULT_SETTINGS } from "../src/app/settings";

const md = createMarkdown(null, DEFAULT_SETTINGS);
type Tokens = ReturnType<typeof md.parse>;
/** Every formula as `(tex)` in a line or `[tex]` on its own, in order. */
const math = (text: string): string[] => {
  const visit = (tokens: Tokens): string[] => tokens.flatMap(token => token.type === "math_inline" ? [`(${token.content.trim()})`]
    : token.type === "math_block" ? [`[${token.content.trim()}]`] : visit(token.children ?? []));
  return visit(md.parse(text, {}));
};
const page = (text: string): HTMLElement => {
  const root = document.createElement("div");
  root.innerHTML = renderMarkdown(md, text).html;
  return root;
};

describe("math between \\( \\) and \\[ \\]", () => {
  it.each([
    ["The \\(a_1\\) and \\(b_1\\) of it.", ["(a_1)", "(b_1)"]],
    ["\\(x\\), \\( n \\), \\(0\\), \\((a, b)\\), \\(f(x)\\), \\(PQ\\)", ["(x)", "(n)", "(0)", "((a, b))", "(f(x))", "(PQ)"]],
    ["\\(\\text{speed of light} = c\\) and \\(\\{1, 2\\}\\)", ["(\\text{speed of light} = c)", "(\\{1, 2\\})"]],
    ["| \\(x^2\\) | b |\n|---|---|\n| \\(\\alpha\\) | c |", ["(x^2)", "(\\alpha)"]],
    ["# On \\(L^p\\) spaces", ["(L^p)"]],
    ["[see \\(x\\)](a.md)", ["(x)"]],
    ["wrapped \\(a +\nb\\) here", ["(a +\nb)"]],
    ["\\[ E = mc^2 \\]", ["[E = mc^2]"]],
    ["\\[\n\\frac{a}{b}\n\\]", ["[\\frac{a}{b}]"]],
    ["\\[\n\\begin{aligned}\na &= b \\\\[4pt]\nc &= d\n\\end{aligned}\n\\]", ["[\\begin{aligned}\na &= b \\\\[4pt]\nc &= d\n\\end{aligned}]"]],
    ["\\[ \\sum_i x_i\n  = 1 \\]", ["[\\sum_i x_i\n= 1]"]],
    ["\\[\nx\n\\]", ["[x]"]],
    ["Then\n\\[\nx = 1\n\\]\nholds.", ["[x = 1]"]],
    ["so \\[ a = b \\] holds", ["[a = b]"]],
    ["1. **Step:**\n   \\[\n   x = 1\n   \\]\n2. Next", ["[x = 1]"]],
    ["> \\[\n> x = 1\n> \\]", ["[x = 1]"]],
    ["a \\\\(b\\\\) \\(x\\)", ["(x)"]],
  ])("reads %j", (text, expected) => {
    expect(math(text)).toEqual(expected);
  });

  it.each([
    "\\[1\\] Smith, J. (2020).", "\\[1\\]", "\\[1, 2\\] and \\[1-3\\]", "\\[x\\] done", "\\[ \\] open", "\\[TODO\\] later", "\\[a\\]",
    "\\[optional\\]", "\\[\\^1\\]", "\\[^1\\]", "\\[!NOTE\\]", "\\[C++\\]", "\\[--out=FILE\\]", "\\[key=value\\]", "\\[my_var\\]",
    "\\[words\\](https://example.com)", "\\[a = b\\](https://example.com)", "\\[\nsome prose here\n\\]", "\\[\n{ \"a\": 1 }\n\\]",
    "\\(see below\\)", "\\(Hello\\!\\)", "\\( -name a.md -o -name b.md \\)", "\\(optional\\)", "\\(c\\) 2026 Example", "\\(\\d+\\)", "\\(C:\\Users\\me\\)", "\\(https://a.b\\)", "\\(`x`\\)",
    "\\(x", "x\\)", "\\(\\)", "\\[\nx = 1\n\ny\\]", "\\\\(x\\\\)", "`\\(x\\)`", "    \\[ x = 1 \\]", "```\n\\[ x = 1 \\]\n```",
  ])("leaves %j to Markdown", text => {
    expect(math(text)).toEqual([]);
  });

  it("shows the formula, and the words around it as they were", () => {
    const root = page("Let \\(a_1 * b_1\\) and \\(a_2 * b_2\\) be *given*.\n\n\\[ x = 1 \\]");
    expect(root.querySelectorAll(".katex")).toHaveLength(3);
    expect(root.querySelectorAll(".katex-display")).toHaveLength(1);
    expect(root.querySelectorAll(".katex-error")).toHaveLength(0);
    expect([...root.querySelectorAll("em")].map(em => em.textContent)).toEqual(["given"]);
    expect(page("\\[1\\] Smith").textContent).toBe("[1] Smith\n");
  });

  it("keeps the line numbers of what follows, and controls out of a formula", () => {
    const text = "\\[\nx = 1\n\\]\n\n- [ ] after\n\n\\[\ny ::\n\\]\n";
    const task = md.parse(text, {}).find(token => token.type === "list_item_open");
    expect(task?.map?.[0]).toBe(4);
    expect(parseActionable(text).controls.map(control => control.line)).toEqual([5]);
  });

  it("never reads a data value as a formula", () => {
    const values = ["(x)", "[a = b]", "(a_1) [x^2 = 1]", "[\nx\n]", "f(x", "y) = z", "[1\n2]", "\\(x\\)", "(12)", "[a  =  b]", "(\\alpha)", "["];
    for (const value of [...values, values.join(" "), values.join("")]) {
      for (const escaped of [escapeText(value), cellText(value), `${cellText(value)}, ${cellText("x) y] = 1")}`]) {
        expect(math(escaped), escaped).toEqual([]);
      }
      expect(page(escapeText(value)).textContent?.trimEnd(), value).toBe(value.replace(/ $/, ""));
    }
  });

  it.each([
    ["in \\(x_{1}\\) and \\(a<b\\) of <it>", ["(x_{1})", "(a<b)"]],
    ["\\[\nx_{1}\n+ y_{2}\n- <z>\n\\]\nand {this}", ["[x_{1}\n+ y_{2}\n- <z>]"]],
    ["1. a\n   \\[\n   x_{1} = 1\n   \\]\n2. b {c}", ["[x_{1} = 1]"]],
    ["> \\[\n> x_{1} = 1\n> \\]\n\nb {c}", ["[x_{1} = 1]"]],
    ["so \\[ x_{1} = 1 \\] and {c}", ["[x_{1} = 1]"]],
    ["\\[ x_{1} = 1 \\]\n{c}", ["[x_{1} = 1]"]],
  ])("keeps the formulas of a message in a chat log: %j", (text, expected) => {
    const lines = proseLines(text).join("\n");
    expect(math(lines)).toEqual(expected);
    const braces = /\{[a-z]+\}|<it>/.exec(text)?.[0];
    if (braces) expect(page(lines).textContent).toContain(braces);
  });

  it("shows them in the readable view of a chat log", () => {
    const log = [["user", "Solve \\(x^2 = 4\\)."], ["assistant", "So\n\\[\nx = \\pm 2\n\\]\n(see {a})."]]
      .map(([role, content]) => JSON.stringify({ role, content })).join("\n");
    const root = page(toReadable(log, "jsonl").markdown);
    expect(root.querySelectorAll(".katex")).toHaveLength(2);
    expect(root.querySelectorAll(".katex-display")).toHaveLength(1);
    expect(root.textContent).toContain("(see {a}).");
  });

  it("takes time in step with the length, also where nothing closes", () => {
    for (const piece of ["\\(a ", "\\[a = ", "\\(a \\] ", "\\[\n", "\\[a\nb\n"]) {
      const started = performance.now();
      md.parse(piece.repeat(40_000), {});
      expect(performance.now() - started, piece).toBeLessThan(4_000);
    }
  });
});
