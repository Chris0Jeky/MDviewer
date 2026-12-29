import { describe, expect, it } from "vitest";
import { dataKindOf, prepare, toReadable } from "../src/data";
import { createMarkdown, renderMarkdown } from "../src/render/markdown";
import { findFenceLanguages } from "../src/render/highlight";
import { DEFAULT_SETTINGS } from "../src/app/settings";

const md = createMarkdown(null, DEFAULT_SETTINGS);
function rendered(markdown: string): HTMLElement {
  const root = document.createElement("div");
  root.innerHTML = renderMarkdown(md, markdown).html;
  return root;
}
function clean(root: Element): void {
  expect(root.querySelectorAll("script, img, iframe, form, input, link, style")).toHaveLength(0);
}
function sizeOf(text: string): string {
  const bytes = new TextEncoder().encode(text).length;
  return bytes < 1000 ? `${bytes} B` : bytes < 1e6 ? `${(bytes / 1000).toFixed(1)} KB` : `${(bytes / 1e6).toFixed(1)} MB`;
}
/** Rendered text with the reader's typographic quotes normalized to straight quotes. */
function textOf(root: Element): string {
  return (root.textContent ?? "").replace(/[“”]/g, '"').replace(/[‘’]/g, "'");
}

const CATALOG = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<!DOCTYPE catalog [<!ELEMENT catalog ANY>]>',
  '<catalog xmlns="urn:books" xmlns:x="urn:extra" version="2">',
  "  <!-- demo catalog -->",
  '  <book id="1" x:lang="en">',
  "    <title>First &amp; Best</title>",
  "    <notes>",
  "      Line one",
  "      Line two",
  "    </notes>",
  "    <empty/>",
  "    <cd><![CDATA[<b>raw</b> & stuff]]></cd>",
  "  </book>",
  "</catalog>",
  "",
].join("\n");

describe("XML readable view (D7)", () => {
  it("opens .xml as its own kind, case-insensitively, and needs no lazy loader", async () => {
    expect(dataKindOf("feed.xml")).toBe("xml");
    expect(dataKindOf("FEED.XML")).toBe("xml");
    expect(dataKindOf("feed.svg")).toBeNull();
    await expect(prepare("xml")).resolves.toBeUndefined();
  });

  it("renders a readable tree with attributes, namespaces, comments, CDATA and multi-line text", () => {
    const view = toReadable(CATALOG, "xml", { fileName: "catalog.xml" });
    expect(view.truncated).toBe(false);
    expect(view.problems).toEqual([]);
    expect(view.markdown).toContain("# catalog\\.xml\n");
    expect(view.markdown).toContain(`XML · ${sizeOf(CATALOG)} · 6 elements · 5 attributes · 2 namespaces · 1 comment · 1 DOCTYPE\n`);
    expect(view.markdown).toContain("- **&lt;catalog\\>** xmlns=\"urn\\:books\"");
    expect(view.markdown).toContain("xmlns=\"urn\\:books\"");
    expect(view.markdown).toContain("xmlns\\:x=\"urn\\:extra\"");
    expect(view.markdown).toContain("&lt;title\\>"); // escaped tag text, never an HTML element
    expect(view.markdown).toContain("> Line one\n");
    expect(view.markdown).toContain("> Line two\n");

    const root = rendered(view.markdown);
    clean(root);
    expect(root.querySelector("h1")?.textContent).toBe("catalog.xml");
    expect(root.querySelectorAll("h2, h3")).toHaveLength(0);
    const lists = root.querySelectorAll("ul");
    expect(lists.length).toBeGreaterThan(0);
    const text = textOf(root);
    expect(text).toContain(`<catalog> xmlns="urn:books" xmlns:x="urn:extra" version="2"`);
    expect(text).toContain(`<book> id="1" x:lang="en"`);
    expect(text).toContain("<title> — First & Best");
    expect(text).toContain("<!-- demo catalog -->");
    expect(text).toContain("<cd> — <b>raw</b> & stuff");
    expect(text).toContain("Line one");
    expect(text).toContain("Line two");
    // CDATA markup and comment text stay text, never elements.
    expect(root.querySelectorAll("b")).toHaveLength(0);
    // The XML declaration and DOCTYPE are framing (counted in the overview), not tree content.
    expect(text).not.toContain("<?xml");
    expect(text).not.toContain("<!DOCTYPE");
    expect(text).not.toContain("<!ELEMENT");
    const notes = [...root.querySelectorAll("blockquote")];
    expect(notes).toHaveLength(1);
    expect(notes[0]!.textContent?.replace(/\s+/g, " ").trim()).toBe("Line one Line two");
  });

  it("decodes predefined and numeric references, keeps unknown entities literal, and normalizes attribute whitespace", () => {
    const source = '<r a="one\n two\tthree" b="&#65;&#x42;&quot;">Fish &amp; Chips &lt;3 &unknown; &#x1F600;</r>';
    const view = toReadable(source, "xml", { fileName: "refs.xml" });
    expect(view.problems).toEqual([]);
    expect(view.markdown).toContain("- **&lt;r\\>** a=\"one two three\" b=\"AB\\\"\"");
    const root = rendered(view.markdown);
    clean(root);
    const text = textOf(root);
    expect(text).toContain(`<r> a="one two three" b="AB"`);
    expect(text).toContain("Fish & Chips <3 &unknown; 😀");
    expect(root.querySelectorAll("b")).toHaveLength(0);
  });

  it("shows mixed content, processing instructions and self-closing or empty elements in order", () => {
    const source = '<?xml-stylesheet href="s.css"?><doc><p>Hello <b>bold</b> end</p><empty></empty><self /></doc>';
    const view = toReadable(source, "xml", { fileName: "mixed.xml" });
    const root = rendered(view.markdown);
    clean(root);
    const text = textOf(root);
    expect(text).toContain("<?xml-stylesheet href=\"s.css\"?>");
    expect(text.indexOf("Hello")).toBeLessThan(text.indexOf("<b>"));
    expect(text.indexOf("<b>")).toBeLessThan(text.indexOf("end"));
    expect(text).toContain("<empty>");
    expect(text).toContain("<self>");
    expect(root.querySelectorAll("b")).toHaveLength(0);
    expect(view.problems).toEqual([]);
  });

  it("never lets XML names, attribute values, text or comments escape into Markdown or HTML", () => {
    const source = [
      "<root>",
      '  <item title="**bold** [link](x) &lt;img src=x onerror=alert(1)&gt;">',
      "    # heading",
      "    - [ ] task",
      "    **bold** _em_ `code`",
      "    &lt;script&gt;alert(1)&lt;/script&gt;",
      "    <!-- <b>comment</b> `tick` -->",
      "  </item>",
      "</root>",
    ].join("\n");
    const view = toReadable(source, "xml", { fileName: "evil <img src=x>.xml" });
    const root = rendered(view.markdown);
    clean(root);
    expect(root.querySelector("h1")?.textContent).toBe("evil <img src=x>.xml");
    expect(root.querySelectorAll("h2, h3, a:not(.header-anchor), input[type=checkbox]")).toHaveLength(0);
    expect([...root.querySelectorAll("strong")].map(node => node.textContent)).toEqual(["<root>", "<item>"]);
    const text = textOf(root);
    expect(text).toContain("# heading");
    expect(text).toContain("- [ ] task");
    expect(text).toContain("**bold** _em_ `code`");
    expect(text).toContain("<script>alert(1)</script>");
    expect(text).toContain("<img src=x onerror=alert(1)>");
    expect(text).toContain("<!-- <b>comment</b> `tick` -->");
    expect(root.querySelectorAll("b")).toHaveLength(0);
  });

  it("reports the first problem with line and column and shows the raw text for invalid XML", () => {
    const cases: Array<[string, string, number, number]> = [
      ["<a>\n  <b></a>\n", "does not match <b>", 2, 6],
      ["<a><b></b>", "Element <a> is not closed.", 1, 1],
      ["<a x=1></a>", "must have a quoted value", 1, 6],
      ["<a>&bad</a>", "Malformed entity reference", 1, 4],
      ["<a>&#0;</a>", "Invalid character reference", 1, 4],
      ["  text <a/>", "Text before the root element.", 1, 3],
      ["<a/><b/>", "Only one root element is allowed.", 1, 5],
      ["<a><!-- open", "Unterminated comment.", 1, 4],
      ['<a b="1><c d=" ></a>', 'Attribute "b" value contains an unescaped "<"', 1, 9],
      ['<?XML version="1.0"?><r/>', "reserved", 1, 1],
      ["<!DOCTYPE a><!DOCTYPE b><r/>", "Only one DOCTYPE", 1, 13],
      ["<!-- a -- b --><r/>", "comments cannot contain", 1, 1],
      ["\u00a0<a/>", "Text before the root element.", 1, 1],
      ["<a>\u0000</a>", "Invalid XML character U+0000", 1, 4],
      ['<a b="\u0001"/>', "Invalid XML character U+0001", 1, 7],
      ["<a><!-- \uFFFF --></a>", "Invalid XML character U+FFFF", 1, 9],
      ["<a><![CDATA[\u0000]]></a>", "Invalid XML character U+0000", 1, 13],
      ["<a>]]></a>", 'cannot contain "]]>"', 1, 4],
      ['<a b="1" b="2"/>', 'Attribute "b" appears more than once', 1, 10],
      ["", "This file has no root element.", 1, 1],
    ];
    for (const [source, message, line, column] of cases) {
      const view = toReadable(source, "xml", { fileName: "bad.xml" });
      expect(view.problems, source).toHaveLength(1);
      expect(view.problems[0]).toMatchObject({ line, column });
      expect(view.problems[0]!.message, source).toContain(message);
      expect(view.markdown, source).toContain("invalid document");
      expect(view.markdown, source).toContain(`Line ${line}, column ${column}: `);
      // The raw text is kept in a literal fence.
      expect(view.markdown, source).toContain(`\`\`\`\n${source}\n\`\`\``);
      expect(view.truncated, source).toBe(false);
    }
    const raw = rendered(toReadable("<a>\n  <b></a>\n", "xml", { fileName: "bad.xml" }).markdown);
    clean(raw);
    expect(raw.querySelectorAll("pre")).toHaveLength(1);
    expect((raw.querySelector("pre")?.textContent ?? "").trimEnd()).toBe("<a>\n  <b></a>");
  });

  it("bounds the tree with maxValues, reporting the whole count and setting truncated", () => {
    const source = "<r a=\"1\"><one/><two/><three/></r>";
    // Values: r (1) + attribute a (1) + one, two, three (3) = 5.
    const full = toReadable(source, "xml", { fileName: "small.xml" });
    expect(full.truncated).toBe(false);
    expect(full.markdown).not.toContain("Showing");
    const cut = toReadable(source, "xml", { fileName: "small.xml", maxValues: 3 });
    expect(cut.truncated).toBe(true);
    expect(cut.markdown).toContain("Showing 3 of 5 values.");
    const cutRoot = rendered(cut.markdown);
    clean(cutRoot);
    const text = textOf(cutRoot);
    expect(text).toContain("<r> a=\"1\"");
    expect(text).toContain("<one>");
    expect(text).not.toContain("<two>");
    const zero = toReadable(source, "xml", { fileName: "small.xml", maxValues: 0 });
    expect(zero.truncated).toBe(true);
    expect(zero.markdown).toContain("Showing 0 of 5 values.");
    expect(zero.markdown).not.toContain("<one>");
  });

  it("accepts a DOCTYPE internal subset holding comments and PIs, and keeps non-ASCII spaces as content", () => {
    const source = [
      "<!DOCTYPE r [",
      "  <!-- it's fine: a ] inside a comment -->",
      "  <?pi ignore ] and ' quote ?>",
      ']><r a="x&#160;y">&#160;</r>',
    ].join("\n");
    const view = toReadable(source, "xml", { fileName: "dtd.xml" });
    expect(view.problems).toEqual([]);
    expect(view.markdown).toContain("1 element · 1 attribute · 1 DOCTYPE");
    expect(view.markdown).toContain("x&#160;y");
    expect(view.markdown).toContain("— &#160;");
    const root = rendered(view.markdown);
    clean(root);
    const text = textOf(root);
    expect(text).toContain('a="x\u00a0y"');
    expect(text).toContain("— \u00a0");
    expect([...root.querySelectorAll("li")].every(li => !(li.textContent ?? "").includes("DOCTYPE"))).toBe(true);
  });

  it("keeps Unicode line/paragraph separators and BOM as XML content", () => {
    const source = `<r a="x\u2028y\uFEFF">p\u2029q\u2028</r>`;
    const view = toReadable(source, "xml", { fileName: "separators.xml" });
    expect(view.problems).toEqual([]);
    expect(view.markdown).toContain('a="x&#8232;y&#65279;"');
    expect(view.markdown).toContain("— p&#8233;q&#8232;");
    const root = rendered(view.markdown);
    clean(root);
    const text = textOf(root);
    expect(text).toContain('a="x\u2028y\uFEFF"');
    expect(text).toContain("p\u2029q\u2028");
  });

  it("shows a deep subtree as one fenced XML block instead of nesting past renderer limits", () => {
    const depth = 32;
    const source = `${"<n>".repeat(depth)}bottom${"</n>".repeat(depth)}`;
    const view = toReadable(source, "xml", { fileName: "deep.xml" });
    expect(view.truncated).toBe(false);
    expect(findFenceLanguages(view.markdown)).toContain("xml");
    const root = rendered(view.markdown);
    clean(root);
    expect(root.textContent ?? "").toContain("bottom");
    expect(root.querySelectorAll("pre")).toHaveLength(1);
    expect(root.querySelector("pre")?.textContent ?? "").toContain("bottom");
  });

  it("stays linear on hostile input: deep unclosed and valid trees; huge attribute names", () => {
    const started = performance.now();
    const deep = toReadable("<a>".repeat(120_000), "xml", { fileName: "deep.xml" });
    expect(deep.problems).toHaveLength(1);
    expect(deep.problems[0]!.message).toContain("is not closed");
    const valid = toReadable(`${"<n>".repeat(5_000)}bottom${"</n>".repeat(5_000)}`, "xml", {
      fileName: "deep-valid.xml",
      maxValues: 20_000,
    });
    expect(valid.problems).toEqual([]);
    expect(valid.truncated).toBe(false);
    expect(findFenceLanguages(valid.markdown)).toContain("xml");
    expect(valid.markdown).toContain("5,000 elements");
    const spacesStarted = performance.now();
    const spaced = toReadable(`<a>${" ".repeat(100_000)}x${" ".repeat(100_000)}</a>`, "xml", { fileName: "spaces.xml" });
    expect(spaced.problems).toEqual([]);
    expect(spaced.markdown).toContain("x");
    expect(performance.now() - spacesStarted).toBeLessThan(2_000);
    expect(performance.now() - started).toBeLessThan(5_000);
    const attrStarted = performance.now();
    const attr = toReadable(`<a ${"x".repeat(200_000)} `, "xml", { fileName: "attr.xml" });
    expect(attr.problems).toHaveLength(1);
    expect(performance.now() - attrStarted).toBeLessThan(5_000);
    const entityStarted = performance.now();
    const entity = toReadable(`<a>${"&".repeat(200_000)}</a>`, "xml", { fileName: "entity.xml" });
    expect(entity.problems).toHaveLength(1);
    expect(performance.now() - entityStarted).toBeLessThan(5_000);
  });
});

const SRT = [
  "1",
  "00:00:01,000 --> 00:00:03,500",
  "Hello <i>world</i>.",
  "",
  "2",
  "00:01:02,250 --> 00:01:05,000",
  "Second line one",
  "Second line two",
  "",
  "3",
  "1:02:03,000 --> 1:02:04,000",
  "Long one",
  "",
].join("\r\n");

describe("subtitle readable view (SRT and WebVTT, D7)", () => {
  it("opens .srt and .vtt as the subtitle kind and needs no lazy loader", async () => {
    expect(dataKindOf("movie.srt")).toBe("subtitle");
    expect(dataKindOf("movie.VTT")).toBe("subtitle");
    expect(dataKindOf("movie.sub")).toBeNull();
    await expect(prepare("subtitle")).resolves.toBeUndefined();
  });

  it("renders SRT cues as a timeline list with index, times and the words of the text", () => {
    const view = toReadable(SRT, "subtitle", { fileName: "movie.srt" });
    expect(view.problems).toEqual([]);
    expect(view.truncated).toBe(false);
    expect(view.markdown).toContain("# movie\\.srt\n");
    expect(view.markdown).toContain(`SRT · ${sizeOf(SRT)} · 3 cues · span 1:02:03\n`);
    expect(view.markdown).toContain("- **1** · 00:01 → 00:03.500 — Hello world\\.");
    expect(view.markdown).toContain("- **2** · 01:02.250 → 01:05 — Second line one<br>Second line two");
    expect(view.markdown).toContain("- **3** · 1:02:03 → 1:02:04 — Long one");
    const root = rendered(view.markdown);
    clean(root);
    expect(root.querySelector("h1")?.textContent).toBe("movie.srt");
    expect(root.querySelectorAll("h2")).toHaveLength(0);
    expect(root.querySelectorAll("ul > li")).toHaveLength(3);
    const text = textOf(root);
    expect(text).toContain("Hello world."); // markup tags are dropped, never interpreted
    expect(root.querySelectorAll("i")).toHaveLength(0);
    expect(root.querySelectorAll("br")).toHaveLength(1);
  });

  it("renders WebVTT with identifier labels, settings, and counted NOTE/STYLE/REGION blocks", () => {
    const vtt = [
      "WEBVTT - demo",
      "",
      "STYLE",
      "::cue { color: lime; }",
      "",
      "NOTE",
      "a note",
      "across lines",
      "",
      "REGION",
      "id:r1 width:40%",
      "",
      "intro",
      "00:01.000 --> 00:03.500 align:start position:10%",
      "<v Roger>Hello & welcome",
      "",
      "00:00:05.000 --> 00:00:06.000",
      "Second",
      "",
    ].join("\n");
    const view = toReadable(vtt, "subtitle", { fileName: "clip.vtt" });
    expect(view.problems).toEqual([]);
    expect(view.markdown).toContain(`WebVTT · ${sizeOf(vtt)} · 2 cues · span 00:05 · 1 note · 1 style block · 1 region\n`);
    expect(view.markdown).toContain("- **intro** · 00:01 → 00:03.500 (align\\:start position\\:10\\%) — Roger\\: Hello &amp; welcome");
    expect(view.markdown).toContain("- **2** · 00:05 → 00:06 — Second");
    const root = rendered(view.markdown);
    clean(root);
    expect(root.querySelectorAll("ul > li")).toHaveLength(2);
    const text = textOf(root);
    expect(text).toContain("Roger: Hello & welcome");
    expect(root.querySelectorAll("v")).toHaveLength(0);
    // Skipped blocks are counted, never shown as cues.
    expect(text).not.toContain("a note");
    expect(text).not.toContain("lime");
  });

  it("lists invalid cue blocks with line and column while showing the valid cues", () => {
    const broken = [
      "1",
      "00:00:01,000 --> 00:00:02,000",
      "Good",
      "",
      "2",
      "00:00:bad --> 00:00:03,000",
      "Bad start",
      "",
      "not a cue",
      "",
      "3",
      "00:00:05,000 --> 00:00:04,000",
      "Backwards",
      "",
    ].join("\n");
    const view = toReadable(broken, "subtitle", { fileName: "broken.srt" });
    expect(view.truncated).toBe(false);
    expect(view.markdown).toContain("4 cues, 3 not valid");
    expect(view.markdown).toContain("- **1** · 00:01 → 00:02 — Good");
    expect(view.markdown).not.toContain("Bad start");
    expect(view.markdown).toContain("## Problems");
    expect(view.markdown).toContain("Line 6, column 1: Invalid start time");
    expect(view.markdown).toContain("Line 9, column 1: Cue has no timing line");
    expect(view.markdown).toContain("Line 12, column 1: The cue ends before it starts");
    expect(view.problems.map(problem => problem.line)).toEqual([6, 9, 12]);
    const root = rendered(view.markdown);
    clean(root);
    expect([...root.querySelectorAll("h2")].map(h => h.textContent)).toEqual(["Problems"]);
    expect(root.querySelectorAll("li").length).toBeGreaterThanOrEqual(4);
  });

  it("shows the words of a WebVTT cue that starts with a line of spaces (YouTube's captions)", () => {
    const vtt = "WEBVTT\nKind: captions\nLanguage: en\n\n00:00:00.000 --> 00:00:02.000 align:start\n \nhello<00:00:00.500><c> world</c>\n\n00:00:02.000 --> 00:00:03.000\nhello world\n \n\n00:00:03.000 --> 00:00:04.000\nbye\n";
    const view = toReadable(vtt, "subtitle", { fileName: "auto.en.vtt" });
    expect(view.problems).toEqual([]);
    expect(textOf(rendered(view.markdown))).toContain("— hello world"); // no time inside the words
    expect(view.markdown).toContain("3 cues · span 00:04");
    expect(view.markdown.match(/— hello world\n/g)).toHaveLength(2); // the next cue repeats the line, as the file does
    // Spaces still part two cues when no empty line does.
    const spaced = toReadable("WEBVTT\n\n00:01.000 --> 00:02.000\nOne\n \nintro\n00:02.000 --> 00:03.000\nTwo\n  \n00:03.000 --> 00:04.000\nThree\n", "subtitle", { fileName: "s.vtt" });
    expect(spaced.problems).toEqual([]);
    expect(spaced.markdown).toContain("- **1** · 00:01 → 00:02 — One\n- **intro** · 00:02 → 00:03 — Two\n- **3** · 00:03 → 00:04 — Three");
  });

  it("shows text cut off from its cue by a blank line with that cue, and says so", () => {
    const srt = "1\n00:00:01,000 --> 00:00:02,000\nHello\n\nstill the same cue\n\nand this\n\n2\n00:00:03,000 --> 00:00:04,000\n \nWorld\n";
    const view = toReadable(srt, "subtitle", { fileName: "blank.srt" });
    expect(view.markdown).toContain("— Hello<br><br>still the same cue<br><br>and this\n");
    expect(view.markdown).toContain("- **2** · 00:03 → 00:04 — World\n");
    expect(view.problems.map(p => p.line)).toEqual([5, 7, 12]);
    expect(view.problems[0]!.message).toBe("Cue has no timing line. Its text is shown with the cue before it.");
    const vtt = toReadable("WEBVTT\n\nstray\n\n00:01.000 --> 00:02.000\nHi\n\nmore\n\nNOTE x\n\nnot a note\n", "subtitle", { fileName: "blank.vtt" });
    expect(vtt.markdown).toContain("— Hi<br><br>more\n");
    expect(vtt.problems.map(p => p.message.includes("shown with"))).toEqual([false, true, false]);
  });

  it("reads a double-spaced file: a number belongs to the timing after it, not to the words before it", () => {
    for (const [fileName, head] of [["double.srt", ""], ["double.vtt", "WEBVTT\n\n"]]) {
      const view = toReadable(`${head}1\n\n00:00:01,000 --> 00:00:02,000\n\nHello\n\n7\n\n\n00:00:03,000 --> 00:00:04,000\n\nHow old\n\n42\n\nyears\n`, "subtitle", { fileName });
      expect(view.markdown, fileName).toContain("- **1** · 00:01 → 00:02 — Hello\n- **7** · 00:03 → 00:04 — How old<br><br>42<br><br>years\n");
    }
  });

  it("starts a cue at its timing line when no blank line comes before it", () => {
    const tight = (fileName: string, ...lines: string[]): string[] => {
      const view = toReadable(lines.join("\n"), "subtitle", { fileName });
      return view.markdown.split("\n").filter(line => line.startsWith("- "));
    };
    expect(tight("a.srt", "1", "00:00:01,000 --> 00:00:02,000", "One", "42 is it", "2", "00:00:02,000 --> 00:00:03,000", "A --> B", "at 00:00:09,000 --> now", "00:00:03,000 --> 00:00:04,000", "Three", "4", "00:00:04,000 --> 00:00:05,000")).toEqual([
      "- **1** \u00b7 00:01 \u2192 00:02 \u2014 One<br>42 is it",
      "- **2** \u00b7 00:02 \u2192 00:03 \u2014 A \\-\\-\\> B<br>at 00\\:00\\:09\\,000 \\-\\-\\> now",
      "- **3** \u00b7 00:03 \u2192 00:04 \u2014 Three",
      "- **4** \u00b7 00:04 \u2192 00:05",
    ]);
    // Words before a timing are the cue's above, as in browsers, unless they are like its identifier.
    expect(tight("a.vtt", "WEBVTT", "", "cue-1", "00:01.000 --> 00:02.000", "One", "cue-2", "00:02.000 --> 00:03.000 align:start", "Two", "intro", "00:03.000 --> 00:04.000", "Three", "9", "00:04.000 --> 00:05.000", "Four")).toEqual([
      "- **cue\\-1** \u00b7 00:01 \u2192 00:02 \u2014 One",
      "- **cue\\-2** \u00b7 00:02 \u2192 00:03 (align\\:start) \u2014 Two<br>intro",
      "- **3** \u00b7 00:03 \u2192 00:04 \u2014 Three",
      "- **9** \u00b7 00:04 \u2192 00:05 \u2014 Four",
    ]);
    const backwards = toReadable("1\n00:00:01,000 --> 00:00:02,000\nOne\n2\n00:00:09,000 --> 00:00:03,000\nTwo\n3\n00:00:03,000 --> 00:00:04,000\nThree\n", "subtitle", { fileName: "a.srt" });
    expect(backwards.problems).toEqual([{ message: "The cue ends before it starts.", line: 5, column: 1 }]);
    expect(backwards.markdown).toContain("3 cues, 1 not valid");
  });

  it("shows an invalid document with its first problem and raw text when no cue is valid", () => {
    const garbage = "just some text\nwithout timing\n";
    const view = toReadable(garbage, "subtitle", { fileName: "bad.srt" });
    expect(view.markdown).toContain("invalid document");
    expect(view.markdown).toContain("Line 1, column 1: Cue has no timing line");
    expect(view.markdown).toContain(`\`\`\`\n${garbage}\n\`\`\``);
    expect(view.problems).toHaveLength(1);
  });

  it("tolerates a missing WebVTT header when cues parse and reports the header problem", () => {
    const vtt = toReadable("00:01.000 --> 00:02.000\nText\n", "subtitle", { fileName: "noheader.vtt" });
    expect(vtt.problems).toEqual([{ message: "Missing WEBVTT header.", line: 1, column: 1 }]);
    expect(vtt.markdown).toContain("WebVTT · ");
    expect(vtt.markdown).toContain("1 cue · span 00:01");
    expect(vtt.markdown).toContain("- **1** · 00:01 → 00:02 — Text");
    expect(vtt.markdown).toContain("## Problems");
    expect(vtt.markdown).toContain("Line 1, column 1: Missing WEBVTT header");
  });

  it("accepts SRT blocks without index numbers and empty files", () => {
    const noIndex = "00:00:01,000 --> 00:00:02,500\nNo index\n";
    const view = toReadable(noIndex, "subtitle", { fileName: "loose.srt" });
    expect(view.problems).toEqual([]);
    expect(view.markdown).toContain("- **1** · 00:01 → 00:02.500 — No index");
    const empty = toReadable("", "subtitle", { fileName: "empty.srt" });
    expect(empty.problems).toEqual([]);
    expect(empty.truncated).toBe(false);
    expect(empty.markdown).toBe("# empty\\.srt\nSRT · 0 B · 0 cues\n");
    const emptyVtt = toReadable("", "subtitle", { fileName: "empty.vtt" });
    expect(emptyVtt.problems).toEqual([]);
    expect(emptyVtt.markdown).toBe("# empty\\.vtt\nWebVTT · 0 B · 0 cues\n");
    const headerOnly = toReadable("WEBVTT\n", "subtitle", { fileName: "empty.vtt" });
    expect(headerOnly.problems).toEqual([]);
    expect(headerOnly.markdown).toBe("# empty\\.vtt\nWebVTT · 7 B · 0 cues\n");
  });

  it("never swallows a cue timing line in the WebVTT header or in a NOTE/STYLE/REGION block", () => {
    const tight = toReadable("WEBVTT\n00:01.000 --> 00:02.000\nText\n", "subtitle", { fileName: "tight.vtt" });
    expect(tight.problems).toEqual([{ message: "Missing blank line after the WEBVTT header.", line: 2, column: 1 }]);
    expect(tight.markdown).toContain("1 cue · span 00:01");
    expect(tight.markdown).toContain("- **1** · 00:01 → 00:02 — Text");
    expect(tight.markdown).toContain("## Problems");
    expect(tight.markdown).toContain("Line 2, column 1: Missing blank line after the WEBVTT header");

    const note = toReadable("WEBVTT\n\nNOTE\nhello\n00:01.000 --> 00:02.000\nText\n", "subtitle", { fileName: "note.vtt" });
    expect(note.problems).toEqual([{
      message: "A NOTE block is not separated from the following cue by a blank line.",
      line: 5,
      column: 1,
    }]);
    expect(note.markdown).toContain("WebVTT · ");
    expect(note.markdown).toContain("1 cue · span 00:01");
    expect(note.markdown).toContain("- **1** · 00:01 → 00:02 — Text");
    expect(note.markdown).not.toContain("a note");
    expect(note.markdown).toContain("Line 5, column 1: A NOTE block is not separated");

    const style = toReadable("WEBVTT\n\nSTYLE\n::cue { color: red }\n00:03.000 --> 00:04.000\nStyled\n", "subtitle", { fileName: "style.vtt" });
    expect(style.problems[0]!.message).toContain("STYLE block is not separated");
    expect(style.markdown).toContain("- **1** · 00:03 → 00:04 — Styled");
  });

  it("bounds cues with maxRecords and maxValues, reporting the whole count", () => {
    const view = toReadable(SRT, "subtitle", { fileName: "movie.srt", maxRecords: 2 });
    expect(view.truncated).toBe(true);
    expect(view.markdown).toContain("Showing 2 of 3 cues.");
    expect(view.markdown).not.toContain("Long one");
    const zero = toReadable(SRT, "subtitle", { fileName: "movie.srt", maxRecords: 0 });
    expect(zero.truncated).toBe(true);
    expect(zero.markdown).toContain("Showing 0 of 3 cues.");
    const oneValue = toReadable(SRT, "subtitle", { fileName: "movie.srt", maxValues: 1 });
    expect(oneValue.truncated).toBe(true);
    expect(oneValue.markdown).toContain("Showing 1 of 3 cues.");
    expect(oneValue.markdown).not.toContain("Second line");
    const all = toReadable(SRT, "subtitle", { fileName: "movie.srt" });
    expect(all.markdown).not.toContain("Showing");
    // Invalid blocks are listed under Problems; the truncation count names the valid cues only.
    const mixed = [
      "1", "00:00:01,000 --> 00:00:02,000", "Good", "",
      "2", "00:00:03,000 --> 00:00:04,000", "Second", "",
      "bad", "not a timing",
    ].join("\n");
    const cut = toReadable(mixed, "subtitle", { fileName: "mixed.srt", maxRecords: 1 });
    expect(cut.markdown).toContain("SRT · ");
    expect(cut.markdown).toContain("3 cues, 1 not valid");
    expect(cut.markdown).toContain("Showing 1 of 2 cues.");
    expect(cut.markdown).toContain("Cue has no timing line");
  });

  it("bounds stored subtitle problems while counting every invalid block", () => {
    const good = "1\n00:00:01,000 --> 00:00:02,000\nGood\n\n";
    const many = toReadable(good + "x\n\n".repeat(5_000), "subtitle", { fileName: "many.srt" });
    expect(many.problems).toHaveLength(100);
    expect(many.markdown).toContain("5,001 cues, 5000 not valid");
    expect(many.markdown).toContain("And 4,900 more problems.");
    const invalid = toReadable("x\n\n".repeat(5_000), "subtitle", { fileName: "invalid.srt" });
    expect(invalid.problems).toHaveLength(100);
    expect(invalid.markdown).toContain("invalid document");
    expect(invalid.markdown).toContain("Line 1, column 1: Cue has no timing line");
  });

  describe("markup inside a cue", () => {
    /** The text shown for each cue. */
    const words = (fileName: string, ...cues: string[]): string[] => {
      const head = fileName.endsWith(".vtt") ? "WEBVTT\n\n" : "";
      const view = toReadable(head + cues.map((cue, i) => `${i + 1}\n00:00:0${i},000 --> 00:00:0${i + 1},000\n${cue}\n`).join("\n"), "subtitle", { fileName });
      const root = rendered(view.markdown);
      clean(root);
      expect(root.querySelectorAll("li *:not(strong, br, p)")).toHaveLength(0);
      return Array.from(root.querySelectorAll("li"), li => textOf(li).replace(/^.*? — /s, "").trim());
    };

    it("goes in WebVTT, and a voice tag leaves its speaker", () => {
      expect(words("a.vtt",
        "<00:00:00.100><c.colorE5E5E5> one</c><01:00:00.500><c> two</c>",
        "<v.loud Tom &amp; Jerry>Hi</v> <v Ann:>Hello <i.big>there</i>",
        "<b>a</b><u>b</u><ruby>c<rt>d</rt></ruby> <lang en-GB>colour</lang><v>e</v>",
      )).toEqual(["one two", "Tom & Jerry: Hi Ann: Hello there", "abcd coloure"]);
    });

    it("goes in SRT", () => {
      expect(words("a.srt", '<font color="#ffff00"><i>Look</i></font> <B>out</B><u>!</u>', "<font face=Arial size=3>x</font>")).toEqual(["Look out!", "x"]);
    });

    it("stays when it is not markup of that format", () => {
      const odd = ["x < y > z <3 <img src=x onerror=alert(1)>", "<i love you> <font of wisdom> <script>1</script>", "<00:00> <c", "{\\an8}"];
      expect(words("a.srt", ...odd, "<v Ann>Hi <c>you</c> &lt;")).toEqual([...odd, "<v Ann>Hi <c>you</c> &lt;"]);
      expect(words("a.vtt", ...odd, "<lang the old one> <font color=red>")).toEqual([...odd, "<lang the old one> <font color=red>"]);
    });

    it("decodes WebVTT's entities once, after the tags, into plain text", () => {
      expect(words("a.vtt", "&lt;i&gt;a&lt;/i&gt; &amp;lt; &lrm;b&rlm;&nbsp;c &copy;", "&lt;img src=x onerror=alert(1)&gt; # &lt;v Bob&gt;"))
        .toEqual(["<i>a</i> &lt; \u200Eb\u200F\u00A0c &copy;", "<img src=x onerror=alert(1)> # <v Bob>"]);
    });

    it("is read in linear time", () => {
      const read = (cue: string, fileName: string) => toReadable(`WEBVTT\n\n00:00:00.000 --> 00:00:01.000\n${cue}end\n`, "subtitle", { fileName });
      const hostile = ["<v ".repeat(60_000), `<v${" ".repeat(180_000)}`, `<font ${"=".repeat(180_000)}`, `<lang${" ".repeat(180_000)}`, `<${"1".repeat(180_000)}`];
      const started = performance.now();
      for (const cue of hostile) for (const fileName of ["a.srt", "a.vtt"]) expect(read(cue, fileName).markdown).toContain("end");
      expect(performance.now() - started).toBeLessThan(5000); // about 0.3 s; quadratic, one alone takes longer
    });
  });

  it("never lets subtitle text create Markdown or HTML structure", () => {
    const srt = [
      "1",
      "00:00:01,000 --> 00:00:02,000",
      "# not a heading",
      "**bold** [link](https://example.test) <img src=x onerror=alert(1)>",
      "<script>alert(1)</script>",
      "",
    ].join("\n");
    const view = toReadable(srt, "subtitle", { fileName: "evil.srt" });
    const root = rendered(view.markdown);
    clean(root);
    expect(root.querySelectorAll("h2, a:not(.header-anchor)")).toHaveLength(0);
    expect([...root.querySelectorAll("strong")].map(node => node.textContent)).toEqual(["1"]);
    expect(root.querySelectorAll("ul > li")).toHaveLength(1);
    const text = textOf(root);
    expect(text).toContain("# not a heading");
    expect(text).toContain("**bold** [link](https://example.test) <img src=x onerror=alert(1)>");
    expect(text).toContain("<script>alert(1)</script>");
  });

  it("escapes identifiers, cue settings and problem messages", () => {
    const srt = [
      "**label** <img src=x>",
      "00:00:01,000 --> 00:00:02,000 <script>align:start</script>",
      "Body",
      "",
      "2",
      '00:00:bad <b> --> 00:00:03,000',
      "Bad",
    ].join("\n");
    const view = toReadable(srt, "subtitle", { fileName: "escape.srt" });
    expect(view.problems).toHaveLength(1);
    const root = rendered(view.markdown);
    clean(root);
    expect(root.querySelectorAll("b, i, a:not(.header-anchor), v")).toHaveLength(0);
    expect([...root.querySelectorAll("strong")].map(node => node.textContent)).toEqual(["**label** <img src=x>"]);
    const text = textOf(root);
    expect(text).toContain("<script>align:start</script>");
    expect(text).toContain('Invalid start time "00:00:bad <b>".');
    expect(text).toContain("— Body");
  });
});
