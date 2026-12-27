import { describe, it, expect, beforeAll } from "vitest";
import type { HighlighterCore } from "shiki/core";
import { createMarkdown, renderMarkdown, type RenderWarning } from "../src/render/markdown";
import { getHighlighter } from "../src/render/highlight";
import { KATEX_ERROR_COLOR, KATEX_ERROR_HINT, tagKatexErrors } from "../src/render/math";
import { DEFAULT_SETTINGS } from "../src/app/settings";

let hl: HighlighterCore;

beforeAll(async () => {
  hl = await getHighlighter();
}, 30_000);

function render(src: string): { html: string; warnings: RenderWarning[] } {
  const md = createMarkdown(hl, { ...DEFAULT_SETTINGS });
  return renderMarkdown(md, src);
}

function renderMath(src: string): string {
  return render(src).html;
}

function frag(html: string): HTMLElement {
  const div = document.createElement("div");
  div.innerHTML = html;
  return div;
}

describe("math: inline rendering", () => {
  it("renders inline math into a .katex span", () => {
    const root = frag(renderMath("Energy: $E = mc^2$."));
    const katex = root.querySelector(".katex");
    expect(katex).not.toBeNull();
    // KaTeX output is HTML, not a raw dollar string
    expect(root.innerHTML).not.toContain("$E = mc^2$");
  });
});

describe("math: block (display) rendering", () => {
  it("renders $$...$$ into a .katex-display block", () => {
    const root = frag(renderMath("$$\n\\sum_{n=1}^{N} n = \\frac{N(N+1)}{2}\n$$"));
    expect(root.querySelector(".katex-display")).not.toBeNull();
  });
});

describe("math: text around display math", () => {
  /** The top-level blocks: "math" for an equation, else tag and text (empty paragraphs left out). */
  function blocks(src: string): string[] {
    const { html, warnings } = render(src);
    expect(warnings).toEqual([]);
    return [...frag(html).children].map((el) =>
      el.matches(".katex-block") && el.querySelector(".katex-display") ? "math" : `${el.localName}: ${(el.textContent ?? "").trim()}`)
      .filter((block) => block !== "p: ");
  }

  it.each([
    ["a full stop", "$$E=mc^2$$.", ["math", "p: ."]],
    ["a clause", "$$E=mc^2$$, where\n*E* is energy", ["math", "p: , where\nE is energy"]],
    ["an equation number", "$$E=mc^2$$ (1)", ["math", "p: (1)"]],
    ["a trailing space", "$$E=mc^2$$ ", ["math"]],
    ["a trailing tab", "$$E=mc^2$$\t", ["math"]],
    ["text after a closing line", "$$\nx\n\n+ y\n$$ where x is *y*", ["math", "p: where x is y"]],
    ["text after a last equation line", "$$x\n+ y$$, so", ["math", "p: , so"]],
    ["a second equation after a closing line", "$$\nx\n$$ $$y$$", ["math", "math"]],
  ])("shows the equation, then %s", (_name, src, expected) => {
    // A following heading, then a second equation: neither may be drawn into the first.
    expect(blocks(`${src}\n\n# Next\n\n$$a=b$$\n\nLast`)).toEqual([...expected, "h1: Next", "math", "p: Last"]);
  });

  it("ends the text where a paragraph ends", () => {
    expect(blocks("$$x$$.\n# Next")).toEqual(["math", "p: .", "h1: Next"]);
    expect(blocks("$$x$$ a\n$$y$$ b\n- c")).toEqual(["math", "p: a", "math", "p: b", "ul: c"]);
    expect(blocks("Before\n$$x$$, after")).toEqual(["p: Before", "math", "p: , after"]);
  });

  it("keeps the text inside its list item, quote or callout", () => {
    const root = frag(renderMath("- $$x$$.\n- two\n\n1. three\n\n\t$$\n\ty\n\t$$ (2)\n\n> $$z$$ (3)\n\n:::note\n$$w$$ (4)\n:::\n\nafter"));
    expect([...root.children].map((el) => el.localName)).toEqual(["ul", "ol", "blockquote", "div", "p"]);
    expect(root.querySelectorAll(".katex-display")).toHaveLength(4);
    expect(root.querySelector(".katex-error")).toBeNull();
    const items = [...root.querySelectorAll("li")];
    expect(items.map((li) => li.querySelectorAll(".katex-display").length)).toEqual([1, 0, 1]);
    expect(items[0]!.textContent!.trim()).toMatch(/\.$/);
    expect(items[2]!.textContent!.trim()).toMatch(/\(2\)$/);
    expect(root.querySelector("blockquote")!.textContent!.trim()).toMatch(/\(3\)$/);
    expect(root.querySelector(".callout")!.textContent!.trim()).toMatch(/\(4\)$/);
  });

  it("does not end at an escaped dollar", () => {
    expect(blocks("$$5\\$$$\n\nLast")).toEqual(["math", "p: Last"]);
  });

  it("sanitizes the text after an equation like any other", () => {
    const { html, warnings } = render('$$x$$ <img src="https://example.test/a.png" onerror="alert(1)">');
    expect(html).not.toMatch(/onerror|https:/);
    expect(warnings.some((w) => w.kind === "security")).toBe(true);
  });
});

describe("math: a math code block", () => {
  it.each(["math", "Math", "math {#eq}"])("renders ```%s as display math, without a language warning", (info) => {
    const { html, warnings } = render(`\`\`\`${info}\nx^2 < y\n\`\`\`\n\nafter`);
    const root = frag(html);
    expect(root.querySelector(".katex-display")).not.toBeNull();
    expect(root.querySelector("pre")).toBeNull();
    expect(root.textContent).toContain("after");
    expect(warnings).toEqual([]);
  });

  it("keeps other languages as code", () => {
    expect(frag(renderMath("```latex\nx^2\n```")).querySelector("pre code")).not.toBeNull();
  });
});

describe("math: throwOnError is false (errors degrade, never abort)", () => {
  it("does not throw on malformed TeX", () => {
    expect(() => renderMath("Broken: $\\frac{1}{$ and more text")).not.toThrow();
  });

  it("renders surrounding document content even when one expression is invalid", () => {
    const html = renderMath("Before $\\frac{1}{$ After the broken bit.");
    expect(html).toContain("Before");
    expect(html).toContain("After the broken bit.");
  });

  it("marks an invalid expression with the configured error color", () => {
    // @vscode/markdown-it-katex passes errorColor through to KaTeX, which colors the
    // rendered error node. The colour is exported so nothing has to repeat the literal.
    const html = renderMath("Bad: $\\sqrt{$");
    expect(html.toLowerCase()).toContain(KATEX_ERROR_COLOR.toLowerCase());
  });
});

/**
 * BUG-8. KaTeX fails in two shapes and only one is self-describing:
 *   - a hard parse error -> <span class="katex-error" title="ParseError: …">
 *   - an unknown control sequence under strict:"ignore" (katex 0.18) -> a plain
 *     <span style="color:#cc0000"> with no class and no title.
 * `tagKatexErrors` normalises both so the CSS affordance and the warning scan can key
 * off the class instead of string-matching the error hex.
 */
describe("math: error affordance is class-based, not colour-string-based", () => {
  function frag(html: string): HTMLElement {
    const div = document.createElement("div");
    div.innerHTML = html;
    return div;
  }

  it("tags a hard parse error and keeps KaTeX's own message as the title", () => {
    const root = frag(renderMath("Bad: $\\sqrt{$"));
    const error = root.querySelector(".katex-error");
    expect(error).not.toBeNull();
    expect(error?.getAttribute("title") ?? "").toContain("ParseError");
  });

  it("tags an unknown control sequence, which KaTeX leaves unclassed and untitled", () => {
    const root = frag(renderMath("Bad: $\\notacommand{x}$"));
    const error = root.querySelector(".katex-error");
    expect(error, "the silently-red unknown command must still be tagged").not.toBeNull();
    expect(error?.getAttribute("title")).toBe(KATEX_ERROR_HINT);
  });

  it("tags only the outermost span of a nested error, so the affordance draws once", () => {
    const root = frag(renderMath("Bad: $\\notacommand{x}$"));
    expect(root.querySelectorAll(".katex-error")).toHaveLength(1);
    expect(root.querySelector(".katex-error .katex-error")).toBeNull();
  });

  it("leaves valid math untouched", () => {
    const root = frag(renderMath("Fine: $E = mc^2$"));
    expect(root.querySelector(".katex")).not.toBeNull();
    expect(root.querySelector(".katex-error")).toBeNull();
  });

  it("never mistakes a user's own red HTML for broken math", () => {
    const out = tagKatexErrors(
      `<p><span style="color:${KATEX_ERROR_COLOR}">a deliberate red note</span></p>`,
    );
    expect(out.count).toBe(0);
    expect(out.html).not.toContain("katex-error");
  });

  it("is a no-op on markup with no math at all", () => {
    const html = "<p>Just prose.</p>";
    expect(tagKatexErrors(html)).toEqual({ html, count: 0 });
  });
});

describe("math: the render warning surfaces the failure", () => {
  it("reports a math warning for an unparseable expression", () => {
    const { warnings } = render("Bad: $\\sqrt{$");
    const math = warnings.filter((w) => w.kind === "math");
    expect(math).toHaveLength(1);
    expect(math[0]?.message).toMatch(/math expression/i);
  });

  it("reports a math warning for an unknown control sequence too", () => {
    const { warnings } = render("Bad: $\\notacommand{x}$");
    expect(warnings.some((w) => w.kind === "math")).toBe(true);
  });

  it("counts multiple failures in one message", () => {
    const { warnings } = render("Bad: $\\sqrt{$ and $\\frac{1}{$");
    const math = warnings.find((w) => w.kind === "math");
    expect(math?.message).toMatch(/^2 math expressions/);
  });

  it("emits no math warning for a clean document", () => {
    const { warnings } = render("Fine: $E = mc^2$ and $\\R$.");
    expect(warnings.some((w) => w.kind === "math")).toBe(false);
  });

  it("does not false-positive on prose that merely contains the error hex", () => {
    const { warnings } = render(`My brand colour is ${KATEX_ERROR_COLOR} exactly.`);
    expect(warnings.some((w) => w.kind === "math")).toBe(false);
  });
});

describe("math: custom macros", () => {
  it("expands the \\R macro to the blackboard-bold reals", () => {
    // \R -> \mathbb{R}; KaTeX renders the resulting symbol, so no literal backslash-R survives.
    const root = frag(renderMath("Domain is $\\R$."));
    expect(root.querySelector(".katex")).not.toBeNull();
    expect(root.textContent ?? "").not.toContain("\\R");
  });

  it("expands the \\eps macro without error", () => {
    expect(() => renderMath("Let $\\eps > 0$ be small.")).not.toThrow();
    const root = frag(renderMath("Let $\\eps > 0$ be small."));
    expect(root.querySelector(".katex")).not.toBeNull();
  });
});
