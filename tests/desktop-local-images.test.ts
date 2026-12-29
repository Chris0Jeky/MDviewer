import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LocalImages } from "../src/desktop/localImages";
import { localImageType } from "../src/render/localImageType";

// The one loader the reader and the paginated workspace share (S6): it reads only typed relative
// images, through the host's scoped read, and bounds what one owner holds.
let created = 0;
const revoked: string[] = [];
beforeEach(() => {
  created = 0;
  revoked.length = 0;
  vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:image-${++created}`);
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(url => { revoked.push(url); });
});
afterEach(() => vi.restoreAllMocks());

function page(...sources: string[]): HTMLElement {
  const root = document.createElement("div");
  for (const src of sources) {
    const image = document.createElement("img");
    image.dataset.localSrc = src;
    root.append(image);
  }
  return root;
}
const images = (root: HTMLElement) => [...root.querySelectorAll("img")];

describe("LocalImages", () => {
  it("reads typed images once per document and reference, and leaves other files inert", async () => {
    const read = vi.fn(async () => new ArrayBuffer(4));
    const loader = new LocalImages(read);
    const root = page("a.png", "notes.txt", "a.png", "b.svg?v=1");
    await loader.fill(root, "doc1");
    expect(read.mock.calls).toEqual([["doc1", "a.png"], ["doc1", "b.svg?v=1"]]);
    expect(images(root).map(image => image.getAttribute("src"))).toEqual(["blob:image-1", null, "blob:image-1", "blob:image-2"]);
    await loader.fill(page("a.png"), "doc2"); // another document's folder is another read
    expect(read).toHaveBeenLastCalledWith("doc2", "a.png");
    expect(localImageType("photo.JPEG#x")).toBe("image/jpeg");
    expect(localImageType("script.js")).toBeUndefined();
  });

  it("remembers a failed read until failures are forgotten, and explains it in the alt text", async () => {
    const read = vi.fn(async () => { throw new Error("not-found"); });
    const loader = new LocalImages(read);
    const root = page("gone.png");
    await loader.fill(root, "doc");
    await loader.fill(root, "doc");
    expect(read).toHaveBeenCalledTimes(1);
    expect(images(root)[0]!.alt).toBe("gone.png could not be loaded");
    expect(LocalImages.hasUnloaded(root)).toBe(true);
    loader.forgetFailures();
    await loader.fill(root, "doc");
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("shows in the text what is missing, once, and takes it back when the image loads", async () => {
    let gone = true;
    const loader = new LocalImages(async (_token, src) => {
      if (gone && src !== "here.png") throw new Error("not-found");
      return new ArrayBuffer(1);
    });
    const root = page("here.png", "gone.png", "photo.avif", "scan.bmp");
    images(root)[2]!.alt = "The harbour";
    const words = () => [...root.querySelectorAll(".missing-image")].map(mark => mark.textContent);
    await loader.fill(root, "doc");
    await loader.fill(root, "doc"); // Edit fills the blocks it kept again
    expect(words()).toEqual([
      "gone.png could not be loaded", "The harbour (photo.avif is not a type of image shown here)", "scan.bmp is not a type of image shown here",
    ]);
    expect(images(root).map(image => image.hidden)).toEqual([false, true, true, true]);
    expect(images(root)[2]!.alt).toBe("The harbour");
    gone = false;
    loader.forgetFailures();
    await loader.fill(root, "doc");
    expect(words()).toHaveLength(2);
    expect(images(root).map(image => image.hidden)).toEqual([false, false, true, true]);
    expect(images(root).map(image => image.alt)).toEqual(["", "", "The harbour", "scan.bmp is not a type of image shown here"]); // not "could not be loaded"
  });

  it("keeps a heading's words for its contents entry and page header", async () => {
    const root = document.createElement("div");
    root.innerHTML = '<h1><img data-local-src="logo.png"> Title</h1>';
    await new LocalImages(async () => { throw new Error("not-found"); }).fill(root, "doc");
    expect(root.textContent).toBe(" Title");
    expect(images(root)[0]!.alt).toBe("logo.png could not be loaded");
    expect(images(root)[0]!.hidden).toBe(false);
    await new LocalImages(async () => new ArrayBuffer(1)).fill(root, "doc");
    expect(images(root)[0]!.alt).toBe("");
  });

  it("names a missing image by its file when its path is long, and never at any length", async () => {
    const root = page(`${"deep/".repeat(50)}my%20plan.png?${"v/".repeat(200)}`, `a/${"x".repeat(5_000)}.png`, `data.${"y".repeat(5_000)}/`, "pictures/plan.png");
    await new LocalImages(async () => { throw new Error("not-found"); }).fill(root, "doc");
    const words = [...root.querySelectorAll(".missing-image")].map(mark => mark.textContent);
    expect(words[0]).toBe("my plan.png could not be loaded");
    expect(words[1]).toBe(`${"x".repeat(100)}… could not be loaded`);
    expect(words[2]!.length).toBeLessThan(150);
    expect(words[3]).toBe("pictures/plan.png could not be loaded");
    expect(images(root).every(image => image.alt.length < 150)).toBe(true);
  });

  it("hides the image behind the words even when the document gives it a display of its own", async () => {
    const style = document.createElement("style");
    style.textContent = readFileSync("src/styles/document.css", "utf8");
    document.head.append(style);
    const root = page("gone.png");
    root.className = "doc";
    images(root)[0]!.style.display = "block";
    document.body.append(root);
    await new LocalImages(async () => { throw new Error("not-found"); }).fill(root, "doc");
    expect(getComputedStyle(images(root)[0]!).display).toBe("none");
    style.remove();
    root.remove();
  });

  it("caps how many images one owner holds", async () => {
    const loader = new LocalImages(async () => new ArrayBuffer(1), 2);
    const root = page("1.png", "2.png", "3.png");
    await loader.fill(root, "doc");
    expect(images(root).map(image => image.getAttribute("src"))).toEqual(["blob:image-1", "blob:image-2", null]);
    expect(images(root)[2]!.alt).toBe("3.png was not loaded: this document shows too many local images");
  });

  it("caps the bytes one owner holds, never overshooting with the last image", async () => {
    const read = vi.fn(async () => new ArrayBuffer(6));
    const loader = new LocalImages(read, 100, 10);
    const root = page("1.png", "2.png");
    await loader.fill(root, "doc");
    // 6 + 6 would pass the 10-byte budget: the second is refused after its read, before any URL.
    expect(read).toHaveBeenCalledTimes(2);
    expect(images(root).map(image => image.getAttribute("src"))).toEqual(["blob:image-1", null]);
    expect(images(root)[1]!.alt).toBe("2.png was not loaded: this document shows too many local images");
    expect(created).toBe(1);
    // An image that still fits the rest of the budget loads.
    read.mockResolvedValueOnce(new ArrayBuffer(4));
    await loader.fill(page("3.png"), "doc");
    expect(created).toBe(2);
  });

  it("stops touching the page once a newer render owns it", async () => {
    let stale = false;
    const loader = new LocalImages(async () => { stale = true; return new ArrayBuffer(1); });
    const root = page("1.png", "2.png");
    await loader.fill(root, "doc", () => stale);
    expect(images(root).every(image => !image.hasAttribute("src"))).toBe(true);
    expect(created).toBe(0);
  });

  it("reads its images again on reload: only what changed on disk gets another URL", async () => {
    const files: Record<string, string | undefined> = { "same.png": "same", "new.png": "old", "gone.png": "here", "back.png": undefined, "held.png": "good", "never.png": "!" };
    const read = vi.fn(async (_token: string, src: string) => {
      if (files[src] === undefined) throw new Error("missing");
      if (files[src] === "!") throw "unreadable"; // the Windows host rejects with the code itself
      return new TextEncoder().encode(files[src]).buffer as ArrayBuffer;
    });
    const loader = new LocalImages(read);
    const root = page("same.png", "new.png", "gone.png", "back.png", "held.png", "never.png");
    const sources = () => images(root).map(image => image.getAttribute("src"));
    await loader.fill(root, "doc");
    expect(sources()).toEqual(["blob:image-1", "blob:image-2", "blob:image-3", null, "blob:image-4", null]);
    expect(await loader.reload("doc"), "nothing changed").toEqual({ changed: false, unread: [] });
    expect(await loader.reload("other"), "another document's images").toEqual({ changed: false, unread: [] });
    Object.assign(files, { "new.png": "new", "gone.png": undefined, "back.png": "back", "held.png": "!" });
    // A picture that a program is writing or that is out of reach for now stays; only a deleted one goes.
    expect(await loader.reload("doc")).toEqual({ changed: true, unread: ["held.png"] });
    await loader.fill(root, "doc");
    expect(sources()).toEqual(["blob:image-1", "blob:image-5", null, "blob:image-6", "blob:image-4", null]);
    expect([...root.querySelectorAll(".missing-image")].map(mark => mark.textContent)).toEqual(["gone.png could not be loaded", "never.png could not be loaded"]);
    expect(images(root).map(image => image.hidden)).toEqual([false, false, true, false, false, true]);
    files["held.png"] = "good";
    expect(await loader.reload("doc"), "read again, and it is the same").toEqual({ changed: false, unread: [] });
    expect([...revoked].sort(), "only what no reload replaced is still held").toEqual(["blob:image-2", "blob:image-3"]);
    loader.release();
    expect([...revoked].sort()).toEqual([1, 2, 3, 4, 5, 6].map(n => `blob:image-${n}`));
  });

  it("holds no more bytes after reloads than one owner may", async () => {
    let size = 4;
    const loader = new LocalImages(async () => new ArrayBuffer(size), 100, 10);
    const root = page("1.png");
    await loader.fill(root, "doc");
    for (size of [8, 4, 9]) expect((await loader.reload("doc")).changed).toBe(true); // each replaces the last
    size = 11;
    expect((await loader.reload("doc")).changed).toBe(true);
    await loader.fill(root, "doc");
    expect(images(root)[0]!.getAttribute("src")).toBeNull();
    expect(images(root)[0]!.alt).toBe("1.png was not loaded: this document shows too many local images");
  });

  it("keeps nothing from a reload that a release overtook", async () => {
    let finish = (): void => {};
    const loader = new LocalImages(async () => new ArrayBuffer(1));
    await loader.fill(page("1.png"), "doc");
    Object.assign(loader, { read: () => new Promise<ArrayBuffer>(resolve => { finish = () => resolve(new ArrayBuffer(2)); }) });
    const reloading = loader.reload("doc");
    loader.release();
    finish();
    expect((await reloading).changed).toBe(false);
    expect(created).toBe(1);
  });

  it("revokes every URL it made on release", async () => {
    const loader = new LocalImages(async () => new ArrayBuffer(1));
    await loader.fill(page("1.png", "2.png"), "doc");
    loader.release();
    expect(revoked).toEqual(["blob:image-1", "blob:image-2"]);
  });
});
