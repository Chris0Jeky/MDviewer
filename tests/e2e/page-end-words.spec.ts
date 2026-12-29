import { expect, test, type Page } from "@playwright/test";
import { loadMarkdownIntoApp } from "../helpers/pagedDom";

/**
 * A word broken at the end of a page gets a hyphen from Paged.js. On a full line that hyphen did not fit, and
 * up to three lines of the page moved into a hidden column: they were missing in the preview and in the PDF.
 * Whether it happens depends on where the page ends in the text, so many documents are laid out here.
 */

const WORDS = (
  "international organization documentation environment configuration understanding representative implementation " +
  "administrator consideration unnecessary interruption recommendation application information performance individual " +
  "additional particularly characteristic development responsibility the of and a to is which before every when"
).split(" ");

/** Prose that is the same on every run: a small linear congruential generator picks the words. */
function prose(seed: number, words: number, wrap: (paragraph: string, index: number) => string): string {
  let state = seed;
  const next = (below: number): number => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return Math.floor((state / 2147483648) * below);
  };
  const paragraphs: string[] = [];
  for (let left = words; left > 0; ) {
    const length = Math.min(left, 60 + next(240));
    paragraphs.push(wrap(Array.from({ length }, () => WORDS[next(WORDS.length)]).join(" "), paragraphs.length));
    left -= length;
  }
  return `# Text ${seed}\n\n${paragraphs.join("\n\n")}\n`;
}

/** The pages' text, and every piece of it that is drawn outside its page. */
async function readPages(page: Page): Promise<{ text: string; outside: string[] }> {
  return page.evaluate(() => {
    let text = "";
    const outside: string[] = [];
    const range = document.createRange();
    document.querySelectorAll("#paged-output .pagedjs_page_content").forEach((content, index) => {
      const box = content.getBoundingClientRect();
      const walker = document.createTreeWalker(content, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        text += node.textContent;
        range.selectNodeContents(node);
        const past = Array.from(range.getClientRects()).filter(
          (rect) => rect.width > 0 && (rect.left >= box.right + 2 || rect.bottom > box.bottom + 2),
        );
        if (past.length) outside.push(`page ${index + 1}: ${past.length} pieces of "${node.textContent!.trim().slice(-30)}"`);
      }
    });
    return { text: text.replace(/[\s\u2011]+/g, ""), outside };
  });
}

const FORMS: Array<[name: string, wrap: (paragraph: string, index: number) => string]> = [
  ["paragraphs", (paragraph) => paragraph],
  ["lists", (paragraph) => `- ${paragraph}`],
  ["emphasis, links and quotes", (paragraph, index) =>
    `${index % 3 === 2 ? "> " : ""}*${paragraph.slice(0, paragraph.length / 2).trim()}* [${paragraph.slice(paragraph.length / 2).trim()}](https://example.com/)`],
];

test("no line is lost where a page ends inside a string without hyphenation", async ({ page }) => {
  test.setTimeout(60_000);
  await page.goto("/");
  let cut = 0;
  for (let before = 10; before < 20; before++) {
    // A key of 16 lines that crosses the page's end at another place each time.
    const key = Array.from({ length: 1200 }, (_, i) => "0123456789abcdef"[(i * i + 7 * i + before) % 16]).join("");
    const markdown = `# Text ${before}\n\n${Array.from({ length: before }, (_, i) => `Paragraph ${i}. ${"some words here ".repeat(9)}`).join("\n\n")}\n\nKey ${key} end.\n\nAfter.\n`;
    await loadMarkdownIntoApp(page, markdown, `key-${before}.md`);
    await page.waitForFunction(
      (title) => !document.querySelector(".is-paginating") &&
        document.querySelector("#paged-output .pagedjs_page h1")?.textContent?.includes(title),
      `Text ${before}`,
    );
    const { text, outside } = await readPages(page);
    expect(outside, `document ${before}`).toEqual([]);
    expect(text, `document ${before}`).toContain(`Key${key}end.`);
    cut += await page.locator("#paged-output .pagedjs_page_content .pagedjs_hyphen").count();
  }
  expect(cut, "pages that end inside the key").toBeGreaterThan(3);
});

for (const [name, wrap] of FORMS) {
  test(`no line is lost where a word is broken at a page's end: ${name}`, async ({ page }) => {
    test.setTimeout(90_000);
    await page.goto("/");
    let broken = 0;
    for (let seed = 1; seed <= 12; seed++) {
      const markdown = prose(seed, 1500, wrap);
      await loadMarkdownIntoApp(page, markdown, `text-${seed}.md`);
      await page.waitForFunction(
        (title) => !document.querySelector(".is-paginating") &&
          document.querySelector("#paged-output .pagedjs_page h1")?.textContent?.includes(title),
        `Text ${seed}`,
      );
      const { text, outside } = await readPages(page);
      expect(outside, `document ${seed}`).toEqual([]);
      const words = markdown.replace(/^# .*$/m, "").replace(/\]\([^)]*\)|[[*>]|^- /gm, "").replace(/\s+/g, "");
      expect(text, `document ${seed}`).toContain(words);
      broken += await page.locator("#paged-output .pagedjs_page_content .pagedjs_hyphen").count();
    }
    expect(broken, "pages that end inside a word").toBeGreaterThan(5);
  });
}
