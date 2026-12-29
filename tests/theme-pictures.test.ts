import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS } from "../src/app/settings";
import { buildPaginationSource } from "../src/render/buildSource";
import { createMarkdown, renderMarkdown } from "../src/render/markdown";
import { markUnloaded } from "../src/render/missingImage";

const documentCss = readFileSync("src/styles/document.css", "utf8");
const readerCss = readFileSync("src/desktop/reader.css", "utf8");
const md = createMarkdown(null, DEFAULT_SETTINGS);
const PNG = "data:image/png;base64,iVBORw0KGgo=";
function show(text: string) {
  const { html, warnings } = renderMarkdown(md, text);
  const root = document.createElement("div");
  root.innerHTML = html;
  const images = [...root.querySelectorAll("img")].map(image =>
    [image.getAttribute("data-local-src") ?? image.getAttribute("src"), image.className.replace("theme-", "").replace("-only", "")].join(" ").trim());
  return { root, html, images, warnings: warnings.map(warning => warning.message) };
}
const picture = (sources: string, image = '<img alt="Logo" src="light.png" width="200">'): string => `<picture>\n${sources}\n${image}\n</picture>`;
const dark = '<source media="(prefers-color-scheme: dark)" srcset="dark.png">';

describe("pictures that come in a light and a dark version", () => {
  it.each([
    ["a dark source", picture(dark), ["light.png light", "dark.png dark"]],
    ["a light source", picture('<source media="( prefers-color-scheme:LIGHT )" srcset="day.png 1x, day@2x.png 2x">'), ["day.png light", "light.png dark"]],
    ["both", picture(`${dark}<source media="(prefers-color-scheme: light)" srcset="day.png">`), ["day.png light", "dark.png dark"]],
    ["the first of two dark sources", picture(`${dark}<source media="(prefers-color-scheme: dark)" srcset="other.png">`), ["light.png light", "dark.png dark"]],
    ["the first dark source in a format shown here", picture('<source media="(prefers-color-scheme: dark)" type="image/avif" srcset="dark.avif">' + dark), ["light.png light", "dark.png dark"]],
    ["a dark source in a format not shown here", picture(dark.replace("dark.png", "dark.avif")), ["light.png"]],
    ["the dark source for any width before one for a phone", picture(dark.replace("(p", "(max-width: 600px) and (p").replace("dark.png", "phone.png") + dark), ["light.png light", "dark.png dark"]],
    ["a dark source for wide windows, when it is the only one", picture(dark.replace("(p", "screen and (min-width: 600px) and (p")), ["light.png light", "dark.png dark"]],
    ["the image itself before a light source for a phone", picture(["dark", "light"].map(theme => `<source media="(max-width: 600px) and (prefers-color-scheme: ${theme})" srcset="${theme}-m.png">`).join("") + dark), ["light.png light", "dark.png dark"]],
    ["the image itself before the only light source, for a phone", picture('<source media="(prefers-color-scheme: light) and (max-width: 600px)" srcset="light-m.png">'), ["light.png"]],
    ["the image itself as the dark one before a dark source for a phone", picture('<source media="(prefers-color-scheme: light)" srcset="day.png"><source media="(prefers-color-scheme: dark) and (max-width: 600px)" srcset="dark-m.png">'), ["day.png light", "light.png dark"]],
    ["a dark source for wide windows beside a light source", picture('<source media="(prefers-color-scheme: dark) and (min-width: 601px)" srcset="dark.png"><source media="(prefers-color-scheme: light)" srcset="light.png">'), ["light.png light", "dark.png dark"]],
    ["a light source for wide windows over a dark image", picture('<source media="(prefers-color-scheme: light) and (max-width: 600px)" srcset="day-m.png"><source media="(prefers-color-scheme: light) and (min-width: 601px)" srcset="day.png">', '<img alt="Logo" src="night.png">'), ["day.png light", "night.png dark"]],
    ["a dark source for a phone when the image is the light one", picture('<source media="(prefers-color-scheme: light)" srcset="light.png"><source media="(prefers-color-scheme: dark) and (max-width: 600px)" srcset="dark-m.png">'), ["light.png light", "dark-m.png dark"]],
    ["the widest file in a format shown here", picture(dark.replace("dark.png", "d.png 320w, d.avif 1280w")), ["light.png light", "d.png dark"]],
    ["the widest file of a source listed by width", picture(dark.replace("dark.png", "d-320.png 320w, d-1280.png 1280w")), ["light.png light", "d-1280.png dark"]],
    ["a negated or a listed theme as no theme", picture(dark.replace("(p", "not all and (p") + dark.replace("(p", "print, (p")), ["light.png"]],
    ["other formats only", picture('<source type="image/webp" srcset="light.webp"><source media="(min-width: 800px)" srcset="wide.png">'), ["light.png"]],
    ["GitHub's address endings", "![Logo](light.png#gh-light-mode-only)![Logo](dark.png#gh-dark-mode-only)", ["light.png#gh-light-mode-only light", "dark.png#gh-dark-mode-only dark"]],
    ["other sizes of one image", '<img src="a.png" srcset="a.png, a@2x.png 2x">', ["a.png"]],
    ["sizes without a plain address", '<img srcset="a.png 1x, a@2x.png 2x">', ["a.png"]],
  ])("reads %s, and calls none of it blocked", (_name, text, images) => {
    const shown = show(text);
    expect(shown.images).toEqual(images);
    expect(shown.warnings).toEqual([]);
    expect(shown.html).not.toMatch(/<source|srcset/);
  });

  it("keeps the size and the words of the image on both", () => {
    const { root } = show(picture(dark));
    for (const image of root.querySelectorAll("img")) expect([image.alt, image.width]).toEqual(["Logo", 200]);
  });

  it.each([
    ["a remote dark source", picture(dark.replace("dark.png", "https://example.com/dark.png")), ["light.png"], 1],
    ["a source with one remote size", picture(dark.replace("dark.png", "dark.png 1x, //example.com/d.png 2x")), ["light.png"], 1],
    ["a remote size of an image", '<img src="a.png" srcset="https://example.com/a.png 2x">', ["a.png"], 1],
    ["a remote size after one without a size", '<img src="a.png" srcset="a.png, https://example.com/a.png 2x">', ["a.png"], 1],
    ["a remote size written against the comma", '<img src="a.png" srcset="b.png 1x,https://example.com/a.png 2x">', ["a.png"], 1],
    ["a video's source", '<video><source src="https://example.com/a.mp4"></video>', [], 1],
    ["an embedded source, whose address the sanitizer does not take", picture(dark.replace("dark.png", PNG)), ["light.png"], 1],
    ["a script in place of a picture", picture('<source media="(prefers-color-scheme: dark)" srcset="javascript:alert(1)">'), ["light.png"], 1],
  ])("still blocks and counts %s", (_name, text, images, count) => {
    const shown = show(text);
    expect(shown.images).toEqual(images);
    expect(shown.warnings).toEqual([expect.stringContaining(`Blocked ${count} `)]);
    expect(shown.html).not.toMatch(/example\.com|javascript|<source|srcset/);
  });

  it("puts only the light one on the pages, and no empty link", () => {
    const linked = "[![Logo](l.png#gh-light-mode-only)](https://example.com) [![Logo](d.png#gh-dark-mode-only)](https://example.com)";
    const source = buildPaginationSource(show(`${picture(dark)}\n\n${linked}\n\n<p class="theme-dark-only">Words stay.</p>`).html, DEFAULT_SETTINGS);
    expect([...source.querySelectorAll("img")].map(image => image.dataset.localSrc)).toEqual(["light.png", "l.png#gh-light-mode-only"]);
    expect(source.querySelectorAll("a")).toHaveLength(1);
    expect(source.textContent).toContain("Words stay.");
  });

  it("keeps an id once, on what shows in both themes", () => {
    const { root } = show(picture(dark, '<img id="logo" alt="Logo" src="light.png">'));
    expect([...root.querySelectorAll('[id$="logo"]')].map(element => element.localName)).toEqual(["picture"]);
  });

  it("shows one at a time in the reader, whatever display the document gives them", () => {
    const { html } = show(`${picture(dark, '<img alt="Logo" src="light.png" style="display:block !important;margin:auto">')}

[![B](l.png#gh-light-mode-only)](https://example.com) [![B](d.png#gh-dark-mode-only)](https://example.com)

<p class="theme-dark-only">Words stay.</p>`);
    const sheet = document.createElement("style");
    sheet.textContent = [documentCss, readerCss].join("\n");
    document.head.append(sheet);
    document.body.innerHTML = `<article class="doc reader-document">${html}</article>`;
    const shown = (): string[] => [...document.querySelectorAll<HTMLElement>("article :is(img, a, p[class])")]
      .filter(element => getComputedStyle(element).display !== "none").map(element => element.dataset.localSrc ?? element.localName);
    for (const theme of [undefined, "light", "sepia"]) {
      if (theme) document.documentElement.dataset.appTheme = theme;
      expect(shown()).toEqual(["light.png", "a", "l.png#gh-light-mode-only", "p"]);
    }
    document.documentElement.dataset.appTheme = "dark";
    expect(shown()).toEqual(["dark.png", "a", "d.png#gh-dark-mode-only", "p"]);
    delete document.documentElement.dataset.appTheme;
    sheet.remove();
    document.body.innerHTML = "";
  });

  it("the words in place of one that did not load go with its theme", () => {
    const { root } = show(picture(dark));
    markUnloaded(root);
    expect([...root.querySelectorAll(".missing-image")].map(note => [note.className, note.textContent])).toEqual([
      ["missing-image theme-light-only", "Logo (light.png could not be loaded)"],
      ["missing-image theme-dark-only", "Logo (dark.png could not be loaded)"],
    ]);
  });
});
