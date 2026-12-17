import { describe, it, expect, beforeAll } from "vitest";
import type { HighlighterCore } from "shiki/core";
import { createMarkdown, renderMarkdown, SLUGIFY } from "../src/render/markdown";
import { ensureLang, getHighlighter } from "../src/render/highlight";
import { DEFAULT_SETTINGS, type Settings } from "../src/app/settings";
import { sanitizeMermaidSvg } from "../src/render/sanitize";

let hl: HighlighterCore;

beforeAll(async () => {
  hl = await getHighlighter();
}, 30_000);

function render(src: string, patch: Partial<Settings> = {}): { html: string; warnings: unknown[] } {
  const md = createMarkdown(hl, { ...DEFAULT_SETTINGS, ...patch });
  return renderMarkdown(md, src);
}

/** Parse an HTML fragment into a detached container so we can query it. */
function frag(html: string): HTMLElement {
  const div = document.createElement("div");
  div.innerHTML = html;
  return div;
}

describe("markdown: decoded fence labels", () => {
  it("preserves lowercase alias classes and decoded metadata", async () => {
    await ensureLang(hl, "cs");
    const result = render("```cs&#32;{2}&#32;title=example\npublic class Person {}\npublic class Other {}\n```");
    const root = frag(result.html);
    expect(root.querySelector("pre.shiki code")?.className).toBe("language-cs");
    expect(root.querySelector(".line.highlighted")?.textContent).toBe("public class Other {}");
    expect(root.querySelectorAll("pre.shiki span[style]").length).toBeGreaterThan(1);
    expect(result.warnings).toEqual([]);
  });

  it.each(["&#109;ermaid", "language-&#109;ermaid"])("preserves %s as diagram source with Shiki active", label => {
    const result = render(`\`\`\`${label}\ngraph TD\nA-->B\n\`\`\``);
    const root = frag(result.html);
    expect(root.querySelector("code.language-mermaid")).not.toBeNull();
    expect(root.querySelector("code.language-mermaid")?.textContent).toContain("graph TD");
    expect(root.querySelector("pre.shiki")).toBeNull();
    expect(result.warnings).toEqual([]);
  });

  it.each([
    ["&amp;#99;s", "&#99;s"],
    ["&amp;#109;ermaid", "&#109;ermaid"],
  ])("decodes %s only once for rendering and warnings", async (info, decoded) => {
    await ensureLang(hl, "cs");
    const result = render(`\`\`\`${info}\npublic record Person(string Name);\n\`\`\``);
    const root = frag(result.html);
    expect(root.querySelector("pre code")?.className).toBe("language-text");
    expect(root.querySelectorAll("pre span[style]")).toHaveLength(0);
    expect(result.warnings).toEqual([{
      kind: "lang", message: `Code language "${decoded}" is not bundled; rendered as plain text.`,
    }]);
  });
});

describe("SLUGIFY", () => {
  it("lowercases, collapses whitespace runs to a single hyphen, and strips punctuation", () => {
    expect(SLUGIFY("Hello World")).toBe("hello-world");
    // \s+ collapses any run of whitespace to ONE hyphen, and outer space is trimmed.
    expect(SLUGIFY("  Trim  Me  ")).toBe("trim-me");
    // Each single inter-token space becomes one hyphen; the punctuation chars are then
    // stripped, leaving the four separators between the five tokens.
    expect(SLUGIFY("Symbols! @ # $ %")).toBe("symbols----");
  });

  it("is deterministic", () => {
    expect(SLUGIFY("Section 1: Intro")).toBe(SLUGIFY("Section 1: Intro"));
  });
});

describe("markdown: headings and anchors", () => {
  it("gives headings an id derived from SLUGIFY", () => {
    const { html } = render("# Hello World\n\n## A Second Section");
    const root = frag(html);
    const h1 = root.querySelector("h1");
    const h2 = root.querySelector("h2");
    expect(h1?.id).toBe(SLUGIFY("Hello World"));
    expect(h2?.id).toBe(SLUGIFY("A Second Section"));
  });

  it("adds a header anchor element to headings", () => {
    const { html } = render("# Title");
    expect(frag(html).querySelector(".header-anchor")).not.toBeNull();
  });
});

describe("markdown: TOC anchors match heading slugs", () => {
  it("[[toc]] links resolve to the exact heading ids", () => {
    const src = ["[[toc]]", "", "# Alpha One", "", "## Beta Two", "", "### Gamma Three"].join("\n");
    const root = frag(render(src).html);

    const headingIds = Array.from(root.querySelectorAll("h1[id], h2[id], h3[id]")).map(
      (h) => h.id,
    );
    expect(headingIds).toContain(SLUGIFY("Alpha One"));

    const tocLinks = Array.from(root.querySelectorAll("nav.toc a, .toc a")).map((a) =>
      (a.getAttribute("href") ?? "").replace(/^#/, ""),
    );
    expect(tocLinks.length).toBeGreaterThan(0);
    // every toc target must be a real heading id (no broken links)
    for (const target of tocLinks) {
      expect(headingIds, `toc target #${target}`).toContain(target);
    }
  });
});

describe("markdown: callouts", () => {
  it("renders ::: note/tip/warning/danger as .callout.callout-<kind> with a title", () => {
    for (const kind of ["note", "tip", "warning", "danger"] as const) {
      const { html } = render(`::: ${kind}\nBody text\n:::`);
      const root = frag(html);
      const box = root.querySelector(`.callout.callout-${kind}`);
      expect(box, `callout-${kind}`).not.toBeNull();
      expect(box?.querySelector(".callout-title")).not.toBeNull();
    }
  });

  it("uses a custom title when supplied on the fence", () => {
    const { html } = render("::: warning Heads up\nCareful\n:::");
    const title = frag(html).querySelector(".callout-warning .callout-title");
    expect(title?.textContent).toContain("Heads up");
  });

  it("renders GitHub alerts as callouts with the marker removed and inline body kept", () => {
    const cases = [
      ["NOTE", "note"],
      ["TIP", "tip"],
      ["IMPORTANT", "important"],
      ["WARNING", "warning"],
      ["CAUTION", "caution"],
    ] as const;
    for (const [marker, kind] of cases) {
      const { html } = render(`> [!${marker}]\n> Body **bold** text`);
      const root = frag(html);
      const box = root.querySelector(`.callout.callout-${kind}`);
      expect(box, marker).not.toBeNull();
      expect(box?.getAttribute("data-alert")).toBe(marker.toLowerCase());
      expect(box?.textContent).not.toContain(`[!${marker}]`);
      expect(box?.querySelector(".callout-title")).not.toBeNull();
      expect(box?.querySelector("p:not(.callout-title)")?.textContent).toContain("Body");
      expect(box?.querySelector("strong")?.textContent).toBe("bold");
      expect(root.querySelector("blockquote"), marker).toBeNull();
    }
  });

  it("renders a same-line GitHub alert body and a lowercase marker", () => {
    const { html } = render("> [!tip] Saved **locally**.");
    const root = frag(html);
    const box = root.querySelector(".callout.callout-tip");
    expect(box).not.toBeNull();
    expect(box?.textContent).not.toContain("[!tip]");
    expect(box?.querySelector("strong")?.textContent).toBe("locally");
  });

  it("keeps later paragraphs of a GitHub alert and drops a marker-only first paragraph", () => {
    const root = frag(render("> [!WARNING]\n>\n> First\n>\n> Second").html);
    const box = root.querySelector(".callout.callout-warning");
    expect(box).not.toBeNull();
    expect(box?.querySelectorAll("p:not(.callout-title)").length).toBe(2);
    expect(box?.textContent).toContain("First");
    expect(box?.textContent).toContain("Second");
  });

  it("leaves ordinary blockquotes, unknown markers and non-leading markers unchanged", () => {
    for (const src of ["> Ordinary **quote**", "> [!UNKNOWN]\n> Body", "> Lead-in\n> [!NOTE]\n> Body"]) {
      const root = frag(render(src).html);
      expect(root.querySelector(".callout"), src).toBeNull();
      expect(root.querySelector("blockquote"), src).not.toBeNull();
    }
    const root = frag(render("> Ordinary **quote**").html);
    expect(root.querySelector("blockquote strong")?.textContent).toBe("quote");
  });
});

describe("markdown: footnotes", () => {
  it("emits an end-of-document footnotes section with a backref", () => {
    const { html } = render("Statement.[^a]\n\n[^a]: The note body.");
    const root = frag(html);
    expect(root.querySelector(".footnotes")).not.toBeNull();
    expect(root.querySelector(".footnote-backref")).not.toBeNull();
    expect(root.textContent).toContain("The note body.");
  });
});

describe("markdown: task lists", () => {
  it("marks checkbox list items with the task-list-item class", () => {
    const { html } = render("- [x] done\n- [ ] todo");
    const items = frag(html).querySelectorAll(".task-list-item");
    expect(items.length).toBe(2);
    const inputs = frag(html).querySelectorAll<HTMLInputElement>("input[type='checkbox']");
    expect(inputs.length).toBe(2);
    expect(Array.from(inputs).every((input) => input.disabled)).toBe(true);
  });
});

describe("markdown: untrusted HTML", () => {
  it("removes executable markup and event handlers", () => {
    const { html, warnings } = render(
      '<script>globalThis.pwned = true</script><img src="x" onerror="globalThis.pwned=true">',
    );
    const root = frag(html);
    expect(root.querySelector("script")).toBeNull();
    expect(root.querySelector("img")?.hasAttribute("onerror")).toBe(false);
    expect(warnings).toContainEqual(expect.objectContaining({ kind: "security" }));
  });

  it("blocks remote media and CSS fetches but keeps embedded raster images", () => {
    const { html } = render(
      [
        '<img id="remote" src="https://example.test/tracker.png">',
        '<img id="embedded" src="data:image/png;base64,AA==">',
        '<span id="styled" style="color:red;background:url(https://example.test/x)">x</span>',
        '<span id="image-set" style="background-image:image-set(&quot;https://example.test/x&quot; 1x)">y</span>',
        '<span id="escaped-url" style="background:u\\72l(https://example.test/x)">z</span>',
      ].join(""),
    );
    const root = frag(html);
    expect(root.querySelector("#remote")?.hasAttribute("src")).toBe(false);
    expect(root.querySelector("#embedded")?.getAttribute("src")).toBe(
      "data:image/png;base64,AA==",
    );
    expect(root.querySelector("#styled")?.hasAttribute("style")).toBe(false);
    expect(root.querySelector("#image-set")?.hasAttribute("style")).toBe(false);
    expect(root.querySelector("#escaped-url")?.hasAttribute("style")).toBe(false);
  });

  it("rejects SVG data images", () => {
    const { html } = render(
      '<img id="svg" alt="unsafe svg" src="data:image/svg+xml,%3Csvg%3E%3C/svg%3E">',
    );
    const root = frag(html);
    expect(root.querySelector("#svg")?.hasAttribute("src")).toBe(false);
  });

  it("blocks remote URLs in SVG presentation attributes but keeps local fragments", () => {
    const { html } = render(
      '<svg><rect id="remote" fill="url(https://example.test/fill.svg#x)" filter="url(https://example.test/filter.svg#f)"/><rect id="escaped" stroke="u\\72l(https://example.test/stroke.svg#x)"/><rect id="local" fill="url(#gradient)"/></svg>',
    );
    const root = frag(html);
    expect(root.querySelector("#remote")?.hasAttribute("fill")).toBe(false);
    expect(root.querySelector("#remote")?.hasAttribute("filter")).toBe(false);
    expect(root.querySelector("#escaped")?.hasAttribute("stroke")).toBe(false);
    expect(root.querySelector("#local")?.getAttribute("fill")).toBe("url(#gradient)");
  });

  it("preserves safe raw HTML and user-initiated links", () => {
    const { html } = render(
      '<details open><summary>More</summary><p><a href="https://example.test">Open</a></p></details>',
    );
    const root = frag(html);
    expect(root.querySelector("details[open] summary")?.textContent).toBe("More");
    expect(root.querySelector("a")?.getAttribute("href")).toBe("https://example.test");
  });
});

describe("Mermaid SVG sanitization", () => {
  it("keeps safe generated styles and labels while stripping remote resources", () => {
    const { html } = sanitizeMermaidSvg(
      '<svg><style>.node{fill:#fff}</style><text>Node label</text><image href="https://example.test/x.svg" /></svg>',
    );
    const root = frag(html);
    expect(root.querySelector("style")?.textContent).toContain(".node");
    expect(root.querySelector("text")?.textContent).toBe("Node label");
    expect(root.querySelector("image")?.hasAttribute("href")).toBe(false);
  });

  it("removes generated styles that contain a resource fetch", () => {
    const { html } = sanitizeMermaidSvg(
      '<svg><style>.node{fill:url(https://example.test/x.svg)}</style><text>Safe label</text></svg>',
    );
    const root = frag(html);
    expect(root.querySelector("style")).toBeNull();
    expect(root.querySelector("text")?.textContent).toBe("Safe label");
  });

  it("removes generated styles with escaped resource functions", () => {
    const { html } = sanitizeMermaidSvg(
      '<svg><style>.node{fill:u\\72l(https://example.test/x.svg)}</style><text>Safe label</text></svg>',
    );
    const root = frag(html);
    expect(root.querySelector("style")).toBeNull();
    expect(root.querySelector("text")?.textContent).toBe("Safe label");
  });
});

describe("markdown: code highlighting integration", () => {
  it("renders fenced code through Shiki into a .shiki block", () => {
    const { html } = render("```typescript\nconst x = 1;\n```");
    const root = frag(html);
    expect(root.querySelector("pre.shiki, .shiki")).not.toBeNull();
  });

  it("falls back without throwing for an unknown language fence", () => {
    expect(() => render("```not-a-real-lang\nplain text\n```")).not.toThrow();
  });

  it("preserves Mermaid fences for the asynchronous diagram renderer", () => {
    const root = frag(render("```mermaid\nflowchart LR\n  A --> B\n```").html);
    const source = root.querySelector("pre > code.language-mermaid");
    expect(source).not.toBeNull();
    expect(source?.textContent).toContain("flowchart LR");
    expect(source?.closest("pre")?.classList.contains("shiki")).toBe(false);
  });

  it("does not warn for a curated lazy language", () => {
    const { warnings } = render("```csharp\npublic record Person(string Name);\n```");
    expect(warnings).not.toContainEqual(expect.objectContaining({ kind: "lang" }));
  });

  it("adds with-line-numbers only when showLineNumbers is enabled", () => {
    // Use a guaranteed-loaded grammar so the Shiki transformer pipeline (and its pre()
    // hook that adds the class) runs rather than the unknown-lang fallback path.
    const src = "```typescript\nconst a = 1;\n```";
    const off = frag(render(src, { showLineNumbers: false }).html);
    const on = frag(render(src, { showLineNumbers: true }).html);
    expect(off.querySelector(".with-line-numbers")).toBeNull();
    expect(on.querySelector(".with-line-numbers")).not.toBeNull();
  });
});

describe("markdown: inline math integration", () => {
  it("renders inline KaTeX without throwing on valid TeX", () => {
    const { html } = render("Mass-energy is $E = mc^2$ today.");
    expect(frag(html).querySelector(".katex")).not.toBeNull();
  });

  it("renders block math into a .katex-display element", () => {
    const { html } = render("$$\n\\int_0^1 x\\,dx = \\tfrac12\n$$");
    expect(frag(html).querySelector(".katex-display")).not.toBeNull();
  });
});
