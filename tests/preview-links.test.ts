import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/app/App";
import { DEFAULT_SETTINGS } from "../src/app/settings";
import { renderReaderDocument } from "../src/desktop/render";
import { buildPaginationSource } from "../src/render/buildSource";
import { createMarkdown, renderMarkdown } from "../src/render/markdown";
import { mountCanvas } from "../src/ui/Canvas";

const pages = (markdown: string): DocumentFragment =>
  buildPaginationSource(renderMarkdown(createMarkdown(null, DEFAULT_SETTINGS), markdown).html, DEFAULT_SETTINGS);
const link = (root: ParentNode, text: string): HTMLAnchorElement =>
  [...root.querySelectorAll("a")].find(node => node.textContent === text)!;
/** Whether the browser follows the click itself. */
const click = (on: Element): boolean => on.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));

afterEach(() => { document.body.replaceChildren(); });

describe("links on the pages", () => {
  it.each(["https://example.org/a", "http://example.org", "mailto:me@example.org", "//example.org/b", "www.example.org"])("%s opens in a new tab", href => {
    const target = link(pages(`[x](${href.startsWith("www") ? `http://${href}` : href}) [^1]\n\n[^1]: [note](https://example.org)`), "x");
    expect([target.hasAttribute("href"), target.target, target.rel]).toEqual([true, "_blank", "noopener noreferrer"]);
  });

  // Each of these is an address on MDviewer's own website to a browser, also in the saved PDF.
  it.each(["docs/other.md", "../a.md#part", "/abs/x.md", "?q", "example.com", "https:docs/x"])("%s leads nowhere, and is kept to say so", href => {
    const source = pages(`[x](${href}) and [here](#t)\n\n# T`);
    const target = link(source, "x");
    expect([target.hasAttribute("href"), target.dataset.localHref, target.tabIndex, target.getAttribute("role")]).toEqual([false, href, 0, "link"]);
    expect(link(source, "here").outerHTML).toBe('<a href="#t">here</a>');
  });

  it("are as written in the reader, which follows them itself", async () => {
    const { document: read } = await renderReaderDocument("[x](docs/other.md) [w](https://example.org)", DEFAULT_SETTINGS);
    expect([link(read, "x").outerHTML, link(read, "w").outerHTML]).toEqual(['<a href="docs/other.md">x</a>', '<a href="https://example.org">w</a>']);
  });
});

describe("a click on the pages", () => {
  function preview(markdown: string) {
    const onLocalLink = vi.fn();
    const canvas = mountCanvas(document.body, { onZoom: () => {}, onLocalLink });
    canvas.host.append(pages(markdown));
    return { host: canvas.host, onLocalLink };
  }

  it("reports a link to a file, by mouse and by keyboard, and leaves web links to the browser", () => {
    const { host, onLocalLink } = preview("[*x*](docs/other.md) [w](https://example.org)");
    click(host.querySelector("em")!);
    link(host, "x").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(onLocalLink.mock.calls).toEqual([["docs/other.md"], ["docs/other.md"]]);
    expect(click(link(host, "w"))).toBe(true);
    expect(onLocalLink).toHaveBeenCalledTimes(2);
    expect(click(link(host, "x"))).toBe(false); // in a summary the browser would go on to close the section
  });

  it("scrolls to a heading that shares its name with a part of the app, and to the top", () => {
    const { host } = preview("[a](#canvas) [b](#plain) [c](#top) [d](#nowhere)\n\n## Canvas\n\n## Plain");
    const scrolled = vi.fn();
    Element.prototype.scrollIntoView = function (this: Element) { scrolled(this.tagName, this.textContent); };
    try {
      // The browser would take #canvas to the app's own element, and has no #top to scroll here.
      expect([click(link(host, "a")), click(link(host, "b")), click(link(host, "d"))]).toEqual([false, true, true]);
      expect(scrolled.mock.calls).toEqual([["H2", "Canvas"]]);
      const canvas = document.getElementById("canvas")!;
      canvas.scrollTop = 500;
      expect(click(link(host, "c"))).toBe(false);
      expect(canvas.scrollTop).toBe(0);
    } finally { delete (Element.prototype as Partial<Element>).scrollIntoView; }
  });

  it("says in the app why nothing opened, except where the host opens local links", () => {
    for (const opensLocalLinks of [false, true]) {
      document.body.innerHTML = '<div id="app"></div>';
      const app = App.init(document.getElementById("app")!, { inputHandlers: false, opensLocalLinks });
      const host = document.getElementById("paged-output")!;
      host.append(pages("[x](docs/other.md)"));
      const address = window.location.href;
      click(link(host, "x"));
      const banner = document.getElementById("warning-banner")!;
      expect(banner.hidden).toBe(opensLocalLinks);
      if (!opensLocalLinks) expect(banner.textContent).toContain("“docs/other.md” was not opened");
      expect(window.location.href).toBe(address);
      app.destroy();
    }
  });
});
