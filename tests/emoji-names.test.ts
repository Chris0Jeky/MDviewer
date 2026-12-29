import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS } from "../src/app/settings";
import { nameEmoji, nameEmojiInHtml } from "../src/render/emojiNames";
import { createMarkdown, renderMarkdown } from "../src/render/markdown";
import { retargetSectionLinks } from "../src/render/buildSource";
import { renderReaderDocument } from "../src/desktop/render";

const page = (text: string): HTMLElement => {
  const root = document.createElement("div");
  root.innerHTML = renderMarkdown(createMarkdown(null, DEFAULT_SETTINGS), text).html;
  return root;
};
const words = (text: string): string => page(text).textContent!.trim();

describe("names of emoji", () => {
  it.each([
    [":rocket: Fast", "🚀 Fast"],
    ["Done :white_check_mark:, liked :+1: :-1:", "Done ✅, liked 👍 👎"],
    [":tada::tada:", "🎉🎉"],
    ["**:warning:** (:bug:) 你好:smile:你好", "⚠️ (🐛) 你好😄你好"],
    ["[:book: Docs](a.md)", "📖 Docs"],
    ["| :gb: | b |\n|:--|--:|\n| :x: | c |", "🇬🇧\nb\n\n\n\n\n❌\nc"],
    ["<h1 align=\"center\">:rocket: Name</h1>", "🚀 Name"],
    [":warning:Note, :sparkles:New, [NEW]:tada: it", "⚠️Note, ✨New, [NEW]🎉 it"],
    ["<table><tr><td><code>:x: --fast</code></td><td>:white_check_mark:</td></tr><tr><td>Slow</td><td>:x:</td></tr></table>", ":x: --fast✅Slow❌"],
    ["<div>\n<!-- :x: --><p title=\"a > :x:\">:rocket: X <kbd>F</kbd> :bug:</p>\n</div>", "🚀 X F 🐛"],
    ["::: tip :bulb: Hint\nBody\n:::", "💡 Hint\nBody"],
  ])("shows %j", (text, shown) => expect(words(text)).toBe(shown));

  it.each([
    "at 10:100:30", "::warning::x", "std::x::y", "core:window:open", "[::1]:100: x", "a:x:B", ":nobody_knows_this:", "a:b:c", ": rocket :", ":Rocket:", "key:value:", ":octocat:",
  ])("leaves %j as typed", (text) => expect(words(text)).toBe(text));

  it("leaves code, addresses and what is escaped alone", () => {
    expect(words("`:rocket:` <code>:rocket:</code> <kbd>:x:</kbd> :x:")).toBe(":rocket: :rocket: :x: ❌");
    expect(words("Text <code><kbd>x</kbd> :rocket:</code> :x:")).toBe("Text x :rocket: ❌");
    expect(words("```\n:rocket:\n```")).toBe(":rocket:");
    expect(words("<pre>:rocket:</pre>")).toBe(":rocket:");
    expect(words("\\:rocket:")).toBe(":rocket:");
    expect(page("https://example.com/:x:/a").querySelector("a")!.textContent).toBe("https://example.com/:x:/a");
    expect(page('<img alt="a" title=":x:" src="b.png">').querySelector("img")!.title).toBe(":x:");
  });

  it("knows every name once, each with an emoji and nothing else", () => {
    for (const name of ["100", "1234", "e-mail", "fu", "man_technologist", "england", "grinning"]) expect(nameEmoji(`:${name}:`), name).toMatch(/^\P{ASCII}|^[\d#*]/u);
    expect(nameEmoji(":grinning:")).toBe("😀");
  });

  it("words in an image's description too, and in a contents list", () => {
    expect(page("![:bug: here](a.png)").querySelector("img")!.alt).toBe("🐛 here");
    expect(page("[[toc]]\n\n## :gear: Setup").querySelector("nav a, .toc a, ul a")!.textContent).toContain("⚙️ Setup");
  });

  it("keeps links written for GitHub to a heading with one", () => {
    const root = page("[go](#rocket-start) [too](#sec--start)\n\n## :rocket: Start");
    retargetSectionLinks(root);
    const id = root.querySelector("h2")!.id;
    expect([...root.querySelectorAll("p a")].map(link => link.getAttribute("href"))).toEqual([`#${id}`, `#${id}`]);
  });

  it("and to one in raw HTML", () => {
    const root = page('[go](#rocket-start--go) [too](#bug-two)\n\n<h2 align="center">:rocket: Start &amp; <b>go</b></h2>\n\n<h3>:bug: Two</h3><h3>Three</h3>');
    retargetSectionLinks(root);
    const [start, two, three] = [...root.querySelectorAll("h2, h3")];
    const reached = [...root.querySelectorAll("p a")].map(link => root.querySelector(`[id="${link.getAttribute("href")!.slice(1)}"]`)?.closest("h2, h3"));
    expect(reached).toEqual([start, two]);
    expect(start!.textContent).toBe("🚀 Start & go");
    expect(start!.getAttribute("align")).toBe("center");
    expect(three!.hasAttribute("data-github-slug")).toBe(false);
  });

  it("shows a data file as written, and keeps a task's controls", async () => {
    const data = await renderReaderDocument("a :x: b", DEFAULT_SETTINGS, "a.csv", undefined, { data: true });
    expect(data.document.textContent).toContain(":x:");
    const task = async (name: string) => (await renderReaderDocument(`- [ ] ${name} Ship\n  owner:: Bob`, DEFAULT_SETTINGS)).document;
    expect((await task(":rocket:")).textContent).toBe((await task("🚀")).textContent);
    expect((await task(":rocket:")).innerHTML).toBe((await task("🚀")).innerHTML);
  });

  it("takes time in step with the length", () => {
    for (const piece of [":a", ":x:", ":", "::", ":nobody:", ":x:a"]) {
      const started = performance.now();
      nameEmoji(piece.repeat(100_000) + "x");
      for (const tag of ["<a ", "<h1>", "<!--", '<a b="', "<", "<code>"]) nameEmojiInHtml(`:x:${(tag + piece).repeat(20_000)}`, "data-a", String);
      expect(performance.now() - started, piece).toBeLessThan(1_000);
    }
  });
});
