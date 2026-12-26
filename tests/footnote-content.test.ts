import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { repairFootnoteLinks } from "../src/paginate/footnoteLinks";
import { buildPaginationSource, headingText } from "../src/render/buildSource";
import { createMarkdown, renderMarkdown } from "../src/render/markdown";
import { DEFAULT_SETTINGS } from "../src/app/settings";

/** The pages' source of a Markdown document, as Paged.js gets it. */
function source(markdown: string): HTMLElement {
  const settings = { ...DEFAULT_SETTINGS, showToc: true };
  const root = document.createElement("div");
  root.append(buildPaginationSource(renderMarkdown(createMarkdown(null, settings), markdown).html, settings));
  return root;
}

const text = (element: Element | null | undefined): string => (element?.textContent ?? "").replace(/\s+/g, " ").trim();
/** Notes at the foot, by the number Paged.js prints before them. */
const atFoot = (root: HTMLElement): string[] => Array.from(root.querySelectorAll("span.footnote"),
  (note) => `${/counter-set: footnote-marker (\d+)/.exec(note.getAttribute("style") ?? "")?.[1]}. ${text(note)}`);
/** Notes left at the end of the document, by their number in that list. */
const atEnd = (root: HTMLElement): string[] => Array.from(root.querySelectorAll<HTMLLIElement>("section.footnotes li.footnote-item"),
  (note) => `${note.value}. ${text(note).split("↩")[0]!.trim()}`);

function expectWorkingLinks(root: HTMLElement): void {
  const ids = Array.from(root.querySelectorAll("[id]"), (element) => element.id);
  expect(new Set(ids).size).toBe(ids.length);
  for (const link of root.querySelectorAll("a[href^='#']")) expect(ids).toContain(link.getAttribute("href")!.slice(1));
  // The number in the text is the number of the note it leads to.
  for (const link of root.querySelectorAll("a[id^='fnref']")) {
    const note = root.querySelector<HTMLElement>(`[id="${link.getAttribute("href")!.slice(1)}"]`)!;
    const number = note instanceof HTMLLIElement ? note.value : Number(/\d+$/.exec(note.getAttribute("style")!)![0]);
    expect(link.textContent).toMatch(new RegExp(`^\\[${number}(:\\d+)?\\]$`));
  }
}

describe("a footnote in the PDF keeps all it says", () => {
  it("floats several plain paragraphs as one note, a line break between them", () => {
    const root = source("Body[^1].\n\n[^1]: First *one*.\n\n    Second `two`.\n\n    Third.");
    expect(root.querySelector("span.footnote")?.innerHTML).toBe("First <em>one</em>.<br>Second <code>two</code>.<br>Third.");
    expect(root.querySelector("section.footnotes")).toBeNull();
    expectWorkingLinks(root);
  });

  it.each([
    ["a list", "Steps:\n    1. one\n    2. two", "Steps: one two"],
    ["code", "First.\n\n    ```js\n    let a;\n    ```\n\n    Last.", "First. let a; Last."],
    ["a table first", "| a | b |\n    |---|---|\n    | 1 | 2 |\n\n    Trailing.", "a b 1 2 Trailing."],
    ["a quote", "Said:\n\n    > quoted", "Said: quoted"],
  ])("leaves a note with %s at the end, whole and with its number", (_, note, all) => {
    const root = source(`A[^a] and B[^b] and C[^c].\n\n[^a]: Plain a.\n\n[^b]: ${note}\n\n[^c]: Plain c.`);
    expect(atFoot(root)).toEqual(["1. Plain a.", "3. Plain c."]);
    expect(atEnd(root)).toEqual([`2. ${all}`]);
    expectWorkingLinks(root);
  });

  it("keeps a note that is cited only in another note", () => {
    const root = source("Body[^1] and more[^3].\n\n[^1]: Outer[^2].\n[^2]: Inner.\n[^3]: Third.");
    expect(atFoot(root)).toEqual(["1. Outer[3].", "2. Third."]);
    expect(atEnd(root)).toEqual(["3. Inner."]);
    expectWorkingLinks(root);
  });

  it("keeps a note that is cited in a heading, and floats it once the text cites it too", () => {
    const root = source("# T\n\n## Results[^1]\n\n## [Link](x.md) too[^2]\n\nBody[^3], again[^2].\n\n[^1]: Heading note.\n[^2]: Both.\n[^3]: Body note.");
    expect(atFoot(root)).toEqual(["3. Body note.", "2. Both."]);
    expect(atEnd(root)).toEqual(["1. Heading note."]);
    // Paged.js copies a heading's text into the running header.
    expect(root.querySelector("h2 span.footnote")).toBeNull();
    expectWorkingLinks(root);
  });

  it("renames a note that stays when a heading has its id", () => {
    const root = source("## fn1\n\nA[^1] and B[^2].\n\n[^1]: - list\n[^2]: Plain.");
    expect(root.querySelector("h2")?.id).toBe("fn1");
    expect(root.querySelector("section.footnotes li")?.id).toBe("fn1-footnote-1");
    expectWorkingLinks(root);
  });
});

describe("a cited note once Paged.js has renamed its float", () => {
  it("is still where the link in a heading leads", () => {
    const root = source("## Results[^1]\n\nText[^1].\n\n[^1]: Note.");
    const note = root.querySelector<HTMLElement>("span.footnote")!;
    note.dataset.id = note.id;
    note.dataset.footnoteMarker = "x";
    note.id = "note-x";
    repairFootnoteLinks(root);
    expect(Array.from(root.querySelectorAll("h2 a[id^='fnref'], p a[id^='fnref']"), (link) => link.getAttribute("href")))
      .toEqual(["#note-x", "#note-x"]);
  });
});

describe("the notes section as document.css shows it", () => {
  const displays = (markdown: string, selector: string): string[] => {
    const style = document.createElement("style");
    style.textContent = readFileSync(resolve("src/styles/document.css"), "utf8");
    const root = source(markdown);
    document.head.append(style);
    document.body.append(root);
    const found = Array.from(root.querySelectorAll(selector), (element) => getComputedStyle(element).display);
    style.remove();
    root.remove();
    return found;
  };

  it("gives each later paragraph of a note its own line, and leaves a note of one paragraph as it was", () => {
    const markdown = "## A[^1] and B[^2]\n\n[^1]: One.\n\n    Two.\n\n    Three.\n\n[^2]: Only.";
    expect(displays(markdown, "li.footnote-item > p")).toEqual(["inline", "block", "block", "inline"]);
  });

  it("shows no separator rule of the parser's, whether or not a note stays, but every rule the author wrote", () => {
    expect(displays("Text[^1].\n\n---\n\n[^1]: Floats.", "hr")).toEqual(["block", "none"]);
    expect(displays("## A[^1]\n\n[^1]: Stays.\n\n    ---", "hr")).toEqual(["none", "block"]);
  });
});

describe("the contents entry of a heading", () => {
  it("has every word of a heading with links, and no footnote number", () => {
    const root = source([
      "# Guide", "", "## Using [foo](x.md) with bar", "", "## See [all](y.md)", "", "## [Only](z.md)", "", "## Results[^1]", "",
      "## Both [a](b.md)[^1] and **bold [c](d.md)**", "", "text", "", "[^1]: Note.",
    ].join("\n"));
    expect(Array.from(root.querySelectorAll("nav.toc a"), text)).toEqual([
      "Guide", "Using foo with bar", "See all", "Only", "Results", "Both a and bold c",
    ]);
  });

  it("leaves out a permalink glyph after the text, not words in a permalink", () => {
    const heading = document.createElement("h2");
    heading.innerHTML = 'Beta <a class="header-anchor" href="#b">#</a>';
    expect(headingText(heading)).toBe("Beta");
    heading.innerHTML = '<b>1</b> <a class="header-anchor" href="#b">Beta</a>';
    expect(headingText(heading)).toBe("1 Beta");
  });
});
