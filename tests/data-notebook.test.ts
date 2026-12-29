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
function sizeOf(text: string): string {
  const bytes = new TextEncoder().encode(text).length;
  return bytes < 1000 ? `${bytes} B` : bytes < 1e6 ? `${(bytes / 1000).toFixed(1)} KB` : `${(bytes / 1e6).toFixed(1)} MB`;
}
function textOf(root: Element): string {
  return (root.textContent ?? "").replace(/[“”]/g, '"').replace(/[‘’]/g, "'");
}
function strongTexts(root: Element): string[] {
  return [...root.querySelectorAll("strong")].map(node => node.textContent ?? "");
}

// A 1x1 transparent PNG.
const PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const RICH = JSON.stringify({
  nbformat: 4, nbformat_minor: 5,
  metadata: { language_info: { name: "python" }, kernelspec: { name: "python3", display_name: "Python 3" } },
  cells: [
    { cell_type: "markdown", metadata: {}, source: ["# Title\n", "\n", "Some *text* with <b>bold</b>."] },
    {
      cell_type: "code", execution_count: 3, metadata: {},
      source: ["print('hi')\n", "x = ```code```"],
      outputs: [
        { output_type: "stream", name: "stdout", text: ["hi\n", "second\n"] },
        { output_type: "execute_result", execution_count: 3, data: { "text/plain": ["42"], "text/html": ["<b>42</b>"] }, metadata: {} },
        { output_type: "display_data", data: { "image/png": PNG_B64, "text/plain": ["<Figure>"] }, metadata: {} },
        { output_type: "error", ename: "ValueError", evalue: "bad <value>", traceback: ["\u001b[31mTraceback\u001b[0m", "  line 1"] },
      ],
    },
    { cell_type: "code", execution_count: null, source: "x = 1", outputs: [] },
    { cell_type: "raw", source: "raw text\n# not heading" },
  ],
}, null, 2);

describe("Jupyter notebook readable view (D7)", () => {
  it("opens .ipynb as the notebook kind, case-insensitively, and needs no lazy loader", async () => {
    expect(dataKindOf("demo.ipynb")).toBe("notebook");
    expect(dataKindOf("DEMO.IPYNB")).toBe("notebook");
    expect(dataKindOf("demo.svg")).toBeNull();
    await expect(prepare("notebook")).resolves.toBeUndefined();
  });

  it("renders markdown cells, code cells with counts and language, and each output kind", () => {
    const view = toReadable(RICH, "notebook", { fileName: "demo.ipynb" });
    expect(view.problems).toEqual([]);
    expect(view.truncated).toBe(false);
    expect(view.markdown).toContain("# demo\\.ipynb\n");
    expect(view.markdown).toContain(
      `Jupyter Notebook · ${sizeOf(RICH)} · 4 cells (1 Markdown, 2 code, 1 raw) · 4 outputs`,
    );
    // Markdown cells are Markdown; code is fenced in the notebook language with a safe fence.
    expect(view.markdown).toContain("# Title");
    expect(view.markdown).toContain("Some *text* with <b>bold</b>.");
    expect(view.markdown).toContain("**In [3]** · python");
    expect(view.markdown).toContain("````python\nprint('hi')\nx = ```code```\n````");
    expect(view.markdown).toContain("**Code cell** · python");
    expect(view.markdown).toContain("**Raw cell**");
    // Stream text keeps trailing newlines out of the fence; text/plain wins over text/html.
    expect(view.markdown).toContain("**stdout**\n\n```\nhi\nsecond\n```");
    expect(view.markdown).toContain("**Out [3]**\n\n```\n42\n```");
    // A raster image is embedded as a base64 data URL only; its text/plain fallback is not duplicated.
    expect(view.markdown).toContain(`![Cell output image](data:image/png;base64,${PNG_B64})`);
    expect(view.markdown).not.toContain("&lt;Figure&gt;");
    // Error labels are escaped and terminal colour codes are stripped.
    expect(view.markdown).toContain("**Error** · ValueError: bad &lt;value\\>");
    expect(view.markdown).not.toContain("\u001b");

    const root = rendered(view.markdown);
    expect(root.querySelector("h1")?.textContent).toBe("demo.ipynb");
    expect([...root.querySelectorAll("h1")].map(node => node.textContent)).toEqual(["demo.ipynb", "Title"]);
    expect(root.querySelectorAll("script, iframe, form, input, link, style")).toHaveLength(0);
    const images = root.querySelectorAll("img");
    expect(images).toHaveLength(1);
    expect(images[0]!.getAttribute("src")).toBe(`data:image/png;base64,${PNG_B64}`);
    expect(strongTexts(root)).toEqual([
      "In [3]", "stdout", "Out [3]", "Display output", "Error", "Code cell", "Raw cell",
    ]);
    const pre = [...root.querySelectorAll("pre")].map(node => (node.textContent ?? "").replace(/\n$/, ""));
    expect(pre).toContain("print('hi')\nx = ```code```");
    expect(pre).toContain("hi\nsecond");
    expect(pre).toContain("42");
    expect(pre).toContain("Traceback\n  line 1");
    expect(pre).toContain("x = 1");
    expect(pre).toContain("raw text\n# not heading");
    const text = textOf(root);
    expect(text).toContain("bad <value>");
    expect(text).toContain("Display output");
    expect(findFenceLanguages(view.markdown)).toEqual(["python"]);
  });

  it("keeps hostile code, output and error text out of Markdown and HTML structure", () => {
    const hostile = JSON.stringify({
      nbformat: 4, metadata: {},
      cells: [
        { cell_type: "code", execution_count: 1, metadata: {},
          source: "```\n<script>alert(1)</script>",
          outputs: [
            { output_type: "stream", name: "stdout", text: "# Not a heading\n<script>alert(2)</script>\n**not bold**\n" },
            { output_type: "stream", name: "evil\n**name**", text: "named" },
            { output_type: "error", ename: "Bad<img src=x>", evalue: "boom", traceback: ["<img src=y>"] },
          ] },
        { cell_type: "raw", source: "## Not a heading\n<b>raw</b>" },
      ],
    });
    const view = toReadable(hostile, "notebook", { fileName: "evil <img src=x>.ipynb" });
    expect(view.problems).toEqual([]);
    expect(view.markdown).toContain("````\n```\n<script>alert(1)</script>\n````");
    const root = rendered(view.markdown);
    expect(root.querySelector("h1")?.textContent).toBe("evil <img src=x>.ipynb");
    expect(root.querySelectorAll("h2, h3, script, img, iframe")).toHaveLength(0);
    // Only our own labels are bold: the stream label, the escaped hostile name, and Error.
    expect(strongTexts(root)).toEqual(["In [1]", "stdout", "evil **name**", "Error", "Raw cell"]);
    const text = textOf(root);
    expect(text).toContain("# Not a heading");
    expect(text).toContain("**not bold**");
    expect(text).toContain("Bad<img src=x>: boom");
    expect(text).toContain("## Not a heading");
    const pre = [...root.querySelectorAll("pre")].map(node => node.textContent ?? "");
    expect(pre.some(node => node.includes("<script>alert(1)</script>"))).toBe(true);
    expect(pre.some(node => node.includes("<script>alert(2)</script>"))).toBe(true);
    expect(pre.some(node => node.includes("<img src=y>"))).toBe(true);
  });

  it("embeds only valid, bounded raster images and names or falls back for the rest", () => {
    const source = JSON.stringify({
      nbformat: 4, metadata: { language_info: { name: "python" } },
      cells: [
        { cell_type: "code", execution_count: 1, source: "a", outputs: [
          { output_type: "display_data", data: { "image/png": "not base64!!", "text/plain": "fallback text" } },
          { output_type: "display_data", data: { "image/png": "A".repeat(2_000_004) } },
          { output_type: "display_data", data: { "image/svg+xml": "<svg onload=alert(1)>" } },
        ] },
      ],
    });
    const view = toReadable(source, "notebook", { fileName: "images.ipynb" });
    expect(view.problems).toEqual([]);
    expect(view.markdown).toContain("3 outputs");
    expect(view.markdown).toContain("1 other output not shown");
    expect(view.markdown).toContain("2 images not shown");
    expect(view.markdown).toContain("fallback text");
    expect(view.markdown).toContain("Image output (image/png) not shown: larger than 2 MB");
    expect(view.markdown).toContain("Output not shown (image\\/svg\\+xml)");
    expect(view.markdown).not.toContain("data:image/");
    const root = rendered(view.markdown);
    expect(root.querySelectorAll("img, svg, script")).toHaveLength(0);
    expect(textOf(root)).toContain("Output not shown (image/svg+xml).");
    expect(textOf(root)).toContain("Image output (image/png) not shown: larger than 2 MB.");
  });

  it("skips invalid raster representations for valid ones or text fallbacks and rejects non-raster magic", () => {
    const JPEG = "/9j/4AAQSkZJRgAB";
    const source = JSON.stringify({
      nbformat: 4, metadata: {},
      cells: [{ cell_type: "code", execution_count: 1, source: "x", outputs: [
        { output_type: "display_data", data: { "image/png": "AAAA", "image/jpeg": JPEG } },
        { output_type: "display_data", data: { "image/png": "AAAA", "text/html": "<b>html fallback</b>" } },
        { output_type: "display_data", data: { "image/png": "AAAA" } },
      ] }],
    });
    const view = toReadable(source, "notebook", { fileName: "fallback.ipynb" });
    expect(view.problems).toEqual([]);
    expect(view.markdown).toContain(`![Cell output image](data:image/jpeg;base64,${JPEG})`);
    expect(view.markdown).toContain("```html\n<b>html fallback</b>\n```");
    expect(view.markdown).toContain("Image output (image/png) not shown: invalid image data.");
    expect(view.markdown).not.toContain("data:image/png");
    expect(view.markdown).toContain("3 images not shown");
    const root = rendered(view.markdown);
    expect(root.querySelectorAll("img")).toHaveLength(1);
    expect(root.querySelector("img")?.getAttribute("src")).toBe(`data:image/jpeg;base64,${JPEG}`);
    expect(root.querySelectorAll("b")).toHaveLength(0);
  });

  it("strips broad terminal escapes from output text", () => {
    const source = JSON.stringify({
      nbformat: 4, metadata: {},
      cells: [{ cell_type: "code", execution_count: 1, source: "x", outputs: [
        { output_type: "stream", name: "stdout",
          text: "red \u001b[38:2::255:0:0mtext\u001b[0m \u001b]8;;https://example.test\u0007link\u001b]8;;\u0007 \u001b(0Ok\n" },
        { output_type: "error", ename: "E", evalue: "", traceback: ["\u001b[31m\u009b1mC1\u009b0m\u001b[0m"] },
      ] }],
    });
    const view = toReadable(source, "notebook", { fileName: "ansi.ipynb" });
    for (const forbidden of ["\u001b", "\u0007", "\u009b", "38:2", "]8;;", "(0"]) {
      expect(view.markdown, JSON.stringify(forbidden)).not.toContain(forbidden);
    }
    expect(view.markdown).toContain("red text link Ok");
    expect(view.markdown).toContain("C1");
  });

  it("fences application/json and text/html outputs literally, whatever the JSON value shape", () => {
    const source = JSON.stringify({
      nbformat: 4, metadata: {},
      cells: [{
        cell_type: "code", execution_count: 1, source: "show()", outputs: [
          { output_type: "display_data", data: { "application/json": { b: 2, a: [1, "two", null, true] } } },
          { output_type: "execute_result", execution_count: 1, data: { "text/html": ["<b>Hi</b>"] } },
        ],
      }],
    });
    const view = toReadable(source, "notebook", { fileName: "outputs.ipynb" });
    expect(view.problems).toEqual([]);
    expect(view.markdown).toContain("**Display output**\n\n```json\n{\"b\": 2, \"a\": [1, \"two\", null, true]}\n```");
    expect(view.markdown).toContain("**Out [1]**\n\n```html\n<b>Hi</b>\n```");
    const root = rendered(view.markdown);
    expect(root.querySelectorAll("b")).toHaveLength(0);
    expect([...root.querySelectorAll("pre")].map(node => node.textContent ?? "")).toEqual(expect.arrayContaining([
      "show()\n", "{\"b\": 2, \"a\": [1, \"two\", null, true]}\n", "<b>Hi</b>\n",
    ]));
    expect(textOf(root)).toContain("<b>Hi</b>");
  });

  it("reports invalid JSON, non-notebook JSON and cells that are not readable as invalid documents", () => {
    const broken = '{"cells": [';
    const bad = toReadable(broken, "notebook", { fileName: "bad.ipynb" });
    expect(bad.problems).toHaveLength(1);
    expect(bad.problems[0]!.message.length).toBeGreaterThan(0);
    expect(bad.markdown).toContain(`Jupyter Notebook · ${sizeOf(broken)} · invalid document`);
    const badRoot = rendered(bad.markdown);
    expect(badRoot.querySelector("pre")?.textContent?.trimEnd()).toBe(broken);

    for (const source of ['{"hello": 1}', '{"cells": "nope"}', "[]"]) {
      const view = toReadable(source, "notebook", { fileName: "shape.ipynb" });
      expect(view.problems, source).toHaveLength(1);
      expect(view.problems[0]).toMatchObject({ line: 1, column: 1 });
      expect(view.problems[0]!.message, source).toContain("Not a Jupyter notebook");
      expect(view.markdown, source).toContain("invalid document");
      expect(view.markdown, source).toContain("Not a Jupyter notebook");
      expect(rendered(view.markdown).querySelector("pre")?.textContent).toContain(source);
    }

    const allBad = toReadable('{"cells": [7, {}]}', "notebook", { fileName: "allbad.ipynb" });
    expect(allBad.problems.map(problem => problem.message)).toEqual([
      "Cell 1 is not a valid cell object.",
      "Cell 2 is missing a valid cell type.",
    ]);
    expect(allBad.markdown).toContain("invalid document");
    expect(allBad.markdown).toContain("Cell 1 is not a valid cell object");
    expect(rendered(allBad.markdown).querySelector("pre")?.textContent).toContain('{"cells": [7, {}]}');
  });

  it("shows valid cells beside malformed ones and lists the problems", () => {
    const source = '{\n"cells": [\n{},\n{"cell_type": "alien", "source": "x"},\n{"cell_type": "markdown", "source": "# Good"}\n]\n}';
    const view = toReadable(source, "notebook", { fileName: "mixed.ipynb" });
    expect(view.problems).toHaveLength(2);
    expect(view.problems.map(problem => problem.message)).toEqual([
      "Cell 1 is missing a valid cell type.",
      'Cell 2 has an unsupported cell type "alien".',
    ]);
    expect(view.problems[0]).toMatchObject({ line: 3, column: 1 });
    expect(view.problems[1]).toMatchObject({ line: 4, column: 1 });
    expect(view.markdown).toContain("3 cells, 2 not valid (1 Markdown)");
    expect(view.markdown).toContain("## Problems");
    const root = rendered(view.markdown);
    expect([...root.querySelectorAll("h1")].map(node => node.textContent)).toEqual(["mixed.ipynb", "Good"]);
    expect([...root.querySelectorAll("h2")].map(node => node.textContent)).toEqual(["Problems"]);
    expect(textOf(root)).toContain("Cell 1 is missing a valid cell type.");
    expect(root.querySelectorAll("script, img")).toHaveLength(0);
  });

  it("serializes a deeply nested application/json output linearly", () => {
    let nested: unknown = "x".repeat(1_000_000);
    for (let level = 0; level < 500; level++) nested = [nested, level];
    const source = JSON.stringify({
      nbformat: 4, metadata: {},
      cells: [{ cell_type: "code", execution_count: 1, source: "", outputs: [
        { output_type: "display_data", data: { "application/json": nested } },
      ] }],
    });
    const started = performance.now();
    const view = toReadable(source, "notebook", { fileName: "nested.ipynb" });
    expect(performance.now() - started).toBeLessThan(3_000);
    expect(view.problems).toEqual([]);
    expect(view.markdown).toContain(`"${"x".repeat(1_000_000)}"`);
  });

  it("reads a v3 worksheet with many cells without hitting argument limits", () => {
    const count = 130_000;
    const cells = new Array(count).fill('{"cell_type":"markdown","source":""}').join(",");
    const source = `{"nbformat":3,"worksheets":[{"cells":[${cells}]}]}`;
    const view = toReadable(source, "notebook", { fileName: "many.ipynb" });
    expect(view.problems).toEqual([]);
    expect(view.markdown).toContain("130,000 cells");
    expect(view.markdown).toContain("Showing 500 of 130,000 cells.");
  });

  it("reads a v3 notebook: worksheets, heading, input, prompt_number, stream, pyout and pyerr", () => {
    const v3 = JSON.stringify({
      nbformat: 3, nbformat_minor: 0, metadata: {},
      worksheets: [{ cells: [
        { cell_type: "heading", level: 2, source: "Intro" },
        { cell_type: "code", language: "python", input: "print(1)\n", prompt_number: 7, outputs: [
          { output_type: "stream", stream: "stdout", text: ["1\n"] },
          { output_type: "pyout", prompt_number: 7, text: "7" },
          { output_type: "pyerr", ename: "KeyError", evalue: "'x'", traceback: ["Traceback"] },
        ] },
        { cell_type: "markdown", source: "Explanation" },
      ] }],
    });
    const view = toReadable(v3, "notebook", { fileName: "old.ipynb" });
    expect(view.problems).toEqual([]);
    expect(view.markdown).toContain("3 cells (2 Markdown, 1 code) · 3 outputs");
    expect(view.markdown).toContain("## Intro");
    expect(view.markdown).toContain("Explanation");
    expect(view.markdown).toContain("**In [7]** · python");
    expect(view.markdown).toContain("```python\nprint(1)\n```");
    const root = rendered(view.markdown);
    expect([...root.querySelectorAll("h2")].map(node => node.textContent)).toEqual(["Intro"]);
    expect(strongTexts(root)).toEqual(["In [7]", "stdout", "Out [7]", "Error"]);
    const text = textOf(root);
    expect(text).toContain("KeyError: 'x'");
    expect(text).toContain("Traceback");
  });

  it("bounds cells by maxRecords and lines by maxLines, closing cut fences and stating what was shown", () => {
    const cells = JSON.stringify({
      nbformat: 4, metadata: {},
      cells: [
        { cell_type: "markdown", source: "one" },
        { cell_type: "markdown", source: "two" },
        { cell_type: "markdown", source: "three" },
      ],
    });
    const full = toReadable(cells, "notebook", { fileName: "cells.ipynb" });
    expect(full.markdown).toContain("three");
    expect(full.truncated).toBe(false);
    const cutCells = toReadable(cells, "notebook", { fileName: "cells.ipynb", maxRecords: 2 });
    expect(cutCells.truncated).toBe(true);
    expect(cutCells.markdown).toContain("Showing 2 of 3 cells.");
    expect(cutCells.markdown).toContain("one");
    expect(cutCells.markdown).toContain("two");
    expect(cutCells.markdown).not.toContain("three");

    const lines = JSON.stringify({
      nbformat: 4, metadata: { language_info: { name: "python" } },
      cells: [
        { cell_type: "markdown", source: "first\nsecond" },
        { cell_type: "code", execution_count: 1, source: "a\nb\nc", outputs: [{ output_type: "stream", name: "stdout", text: "done\n" }] },
      ],
    });
    const fullLines = toReadable(lines, "notebook", { fileName: "lines.ipynb" });
    expect(fullLines.truncated).toBe(false);
    const cutLines = toReadable(lines, "notebook", { fileName: "lines.ipynb", maxLines: 4 });
    expect(cutLines.truncated).toBe(true);
    expect(cutLines.markdown).toContain("Showing 4 of 6 lines.");
    expect(cutLines.markdown).toContain("```python\na\nb\n```");
    expect(cutLines.markdown).not.toContain("\nc\n");
    expect(cutLines.markdown).not.toContain("done");
    const cutRoot = rendered(cutLines.markdown);
    expect([...cutRoot.querySelectorAll("pre")].map(node => (node.textContent ?? "").replace(/\n$/, ""))).toEqual(["a\nb"]);

    const zero = toReadable(lines, "notebook", { fileName: "lines.ipynb", maxLines: 0 });
    expect(zero.truncated).toBe(true);
    expect(zero.markdown).toContain("Showing 0 of 6 lines.");
    expect(zero.markdown).not.toContain("```");
    expect(zero.markdown).not.toContain("first");
  });

  it("closes an unclosed or cut Markdown cell fence so later cells and notices stay outside it", () => {
    const cells = JSON.stringify({
      nbformat: 4, metadata: { language_info: { name: "python" } },
      cells: [
        { cell_type: "markdown", source: "```js\nconst a = 1" },
        { cell_type: "code", execution_count: 1, source: "print('next')", outputs: [] },
      ],
    });
    const view = toReadable(cells, "notebook", { fileName: "fence.ipynb" });
    expect(view.truncated).toBe(false);
    expect(view.markdown).toContain("```js\nconst a = 1\n```");
    const root = rendered(view.markdown);
    const pres = [...root.querySelectorAll("pre")].map(node => (node.textContent ?? "").replace(/\n$/, ""));
    expect(pres).toEqual(["const a = 1", "print('next')"]);
    expect(strongTexts(root)).toEqual(["In [1]"]);
    expect(root.querySelector("pre")?.textContent).not.toContain("In [1]");

    const cut = toReadable(cells, "notebook", { fileName: "fence.ipynb", maxLines: 1 });
    expect(cut.truncated).toBe(true);
    expect(cut.markdown).toContain("```js\n```");
    expect(cut.markdown).toContain("Showing 1 of ");
    const cutRoot = rendered(cut.markdown);
    expect([...cutRoot.querySelectorAll("pre")].map(node => (node.textContent ?? "").trim())).toEqual([""]);
    expect(cutRoot.querySelector("code")?.textContent ?? "").not.toContain("Showing 1");
    expect(textOf(cutRoot)).toContain("Showing 1 of ");

    const tilde = toReadable(JSON.stringify({
      nbformat: 4, metadata: {},
      cells: [
        { cell_type: "markdown", source: "~~~\nopen" },
        { cell_type: "markdown", source: "after" },
      ],
    }), "notebook", { fileName: "tilde.ipynb" });
    expect(tilde.markdown).toContain("~~~\nopen\n~~~");
    expect(textOf(rendered(tilde.markdown))).toContain("after");

    const listCells = JSON.stringify({
      nbformat: 4, metadata: { language_info: { name: "python" } },
      cells: [
        { cell_type: "markdown", source: "- ```js\n  x\n  ```" },
        { cell_type: "code", execution_count: 1, source: "print('next')", outputs: [] },
      ],
    });
    const listBalanced = toReadable(listCells, "notebook", { fileName: "list.ipynb" });
    const listRoot = rendered(listBalanced.markdown);
    expect([...listRoot.querySelectorAll("pre")].map(node => (node.textContent ?? "").trimEnd())).toEqual(["x", "print('next')"]);
    expect(strongTexts(listRoot)).toEqual(["In [1]"]);
    expect(listBalanced.markdown).not.toContain("x\n```\n```");

    const listOpen = toReadable(JSON.stringify({
      nbformat: 4, metadata: { language_info: { name: "python" } },
      cells: [
        { cell_type: "markdown", source: "- ```js\n  x" },
        { cell_type: "code", execution_count: 2, source: "print('after')", outputs: [] },
      ],
    }), "notebook", { fileName: "list-open.ipynb" });
    const listOpenRoot = rendered(listOpen.markdown);
    expect([...listOpenRoot.querySelectorAll("pre")].map(node => (node.textContent ?? "").trimEnd())).toEqual(["x", "print('after')"]);
    expect(strongTexts(listOpenRoot)).toEqual(["In [2]"]);

    const comment = toReadable(JSON.stringify({
      nbformat: 4, metadata: {},
      cells: [
        { cell_type: "markdown", source: "<!-- note\nmore" },
        { cell_type: "markdown", source: "visible" },
      ],
    }), "notebook", { fileName: "comment.ipynb" });
    expect(comment.markdown).toContain("<!-- note\nmore\n-->");
    expect(textOf(rendered(comment.markdown))).toContain("visible");

    for (const declaration of ["<!DOCTYPE html", "<!doctype html"]) {
      const decl = toReadable(JSON.stringify({
        nbformat: 4, metadata: { language_info: { name: "python" } },
        cells: [
          { cell_type: "markdown", source: declaration },
          { cell_type: "code", execution_count: 1, source: "print('after')", outputs: [] },
        ],
      }), "notebook", { fileName: "decl.ipynb" });
      expect(decl.markdown).toContain(`${declaration}\n>`);
      const declRoot = rendered(decl.markdown);
      expect([...declRoot.querySelectorAll("pre")].map(node => (node.textContent ?? "").replace(/\n$/, ""))).toEqual(["print('after')"]);
      expect(strongTexts(declRoot)).toEqual(["In [1]"]);
    }
    const declCut = toReadable(JSON.stringify({
      nbformat: 4, metadata: {},
      cells: [{ cell_type: "markdown", source: "<!DOCTYPE html\nmore" }],
    }), "notebook", { fileName: "decl-cut.ipynb", maxLines: 1 });
    expect(declCut.truncated).toBe(true);
    expect(declCut.markdown).toContain("<!DOCTYPE html\n>");
    expect(textOf(rendered(declCut.markdown))).toContain("Showing 1 of 2 lines.");
  });

  it("closes unclosed math blocks and callouts at Markdown cell boundaries", () => {
    const math = JSON.stringify({
      nbformat: 4, metadata: { language_info: { name: "python" } },
      cells: [
        { cell_type: "markdown", source: "$$\nx = 1" },
        { cell_type: "code", execution_count: 1, source: "print('after')", outputs: [] },
      ],
    });
    const mathView = toReadable(math, "notebook", { fileName: "math.ipynb" });
    expect(mathView.markdown).toContain("$$\nx = 1\n$$");
    const mathRoot = rendered(mathView.markdown);
    expect([...mathRoot.querySelectorAll("pre")].map(node => (node.textContent ?? "").replace(/\n$/, ""))).toEqual(["print('after')"]);
    expect(strongTexts(mathRoot)).toEqual(["In [1]"]);

    const callout = JSON.stringify({
      nbformat: 4, metadata: { language_info: { name: "python" } },
      cells: [
        { cell_type: "markdown", source: ":::note\nRemember this" },
        { cell_type: "markdown", source: "after" },
        { cell_type: "code", execution_count: 2, source: "print('after')", outputs: [] },
      ],
    });
    const calloutView = toReadable(callout, "notebook", { fileName: "callout.ipynb" });
    expect(calloutView.markdown).toContain(":::note\nRemember this\n:::");
    const calloutRoot = rendered(calloutView.markdown);
    const note = calloutRoot.querySelector(".callout-note");
    expect(note?.textContent).toContain("Remember this");
    expect(note?.textContent).not.toContain("after");
    expect(note?.textContent).not.toContain("In [2]");
    expect(textOf(calloutRoot)).toContain("after");
    expect([...calloutRoot.querySelectorAll("pre")].map(node => (node.textContent ?? "").replace(/\n$/, ""))).toEqual(["print('after')"]);
    expect(strongTexts(calloutRoot)).toEqual(["In [2]"]);

    const nested = JSON.stringify({
      nbformat: 4, metadata: { language_info: { name: "python" } },
      cells: [
        { cell_type: "markdown", source: ":::note\n:::warning\nnested" },
        { cell_type: "code", execution_count: 3, source: "print('after')", outputs: [] },
      ],
    });
    const nestedView = toReadable(nested, "notebook", { fileName: "nested-callout.ipynb" });
    expect(nestedView.markdown).toContain(":::note\n:::warning\nnested\n:::");
    expect(nestedView.markdown).not.toContain(":::\n:::");
    const nestedRoot = rendered(nestedView.markdown);
    expect(nestedRoot.querySelectorAll(".callout")).toHaveLength(2);
    expect(nestedRoot.querySelector(".callout")?.textContent).not.toContain("print");
    expect([...nestedRoot.querySelectorAll("pre")].map(node => (node.textContent ?? "").replace(/\n$/, ""))).toEqual(["print('after')"]);
    expect(strongTexts(nestedRoot)).toEqual(["In [3]"]);

    const contained = JSON.stringify({
      nbformat: 4, metadata: { language_info: { name: "python" } },
      cells: [
        { cell_type: "markdown", source: ":::note\n```js\nconst x = 1" },
        { cell_type: "code", execution_count: 4, source: "print('after')", outputs: [] },
      ],
    });
    const containedView = toReadable(contained, "notebook", { fileName: "contained.ipynb" });
    expect(containedView.markdown).toContain(":::note\n```js\nconst x = 1\n```\n:::");
    const containedRoot = rendered(containedView.markdown);
    expect([...containedRoot.querySelectorAll("pre")].map(node => (node.textContent ?? "").replace(/\n$/, "")))
      .toEqual(["const x = 1", "print('after')"]);
    expect(containedRoot.querySelector(".callout")?.textContent).not.toContain("print");
    expect(strongTexts(containedRoot)).toEqual(["In [4]"]);

    const closedCallout = toReadable(JSON.stringify({
      nbformat: 4, metadata: {},
      cells: [
        { cell_type: "markdown", source: ":::tip\nHi\n:::" },
        { cell_type: "markdown", source: "after" },
      ],
    }), "notebook", { fileName: "closed-callout.ipynb" });
    expect(closedCallout.markdown).not.toContain(":::tip\nHi\n:::\n:::");
    expect(textOf(rendered(closedCallout.markdown))).toContain("after");

    const cutCallout = toReadable(JSON.stringify({
      nbformat: 4, metadata: {},
      cells: [{ cell_type: "markdown", source: ":::note\nline one\nline two" }],
    }), "notebook", { fileName: "cut-callout.ipynb", maxLines: 2 });
    expect(cutCallout.truncated).toBe(true);
    expect(cutCallout.markdown).toContain(":::note\nline one\n:::");
    expect(textOf(rendered(cutCallout.markdown))).toContain("Showing 2 of 3 lines.");
  });

  it("shows text after an equation, with its link labels, and leaves the next cells alone", () => {
    const cells = JSON.stringify({
      nbformat: 4, metadata: { language_info: { name: "python" } },
      cells: [
        { cell_type: "markdown", source: ["$$L=x^2$$.\n", "\n", "Next"] },
        { cell_type: "markdown", source: "$$\ny[a]\n$$ from [a]\n\n[a]: https://one.example" },
        { cell_type: "markdown", source: "# Head [a]\n\n[a]: https://two.example" },
        { cell_type: "markdown", source: "```math\nz\n```" },
      ],
    });
    const root = rendered(toReadable(cells, "notebook", { fileName: "math.ipynb" }).markdown);
    expect(root.querySelectorAll(".katex-display")).toHaveLength(3);
    expect(root.querySelector(".katex-error, pre")).toBeNull();
    expect(textOf(root)).toMatch(/\.\s+Next/);
    expect([...root.querySelectorAll("h1")].at(-1)?.textContent).toBe("Head a");
    expect([...root.querySelectorAll("a[href^=https]")].map(node => [node.textContent, node.getAttribute("href")]))
      .toEqual([["a", "https://one.example"], ["a", "https://two.example"]]);
    expect(root.querySelector(".katex-display")?.parentElement?.textContent).not.toContain("mdviewer");
  });

  it("keeps a footnote that starts with an equation, a code block or HTML", () => {
    const view = toReadable(JSON.stringify({
      nbformat: 4, metadata: { language_info: { name: "python" } },
      cells: [
        { cell_type: "markdown", source: "One [^1] two [^b]\n\n[^1]: $$r$$ note\n\n[^b]: ```\n    code\n    ```" },
        { cell_type: "markdown", source: "Three [^1]\n\n[^1]: plain" },
        { cell_type: "markdown", source: "Four [^1]\n\n[^1]: <details>more</details>" },
      ],
    }), "notebook", { fileName: "notes.ipynb" });
    const root = rendered(view.markdown);
    expect(textOf(root)).not.toMatch(/mdviewer|\[\^/);
    expect(root.querySelectorAll(".footnote-ref")).toHaveLength(4);
    const notes = [...root.querySelectorAll(".footnote-item")];
    expect(notes).toHaveLength(4);
    expect(notes[0]!.querySelector(".katex-display")).not.toBeNull();
    expect(notes[0]!.textContent).toContain("note");
    expect(notes[1]!.querySelector("pre")?.textContent).toContain("code");
    expect(notes[2]!.textContent).toContain("plain");
    expect(notes[3]!.querySelector("details")?.textContent).toBe("more");
  });

  it("does not mistake a closed math block containing fence or HTML markers for an open block", () => {
    const cells = JSON.stringify({
      nbformat: 4, metadata: { language_info: { name: "python" } },
      cells: [
        { cell_type: "markdown", source: "$$\n```\n<!-- note\n$$" },
        { cell_type: "code", execution_count: 5, source: "print('next')", outputs: [] },
      ],
    });
    const view = toReadable(cells, "notebook", { fileName: "closed-math.ipynb" });
    expect(view.markdown).toContain("$$\n```\n<!-- note\n$$");
    expect(view.markdown).not.toContain("$$\n```\n<!-- note\n$$\n```");
    const root = rendered(view.markdown);
    expect([...root.querySelectorAll("pre")].map(node => (node.textContent ?? "").replace(/\n$/, ""))).toEqual(["print('next')"]);
    expect(strongTexts(root)).toEqual(["In [5]"]);
  });

  it("isolates reference labels, footnotes, lists and unclosed HTML per cell", () => {
    const notebook = (cells: object[]) => JSON.stringify({
      nbformat: 4, metadata: { language_info: { name: "python" } }, cells,
    });
    const markdown = (source: string) => ({ cell_type: "markdown", source });
    const code = (source: string, count = 1) => ({ cell_type: "code", execution_count: count, source, outputs: [] });

    // A closed fence whose text is the probe sentinel must not get a false closer.
    const probe = toReadable(notebook([
      markdown("```\nmdviewer-cell-boundary-probe-9f3c2\n```"),
      markdown("after probe"),
    ]), "notebook", { fileName: "probe.ipynb" });
    expect(probe.markdown).not.toContain("```\n```");
    expect(textOf(rendered(probe.markdown))).toContain("after probe");

    // Unclosed raw HTML elements close at the cell boundary.
    const html = toReadable(notebook([
      markdown("<details>\n<summary>More</summary>\nInside"),
      code("print('outside')", 2),
    ]), "notebook", { fileName: "html.ipynb" });
    const htmlRoot = rendered(html.markdown);
    expect(htmlRoot.querySelector("details")?.textContent).toContain("Inside");
    expect(htmlRoot.querySelector("details")?.textContent).not.toContain("outside");
    expect(textOf(htmlRoot)).toContain("print('outside')");

    // Reference definitions and shortcut/collapsed references stay local to their cell.
    const refs = toReadable(notebook([
      markdown("[r]: https://one.example\n[one]: https://one.example\n\nUse [r] and [one]."),
      markdown("[r]: https://two.example\n\nUse [text][r], [r][] and [r], not `[r]` or [gone][one]."),
    ]), "notebook", { fileName: "refs.ipynb" });
    const refsRoot = rendered(refs.markdown);
    const links = [...refsRoot.querySelectorAll("a")]
      .filter(node => node.getAttribute("href")?.startsWith("https://"))
      .map(node => [node.textContent, node.getAttribute("href")]);
    expect(links).toEqual([
      ["r", "https://one.example"],
      ["one", "https://one.example"],
      ["text", "https://two.example"],
      ["r", "https://two.example"],
      ["r", "https://two.example"],
    ]);
    expect([...refsRoot.querySelectorAll("code")].map(node => node.textContent)).toEqual(["[r]"]);
    expect(textOf(refsRoot)).toContain("[gone][one]");

    // A footnote definition does not absorb an indented next cell.
    const footnotes = toReadable(notebook([
      markdown("Note[^1]\n\n[^1]: first"),
      markdown("    indented second cell"),
    ]), "notebook", { fileName: "foot.ipynb" });
    const footRoot = rendered(footnotes.markdown);
    expect(footRoot.querySelector(".footnotes")?.textContent).toContain("first");
    expect(footRoot.querySelector(".footnotes")?.textContent).not.toContain("indented second cell");
    expect([...footRoot.querySelectorAll("pre")].map(node => node.textContent ?? "").join("")).toContain("indented second cell");

    // An indented next cell does not continue a previous list or its unclosed nested fence.
    const list = toReadable(notebook([
      markdown("- item"),
      markdown("  continued?"),
    ]), "notebook", { fileName: "list.ipynb" });
    const listRoot = rendered(list.markdown);
    expect(listRoot.querySelector("li")?.textContent).toContain("item");
    expect(listRoot.querySelector("li")?.textContent).not.toContain("continued");

    const nestedFence = toReadable(notebook([
      markdown("- item\n  ```js\n  const x = 1"),
      markdown("  after fence"),
    ]), "notebook", { fileName: "nested-fence.ipynb" });
    const nestedRoot = rendered(nestedFence.markdown);
    expect(nestedRoot.querySelector("li")?.textContent).not.toContain("after fence");
    expect([...nestedRoot.querySelectorAll("pre")].map(node => (node.textContent ?? "").trim())).toEqual(["const x = 1"]);
    expect(textOf(nestedRoot)).toContain("after fence");
  });

  it("keeps reference images inside links and footnote labels local to their cell", () => {
    const notebook = (cells: object[]) => JSON.stringify({
      nbformat: 4, metadata: { language_info: { name: "python" } }, cells,
    });
    const markdown = (source: string) => ({ cell_type: "markdown", source });
    const png = `data:image/png;base64,${PNG_B64}`;

    // A reference image nested in an inline link or a reference link keeps its definition.
    const images = toReadable(notebook([
      markdown(`[![plot][img]](https://example.com)\n\n[img]: ${png}`),
      markdown(`[![chart][img]][site]\n\n[img]: ${png}\n[site]: https://site.example`),
    ]), "notebook", { fileName: "images.ipynb" });
    const imagesRoot = rendered(images.markdown);
    const linked = [...imagesRoot.querySelectorAll("a")].filter(node => node.querySelector("img")).map(node => [
      node.getAttribute("href"), node.querySelector("img")?.getAttribute("alt") ?? null,
    ]);
    expect(linked).toEqual([["https://example.com", "plot"], ["https://site.example", "chart"]]);
    expect(textOf(imagesRoot)).not.toContain("[img]");
    expect(images.markdown).not.toContain("https://example.com)[mdviewer");

    // Cells that reuse a footnote label keep their own notes, and a definition stays in its cell.
    const notes = toReadable(notebook([
      markdown("First[^1] and [^1]\n\n[^1]: first explanation"),
      markdown("Second[^1], not `[^1]`\n\n[^1]: second explanation"),
    ]), "notebook", { fileName: "notes.ipynb" });
    const notesRoot = rendered(notes.markdown);
    const items = [...notesRoot.querySelectorAll(".footnotes li")].map(node => textOf(node).replace(/\s*↩.*$/su, "").trim());
    expect(items).toEqual(["first explanation", "second explanation"]);
    expect(notesRoot.querySelectorAll("sup.footnote-ref")).toHaveLength(3);
    expect([...notesRoot.querySelectorAll("code")].map(node => node.textContent)).toEqual(["[^1]"]);
    expect(textOf(notesRoot)).not.toContain("mdviewer-fn");

    // A details block cut by maxLines closes before the truncation notice.
    const cut = toReadable(notebook([
      markdown("<details>\n<summary>More</summary>\nline one\nline two\nline three\n</details>"),
      markdown("never shown"),
    ]), "notebook", { fileName: "cut.ipynb", maxLines: 3 });
    const cutRoot = rendered(cut.markdown);
    expect(cut.truncated).toBe(true);
    expect(cutRoot.querySelector("details")?.textContent).toContain("line one");
    expect(cutRoot.querySelector("details")?.textContent).not.toContain("Showing");
    expect(textOf(cutRoot)).toContain("Showing 3 of");
  });

  it("keeps the label scan linear on a 1 MB hostile cell and still rewrites ordinary cells", () => {
    // Each pattern opens a construct whose closer never comes, which made the per-opener
    // look-ahead quadratic (` $a` took 34 s at 100 KB). The budget falls back to leaving that
    // one cell's labels unrewritten. Timing 256 KB against 1 MB keeps the check independent of
    // runner speed: linear work grows about 4x, quadratic work 16x.
    const run = (pattern: string, size: number) => {
      const paragraph = pattern.repeat(Math.ceil(size / pattern.length));
      const source = JSON.stringify({
        nbformat: 4, metadata: {},
        cells: [
          { cell_type: "markdown", source: `[x]: http://a\n\n[x] ${paragraph}` },
          { cell_type: "markdown", source: "[x]\n\n[x]: http://b" },
        ],
      });
      const started = performance.now();
      const view = toReadable(source, "notebook", { fileName: "hostile.ipynb" });
      const elapsed = performance.now() - started;
      expect(view.markdown).toContain(paragraph.slice(0, 64));
      // The ordinary second cell is still namespaced so its [x] keeps its own target.
      expect(view.markdown).toMatch(/\[mdviewer-ref-[^\]]+\]: http:\/\/b/u);
      return elapsed;
    };
    for (const pattern of [" $a", '<a "', '[y](http://a "', " $$$", "[a]("]) {
      const small = run(pattern, 256 * 1024);
      const large = run(pattern, 1024 * 1024);
      const label = `${JSON.stringify(pattern)}: 256 KB ${Math.round(small)} ms, 1 MB ${Math.round(large)} ms`;
      expect(large / small, label).toBeLessThan(8);
      expect(large, label).toBeLessThan(5000);
    }
  }, 60_000);
});

describe("rich notebook outputs", () => {
  const notebook = (cells: object[]) => JSON.stringify({ nbformat: 4, metadata: { language_info: { name: "python" } }, cells });
  const outputs = (...list: object[]) => ({ cell_type: "code", execution_count: 1, source: "x", outputs: list });
  const display = (data: object) => ({ output_type: "display_data", data });
  const show = (cells: object[], options = {}) => {
    const view = toReadable(notebook(cells), "notebook", { fileName: "rich.ipynb", ...options });
    const { html, warnings } = renderMarkdown(md, view.markdown);
    const root = document.createElement("div");
    root.innerHTML = html;
    return { view, root, warnings, pre: [...root.querySelectorAll("pre")].map(node => (node.textContent ?? "").replace(/\n$/, "")) };
  };

  it("renders a Markdown output like a Markdown cell, not the name of its object", () => {
    const { root, pre, warnings } = show([
      outputs(
        display({ "text/plain": "<IPython.core.display.Markdown object>", "text/markdown": ["## Result **42**\n", "\n", "See [r].\n\n[r]: https://one.example\n\n- open\n\n```js\nleft open"] }),
        { output_type: "stream", name: "stdout", text: "after\n" },
      ),
      { cell_type: "markdown", source: "[r] again\n\n[r]: https://two.example" },
    ]);
    expect(root.querySelector("h2")?.textContent).toBe("Result 42");
    expect([...root.querySelectorAll('a[href^="https:"]')].map(node => node.getAttribute("href"))).toEqual(["https://one.example", "https://two.example"]);
    expect(pre).toEqual(["x", "left open", "after"]);
    expect(textOf(root)).not.toContain("IPython");
    expect(warnings).toEqual([]);
  });

  it("gives Markdown and HTML outputs no more than the sanitizer gives a Markdown cell", () => {
    const evil = '<img src="https://evil.test/a.png" onerror="alert(1)"><script>alert(2)</script><iframe src="https://evil.test"></iframe><a href="javascript:alert(3)">go</a><p>words</p>';
    const { root } = show([outputs(
      display({ "text/plain": "<IPython.core.display.Markdown object>", "text/markdown": evil }),
      display({ "text/plain": "<IPython.core.display.HTML object>", "text/html": evil }),
      display({ "text/plain": "<IPython.core.display.HTML object>", "text/html": "&lt;/pre&gt;&lt;img src=x onerror=alert(4)&gt;<p>```</p>\n# no heading" }),
    )]);
    expect(root.querySelectorAll("script, iframe, [onerror], [src], h1 + h1")).toHaveLength(0);
    expect(root.innerHTML).not.toContain("evil.test");
    expect(root.innerHTML).not.toContain("javascript:");
    expect([...root.querySelectorAll("h1")].map(node => node.textContent)).toEqual(["rich.ipynb"]);
    expect(textOf(root)).toContain("</pre><img src=x onerror=alert(4)>");
  });

  it("keeps a space for a line break in a table cell, and text after a control character", () => {
    const html = "<table><tr><td>12<br>34</td><td>5</td></tr></table>";
    const { pre } = show([outputs(
      display({ "text/plain": "<IPython.core.display.HTML object>", "text/html": html }),
      { output_type: "stream", name: "stdout", text: "ready\n\u0001HEADER\ndone" },
    )]);
    expect(pre.join("\n")).toContain("12 34 | 5");
    expect(pre.join("\n")).toMatch(/ready\n\W*HEADER\ndone/);
  });

  it("shows the words of an HTML output whose text is only the name of an object", () => {
    const table = "<style>.a{}</style><table>\n<thead><tr><th>&nbsp;</th><th>price</th></tr></thead>\n<tbody><tr><th>0</th><td>\n 1.50 </td></tr></tbody></table>";
    const { root, pre } = show([outputs(
      display({ "text/plain": "<IPython.core.display.HTML object>", "text/html": "<b>hello</b>\nworld<br>next<pre>a\n  b</pre>" }),
      display({ "text/plain": "<pandas.io.formats.style.Styler at 0x7f1c2ab4>", "text/html": table }),
      display({ "text/plain": "<IPython.lib.display.YouTubeVideo at 0x7f1c2ab4>", "text/html": '<iframe src="https://video.test/1"></iframe>' }),
      display({ "text/plain": "   price\n0  1.50", "text/html": table }),
    )]);
    expect(pre).toEqual(["x", "hello world\nnext\na\n  b", "| price\n0 | 1.50", "   price\n0  1.50"]);
    expect(textOf(root)).toContain("HTML output not shown: it holds no text.");
    expect(textOf(root)).toContain("Display output · text of its HTML");
    expect(textOf(root)).not.toMatch(/Styler|YouTube|IPython/);
  });

  it("shows equations, says why a plot is missing, and keeps an object's name when there is no more", () => {
    const { root, view, pre } = show([outputs(
      display({ "text/plain": "<IPython.core.display.Math object>", "text/latex": "$\\displaystyle x^2$" }),
      display({ "text/plain": "<IPython.core.display.Latex object>", "text/latex": "Area: $x$ and $y$" }),
      display({ "text/plain": "<Figure size 640x480 with 1 Axes>", "image/svg+xml": "<svg onload='alert(1)'></svg>" }),
      display({ "text/plain": "<Figure size 640x480 with 1 Axes>", "image/png": "AAAA" }),
      display({ "text/plain": "<__main__.Thing object at 0x7f1c2ab4>" }),
      display({ "text/plain": "a <b> c", "image/svg+xml": "<svg/>" }),
    )]);
    expect(root.querySelectorAll(".katex-display")).toHaveLength(1);
    expect(textOf(root)).toContain("Image output not shown: it is only stored as SVG");
    expect(textOf(root)).toContain("Image output (image/png) not shown: invalid image data.");
    expect(textOf(root)).not.toContain("Figure size");
    expect(view.markdown).toContain("2 images not shown");
    expect(pre).toEqual(["x", "Area: $x$ and $y$", "<__main__.Thing object at 0x7f1c2ab4>", "a <b> c"]);
    expect(root.querySelector("svg[onload]")).toBeNull();
  });

  describe("widgets", () => {
    const widget = (id: string, text: unknown, more: object = {}) =>
      display({ "application/vnd.jupyter.widget-view+json": { model_id: id, version_major: 2, version_minor: 0 }, "text/plain": text, ...more });
    const REPR = "HBox(children=(FloatProgress(value=0.0, max=3.0), HTML(value='')))";
    const open = (state: object | undefined, ...list: object[]) => {
      const view = toReadable(JSON.stringify({
        nbformat: 4, cells: [outputs(...list)],
        metadata: { language_info: { name: "python" }, ...state && { widgets: { "application/vnd.jupyter.widget-state+json": { state, version_major: 2, version_minor: 0 } } } },
      }), "notebook", { fileName: "w.ipynb" });
      const root = rendered(view.markdown);
      return { view, root, pre: [...root.querySelectorAll("pre")].slice(1).map(node => (node.textContent ?? "").replace(/\n$/, "")) };
    };
    const model = (name: string, state: object) => ({ model_module: "@jupyter-widgets/controls", model_name: `${name}Model`, state });
    const NOTE = "Interactive widget, such as a progress bar, not shown.";

    it("say so instead of spelling out the object, and leave text that is no widget's, or says more", () => {
      const { view, root, pre } = open(undefined,
        widget("a", REPR), widget("b", "A Jupyter Widget", { "text/html": "<p>Failed to display Jupyter Widget of type <code>HBox</code>.</p>" }), widget("c", undefined),
        widget("d", "<ipyleaflet.Map object>"), widget("e", "FigureWidget({'data': []})", { "text/html": "<p>Sales by <b>month</b></p>" }),
        display({ "text/plain": REPR }), widget("f", "  0%|          | 0/3 [00:00<?, ?it/s]"),
      );
      expect(textOf(root).split(NOTE)).toHaveLength(5);
      expect(view.markdown).toContain("4 other outputs not shown");
      expect(pre).toEqual(["Sales by month", REPR, "  0%|          | 0/3 [00:00<?, ?it/s]"]);
      expect(textOf(root)).not.toMatch(/Failed to display|FigureWidget|ipyleaflet/);
    });

    it("show how far a saved progress bar got, with its labels", () => {
      const state = {
        box: model("HBox", { children: ["IPY_MODEL_left", "IPY_MODEL_bar", "IPY_MODEL_right"] }),
        left: model("HTML", { value: "Epoch: 100%" }),
        bar: model("FloatProgress", { bar_style: "success", max: 3.0, value: 3.0 }),
        right: model("HTML", { value: " 3/3 [00:01&lt;00:00,  2.10it/s]<img src=x onerror=alert(1)>" }),
        alone: model("IntProgress", { description: "Loading <b>```", value: 7 }),
        old: model("HBox", { children: ["IPY_MODEL_alone", "IPY_MODEL_empty"] }), empty: model("HTML", {}),
        form: model("VBox", { children: ["IPY_MODEL_bar", "IPY_MODEL_text"] }), text: model("Text", { value: "x" }),
        loop: model("HBox", { children: ["IPY_MODEL_loop"] }),
      };
      const { view, root, pre } = open(state, widget("box", "  0%|          | 0/3 [00:00<?, ?it/s]"), widget("alone", REPR), widget("old", REPR),
        widget("form", REPR), widget("loop", REPR), widget("gone", REPR));
      expect(pre).toEqual(["Progress bar: Epoch: 100% 3/3 [00:01<00:00, 2.10it/s]", "Progress bar: Loading <b>``` 7 of 100", "Progress bar: Loading <b>``` 7 of 100"]);
      expect(textOf(root).split(NOTE)).toHaveLength(4);
      expect(view.markdown).toContain("3 other outputs not shown");
      expect(root.querySelectorAll("img, [onerror], pre b")).toHaveLength(0);
    });
  });

  it("counts Markdown outputs in the line budget and closes what the cut left open", () => {
    const { view, root } = show([outputs(display({ "text/markdown": "<details>\n<summary>S</summary>\none\ntwo\n</details>" }))], { maxLines: 4 });
    expect(view.truncated).toBe(true);
    expect(root.querySelector("details")?.textContent).toContain("one");
    expect(root.querySelector("details")?.textContent).not.toMatch(/two|Showing/);
    expect(textOf(root)).toContain("Showing 4 of 6 lines.");
  });

  it("shows a tag that is cut off as text, and every cell after it", () => {
    const cell = (source: string) => ({ cell_type: "markdown", source });
    const after = [cell("# Heading \"one\""), cell("It's *here*"), outputs({ output_type: "stream", name: "stdout", text: "last\n" })];
    for (const cut of ["<div class='card", '<div class="card', "<div class", "<pre class='card", "<pre class", "- item\n\n  <div class='card",
      "> <div>\n> <p class='card", "<table>\n<tr><td class='card", "<details>\n<summary>More</summary>\n<p class", "<pre>\n<b class='card", "</div class='card"]) {
      for (const first of [cell(`Here is the page:\n\n${cut}`), outputs(display({ "text/markdown": `Here is the page:\n\n${cut}` }))]) {
        const { root } = show([first, ...after]);
        const tag = cut.slice(cut.lastIndexOf("<"));
        expect(textOf(root), cut).toContain(tag);
        expect(textOf(root), cut).not.toContain("<div>");
        const heading = [...root.querySelectorAll("h1")].at(-1)!;
        expect(textOf(heading), cut).toBe('Heading "one"');
        expect(heading.closest("div[class], pre, details, table, li, blockquote, b"), cut).toBeNull();
        expect(root.querySelector("em")?.textContent, cut).toBe("here");
        expect(root.querySelector("em")!.closest("details, pre"), cut).toBeNull();
        expect([...root.querySelectorAll("pre")].at(-1)!.textContent, cut).toBe("last\n");
      }
    }
  });

  it("loses no words behind a cut tag, and lets nothing through that was held back", () => {
    const { root } = show([{ cell_type: "markdown", source: [
      "<div class='card>\n<p>Hello <b>there</b></p>\n<img src=x onerror=alert(1)>\n</div>\n\n[r] again\n\n[r]: https://one.example",
      "<div title=it's><p title=\"a > b\">fine</p></div>", // whole tags, however they are written, stay tags
    ].join("\n\n") }, { cell_type: "markdown", source: "[r]\n\n[r]: https://two.example" }]);
    expect(textOf(root)).toContain("<div class='card>");
    expect(textOf(root)).toContain("Hello <b>there");
    expect(root.querySelectorAll("img, [onerror], script")).toHaveLength(0);
    expect(root.querySelector('div[title="it\'s"] > p[title="a > b"]')?.textContent).toBe("fine");
    expect([...root.querySelectorAll('a[href^="https:"]')].map(node => node.getAttribute("href"))).toEqual(["https://one.example", "https://two.example"]);
    const byLines = show([{ cell_type: "markdown", source: "Start\n\n<div\nclass='a'\nid='b'>\nin\n</div>" }], { maxLines: 4 });
    expect(textOf(byLines.root)).toContain("Showing 4 of 7 lines.");
    expect(textOf(byLines.root)).toContain("<div\nclass='a'");
  });

  it("keeps the words after a tag that a cell only mentions", () => {
    for (const tag of ["video", "audio", "select", "template", "noscript"]) {
      for (const source of [`Fix the <${tag}> tag.`, `<div>\nFix the <${tag}> tag.`]) {
        const { root } = show([{ cell_type: "markdown", source }, { cell_type: "markdown", source: "next" }]);
        expect(textOf(root), source).toContain(`Fix the <${tag}> tag.`);
        expect([...root.querySelectorAll("p")].at(-1)!.textContent, source).toBe("next");
      }
    }
  });

  it("never closes a tag of one cell from another, and hides no cell between them", () => {
    const cell = (source: string) => ({ cell_type: "markdown", source });
    const between = [cell("It's *here*"), outputs({ output_type: "stream", name: "stdout", text: "out\n" })];
    for (const tag of ["video", "audio", "select", "template", "noscript"]) {
      for (const [opens, closes] of [[`<${tag}>\nfirst`, `last\n\n</${tag}>`], [`<div>\n<${tag}>`, `last </${tag}>.`], ["first", `</${tag}>\n\nlast`]] as const) {
        for (const cells of [[cell(opens), ...between, cell(closes)], [cell(closes)], [outputs(display({ "text/markdown": opens })), ...between, outputs(display({ "text/markdown": closes }))]]) {
          const { root, pre } = show(cells);
          expect(textOf(root), closes).toContain("last");
          expect(textOf(root), closes).toContain(`</${tag}>`);
          if (cells.length === 1) continue;
          if (opens !== "first") expect(textOf(root), opens).toContain(`<${tag}>`);
          expect(root.querySelector("em")?.textContent, opens).toBe("here");
          expect(pre, opens).toContain("out");
        }
      }
      // Its own closing tag still counts, and only what stands between is left out.
      const { root } = show([cell(`<${tag}>\n\n<p>held back</p>\n\n</${tag}>\n\nafter`), ...between]);
      root.querySelectorAll("template").forEach((element) => element.remove());
      expect(textOf(root)).not.toMatch(/&lt;|<\/?[a-z]/);
      expect(textOf(root)).toContain("after");
      if (tag !== "select") expect(textOf(root)).not.toContain("held back");
    }
  });

  it("prefers Markdown to plain text, as Jupyter does: R stores both for a table", () => {
    const { root, pre } = show([outputs(display({
      "text/plain": "  x\n1 5", "text/markdown": "\nA data.frame: 1 x 1\n\n| x |\n|---|\n| 5 |\n", "text/html": "<table><tr><td>5</td></tr></table>",
    }))]);
    expect(root.querySelector("table td")?.textContent).toBe("5");
    expect(pre).toEqual(["x"]);
  });

  it("shows a progress bar's last state, as a terminal does", () => {
    const stream = (text: string | string[]) => ({ output_type: "stream", name: "stderr", text });
    const { pre } = show([outputs(
      stream(["\r  0%|   | 0/3\r 33%|#  |", " 1/3\r100%|###| 3/3\n", "done\r\nnext\r\r\n"]),
      stream("Downloading\rDone"), // what is not overwritten stays
      stream("Downloading\r\u001b[KDone\nold line\u001b[2K\r\u001b[32mnew\u001b[0m\n"),
      stream("1/2 [=>.]\b\b\b\b\b\b\b\b\b2/2 [===]\n😀😀\rab\n100%\r"),
    )]);
    expect(pre).toEqual(["x", "100%|###| 3/3\ndone\nnext", "Doneloading", "Done\nnew", "2/2 [===]\nab\n100%"]);
  });

  it("shows both of two nested progress bars as they ended", () => {
    const stream = (text: string | string[]) => ({ output_type: "stream", name: "stderr", text });
    const up = "\u001b[A";
    const { pre } = show([outputs(
      stream(["\router 0/2", "\n\rinner 0/9", up, "\n\rinner 9/9", `${up}\router 1/2`, "\n\rinner 3/9", up, `\n\rinner 9/9${up}\router 2/2`]),
      stream(`a 1\nb 1\nc 1\u001b[2A\ra 2\u001b[1B\rb 2\u001b[9B\rc 2\n`), // no line below the last
      stream(`${up}\u001b[99999999999Atop\nlong line\n\n${up}${up}\u001b[2K\rshort`), // nor above the first
      stream(`long line\nx${up}!\u001b[Bend`), // past a line's end is its end
    )]);
    expect(pre).toEqual(["x", "outer 2/2\ninner 9/9", "a 2\nb 2\nc 2", "top\nshort", "l!ng line\nxend"]);
  });

  it("redraws a long line in linear time", () => {
    const redraws = 100_000;
    const text = "x".repeat(redraws) + "\ry".repeat(redraws) + "\u001b[K".repeat(redraws);
    const started = performance.now();
    const { markdown } = toReadable(notebook([outputs({ output_type: "stream", name: "stdout", text })]), "notebook", { fileName: "bar.ipynb" });
    expect(performance.now() - started).toBeLessThan(5_000); // rewriting the line per redraw is 10 billion steps
    expect(markdown).toContain("**stdout**\n\n```\ny\n```");
    // Nor is a line as wide as the widest one, or read again, each time the cursor comes by.
    const moves = `${"x".repeat(redraws)}\n${"-\n".repeat(redraws)}${"\u001b[999999Ay\u001b[999999Bz".repeat(redraws)}`;
    const moved = toReadable(notebook([outputs({ output_type: "stream", name: "stdout", text: moves })]), "notebook", { fileName: "bar.ipynb", maxLines: 1e6 });
    expect(performance.now() - started).toBeLessThan(10_000);
    expect(moved.markdown.length).toBeLessThan(6 * redraws);
  }, 30_000);

  describe("images pasted into Markdown cells", () => {
    const png = `data:image/png;base64,${PNG_B64}`;
    const cell = (source: string, attachments: object) => ({ cell_type: "markdown", source, attachments });
    const sources = (root: HTMLElement) => [...root.querySelectorAll("img")].map(node => node.getAttribute("src"));

    it("shows the attachments of the cell itself, however it names them", () => {
      const { root, view, warnings } = show([
        cell("![a](attachment:image.png) and [![b](<attachment:my shot (1).png> \"t\")](https://one.example)\n\n![c](attachment:my%20shot%20(1).png)\n\n"
          + 'text <img src="attachment:image.png" width="40"> more\n\n<p align="center"><img alt="d" src=\'attachment:image.png\'></p>\n\n'
          + "[x]\n\n[x]: https://two.example",
        { "image.png": { "image/png": [PNG_B64.slice(0, 40), "\n", PNG_B64.slice(40)] }, "my shot (1).png": { "image/png": PNG_B64 } }),
      ]);
      expect(sources(root)).toEqual([png, png, png, png, png]);
      expect(root.querySelector('img[title="t"]')?.closest("a")?.getAttribute("href")).toBe("https://one.example");
      expect(root.querySelector('img[width="40"]')).not.toBeNull();
      expect(root.querySelector('a[href="https://two.example"]')?.textContent).toBe("x");
      expect(warnings).toEqual([]);
      expect(view.markdown).not.toContain("not shown");
    });

    it("shows an attachment named through a reference, in every form, and says why one is not shown", () => {
      const { root, view, warnings } = show([
        cell("![one][Pic] and [![two][pic]](https://one.example) ![pic] ![pic][]\n\n![gone][none]\n\n[pic]: attachment:a.png 'its title'\n[pic]: attachment:none.png\n[none]: <attachment:no ne.png>",
          { "a.png": { "image/png": PNG_B64 } }),
        cell("![pic]", { "a.png": { "image/png": PNG_B64 } }), // the reference was the other cell's
      ]);
      expect(sources(root)).toEqual([png, png, png, png]);
      expect([...root.querySelectorAll("img")].map(node => `${node.alt}|${node.title}`)).toEqual(["one|its title", "two|its title", "pic|its title", "pic|its title"]);
      expect(root.querySelector("a img")?.closest("a")?.getAttribute("href")).toBe("https://one.example");
      expect(textOf(root)).toContain("[Image attachment (no ne.png) not shown: not in the file.]");
      expect(textOf(root)).toContain("![pic]");
      expect(view.markdown.split(png)).toHaveLength(5); // in no definition
      expect(warnings).toEqual([]);
      const large = PNG_B64.slice(0, 80) + "A".repeat(999_920);
      const many = toReadable(notebook([cell(`${"![x][a]\n".repeat(100)}\n[a]: attachment:a.png`, { "a.png": { "image/png": large } })]), "notebook", { fileName: "many.ipynb" });
      expect(many.markdown.split(large)).toHaveLength(3);
    });

    it("drops the title of a reference that the picture cannot take along, never the picture", () => {
      for (const [title, kept] of [["'over\ntwo lines'", ""], ['"over\n\ttwo | lines"', ""], ["'a | b'", ""], ["(one line)", "one line"], ['"a \\" b"', 'a " b'], ["\n'below'", ""], ["'a ` b'", ""]] as const) {
        const { root } = show([cell(`A \` tick ![x][i]\n\n| a | b |\n|---|---|\n| ![x][i] | c |\n\n[i]: attachment:a.png ${title}\n\nEnd`, { "a.png": { "image/png": PNG_B64 } })]);
        expect(sources(root), title).toEqual([png, png]);
        expect([...root.querySelectorAll("img")].map(node => node.title), title).toEqual([kept, kept]);
        expect(textOf(root), title).not.toContain("base64");
        expect([...root.querySelectorAll("td")].map(node => node.textContent), title).toEqual(["", "c"]);
      }
    });

    it("leaves code and links as written", () => {
      const { root, view } = show([cell(
        "`![a](attachment:image.png)` `<img src=\"attachment:image.png\">` \\![b](attachment:image.png)\n\n```\n![c](attachment:image.png)\n```\n\n    <img src='attachment:image.png'>",
        { "image.png": { "image/png": PNG_B64 } },
      )]);
      expect(sources(root)).toEqual([]);
      expect(view.markdown).not.toContain("base64");
      expect([...root.querySelectorAll("code")].map(node => node.textContent.trim())).toEqual([
        "![a](attachment:image.png)", '<img src="attachment:image.png">', "![c](attachment:image.png)", "<img src='attachment:image.png'>",
      ]);
    });

    it("says why an attachment is not shown, and embeds only what an output may", () => {
      const { root, view, warnings } = show([
        cell("![](attachment:big.png) ![](attachment:a.svg) ![](attachment:fake.png) ![](attachment:gone.png) ![](attachment:%3Cb%3E*)", {
          "big.png": { "image/png": "A".repeat(2_000_004) },
          "a.svg": { "image/svg+xml": "PHN2Zy8+" },
          "fake.png": { "image/png": "PHNjcmlwdD4=" },
        }),
        cell("![other cell](attachment:mine.png)", {}),
        cell("", { "mine.png": { "image/png": PNG_B64 } }),
      ]);
      expect(sources(root)).toEqual([]);
      expect(warnings).toEqual([]);
      const text = textOf(root);
      for (const line of ["(big.png) not shown: larger than 2 MB.", "(a.svg) not shown: not a PNG, JPEG, GIF or WebP image.", "(fake.png) not shown: invalid image data.",
        "(gone.png) not shown: not in the file.", "(%3Cb%3E*) not shown: not in the file.", "(mine.png) not shown: not in the file."]) expect(text).toContain(line);
      expect(view.markdown).toContain("3 attachments not shown");
    });

    it("reads an <img> tag as HTML does", () => {
      const { root, warnings } = show([cell([
        '<img alt="a>b" src="attachment:a.png">', '<img src="attachment:R&amp;D.png" title="x">', "<p><img alt=it's data-src=\"attachment:no.png\" SRC = attachment:a.png></p>",
        'in text <img title="src=\'attachment:no.png\'"\nsrc="attachment:a.png"> **more**', "<a title=\"<img src='attachment:a.png'>\">link</a>",
        "<!-- it's <b c=' --> <img src='attachment:a.png'>",
      ].join("\n\n"), { "a.png": { "image/png": PNG_B64 }, "R&D.png": { "image/png": PNG_B64 } })]);
      expect(sources(root)).toEqual([png, png, png, png, png]);
      expect(root.querySelector("img")!.alt).toBe("a>b");
      expect(root.querySelector("strong")?.textContent).toBe("more");
      expect(root.querySelector("a[title]")?.getAttribute("title")).toBe("<img src='attachment:a.png'>");
      expect(textOf(root)).not.toContain("not shown");
      expect(warnings).toEqual([]);
    });

    it("says why an <img> is not shown, and says it as formatted text inside a word too", () => {
      const { root, view, warnings } = show([
        cell('<img src="attachment:gone.png">\n\n<p align="center"><img alt="d" src=\'attachment:big_*<b>*_`.png\'></p>\n\nsee <img src=attachment:a&amp;b.svg> here\n\n'
          + "see![x](attachment:my_*gone*_`.png)here", { "big_*<b>*_`.png": { "image/png": "A".repeat(2_000_004) }, "a&b.svg": { "image/svg+xml": "PHN2Zy8+" } }),
        cell("<div><img src='attachment:a.png' alt='cut", { "a.png": { "image/png": PNG_B64 } }),
      ]);
      expect(sources(root)).toEqual([]);
      expect([...root.querySelectorAll("em")].map(node => node.textContent)).toEqual([
        "[Image attachment (gone.png) not shown: not in the file.]", "[Image attachment (big_*<b>*_`.png) not shown: larger than 2 MB.]",
        "[Image attachment (a&b.svg) not shown: not a PNG, JPEG, GIF or WebP image.]", "[Image attachment (my_*gone*_`.png) not shown: not in the file.]",
      ]);
      expect(root.querySelector('p[align="center"] > em')).not.toBeNull();
      expect(textOf(root)).toContain("see[Image");
      expect(textOf(root)).toContain(".]here");
      expect(root.querySelectorAll("b, code")).toHaveLength(0);
      expect(view.markdown).not.toContain("base64"); // an image in a cut tag would be text
      expect(warnings).toEqual([]);
    });

    it("shows words in angle brackets, and one cell's do not reach the next", () => {
      const { root } = show([cell("Run git push <remote> now, Array<T>.", {}), cell("Notes on <details>.\n\nrest", {}), cell("last", {})]);
      expect(textOf(root)).toContain("Run git push <remote> now, Array<T>.");
      expect(textOf(root)).toContain("Notes on <details>.");
      expect(root.querySelector("details")).toBeNull();
    });

    it("does not multiply one large image without end", () => {
      const large = PNG_B64.slice(0, 80) + "A".repeat(999_920);
      const { markdown } = toReadable(notebook([cell("![](attachment:a.png)\n".repeat(100), { "a.png": { "image/png": large } })]), "notebook", { fileName: "many.ipynb" });
      expect(markdown.split(large)).toHaveLength(3); // twice
      expect(markdown.match(/\(a&#46;png\) not shown: shown too often\./g)).toHaveLength(98);
    }, 30_000);
  });
});
