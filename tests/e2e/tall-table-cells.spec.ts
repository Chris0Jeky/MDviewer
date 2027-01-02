import { expect, test, type Page } from "@playwright/test";
import { loadMarkdownIntoApp, waitForPagination } from "../helpers/pagedDom";

/**
 * A table cell can hold more than a page: a long listing in a layout table, a whole section in one cell.
 * Rows and cells were always kept whole, so nothing could break such a row. The rest of it stood in a hidden
 * overflow column and the document was shown as complete, or the document was refused. A table with
 * `align="left"` that needed a third page was refused too, or lost its rows, whatever they held.
 */

const code = (name: string, lines: number): string =>
  `\n\n\`\`\`text\n${Array.from({ length: lines }, (_, i) => `${name}${i + 1}x of the listing`).join("\n")}\n\`\`\`\n\n`;
const prose = (name: string, count: number): string =>
  Array.from({ length: count }, (_, i) => `${name}${i + 1}x starts here. ${"Words that fill the cell. ".repeat(7)}`).join("\n\n");
const rows = (count: number): string =>
  Array.from({ length: count }, (_, i) => `<tr><td>R${i + 1}x</td><td>value</td></tr>`).join("");
const table = (attributes: string, body: string): string =>
  `# Title\n\nIntro.\n\n<table ${attributes}>${body}</table>\n\n${prose("After", 2)}\n`;

const CASES: Array<[name: string, markdown: string]> = [
  ["a long listing in a cell", table("", `<tr><td>${code("L", 120)}</td></tr>`)],
  ["a long listing in a floated, fixed-width table", table('align="left" width="300"', `<tr><td>${code("L", 120)}</td></tr>`)],
  ["many rows in a floated table", table('align="left" width="300"', rows(80))],
  ["a long listing in a floated table that needs five pages", table('align="left"', `<tr><td>${code("L", 200)}</td></tr>`)],
  ["a floated table in a section", `# Title\n\n<details><summary>More</summary>\n\n<table align="left">${rows(80)}</table>\n\n</details>\n\n${prose("After", 2)}\n`],
  ["a long listing beside a cell that spans two rows",
    table('style="width: auto"', `<tr><td rowspan="2">A1x</td><td>B1x</td></tr><tr><td>C1x</td><td>${code("L", 100)}</td></tr>`)],
  ["a long address in a table in a cell",
    table("", `<tr><td>N1x</td><td><table><tr><td>I1x</td><td>pending</td><td>https://example.com/${"0f9e8d7c6b5a493827/".repeat(6)} ${prose("L", 45)}</td></tr></table></td></tr>`)],
  ["a row that is only just shorter than a page in seven columns",
    `# Title\n\n| Name | Role | Department | Location | Manager | Reference | Comment |\n|---|---|---|---|---|---|---|\n` +
      `${Array.from({ length: 16 }, (_, i) => `| Margaret | Engineer | Operations | London | Elizabeth | REF-${i} | ${
        i === 15 ? Array.from({ length: 330 }, (_, j) => `L${j + 1}x reader`).join(" ") : "short comment"} |`).join("\n")}\n\n${prose("After", 2)}\n`],
  ["a floated table in a list", `# Title\n\n- item\n\n  <table align="right">${rows(80)}</table>\n\n${prose("After", 2)}\n`],
  ["a long table in a cell", table("", `<tr><td><table>${rows(80)}</table></td></tr>`)],
  [
    "two long listings side by side",
    table("", `<thead><tr><th>Before</th><th>After</th></tr></thead><tbody><tr><td>${code("A", 120)}</td><td>${code("B", 70)}</td></tr></tbody>`),
  ],
  // Its first page is full to a line that breaks elsewhere when the first cell is a quarter pixel narrower.
  ["long text beside a nested table", `# Title\n\nIntro.\n\n<table><tr><td>N1x ${Array.from({ length: 700 }, (_, i) =>
    `K${i + 1}x ${["", "the", "reader", "opens", "documentation", "about", "environment", "configuration", "and"].at((i + 2) % 9)}`,
  ).join(" ")}</td><td><table><tr><td>I1x</td><td>${"0123456789abcdef".repeat(16)}</td></tr></table></td></tr></table>\n`],
  ["a long caption over a long cell", table("", `<caption>${Array.from({ length: 30 }, (_, i) => `C${i + 1}x caption`).join(" ")}</caption><tr><td>N1x</td><td>${prose("L", 50)}</td></tr>`)],
  ["cells that say they span one row", table("", `<tr><td rowspan="1">N1x</td><td><table><tr><td rowspan="2">I1x</td><td>I2x</td></tr><tr><td>I3x</td></tr></table>${prose("L", 50)}</td></tr>`)],
  ["long text beside long text", table("", `<tr><td>${prose("A", 20)}</td><td>${prose("B", 30)}</td></tr>${rows(3)}`)],
];

/** How often each numbered word of the source is drawn inside a page's content box. */
async function drawn(page: Page): Promise<Record<string, number>> {
  return page.evaluate(() => {
    const seen: Record<string, number> = {};
    const range = document.createRange();
    for (const content of document.querySelectorAll("#paged-output .pagedjs_page_content")) {
      const box = content.getBoundingClientRect();
      const walker = document.createTreeWalker(content, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        for (const word of node.textContent!.matchAll(/\b[A-Z][a-z]*\d+x\b/g)) {
          range.setStart(node, word.index);
          range.setEnd(node, word.index + word[0].length);
          const rect = range.getBoundingClientRect();
          const inside = rect.height > 0 && rect.left >= box.left - 2 && rect.right <= box.right + 2 &&
            rect.top >= box.top - 2 && rect.bottom <= box.bottom + 2;
          if (inside) seen[word[0]] = (seen[word[0]] ?? 0) + 1;
        }
      }
    }
    return seen;
  });
}

for (const [name, markdown] of CASES) {
  test(`every line is on a page: ${name}`, async ({ page, browserName }) => {
    test.skip(browserName === "firefox" && markdown.includes('<td rowspan="2">A1x'), "Firefox splits no row beside a merged cell: such a document is still refused");
    await page.goto("/");
    await loadMarkdownIntoApp(page, markdown, "tall-cell.md");
    expect(await waitForPagination(page)).toBeGreaterThan(2);
    const once = Object.fromEntries(Array.from(markdown.matchAll(/\b[A-Z][a-z]*\d+x\b/g), ([word]) => [word, 1]));
    expect(await drawn(page)).toEqual(once);
  });
}

for (const [where, row, cell] of [["rows", 'height="30"', ""], ["cells", "", 'style="height: 30px; max-width: 90px; border: 1px solid #333"']]) {
  test(`text does not run over what comes after it where ${where} have a height`, async ({ page }) => {
    await page.goto("/");
    const body = [prose("A", 1), prose("L", 50), prose("B", 1)].map((text, i) => `<tr ${row}><td ${cell}>N${i + 1}x</td><td ${cell}>${text}</td></tr>`).join("");
    await loadMarkdownIntoApp(page, table("", body), "heights.md");
    expect(await waitForPagination(page)).toBeGreaterThan(2);
    const runsOver = await page.evaluate(() => Array.from(document.querySelectorAll("#paged-output .pagedjs_page_content")).flatMap((content) => {
      // The paragraphs on a page, each below the one before it.
      const boxes = Array.from(content.querySelectorAll("td:last-child p, table ~ p"), (p) => ({ text: p.textContent!.slice(0, 12), box: p.getBoundingClientRect() }));
      return boxes.filter((one, i) => i > 0 && one.box.top < boxes[i - 1]!.box.bottom - 1).map((one) => one.text);
    }));
    expect(runsOver).toEqual([]);
    const text = (await page.locator("#paged-output").textContent())!;
    expect(text).toContain("B1x");
  });
}

test("the columns keep their widths on every page a tall row runs over", async ({ page }) => {
  await page.goto("/");
  await loadMarkdownIntoApp(page, CASES.find(([name]) => name.startsWith("two long"))![1], "tall-cell.md");
  await waitForPagination(page);
  const widths = await page.evaluate(() =>
    Array.from(document.querySelectorAll("#paged-output .pagedjs_page tbody > tr"), (row) =>
      Array.from(row.children, (cell) => Math.round(cell.getBoundingClientRect().width))),
  );
  expect(widths.length).toBeGreaterThan(2);
  for (const row of widths) expect(row).toEqual(widths[0]);
});

test("a long comment in one row leaves the other columns room for their words", async ({ page }) => {
  const comment = Array.from({ length: 420 }, (_, i) => `C${i + 1}x and`).join(" ");
  const line = (name: string, text: string): string => `${name},open,${text}`;
  const csv = ["customer,status,comment", ...Array(12).fill(line("Margaret", "short comment")), line("Christopher", `"${comment}"`),
    ...Array(30).fill(line("Elizabeth", "short comment"))].join("\n");
  await page.goto("/");
  await loadMarkdownIntoApp(page, csv, "comments.csv");
  await waitForPagination(page);
  const seen = await drawn(page);
  expect(Object.keys(seen)).toHaveLength(420);
  const names = await page.evaluate(() =>
    Array.from(document.querySelectorAll("#paged-output .pagedjs_page tbody td:first-child")).filter((cell) => cell.textContent).map((cell) => {
      const range = document.createRange();
      range.selectNodeContents(cell);
      return new Set(Array.from(range.getClientRects(), (rect) => Math.round(rect.top))).size;
    }),
  );
  expect(Math.max(...names), "lines a one-word name takes").toBe(1);
});

test("code names and pictures beside a long cell keep a readable size", async ({ page }) => {
  const picture = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  const markdown = `# Title\n\n| Key | Picture | Description |\n|---|---|---|\n${Array.from({ length: 8 }, (_, i) =>
    `| \`max_connections\` | ${i === 7 ? "-" : `![bar](${picture}){width=240}`} | ${Array.from({ length: i === 7 ? 260 : 14 }, (_, j) => `D${i}n${j} reader`).join(" ")} |`,
  ).join("\n")}\n`;
  await page.goto("/");
  await loadMarkdownIntoApp(page, markdown, "options.md");
  await waitForPagination(page);
  const { lines, pictures } = await page.evaluate(() => ({
    lines: Array.from(document.querySelectorAll("#paged-output .pagedjs_page td code"), (code) => code.getClientRects().length),
    pictures: Array.from(document.querySelectorAll<HTMLElement>("#paged-output .pagedjs_page td img"), (img) => img.offsetWidth),
  }));
  expect(Math.max(...lines), "lines a name takes").toBe(1);
  expect(pictures).toHaveLength(7);
  expect(Math.min(...pictures), "the narrowest picture").toBeGreaterThan(150);
});

test("Chinese names and a picture sized in percent keep a readable size beside a long cell", async ({ page }) => {
  const picture = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAZAAAABkAQAAAACAsFvaAAAAG0lEQVR42u3BAQ0AAADCoPdPbQ8HFAAAAADwYBPsAAEwqsp8AAAAAElFTkSuQmCC"; // 400 by 100
  const row = (words: number): string => Array.from({ length: words }, (_, i) => `N${i} reader`).join(" ");
  const markdown = `# Title\n\n| 名称 | Picture | Notes |\n|---|---|---|\n${"| 用户认证模块 | - | short |\n".repeat(4)}` +
    `| 用户认证模块 | <img src="${picture}" width="100%"> | ${row(400)} |\n`;
  await page.goto("/");
  await loadMarkdownIntoApp(page, markdown, "names.md");
  await waitForPagination(page);
  const seen = await page.evaluate(() => ({
    lines: Array.from(document.querySelectorAll("#paged-output .pagedjs_page tbody td:first-child")).filter((cell) => cell.textContent).map((cell) => {
      const range = document.createRange();
      range.selectNodeContents(cell);
      return new Set(Array.from(range.getClientRects(), (rect) => Math.round(rect.top))).size;
    }),
    pictures: Array.from(document.querySelectorAll<HTMLElement>("#paged-output .pagedjs_page td img"), (img) => img.offsetWidth),
  }));
  expect(Math.max(...seen.lines), "lines a name takes").toBe(1);
  expect(seen.pictures).toHaveLength(1);
  expect(seen.pictures[0], "the picture's width").toBeGreaterThan(120);
});

test("what cannot wrap keeps its room beside a long comment and long codes", async ({ page }) => {
  const contents = {
    "a displayed equation": "$$x_{k+1} = x_k - \\alpha\\nabla f(x_k) + \\beta (x_k-x_{k-1})$$",
    "an inline fraction": "$\\frac{x_{k+1} - x_k - \\alpha\\nabla f(x_k) + \\beta (x_k-x_{k-1})}{a+b+c}$",
    "text without line breaks": '<span style="white-space: nowrap">12 January 2026 to 24 December 2026</span>',
  };
  await page.goto("/");
  for (const [name, content] of Object.entries(contents)) {
    const markdown = `# Title\n\n| Method | Rule | Discussion | Commit |\n|---|---|---|---|\n${Array.from({ length: 14 }, (_, i) =>
      `| Descent | ${content} | ${Array.from({ length: i === 2 ? 130 : 12 }, (_, j) => `D${i}n${j} reader`).join(" ")} | ${"0f9e8d7c6b".repeat(4)} |`,
    ).join("\n")}\n\nThe end of ${name}.\n`;
    await loadMarkdownIntoApp(page, markdown, "rules.md");
    await page.waitForFunction(
      (end) => !document.querySelector(".is-paginating") && document.querySelector("#paged-output")?.textContent?.includes(end),
      `The end of ${name}.`,
    );
    const past = await page.evaluate(() =>
      Array.from(document.querySelectorAll("#paged-output .pagedjs_page td:nth-child(2)")).filter((cell) => {
        const box = cell.getBoundingClientRect();
        return Array.from(cell.querySelectorAll(".katex-html span, [style*=nowrap]")).some((el) => el.getBoundingClientRect().right > box.right + 1);
      }).length,
    );
    expect(past, `cells that ${name} runs out of`).toBe(0);
  }
});

test("a floated table longer than a page keeps its side, and the text beside it", async ({ page }) => {
  await page.goto("/");
  await loadMarkdownIntoApp(page, table('align="right" style="width: 200px"', rows(45)).replace(/After2x/, `After2x ${"More words beside. ".repeat(300)}`), "long-float.md");
  await waitForPagination(page);
  const second = await page.evaluate(() => {
    const content = document.querySelectorAll("#paged-output .pagedjs_page_content")[1]!;
    const box = content.getBoundingClientRect();
    const float = content.querySelector("table")!.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(content.querySelector("p")!);
    const line = range.getClientRects()[0]!;
    return { gapRight: box.right - float.right, line: [line.right <= float.left, line.top < float.bottom] };
  });
  expect(second.gapRight).toBeLessThan(2);
  expect(second.line, "text beside the table").toEqual([true, true]);
});

test("a short floated table keeps its place beside the text", async ({ page }) => {
  await page.goto("/");
  await loadMarkdownIntoApp(page, table('align="left" style="width: 200px"', rows(3)), "short-float.md");
  await waitForPagination(page);
  const [box, text] = await page.evaluate(() =>
    ["table", "table ~ p"].map((selector) => {
      const element = document.querySelector(`#paged-output ${selector}`)!;
      const range = document.createRange();
      range.selectNodeContents(element);
      const rect = element.matches("table") ? element.getBoundingClientRect() : range.getClientRects()[0]!;
      return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom };
    }),
  );
  expect(text!.left).toBeGreaterThan(box!.right - 0.1);
  expect(text!.top).toBeLessThan(box!.bottom);
});
