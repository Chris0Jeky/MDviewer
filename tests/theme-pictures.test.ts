import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS } from "../src/app/settings";
import { buildPaginationSource } from "../src/render/buildSource";
import { createMarkdown, renderMarkdown } from "../src/render/markdown";
import { markUnloaded } from "../src/render/missingImage";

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
    ["a video's source", '<video><source src="https://example.com/a.mp4"></video>', [], 1],
    ["an embedded source, whose address the sanitizer does not take", picture(dark.replace("dark.png", PNG)), ["light.png"], 1],
    ["a script in place of a picture", picture('<source media="(prefers-color-scheme: dark)" srcset="javascript:alert(1)">'), ["light.png"], 1],
  ])("still blocks and counts %s", (_name, text, images, count) => {
    const shown = show(text);
    expect(shown.images).toEqual(images);
    expect(shown.warnings).toEqual([expect.stringContaining(`Blocked ${count} `)]);
    expect(shown.html).not.toMatch(/example\.com|javascript|<source|srcset/);
  });

  it("puts only the light one on the pages", () => {
    const source = buildPaginationSource(show(picture(dark)).html, DEFAULT_SETTINGS);
    expect([...source.querySelectorAll("img")].map(image => image.dataset.localSrc)).toEqual(["light.png"]);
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
