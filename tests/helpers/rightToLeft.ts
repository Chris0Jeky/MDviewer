import { readFileSync } from "node:fs";
import type { Page } from "@playwright/test";

export const RTL_MARKDOWN = readFileSync(new URL("../fixtures/right-to-left.md", import.meta.url), "utf8");

/** What `tests/fixtures/right-to-left.md` has to look like, read from the laid-out text under `root`. */
export async function readRightToLeft(page: Page, root: string) {
  return page.evaluate((selector) => {
    const all = Array.from(document.querySelectorAll<HTMLElement>(selector));
    const find = (query: string, text: string): HTMLElement => {
      const found = all.flatMap((host) => Array.from(host.querySelectorAll<HTMLElement>(query))).find((el) => el.textContent!.includes(text));
      if (!found) throw new Error(`No ${query} with "${text}"`);
      return found;
    };
    /** The box of the characters `text` as painted. */
    const at = (host: HTMLElement, text: string): DOMRect => {
      const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const start = node.nodeValue!.indexOf(text);
        if (start < 0) continue;
        const range = document.createRange();
        range.setStart(node, start);
        range.setEnd(node, start + text.length);
        return range.getBoundingClientRect();
      }
      throw new Error(`No text "${text}"`);
    };
    const first = (query: string): HTMLElement => find(query, "");
    const sentence = find("p", "والطريق");
    const english = find("p", "The bus");
    const quote = find("blockquote", "المطر");
    const callout = first(".callout");
    const table = first("table");
    const command = find("p", "ثم انتظر");
    const task = find("li.task-list-item", "الحقيبة");
    const box = task.querySelector<HTMLElement>("input, .am-mark")!.getBoundingClientRect();
    const list = find("ul", "الماء");
    const style = getComputedStyle;
    return {
      directions: [first("h1"), sentence, english, list, quote, callout, table, command, first("pre"), find("p", "האוטובוס")].map((el) => style(el).direction),
      /** The sentence ends at its left, and starts at the right edge of its block. */
      stopOnLeft: at(sentence, ".").right <= at(sentence, "الرحلة").left,
      hugsRight: Math.abs(at(sentence, "الرحلة").right - sentence.getBoundingClientRect().right) < 3,
      englishStopOnRight: at(english, ".").left >= at(english, "The").right,
      taskBoxOnRight: box.left >= at(task, "جهز").right,
      quoteBars: [style(quote).borderLeftWidth, style(quote).borderRightWidth],
      calloutBars: [style(callout).borderLeftWidth, style(callout).borderRightWidth],
      calloutTitleOnRight: callout.getBoundingClientRect().right - at(callout, "Note").right < 80,
      firstColumnOnRight: at(table, "المدينة").left > at(table, "الوقت").right,
      codeReadsLeftToRight: at(command, "npm").right <= at(command, "dev").left && at(first("pre"), "npm").right <= at(first("pre"), "dev").left,
    };
  }, root);
}

export const RIGHT_TO_LEFT = {
  directions: ["rtl", "rtl", "ltr", "rtl", "rtl", "rtl", "rtl", "rtl", "ltr", "rtl"],
  stopOnLeft: true,
  hugsRight: true,
  englishStopOnRight: true,
  taskBoxOnRight: true,
  quoteBars: ["0px", "4px"],
  calloutBars: ["1px", "4px"],
  calloutTitleOnRight: true,
  firstColumnOnRight: true,
  codeReadsLeftToRight: true,
};
