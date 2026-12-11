// Regression test for #339 (authored [[toc]] links must resolve to the heading they name).
import { describe, expect, it, vi } from "vitest";
import { createMarkdown, renderMarkdown } from "../src/render/markdown";
import { buildPaginationSource, retargetTocLinks } from "../src/render/buildSource";
import { DEFAULT_SETTINGS } from "../src/app/settings";

const settings = { ...DEFAULT_SETTINGS, showToc: true };

function build(src: string): HTMLElement {
  const md = createMarkdown(null, settings);
  const { html } = renderMarkdown(md, src);
  const frag = buildPaginationSource(html, settings);
  const host = document.createElement("div");
  host.appendChild(frag);
  return host;
}

const norm = (s: string | null | undefined): string => (s ?? "").replace(/\s+/g, " ").trim();

function tocLinks(root: HTMLElement): HTMLAnchorElement[] {
  const nav = root.querySelector("nav.toc, .toc");
  expect(nav, "an authored TOC is rendered").not.toBeNull();
  return Array.from(nav!.querySelectorAll<HTMLAnchorElement>("a[href^='#']"));
}

function targetOf(root: HTMLElement, link: HTMLAnchorElement): HTMLElement | null {
  const id = decodeURIComponent(link.getAttribute("href")!.slice(1));
  const all = Array.from(root.querySelectorAll<HTMLElement>("[id]"));
  return all.find((el) => el.id === id && !el.closest("nav")) ?? null;
}

function headingsOutsideToc(root: HTMLElement, sel = "h1, h2, h3"): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(sel)).filter((h) => !h.closest("nav"));
}

/** Every TOC link resolves to a distinct heading whose text equals the entry text. */
function expectAllLinksResolve(root: HTMLElement): HTMLElement[] {
  const links = tocLinks(root);
  expect(links.length).toBeGreaterThan(0);
  const targets = links.map((link) => {
    const target = targetOf(root, link);
    expect(target, `TOC href ${link.getAttribute("href")} resolves`).not.toBeNull();
    expect(target!.tagName).toMatch(/^H[1-6]$/);
    expect(norm(target!.textContent)).toBe(norm(link.textContent));
    return target!;
  });
  expect(new Set(targets).size, "no two TOC entries share a target").toBe(targets.length);
  // Every h1-h3 is listed (fix must not drop entries).
  for (const h of headingsOutsideToc(root)) expect(targets).toContain(h);
  return targets;
}

describe("#339: authored TOC hrefs resolve to the named heading", () => {
  it("h4 sharing a slug with a later h2: the h2 entry links to the h2", () => {
    const root = build("[[toc]]\n\n#### Foo\n\nbody\n\n## Foo\n\nmore\n");
    const targets = expectAllLinksResolve(root);
    const h2 = headingsOutsideToc(root, "h2").find((h) => norm(h.textContent) === "Foo");
    expect(h2).toBeDefined();
    expect(targets).toContain(h2);
    const h4 = headingsOutsideToc(root, "h4")[0];
    expect(h4, "the h4 is still rendered").toBeDefined();
    expect(norm(h4!.textContent)).toBe("Foo");
  });

  it("several h4s before h1-h3 duplicates", () => {
    const root = build(
      "# Guide\n\n[[toc]]\n\n#### Setup\n\n#### Setup\n\n## Setup\n\n### Setup\n\n#### Notes\n\n## Notes\n",
    );
    expectAllLinksResolve(root);
  });

  it("unchanged: plain duplicates among h1-h3 still resolve in order", () => {
    const root = build("[[toc]]\n\n## Foo\n\n## Foo\n\n### Bar\n");
    const targets = expectAllLinksResolve(root);
    const hs = headingsOutsideToc(root);
    expect(targets.slice(0, 3)).toEqual(hs);
  });

  it("unchanged: synthesized TOC (no marker) still resolves", () => {
    const root = build("#### Foo\n\n## Foo\n\n## Bar\n");
    expectAllLinksResolve(root);
  });

  it("a raw-HTML heading repeating the text does not take the Markdown heading's entry", () => {
    const root = build('[[toc]]\n\n<h2 id="other">Foo</h2>\n\n## Foo\n');
    expect(tocLinks(root).map((a) => a.getAttribute("href"))).toEqual(["#foo"]);
  });
});

/** The TOC hrefs in both paths: the paginated source and the reader. */
async function hrefsBothPaths(src: string): Promise<{ paged: string[]; reader: string[] }> {
  const { renderReaderDocument } = await import("../src/desktop/render");
  const { document: doc } = await renderReaderDocument(src, settings);
  const reader = Array.from(doc.querySelector("nav.toc, .toc")!.querySelectorAll("a[href^='#']"), (a) => a.getAttribute("href")!);
  return { paged: tocLinks(build(src)).map((a) => a.getAttribute("href")!), reader };
}

describe("#339: a generated TOC pairs entries to Markdown headings by position", () => {
  it.each([
    ["footnote marker in the first heading", "[[toc]]\n\n## Setup[^1]\n\n## Setup\n\n[^1]: n\n", ["#setup", "#setup-1"]],
    ["inline math in the first heading", "[[toc]]\n\n## Energy $E$\n\n## Energy\n", ["#energy", "#energy-1"]],
    ["authored id on the first of two same-text headings", "[[toc]]\n\n## Foo {#first}\n\n## Foo\n", ["#first", "#foo"]],
    ["raw-HTML heading before a Markdown heading with an authored id", '[[toc]]\n\n<h2 id="foo">Foo</h2>\n\n## Foo {#bar}\n', ["#bar"]],
    ["the original #339 defect", "[[toc]]\n\n#### Foo\n\n## Foo\n", ["#foo-1"]],
  ])("%s", async (_name, src, expected) => {
    const md = createMarkdown(null, settings);
    const root = document.createElement("div");
    root.innerHTML = renderMarkdown(md, src).html;
    // Expected ids are the headings' own, in document order.
    const ids = Array.from(root.querySelectorAll("h2:has(a.header-anchor)"), (h) => `#${h.id}`);
    expect(ids).toEqual(expected);
    const { paged, reader } = await hrefsBothPaths(src);
    expect(paged).toEqual(expected);
    expect(reader).toEqual(expected);
  });

  it("inline placeholder options cannot widen the generated list past h1-h3", async () => {
    const src = '# Title\n\n$<toc{"level":[2,3,4]}>\n\n## A\n\n#### Detail\n';
    const { paged, reader } = await hrefsBothPaths(src);
    expect(paged).toEqual(["#title", "#a"]);
    expect(reader).toEqual(["#title", "#a"]);
    expect(tocLinks(build(src)).map((a) => norm(a.textContent))).toEqual(["Title", "A"]);
  });

  it("leaves hrefs as emitted when entries and Markdown headings differ in count", () => {
    const root = document.createElement("div");
    root.innerHTML = '<nav class="toc"><ul class="toc-generated"><li><a href="#a">A</a></li><li><a href="#b">B</a></li></ul></nav>'
      + '<h2 id="x"><a class="header-anchor" href="#x">A</a></h2>';
    retargetTocLinks(root);
    expect(Array.from(root.querySelectorAll("nav a"), (a) => a.getAttribute("href"))).toEqual(["#a", "#b"]);
  });

  // Counts `Element.id` reads instead of timing (the host is loaded). Worst case for the old
  // per-entry `bucket.find`: n same-text headings and n entries, so it read ~n^2/2 ids.
  it.each([
    ["generated", (n: number) => `<ul class="toc-generated">${'<li><a href="#same">Same</a></li>'.repeat(n)}</ul>`],
    ["hand-written, every entry broken", (n: number) =>
      `<ul>${Array.from({ length: n }, (_, i) => `<li><a href="#gone-${i}">Same</a></li>`).join("")}</ul>`],
  ])("pairing a %s TOC is linear in document size", (_name, list) => {
    const idReads = (n: number): number => {
      const root = document.createElement("div");
      root.innerHTML = `<nav class="toc">${list(n)}</nav>` + Array.from({ length: n },
        (_, i) => `<h2 id="s-${i}"><a class="header-anchor" href="#s-${i}">Same</a></h2>`).join("");
      const spy = vi.spyOn(Element.prototype, "id", "get");
      try {
        retargetTocLinks(root);
        const links = root.querySelectorAll("nav a");
        expect(links[n - 1]?.getAttribute("href")).toBe(`#s-${n - 1}`);
        return spy.mock.calls.length;
      } finally {
        spy.mockRestore();
      }
    };
    const [small, large] = [idReads(400), idReads(1600)];
    // 4x the input: linear is ~4x the reads, quadratic ~16x.
    expect(large / small).toBeLessThan(6);
  });
});

describe("#339: hand-written TOC links that resolve are kept as authored", () => {
  const nav = (links: string): string => `<nav class="toc"><ul>${links}</ul></nav>\n\n`;
  it.each([
    ["two entries sharing one target", nav('<li><a href="#foo">Foo</a></li><li><a href="#foo">Foo</a></li>') + "## Foo\n\n## Foo\n", ["#foo", "#foo"]],
    ["an entry targeting an h4", nav('<li><a href="#deeper">Deep</a></li>') + "## Deep\n\n#### Deep {#deeper}\n", ["#deeper"]],
    ["an entry targeting a non-heading", nav('<li><a href="#para">Intro</a></li>') + "## Intro\n\nText {#para}\n", ["#para"]],
    ["a broken entry takes the first heading no other entry targets", nav('<li><a href="#foo-1">Foo</a></li><li><a href="#gone">Foo</a></li>') + "## Foo\n\n## Foo\n", ["#foo-1", "#foo"]],
    ["a broken entry with no heading of its text is kept", nav('<li><a href="#gone">Nothing</a></li>') + "## Foo\n", ["#gone"]],
  ])("%s", async (_name, src, expected) => {
    const { paged, reader } = await hrefsBothPaths(src);
    expect(paged).toEqual(expected);
    expect(reader).toEqual(expected);
  });
});

describe("#339: ids Paged.js target-counter cannot query", () => {
  it("Paged.js's own escape leaves #2024-plan an invalid selector (the call that would throw)", async () => {
    const { querySelectorEscape } = await import("../node_modules/pagedjs/src/utils/utils.js" as string) as { querySelectorEscape: (v: string) => string };
    const page = document.createElement("div");
    page.innerHTML = '<h2 id="2024-plan">Plan</h2>';
    expect(() => page.querySelector(querySelectorEscape("#2024-plan"))).toThrow();
    expect(() => page.querySelector(querySelectorEscape("#sec-2024-plan"))).not.toThrow();
    // It passes `#` through, so a `#` inside the id is read as a second id selector.
    expect(() => page.querySelector(querySelectorEscape("#c#"))).toThrow();
    expect(() => page.querySelector(querySelectorEscape("##x"))).toThrow();
  });

  it("an id containing # keeps its href but is not a target-counter link", () => {
    const root = build("[[toc]]\n\n## C {#c#}\n\n## X {##x}\n\n## Next\n");
    const links = tocLinks(root);
    expect(links.map((a) => a.getAttribute("href"))).toEqual(["#c#", "##x", "#next"]);
    expect(links.map((a) => a.classList.contains("toc-link"))).toEqual([false, false, true]);
  });

  it("[[toc]] + ## Plan {#2024-plan}: the entry links the heading but is not a target-counter link", () => {
    const root = build("[[toc]]\n\n## Plan {#2024-plan}\n\n## Next\n");
    const links = tocLinks(root);
    expect(links.map((a) => a.getAttribute("href"))).toEqual(["#2024-plan", "#next"]);
    expect(links.map((a) => a.classList.contains("toc-link"))).toEqual([false, true]);
    expect(links[0]!.querySelector(".toc-text")?.textContent).toBe("Plan");
  });

  it("the synthesized TOC withholds the class from the same id", () => {
    const root = build("## Plan {#2024-plan}\n\n## Next\n");
    expect(Array.from(root.querySelectorAll("nav.toc a"), (a) => [a.getAttribute("href"), a.classList.contains("toc-link")]))
      .toEqual([["#2024-plan", false], ["#next", true]]);
  });
});

describe("#339: hand-written TOC targets are kept", () => {
  it("an entry already pointing at a heading with its text keeps that target", () => {
    const root = build('<nav class="toc"><ul><li><a href="#second">Foo</a></li></ul></nav>\n\n## Foo {#first}\n\n## Foo {#second}\n');
    expect(tocLinks(root).map((a) => a.getAttribute("href"))).toEqual(["#second"]);
  });

  it("a reversed TOC over duplicate texts keeps both destinations", () => {
    const root = build('<nav class="toc"><ul><li><a href="#second">Foo</a></li><li><a href="#first">Foo</a></li></ul></nav>\n\n## Foo {#first}\n\n## Foo {#second}\n');
    expect(tocLinks(root).map((a) => a.getAttribute("href"))).toEqual(["#second", "#first"]);
  });
});
