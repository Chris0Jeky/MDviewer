// Regression test for #339 (authored [[toc]] links must resolve to the heading they name).
import { describe, expect, it } from "vitest";
import { createMarkdown, renderMarkdown } from "../src/render/markdown";
import { buildPaginationSource } from "../src/render/buildSource";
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
