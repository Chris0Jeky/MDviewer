import { describe, expect, it } from "vitest";
import { createMarkdown, renderMarkdown } from "../src/render/markdown";
import { parseActionable } from "../src/render/actionable";
import { cellText, escapeText, proseLines } from "../src/data/escape";
import { toReadable } from "../src/data";
import { headingText, retargetSectionLinks, retargetTocLinks } from "../src/render/buildSource";
import { renderReaderDocument } from "../src/desktop/render";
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
    ["\\(x^2\\), \\(x\\), \\( n \\), \\(0\\), \\((a, b)\\), \\(f(x)\\), \\(PQ\\), \\(ABCD\\)", ["(x^2)", "(x)", "(n)", "(0)", "((a, b))", "(f(x))", "(PQ)", "(ABCD)"]],
    ["\\(x_{train}\\), \\(N_{total} = 5\\), \\(softmax(x_i)\\), \\(e^{-t}\\)", ["(x_{train})", "(N_{total} = 5)", "(softmax(x_i))", "(e^{-t})"]],
    ["\\(\\alpha\\): \\(dy/dx\\), \\[ a/b = c \\]", ["(\\alpha)", "(dy/dx)", "[a/b = c]"]],
    ["\\(x ≤ b\\), \\(α = 0.05\\), \\(x ∈ A\\), \\(A:\\Omega\\)", ["(x ≤ b)", "(α = 0.05)", "(x ∈ A)", "(A:\\Omega)"]],
    ["\\[ x_i \\]", ["[x_i]"]],
    ["- \\(n\\): size\n- \\(\\alpha\\): rate", ["(n)", "(\\alpha)"]],
    ["\\(n = 5\\), \\(a < b\\), \\(a + b\\)", ["(n = 5)", "(a < b)", "(a + b)"]],
    ["\\(\\text{speed of light} = c\\) and \\(\\{1, 2\\}\\)", ["(\\text{speed of light} = c)", "(\\{1, 2\\})"]],
    ["\\(f:\\mathbb{R}\\to\\mathbb{R}\\) \\(x \\in X:\\phi(x)\\)", ["(f:\\mathbb{R}\\to\\mathbb{R})", "(x \\in X:\\phi(x))"]],
    ["| \\(x^2\\) | b |\n|---|---|\n| \\(\\alpha\\) | c |", ["(x^2)", "(\\alpha)"]],
    ["# On \\(L^p\\) spaces", ["(L^p)"]],
    ["[see \\(x^2\\)](a.md)", ["(x^2)"]],
    ["wrapped \\(a +\nb\\) here", ["(a +\nb)"]],
    ["\\[ E = mc^2 \\]", ["[E = mc^2]"]],
    ["\\[E=mc^2\\]", ["[E=mc^2]"]],
    ["\\[ |x| = 1 \\]\n\n\\[ x = |y| \\]\n\n\\[ n! = 6 \\]\n\n\\[ a - b \\]\n\n\\[ 2x - 1 \\]", ["[|x| = 1]", "[x = |y|]", "[n! = 6]", "[a - b]", "[2x - 1]"]],
    ["\\[\n\\frac{a}{b}\n\\]", ["[\\frac{a}{b}]"]],
    ["\\[\n\\begin{aligned}\na &= b \\\\[4pt]\nc &= d\n\\end{aligned}\n\\]", ["[\\begin{aligned}\na &= b \\\\[4pt]\nc &= d\n\\end{aligned}]"]],
    ["\\[\n\\begin{cases} 1 & \\text{if \\(x > 0\\)} \\\\ 0 \\end{cases}\n\\]", ["[\\begin{cases} 1 & \\text{if \\(x > 0\\)} \\\\ 0 \\end{cases}]"]],
    ["\\[ \\sum_i x_i\n  = 1 \\]", ["[\\sum_i x_i\n= 1]"]],
    ["Then\n\\[\nx = 1\n\\]\nholds.", ["[x = 1]"]],
    ["so \\[ a = b \\] holds", ["[a = b]"]],
    ["1. **Step:**\n   \\[\n   x = 1\n   \\]\n2. Next", ["[x = 1]"]],
    ["> \\[\n> x = 1\n> \\]", ["[x = 1]"]],
    ["a \\\\(b^2\\\\) \\(x^2\\)", ["(x^2)"]],
    ["The force is \\(mg\\sin\\theta\\), \\(kT\\ln2\\), \\(2ab\\cos\\gamma\\), \\(np\\geq5\\)", ["(mg\\sin\\theta)", "(kT\\ln2)", "(2ab\\cos\\gamma)", "(np\\geq5)"]],
    ["\\(x^2+y^2=r^2\\) of \\(r\\), \\(\\sqrt{x^2+y^2}\\), \\(x^2y^3\\), \\(e^{x^2+y^2}\\)", ["(x^2+y^2=r^2)", "(r)", "(\\sqrt{x^2+y^2})", "(x^2y^3)", "(e^{x^2+y^2})"]],
    ["\\[a^2+b^2=c^2\\]", ["[a^2+b^2=c^2]"]],
    ["\\(xy\\geq-1\\), \\(ad-bc\\neq0\\), \\(pq\\equiv1\\), \\(x^*y^*=1\\), \\(f^-1=g^-1\\)", ["(xy\\geq-1)", "(ad-bc\\neq0)", "(pq\\equiv1)", "(x^*y^*=1)", "(f^-1=g^-1)"]],
    ["\\[ E^2=p^2c^2+m^2c^4 \\]", ["[E^2=p^2c^2+m^2c^4]"]],
    ["\\(f(x)=x^3-3x^2+2\\), \\(x_i^2+x_j^2\\), \\(kg\\cdot m^2/s^2\\), \\(x^TAx^T\\)", ["(f(x)=x^3-3x^2+2)", "(x_i^2+x_j^2)", "(kg\\cdot m^2/s^2)", "(x^TAx^T)"]],
    ["\\(Var[X] = E[X^2] - E[X]^2\\)", ["(Var[X] = E[X^2] - E[X]^2)"]],
    ["\\(\\eps\\) and \\(\\delta < \\eps\\)", ["(\\eps)", "(\\delta < \\eps)"]],
    ["\\[ \\alpha + \\beta = \\gamma \\tag1 \\]", ["[\\alpha + \\beta = \\gamma \\tag1]"]],
    ["\\[\n100 \\times 20% = \\boxed{20}\n\\]", ["[100 \\times 20\\% = \\boxed{20}]"]],
    ["\\(\\frac{20}{100} = 20%\\)", ["(\\frac{20}{100} = 20\\%)"]],
  ])("reads %j", (text, expected) => {
    expect(math(text)).toEqual(expected);
  });

  it.each([
    // What pandoc and Turndown write for plain brackets.
    "\\(1\\) First point.", "\\(a\\) The tenant pays.", "\\(iv\\) Notice.", "Press \\[Alt+F4\\] now", "dp\\[i+1\\] = 0", "dp\\[ i + 1 \\]", "\\[id=5\\]", "\\[p<0.05\\]",
    "\\[1\\] Smith, J. (2020).", "\\[1\\]", "\\[1, 2\\] and \\[1-3\\]", "\\[ 1 - 3 \\]", "\\[x\\] done", "\\[ \\] open", "\\[TODO\\] later", "\\[a\\]",
    "\\[optional\\]", "\\[\\^1\\]", "\\[^1\\]", "\\[!NOTE\\]", "\\[C++\\]", "\\[--out=FILE\\]", "\\[key=value\\]", "\\[my_var\\]",
    "\\[words\\](https://example.com)", "\\[ a = b \\](https://example.com)", "\\[\nsome prose here\n\\]", "\\[\n{ \"a\": 1 }\n\\]", "\\[\n1,\n2\n\\]",
    "Speed \\[m/s^2\\]", "| Flow \\[m^3/s\\] |\n|---|\n| 1 |", "\\[10^6 EUR\\]", "\\[x_1, x_2\\]", "\\[\\[2\\](a_1.md)\\]", "\\[[2](a_1.md)\\]",
    "\\[App\\Models\\User\\]", "\\[CORP\\alice\\]", "\\[HKEY_LOCAL_MACHINE\\Software\\Foo\\]", "\\[\\\\server\\share\\]",
    "Settings \\[%APPDATA%\\Code\\User\\settings.json\\]", "\\[HKLM\\Software\\Microsoft\\Windows NT\\]", "\\[Program Files\\Foo Bar\\app.exe\\]",
    "\\[..\\docs\\readme.md\\]", "\\[App\\Models\\User::class\\]", "\\[R^2 = 0.95, p \\< 0.001\\]",
    "\\[Program Files\\My_App\\bin\\]", "\\[HKCU\\Control Panel\\Desktop_Settings\\]", "\\[{app}\\bin\\]", "\\[D:\\my_app\\src\\]", "\\(see D:\\my_app\\)", "\\[D:\\my_app\\]",
    "\\[see CORP\\svc_sql\\]", "\\[CORP\\svc_sql, CORP\\svc_web\\]", "\\[Key: HKLM\\Software\\My_App\\]", "\\[src\\my_app\\main.py:12\\]", "\\[App\\Models\\User::find_all\\]", "\\[~\\my_app\\src\\]",
    "\\[app\\cos\\tmp\\]", "\\[releases\\beta\\]", "\\[src\\ne\\]", "\\(n^th^ = 1, m^st^ = 2\\)", "\\[M^+^, m/z = 245\\]", "\\[Na^+^ 140, K^+^ 4, pH = 7\\]", "\\[y = x^0.5^\\]", "\\[db\\times-2020.csv\\]", "\\[R^2 = 0.95, p \\> .05\\]", "\\(x_1 \\> 0\\)", "\\[R^2^ = 0.95, n = 40\\]", "\\[χ^2^(1) = 4.2, p = .04\\]",
    "\\(Mon - Fri\\)", "\\(Alt+F4\\)", "\\(2016 - 2020\\)", "\\[ Yes = 1, No = 0 \\]",
    // What the readable views of data files wrote before.
    "name \\(2\\)", "\\(50%\\)", "\\(~5\\)", "\\(#3\\)", "\\(R&D\\)", "\\($5\\)", "\\(2020\\)", "\\(EU\\)", "\\(v2\\)", "\\(at 5 pm\\)", "# Release \\(v2\\)",
    "\\(see below\\)", "\\(optional\\)", "\\(Hello\\!\\)", "\\( -name a.md -o -name b.md \\)", "\\(c\\) 2026 Example", "\\(\\d+\\)", "\\(C:\\Users\\me\\)", "\\(c:\\temp\\)", "\\(https://a.b\\)", "\\(`x`\\)",
    "\\(x^2", "x^2\\)", "\\(\\)", "\\[\nx = 1\n\ny\\]", "\\\\(x^2\\\\)", "`\\(x^2\\)`", "    \\[ x = 1 \\]", "```\n\\[ x = 1 \\]\n```",
  ])("leaves %j to Markdown", text => {
    expect(math(text)).toEqual([]);
  });

  it.each(["Speed \\[m/s^2\\]", "`\\(x^2\\)`", "```sh\nsed 's/\\(a_b\\)/x/'\n```", "- ~~~\n  \\(x^2\\)\n  ~~~", "<!-- \\(x^2\\) -->", "\\[CORP\\alice\\]", "\\(x^2\n\nb\\)"])(
    "%j does not make a document one of formulas", text => {
      expect(math(`${text}\n\n\\(1\\) First, \\[n = 12\\]`)).toEqual([]);
    });

  it("keeps references, labels and indexes as text also in a document full of formulas", () => {
    for (const text of ["\\[1\\] Smith", "\\[1-3\\]", "\\[x\\] done", "dp\\[i+1\\]", "\\(optional\\)", "\\(50%\\)", "\\(R&D\\)"]) {
      expect(math(`\\(\\alpha\\) and ${text}`), text).toEqual(["(\\alpha)"]);
    }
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
    const values = ["(x)", "[a = b]", "(a_1) [x^2 = 1]", "[\nx\n]", "f(x", "y) = z", "[1\n2]", "\\(x\\)", "(12)", "[a  =  b]", "(\\alpha)", "[", "f(g(x))", "((x))", "((1), (2))", "(x [y)", "(uh (no))", "[[a = b]]", "[(a = b)]", "([x^2])", "[App\\Models\\User (1)]", "[\\\\server\\share (old)]", "[(\\alpha)]", "[ (x) = 1 ]", "m/s^2 [m/s^2]"];
    for (const value of [...values, values.join(" "), values.join("")]) {
      for (const escaped of [escapeText(value), cellText(value), `${cellText(value)}, ${cellText("x) y] = 1")}`]) {
        expect(math(escaped), escaped).toEqual([]);
      }
      expect(math(`\\(\\alpha\\) ${cellText(value)}`), value).toEqual(["(\\alpha)"]);
      expect(page(escapeText(value)).textContent?.trimEnd(), value).toBe(value.replace(/ $/, ""));
    }
  });

  it("never reads a random data value as one, alone, joined or beside a formula", () => {
    const parts = ["(", ")", "[", "]", "\\", "\\\\", "x", "a_1", "^2", "=", " ", "\\alpha", "\n", "<", "{", "1", "User", "&", "$", ","];
    let seed = 7;
    const random = (below: number): number => { seed = (seed * 48271) % 2147483647; return seed % below; };
    const value = (): string => Array.from({ length: 1 + random(12) }, () => parts[random(parts.length)]!).join("");
    for (let round = 0; round < 8_000; round++) {
      const [a, b] = [value(), value()];
      expect(math(`\\(\\alpha\\) | ${cellText(a)}, ${cellText(b)}`), JSON.stringify([a, b])).toEqual(["(\\alpha)"]);
      expect(math(escapeText(a)), JSON.stringify(a)).toEqual([]);
    }
  }, 30_000);

  it.each([
    ["in \\(x_{1}\\) and \\(a<b\\) of <it>", ["(x_{1})", "(a<b)"]],
    ["\\[\nx_{1}\n+ y_{2}\n- <z>\n\\]\nand {this}", ["[x_{1}\n+ y_{2}\n- <z>]"]],
    ["1. a\n   \\[\n   x_{1} = 1\n   \\]\n2. b {c}", ["[x_{1} = 1]"]],
    ["> \\[\n> x_{1} = 1\n> \\]\n\nb {c}", ["[x_{1} = 1]"]],
    ["so \\[ x_{1} = 1 \\] and {c}", ["[x_{1} = 1]"]],
    ["\\[ x_{1} = 1 \\]\n{c}", ["[x_{1} = 1]"]],
    ["a \\(<b>\\) \\({c}\\) <it>", []],
    ["\\(x^2\\) \\({n}\\) \\[f = {a}\\]", ["(x^2)"]],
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

  it("keeps the brackets of a formula in a notebook out of its references", () => {
    const cell = (source: string) => ({ cell_type: "markdown", metadata: {}, source });
    const notebook = JSON.stringify({ nbformat: 4, nbformat_minor: 5, metadata: {}, cells: [cell("see [1], \\(a^2[1] + b[1]\\)\n\n[1]: http://x.y")] });
    expect(math(toReadable(notebook, "notebook").markdown)).toEqual(["(a^2[1] + b[1])"]);
  });

  it("shows a mistake in a formula in red, as between dollar signs", () => {
    expect(page("\\(\\frac{1}{\\alhpa}\\)").querySelectorAll(".katex-error")).toHaveLength(1);
  });

  it("keeps a formula in the contents list, and links written for GitHub to its heading", () => {
    const root = page("[a](#v-x_1--5)\n\n[[toc]]\n\n## Case \\(n = 1\\)\n\n## $x^2$\n\n## V \\[x_1 = 5\\]\n");
    retargetTocLinks(root);
    retargetSectionLinks(root);
    const entries = [...root.querySelectorAll("nav a")].map(entry => entry.textContent!.replace(/\s+/g, " "));
    expect(entries[0]).toMatch(/^Case n ?= ?1$/);
    expect(entries[1]).toBe("x2");
    expect(root.querySelector("p a")?.getAttribute("href")).toBe(`#${[...root.querySelectorAll("h2")].at(-1)!.id}`);
  });

  it("spells a fraction and a root in a title's text, in reading order", () => {
    const title = (tex: string): string => headingText(page(`# Case $${tex}$ rule`).querySelector("h1")!).replace(/[\s\u200b]+/g, " ");
    expect(["\\frac{1}{2}", "\\sqrt{2}", "\\frac{a+b}{\\sqrt{xy}}", "x^2", "\\sqrt[3]{x}"].map(title))
      .toEqual(["Case 1/2 rule", "Case √2 rule", "Case (a+b)/(√(xy)) rule", "Case x2 rule", "Case 3x rule"]);
    const own = page('<nav class="toc">\n\n- [Case $\\frac{1}{2}$](#case-half)\n\n</nav>\n\n# Case $\\frac{1}{2}$');
    retargetTocLinks(own);
    expect(own.querySelector("nav a")!.getAttribute("href")).toBe(`#${own.querySelector("h1")!.id}`);
  });

  it("keeps a formula in the words of an image", () => {
    const words = (text: string) => page(text).querySelector("img")?.getAttribute("alt");
    expect(words("![Plot of \\(x^2\\)](data:image/png;base64,AAAA)")).toBe("Plot of x^2");
    expect(words("![Plot of $x^2$ *here*](data:image/png;base64,AAAA)")).toBe("Plot of x^2 here");
  });

  it("counts the lines of a formula inside a paragraph", async () => {
    const text = "Then \\[\nx = 1\n\\].\nowner:: Bob";
    const { document: shown } = await renderReaderDocument(text, DEFAULT_SETTINGS);
    expect(shown.querySelector(".katex")).not.toBeNull();
    expect(shown.textContent).not.toContain("owner::");
  });

  it("a list of links in escaped brackets keeps them in a notebook", () => {
    const source = "see \\([1], [2]\\), \\(a [1]\\)\n\n[1]: http://x.y\n[2]: http://z.y";
    const notebook = JSON.stringify({ nbformat: 4, nbformat_minor: 5, metadata: {}, cells: [{ cell_type: "markdown", metadata: {}, source }] });
    expect(page(toReadable(notebook, "notebook").markdown).querySelectorAll('a[href^="http"]')).toHaveLength(3);
  });

  it("reads a document that is parsed without an environment", () => {
    expect(md.render("\\(x^2\\)")).toContain("katex");
  });

  it.each(["\\(a ", "\\[a = ", "\\(a \\] ", "\\[ \\( ", "\\[\n", "\\[a\nb\n", "\\(ab \\) ", "a:\\a", "\\(a\\)`", "\\(a\\)<!-- ", "\\(a\\)\n```\n", "\\(a^2 b", "\\[ab\\cd", "\\(a\\foo\\)", "^a^b", "\\(5%\\)"])(
    "takes time in step with the length of %j over and over", piece => {
      const started = performance.now();
      md.parse(piece.repeat(20_000), {});
      expect(performance.now() - started).toBeLessThan(3_000);
    });

  it.each(["a", "ab ", "](.", "a b", "A", "a_", "{", "a\\b", "1 ", " ", "a(", "\\\\", "C:\\a ", "^a", "5%", "\\alpha ", "Ab"])("and inside one pair of brackets full of %j", piece => {
    const inside = `x^2 ${piece.repeat(20_000)}`;
    const started = performance.now();
    for (const [open, close] of [["\\(", "\\)"], ["\\[", "\\]"]]) for (const start of ["", "x^2 "]) md.parse(`${open}${start}${inside.slice(4)}${close}`, {});
    cellText(`(${inside})`);
    expect(performance.now() - started).toBeLessThan(3_000);
  });
});
