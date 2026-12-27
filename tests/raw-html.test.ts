import { describe, expect, it } from "vitest";
import { toReadable } from "../src/data";
import { createMarkdown, renderMarkdown } from "../src/render/markdown";
import { buildPaginationSource } from "../src/render/buildSource";
import { settleRawHtml } from "../src/render/rawHtml";
import { sanitizeRenderedHtml } from "../src/render/sanitize";
import { DEFAULT_SETTINGS } from "../src/app/settings";

function render(source: string): { root: HTMLElement; text: string; notices: string[] } {
  const { html, warnings } = renderMarkdown(createMarkdown(null, { ...DEFAULT_SETTINGS }), source);
  const root = document.createElement("div");
  root.innerHTML = html;
  return { root, text: root.textContent ?? "", notices: warnings.map((warning) => warning.message) };
}

describe("headings named after a property of document or of a form", () => {
  const NAMES = [
    "Links", "Images", "Title", "Style", "Method", "Action", "Target", "Forms", "Body", "Name",
    "Open", "Close", "Submit", "Reset", "Before", "After", "Children", "Constructor",
  ];

  it("keep their id, their link and their contents entry, without a security notice", () => {
    const { root, notices } = render(`# Guide\n\n[jump](#links)\n\n${NAMES.map((name) => `## ${name}\n\ntext`).join("\n\n")}`);
    const ids = NAMES.map((name) => name.toLowerCase());
    expect([...root.querySelectorAll("h2")].map((heading) => heading.id)).toEqual(ids);
    expect(root.querySelector(`[id="${root.querySelector("p a")!.getAttribute("href")!.slice(1)}"]`)?.textContent).toBe("Links");
    expect(notices).toEqual([]);

    const source = buildPaginationSource(root.innerHTML, { ...DEFAULT_SETTINGS, showToc: true });
    expect([...source.querySelectorAll("nav.toc a")].slice(1).map((link) => link.getAttribute("href"))).toEqual(ids.map((id) => `#${id}`));
  });

  it("covers every heading level, authored ids and raw HTML headings", () => {
    const { root } = render('##### Five {#method}\n\n###### Six {#location}\n\n<h2 id="body">Raw</h2>');
    expect([...root.querySelectorAll("h2, h5, h6")].map((heading) => heading.id)).toEqual(["method", "location", "body"]);
  });

  it("leave the page's own document and form properties alone once shown", () => {
    const { root } = render([...NAMES, "Location", "Cookie", "Forms"].map((name) => `## ${name}`).join("\n\n"));
    const before = [document.body, document.title, document.links, document.forms, document.images, document.location];
    const form = document.createElement("form");
    document.body.append(form);
    form.append(root);
    try {
      expect([document.body, document.title, document.links, document.forms, document.images, document.location]).toEqual(before);
      expect(typeof document.open).toBe("function");
      expect(typeof document.close).toBe("function");
      expect(typeof form.submit).toBe("function");
      expect(form.method).toBe("get");
    } finally {
      form.remove();
    }
  });

  it("are the only elements that keep such an id; a name goes everywhere", () => {
    for (const markup of [
      "<img name=body>", "<img id=body>", "<img name=x id=links>", "<a id=links>x</a>", "<a name=title>x</a>", "<p id=location>x</p>",
      "<div id=cookie>x</div>", "<svg id=body></svg>", "<table id=forms></table>", "<h2 name=body>x</h2>",
    ]) {
      const { html, removedCount } = sanitizeRenderedHtml(markup);
      expect(html, markup).not.toMatch(/body|links|title|location|cookie|forms/);
      expect(removedCount, markup).toBe(1);
    }
    const form = sanitizeRenderedHtml("<form id=links><input name=submit id=method><h2 id=action>x</h2></form>");
    expect(form.html).not.toMatch(/form|links|submit|method/);
    expect(form.html).toContain('<h2 id="action">');
  });

  it("still lose everything else that is unsafe on them", () => {
    const { html, removedCount } = sanitizeRenderedHtml(
      `<h2 id="links" onclick="alert(1)" style="position:fixed">x</h2><h2 id="--><img src=x onerror=alert(1)>">y</h2>`,
    );
    expect(html).toBe('<h2 id="links">x</h2><h2>y</h2>');
    expect(removedCount).toBe(3);
  });
});

describe("the notice about blocked HTML", () => {
  it("does not count comments, neither the author's nor the ones a notebook view writes", () => {
    expect(render("<!-- prettier-ignore -->\n# Hi\n\ntext <!-- inline --> more\n\n<!--\nlicence\n-->").notices).toEqual([]);
    const notebook = JSON.stringify({ nbformat: 4, cells: [
      { cell_type: "markdown", source: "One" }, { cell_type: "markdown", source: "Two" }, { cell_type: "code", source: "x", outputs: [] },
    ] });
    const { markdown } = toReadable(notebook, "notebook", { fileName: "a.ipynb" });
    expect(markdown).toContain("<!--");
    expect(render(markdown).notices).toEqual([]);
  });

  it("keeps a paragraph or a code block that holds a comment and text that looks like a tag", () => {
    const { text, notices } = render("Use the <title> tag <!-- see #9 --> and \\<b>.\n\n<pre>\na &lt;b>\n<!-- note -->\n</pre>\n");
    expect(text).toContain("Use the <title> tag  and <b>.");
    expect(text).toContain("a <b>");
    expect(notices).toEqual([]);
    // The view of an HTML file writes an empty comment for each blank line.
    const page = "<html><body><pre>if &lt;x&gt;\n\nelse</pre></body></html>";
    expect(render(toReadable(page, "html", { fileName: "a.html" }).markdown).root.querySelector("pre")?.textContent).toBe("if <x>\n\nelse");
  });

  it("counts what opens the document like the same thing further down", () => {
    for (const markup of ["<script>alert(1)</script>", "<style>p{}</style>", "<!-- a -->\n<script>alert(1)</script>"]) {
      const { text, notices } = render(`${markup}\n\nText`);
      expect(text.trim(), markup).toBe("Text");
      expect(notices, markup).toEqual(["Blocked 1 unsafe HTML item or remote-resource reference."]);
    }
  });

  it("still counts what stands beside a comment", () => {
    expect(render("Text\n\n<!-- a --><script>alert(1)</script><!-- b -->\n\n<img src=\"https://evil.test/x.png\">\n\n<p onclick=x()>y</p>").notices)
      .toEqual(["Blocked 3 unsafe HTML items or remote-resource references."]);
  });
});

describe("a raw tag that is never closed", () => {
  const SWALLOWS = ["title", "textarea", "style", "script", "xmp", "iframe", "noembed", "noframes", "plaintext", "template",
    "select", "video", "audio", "noscript"];

  it.each(SWALLOWS)("<%s> in prose is shown as text and hides nothing", (tag) => {
    const { root, text, notices } = render(`Fix the <${tag}> tag.\n\nNext *paragraph*\n\n- item <${tag.toUpperCase()} class="a"> here\n\n## Last`);
    expect(text).toContain(`Fix the <${tag}> tag.`);
    expect(text).toContain(`item <${tag.toUpperCase()} class="a"> here`);
    expect(root.querySelector("em")?.textContent).toBe("paragraph");
    expect(root.querySelector("h2")?.textContent).toBe("Last");
    expect(root.querySelector(tag)).toBeNull();
    expect(notices).toEqual([]);
  });

  it.each(SWALLOWS)("<%s> on its own line hides nothing either", (tag) => {
    const { text } = render(`Before\n\n<${tag}>\n\nNext\n\nLast`);
    for (const part of ["Before", `<${tag}>`, "Next", "Last"]) expect(text).toContain(part);
  });

  it.each(["video", "audio", "noscript"])("a <%s> closed only from inside a paragraph hides nothing", (tag) => {
    const { root, text } = render(`<${tag} controls>\n\nYour browser cannot play this.</${tag}>\n\n## Next`);
    expect(text).toContain("cannot play this");
    expect(root.querySelector("h2")?.textContent).toBe("Next");
  });

  it("a comment left open inside an HTML block hides nothing", () => {
    const { root, text } = render("<div>\n<!-- draft\n</div>\n\nNext\n\nmore <!-- closed --> text\n\n## Last");
    expect(text).toContain("<!-- draft");
    expect(text).toContain("Next");
    expect(text).not.toContain("closed");
    expect(root.querySelector("h2")?.textContent).toBe("Last");
  });

  it("is not closed by a later pair, nor from another paragraph", () => {
    expect(render("<title> is missing.\n\nMiddle\n\nWrite `x`, not <title>hidden</title>.").text).toContain("Middle");
    const { text } = render("Add a <textarea> here.\n\nMiddle\n\nand </textarea> there.");
    expect(text).toContain("Add a <textarea> here.");
    expect(text).toContain("Middle");
  });

  it("is not mistaken for one in an attribute's value", () => {
    const { root, text } = render('<a title="<title>">k</a> a <template> b <textarea title="<title>"> c </title>\n\nNext');
    expect(text).toContain('a <template> b <textarea title="<title>"> c');
    expect(root.querySelector("p + p")?.textContent).toBe("Next");
  });

  it("cannot be used to bring markup past the sanitizer", () => {
    const { root, text, notices } = render(
      "a <title> <img src=x onerror=alert(1)> <b onclick=alert(1)>b</b>\n\n<style>\n\n<script>alert(1)</script>\n<a href=\"javascript:alert(1)\">k</a>\n<iframe src=\"https://evil.test\"></iframe>",
    );
    expect(root.querySelector("script, iframe, style, title")).toBeNull();
    expect(root.innerHTML.replace(/&lt;.*?&gt;/g, "")).not.toMatch(/onerror|onclick|javascript:|evil\.test/);
    expect(text).not.toContain("alert");
    expect(notices).toHaveLength(1);
  });

  it("stops at a notebook's cell mark, which gives a document nothing the sanitizer would not", () => {
    const source = (mark: string) => `<template>\n\n${mark}\n\n<p onclick=alert(1)>x</p>\n\n<script>alert(1)</script>\n\n<img src="https://evil.test/x.png" onerror=alert(1)>\n\n</template>`;
    const { root, text, notices } = render(source("<!-- mdviewer-cell-boundary -->"));
    expect(root.querySelector("template")).toBeNull();
    expect(text).toMatch(/<template>\s+x\s+<\/template>/);
    expect(root.innerHTML).not.toMatch(/onclick|onerror|script|alert/);
    expect(notices).toEqual(render(source("<b></b>").replaceAll(/<\/?template>/g, "")).notices);
    // Without one, a document's stray closing tag is passed over, as ever.
    expect(render("a </template> b").text.trim()).toBe("a  b");
  });

  it("is found among other tags with live content, each closed by its own name only", () => {
    const { root, text } = render("<video>\n\nOne\n\n<template>\n\n<audio>\n\n</template>\n\n</audio>\n\n## Last");
    expect(text).toContain("<video>");
    expect(text).toContain("One");
    expect(text).not.toContain("<audio>");
    expect(root.querySelector("h2")?.textContent).toBe("Last");
  });

  it("is escaped once where it stands in an attribute or an image's alt text", () => {
    const { root } = render('<a title="<title>">k</a> ![the <title> tag](a.png)\n\nNext');
    expect(root.querySelector("a")?.getAttribute("title")).toBe("<title>");
    expect(root.querySelector("img")?.getAttribute("alt")).toBe("the <title> tag");
  });
});

describe("a tag cut off in the middle", () => {
  it.each(["<div class='card", '<div class="card', "<div class", "</div class='card", "<table>\n<tr><td class='card", "<!-- a --><p>\n<b class='card",
    "<div title=\"<title>\">\n<img alt='card", "<style>a<b{}</style><div class='card", "<video>\n<p class='card", "- item\n\n  <div class='card",
    "<video class='card", "<title class='card", "<div>\n<template class='card"])("%s is shown as text and hides nothing", (cut) => {
    const { root, text, notices } = render(`Here is\n\n${cut}\n\nIt's *next*, a > b\n\n<p title='x'>raw</p>\n\n## Last "one"`);
    expect(text.split(cut.slice(cut.lastIndexOf("<")))).toHaveLength(2);
    expect(root.querySelector("em")?.closest("p")?.textContent).toBe("It’s next, a > b");
    expect(root.querySelector("p[title=x]")?.textContent).toBe("raw");
    expect(root.querySelector("h2")?.textContent).toBe("Last “one”");
    expect(root.querySelector(".card, img, b")).toBeNull();
    expect(notices).toEqual(cut.includes("style") ? [expect.stringContaining("Blocked 1 ")] : []);
  });

  it("lets nothing through that it had taken in", () => {
    const { root, text, notices } = render("<div class='card>\n<p>Hello</p>\n<img src=x onerror=alert(1)>\n<!-- c --><script>alert(1)</script>\n</div>\n\n<b onclick=alert(1)>next</b>");
    expect(text).toContain("<div class='card>");
    expect(text).toContain("<p>Hello");
    expect(root.querySelector("img, script, [onerror], [onclick]")).toBeNull();
    expect(root.querySelector("b")?.textContent).toBe("next");
    expect(notices).toHaveLength(1);
  });

  it.each([
    "<div\n  class='a'\n  title=\"it's > that\"\n>\n<p title=it's>x</p>\n</div>",
    "<p title='a\n<b class=\"c'>x</p>",
    "<pre title='a'>\nif x &lt;y='z\n\n</pre>",
    "<style>\n.a::before{content:'<b class=\"'}\n</style>\n<p>x</p>",
    "<!-- <div class='a -->\n<p>x</p>",
  ])("is not what a whole tag over several lines is: %s", (source) => {
    const root = document.createElement("div");
    const whole = source.replace(/<!--.*?-->/g, "");
    root.innerHTML = sanitizeRenderedHtml(whole).html;
    const shown = render(`${source}\n\nNext`);
    expect(shown.root.lastElementChild?.textContent).toBe("Next");
    expect([...shown.root.querySelectorAll("*")].slice(0, -1).map((el) => el.cloneNode(false))).toEqual([...root.querySelectorAll("*")].map((el) => el.cloneNode(false)));
    expect(shown.text).not.toMatch(/<(?!y)/);
  });
});

describe("a raw tag that is closed", () => {
  it.each([
    ["in one paragraph", "a <textarea>x</textarea> b <title>hidden</title> c\n\nNext"],
    ["in one HTML block", "<style>\n.x{}\n\n.y{}\n</style>\n\nNext"],
    ["across HTML blocks", "<template>\n\nhidden **text**\n\n</template>\n\nNext"],
    ["nested across HTML blocks", "<template>\n\n<template>\n\nhidden\n\n</template>\n\nhidden\n\n</template>\n\nNext"],
    ["with its own name in its text", '<script>\ndocument.write("<script>hidden<\\/script>")\n</script>\n\nNext'],
    ["with another tag's name in its text", "<style>/* <title> hidden */</style>\n\nNext"],
    ["as a comment with a tag in it", "<!-- the <title> hidden\n\nmore hidden -->\n\nNext"],
    ["as a comment across HTML blocks", "<div>\n<!--\n\n<p>hidden</p>\n-->\n</div>\n\nNext"],
    ["a video with its fallback text", "<video controls>\n\nhidden\n\n</video>\n\nNext"],
    ["as an empty comment", "a <!--> b <!---> c\n\nNext"],
  ])("%s, is dropped as before", (_, source) => {
    const { root, text } = render(source);
    root.querySelectorAll("title, template").forEach((element) => element.remove());
    expect(root.textContent).not.toMatch(/hidden|[<>]/);
    expect(text).toContain("Next");
  });

  it("keeps the title of an inline SVG", () => {
    const { root, notices } = render('Icon <svg width="9"><title>A leaf</title><path d="M0 0"/></svg> here\n\n<svg width="9">\n<title>A tree</title>\n</svg>\n\nNext');
    expect([...root.querySelectorAll("svg > title")].map((title) => title.textContent)).toEqual(["A leaf", "A tree"]);
    expect(root.textContent).toContain("Next");
    expect(notices).toEqual([]);
  });
});

it.each(["<frameset>", "<frameset><frame src=a.html></frameset>", " <FRAMESET rows=1>"])("a document that opens with %s is shown", (markup) => {
  const { root } = render(`${markup}\n\n## Next`);
  expect(root.querySelector("h2")?.textContent).toBe("Next");
  expect(root.querySelector("frameset, frame")).toBeNull();
});

it("many closed comments in one HTML block settle in linear time", { timeout: 120_000 }, () => {
  // It rescanned the block after each comment: 28 s for these 80,000, now a small part of a second.
  const block = createMarkdown(null, DEFAULT_SETTINGS).parse(`<div>\n${"<!-- -->".repeat(80_000)}`, {});
  const start = performance.now();
  settleRawHtml(block);
  expect(performance.now() - start).toBeLessThan(5_000);
  expect(block[0]!.content).toBe("<div>\n");
});
