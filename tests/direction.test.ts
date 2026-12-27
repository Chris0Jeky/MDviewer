import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS, type Settings } from "../src/app/settings";
import { renderReaderDocument } from "../src/desktop/render";
import { markLatinRuns, paintRtlListMarkers } from "../src/export/rightToLeft";
import { buildPaginationSource } from "../src/render/buildSource";
import { applyDirection } from "../src/render/direction";
import { createMarkdown, renderMarkdown } from "../src/render/markdown";

function pages(markdown: string, settings: Partial<Settings> = {}): HTMLElement {
  const all = { ...DEFAULT_SETTINGS, showToc: false, ...settings };
  return buildPaginationSource(renderMarkdown(createMarkdown(null, all), markdown).html, all).firstElementChild as HTMLElement;
}
const reader = async (markdown: string): Promise<HTMLElement> => (await renderReaderDocument(markdown, DEFAULT_SETTINGS)).document;

/** Every `dir` in the document, as "tag direction: start of its text". */
function directions(root: HTMLElement): string[] {
  return [...root.querySelectorAll("[dir]")].map((element) =>
    `${element.localName} ${element.getAttribute("dir")}: ${element.textContent!.trim().split(/\s+/)[0]}`);
}

describe("right-to-left text", () => {
  it("runs each block the way its first letter does, the same in the reader and on the pages", async () => {
    const markdown = [
      "# دليل القراءة", "", "الكتاب على الطاولة، والمصباح مضاء.", "", "The book is on the table.", "",
      "(2024) הספר על השולחן!", "", "The word كتاب means book.", "", "1234, 56 %", "",
    ].join("\n");
    const expected = ["h1 rtl: دليل", "p rtl: الكتاب", "p rtl: (2024)"];
    expect(directions(pages(markdown))).toEqual(expected);
    expect(directions(await reader(markdown))).toEqual(expected);
  });

  it("writes the answer for an author's dir=auto, so the style rules can follow it", () => {
    expect(directions(pages('<div dir="auto">\n\nالكتاب `code`\n\n</div>\n\n<div dir="auto">\n\nA book\n\n</div>\n'))).toEqual(["div rtl: الكتاب", "div ltr: A"]);
  });

  it("does not let code or math decide for the sentence it stands in", () => {
    const doc = pages("`npm run dev` يبدأ الخادم.\n\n$x^2$ عدد موجب.\n\n```js\n// تعليق\n```\n");
    expect(directions(doc)).toEqual(["p rtl: npm", "p rtl: x2"]);
  });

  it("gives a list the direction of its first item, and marks only an item that differs", () => {
    const doc = pages("- التفاح\n- البرتقال\n- Pears\n  - Green\n  - أحمر\n");
    expect(directions(doc)).toEqual(["ul rtl: التفاح", "li ltr: Pears", "li rtl: أحمر"]);
    expect(directions(pages("1. Apples\n2. التفاح\n"))).toEqual(["li rtl: التفاح"]);
    expect(directions(pages("- [x] اشتر الخبز\n- [ ] اغسل الكوب\n"))).toEqual(["ul rtl: اشتر"]);
  });

  it("does the same for quotes, and lines a table up by its first text", () => {
    expect(directions(pages("> قال المعلم شيئا.\n>\n> Then he left.\n"))).toEqual(["blockquote rtl: قال", "p ltr: Then"]);
    expect(directions(pages("| المدينة | Code |\n|---|---|\n| روما | 39 |\n"))).toEqual(["table rtl: المدينة", "th ltr: Code"]);
    expect(directions(pages("| City | Name |\n|---|---|\n| Rome | روما |\n"))).toEqual(["td rtl: روما"]);
  });

  it("takes a callout's direction from its text, not from the English word the app adds", () => {
    expect(directions(pages("> [!NOTE]\n> الباب مفتوح.\n"))).toEqual(["div rtl: Note"]);
    expect(directions(pages(":::warning\nהדלת פתוחה.\n:::\n"))).toEqual(["div rtl: Warning"]);
    expect(directions(pages(":::tip نصيحة\nThe door is open.\n:::\n"))).toEqual(["p rtl: نصيحة"]);
  });

  it("carries a note's own direction to the page foot, whatever the paragraph runs", () => {
    const doc = pages("The book[^a] is old.\n\nالكتاب[^b] قديم[^c].\n\n[^a]: كتاب قديم.\n[^b]: An old book.\n[^c]: طبعة ثانية.\n");
    expect(directions(doc)).toEqual(["span rtl: كتاب", "p rtl: الكتاب[2]An", "span ltr: An", "span rtl: طبعة"]);
  });

  it("keeps the contents in one direction, so the page numbers stand on one side", async () => {
    const markdown = "# الدليل\n\n## المقدمة\n\n## Setup!\n\nنص.\n";
    const nav = pages(markdown, { showToc: true }).querySelector("nav")!;
    expect(nav.dir).toBe("rtl");
    expect(directions(nav)).toEqual(["span ltr: Setup!"]);
    const listed = (await reader(`[[toc]]\n\n${markdown}`)).querySelector("nav")!;
    expect(listed.dir).toBe("rtl");
    expect(directions(listed)).toEqual(["a ltr: Setup!"]);
  });

  it("leaves a direction the author typed alone, and everything inside it", () => {
    const doc = pages('<div dir="ltr">\n\nالكتاب هنا.\n\n</div>\n\n<div dir="rtl">\n\nMDviewer يعرض الملفات.\n\n</div>\n\nالقلم هنا. {dir=ltr}\n');
    expect(directions(doc)).toEqual(["div ltr: الكتاب", "div rtl: MDviewer", "p ltr: القلم"]);
  });

  it("scrolls a wide right-to-left table from its first column, and marks front matter values", async () => {
    const doc = await reader("---\ntitle: كتاب المطبخ\n---\n\n| المدينة | البلد |\n|---|---|\n| روما | إيطاليا |\n");
    expect(doc.querySelector<HTMLElement>(".reader-table")!.dir).toBe("rtl");
    expect(directions(doc.querySelector(".reader-properties")!)).toEqual(["dd rtl: كتاب"]);
  });

  it("changes nothing in a document without such text", async () => {
    const files = ["docs/design", "tests/fixtures"].flatMap((folder) =>
      readdirSync(folder).filter((name) => name.endsWith(".md") && name !== "right-to-left.md").map((name) => join(folder, name)));
    expect(files.length).toBeGreaterThan(30);
    const all = { ...DEFAULT_SETTINGS, showToc: true };
    for (const file of files) {
      const { html } = renderMarkdown(createMarkdown(null, all), readFileSync(file, "utf8"));
      const doc = buildPaginationSource(html, all).firstElementChild!;
      expect(directions(doc as HTMLElement), file).toEqual([]);
    }
    expect((await reader(readFileSync("tests/fixtures/sample.md", "utf8"))).outerHTML).not.toMatch(/\sdir=/);
  }, 30_000);

  it("looks at each element a fixed number of times, however deep it is", () => {
    const root = document.createElement("div");
    let at: HTMLElement = root;
    for (let depth = 0; depth < 1000; depth++) at = at.appendChild(document.createElement("div"));
    for (let text = 0; text < 1000; text++) at.append(Object.assign(document.createElement("p"), { textContent: `سطر ${text}` }));
    const matches = vi.spyOn(Element.prototype, "matches");
    applyDirection(root);
    expect(matches.mock.calls.length).toBeLessThan(2000 * 10);
    matches.mockRestore();
    expect(directions(root)).toEqual(["div rtl: سطر"]);
  });
});

describe("list markers in Download PDF", () => {
  it("draws the marker of a right-to-left item itself, and no other", () => {
    document.body.innerHTML = `<div id="sheet">
      <ul style="list-style-type:disc"><li>Pears</li></ul>
      <ol dir="rtl" style="direction:rtl;list-style-type:decimal"><li data-item-num="4">التفاح</li><li value="9" data-item-num="5">البرتقال</li></ol>
      <ul dir="rtl" style="direction:rtl;list-style-type:disc"><li>الخبز</li><li style="list-style-type:none">بلا علامة</li></ul></div>`;
    const sheet = document.getElementById("sheet")!;
    paintRtlListMarkers(sheet);
    expect([...sheet.querySelectorAll("[data-raster-list-marker]")].map((marker) => marker.textContent)).toEqual(["4. ", "9. ", "• "]);
    expect([...sheet.querySelectorAll("li")].map((item) => item.style.listStyleType)).toEqual(["", "none", "none", "none", "none"]);
    document.body.replaceChildren();
  });
});

describe("numbers of a right-to-left list in Download PDF", () => {
  it.each([
    ['<ol reversed start="3"><li data-item-num="3">أ</li><li data-item-num="4">ب</li><li data-item-num="5">ج</li></ol>', ["3. ", "2. ", "1. "]],
    ['<ol start="1"><li data-item-num="1">أ</li><li value="9" data-item-num="2">ب</li><li data-item-num="3">ج</li></ol>', ["1. ", "9. ", "10. "]],
    ['<ol start="0"><li data-item-num="0">أ</li><li data-item-num="1">ب</li></ol>', ["0. ", "1. "]],
  ])("counts as the browser does: %s", (list, expected) => {
    document.body.innerHTML = `<div id="sheet" style="direction:rtl">${list.replace("<ol", '<ol style="list-style-type:decimal"')}</div>`;
    const sheet = document.getElementById("sheet")!;
    paintRtlListMarkers(sheet);
    expect([...sheet.querySelectorAll("[data-raster-list-marker]")].map((marker) => marker.textContent)).toEqual(expected);
    document.body.replaceChildren();
  });
});

describe("Latin words in a right-to-left sentence, for Download PDF", () => {
  const runs = (text: string, direction = "rtl"): string[] => {
    const sheet = document.createElement("div");
    sheet.innerHTML = `<p style="direction:${direction}"></p>`;
    sheet.firstElementChild!.textContent = text;
    document.body.replaceChildren(sheet);
    markLatinRuns(sheet);
    expect(sheet.textContent).toBe(text);
    return Array.from(sheet.querySelectorAll("span"), (span) => span.textContent!);
  };

  it("marks a run whose brackets the browser reads from left to right", () => {
    expect(runs("يعمل على Windows (x64) فقط")).toEqual(["Windows (x64)"]);
    expect(runs("انظر foo(bar[0]) ثم baz<T> هنا.")).toEqual(["foo(bar[0])", "baz<T"]);
    expect(runs("يدعم (Chrome (x64)) و foo() و a(1)")).toEqual(["Chrome (x64)", "a(1)"]);
    expect(runs("يعمل (Windows) 11 (x64) فقط")).toEqual(["11 (x64)"]);
  });

  it("keeps the text of a flex row, such as a callout's title, one item", () => {
    const sheet = document.createElement("div");
    sheet.innerHTML = '<div style="display:flex;direction:rtl"><svg></svg>تنبيه Windows (x64) هام</div>';
    document.body.append(sheet);
    markLatinRuns(sheet);
    expect(sheet.firstElementChild!.childNodes).toHaveLength(2);
    expect(sheet.querySelector("span span")!.textContent).toBe("Windows (x64)");
    sheet.remove();
  });

  it("leaves the brackets of the sentence itself, and text without brackets", () => {
    expect(runs("النظام (Windows) جديد")).toEqual([]);
    expect(runs("النظام (على Windows) جديد")).toEqual([]);
    expect(runs("يدعم (HTML) (CSS)، [Windows] (x64)، (HTML)/(CSS) الآن")).toEqual([]);
    expect(runs("على Windows و Linux")).toEqual([]);
    expect(runs("On Windows (x64)", "ltr")).toEqual([]);
  });
});
