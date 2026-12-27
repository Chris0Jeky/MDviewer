import { describe, it, expect } from "vitest";
import { DEFAULT_SETTINGS } from "../src/app/settings";
import { renderReaderDocument } from "../src/desktop/render";
import { patchDocument } from "../src/desktop/reader/patch";
import { sourceOf } from "../src/desktop/reader/copy";

const FENCE = ["```ts", "const kept: number = 1;", "```"];
const BEFORE = ["# Notes", "", "First paragraph.", "", ...FENCE, "", "Last paragraph.", ""].join("\n");
const AFTER = ["# Notes", "", "Inserted.", "", "First paragraph, edited.", "", ...FENCE, "", "Last paragraph.", ""].join("\n");

async function patch(live: HTMLElement, text: string): Promise<number> {
  let replaced = -1;
  const result = await renderReaderDocument(text, DEFAULT_SETTINGS, "notes.md", first => {
    replaced = patchDocument(live, first);
    return live;
  });
  expect(result.document).toBe(live);
  return replaced;
}

describe("reader block patching", () => {
  it("keeps unchanged blocks, replaces changed ones and moves kept line ranges", async () => {
    const live = document.createElement("div");
    expect(await patch(live, BEFORE)).toBe(4);
    const code = live.querySelector(".reader-code")!;
    const last = live.querySelector("p:last-of-type")!;
    expect(code.querySelector("pre.shiki:not(.reader-pending)")?.getAttribute("data-src")).toBe("5-7");

    expect(await patch(live, AFTER)).toBe(2); // the inserted and the edited paragraph
    expect(live.querySelector(".reader-code")).toBe(code); // highlighted code reused, not re-rendered
    expect(code.querySelector("pre")?.getAttribute("data-src")).toBe("7-9");
    expect(live.querySelector("pre.reader-pending")).toBeNull();
    expect(live.querySelector("p:last-of-type")).toBe(last);
    expect(last.getAttribute("data-src")).toBe("11-11");
    expect([...live.querySelectorAll(":scope > p")].map(p => p.textContent)).toEqual(["Inserted.", "First paragraph, edited.", "Last paragraph."]);
    expect(sourceOf(live)?.lines.join("\n")).toBe(AFTER);
  }, 30_000);

  it("keeps unchanged blocks attached in place while changed blocks are swapped", async () => {
    const live = document.createElement("div");
    await patch(live, BEFORE);
    const heading = live.querySelector("h1")!;
    const observed: MutationRecord[] = [];
    const observer = new MutationObserver(batch => observed.push(...batch));
    observer.observe(live, { childList: true });
    expect(await patch(live, AFTER)).toBe(2);
    const removed = observed.concat(observer.takeRecords()).flatMap(mutation => [...mutation.removedNodes]);
    observer.disconnect();
    expect(removed).not.toContain(heading);
    expect(live.querySelector("h1")).toBe(heading);
  });

  it("keeps an unchanged suffix attached and its keyboard focus after editing an earlier block", async () => {
    const live = document.body.appendChild(document.createElement("div"));
    try {
      await patch(live, BEFORE);
      const code = live.querySelector(".reader-code")!;
      const button = code.querySelector("button")!;
      button.focus();
      expect(document.activeElement).toBe(button);
      const observed: MutationRecord[] = [];
      const observer = new MutationObserver(batch => observed.push(...batch));
      observer.observe(live, { childList: true });
      await patch(live, AFTER);
      const removed = observed.concat(observer.takeRecords()).flatMap(record => [...record.removedNodes]);
      observer.disconnect();
      expect(removed).not.toContain(code);
      expect(document.activeElement).toBe(button);
    } finally { live.remove(); }
  });

  it.each([
    ["an earlier duplicate is deleted", "---\n\nA\n\nB\n\n---\n\nC\n\nD", "A\n\nB\n\n---\n\nC\n\nD", 0],
    ["the first block moves to the end", "A\n\nB\n\nC\n\nD", "B\n\nC\n\nD\n\nA", 1],
  ])("moves only what changed places when %s", async (_, before, after, moved) => {
    const live = document.createElement("div");
    await patch(live, before);
    const paragraphs = new Set<Node>(live.querySelectorAll("p"));
    const observed: MutationRecord[] = [];
    const observer = new MutationObserver(batch => observed.push(...batch));
    observer.observe(live, { childList: true });
    await patch(live, after);
    const removed = observed.concat(observer.takeRecords()).flatMap(record => [...record.removedNodes]);
    observer.disconnect();
    expect(removed.filter(node => paragraphs.has(node))).toHaveLength(moved);
    expect([...live.querySelectorAll("p")].map(p => p.textContent).join("")).toBe(after.replace(/[^A-Z]/g, ""));
  });

  it("emits no child-list mutations for identical markup including inter-block whitespace", async () => {
    const live = document.createElement("div");
    await patch(live, BEFORE);
    const observed: MutationRecord[] = [];
    const observer = new MutationObserver(batch => observed.push(...batch));
    observer.observe(live, { childList: true });
    expect(await patch(live, BEFORE)).toBe(0);
    const records = observed.concat(observer.takeRecords());
    observer.disconnect();
    expect(records).toHaveLength(0);
  });

  it("matches repeated blocks FIFO across reorder, insertion, deletion and shifted stamps", async () => {
    const live = document.createElement("div");
    await patch(live, "A\n\nB\n\nA\n\nC\n\nA");
    const [a1, b, a2, c] = [...live.children];
    expect(await patch(live, "C\n\nA\n\nD\n\nB\n\nA")).toBe(1);
    expect([...live.children].map(p => p.textContent)).toEqual(["C", "A", "D", "B", "A"]);
    expect([...live.children]).toEqual([c, a1, live.children[2], b, a2]);
    expect([...live.children].map(p => p.getAttribute("data-src"))).toEqual(["1-1", "3-3", "5-5", "7-7", "9-9"]);
  });

  it("reconciles every pair of short repeated-block sequences to fresh render order and FIFO identity", () => {
    const sequences = ["", "A", "B", "AA", "AB", "BA", "BB", "ABA", "BAA", "BAB", "AAB", "ABC", "CBA"];
    const tree = (sequence: string): HTMLElement => {
      const root = document.createElement("div");
      for (const [i, letter] of [...sequence].entries()) {
        if (i) root.append("\n");
        const p = document.createElement("p");
        p.setAttribute("data-src", `${2 * i + 1}-${2 * i + 1}`);
        p.textContent = letter;
        root.append(p);
      }
      return root;
    };
    for (const old of sequences) for (const wanted of sequences) {
      const live = document.createElement("div");
      patchDocument(live, tree(old));
      const original = [...live.children];
      const fresh = tree(wanted);
      const expected = fresh.innerHTML;
      patchDocument(live, fresh);
      expect(live.innerHTML, old + " → " + wanted).toBe(expected);
      for (const after of live.children) {
        const i = original.findIndex(before => before.textContent === after.textContent);
        if (i >= 0) expect(after).toBe(original.splice(i, 1)[0]);
      }
    }
  });

  it("replaces a block whose markup depends on a changed block elsewhere", async () => {
    const live = document.createElement("div");
    await patch(live, "See [the docs][ref].\n\n[ref]: https://example.com/a\n");
    const paragraph = live.querySelector("p")!;
    expect(await patch(live, "See [the docs][ref].\n\n[ref]: https://example.com/b\n")).toBe(1);
    expect(live.querySelector("p")).not.toBe(paragraph);
    expect(live.querySelector("a")?.getAttribute("href")).toBe("https://example.com/b");
  });

  it("replaces a block whose markup is equal but whose inner line offsets moved", async () => {
    const live = document.createElement("div");
    await patch(live, "- a\n\n- b\n");
    const list = live.querySelector("ul")!;
    expect(await patch(live, "- a\n\n\n- b\n")).toBe(1);
    expect(live.querySelector("ul")).not.toBe(list);
    expect([...live.querySelectorAll("li")].map(item => item.getAttribute("data-src"))).toEqual(["1-1", "4-4"]);
  });

  it("re-highlights a fence whose language changed but whose body did not", async () => {
    // The info string (language and `{n}` lines) rides on the placeholder and so on the key.
    const live = document.createElement("div");
    const fence = (info: string): string => ["```" + info, "const kept = 1;", "```", ""].join("\n");
    await patch(live, fence("ts"));
    const first = live.querySelector(".reader-code")!;
    expect(await patch(live, fence("js"))).toBe(1);
    const second = live.querySelector(".reader-code")!;
    expect(second).not.toBe(first);
    expect(second.querySelector("code")?.className).toContain("language-js");
    expect(await patch(live, fence("js"))).toBe(0); // unchanged: still reused
    expect(live.querySelector(".reader-code")).toBe(second);
    expect(await patch(live, fence("js {1}"))).toBe(1);
    expect(live.querySelector(".line.highlighted")?.textContent).toBe("const kept = 1;");
  }, 30_000);

  it("replaces blocks it did not insert itself", async () => {
    const live = document.createElement("div");
    live.innerHTML = "<p>Fresh.</p>";
    expect(await patch(live, "Fresh.")).toBe(1);
    expect(live.textContent?.trim()).toBe("Fresh.");
  });
});

describe("open details while the text changes", () => {
  const details = (summary: string, body: string, attrs = ""): string => `<details${attrs}>\n<summary>${summary}</summary>\n\n${body}\n\n</details>`;
  const doc = (...blocks: string[]): string => ["# Quiz", ...blocks, ""].join("\n\n");
  const all = (live: HTMLElement): HTMLDetailsElement[] => [...live.querySelectorAll("details")];
  const state = (live: HTMLElement): boolean[] => all(live).map(item => item.open);

  /** Live reload: a full render of the same document into an emptied reader. */
  async function reload(live: HTMLElement, text: string, name = "notes.md", data = false): Promise<void> {
    const left = [...live.children];
    live.replaceChildren();
    await renderReaderDocument(text, DEFAULT_SETTINGS, name, first => { patchDocument(live, first, left, data); return live; }, { data });
  }
  const ways: Array<[string, (live: HTMLElement, text: string) => Promise<unknown>]> = [["typing", patch], ["live reload", reload]];

  it.each(ways)("%s inside an open one keeps it open, change after change", async (_, update) => {
    const live = document.createElement("div");
    await patch(live, doc(details("Answer", "forty")));
    all(live)[0]!.open = true;
    for (const body of ["forty-", "forty-t", "forty-two\n\n- and a list"]) await update(live, doc(details("Answer", body)));
    expect(state(live)).toEqual([true]);
    expect(live.textContent).toContain("and a list");
  });

  it.each(ways)("%s elsewhere keeps what the reader opened and what they closed", async (_, update) => {
    const live = document.createElement("div");
    const blocks = [details("One", "1"), details("Two", "2", " open"), details("Three", "3")];
    await patch(live, doc("Intro", ...blocks));
    all(live)[0]!.open = true;
    all(live)[1]!.open = false;
    await update(live, doc("Intro, longer", "New", ...blocks));
    expect(state(live)).toEqual([true, false, false]);
  });

  it.each(ways)("%s never opens one the reader did not open", async (_, update) => {
    const live = document.createElement("div");
    // The same summary everywhere, as in a quiz; the reader opened the second one only.
    await patch(live, doc("Q1", details("Answer", "1"), "Q2", details("Answer", "2")));
    all(live)[1]!.open = true;
    // A new question first, and the first answer rewritten: neither takes the open state, the opened one keeps it.
    await update(live, doc("Q0", details("Answer", "0"), "Q1", details("Answer", "1, really"), "Q2", details("Answer", "2")));
    expect(state(live)).toEqual([false, false, true]);
    // The opened one goes and another comes where it was, after another question: closed.
    await update(live, doc("Q0", details("Answer", "0"), "Q1", details("Answer", "1, really"), "Q3", details("Answer", "3")));
    expect(state(live)).toEqual([false, false, false]);
  });

  it.each(ways)("%s follows an author who opens or closes one in the text", async (_, update) => {
    const live = document.createElement("div");
    await patch(live, doc(details("One", "1"), details("Two", "2", " open")));
    await update(live, doc(details("One", "1", " open"), details("Two", "2")));
    expect(state(live)).toEqual([true, false]);
  });

  it.each(ways)("%s keeps nested ones apart in the block that changed", async (_, update) => {
    const live = document.createElement("div");
    const outer = (first: string, second: string): string => doc(details("Outer", `${details("Answer", first)}\n\n${details("Answer", second)}`));
    await patch(live, outer("1", "2"));
    for (const index of [0, 2]) all(live)[index]!.open = true;
    await update(live, outer("1 edited", "2"));
    expect(state(live)).toEqual([true, false, true]);
    await update(live, outer("1 edited", "2 edited"));
    expect(state(live)).toEqual([true, false, true]);
    // One more before them, and the opened one edited: which is which is a guess, so none opens.
    await update(live, doc(details("Outer", [details("Answer", "0"), details("Answer", "1 edited"), details("Answer", "2 again")].join("\n\n"))));
    expect(state(live).slice(1)).toEqual([false, false, false]);
  });

  it.each(ways)("%s in the front matter keeps the Properties card open", async (_, update) => {
    const live = document.createElement("div");
    await patch(live, "---\ntitle: a\n---\n\n# T\n");
    all(live)[0]!.open = true;
    await update(live, "---\ntitle: a\nstatus: draft\n---\n\n# T\n");
    expect(live.querySelector<HTMLDetailsElement>("details.reader-properties")!.open).toBe(true);
  });

  it("a data document keeps a value open that did not change, and covers one that did", async () => {
    const { renderTextOf, prepareRenderText } = await import("../src/app/renderText");
    await prepareRenderText("app.env");
    const view = (text: string): string => renderTextOf("app.env", text).text;
    const live = document.createElement("div");
    await reload(live, view("API_TOKEN=first\nDB_PASSWORD=second\nMODE=a\n"), "app.env", true);
    expect(state(live)).toEqual([false, false]);
    for (const item of all(live)) item.open = true;
    await reload(live, view("API_TOKEN=first\nDB_PASSWORD=rotated\nMODE=b\n"), "app.env", true);
    expect(all(live).map(item => [item.textContent!.replace("Show value", "").trim(), item.open])).toEqual([["first", true], ["rotated", false]]);
    // The same value under another key was never uncovered.
    await reload(live, view("API_TOKEN=new\nDB_PASSWORD=first\nMODE=b\n"), "app.env", true);
    expect(state(live)).toEqual([false, false]);
  });

  it("the note a missing image gets does not close the section it is in", async () => {
    const live = document.createElement("div");
    await patch(live, "<details><summary><img src='x.png'> S</summary>one</details>");
    all(live)[0]!.open = true;
    live.querySelector("img")!.insertAdjacentHTML("afterend", '<span class="missing-image">x.png could not be loaded</span>');
    await patch(live, "<details><summary><img src='x.png'> S</summary>one two</details>");
    expect(state(live)).toEqual([true]);
  });
});
