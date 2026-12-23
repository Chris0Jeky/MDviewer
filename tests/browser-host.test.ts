import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Host } from "../src/desktop/native";

/**
 * The browser host (web parity W1) against in-memory file handles shaped like the File System
 * Access API. The Playwright suite `tests/webhost-e2e/` repeats the save path on real Chromium
 * handles; this file pins the decisions: what is compared before a write, what is refused, and
 * that bytes round-trip exactly.
 */
class FakeHandle {
  readonly kind = "file";
  modified = 1_000;
  exists = true;
  writes = 0;
  constructor(public name: string, public bytes: Uint8Array) {}
  /** Make the next N `getFile().arrayBuffer()` reads fail like a temporarily locked file. */
  failReads = 0;
  async getFile(): Promise<File> {
    if (!this.exists) throw new DOMException("gone", "NotFoundError");
    const file = new File([this.bytes as Uint8Array<ArrayBuffer>], this.name, { lastModified: this.modified });
    if (this.failReads <= 0) return file;
    return {
      name: file.name,
      size: file.size,
      lastModified: file.lastModified,
      type: file.type,
      arrayBuffer: async () => {
        this.failReads -= 1;
        throw new DOMException("locked", "NotReadableError");
      },
    } as unknown as File;
  }
  async createWritable() {
    const chunks: Uint8Array[] = [];
    return {
      write: async (data: Uint8Array) => { chunks.push(data); },
      close: async () => {
        this.bytes = new Uint8Array(chunks.flatMap(chunk => Array.from(chunk)));
        this.exists = true;
        this.modified += 1;
        this.writes += 1;
      },
      abort: async () => undefined,
    };
  }
  async isSameEntry(other: unknown): Promise<boolean> { return other === this; }
  async queryPermission(): Promise<string> { return "granted"; }
  /** Another program writes the file. */
  outside(bytes: Uint8Array, keepTime = false): void { this.bytes = bytes; if (!keepTime) this.modified += 10; }
}

const utf16le = (text: string): Uint8Array => {
  const out = new Uint8Array(2 + text.length * 2);
  out.set([0xff, 0xfe]);
  for (let index = 0; index < text.length; index++) new DataView(out.buffer).setUint16(2 + index * 2, text.charCodeAt(index), true);
  return out;
};
const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

let host: Host;
let pick: FakeHandle[];
let saveTo: FakeHandle | null;

beforeEach(async () => {
  pick = [];
  saveTo = null;
  Object.assign(window, {
    showOpenFilePicker: vi.fn(async () => {
      if (!pick.length) throw new DOMException("canceled", "AbortError");
      return pick;
    }),
    showSaveFilePicker: vi.fn(async () => {
      if (!saveTo) throw new DOMException("canceled", "AbortError");
      return saveTo;
    }),
  });
  vi.resetModules();
  host = (await import("../src/desktop/hosts/browser")).browserHost;
});

async function open(handle: FakeHandle) {
  pick = [handle];
  const batch = await host.open();
  expect(batch.errors).toEqual([]);
  return batch.documents[0]!;
}

describe("browser host: open and save", () => {
  it("is available only with the picker API", async () => {
    expect(host.available).toBe(true);
    Object.assign(window, { showOpenFilePicker: undefined, showSaveFilePicker: undefined });
    vi.resetModules();
    const without = (await import("../src/desktop/hosts/browser")).browserHost;
    expect(without.available).toBe(false);
    expect(without.openDropped!([{ kind: "file", getAsFile: () => null, getAsFileSystemHandle: async () => null }] as unknown as DataTransferItemList)).toBeNull();
  });

  it("opens a picked file bound by token, with its encoding and line endings", async () => {
    const doc = await open(new FakeHandle("notes.md", utf16le("# Notes\r\n\r\nText.\r\n")));
    expect(doc).toMatchObject({ name: "notes.md", text: "# Notes\r\n\r\nText.\r\n", encoding: "utf-16le", eol: "crlf", path: "notes.md" });
    expect(doc.token).toMatch(/^[0-9a-f]{32}$/);
  });

  it("names the open document a picked file is already bound to, once per file and while it stays open", async () => {
    const notes = new FakeHandle("notes.md", utf8("# Notes\n"));
    const first = await open(notes);
    expect(first.bound).toBeUndefined();

    const again = await open(notes);
    expect(again).toMatchObject({ bound: first.token, text: "# Notes\n" });
    expect(again.token).not.toBe(first.token);
    expect((await open(new FakeHandle("notes.md", utf8("# Other\n")))).bound).toBeUndefined(); // same name, another file

    // One batch naming a file twice: the second says it is the first's.
    const other = new FakeHandle("other.md", utf8("# O\n"));
    pick = [other, other];
    const batch = await host.open();
    expect(batch.documents.map(doc => doc.bound)).toEqual([undefined, batch.documents[0]!.token]);

    // Once the first binding goes, the file is no longer bound to anything but its own.
    await host.releaseDocument!(first.token!);
    await host.releaseDocument!(again.token!);
    expect((await open(notes)).bound).toBeUndefined();
  });

  it("a handle with no identity to compare is never reported bound", async () => {
    const plain = new FakeHandle("plain.md", utf8("# P\n"));
    await open(plain);
    plain.isSameEntry = async () => { throw new TypeError("not supported"); };
    expect((await open(plain)).bound).toBeUndefined();
  });

  it("a canceled picker opens nothing", async () => {
    expect(await host.open()).toEqual({ documents: [], errors: [], canceled: true });
  });

  it("refuses unsupported types and over-limit files per file, opening the rest", async () => {
    pick = [new FakeHandle("a.exe", utf8("<p>")), new FakeHandle("b.md", utf8("# B\n")), new FakeHandle("c.md", new Uint8Array([0xc3, 0x28])),
      new FakeHandle("d.html", utf8("<p>Hi</p>")), new FakeHandle("e.ts", utf8("const n = 1;\n")), new FakeHandle("f.patch", utf8("--- a/a\n+++ b/a\n@@ -1 +1 @@\n-x\n+y\n"))];
    const batch = await host.open();
    expect(batch.documents.map(doc => doc.name)).toEqual(["b.md", "d.html", "e.ts", "f.patch"]);
    expect(batch.errors.map(error => error.name)).toEqual(["a.exe", "c.md"]);
    expect(batch.errors[0]!.message).toContain("source code, diff, XML, subtitle, notebook and config");
  });

  it("charges decoded UTF-8 bytes rather than raw bytes across a batch", async () => {
    const cjkUtf16 = (name: string, chars: number): FakeHandle => {
      const bytes = new Uint8Array(2 + chars * 2);
      bytes[0] = 0xff;
      bytes[1] = 0xfe;
      for (let index = 0; index < chars; index++) {
        bytes[2 + index * 2] = 0x00;
        bytes[3 + index * 2] = 0x4e; // U+4E00: 2 bytes in UTF-16LE, 3 bytes in UTF-8
      }
      return new FakeHandle(name, bytes);
    };
    // Raw totals are 17 MB (under 25 MB), but decoded UTF-8 totals 25.5 MB.
    pick = [cjkUtf16("first.md", 5_000_000), cjkUtf16("second.md", 3_500_000)];
    const batch = await host.open();
    expect(batch.documents.map(doc => doc.name)).toEqual(["first.md"]);
    expect(batch.errors.map(error => error.name)).toEqual(["second.md"]);
    expect(batch.errors[0]!.message).toContain("25 MB");
  });

  it("Save writes the editor's LF text back in the file's encoding and endings, byte for byte", async () => {
    const handle = new FakeHandle("notes.md", utf16le("# Notes\r\n\r\nText.\r\n"));
    const doc = await open(handle);
    const result = await host.saveDocument(doc.token!, 0, "# Notes\n\nText, edited.\n", false);
    expect(result).toMatchObject({ outcome: "saved", token: doc.token, generation: 1, encoding: "utf-16le", eol: "crlf" });
    expect(handle.bytes).toEqual(utf16le("# Notes\r\n\r\nText, edited.\r\n"));
    // The new bytes are the baseline: a second save does not see its own write as an outside change.
    expect(await host.saveDocument(doc.token!, 1, "# Notes\n", false)).toMatchObject({ outcome: "saved", generation: 2 });
  });

  it("refuses to write over an outside change, even one with the same size and time", async () => {
    const handle = new FakeHandle("notes.md", utf8("# Notes\n"));
    const doc = await open(handle);
    handle.outside(utf8("# Other\n"), true); // same length, same last-modified time
    expect(await host.saveDocument(doc.token!, 0, "# Mine\n", false)).toEqual({ outcome: "conflict", reason: "changed" });
    expect(new TextDecoder().decode(handle.bytes)).toBe("# Other\n");
    expect(handle.writes).toBe(0);
  });

  it("refuses a moved or deleted file and does not recreate it", async () => {
    const handle = new FakeHandle("notes.md", utf8("# Notes\n"));
    const doc = await open(handle);
    handle.exists = false;
    expect(await host.saveDocument(doc.token!, 0, "# Mine\n", false)).toEqual({ outcome: "conflict", reason: "missing" });
    expect(handle.writes).toBe(0);
  });

  it("fences stale generations, unknown tokens, mixed endings and concurrent saves", async () => {
    const handle = new FakeHandle("mixed.md", utf8("a\r\nb\n"));
    const doc = await open(handle);
    expect(await host.saveDocument(doc.token!, 5, "a\n", false)).toEqual({ outcome: "failed", code: "stale" });
    expect(await host.saveDocument("0".repeat(32), 0, "a\n", false)).toEqual({ outcome: "failed", code: "revoked" });
    expect(await host.saveDocument(doc.token!, 0, "a\nb\n", false)).toEqual({ outcome: "mixed-line-endings" });
    const [first, second] = await Promise.all([host.saveDocument(doc.token!, 0, "a\nb\nc\n", true), host.saveDocument(doc.token!, 0, "x\n", true)]);
    expect(first).toMatchObject({ outcome: "saved", eol: "lf" });
    expect(second).toEqual({ outcome: "failed", code: "busy" });
    expect(new TextDecoder().decode(handle.bytes)).toBe("a\nb\nc\n");
  });

  it("Save As binds the chosen file under a new token and revokes the old one", async () => {
    const original = new FakeHandle("notes.md", utf8("# Notes\r\n"));
    const doc = await open(original);
    saveTo = new FakeHandle("copy.md", new Uint8Array());
    saveTo.exists = false;
    const result = await host.saveDocumentAs(doc.token!, "notes.md", "# Notes\nMore.\n", false);
    expect(result).toMatchObject({ outcome: "saved", name: "copy.md", generation: 0, encoding: "utf-8", eol: "crlf" });
    if (result.outcome !== "saved") return;
    expect(result.token).not.toBe(doc.token);
    expect(new TextDecoder().decode(saveTo.bytes)).toBe("# Notes\r\nMore.\r\n");
    expect(new TextDecoder().decode(original.bytes)).toBe("# Notes\r\n");
    expect(await host.saveDocument(doc.token!, 0, "x", false)).toEqual({ outcome: "failed", code: "revoked" });
  });

  it("Save As commits at the picker: the chosen file gets the text, never an emptied file and a refusal", async () => {
    // Chromium may have emptied the chosen file by the time the picker returns, so a check after
    // it could only leave the user with nothing. The confirmed destination gets the text.
    const handle = new FakeHandle("notes.md", utf8("# Notes\n"));
    const doc = await open(handle);
    handle.outside(new Uint8Array()); // the picker emptied it
    saveTo = handle;
    expect(await host.saveDocumentAs(doc.token!, "notes.md", "# Mine\n", false)).toMatchObject({ outcome: "saved", name: "notes.md" });
    expect(new TextDecoder().decode(handle.bytes)).toBe("# Mine\n");
  });

  it("past the picker, a file that cannot be read is still written rather than refused", async () => {
    saveTo = new FakeHandle("new.md", new Uint8Array());
    const write = saveTo.getFile.bind(saveTo);
    let calls = 0;
    saveTo.getFile = async () => { if (calls++ === 0) throw new DOMException("busy", "NoModificationAllowedError"); return write(); };
    expect(await host.saveDocumentAs(null, "new.md", "# A\n", false)).toMatchObject({ outcome: "saved", name: "new.md" });
    expect(new TextDecoder().decode(saveTo.bytes)).toBe("# A\n");
  });

  it("Save As of a new document writes UTF-8 with LF; a canceled picker writes nothing", async () => {
    saveTo = new FakeHandle("plan.md", new Uint8Array());
    expect(await host.saveDocumentAs(null, "Untitled.md", "# A\n", false)).toMatchObject({ outcome: "saved", name: "plan.md", encoding: "utf-8", eol: "lf" });
    expect(new TextDecoder().decode(saveTo.bytes)).toBe("# A\n");
    saveTo = null;
    expect(await host.saveDocumentAs(null, "Untitled.md", "# A\n", false)).toEqual({ outcome: "canceled" });
  });

  it("Save As offers only the document's kind of extension, as the native dialog does", async () => {
    const offered = () => (window as unknown as { showSaveFilePicker: ReturnType<typeof vi.fn> }).showSaveFilePicker.mock.lastCall![0];
    saveTo = new FakeHandle("notes.md", new Uint8Array());
    await host.saveDocumentAs(null, "Untitled.md", "# A\n", false);
    expect(offered()).toMatchObject({ suggestedName: "Untitled.md", excludeAcceptAllOption: true, types: [{ accept: { "text/markdown": [".md", ".markdown"] } }] });
    const data = await open(new FakeHandle("rows.csv", utf8("a,b\n")));
    saveTo = new FakeHandle("rows.tsv", new Uint8Array());
    expect(await host.saveDocumentAs(data.token!, "rows.csv", "a,b\n", false)).toMatchObject({ outcome: "saved", name: "rows.tsv" });
    expect(offered().types).toHaveLength(1);
    const accepted: string[] = offered().types[0].accept["text/plain"];
    expect(accepted).toEqual(expect.arrayContaining([".tsv", ".html", ".htm", ".ts", ".py", ".diff", ".patch", ".xml", ".srt", ".vtt", ".ipynb", ".env", ".ini", ".properties", ".conf"]));
  });

  it("refuses everything it can before the picker opens, so a refusal never follows a pick", async () => {
    const doc = await open(new FakeHandle("mixed.md", utf8("a\r\nb\n")));
    saveTo = new FakeHandle("other.md", utf8("keep\n"));
    expect(await host.saveDocumentAs(doc.token!, "mixed.md", "a\nb\n", false)).toEqual({ outcome: "mixed-line-endings" });
    expect(await host.saveDocumentAs("0".repeat(32), "x.md", "a\n", false)).toEqual({ outcome: "failed", code: "revoked" });
    expect((window as unknown as { showSaveFilePicker: ReturnType<typeof vi.fn> }).showSaveFilePicker).not.toHaveBeenCalled();
    expect(new TextDecoder().decode(saveTo.bytes)).toBe("keep\n");
  });

  it("Save As released while its picker is pending writes the text and binds nothing", async () => {
    const original = new FakeHandle("notes.md", utf8("# Notes\n"));
    const doc = await open(original);
    saveTo = new FakeHandle("copy.md", new Uint8Array());
    let releasePicker!: () => void;
    const gate = new Promise<void>(resolve => { releasePicker = resolve; });
    Object.assign(window, { showSaveFilePicker: vi.fn(async () => { await gate; return saveTo; }) });
    const savingNow = host.saveDocumentAs(doc.token!, "notes.md", "# Written anyway\n", false);
    const picker = (window as unknown as { showSaveFilePicker: ReturnType<typeof vi.fn> }).showSaveFilePicker;
    await vi.waitFor(() => expect(picker).toHaveBeenCalled());
    await host.releaseDocument(doc.token!); // the document closes while the picker is open
    releasePicker();
    expect(await savingNow).toEqual({ outcome: "failed", code: "revoked-after-write" });
    // The picker was the commit point: the text is on disk...
    expect(new TextDecoder().decode(saveTo.bytes)).toBe("# Written anyway\n");
    expect(new TextDecoder().decode(original.bytes)).toBe("# Notes\n");
    // ...and nothing is bound under either token.
    expect(await host.saveDocument(doc.token!, 0, "x", false)).toEqual({ outcome: "failed", code: "revoked" });
  });

  it("a getFile failing after the write does not fail a save that landed", async () => {
    const handle = new FakeHandle("notes.md", utf8("# Notes\n"));
    const doc = await open(handle);
    const getFile = handle.getFile.bind(handle);
    let calls = 0;
    handle.getFile = async () => { if (++calls > 1) throw new DOMException("gone", "NotFoundError"); return getFile(); };
    // Call 1 is WriteIfUnchanged's comparison read; the write lands, then the stat fails.
    expect(await host.saveDocument(doc.token!, 0, "# Mine\n", false)).toMatchObject({ outcome: "saved", generation: 1 });
    expect(new TextDecoder().decode(handle.bytes)).toBe("# Mine\n");
  });

  it("Save As refuses too-large and lone-surrogate text before the picker is called", async () => {
    const picker = vi.fn(async () => new FakeHandle("copy.md", new Uint8Array()));
    Object.assign(window, { showSaveFilePicker: picker });
    expect(await host.saveDocumentAs(null, "big.md", "x".repeat(25_000_001), false)).toEqual({ outcome: "failed", code: "too-large" });
    // Like the Tauri host's saveBody, an unpaired surrogate is refused by throwing — before any picker.
    await expect(host.saveDocumentAs(null, "bad.md", "# \ud800\n", false)).rejects.toThrow("invalid Unicode character");
    expect(picker).not.toHaveBeenCalled();
  });

  it("a touched file with the same bytes is not an outside change", async () => {
    const handle = new FakeHandle("notes.md", utf8("# Notes\n"));
    const doc = await open(handle);
    handle.modified += 500; // touched, same content
    expect(await host.saveDocument(doc.token!, 0, "# Mine\n", false)).toMatchObject({ outcome: "saved" });
  });

  it("asks for write permission and keeps the text when the browser refuses", async () => {
    const handle = new FakeHandle("notes.md", utf8("# Notes\n"));
    const doc = await open(handle);
    const asked: string[] = [];
    Object.assign(handle, {
      queryPermission: async ({ mode }: { mode: string }) => mode === "read" ? "granted" : "prompt",
      requestPermission: async ({ mode }: { mode: string }) => { asked.push(mode); return "denied"; },
    });
    expect(await host.saveDocument(doc.token!, 0, "# Mine\n", false)).toEqual({ outcome: "failed", code: "permission-denied" });
    expect(asked).toEqual(["readwrite"]);
    expect(handle.writes).toBe(0);
  });

  it("binds dropped files by handle, and opens a drop with no file behind it as copies", async () => {
    const file = (name: string) => new File(["# D\n"], name);
    // Drop items expire when the event ends: the plain file is readable only synchronously,
    // so taking getAsFile() after an await (e.g. inside the handles `.then`) yields null here
    // and this test fails — the host must take it inside the event, as it does.
    const item = (name: string, handle: FakeHandle | null) => {
      let live = true;
      queueMicrotask(() => { live = false; });
      return { kind: "file", getAsFile: () => live ? file(name) : null, getAsFileSystemHandle: async () => handle };
    };
    const bound = await host.openDropped!([item("a.md", new FakeHandle("a.md", utf8("# A\n")))] as unknown as DataTransferItemList);
    expect(bound).toMatchObject({ documents: [{ name: "a.md", text: "# A\n" }], errors: [] });
    // Per item, not per drop: the handled file stays bound, the one without a handle is a copy beside it.
    const mixed = await host.openDropped!([item("a.md", new FakeHandle("a.md", utf8("# A\n"))), item("b.md", null)] as unknown as DataTransferItemList);
    expect(mixed && "copies" in mixed ? mixed.copies.map(copy => copy.name) : mixed).toEqual(["b.md"]);
    expect(mixed && "opened" in mixed ? mixed.opened?.documents.map(doc => doc.name) : mixed).toEqual(["a.md"]);
    // Chromium resolves a synthetic or virtual item to undefined, and a request can reject or
    // throw synchronously: each is "no file behind it" for that item, never a failed drop.
    for (const odd of [async () => undefined, async () => { throw new DOMException("no", "NotAllowedError"); }, () => { throw new DOMException("no", "NotAllowedError"); }]) {
      const dropped = await host.openDropped!([{ ...item("c.md", null), getAsFileSystemHandle: odd }] as unknown as DataTransferItemList);
      expect(dropped && "copies" in dropped ? dropped.copies.map(copy => copy.name) : dropped).toEqual(["c.md"]);
    }
    // No item yields a handle or a readable file: an error batch, not a silent empty open.
    const unreadable = await host.openDropped!([
      { kind: "file", getAsFile: () => null, getAsFileSystemHandle: async () => null },
      { kind: "file", getAsFile: () => null, getAsFileSystemHandle: async () => { throw new DOMException("no", "NotAllowedError"); } },
    ] as unknown as DataTransferItemList);
    expect(unreadable).toEqual({ documents: [], errors: [{ name: "Dropped files", message: "The dropped files could not be read." }], canceled: false });
    // An engine without handles on drop items: the shell reads them itself.
    expect(host.openDropped!([{ kind: "file", getAsFile: () => file("c.md") }] as unknown as DataTransferItemList)).toBeNull();
  });
});

describe("browser host: re-read and line patches", () => {
  it("reports unchanged, a held change and an adopted change like the native re-read", async () => {
    const handle = new FakeHandle("notes.md", utf8("# Notes\n"));
    const doc = await open(handle);
    expect(await host.readDocument(doc.token!, true, 0)).toEqual({ outcome: "unchanged" });
    handle.outside(utf8("# New\r\n"));
    expect(await host.readDocument(doc.token!, false, 0)).toMatchObject({ outcome: "changed", text: null, generation: 0 });
    // Held: Save still conflicts.
    expect(await host.saveDocument(doc.token!, 0, "# Mine\n", false)).toEqual({ outcome: "conflict", reason: "changed" });
    expect(await host.readDocument(doc.token!, true, 0)).toEqual({ outcome: "changed", text: "# New\r\n", generation: 1, encoding: "utf-8", eol: "crlf" });
    expect(await host.saveDocument(doc.token!, 1, "# Mine\n", false)).toMatchObject({ outcome: "saved" });
    expect(new TextDecoder().decode(handle.bytes)).toBe("# Mine\r\n");
    handle.exists = false;
    expect(await host.readDocument(doc.token!, true, 2)).toEqual({ outcome: "missing" });
  });

  it("has no tail path, so a busy log reloads as a full changed read", async () => {
    const handle = new FakeHandle("busy.log", utf8("one\n"));
    const doc = await open(handle);
    handle.outside(utf8("one\ntwo\n"));
    expect(await host.readDocument(doc.token!, true, 0, true)).toEqual({
      outcome: "changed", text: "one\ntwo\n", generation: 1, encoding: "utf-8", eol: "lf",
    });
  });

  it("patches lines byte-exact against the current file and reports an unplaced patch", async () => {
    const handle = new FakeHandle("tasks.md", utf16le("# Tasks\r\n- [ ] One\r\n- [ ] Two"));
    const doc = await open(handle);
    const saved = await host.patchDocument(doc.token!, [{ line: 3, expect: "- [ ] Two", replace: "- [x] Two" }]);
    expect(saved).toEqual({ outcome: "saved", generation: 1, text: "# Tasks\r\n- [ ] One\r\n- [x] Two" });
    expect(handle.bytes).toEqual(utf16le("# Tasks\r\n- [ ] One\r\n- [x] Two"));
    expect(await host.patchDocument(doc.token!, [{ line: 2, expect: "- [x] One", replace: "- [ ] One" }]))
      .toEqual({ outcome: "unplaced", index: 0, text: "# Tasks\r\n- [ ] One\r\n- [x] Two" });
    expect(await host.patchDocument(doc.token!, [{ line: 2, expect: "- [ ] One", replace: "a\nb" }])).toEqual({ outcome: "failed", code: "invalid" });
    // The patch moved the baseline: Save at the new generation is not an outside change.
    expect(await host.saveDocument(doc.token!, 1, "# Tasks\n", false)).toMatchObject({ outcome: "saved" });
  });

  it("a re-read overtaken by a save never installs the older bytes (#256)", async () => {
    const handle = new FakeHandle("live.md", utf8("one\n"));
    const doc = await open(handle);
    handle.outside(utf8("version A\n"));
    // The re-read captures "version A"; before it settles, a save writes "version B".
    const getFile = handle.getFile.bind(handle);
    let first = true;
    handle.getFile = async () => {
      const file = await getFile();
      if (first) {
        first = false;
        handle.outside(utf8("one\n")); // put the baseline back so the save's check passes
        handle.modified = 1_000;
        await host.saveDocument(doc.token!, 0, "version B\n", false);
      }
      return file;
    };
    const result = await host.readDocument(doc.token!, true, 0);
    expect(result).toEqual({ outcome: "changed", text: "version B\n", generation: 1, encoding: "utf-8", eol: "lf" });
  });

  it("refuses patches the native host refuses: none, too many, NUL, and two on one line", async () => {
    const handle = new FakeHandle("tasks.md", utf8("- [ ] One\n- [ ] Two\n"));
    const doc = await open(handle);
    const one = { line: 1, expect: "- [ ] One", replace: "- [x] One" };
    expect(await host.patchDocument(doc.token!, [])).toEqual({ outcome: "failed", code: "invalid" });
    expect(await host.patchDocument(doc.token!, Array.from({ length: 257 }, () => one))).toEqual({ outcome: "failed", code: "invalid" });
    expect(await host.patchDocument(doc.token!, [{ ...one, replace: "- [x] O\0ne" }])).toEqual({ outcome: "failed", code: "invalid" });
    expect(await host.patchDocument(doc.token!, [one, { ...one, replace: "- [-] One" }])).toMatchObject({ outcome: "unplaced", index: 1 });
    expect(await host.patchDocument(doc.token!, [{ ...one, expect: "- [ ] One\r" }])).toEqual({ outcome: "failed", code: "invalid" });
    // A lone surrogate cannot be written exactly: a result, never a thrown error.
    expect(await host.patchDocument(doc.token!, [{ ...one, replace: "- [x] \ud800" }])).toEqual({ outcome: "failed", code: "encoding" });
    expect(handle.writes).toBe(0);
  });

  it("validates patches in order and caps line length like linepatch.rs", async () => {
    const handle = new FakeHandle("tasks.md", utf8("- [ ] One\n- [ ] Two\n"));
    const doc = await open(handle);
    // Patch 1 unplaced, patch 2 malformed: natively the first patch decides (Unplaced(0)).
    expect(await host.patchDocument(doc.token!, [
      { line: 1, expect: "- [ ] Gone", replace: "- [x] Gone" },
      { line: 2, expect: "- [ ] Two", replace: "- [x] T\0wo" },
    ])).toMatchObject({ outcome: "unplaced", index: 0 });
    // And the mirror: patch 1 malformed decides over patch 2 unplaced.
    expect(await host.patchDocument(doc.token!, [
      { line: 1, expect: "- [ ] One", replace: "- [x] O\0ne" },
      { line: 2, expect: "- [ ] Gone", replace: "- [x] Gone" },
    ])).toEqual({ outcome: "failed", code: "invalid" });
    // A bad line number is invalid at its own position, after earlier patches are placed-checked.
    expect(await host.patchDocument(doc.token!, [
      { line: 1, expect: "- [ ] One", replace: "- [x] One" },
      { line: 0, expect: "- [ ] Two", replace: "- [x] Two" },
    ])).toEqual({ outcome: "failed", code: "invalid" });
    // The per-line cap (65,536 code points, linepatch.rs MAX_LINE_CHARS) applies to both sides.
    expect(await host.patchDocument(doc.token!, [{ line: 1, expect: "- [ ] One", replace: "x".repeat(65_537) }]))
      .toEqual({ outcome: "failed", code: "invalid" });
    expect(await host.patchDocument(doc.token!, [{ line: 1, expect: "x".repeat(65_537), replace: "y" }]))
      .toEqual({ outcome: "failed", code: "invalid" });
    expect(handle.writes).toBe(0);
    // Exactly at the cap is placed — counted in code points, so an astral character counts once.
    const emoji = "😀".repeat(65_536);
    expect(await host.patchDocument(doc.token!, [{ line: 1, expect: "- [ ] One", replace: emoji }]))
      .toMatchObject({ outcome: "saved", generation: 1 });
  });

  it("a patch on a mixed-ending file keeps it mixed, so a later Save still asks first", async () => {
    const handle = new FakeHandle("tasks.md", utf8("# Tasks\r\n- [ ] One\n"));
    const doc = await open(handle);
    expect(doc.eol).toBe("mixed");
    expect(await host.patchDocument(doc.token!, [{ line: 2, expect: "- [ ] One", replace: "- [x] One" }])).toMatchObject({ outcome: "saved" });
    expect(new TextDecoder().decode(handle.bytes)).toBe("# Tasks\r\n- [x] One\n");
    handle.outside(utf8("# Tasks\r\n- [x] One\n"), true); // same bytes, newer read
    expect(await host.readDocument(doc.token!, true, 0)).toMatchObject({ outcome: "changed", eol: "mixed" });
    expect(await host.saveDocument(doc.token!, 1, "# Tasks\n- [x] One\n", false)).toEqual({ outcome: "mixed-line-endings" });
  });

  it("a reload during a save reports busy instead of moving the binding under the write, and the save still conflicts", async () => {
    const handle = new FakeHandle("notes.md", utf8("# Notes\n"));
    const doc = await open(handle);
    // While Save waits for write permission, another program writes and a reload is asked for:
    // it must not adopt mid-write (that moved the generation and misreported the save).
    Object.assign(handle, {
      queryPermission: async ({ mode }: { mode: string }) => {
        if (mode === "readwrite") {
          handle.outside(utf8("# Theirs\n"));
          expect(await host.readDocument(doc.token!, true, 0)).toEqual({ outcome: "failed", code: "busy" });
        }
        return "granted";
      },
    });
    expect(await host.saveDocument(doc.token!, 0, "# Mine, from the old text\n", false)).toEqual({ outcome: "conflict", reason: "changed" });
    expect(new TextDecoder().decode(handle.bytes)).toBe("# Theirs\n");
    expect(handle.writes).toBe(0);
    // Once the writer finishes, the same reload adopts as before.
    expect(await host.readDocument(doc.token!, true, 0)).toEqual({ outcome: "changed", text: "# Theirs\n", generation: 1, encoding: "utf-8", eol: "lf" });
  });

  it("a patch during a save, and a save during a patch, report busy instead of misreporting the landed write", async () => {
    const handle = new FakeHandle("tasks.md", utf8("- [ ] One\n"));
    const doc = await open(handle);
    // Gate the save at its write-permission ask, then patch: busy, and the save lands cleanly.
    let releaseSave!: () => void;
    const saveGate = new Promise<void>(resolve => { releaseSave = resolve; });
    Object.assign(handle, {
      queryPermission: async ({ mode }: { mode: string }) => { if (mode === "readwrite") await saveGate; return "granted"; },
    });
    const savingNow = host.saveDocument(doc.token!, 0, "- [x] One (saved)\n", false);
    expect(await host.patchDocument(doc.token!, [{ line: 1, expect: "- [ ] One", replace: "- [x] One" }]))
      .toEqual({ outcome: "failed", code: "busy" });
    releaseSave();
    expect(await savingNow).toMatchObject({ outcome: "saved", generation: 1 });
    expect(new TextDecoder().decode(handle.bytes)).toBe("- [x] One (saved)\n");
    // And the reverse: gate the patch inside its write, then save: busy, patch lands at generation 2.
    let releasePatch!: () => void;
    const patchGate = new Promise<void>(resolve => { releasePatch = resolve; });
    const createWritable = handle.createWritable.bind(handle);
    handle.createWritable = async () => { await patchGate; return createWritable(); };
    const patchingNow = host.patchDocument(doc.token!, [{ line: 1, expect: "- [x] One (saved)", replace: "- [ ] One (patched)" }]);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(await host.saveDocument(doc.token!, 1, "- [x] One (saved)\n", false)).toEqual({ outcome: "failed", code: "busy" });
    releasePatch();
    expect(await patchingNow).toMatchObject({ outcome: "saved", generation: 2 });
    expect(new TextDecoder().decode(handle.bytes)).toBe("- [ ] One (patched)\n");
    // The binding stayed consistent throughout: a save at the patch's generation is no conflict.
    handle.createWritable = createWritable;
    expect(await host.saveDocument(doc.token!, 2, "- [x] One (final)\n", false)).toMatchObject({ outcome: "saved", generation: 3 });
  });

  it("a released token can no longer save or re-read", async () => {
    const doc = await open(new FakeHandle("notes.md", utf8("# Notes\n")));
    await host.releaseDocument(doc.token!);
    expect(await host.readDocument(doc.token!, true, 0)).toEqual({ outcome: "failed", code: "revoked" });
    expect(await host.saveDocument(doc.token!, 0, "x", false)).toEqual({ outcome: "failed", code: "revoked" });
  });
});

describe("browser host: following the file (W3)", () => {
  const setVisibility = (state: "visible" | "hidden"): void => {
    Object.defineProperty(document, "visibilityState", { value: state, configurable: true });
  };

  it("reports an outside change once, a deleted file, nothing while hidden, and catches up when shown", async () => {
    const handle = new FakeHandle("notes.md", utf8("# Notes\n"));
    const doc = await open(handle);
    vi.useFakeTimers();
    try {
      setVisibility("visible");
      const seen: string[][] = [];
      // Like the shell: every notification starts a re-read, which settles the stamp.
      let reads: Array<Promise<unknown>> = [];
      const stop = await host.onFilesChanged(tokens => {
        seen.push(tokens);
        for (const token of tokens) reads.push(host.readDocument(token, true, 0));
      });
      // Let the shell's re-read really finish before the next poll; crypto.subtle is not
      // a fake timer, so a fire-and-forget read can still be in flight at the next tick.
      const settle = async (): Promise<void> => {
        await Promise.all(reads);
        reads = [];
      };
      const tick = async (): Promise<void> => {
        await vi.advanceTimersByTimeAsync(1000);
        await settle();
      };
      await tick();
      expect(seen).toEqual([]); // unchanged since it was read
      handle.outside(utf8("# Theirs\n"));
      await tick();
      expect(seen).toEqual([[doc.token]]);
      await tick();
      await tick();
      await tick();
      expect(seen).toHaveLength(1); // one report per change, not one per second

      setVisibility("hidden");
      handle.outside(utf8("# Again\n"));
      await vi.advanceTimersByTimeAsync(3000);
      await settle();
      expect(seen).toHaveLength(1); // nothing is read while the tab is hidden
      setVisibility("visible");
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(0);
      await settle();
      expect(seen).toEqual([[doc.token], [doc.token]]);

      handle.exists = false;
      await tick();
      expect(seen).toHaveLength(3); // a deleted file is reported too; the re-read says "missing"

      stop();
      handle.exists = true;
      handle.outside(utf8("# After\n"));
      await vi.advanceTimersByTimeAsync(3000);
      expect(seen).toHaveLength(3); // no listener, no polling
    } finally {
      vi.useRealTimers();
      setVisibility("visible");
    }
  });

  it("reports a change again after a failed re-read until a read succeeds", async () => {
    const handle = new FakeHandle("notes.md", utf8("# Notes\n"));
    const doc = await open(handle);
    vi.useFakeTimers();
    try {
      setVisibility("visible");
      const seen: string[][] = [];
      const stop = await host.onFilesChanged(tokens => seen.push(tokens));
      await vi.advanceTimersByTimeAsync(1000);
      handle.outside(utf8("# Theirs\n"));
      handle.failReads = 1;
      await vi.advanceTimersByTimeAsync(1000);
      expect(seen).toEqual([[doc.token]]); // metadata moved
      // The shell's re-read fails while another program holds the file.
      expect(await host.readDocument(doc.token!, true, 0)).toEqual({ outcome: "failed", code: "unreadable" });
      // The change is still pending, so the next poll reports it again.
      await vi.advanceTimersByTimeAsync(1000);
      expect(seen).toEqual([[doc.token], [doc.token]]);
      // Once the read succeeds, the change is settled and not reported again.
      expect(await host.readDocument(doc.token!, true, 0)).toMatchObject({
        outcome: "changed",
        text: "# Theirs\n",
      });
      await vi.advanceTimersByTimeAsync(3000);
      expect(seen).toHaveLength(2);
      stop();
    } finally {
      vi.useRealTimers();
      setVisibility("visible");
    }
  });

  it("a change the document saved itself is not reported as an outside change (beyond one re-check)", async () => {
    const handle = new FakeHandle("notes.md", utf8("# Notes\n"));
    const doc = await open(handle);
    vi.useFakeTimers();
    try {
      setVisibility("visible");
      const seen: string[][] = [];
      const stop = await host.onFilesChanged(tokens => seen.push(tokens));
      await vi.advanceTimersByTimeAsync(1000);
      await host.saveDocument(doc.token!, 0, "# Mine\n", false);
      await vi.advanceTimersByTimeAsync(1000);
      // At most one report, and the shell's re-read then finds its own bytes: "unchanged".
      expect(seen.length).toBeLessThanOrEqual(1);
      expect(await host.readDocument(doc.token!, true, 1)).toEqual({ outcome: "unchanged" });
      await vi.advanceTimersByTimeAsync(3000);
      expect(seen.length).toBeLessThanOrEqual(1);
      stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("browser host: PDFs (PDF_WORKBENCH.md, P1b)", () => {
  const pdf = utf8("%PDF-1.7\n1 0 obj\n<< >>\nendobj\n%%EOF\n");

  it("opens a PDF as kind pdf without decoding it, reads its bytes by token, and forgets it on release", async () => {
    const handle = new FakeHandle("report.PDF", pdf);
    pick = [handle];
    const batch = await host.open();
    expect(batch.errors).toEqual([]);
    const doc = batch.documents[0]!;
    expect(doc).toMatchObject({ name: "report.PDF", text: "", kind: "pdf", bytes: pdf.length });
    expect(Array.from(await host.readPdf(doc.token!))).toEqual(Array.from(pdf));
    // A PDF token is not a text binding: Save refuses it.
    expect(await host.saveDocument(doc.token!, 0, "text", true)).toMatchObject({ outcome: "failed" });
    await host.releasePdf(doc.token!);
    await expect(host.readPdf(doc.token!)).rejects.toThrow("revoked");
  });

  it("gives every open of one PDF the same key, and another PDF of that name its own", async () => {
    const report = new FakeHandle("report.pdf", pdf);
    const [first, again, other] = [await open(report), await open(report), await open(new FakeHandle("report.pdf", pdf))];
    expect(first.fileKey).toBeTruthy();
    expect(again.fileKey).toBe(first.fileKey);
    expect(again.token).not.toBe(first.token);
    expect(other.fileKey).not.toBe(first.fileKey);
    // The key outlives the token it was made with: the tab may hold a later one.
    await host.releasePdf(first.token!);
    expect((await open(report)).fileKey).toBe(first.fileKey);
    // Two opens at once agree too.
    const both = new FakeHandle("both.pdf", pdf);
    const [one, two] = await Promise.all([open(both), open(both)]);
    expect(one.fileKey).toBe(two.fileKey);
  });

  it("refuses a file named .pdf that is not a PDF, and a PDF changed after it was opened", async () => {
    const fake = new FakeHandle("fake.pdf", utf8("# not a pdf"));
    const real = new FakeHandle("real.pdf", pdf);
    pick = [fake, real];
    const batch = await host.open();
    expect(batch.errors).toEqual([{ name: "fake.pdf", message: "This file is not a PDF." }]);
    real.outside(utf8("%PDF-1.7\nchanged\n"));
    await expect(host.readPdf(batch.documents[0]!.token!)).rejects.toThrow("changed");
  });

  it("admits %PDF- starting in the last bytes of the first KiB and refuses one starting after it", async () => {
    const inside = new Uint8Array(1028);
    inside.set(utf8("%PDF-"), 1023);
    const beyond = new Uint8Array(1029);
    beyond.set(utf8("%PDF-"), 1024);
    pick = [new FakeHandle("inside.pdf", inside), new FakeHandle("beyond.pdf", beyond)];
    const batch = await host.open();
    expect(batch.documents.map(doc => doc.name)).toEqual(["inside.pdf"]);
    expect(batch.errors).toEqual([{ name: "beyond.pdf", message: "This file is not a PDF." }]);
  });
});

describe("browser host: library and session wiring (W5)", () => {
  it("records successful opens and saves as recent, and never records a failed open", async () => {
    const notes = new FakeHandle("notes.md", utf8("# Notes\n"));
    const doc = await open(notes);
    let view = await host.library.list();
    expect(view.recent.map(entry => entry.name)).toEqual(["notes.md"]);
    expect(view.recent[0]?.id).toBeTruthy();

    pick = [new FakeHandle("bad.bin", utf8("nope"))];
    const failed = await host.open();
    expect(failed.documents).toEqual([]);
    expect(failed.errors).toHaveLength(1);
    expect((await host.library.list()).recent.map(entry => entry.name)).toEqual(["notes.md"]);

    saveTo = new FakeHandle("saved.md", utf8(""));
    const saved = await host.saveDocumentAs(doc.token!, "saved.md", "# Saved\n", false);
    expect(saved.outcome).toBe("saved");
    view = await host.library.list();
    expect(view.recent.map(entry => entry.name)).toEqual(["saved.md", "notes.md"]);

    const inPlace = await host.saveDocument((saved as { token: string }).token, 0, "# Saved again\n", false);
    expect(inPlace).toMatchObject({ outcome: "saved" });
    expect((await host.library.list()).recent[0]?.name).toBe("saved.md");
  });

  it("pins an open document, forgets and unpins by id, and reports memory-only session settings", async () => {
    const handle = new FakeHandle("pinned.md", utf8("# Pinned\n"));
    const doc = await open(handle);
    expect(await host.library.pinDocument("unknown")).toBe(false);
    expect(await host.library.pinDocument(doc.token!)).toBe(true);
    let view = await host.library.list();
    expect(view.pinned.map(entry => entry.name)).toEqual(["pinned.md"]);
    expect(view.pinned[0]?.id).toBe(view.recent[0]?.id);
    expect(await host.library.pinEntry(view.recent[0]!.id)).toBe(true);
    expect((await host.library.list()).pinned).toHaveLength(1);

    await host.library.forget(view.recent[0]!.id);
    view = await host.library.list();
    expect(view.recent).toEqual([]);
    expect(view.pinned).toHaveLength(1);
    await host.library.unpin(view.pinned[0]!.id);
    expect((await host.library.list()).pinned).toEqual([]);

    // jsdom has no IndexedDB: the host degrades to memory and says the preference was not persisted.
    expect(await host.session.setting(null)).toEqual({ restore: true, persisted: true });
    expect(await host.session.setting(false)).toEqual({ restore: false, persisted: false });
    expect(await host.session.setting(null)).toEqual({ restore: false, persisted: true });
    expect(await host.session.setting(true)).toEqual({ restore: true, persisted: false });
    expect(await host.session.restore()).toEqual({ documents: [], errors: [], canceled: false });
  });

  it("keeps PDF tokens out of the text session and pin-by-token claims", async () => {
    const pdf = new FakeHandle("paper.pdf", utf8("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n"));
    const doc = await open(pdf);
    expect(doc.kind).toBe("pdf");
    expect(await host.library.pinDocument(doc.token!)).toBe(false);
    expect((await host.library.list()).pinned).toEqual([]);
    await host.session.record([doc.token!]);
    await host.releasePdf(doc.token!);
    expect(await host.session.restore()).toEqual({ documents: [], errors: [], canceled: false });
  });

  it("enforces the 25 MB aggregate limit while restoring a session", async () => {
    const firstHandle = new FakeHandle("first.md", new Uint8Array(12_600_000).fill(0x61));
    const secondHandle = new FakeHandle("second.md", new Uint8Array(12_600_000).fill(0x61));
    const first = await open(firstHandle);
    const second = await open(secondHandle);
    await host.session.record([first.token!, second.token!]);
    await host.releaseDocument(first.token!);
    await host.releaseDocument(second.token!);
    const restored = await host.session.restore();
    expect(restored.documents.map(doc => doc.name)).toEqual(["first.md"]);
    expect(restored.errors.map(error => error.name)).toEqual(["second.md"]);
    expect(restored.errors[0]?.message).toContain("25 MB");
  });

  it("keeps the Library and session inert without the File System Access API", async () => {
    Object.assign(window, { showOpenFilePicker: undefined, showSaveFilePicker: undefined });
    vi.resetModules();
    const inert = (await import("../src/desktop/hosts/browser")).browserHost;
    expect(inert.available).toBe(false);
    expect(await inert.library.list()).toEqual({ recent: [], pinned: [], projects: [] });
    expect(await inert.library.pinDocument("token")).toBe(false);
    expect(await inert.library.pinEntry("id")).toBe(false);
    expect(await inert.library.addProject()).toBeNull();
    expect(await inert.session.setting(null)).toEqual({ restore: false, persisted: false });
    expect(await inert.session.restore()).toEqual({ documents: [], errors: [], canceled: false });
    await expect(inert.session.record(["token"])).resolves.toBeUndefined();
    await expect(inert.library.clear()).resolves.toBeUndefined();
  });
});
