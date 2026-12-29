import { beforeAll, describe, expect, it, vi } from "vitest";
import type { HighlighterCore } from "shiki/core";
import { createMarkdown, renderMarkdown } from "../src/render/markdown";
import { getHighlighter } from "../src/render/highlight";
import { buildPaginationSource } from "../src/render/buildSource";
import { renderReaderDocument } from "../src/desktop/render";
import { DEFAULT_SETTINGS } from "../src/app/settings";

let hl: HighlighterCore;
beforeAll(async () => { hl = await getHighlighter(); }, 30_000);

function render(src: string): { root: HTMLElement; text: string; warnings: string[] } {
  const { html, warnings } = renderMarkdown(createMarkdown(hl, DEFAULT_SETTINGS), src);
  const root = document.createElement("div");
  root.innerHTML = html;
  return { root, text: (root.textContent ?? "").replace(/\s+/g, " ").trim(), warnings: warnings.map((w) => w.message) };
}

describe("text in braces that is not an attribute list stays as written", () => {
  it.each([
    ["Call /users/{id}", "Call /users/{id}"],
    ["The set {1, 2, 3}", "The set {1, 2, 3}"],
    ["Match \\d{3}", "Match \\d{3}"],
    ["### GET /users/{id}", "GET /users/{id}"],
    ["`foo`{bar} and *a*{b} and [c](#x){d}", "foo{bar} and a{b} and c{d}"],
    ["- [ ] Rename {old} to {new}", "Rename {old} to {new}"],
    ["- item\n{name}", "item {name}"],
    ["- item\n\n{name}", "item {name}"],
    ["text\n{name}", "text {name}"],
    ["| a |\n|---|\n| {id} |\n\n{name}", "a {id} {name}"],
    [":::note Set {id}\nbody\n:::", "Set {id} body"],
    ["*** {x}", "*** {x}"],
    ["Solve {x=1}", "Solve {x=1}"],
    ["Click {onclick=go}", "Click {onclick=go}"],
    ["Spread {...props}", "Spread {...props}"],
    ["Svelte {#if ready}", "Svelte {#if ready}"],
    ["Jinja {# note #}", "Jinja {# note #}"],
    ["Handlebars {{#each}}", "Handlebars {{#each}}"],
    ["Length ${#list}", "Length ${#list}"],
    ["Mixed {.a, .b} {#one two}", "Mixed {.a, .b} {#one two}"],
    ["Empty {} {.} {#}", "Empty {} {.} {#}"],
    ["In the {.middle} of a line", "In the {.middle} of a line"],
    ["*** {.a} more", "*** {.a} more"],
    ["Escaped \\{#x}", "Escaped {#x}"],
    ["Sort it {reversed} or {type=a}", "Sort it {reversed} or {type=a}"],
    ["1. a\n{type=text}", "a {type=text}"],
    ["text\n{.a} and then", "text {.a} and then"],
  ])("%j", (src, expected) => {
    const { text, warnings } = render(src);
    expect(text).toBe(expected);
    expect(warnings).toEqual([]);
  });
});

describe("attribute lists still apply", () => {
  it.each([
    ["# T {#top}", "h1#top"],
    ["# T { #top .big }", "h1#top.big"],
    ["# T {#日本語}", 'h1[id="日本語"]'],
    ["# T {id=top}", "h1#top"],
    ["Text {#para .lead title=\"a } b\"}", 'p#para.lead[title="a } b"]'],
    ["text\n{.lead}", "p.lead"],
    ["`x`{.kbd} and **b**{.hot lang=en}", "code.kbd ~ strong.hot[lang=en]"],
    ["![i](data:image/png;base64,AAAA){width=300}", "img[width='300']"],
    ["- a {.first}\n- b\n{.list}", "ul.list > li.first"],
    ["- a\n\n{.list}", "ul.list"],
    ["| a | b |\n|---|---|\n| c {colspan=2} | |\n\n{.wide}", "table.wide td[colspan='2']"],
    ["--- {.rule}", "hr.rule"],
    ["# T {#x class=\"lead big\"}", "h1#x.lead.big"],
    ["1. a\n{type=a}", "ol[type=a]"],
    ["1. a\n\n{reversed start=3}", "ol[reversed][start='3']"],
    ["![i](data:image/png;base64,AAAA){loading=lazy}", "img[loading=lazy]"],
    ["# T {data-kind=x aria-label=\"y z\"}", "h1[data-kind=x][aria-label='y z']"],
  ])("%j", (src, selector) => {
    const { root, warnings } = render(src);
    expect(root.querySelector(selector), root.innerHTML).not.toBeNull();
    expect(root.textContent).not.toMatch(/[{\uFDD0\uFDD1]/);
    expect(warnings).toEqual([]);
  });

  it.each([
    ["text\n{.a} and then {.b}", "p.b:not(.a)"],
    ["- text\n{.a} and then {.b}", "ul:not(.a) > li.b"],
  ])("%j keeps the line when a list only starts it", (src, selector) => {
    const { root, text } = render(src);
    expect(root.querySelector(selector), root.innerHTML).not.toBeNull();
    expect(text).toBe("text {.a} and then");
  });

  it("blocks what it blocked before", () => {
    const { root, warnings } = render("Text {.a style=\"background:url(//example.test/x)\"}");
    expect(root.innerHTML).not.toContain("example.test");
    expect(warnings).toEqual(["Blocked 1 unsafe HTML item or remote-resource reference."]);
  });
});

describe("a code block's info string", () => {
  const lines = (root: ParentNode): (string | null)[] =>
    [...root.querySelectorAll("pre.shiki .line.highlighted")].map((line) => line.textContent);

  it("highlights the lines in {1,3}, in both outputs", async () => {
    const src = "```js {1,3}\nlet a;\nlet b;\nlet c;\n```";
    const { root, warnings } = render(src);
    expect(lines(root)).toEqual(["let a;", "let c;"]);
    expect(root.querySelectorAll("pre.shiki span[style]").length).toBeGreaterThan(3);
    expect(warnings).toEqual([]);
    expect(lines((await renderReaderDocument(src, DEFAULT_SETTINGS)).document)).toEqual(["let a;", "let c;"]);
  });

  it.each(["js{1,3}", "language-js{1,3}", " js{1,3} title=x"])("reads %j without a space before the lines", async (info) => {
    const src = "```" + info + "\nlet a;\nlet b;\nlet c;\n```";
    const { root, warnings } = render(src);
    expect(lines(root)).toEqual(["let a;", "let c;"]);
    expect(root.querySelectorAll("pre.shiki span[style]").length).toBeGreaterThan(3);
    expect(warnings).toEqual([]);
    expect(lines((await renderReaderDocument(src, DEFAULT_SETTINGS)).document)).toEqual(["let a;", "let c;"]);
  });

  it.each(["js{1, 3}", "js{ 1 }", "js{foo: true}", "ts{echo=FALSE}"])("keeps the colours of %j", (info) => {
    const { root, warnings } = render("```" + info + "\nlet a = 1;\n```");
    expect(root.querySelectorAll("pre.shiki span[style]").length).toBeGreaterThan(1);
    expect(warnings).toEqual([]);
  });

  it("survives a line range of any size", () => {
    for (const range of ["{1-999999999}", "{1-99999999999}"]) {
      const started = performance.now();
      expect(render("```js " + range + "\nlet a;\n```").text).toBe("let a;");
      expect(performance.now() - started).toBeLessThan(2000);
    }
  });

  it("still takes a class", () => {
    const { root } = render("```js {.numberLines}\nlet a;\n```");
    expect(root.querySelectorAll("pre.shiki span[style]").length).toBeGreaterThan(1);
    expect(root.textContent).toBe("let a;\n");
  });

  it.each([["{python}", true], ["{r, echo=FALSE}", false], ["{note}", false], ["{1,3}", false]])(
    "reads %s without a warning", (info, coloured) => {
      const { root, warnings } = render("```" + info + "\nimport os\n```");
      expect(root.textContent!.trim()).toBe("import os");
      expect(root.querySelectorAll("span[style]").length > 1).toBe(coloured);
      expect(warnings).toEqual([]);
    });
});

describe("heading ids stay unique", () => {
  it.each([
    ["## A {#x}\n\n## B {#x}\n\n## C {#x}", ["x", "x-1", "x-2"]],
    ["## Intro\n\n## Other {#intro}\n\n## Intro", ["intro", "intro-1", "intro-2"]],
    ["## Other {#intro}\n\n## Intro", ["intro", "intro-1"]],
    ["## GET /a/{id}\n\n## GET /b/{id}", ["get-aid", "get-bid"]],
    ["## A {id=\"\"}\n\n## B {id=\"\"}", ["a-id", "b-id"]],
  ])("%j", async (src, expected) => {
    const doc = `[[toc]]\n\n${src}\n`;
    const { root } = render(doc);
    const ids = (within: ParentNode): string[] => [...within.querySelectorAll("h2")].map((h) => h.id);
    expect(ids(root)).toEqual(expected);
    // Every permalink and TOC entry leads to its own heading, in the paginated source and the reader.
    const targets = (within: ParentNode): (string | null)[] =>
      [...within.querySelectorAll("nav.toc a")].map((a) => a.getAttribute("href"));
    const hrefs = expected.map((id) => `#${id}`);
    expect([...root.querySelectorAll("h2 a.header-anchor")].map((a) => a.getAttribute("href"))).toEqual(hrefs);
    const paged = document.createElement("div");
    paged.append(buildPaginationSource(root.innerHTML, DEFAULT_SETTINGS));
    expect(targets(paged)).toEqual(hrefs);
    const reader = (await renderReaderDocument(doc, DEFAULT_SETTINGS)).document;
    expect(ids(reader)).toEqual(expected);
    expect(targets(reader)).toEqual(hrefs);
  });
});

it("reads and drops target, without a notice", () => {
  const { root, text, warnings } = render("[c](#x){target=_blank .wide}");
  expect(text).toBe("c");
  expect(root.querySelector("a")!.className).toBe("wide");
  expect(root.querySelector("a")!.hasAttribute("target")).toBe(false);
  expect(warnings).toEqual([]);
});

it("reports no plugin error and stays quick on many brace groups in one paragraph", () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const started = performance.now();
  expect(render("`a`{b} ".repeat(6000)).root.querySelectorAll("code")).toHaveLength(6000);
  expect(performance.now() - started).toBeLessThan(4000);
  expect(error).not.toHaveBeenCalled();
  error.mockRestore();
});
