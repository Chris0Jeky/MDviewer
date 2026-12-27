import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenBatch } from "../src/desktop/native";
import { sanitizeRenderedHtml } from "../src/render/sanitize";
import { activeTab, tabTexts } from "./helpers/desktopTabs";

// The real desktop entry; the host and the layout-dependent render are stubbed.
const boundary = vi.hoisted(() => ({
  open: vi.fn(), pending: vi.fn(), render: vi.fn(), openRelative: vi.fn(), readAsset: vi.fn(), external: vi.fn(), addProject: vi.fn(),
  saveDocumentAs: vi.fn(), readDocument: vi.fn(),
}));
vi.mock("../src/desktop/native", () => ({ native: {
  available: true, open: boundary.open, takePending: boundary.pending, external: boundary.external,
  openRelative: boundary.openRelative, readAsset: boundary.readAsset, releaseDocument: vi.fn(async () => {}),
  saveDocumentAs: boundary.saveDocumentAs, readDocument: boundary.readDocument,
  library: { addProject: boundary.addProject },
  onPending: vi.fn(async () => () => {}), onClose: vi.fn(async () => () => {}), onFilesChanged: vi.fn(async () => () => {}),
} }));
vi.mock("../src/desktop/workspace", () => ({ startWorkspace: vi.fn() }));
vi.mock("../src/desktop/render", () => ({ renderReaderDocument: boundary.render }));
vi.mock("../src/export/destination", () => ({ SaveCanceled: class extends Error {}, setDownloadDestination: vi.fn() }));

const html = readFileSync("desktop.html", "utf8");
const removeListeners: Array<() => void> = [];
const batch = (name: string, text: string, token: string): OpenBatch => ({
  documents: [{ name, text, bytes: text.length, token, path: `C:\\repo\\${name}`, dir: "C:\\repo", encoding: "utf-8", eol: "lf" }],
  errors: [], canceled: false,
});
const shown = () => document.getElementById("reader-document")!.textContent;
const alt = (key: string) => window.dispatchEvent(new KeyboardEvent("keydown", { key, altKey: true, bubbles: true, cancelable: true }));

beforeEach(async () => {
  vi.resetModules();
  for (const mock of Object.values(boundary)) mock.mockReset();
  boundary.pending.mockResolvedValue({ documents: [], errors: [], canceled: false });
  boundary.external.mockResolvedValue(undefined);
  boundary.readDocument.mockRejectedValue(new Error("not asked for"));
  // Render the Markdown text as-is, but make "[x](y)" a link and "![](z)" an image like the reader would.
  boundary.render.mockImplementation(async (text: string) => {
    const rendered = document.createElement("div");
    rendered.className = "doc";
    rendered.innerHTML = sanitizeRenderedHtml(text
      .replace(/!\[\]\(([^)]+)\)/g, '<img src="$1">')
      .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2">$1</a>')).html;
    return { document: rendered, warnings: [] };
  });
  vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: vi.fn(() => "blob:local-image"), revokeObjectURL: vi.fn() }));
  document.body.innerHTML = new DOMParser().parseFromString(html, "text/html").body.innerHTML;
  for (const target of [window, document]) {
    const add = target.addEventListener.bind(target);
    vi.spyOn(target, "addEventListener").mockImplementation((type, listener, options) => {
      add(type, listener, options);
      removeListeners.push(() => target.removeEventListener(type, listener, options));
    });
  }
  await import("../src/desktop/main");
  await vi.waitFor(() => expect(boundary.pending).toHaveBeenCalledOnce());
});
afterEach(() => {
  vi.useRealTimers();
  removeListeners.splice(0).forEach(remove => remove());
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

async function openGuide(): Promise<void> {
  boundary.open.mockResolvedValueOnce(batch("guide.md", "Guide [next](../docs/next.md#part) [web](https://example.com)", "a".repeat(32)));
  document.getElementById("reader-open")!.click();
  await vi.waitFor(() => expect(shown()).toContain("Guide"));
}

/** Renders `text` through the real reader renderer, so heading ids and links are the reader's own. */
const reallyRender = async (): Promise<void> => {
  const actual = await vi.importActual<typeof import("../src/desktop/render")>("../src/desktop/render");
  boundary.render.mockImplementation(actual.renderReaderDocument);
};
describe("links to a section of the same document", () => {
  const scroller = () => document.getElementById("reader-scroll")!;
  const links = () => [...document.querySelectorAll<HTMLAnchorElement>("#reader-document > p a")];
  const TEXT = "# Guide\n\n[one](#one) [two](#two) [lost](#nowhere) [far](far.md)\n\n## One\n\nText\n\n## Two\n\nText\n";
  // A browser scrolls to the section; jsdom only changes the address.
  const follow = (index: number, top: number): void => { links()[index]!.click(); scroller().scrollTop = top; };

  beforeEach(async () => {
    await reallyRender();
    boundary.open.mockResolvedValueOnce(batch("guide.md", TEXT, "a".repeat(32)));
    document.getElementById("reader-open")!.click();
    await vi.waitFor(() => expect(links().length).toBe(4));
    await vi.waitFor(() => expect(document.getElementById("reader-document")!.getAttribute("aria-busy")).toBe("false"));
  });

  it("Back returns to where each was followed, with the focus on the link, and Forward goes on", () => {
    scroller().scrollTop = 30;
    follow(0, 500);
    follow(1, 900);
    links()[2]!.click(); // names nothing: no step
    alt("ArrowLeft");
    expect([scroller().scrollTop, document.activeElement]).toEqual([500, links()[1]]);
    alt("ArrowLeft");
    expect([scroller().scrollTop, document.activeElement]).toEqual([30, links()[0]]);
    alt("ArrowLeft");
    expect(scroller().scrollTop).toBe(30);
    alt("ArrowRight");
    expect(scroller().scrollTop).toBe(500);
    alt("ArrowRight");
    expect(scroller().scrollTop).toBe(900);
    alt("ArrowLeft");
    follow(0, 510); // a new step: nothing lies ahead
    alt("ArrowRight");
    expect(scroller().scrollTop).toBe(510);
  });

  it("the steps go on through a link to another document", async () => {
    follow(0, 500);
    boundary.openRelative.mockResolvedValueOnce(batch("far.md", "# Far\n", "b".repeat(32)));
    links()[3]!.click();
    await vi.waitFor(() => expect(document.title).toContain("far.md"));
    alt("ArrowLeft");
    await vi.waitFor(() => expect(document.title).toContain("guide.md"));
    await vi.waitFor(() => expect(scroller().scrollTop).toBe(500));
    alt("ArrowLeft");
    expect(scroller().scrollTop).toBe(0);
  });

  it("the browser's own Back and Forward are the same steps", async () => {
    window.location.hash = ""; // an earlier test may have left this very address
    await vi.waitFor(() => expect(window.history.state?.mdvStep).toBeTypeOf("number"));
    const before = window.history.state.mdvStep as number;
    follow(0, 500);
    await vi.waitFor(() => expect(window.history.state?.mdvStep).toBe(before + 1));
    window.history.back();
    await vi.waitFor(() => expect(scroller().scrollTop).toBe(0));
    window.history.forward();
    await vi.waitFor(() => expect(scroller().scrollTop).toBe(500));
  });

  it("the same link followed again is a step of its own for the browser too", async () => {
    window.location.hash = "";
    await vi.waitFor(() => expect(window.history.state?.mdvStep).toBeTypeOf("number"));
    const step = () => window.history.state?.mdvStep as number;
    const before = step();
    follow(0, 500);
    await vi.waitFor(() => expect(step()).toBe(before + 1));
    alt("ArrowLeft");
    follow(0, 500);
    await vi.waitFor(() => expect(step()).toBe(before + 2));
    follow(1, 900);
    await vi.waitFor(() => expect(step()).toBe(before + 3));
    links()[2]!.click(); // names nothing: no entry either
    window.history.back();
    await vi.waitFor(() => expect(scroller().scrollTop).toBe(500));
    window.history.back();
    await vi.waitFor(() => expect(scroller().scrollTop).toBe(0));
    window.history.forward();
    await vi.waitFor(() => expect(scroller().scrollTop).toBe(500));
    expect(step()).toBe(before + 2);
  });

  it("the palette finds a section by its title", async () => {
    HTMLDialogElement.prototype.showModal ??= function () { this.setAttribute("open", ""); };
    HTMLDialogElement.prototype.close ??= function () { this.removeAttribute("open"); this.dispatchEvent(new Event("close")); };
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true, cancelable: true }));
    const input = await vi.waitFor(() => { const found = document.querySelector<HTMLInputElement>(".shell-palette-input"); expect(found).not.toBeNull(); return found!; });
    const options = () => [...document.querySelectorAll(".shell-palette-option")].map(option => option.textContent);
    expect(options().filter(text => text!.endsWith("Section"))).toEqual([]); // hundreds, in a long document
    input.value = "two";
    input.dispatchEvent(new Event("input"));
    expect(options()).toContain("TwoSection");
    const at = options().indexOf("TwoSection");
    document.querySelectorAll(".shell-palette-option")[at]!.dispatchEvent(new Event("pointerdown", { cancelable: true }));
    await vi.waitFor(() => expect(window.location.hash).toBe("#two"));
    alt("ArrowLeft");
    expect(document.getElementById("reader-outline")!.contains(document.activeElement)).toBe(false); // never was there
  });
});

describe("links to a section of another document", () => {
  // jsdom has no layout: a section "is" at 100 px per element before it, and scrolling to it puts it at the top.
  const place = (target: Element): number => 100 * [...document.querySelectorAll("#reader-document *")].indexOf(target);
  const top = () => document.getElementById("reader-scroll")!.scrollTop;
  const at = (selector: string): number => place(document.querySelector(`#reader-document ${selector}`)!);
  const notice = () => document.getElementById("reader-notice")!.textContent;
  const link = (text: string) => [...document.querySelectorAll<HTMLAnchorElement>("#reader-document a")].find(a => a.textContent === text)!;
  const settled = () => vi.waitFor(() => expect(document.getElementById("reader-document")!.getAttribute("aria-busy")).toBe("false"));
  const NEXT = "# Next\n\nIntro\n\n## Part two\n\nWords\n\n## 1. Café réglage\n\nMore\n\n<details><summary>More</summary>\n\n### Inside\n\nHidden\n\n</details>\n\nBack to [one](guide.md#one)\n";
  const original = Element.prototype.scrollIntoView;

  beforeEach(async () => {
    window.location.hash = "";
    await reallyRender();
    Element.prototype.scrollIntoView = function () { if (this.closest("#reader-document")) document.getElementById("reader-scroll")!.scrollTop = place(this); }; // not a tab
  });
  afterEach(() => { Element.prototype.scrollIntoView = original; });

  async function openLinks(...targets: string[]): Promise<void> {
    const text = `# Guide\n\n${targets.map((target, i) => `[l${i}](${target})`).join(" ")}\n\n## One\n\nText\n`;
    boundary.open.mockResolvedValueOnce(batch("guide.md", text, "a".repeat(32)));
    document.getElementById("reader-open")!.click();
    await vi.waitFor(() => expect(shown()).toContain("Guide"));
    await settled();
  }
  async function follow(text: string, opened: OpenBatch, title: string): Promise<void> {
    boundary.openRelative.mockResolvedValueOnce(opened);
    link(text).click();
    await vi.waitFor(() => expect(document.title).toBe(`${title} — MDviewer`));
    await settled();
  }
  const next = () => batch("next.md", NEXT, "b".repeat(32));

  it.each([
    ["next.md#part-two", "#part-two"],
    ["next.md#Part-Two", "#part-two"],
    ["next.md#1-caf%C3%A9-r%C3%A9glage", "h2:nth-of-type(2)"],
    ["next.md#1-cafe%CC%81-re%CC%81glage", "h2:nth-of-type(2)"],
  ])("%s opens at that section, with the address a link inside the document gives", async (href, heading) => {
    await openLinks(href);
    await follow("l0", next(), "next.md");
    expect(at(heading)).toBeGreaterThan(0);
    expect(top()).toBe(at(heading));
    expect(decodeURIComponent(window.location.hash)).toBe(`#${document.querySelector(`#reader-document ${heading}`)!.id}`);
    expect(notice()).toBe("");
  });

  it("opens the closed details that a section is in", async () => {
    await openLinks("next.md#inside");
    await follow("l0", next(), "next.md");
    expect(document.querySelector<HTMLDetailsElement>("#reader-document details")!.open).toBe(true);
    expect(top()).toBe(at("h3"));
  });

  it("goes to a section of its own document and of one already open, and Back and Forward return to each place", async () => {
    await openLinks("next.md#part-two", "guide.md#one");
    document.getElementById("reader-scroll")!.scrollTop = 30;
    await follow("l0", next(), "next.md");
    expect(top()).toBe(at("#part-two"));

    // Guide is open in another tab: its section, not the 30 px it was left at.
    await follow("one", batch("guide.md", "ignored", "c".repeat(32)), "guide.md");
    expect(top()).toBe(at("#one"));

    // The two steps back are next.md at its section, then the guide where the first link was followed.
    alt("ArrowLeft");
    await vi.waitFor(() => expect(document.title).toContain("next.md"));
    await settled();
    expect(top()).toBe(at("#part-two"));
    alt("ArrowLeft");
    await vi.waitFor(() => expect(document.title).toContain("guide.md"));
    await settled();
    expect(top()).toBe(30);
    alt("ArrowRight");
    await vi.waitFor(() => expect(document.title).toContain("next.md"));
    await settled();
    expect(top()).toBe(at("#part-two"));

    alt("ArrowLeft");
    await vi.waitFor(() => expect(document.title).toContain("guide.md"));
    await settled();
    await follow("l1", batch("guide.md", "ignored", "d".repeat(32)), "guide.md");
    await vi.waitFor(() => expect(top()).toBe(at("#one")));
    expect(tabTexts()).toEqual(["guide.md", "next.md"]);
    alt("ArrowLeft"); // a step inside the document, though the link names its file
    expect([document.title.includes("guide.md"), top()]).toEqual([true, 30]);
  });

  it("Back pressed again before the document is painted makes both steps", async () => {
    // A document with a picture of its own is painted anew when it is shown again.
    boundary.readAsset.mockRejectedValueOnce("unreadable").mockRejectedValueOnce("unreadable");
    await openLinks("#one", "next.md", "x.md) ![p](p.png");
    const reader = document.getElementById("reader-scroll")!;
    reader.scrollTop = 40;
    link("l0").click();
    reader.scrollTop = 500;
    await follow("l1", next(), "next.md");
    alt("ArrowLeft");
    expect(document.getElementById("reader-document")!.getAttribute("aria-busy")).toBe("true");
    alt("ArrowLeft");
    await settled();
    expect(shown()).toContain("Guide");
    expect(top()).toBe(40);
    alt("ArrowRight");
    expect(top()).toBe(500);
    alt("ArrowRight");
    await vi.waitFor(() => expect(document.title).toContain("next.md"));
  });

  it("says when the section is missing and shows the document from the top", async () => {
    await openLinks("next.md#gone%20away", "next.md#L40", "guide.md#nowhere");
    document.getElementById("reader-scroll")!.scrollTop = 30;
    await follow("l0", next(), "next.md");
    expect(top()).toBe(0);
    expect(notice()).toBe("next.md has no section “gone away”.");
    alt("ArrowLeft");
    await vi.waitFor(() => expect(document.title).toContain("guide.md"));
    await settled();
    expect(notice()).toBe("");
    await follow("l2", batch("guide.md", "ignored", "c".repeat(32)), "guide.md");
    await vi.waitFor(() => expect(notice()).toBe("guide.md has no section “nowhere”."));
    expect(top()).toBe(30); // nothing moved
  });

  it("forgets a section when the reader goes back before its document is shown", async () => {
    await openLinks("next.md#part-two", "next.md");
    boundary.openRelative.mockResolvedValueOnce(next());
    const renders = boundary.render.mock.calls.length;
    const render = boundary.render.getMockImplementation()!;
    let finish = (): void => {};
    boundary.render.mockImplementationOnce(async (...args) => { // still working when Back is pressed
      await new Promise<void>(resolve => { finish = resolve; });
      return render(...args);
    });
    link("l0").click();
    await vi.waitFor(() => expect(boundary.render.mock.calls.length).toBe(renders + 1));
    alt("ArrowLeft");
    finish();
    await settled();
    expect(document.title).toContain("guide.md");
    await follow("l1", next(), "next.md");
    expect(top()).toBe(0);
  });

  it("a file that does not open does not move the document with the link", async () => {
    await openLinks("next.md#one");
    boundary.openRelative.mockResolvedValueOnce({ documents: [], errors: [{ name: "next.md", message: "This linked file does not exist." }], canceled: false });
    link("l0").click();
    await vi.waitFor(() => expect(notice()).toBe("next.md: This linked file does not exist."));
    expect(top()).toBe(0);
    expect(window.location.hash).toBe("");
  });

  it("finds a section whose Copy button was pressed", async () => {
    vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { clipboard: { writeText: async () => {} } }));
    boundary.open.mockResolvedValueOnce(batch("other.md", "[here](other.md#1-set-up)\n\n## 1. Set up\n", "e".repeat(32)));
    document.getElementById("reader-open")!.click();
    await vi.waitFor(() => expect(shown()).toContain("Set up"));
    await settled();
    document.querySelector<HTMLButtonElement>('#reader-document h2 button')!.click();
    await vi.waitFor(() => expect(document.querySelector("#reader-document h2")!.textContent).toContain("Copied"));
    await follow("here", batch("other.md", "ignored", "f".repeat(32)), "other.md");
    await vi.waitFor(() => expect(top()).toBe(at("h2")));
    expect(notice()).toBe("");
  });
});

describe("desktop relative links, images and history", () => {
  it("opens a relative link through the host, then goes back and forward", async () => {
    await openGuide();
    const guideScroll = 420;
    document.getElementById("reader-scroll")!.scrollTop = guideScroll;
    boundary.openRelative.mockResolvedValueOnce(batch("next.md", "Next page", "b".repeat(32)));
    document.querySelector<HTMLAnchorElement>('.doc a[href^="../"]')!.click();
    expect(boundary.openRelative).toHaveBeenCalledWith("a".repeat(32), "../docs/next.md#part");
    await vi.waitFor(() => expect(shown()).toBe("Next page"));
    // Run-card acceptance: Back returns to the desk at its previous scroll position.
    const scroll = document.getElementById("reader-scroll")!;
    scroll.scrollTop = 0;
    alt("ArrowLeft");
    await vi.waitFor(() => expect(shown()).toContain("Guide"));
    expect(scroll.scrollTop).toBe(guideScroll);
    alt("ArrowRight");
    await vi.waitFor(() => expect(shown()).toBe("Next page"));
    // Web links still go to the system browser only.
    alt("ArrowLeft");
    await vi.waitFor(() => expect(shown()).toContain("Guide"));
    document.querySelector<HTMLAnchorElement>('.doc a[href^="https:"]')!.click();
    expect(boundary.external).toHaveBeenCalledWith("https://example.com/");
  });

  it("follows the links of the printed pages: to a file, which has no href there, and in a note at the foot", async () => {
    await openGuide();
    const pages = document.createElement("div");
    pages.id = "paged-output";
    pages.innerHTML = '<div class="doc"><a data-local-href="../docs/next.md" role="link">x</a></div><div class="pagedjs_footnote_area"><a href="https://example.org/n" target="_blank">n</a></div>';
    document.body.append(pages);
    boundary.openRelative.mockResolvedValueOnce(batch("next.md", "Next page", "b".repeat(32)));
    const click = (selector: string): boolean => pages.querySelector(selector)!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect([click("[data-local-href]"), click("[target]")]).toEqual([false, false]);
    expect(boundary.openRelative).toHaveBeenCalledWith("a".repeat(32), "../docs/next.md");
    expect(boundary.external).toHaveBeenCalledWith("https://example.org/n");
  });

  it("lists a heading in the outline with the words of its links and without its footnote number", async () => {
    const rendered = document.createElement("div");
    rendered.innerHTML = '<h2 id="r"><a class="header-anchor" href="#r">Results of </a><a href="x.md">foo</a> now<sup class="footnote-ref"><a href="#fn1" id="fnref1">[1]</a></sup></h2>';
    boundary.render.mockResolvedValueOnce({ document: rendered, warnings: [] });
    boundary.open.mockResolvedValueOnce(batch("note.md", "x", "a".repeat(32)));
    document.getElementById("reader-open")!.click();
    await vi.waitFor(() => expect(document.querySelector("#reader-outline a")?.textContent).toBe("Results of foo now"));
  });

  it("loads a relative image through the host as a blob URL", async () => {
    boundary.readAsset.mockResolvedValueOnce(new Uint8Array([137, 80, 78, 71]).buffer);
    boundary.open.mockResolvedValueOnce(batch("pic.md", "Pic ![](img/diagram.png)", "c".repeat(32)));
    document.getElementById("reader-open")!.click();
    await vi.waitFor(() => expect(document.querySelector<HTMLImageElement>(".doc img")?.getAttribute("src")).toBe("blob:local-image"));
    expect(boundary.readAsset).toHaveBeenCalledWith("c".repeat(32), "img/diagram.png");
  });

  it("Reload from disk shows a picture that changed while its document did not", async () => {
    const { runCommand } = await import("../src/desktop/commands");
    const said = () => document.getElementById("reader-notice")!.textContent;
    let urls = 0;
    vi.mocked(URL.createObjectURL).mockImplementation(() => `blob:image-${++urls}`);
    const files: Record<string, number> = { "a.png": 1, "b.png": 1 };
    boundary.readAsset.mockImplementation(async (_token: string, src: string) => new Uint8Array([files[src]!]).buffer);
    boundary.readDocument.mockResolvedValue({ outcome: "unchanged" });
    boundary.open.mockResolvedValueOnce(batch("pic.md", "Pic ![](a.png) ![](b.png)", "c".repeat(32)));
    document.getElementById("reader-open")!.click();
    const images = () => [...document.querySelectorAll<HTMLImageElement>(".doc img")];
    await vi.waitFor(() => expect(images().map(image => image.getAttribute("src"))).toEqual(["blob:image-1", "blob:image-2"]));
    const before = images();
    runCommand("document.reload");
    await vi.waitFor(() => expect(said()).toBe("pic.md already matches the file on disk."));
    files["b.png"] = 2;
    runCommand("document.reload");
    await vi.waitFor(() => expect(said()).toBe("Reloaded the pictures in pic.md from disk."));
    await vi.waitFor(() => expect(images().map(image => image.getAttribute("src"))).toEqual(["blob:image-1", "blob:image-3"]));
    expect(images(), "the page itself was not drawn again").toEqual(before);
    expect(images()[0]).toBe(before[0]);
    expect(vi.mocked(URL.revokeObjectURL).mock.calls.flat(), "the replaced picture is let go once nothing shows it").toEqual(["blob:image-2"]);
    // One that cannot be read now, such as a chart that is just being written, stays and is named.
    boundary.readAsset.mockImplementation(async (_token: string, src: string) => { if (src === "b.png") throw "unreadable"; return new Uint8Array([9]).buffer; });
    runCommand("document.reload");
    await vi.waitFor(() => expect(said()).toBe("Reloaded the pictures in pic.md from disk. Could not read b.png again; the page keeps what it showed."));
    await vi.waitFor(() => expect(images().map(image => image.getAttribute("src"))).toEqual(["blob:image-4", "blob:image-3"]));
    boundary.readAsset.mockRejectedValue("unreadable");
    runCommand("document.reload");
    await vi.waitFor(() => expect(said()).toBe("pic.md already matches the file on disk. Could not read a.png, b.png again; the page keeps what it showed."));
    expect(images().map(image => image.getAttribute("src"))).toEqual(["blob:image-4", "blob:image-3"]);
  });

  it("a failed readAsset leaves the image inert with alt text naming the source, and keeps an authored alt", async () => {
    boundary.readAsset.mockRejectedValue(new Error("not found"));
    boundary.open.mockResolvedValueOnce(batch("pic.md", "Pic ![](img/missing.png) ![](img/also.webp)", "c".repeat(32)));
    document.getElementById("reader-open")!.click();
    await vi.waitFor(() => expect(document.querySelectorAll(".doc img[alt]").length).toBe(2));
    const images = [...document.querySelectorAll<HTMLImageElement>(".doc img")];
    expect(images.map(image => image.alt)).toEqual(["img/missing.png could not be loaded", "img/also.webp could not be loaded"]);
    expect(images.map(image => image.getAttribute("src"))).toEqual([null, null]);
    expect(shown()).toBe("Pic img/missing.png could not be loaded img/also.webp could not be loaded");
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    // `alt ||=`: an author's own description is never overwritten by the failure text.
    boundary.open.mockResolvedValueOnce(batch("described.md", "Described ![](img/described.png)", "d".repeat(32)));
    boundary.render.mockImplementationOnce(async () => {
      const rendered = document.createElement("div");
      rendered.className = "doc";
      rendered.innerHTML = sanitizeRenderedHtml('<img src="img/described.png" alt="A hand-drawn map">').html;
      return { document: rendered, warnings: [] };
    });
    document.getElementById("reader-open")!.click();
    await vi.waitFor(() => expect(boundary.readAsset).toHaveBeenCalledWith("d".repeat(32), "img/described.png"));
    await vi.waitFor(() => expect(document.querySelector<HTMLImageElement>(".doc img")?.getAttribute("alt")).toBe("A hand-drawn map"));
    await Promise.resolve();
    expect(document.querySelector<HTMLImageElement>(".doc img")!.alt).toBe("A hand-drawn map");
  });

  it("an image that finishes loading after a newer render started is dropped, not shown or counted", async () => {
    let finish!: (bytes: ArrayBuffer) => void;
    boundary.readAsset.mockReturnValueOnce(new Promise<ArrayBuffer>(resolve => { finish = resolve; }));
    boundary.open.mockResolvedValueOnce(batch("pic.md", "Pic ![](img/slow.png)", "c".repeat(32)));
    document.getElementById("reader-open")!.click();
    await vi.waitFor(() => expect(boundary.readAsset).toHaveBeenCalledWith("c".repeat(32), "img/slow.png"));
    boundary.open.mockResolvedValueOnce(batch("other.md", "Other page", "e".repeat(32)));
    document.getElementById("reader-open")!.click();
    await vi.waitFor(() => expect(shown()).toBe("Other page"));
    finish(new Uint8Array([137, 80, 78, 71]).buffer);
    await new Promise(resolve => setTimeout(resolve, 20));
    // The fence sits before the blob is made: no URL is created (and so none leaks), and the new document has no image.
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    expect(shown()).toBe("Other page");
    expect(document.querySelector(".doc img")).toBeNull();
  });

  it("Back and Forward skip documents that were closed since the link was followed", async () => {
    boundary.open.mockResolvedValueOnce(batch("a.md", "Doc A [to b](b.md)", "a".repeat(32)));
    document.getElementById("reader-open")!.click();
    await vi.waitFor(() => expect(shown()).toContain("Doc A"));
    boundary.openRelative.mockResolvedValueOnce(batch("b.md", "Doc B [to c](c.md)", "b".repeat(32)));
    document.querySelector<HTMLAnchorElement>('.doc a[href="b.md"]')!.click();
    await vi.waitFor(() => expect(shown()).toContain("Doc B"));
    boundary.openRelative.mockResolvedValueOnce(batch("c.md", "Doc C", "c".repeat(32)));
    document.querySelector<HTMLAnchorElement>('.doc a[href="c.md"]')!.click();
    await vi.waitFor(() => expect(shown()).toBe("Doc C"));
    // Close B from its tab while C stays active, then go Back: B is skipped, A is next.
    document.querySelector<HTMLButtonElement>('button[aria-label="Close b.md"]')!.click();
    await vi.waitFor(() => expect(tabTexts()).toEqual(["a.md", "c.md"]));
    alt("ArrowLeft");
    await vi.waitFor(() => expect(shown()).toContain("Doc A"));
    expect(activeTab()).toBe("a.md");
    // Forward from A: B is gone, so it lands on C and nothing is left beyond it.
    alt("ArrowRight");
    await vi.waitFor(() => expect(shown()).toBe("Doc C"));
    expect(activeTab()).toBe("c.md");
    alt("ArrowRight");
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(shown()).toBe("Doc C");
  });

  it("a folder offer follows the captured source document after a tab switch and keeps Back on that source", async () => {
    await openGuide();
    const needsFolder = Object.assign(new Error("Local links resolve inside a folder you choose. Choose the folder that holds this document to follow them."), { name: "NeedsFolder" });
    boundary.openRelative.mockRejectedValueOnce(needsFolder);
    document.querySelector<HTMLAnchorElement>('.doc a[href^="../"]')!.click();
    const offer = document.querySelector<HTMLElement>(".am-notice")!;
    await vi.waitFor(() => expect(offer.hidden).toBe(false));
    expect(offer.textContent).toContain("Choose the folder that holds this document");
    expect(boundary.openRelative).toHaveBeenCalledWith("a".repeat(32), "../docs/next.md#part");

    boundary.open.mockResolvedValueOnce(batch("other.md", "Other page", "f".repeat(32)));
    document.getElementById("reader-open")!.click();
    await vi.waitFor(() => expect(shown()).toBe("Other page"));

    boundary.addProject.mockResolvedValueOnce("p1");
    boundary.openRelative.mockResolvedValueOnce(batch("next.md", "Next page", "b".repeat(32)));
    offer.querySelector<HTMLButtonElement>(".am-notice-action")!.click();
    await vi.waitFor(() => expect(shown()).toBe("Next page"));
    expect(boundary.addProject).toHaveBeenCalledOnce();
    expect(boundary.openRelative).toHaveBeenCalledTimes(2);
    expect(boundary.openRelative.mock.calls[1]).toEqual(["a".repeat(32), "../docs/next.md#part"]);
    alt("ArrowLeft");
    await vi.waitFor(() => expect(shown()).toContain("Guide"));
  });

  it("a folder offer can be dismissed, canceled, retried after a wrong folder or a library clear, and skips a closed source", async () => {
    await openGuide();
    const needsFolder = Object.assign(new Error("Local links resolve inside a folder you choose. Choose the folder that holds this document to follow them."), { name: "NeedsFolder" });
    boundary.openRelative.mockRejectedValue(needsFolder);
    const offer = () => document.querySelector<HTMLElement>(".am-notice")!;
    const link = () => document.querySelector<HTMLAnchorElement>('.doc a[href^="../"]')!;
    const clickLinkAndWait = async (): Promise<void> => {
      link().click();
      await vi.waitFor(() => expect(offer().hidden).toBe(false));
      expect(offer().textContent).toContain("Choose the folder that holds this document");
    };

    // Dismiss, then the next click offers again.
    await clickLinkAndWait();
    offer().querySelector<HTMLButtonElement>(".am-notice-close")!.click();
    await vi.waitFor(() => expect(offer().hidden).toBe(true));
    await clickLinkAndWait();

    // Canceling the picker also leaves the offer retryable.
    boundary.addProject.mockResolvedValueOnce(null);
    offer().querySelector<HTMLButtonElement>(".am-notice-action")!.click();
    await vi.waitFor(() => expect(offer().hidden).toBe(true));
    await clickLinkAndWait();

    // A wrong folder reports NeedsFolder once and leaves the next click free to offer again.
    const beforeWrong = boundary.openRelative.mock.calls.length;
    boundary.addProject.mockResolvedValueOnce("p1");
    offer().querySelector<HTMLButtonElement>(".am-notice-action")!.click();
    await vi.waitFor(() => expect(document.getElementById("reader-notice")!.textContent).toContain("Choose the folder that holds this document"));
    expect(boundary.openRelative.mock.calls.length).toBe(beforeWrong + 1);
    await clickLinkAndWait();

    // Clearing/changing the library clears a live offer.
    window.dispatchEvent(new Event("mdviewer:library-changed"));
    await vi.waitFor(() => expect(offer().hidden).toBe(true));
    await clickLinkAndWait();

    // Closing the source document closes the link's offer state; a pending grant reports the skip.
    const callsBeforeClose = boundary.openRelative.mock.calls.length;
    let releasePick!: (id: string | null) => void;
    boundary.addProject.mockReturnValueOnce(new Promise(resolve => { releasePick = resolve; }));
    offer().querySelector<HTMLButtonElement>(".am-notice-action")!.click();
    await vi.waitFor(() => expect(boundary.addProject).toHaveBeenCalled());
    document.querySelector<HTMLButtonElement>('button[aria-label="Close guide.md"]')!.click();
    releasePick("p2");
    await vi.waitFor(() => expect(document.getElementById("reader-notice")!.textContent).toContain("no longer open"));
    expect(boundary.openRelative.mock.calls.length).toBe(callsBeforeClose); // only the click's failed attempt; no second resolution
  });

  it("a folder offer dismissed by the notice timeout can be offered again", async () => {
    await openGuide();
    const needsFolder = Object.assign(new Error("Local links resolve inside a folder you choose. Choose the folder that holds this document to follow them."), { name: "NeedsFolder" });
    boundary.openRelative.mockRejectedValueOnce(needsFolder);
    vi.useFakeTimers();
    try {
      document.querySelector<HTMLAnchorElement>('.doc a[href^="../"]')!.click();
      await vi.advanceTimersByTimeAsync(1);
      const offer = document.querySelector<HTMLElement>(".am-notice")!;
      expect(offer.hidden).toBe(false);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(offer.hidden).toBe(true);
    } finally {
      vi.useRealTimers();
    }
    boundary.openRelative.mockRejectedValueOnce(needsFolder);
    document.querySelector<HTMLAnchorElement>('.doc a[href^="../"]')!.click();
    await vi.waitFor(() => expect(document.querySelector<HTMLElement>(".am-notice")!.hidden).toBe(false));
    expect(document.querySelector<HTMLElement>(".am-notice")!.textContent).toContain("Choose the folder that holds this document");
  });

  it("a folder offer follows the captured document's current binding after Save As", async () => {
    await openGuide();
    const needsFolder = Object.assign(new Error("Local links resolve inside a folder you choose. Choose the folder that holds this document to follow them."), { name: "NeedsFolder" });
    boundary.openRelative.mockRejectedValueOnce(needsFolder);
    document.querySelector<HTMLAnchorElement>('.doc a[href^="../"]')!.click();
    const offer = document.querySelector<HTMLElement>(".am-notice")!;
    await vi.waitFor(() => expect(offer.hidden).toBe(false));
    let releasePick!: (id: string | null) => void;
    boundary.addProject.mockReturnValueOnce(new Promise(resolve => { releasePick = resolve; }));
    offer.querySelector<HTMLButtonElement>(".am-notice-action")!.click();
    await vi.waitFor(() => expect(boundary.addProject).toHaveBeenCalled());
    // Save As rebinds the still-open source document to a new token while the picker is open.
    boundary.saveDocumentAs.mockResolvedValueOnce({
      outcome: "saved", token: "9".repeat(32), generation: 1, name: "guide.md", path: "C:\\new\\guide.md", dir: "C:\\new",
      encoding: "utf-8", eol: "lf",
    });
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "s", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(boundary.saveDocumentAs).toHaveBeenCalled());
    boundary.openRelative.mockResolvedValueOnce(batch("next.md", "Next page", "b".repeat(32)));
    releasePick("p2");
    await vi.waitFor(() => expect(shown()).toBe("Next page"));
    expect(boundary.openRelative).toHaveBeenLastCalledWith("9".repeat(32), "../docs/next.md#part");
  });

  it("a folder offer whose link target is missing does not record a false Back entry", async () => {
    await openGuide();
    const needsFolder = Object.assign(new Error("Local links resolve inside a folder you choose. Choose the folder that holds this document to follow them."), { name: "NeedsFolder" });
    boundary.openRelative.mockRejectedValueOnce(needsFolder);
    document.querySelector<HTMLAnchorElement>('.doc a[href^="../"]')!.click();
    const offer = document.querySelector<HTMLElement>(".am-notice")!;
    await vi.waitFor(() => expect(offer.hidden).toBe(false));
    boundary.open.mockResolvedValueOnce(batch("other.md", "Other page", "f".repeat(32)));
    document.getElementById("reader-open")!.click();
    await vi.waitFor(() => expect(shown()).toBe("Other page"));
    boundary.addProject.mockResolvedValueOnce("p1");
    boundary.openRelative.mockResolvedValueOnce({ documents: [], errors: [{ name: "next.md", message: "This linked file does not exist." }], canceled: false });
    offer.querySelector<HTMLButtonElement>(".am-notice-action")!.click();
    await vi.waitFor(() => expect(document.getElementById("reader-notice")!.textContent).toContain("next.md"));
    expect(activeTab()).toBe("other.md");
    alt("ArrowLeft");
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(activeTab()).toBe("other.md");
    expect(shown()).toBe("Other page");
  });

  it("a relative link that resolves after a newer navigation opens passively and adds no history", async () => {
    await openGuide();
    let resolveLink!: (value: OpenBatch) => void;
    boundary.openRelative.mockReturnValueOnce(new Promise<OpenBatch>(resolve => { resolveLink = resolve; }));
    document.querySelector<HTMLAnchorElement>('.doc a[href^="../"]')!.click();
    await vi.waitFor(() => expect(boundary.openRelative).toHaveBeenCalledOnce());
    boundary.open.mockResolvedValueOnce(batch("other.md", "Other page", "f".repeat(32)));
    document.getElementById("reader-open")!.click();
    await vi.waitFor(() => expect(shown()).toBe("Other page"));
    resolveLink(batch("next.md", "Next page", "b".repeat(32)));
    await vi.waitFor(() => expect(tabTexts()).toEqual(["guide.md", "other.md", "next.md"]));
    expect(activeTab()).toBe("other.md");
    alt("ArrowLeft");
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(activeTab()).toBe("other.md");
  });

  it("a folder grant from the command palette announces the library change and retries failed local images", async () => {
    boundary.readAsset.mockRejectedValueOnce(new Error("not-local")).mockResolvedValueOnce(new Uint8Array([137, 80, 78, 71]).buffer);
    boundary.open.mockResolvedValueOnce(batch("pic.md", "Pic ![](img/pic.png)", "c".repeat(32)));
    document.getElementById("reader-open")!.click();
    await vi.waitFor(() => expect(document.querySelector(".doc img")?.getAttribute("alt")).toBe("img/pic.png could not be loaded"));
    const { runCommand } = await import("../src/desktop/commands");
    boundary.addProject.mockResolvedValueOnce("p1");
    expect(runCommand("library.addProject")).toBe(true);
    await vi.waitFor(() => expect(document.querySelector<HTMLImageElement>(".doc img")?.getAttribute("src")).toBe("blob:local-image"));
    expect(boundary.addProject).toHaveBeenCalledOnce();
  });

  it("a failed local image retries when the library changes (folder grant from the panel or palette)", async () => {
    boundary.readAsset.mockRejectedValueOnce(new Error("not-local"));
    boundary.open.mockResolvedValueOnce(batch("pic.md", "Pic ![](img/pic.png)", "c".repeat(32)));
    document.getElementById("reader-open")!.click();
    await vi.waitFor(() => expect(document.querySelector(".doc img")?.getAttribute("alt")).toBe("img/pic.png could not be loaded"));
    expect(boundary.readAsset).toHaveBeenCalledTimes(1);
    boundary.readAsset.mockResolvedValueOnce(new Uint8Array([137, 80, 78, 71]).buffer);
    window.dispatchEvent(new Event("mdviewer:library-changed"));
    await vi.waitFor(() => expect(document.querySelector<HTMLImageElement>(".doc img")?.getAttribute("src")).toBe("blob:local-image"));
    expect(boundary.readAsset).toHaveBeenCalledTimes(2);
    expect(boundary.readAsset).toHaveBeenLastCalledWith("c".repeat(32), "img/pic.png");
  });

  it("a relative link in a document with no file binding explains itself and asks the host nothing", async () => {
    boundary.open.mockResolvedValueOnce({
      documents: [{ name: "pasted.md", text: "Loose [next](next.md)", bytes: 21, token: null }], errors: [], canceled: false,
    } satisfies OpenBatch);
    document.getElementById("reader-open")!.click();
    await vi.waitFor(() => expect(shown()).toContain("Loose"));
    document.querySelector<HTMLAnchorElement>('.doc a[href="next.md"]')!.click();
    await vi.waitFor(() => expect(document.getElementById("reader-notice")!.textContent)
      .toBe("Local links open for documents opened from their file (Open, or drop the file)."));
    expect(boundary.openRelative).not.toHaveBeenCalled();
    expect(shown()).toContain("Loose");
    expect(tabTexts()).toEqual(["pasted.md"]);
  });

  it("the sanitizer keeps only relative image references, inert", () => {
    const out = sanitizeRenderedHtml('<img src="a/b.png"><img src="https://x.test/t.png"><img src="/abs.png"><img src="file:///C:/x.png">').html;
    const doc = new DOMParser().parseFromString(out, "text/html");
    const images = [...doc.querySelectorAll("img")];
    expect(images.map(image => image.getAttribute("src"))).toEqual([null, null, null, null]);
    expect(images.map(image => image.getAttribute("data-local-src"))).toEqual(["a/b.png", null, null, null]);
  });

  it("does not count a kept relative image as blocked, but counts remote images and script once each", () => {
    const relative = sanitizeRenderedHtml('<img src="img/fig1.png" alt="figure">');
    const relativeDoc = new DOMParser().parseFromString(relative.html, "text/html");
    expect(relativeDoc.querySelector("img")?.getAttribute("data-local-src")).toBe("img/fig1.png");
    expect(relativeDoc.querySelector("img")?.getAttribute("src")).toBeNull();
    expect(relative.removedCount).toBe(0);
    expect(sanitizeRenderedHtml('<img src="https://x.test/t.png">').removedCount).toBe(1);
    expect(sanitizeRenderedHtml("<p>hi</p><script>alert(1)</script>").removedCount).toBe(1);
    expect(sanitizeRenderedHtml('<p>hi</p><script>alert(1)</script><img src="https://x.test/t.png"><img src="img/fig1.png">').removedCount).toBe(2);
  });
});
