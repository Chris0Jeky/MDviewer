import { afterEach, describe, expect, it, vi } from "vitest";
import type { MarkdownIt, Token } from "markdown-it";
import { DEFAULT_SETTINGS } from "../src/app/settings";
import { createMarkdown, renderMarkdown } from "../src/render/markdown";

/**
 * Long checklists, changelogs and books: the work grows with the document, not with its square. The tests
 * count the work, because a time limit fails on a busy machine.
 */
const COUNT = 1000;
const many = (line: (n: number) => string): string => Array.from({ length: COUNT }, (_, n) => line(n)).join("");
const render = (text: string, md = createMarkdown(null, DEFAULT_SETTINGS)): string => renderMarkdown(md, text).html;
const occurrences = (html: string, part: string): number => html.split(part).length - 1;

/** Counts the tokens read by the rules for list items, which run between the inline rule and the footnotes. */
function countTokenReads(md: MarkdownIt): () => number {
  let reads = 0;
  let tokens: Token[] = [];
  md.core.ruler.after("inline", "count_reads", (state) => {
    tokens = state.tokens;
    state.tokens = new Proxy(tokens, { get: (target, key) => (reads++, Reflect.get(target, key) as unknown) });
  });
  md.core.ruler.before("footnote_tail", "stop_counting", (state) => { state.tokens = tokens; });
  return () => reads;
}

/** Counts the questions "is this id taken?", however they are put. */
function countIdLookups<T>(run: () => T): [T, number] {
  let lookups = 0;
  const { hasOwn } = Object;
  const { hasOwnProperty } = Object.prototype;
  Object.hasOwn = (target, key) => (lookups++, hasOwn(target, key));
  Object.prototype.hasOwnProperty = function (key) { lookups++; return hasOwn(this, key); };
  try {
    return [run(), lookups];
  } finally {
    Object.hasOwn = hasOwn;
    Object.prototype.hasOwnProperty = hasOwnProperty;
  }
}

afterEach(() => vi.restoreAllMocks());

describe("long documents", () => {
  it.each([
    ["checklist", "[ ]", "task-list-item-checkbox"],
    ["list with status marks", "[/]", "am-box"],
  ])("finds the list of each item in a long %s without looking back through the others", (_, box, mark) => {
    const md = createMarkdown(null, DEFAULT_SETTINGS);
    const reads = countTokenReads(md);
    const html = render(many((n) => `- ${box} item ${n}\n`), md);
    expect(occurrences(html, mark)).toBe(COUNT);
    expect(occurrences(html, "contains-task-list")).toBe(1);
    expect(reads()).toBeLessThan(100 * COUNT); // about 5 tokens an item, each read a few times
  });

  it("marks the innermost list of a task, not the one around it", () => {
    const doc = document.createElement("div");
    doc.innerHTML = render("- plain\n\n  1. [ ] inner\n     - deeper\n  2. [/] next\n- last\n\n> - [x] quoted\n");
    const lists = [...doc.querySelectorAll("ul, ol")].map((list) => `${list.localName} ${list.className}`.trim());
    expect(lists).toEqual(["ul", "ol contains-task-list", "ul", "ul contains-task-list"]);
  });

  it("numbers thousands of headings with the same text without counting from 1 each time", () => {
    const [html, lookups] = countIdLookups(() => render(`[[toc]]\n\n${many(() => "### Fixed\n\ntext\n\n")}`));
    expect(html).toContain(`<h3 id="fixed-${COUNT - 1}"`);
    expect(html).toContain(`href="#fixed-${COUNT - 1}"`);
    expect(occurrences(html, '<h3 id="fixed')).toBe(COUNT);
    expect(lookups).toBeLessThan(50 * COUNT);
  });

  it("skips numbers that other headings took, and starts again for each document and each contents list", () => {
    const text = "[[toc]]\n\n# Fixed\n\n## Fixed 1\n\n## Fixed\n\n## Other {#fixed-3}\n\n## Fixed\n\n### Fixed\n\n[[toc]]\n";
    const md = createMarkdown(null, DEFAULT_SETTINGS);
    const html = render(text, md);
    expect([...html.matchAll(/<h\d id="([^"]+)"/g)].map((match) => match[1]))
      .toEqual(["fixed", "fixed-1", "fixed-2", "fixed-3", "fixed-4", "fixed-5"]);
    const [first, second] = [...html.matchAll(/<nav.*?<\/nav>/gs)].map((match) => match[0]);
    expect(first).toContain('href="#fixed-3"');
    expect(second).toBe(first);
    expect(render(text, md)).toBe(html);
  });

  it("moves thousands of notes to the end without copying the document for each", () => {
    let copied = 0;
    const { concat } = Array.prototype;
    vi.spyOn(Array.prototype, "concat").mockImplementation(function (this: unknown[], ...items) {
      const joined = concat.apply(this, items) as unknown[];
      copied += joined.length;
      return joined;
    });
    const html = render(many((n) => `Text[^${n}] and^[Short ${n}].\n\n`) + many((n) => `[^${n}]: Note ${n}.\n`));
    vi.restoreAllMocks();
    expect(occurrences(html, 'class="footnote-item"')).toBe(2 * COUNT);
    expect(html).toContain(`<li id="fn${2 * COUNT}" class="footnote-item"><p>Short ${COUNT - 1} <a href="#fnref${2 * COUNT}"`);
    expect(copied).toBeLessThan(100 * COUNT);
  });

  it("keeps the shape of a note: every link back in its last paragraph, or after a list or code", () => {
    const html = render("a[^p] b[^p] c[^l] d[^none]\n\n[^p]: One\n\n    Two\n\n[^l]: Holds [^in]\n    - item\n\n    [^in]: Inner\n");
    const doc = document.createElement("div");
    doc.innerHTML = html;
    const notes = [...doc.querySelectorAll("li.footnote-item")];
    expect(notes.map((note) => [...note.querySelectorAll(".footnote-backref")].map((link) =>
      `${link.parentElement!.localName} ${link.getAttribute("href")}`))).toEqual([["p #fnref1", "p #fnref1:1"], ["li #fnref2"], ["p #fnref3"]]);
    expect(notes[0]!.querySelectorAll("p")[1]!.textContent).toMatch(/^Two/);
    expect(doc.textContent).toContain("d[^none]");
  });
});
