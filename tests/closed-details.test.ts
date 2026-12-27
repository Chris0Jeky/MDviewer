import { describe, expect, it, vi } from "vitest";
import { App } from "../src/app/App";
import { DocStore, type RenderReason } from "../src/app/state";
import { DEFAULT_SETTINGS } from "../src/app/settings";
import { hideContinuedSummaries } from "../src/paginate/handler";
import { mountCanvas } from "../src/ui/Canvas";
import { buildPaginationSource } from "../src/render/buildSource";
import { createMarkdown, renderMarkdown } from "../src/render/markdown";
import { renderReaderDocument } from "../src/desktop/render";

const paginate = vi.hoisted(() => vi.fn());
vi.mock("../src/paginate/paginate", () => ({ paginate, teardownPagination: () => {} }));

/** Closed sections (`<details>`) on paper: nothing there can open them, so the pages show them open. */
const pages = (markdown: string, keepFolds?: boolean): DocumentFragment =>
  buildPaginationSource(renderMarkdown(createMarkdown(null, DEFAULT_SETTINGS), markdown).html, DEFAULT_SETTINGS, keepFolds);
const all = (root: ParentNode): HTMLDetailsElement[] => [...root.querySelectorAll("details")];

const NESTED = [
  "# T", "[to it](#inside)",
  "<details>\n<summary>Answer</summary>\n\n## Inside\n\nHidden words.\n\n<details>\n<summary>Deeper</summary>\n\nMore words.\n\n</details>\n\n</details>",
  "::: note\n<details><summary>In a callout</summary>\n\nCallout words.\n\n</details>\n:::",
  "Note[^1]", "[^1]: A note.\n\n    <details><summary>In a note</summary>Note words.</details>", "",
].join("\n\n");

describe("a closed <details> on the pages", () => {
  it("is open wherever it stands: nested, in a callout and in a footnote", () => {
    const source = pages(NESTED);
    expect(all(source).map(node => node.querySelector("summary")!.textContent)).toEqual(["Answer", "Deeper", "In a callout", "In a note"]);
    expect(all(source).filter(node => !node.open)).toEqual([]);
    // The link to a heading in there, and its contents entry, lead somewhere now.
    expect(source.querySelectorAll('a[href="#inside"]')).toHaveLength(3);
    expect(source.querySelector("#inside")!.closest("details:not([open])")).toBeNull();
  });

  it("loses its group name, which would let only one of the group be open", () => {
    const source = pages('<details name="faq"><summary>1</summary>One</details>\n<details name="faq" open><summary>2</summary>Two</details>');
    expect(all(source).map(node => [node.open, node.hasAttribute("name")])).toEqual([[true, false], [true, false]]);
  });

  it("cannot be closed in the preview, which would print it closed", () => {
    const canvas = mountCanvas(document.body, { onZoom: () => {} });
    canvas.host.append(pages("<details><summary><b>S</b> <a href='#x'>link</a></summary>x</details>"), pages("<details><summary><b>S</b></summary>x</details>", true));
    const [opened, folded] = [...canvas.host.querySelectorAll<HTMLElement>("summary b")];
    const click = (on: Element): boolean => on.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect([click(opened!), click(canvas.host.querySelector("summary a")!), click(folded!)]).toEqual([false, true, true]);
    canvas.destroy();
    document.body.replaceChildren();
  });

  it("stays shut where a view folds it on purpose", () => {
    expect(all(pages("<details><summary>Show value</summary>hunter2</details>", true)).map(node => node.open)).toEqual([false]);
  });

  it("stays as written in the reader", async () => {
    const { document } = await renderReaderDocument('<details name="faq"><summary>1</summary>One</details>\n\n<details open><summary>2</summary>Two</details>\n', DEFAULT_SETTINGS);
    expect(all(document).map(node => [node.open, node.getAttribute("name")])).toEqual([[false, "faq"], [true, null]]);
  });
});

describe("the pages of each kind of document", () => {
  /** Whether the sections of a document reach the page layout open. */
  async function laidOut(name: string, text: string): Promise<boolean[]> {
    let source!: DocumentFragment;
    paginate.mockImplementation(async (given: DocumentFragment) => { source = given; return { total: 1 }; });
    const store = new DocStore();
    store.add(name, text);
    const app = Object.create(App.prototype) as App;
    const nothing = (): void => {};
    Object.assign(app, {
      store, settings: { ...DEFAULT_SETTINGS }, renderToken: 0, workspaceEl: document.createElement("div"), emptyEl: document.createElement("div"),
      banner: { fatal: (message: string) => { throw new Error(message); }, clear: nothing, warn: nothing, offer: nothing },
      canvas: { host: document.createElement("div"), setPaginating: nothing, setProgress: nothing, setPageCount: nothing, capturePosition: () => null, restorePosition: nothing },
    });
    await (app as unknown as { runPipeline(reason: RenderReason): Promise<void> }).runPipeline("content");
    return all(source).map(node => node.open);
  }

  it.each([
    ["notes.md", "<details><summary>S</summary>x</details>\n", [true]],
    ["page.html", "<body><details><summary>S</summary>x</details></body>", [true]],
    // A masked secret must never print unless someone asked to see it.
    ["app.env", "PORT=1\nDB_PASSWORD=hunter2\n", [false]],
    ["chat.jsonl", '{"role":"user","content":"hi"}\n{"role":"assistant","content":[{"type":"tool_use","id":"1","name":"read","input":{"path":"a"}}]}\n', [false, false]],
  ])("%s", async (name, text, open) => { expect(await laidOut(name, text)).toEqual(open); });
});

describe("a section that continues on the next page", () => {
  const continued = (inner: string): HTMLElement => {
    const page = document.createElement("div");
    page.innerHTML = `<details open data-ref="a" data-split-from="a">${inner}</details>`;
    hideContinuedSummaries(page.querySelector("p, summary")!);
    return page;
  };

  it("gets no second heading: a browser writes \"Details\" where the summary is missing", () => {
    const summary = continued('<details open data-ref="b" data-split-from="b"><p>more</p></details>').querySelectorAll<HTMLElement>("details > summary:first-child");
    expect([...summary].map(node => [node.style.display, node.textContent, node.dataset.ref])).toEqual([["none", "", undefined], ["none", "", undefined]]);
  });

  it("keeps the summary it has, and one that starts on this page is left alone", () => {
    expect(continued('<summary data-ref="s" data-split-from="s">long summary</summary>').querySelectorAll("summary")).toHaveLength(1);
    const page = document.createElement("div");
    page.innerHTML = "<details open><p>no summary written</p></details>";
    hideContinuedSummaries(page.querySelector("p")!);
    expect(page.querySelector("summary")).toBeNull();
  });
});
