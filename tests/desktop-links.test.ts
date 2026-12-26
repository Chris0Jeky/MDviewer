import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenBatch } from "../src/desktop/native";
import { sanitizeRenderedHtml } from "../src/render/sanitize";
import { activeTab, tabTexts } from "./helpers/desktopTabs";

// The real desktop entry; the host and the layout-dependent render are stubbed.
const boundary = vi.hoisted(() => ({
  open: vi.fn(), pending: vi.fn(), render: vi.fn(), openRelative: vi.fn(), readAsset: vi.fn(), external: vi.fn(), addProject: vi.fn(),
  saveDocumentAs: vi.fn(),
}));
vi.mock("../src/desktop/native", () => ({ native: {
  available: true, open: boundary.open, takePending: boundary.pending, external: boundary.external,
  openRelative: boundary.openRelative, readAsset: boundary.readAsset, releaseDocument: vi.fn(async () => {}),
  saveDocumentAs: boundary.saveDocumentAs,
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

  it("a failed readAsset leaves the image inert with alt text naming the source, and keeps an authored alt", async () => {
    boundary.readAsset.mockRejectedValue(new Error("not found"));
    boundary.open.mockResolvedValueOnce(batch("pic.md", "Pic ![](img/missing.png) ![](img/also.webp)", "c".repeat(32)));
    document.getElementById("reader-open")!.click();
    await vi.waitFor(() => expect(document.querySelectorAll(".doc img[alt]").length).toBe(2));
    const images = [...document.querySelectorAll<HTMLImageElement>(".doc img")];
    expect(images.map(image => image.alt)).toEqual(["img/missing.png could not be loaded", "img/also.webp could not be loaded"]);
    expect(images.map(image => image.getAttribute("src"))).toEqual([null, null]);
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
