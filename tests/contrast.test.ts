import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { CODE_THEME_PAIRS, getHighlighter } from "../src/render/highlight";
import { createMarkdown, renderMarkdown } from "../src/render/markdown";
import { mountEditor } from "../src/ui/Editor";
import { DEFAULT_SETTINGS, type CodeThemeId } from "../src/app/settings";
import { renderReaderDocument } from "../src/desktop/render";

// Vitest hands out empty stylesheets; the embedded reader's are the real ones.
const inline = vi.hoisted(() => async (file: string) => ({ default: (await import("node:fs")).readFileSync(file, "utf8") }));
vi.mock("katex/dist/katex.min.css?inline", () => inline("node_modules/katex/dist/katex.min.css"));
vi.mock("../src/desktop/reader.css?inline", () => inline("src/desktop/reader.css"));
vi.mock("../src/styles/document.css?inline", () => inline("src/styles/document.css"));
vi.mock("../src/styles/shiki.css?inline", () => inline("src/styles/shiki.css"));

/** Text people read must stand out from what is behind it. Measured on the real stylesheets. */
const TEXT = 4.5;
const TOKEN = 3;

const css = (...names: string[]): string => names.map(name => readFileSync(`src/${name}`, "utf8")).join("\n");
const READER = css("styles/document.css", "styles/shiki.css", "desktop/reader.css", "desktop/shell/shell.css");
const WORKSPACE = css("styles/app.css", "styles/editor.css");

type Rgba = [number, number, number, number];
function parse(color: string): Rgba {
  const hex = /^#([0-9a-f]{6})/i.exec(color)?.[1];
  if (hex) return [0, 2, 4].map(i => parseInt(hex.slice(i, i + 2), 16)).concat(1) as Rgba;
  const parts = /^rgba?\(([^)]+)\)/.exec(color)?.[1]!.split(/[\s,/]+/).filter(Boolean).map(Number);
  if (!parts) throw new Error(`Not a colour: ${color}`);
  return [parts[0]!, parts[1]!, parts[2]!, parts[3] ?? 1];
}
function luminance(color: Rgba): number {
  const [r, g, b] = color.slice(0, 3).map(v => v / 255).map(v => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}
function contrast(a: string, b: string): number {
  const [x, y] = [luminance(parse(a)), luminance(parse(b))];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}
/** The colour painted behind an element: its nearest ancestor with a solid background. */
function behind(node: Element): string {
  for (let at: Element | null = node; at; at = at.parentElement) {
    const color = getComputedStyle(at).backgroundColor;
    if (color && parse(color)[3] === 1) return color;
  }
  throw new Error("nothing solid behind the text");
}
function show(theme: string, sheet: string, body: string): void {
  document.documentElement.setAttribute("data-app-theme", theme);
  const style = document.createElement("style");
  style.textContent = sheet;
  document.head.replaceChildren(style);
  document.body.innerHTML = body;
}

afterEach(() => {
  document.documentElement.removeAttribute("data-app-theme");
  document.head.replaceChildren();
  document.body.replaceChildren();
});

const INSIDE = `Plain **bold** and [a link](https://example.com) with \`code\` and a note[^1].

## A heading

###### A small <mark>heading</mark>

> A quote with [a link](https://example.com)

Press <kbd>Ctrl</kbd>, <mark>marked</mark>, <mark style="background: #fff3a3">marked in its own colour</mark>, $x^2$ and a mistake: $\\notacommand{y}$, $\\sqrt{$

- [x] done
- [ ] open
- [-] dropped

| Name | Count |
| --- | --- |
| cell | \`1\` |
`;
const CALLOUTS = [
  ...["note", "tip", "warning", "danger"].map(kind => `:::${kind}\n${INSIDE}\n:::`),
  ...["NOTE", "TIP", "IMPORTANT", "WARNING", "CAUTION"].map(kind => `> [!${kind}]\n${INSIDE.trim().split("\n").map(line => `> ${line}`).join("\n")}`),
];

describe("contrast: callouts in the reader", () => {
  for (const theme of ["light", "dark", "sepia"]) {
    it(`${theme}: everything written in a callout can be read`, async () => {
      show(theme, READER, '<article class="doc reader-document"></article>');
      const article = document.querySelector("article")!;
      const rendered = await renderReaderDocument(CALLOUTS.join("\n\n") + "\n\n[^1]: The note.\n", DEFAULT_SETTINGS);
      article.append(...rendered.document.childNodes);
      expect(article.querySelectorAll(".callout")).toHaveLength(CALLOUTS.length);

      const poor = new Set<string>();
      const seen = new Set<string>();
      const walk = document.createTreeWalker(article, NodeFilter.SHOW_TEXT);
      while (walk.nextNode()) {
        const node = walk.currentNode.parentElement!;
        const callout = node.closest(".callout");
        if (!callout || !walk.currentNode.textContent!.trim()) continue;
        const color = getComputedStyle(node).color;
        const ratio = contrast(color, behind(node));
        seen.add(node.closest("h2") ? "h2" : node.localName);
        if (ratio < TEXT) poor.add(`${ratio.toFixed(2)} ${node.localName} in ${callout.className}`);
      }
      expect([...seen]).toEqual(expect.arrayContaining(["p", "a", "strong", "code", "h2", "h6", "th", "td", "kbd", "mark"]));
      expect([...poor]).toEqual([]);

      expect(article.querySelectorAll(".callout .katex-error")).toHaveLength(2 * CALLOUTS.length);

      // The box of a task, and the edges a wide table fades into, belong to the callout too.
      const callout = article.querySelector(".callout")!;
      const box = callout.querySelector(".am-box, input[type=checkbox]")!;
      expect(contrast(getComputedStyle(box).borderTopColor, behind(callout))).toBeGreaterThanOrEqual(3);
      for (const done of article.querySelectorAll('.callout .am-box[data-mark="x"]')) {
        expect(contrast("#ffffff", getComputedStyle(done).backgroundColor), "the white tick").toBeGreaterThanOrEqual(3);
      }
      expect(article.querySelectorAll('.callout .am-box[data-mark="x"]').length).toBeGreaterThan(0);
      expect(contrast(getComputedStyle(callout).color, getComputedStyle(callout.querySelector(".reader-table")!).getPropertyValue("--reader-paper").replace(/^#fff$/, "#ffffff")))
        .toBeGreaterThanOrEqual(TEXT);
    }, 30_000);
  }

  it("dark: a callout is a dark tint of its own hue, with the theme's text in it", async () => {
    show("dark", READER, '<article class="doc reader-document"></article>');
    const article = document.querySelector("article")!;
    article.append(...(await renderReaderDocument(CALLOUTS.join("\n\n"), DEFAULT_SETTINGS)).document.childNodes);
    const page = getComputedStyle(article).backgroundColor;
    const bars = new Set<string>();
    for (const callout of article.querySelectorAll(".callout")) {
      const { backgroundColor: box, borderLeftColor, borderInlineStartColor, color } = getComputedStyle(callout);
      const bar = borderInlineStartColor || borderLeftColor;
      expect(contrast(box, page), `${callout.className}: near the page`).toBeLessThan(1.3);
      expect(box, callout.className).not.toBe(page);
      expect(Math.min(contrast(bar, box), contrast(bar, page)), `${callout.className}: its bar`).toBeGreaterThanOrEqual(3);
      expect(color).toBe(getComputedStyle(article).color);
      for (const [selector, property] of [["h2", "color"], ["p a", "color"], ["blockquote", "color"], [":not(pre) > code", "color"], ["thead th", "backgroundColor"]] as const) {
        const inside = getComputedStyle(callout.querySelector(selector)!)[property];
        const outside = document.createElement("div");
        outside.innerHTML = '<h2></h2><p><a href="#x"></a><code></code></p><blockquote></blockquote><table><thead><tr><th></th></tr></thead></table>';
        article.append(outside);
        expect(inside, `${selector} as on the page`).toBe(getComputedStyle(outside.querySelector(selector)!)[property]);
        outside.remove();
      }
      bars.add(bar);
    }
    expect(bars.size, "note, tip, warning, danger and important; caution is red too").toBe(5);
  }, 30_000);

  it("dark: the note of a diagram that failed is dark too, the diagram itself keeps its white", () => {
    show("dark", READER, `<article class="doc reader-document"><figure class="mermaid-figure"><div class="diagram-error">Failed</div><pre><code>graph</code></pre></figure>
      <figure class="mermaid-figure"><svg></svg></figure></article>`);
    const page = getComputedStyle(document.querySelector("article")!).backgroundColor;
    const [failed, drawn] = document.querySelectorAll("figure");
    for (const node of [failed!.querySelector("div")!, failed!.querySelector("code")!]) {
      expect(contrast(behind(node), page)).toBeLessThan(1.3);
      expect(contrast(getComputedStyle(node).color, behind(node))).toBeGreaterThanOrEqual(TEXT);
    }
    expect(contrast(behind(drawn!), "#ffffff")).toBe(1);
  });

  it("dark: on the pages, which are paper, a callout keeps its pale box and dark text", () => {
    show("dark", `${READER}\n${css("styles/preview.css", "styles/print.css")}`, "");
    const look = (theme: string): string[] => {
      document.documentElement.setAttribute("data-app-theme", theme);
      document.body.innerHTML = `<div id="paged-output"><div class="pagedjs_page"><div class="doc">${["note", "tip", "warning", "danger", "important", "caution"]
        .map(kind => `<div class="callout callout-${kind}"><p class="callout-title">T</p><p>x <mark>m</mark></p></div>`).join("")}</div></div></div>`;
      return [...document.querySelectorAll(".callout, .callout *")].map(node => {
        const style = getComputedStyle(node);
        return [style.backgroundColor, style.color, style.borderLeftColor].join(" ");
      });
    };
    const light = look("light");
    expect(light[0]).toContain("rgb(238, 244, 255)");
    expect(look("dark")).toEqual(light);
  });

  it("dark: a code block in a callout keeps its own dark side, line numbers included", () => {
    show("dark", READER, `<article class="doc reader-document"><div class="callout callout-note"><div class="reader-code">
      <pre class="shiki with-line-numbers" style="--shiki-dark:#e1e4e8;--shiki-dark-bg:#24292e;background-color:#fff;color:#24292e"><code><span class="line"><span style="color:#d73a49;--shiki-dark:#f97583">let</span></span></code></pre></div></div></article>`);
    const token = document.querySelector(".line span")!;
    expect(contrast(getComputedStyle(token).color, "#24292e")).toBeGreaterThanOrEqual(TEXT);
    // shiki.css paints the number at 60%, over the block's own background.
    const number = parse(getComputedStyle(document.querySelector(".line")!).getPropertyValue("--doc-fg-muted"));
    const painted = parse("#24292e").map((under, i) => Math.round(under * 0.4 + number[i]! * 0.6));
    expect(contrast(`rgb(${painted.slice(0, 3).join(",")})`, "#24292e")).toBeGreaterThanOrEqual(TOKEN);
  });
});

const GLYPHS = `- [ ] open
- [x] done
- [/] half
- [-] dropped
- [!] blocked
- [?] question

1. ( ) small
2. (x) large
`;
/** The colours a mark is drawn in: the strokes and fills of its background image. */
const drawn = (box: Element): string[] =>
  [...getComputedStyle(box).backgroundImage.matchAll(/(?:stroke|fill)='%23([0-9a-f]{6})'/g)].map(match => `#${match[1]}`);

describe("contrast: task and choice marks in the reader", () => {
  for (const theme of ["light", "dark", "sepia"]) for (const live of [false, true]) {
    it(`${theme}, ${live ? "clickable" : "static, as in a conversation file"}: every mark stands out, on the page and in a callout`, async () => {
      show(theme, READER, '<div class="desktop-reader"><article class="doc reader-document"></article></div>');
      const article = document.querySelector("article")!;
      await renderReaderDocument(`${GLYPHS}\n:::warning\n${GLYPHS}\n:::\n`, DEFAULT_SETTINGS, "", staged => {
        article.replaceChildren(...staged.childNodes);
        return article;
      }, { data: !live });
      const boxes = [...article.querySelectorAll(".am-box, .am-radio, .task-list-item-checkbox")];
      expect(boxes).toHaveLength(16);
      const poor: string[] = [];
      let inks = 0;
      for (const box of boxes) {
        const name = `${box.closest(".callout") ? "callout" : "page"} ${box.className} ${box.getAttribute("data-mark") ?? ""}`;
        const fill = getComputedStyle(box).backgroundColor;
        // The outline, or the box it fills, against the page; then the sign against the box.
        const edge = Math.max(contrast(getComputedStyle(box).borderTopColor, behind(box.parentElement!)), contrast(fill, behind(box.parentElement!)));
        if (edge < 3) poor.push(`${edge.toFixed(2)} edge of ${name}`);
        for (const ink of drawn(box)) {
          inks += 1;
          if (contrast(ink, fill) < 3) poor.push(`${contrast(ink, fill).toFixed(2)} sign in ${name}`);
        }
      }
      // One tick, half, dot; "!" and "?" are a stroke and a point each. Twice: page and callout.
      expect(inks).toBe(14);
      expect(poor).toEqual([]);
      for (const dropped of article.querySelectorAll(".am-dropped")) {
        expect(contrast(getComputedStyle(dropped).color, behind(dropped))).toBeGreaterThanOrEqual(TEXT);
      }
    }, 30_000);
  }
});

describe("the reader's own theme reaches what the browser draws", () => {
  it("the paper is light in every theme, for the SVG images on it too", () => {
    expect(readFileSync("src/styles/preview.css", "utf8")).toMatch(/\.pagedjs_page \{[^}]*color-scheme: light;/);
  });

  // Scroll bars, lists of choices and form fields follow `color-scheme`, not the page's colours.
  it.each([["light", "light"], ["dark", "dark"], ["sepia", "light"]])("%s", (theme, scheme) => {
    show(theme, READER, "");
    expect(getComputedStyle(document.documentElement).colorScheme).toBe(scheme);
  });
});

describe("contrast: the embedded reader", () => {
  for (const theme of ["light", "dark", "sepia"]) {
    it(`${theme}: its text and marks can be read, in the reader's own font and size`, async () => {
      await import("../src/embed/reader");
      const element = document.createElement("mdviewer-reader") as HTMLElement & { markdown: string };
      element.markdown = `${INSIDE}\n${GLYPHS}\n\n${CALLOUTS[2]}\n\n[^1]: The note.\n`;
      const shadow = element.shadowRoot!;
      await vi.waitFor(() => expect(shadow.querySelectorAll(".am-box").length).toBeGreaterThan(6), 20_000);
      // jsdom does not style a shadow tree: show the same sheet and nodes as a page, the host as its root.
      const sheet = shadow.querySelector("style")!.textContent!.replace(/:host\(((?::not\()?\[[^)]*\]\)?)\)/g, ":root$1").replace(/:host\b/g, ":root");
      expect(shadow.querySelector("style")!.textContent).not.toContain(":host:not("); // matches nothing; :host(:not(…)) does
      show(theme, sheet, shadow.querySelector(".desktop-reader")!.outerHTML);

      const article = document.querySelector("article")!;
      const poor = new Set<string>();
      const walk = document.createTreeWalker(article, NodeFilter.SHOW_TEXT);
      while (walk.nextNode()) {
        const node = walk.currentNode.parentElement!;
        if (!walk.currentNode.textContent!.trim()) continue;
        const ratio = contrast(getComputedStyle(node).color, behind(node));
        if (ratio < TEXT) poor.add(`${ratio.toFixed(2)} ${node.localName}`);
      }
      for (const box of article.querySelectorAll(".am-box, .am-radio")) for (const ink of drawn(box)) {
        const ratio = contrast(ink, getComputedStyle(box).backgroundColor);
        if (ratio < 3) poor.add(`${ratio.toFixed(2)} mark ${box.getAttribute("data-mark")}`);
      }
      expect([...poor]).toEqual([]);
      const box = getComputedStyle(article.querySelector(".callout-warning")!).backgroundColor;
      expect(contrast(box, getComputedStyle(article).backgroundColor)).toBeLessThan(1.3);
      expect(getComputedStyle(article).fontFamily).toContain("system-ui");
      expect(getComputedStyle(article).getPropertyValue("--doc-font-size")).toContain("17px");
      // A menu row under the pointer: its text on the hover colour, which shell.css gives the app.
      const root = getComputedStyle(document.documentElement);
      expect(contrast(root.getPropertyValue("--reader-fg"), root.getPropertyValue("--reader-hover") || "#eceff3")).toBeGreaterThanOrEqual(TEXT);
    }, 30_000);
  }
});

const COMMENTED = `\`\`\`ts
/** A comment, @param {string} name of the caller */
const a = 1; // a comment
\`\`\`

\`\`\`python
# a comment
\`\`\`

\`\`\`html
<!-- a comment -->
\`\`\`
`;
const commentsIn = (root: ParentNode): HTMLElement[] =>
  [...root.querySelectorAll<HTMLElement>(".shiki .line span")].filter(span => /comment|of the caller/.test(span.textContent!));

describe("contrast: comments in code blocks", () => {
  const ids = Object.keys(CODE_THEME_PAIRS) as CodeThemeId[];
  for (const theme of ["light", "dark", "sepia"]) {
    it(`reader, ${theme}: comments can be read in every code theme`, async () => {
      const poor: string[] = [];
      for (const id of ids) {
        show(theme, READER, `<article class="doc reader-document" data-code-theme="${id}"></article>`);
        const article = document.querySelector("article")!;
        article.append(...(await renderReaderDocument(COMMENTED, { ...DEFAULT_SETTINGS, codeTheme: id })).document.childNodes);
        const comments = commentsIn(article);
        expect(comments.length, id).toBeGreaterThanOrEqual(5);
        for (const span of comments) {
          const ratio = contrast(getComputedStyle(span).color, behind(span));
          if (ratio < TEXT) poor.push(`${id} ${ratio.toFixed(2)} ${span.textContent!.trim()}`);
        }
      }
      expect(poor).toEqual([]);
    }, 30_000);
  }

  it("pages and PDF: a theme's own comment colour stays, unless it is under 3:1", async () => {
    const hl = await getHighlighter();
    const colours: Record<string, string> = {};
    for (const id of ids) {
      show("light", READER, "");
      document.body.innerHTML = renderMarkdown(createMarkdown(hl, { ...DEFAULT_SETTINGS, codeTheme: id }), COMMENTED).html;
      const comments = commentsIn(document);
      expect(comments.length, id).toBeGreaterThanOrEqual(5);
      for (const span of comments) expect(contrast(getComputedStyle(span).color, behind(span)), id).toBeGreaterThanOrEqual(TOKEN);
      colours[id] = getComputedStyle(comments.at(-1)!).color;
    }
    expect(colours).toMatchObject({ github: "rgb(106, 115, 125)", vscode: "rgb(0, 128, 0)", catppuccin: "rgb(124, 127, 147)" });
  }, 30_000);
});

const SOURCE = `---
title: Notes
---

# Title

Plain words with **bold**, *italic*, \`code\` and [link](https://example.com).

> quote

- item
1. first

\`\`\`js
const a = 1; // comment
\`\`\`

<!-- comment -->
`;
/**
 * Colours the themes themselves draw fainter than 3:1 on a pale (or, for \`one\`, dark) page. We ship the
 * themes as their authors made them, so these stay; anything not listed must reach 3:1, and comments 4.5:1.
 */
const FAINT: Partial<Record<CodeThemeId, string[]>> = {
  one: ["#50a14f"], // strings on sepia
  catppuccin: ["#ea76cb", "#04a5e5", "#fe640b", "#7287fd"], // quotes, fence names, numbers; links on sepia
};
const HOSTS = {
  website: [WORKSPACE, '<div id="app"><div id="workspace" data-view-mode="split"></div></div>', "#workspace"],
  reader: [`${WORKSPACE}\n${READER}`, '<div id="reader-edit"></div>', "#reader-edit"],
} as const;

describe("contrast: the Markdown source pane", () => {
  for (const [host, [sheet, body, root]] of Object.entries(HOSTS)) for (const theme of ["light", "dark", "sepia"]) {
    it(`${host}, ${theme}: the source can be read in every code theme`, async () => {
      show(theme, sheet, body);
      const editor = mountEditor(document.querySelector<HTMLElement>(root)!, { codeTheme: "github", onInput: () => {} });
      editor.setDocument({ name: "notes.md", text: SOURCE });
      const poor: string[] = [];
      for (const id of Object.keys(CODE_THEME_PAIRS) as CodeThemeId[]) {
        editor.setCodeTheme(id);
        const first = (): HTMLElement | undefined => [...document.querySelectorAll<HTMLElement>("#editor-highlight .editor-line span")]
          .find(span => span.textContent!.includes("Plain words"));
        const before = first();
        await vi.waitFor(() => { expect(first()).toBeDefined(); if (id !== "github") expect(first()).not.toBe(before); }, 20_000);
        for (const span of document.querySelectorAll<HTMLElement>("#editor-highlight .editor-line span")) {
          if (!span.textContent!.trim()) continue;
          const color = getComputedStyle(span).color;
          const ratio = contrast(color, behind(span));
          const plain = span === first();
          const comment = span.textContent!.includes("comment");
          if (ratio >= (plain || comment ? TEXT : TOKEN)) continue;
          const hex = "#" + parse(color).slice(0, 3).map(v => v.toString(16).padStart(2, "0")).join("");
          if (!plain && !comment && FAINT[id]?.includes(hex)) continue;
          poor.push(`${id} ${hex} ${ratio.toFixed(2)} ${span.textContent!.trim()}`);
        }
      }
      editor.destroy();
      expect([...new Set(poor)]).toEqual([]);
    }, 60_000);

    it(`${host}, ${theme}: the word count and the hint in an empty pane can be read`, () => {
      show(theme, sheet, body);
      const editor = mountEditor(document.querySelector<HTMLElement>(root)!, { codeTheme: "github", onInput: () => {}, placeholder: "Type" });
      const stat = document.querySelector(".editor-stat")!;
      expect(contrast(getComputedStyle(stat).color, behind(stat))).toBeGreaterThanOrEqual(TEXT);
      const hint = getComputedStyle(editor.input, "::placeholder").color;
      expect(contrast(hint, behind(editor.input))).toBeGreaterThanOrEqual(TEXT);
      editor.destroy();
    });
  }
});
