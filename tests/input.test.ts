import { describe, it, expect, vi } from "vitest";
import {
  MD_EXTENSIONS,
  SIZE_SOFT_BYTES,
  SIZE_HARD_BYTES,
  isMarkdownFile,
  classifyFiles,
  openMarkdown,
  installInputHandlers,
} from "../src/app/input";
import { DocStore } from "../src/app/state";
import { IDS } from "../src/app/dom";
import { encodeRaw } from "../src/desktop/hosts/codec";

/** Build a File with a given name, type, and byte length. */
function fileOf(name: string, type: string, bytes = 16): File {
  return new File([new Uint8Array(bytes)], name, { type });
}

describe("input: constants", () => {
  it("MD_EXTENSIONS contains .md and .markdown", () => {
    expect(MD_EXTENSIONS).toContain(".md");
    expect(MD_EXTENSIONS).toContain(".markdown");
  });

  it("size guards are ordered soft < hard and in the documented range", () => {
    expect(SIZE_SOFT_BYTES).toBeGreaterThan(0);
    expect(SIZE_HARD_BYTES).toBeGreaterThan(SIZE_SOFT_BYTES);
    expect(SIZE_SOFT_BYTES).toBeLessThanOrEqual(5_000_000);
    expect(SIZE_HARD_BYTES).toBeGreaterThanOrEqual(10_000_000);
  });

  it("pins the soft gate where the measured wait stops being negligible", () => {
    // docs/PERF_BUDGET.md: 250 kB paginates in ~7-11 s, 500 kB in ~25 s on
    // the reference machine. Move this only with a re-measured ladder.
    expect(SIZE_SOFT_BYTES).toBe(250_000);
  });
});

describe("input: isMarkdownFile", () => {
  it("accepts .md and .markdown by extension regardless of MIME", () => {
    expect(isMarkdownFile("notes.md", "")).toBe(true);
    expect(isMarkdownFile("paper.markdown", "application/octet-stream")).toBe(true);
    expect(isMarkdownFile("UPPER.MD", "")).toBe(true);
  });

  it("accepts a text/markdown MIME even with an odd name", () => {
    expect(isMarkdownFile("download", "text/markdown")).toBe(true);
  });

  it("accepts the version 1 data documents (READABLE_DATA.md)", () => {
    expect(isMarkdownFile("data.json", "application/json")).toBe(true);
    expect(isMarkdownFile("log.jsonl", "")).toBe(true);
    expect(isMarkdownFile("notes.txt", "text/plain")).toBe(true);
    expect(isMarkdownFile("app.ts", "text/plain")).toBe(true);
    expect(isMarkdownFile("fix.patch", "")).toBe(true);
    expect(isMarkdownFile("page.html", "text/html")).toBe(true);
    expect(isMarkdownFile("feed.xml", "application/xml")).toBe(true);
    expect(isMarkdownFile("movie.srt", "")).toBe(true);
    expect(isMarkdownFile("movie.vtt", "text/vtt")).toBe(true);
    expect(isMarkdownFile("demo.ipynb", "")).toBe(true);
    expect(isMarkdownFile("config.ini", "text/plain")).toBe(true);
    expect(isMarkdownFile("service.conf", "")).toBe(true);
    expect(isMarkdownFile("app.properties", "text/plain")).toBe(true);
    expect(isMarkdownFile(".env", "text/plain")).toBe(true);
  });

  it("rejects non-markdown extensions with non-markdown MIME", () => {
    expect(isMarkdownFile("photo.png", "image/png")).toBe(false);
    expect(isMarkdownFile("design.svg", "image/svg+xml")).toBe(false); // not a readable data format
    expect(isMarkdownFile("archive.md.zip", "application/zip")).toBe(false);
  });
});

describe("input: classifyFiles", () => {
  it("splits accepted markdown from rejected files", () => {
    const files = [
      fileOf("a.md", "text/markdown"),
      fileOf("b.markdown", ""),
      fileOf("c.png", "image/png"),
      fileOf("d.txt", "text/plain"),
      fileOf("e.xml", "application/xml"),
      fileOf("f.srt", ""),
      fileOf("h.ipynb", ""),
      fileOf("g.ini", "text/plain"),
      fileOf("i.env", "text/plain"),
      fileOf("j.svg", "image/svg+xml"),
    ];
    const { accept, reject } = classifyFiles(files);
    expect(accept.map((f) => f.name)).toEqual(["a.md", "b.markdown", "d.txt", "e.xml", "f.srt", "h.ipynb", "g.ini", "i.env"]);
    expect(reject).toContain("c.png");
    expect(reject).toContain("j.svg");
  });

  it("returns empty arrays for an empty input", () => {
    const { accept, reject } = classifyFiles([]);
    expect(accept).toEqual([]);
    expect(reject).toEqual([]);
  });
});

describe("input: openMarkdown", () => {
  it("returns a Doc carrying the normalized text and a derived display name", async () => {
    const doc = await openMarkdown("# Hello", "hello.md");
    expect(doc.text).toBe("# Hello");
    expect(doc.name).toContain("hello");
    // The id is intentionally empty here — DocStore.add assigns the real id on insert.
    expect(typeof doc.id).toBe("string");
  });

  it("normalizes CRLF/CR line endings to LF", async () => {
    const doc = await openMarkdown("a\r\nb\rc", "x.md");
    expect(doc.text).toBe("a\nb\nc");
  });

  it("derives a basename from a path-like filename", async () => {
    const doc = await openMarkdown("text", "C:/some/dir/Paper.md");
    expect(doc.name).toBe("Paper.md");
  });
});

/**
 * jsdom (25) does not implement DataTransfer/ClipboardEvent.clipboardData, so we build
 * a minimal duck-typed transfer object and attach it to a plain Event. The handlers in
 * input.ts only read `.getData`, `.types`, `.items`, and `.files`.
 */
function fakeClipboardEvent(text: string): Event {
  const evt = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(evt, "clipboardData", {
    value: { getData: (type: string) => (type === "text/plain" ? text : "") },
  });
  return evt;
}

function fakeFileDrop(files: File[]): Event {
  const evt = new Event("drop", { bubbles: true, cancelable: true });
  const items = files.map((f) => ({ kind: "file" as const, getAsFile: () => f }));
  Object.defineProperty(evt, "dataTransfer", {
    value: {
      types: ["Files"],
      files,
      items,
      dropEffect: "none",
    },
  });
  return evt;
}

describe("input: installInputHandlers", () => {
  it("returns an uninstall function and wires handlers without throwing", () => {
    const store = new DocStore();
    const uninstall = installInputHandlers(store, {
      onReject: vi.fn(),
      onLargeFile: vi.fn(async () => true),
    });
    expect(typeof uninstall).toBe("function");
    expect(() => uninstall()).not.toThrow();
  });

  it("routes pasted markdown text into the store as a new active doc", async () => {
    const store = new DocStore();
    const onReject = vi.fn();
    const uninstall = installInputHandlers(store, {
      onReject,
      onLargeFile: async () => true,
    });

    window.dispatchEvent(fakeClipboardEvent("# Pasted Title\n\nbody"));
    await new Promise((r) => setTimeout(r, 0)); // let the async open settle

    expect(store.openDocs.length).toBeGreaterThanOrEqual(1);
    expect(store.active?.text ?? "").toContain("Pasted Title");
    expect(onReject).not.toHaveBeenCalled();
    uninstall();
  });

  it("ignores an empty/whitespace-only paste", async () => {
    const store = new DocStore();
    const uninstall = installInputHandlers(store, {
      onReject: vi.fn(),
      onLargeFile: async () => true,
    });
    window.dispatchEvent(fakeClipboardEvent("   \n\t  "));
    await new Promise((r) => setTimeout(r, 0));
    expect(store.openDocs.length).toBe(0);
    uninstall();
  });

  it("confirms a window paste over the soft gate and opens on accept", async () => {
    const store = new DocStore();
    const onLargeFile = vi.fn(async () => true);
    const uninstall = installInputHandlers(store, {
      onReject: vi.fn(),
      onLargeFile,
    });
    window.dispatchEvent(fakeClipboardEvent("x".repeat(SIZE_SOFT_BYTES + 1)));
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    expect(onLargeFile).toHaveBeenCalledTimes(1);
    expect(store.openDocs.length).toBe(1);
    uninstall();
  });

  it("drops a window paste over the soft gate on decline", async () => {
    const store = new DocStore();
    const onReject = vi.fn();
    const uninstall = installInputHandlers(store, {
      onReject,
      onLargeFile: async () => false,
    });
    window.dispatchEvent(fakeClipboardEvent("x".repeat(SIZE_SOFT_BYTES + 1)));
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    expect(store.openDocs.length).toBe(0);
    expect(onReject).not.toHaveBeenCalled();
    uninstall();
  });

  it("refuses a window paste over the hard cap with a size notice", async () => {
    const store = new DocStore();
    const onLargeFile = vi.fn(async () => true);
    const onTooLarge = vi.fn();
    const uninstall = installInputHandlers(store, {
      onReject: vi.fn(),
      onLargeFile,
      onTooLarge,
    });
    window.dispatchEvent(fakeClipboardEvent("x".repeat(SIZE_HARD_BYTES + 1)));
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    expect(onLargeFile).not.toHaveBeenCalled();
    expect(onTooLarge).toHaveBeenCalledWith("Pasted.md");
    expect(store.openDocs.length).toBe(0);
    uninstall();
  });

  it("invokes onReject when a dropped file is not markdown", async () => {
    const store = new DocStore();
    const onReject = vi.fn();
    const uninstall = installInputHandlers(store, {
      onReject,
      onLargeFile: async () => true,
    });

    window.dispatchEvent(fakeFileDrop([fileOf("image.png", "image/png")]));
    await new Promise((r) => setTimeout(r, 0));

    expect(onReject).toHaveBeenCalled();
    expect(store.openDocs.length).toBe(0);
    uninstall();
  });

  it("drops a declined over-gate markdown file without a file-type rejection", async () => {
    const store = new DocStore();
    const onReject = vi.fn();
    const onTooLarge = vi.fn();
    const onLargeFile = vi.fn(async () => false);
    const uninstall = installInputHandlers(store, { onReject, onLargeFile, onTooLarge });

    const big = new File(["x"], "big.md", { type: "text/markdown" });
    Object.defineProperty(big, "size", { value: SIZE_SOFT_BYTES + 1 });
    window.dispatchEvent(fakeFileDrop([big]));
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));

    expect(onLargeFile).toHaveBeenCalledTimes(1);
    expect(store.openDocs.length).toBe(0);
    expect(onReject).not.toHaveBeenCalled();
    expect(onTooLarge).not.toHaveBeenCalled();
    uninstall();
  });

  it("reports a hard-cap refusal with the type rejections of the same drop, in one call", async () => {
    const store = new DocStore();
    const onReject = vi.fn();
    const onTooLarge = vi.fn();
    const onLargeFile = vi.fn(async () => true);
    const uninstall = installInputHandlers(store, { onReject, onLargeFile, onTooLarge });

    const huge = new File(["x"], "huge.md", { type: "text/markdown" });
    Object.defineProperty(huge, "size", { value: SIZE_HARD_BYTES + 1 });
    const png = fileOf("image.png", "image/png");
    window.dispatchEvent(fakeFileDrop([huge, png]));
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));

    expect(onLargeFile).not.toHaveBeenCalled();
    expect(onTooLarge).not.toHaveBeenCalled();
    expect(onReject).toHaveBeenCalledTimes(1);
    expect(onReject).toHaveBeenCalledWith(["image.png"], ["huge.md"], [], []);
    expect(store.openDocs.length).toBe(0);
    uninstall();
  });

  it.each(["drop", "picker"])("separates unreadable Markdown from type and size refusals via %s", async (path) => {
    const store = new DocStore();
    const onReject = vi.fn();
    const input = document.createElement("input");
    input.id = IDS.fileInput;
    document.body.append(input);
    const uninstall = installInputHandlers(store, { onReject, onLargeFile: async () => true });
    try {
      const broken = new File(["x"], "broken.md", { type: "text/markdown" });
      Object.defineProperty(broken, "arrayBuffer", { value: async () => { throw new Error("Read failed"); } });
      const valid = new File(["# Valid"], "valid.md", { type: "text/markdown" });
      const huge = new File(["x"], "huge.md", { type: "text/markdown" });
      Object.defineProperty(huge, "size", { value: SIZE_HARD_BYTES + 1 });
      const files = [valid, broken, huge, fileOf("image.png", "image/png")];
      if (path === "drop") window.dispatchEvent(fakeFileDrop(files));
      else {
        Object.defineProperty(input, "files", { value: files });
        input.dispatchEvent(new Event("change"));
      }
      await vi.waitFor(() => expect(store.active?.name).toBe("valid.md"));
      expect(onReject).toHaveBeenCalledTimes(1);
      expect(onReject).toHaveBeenCalledWith(["image.png"], ["huge.md"], ["broken.md"], []);
      expect(store.openDocs).toHaveLength(1);
    } finally { uninstall(); input.remove(); }
  });

  it.each(["drop", "picker"])("opens UTF-16 text and refuses a file in another encoding via %s", async (path) => {
    const store = new DocStore();
    const onReject = vi.fn();
    const input = document.createElement("input");
    input.id = IDS.fileInput;
    document.body.append(input);
    const uninstall = installInputHandlers(store, { onReject, onLargeFile: async () => true });
    try {
      const text = "# Café\r\n\r\n10 €\r\n";
      const plain = "# Café\n\n10 €\n";
      const files = [
        // What Windows PowerShell 5 writes for `>`.
        new File([encodeRaw(text, "utf-16le") as BlobPart], "powershell.txt"),
        new File([encodeRaw(text, "utf-16be") as BlobPart], "big-endian.md"),
        new File([encodeRaw(text, "utf-8-bom") as BlobPart], "bom.md"),
        new File([encodeRaw(text, "utf-8") as BlobPart], "plain.md"),
        // Windows-1252, as Excel writes a plain CSV: é is the single byte E9.
        new File([new Uint8Array([0x63, 0x61, 0x66, 0xe9, 0x2c, 0x31, 0x0a])], "excel.csv"),
      ];
      if (path === "drop") window.dispatchEvent(fakeFileDrop(files));
      else {
        Object.defineProperty(input, "files", { value: files });
        input.dispatchEvent(new Event("change"));
      }
      await vi.waitFor(() => expect(store.openDocs).toHaveLength(4));
      expect(store.openDocs.map(doc => [doc.name, doc.text])).toEqual([
        ["powershell.txt", plain], ["big-endian.md", plain], ["bom.md", plain], ["plain.md", plain],
      ]);
      expect(onReject.mock.calls).toEqual([[[], [], [], ["excel.csv"]]]);
    } finally { uninstall(); input.remove(); }
  });

  it("opens a dropped markdown file into the store", async () => {
    const store = new DocStore();
    const onReject = vi.fn();
    const uninstall = installInputHandlers(store, {
      onReject,
      onLargeFile: async () => true,
    });

    const md = new File(["# Dropped\n\nhi"], "dropped.md", { type: "text/markdown" });
    window.dispatchEvent(fakeFileDrop([md]));
    // The read path is async (classify -> file.arrayBuffer -> openMarkdown -> store.add).
    await vi.waitFor(() => expect(store.openDocs.length).toBe(1));

    expect(store.openDocs.length).toBe(1);
    expect(store.active?.name).toBe("dropped.md");
    expect(store.active?.text ?? "").toContain("Dropped");
    expect(onReject).not.toHaveBeenCalled();
    uninstall();
  });
});
