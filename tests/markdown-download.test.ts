import { afterEach, describe, expect, it, vi } from "vitest";
import { downloadMarkdown, markdownFilename, pdfFilename } from "../src/export/markdown";

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); document.body.replaceChildren(); });

describe("local source download", () => {
  it.each([
    ["notes.md", "notes.md"], ["C:\\notes\\Research.markdown", "Research.markdown"],
    ["../ideas", "ideas.md"], ["", "Untitled.md"], ["bad?name.md", "bad_name.md"],
    ["service.json", "service.json"], ["events.jsonl", "events.jsonl"], ["notes.txt", "notes.txt"], ["sheet.csv", "sheet.csv"], ["config.yml", "config.yml"], ["feed.xml", "feed.xml"],
    ["app.ts", "app.ts"], ["fix.patch", "fix.patch"], ["page.html", "page.html"], ["movie.srt", "movie.srt"], ["movie.vtt", "movie.vtt"], ["demo.ipynb", "demo.ipynb"], ["config.ini", "config.ini"], ["service.conf", "service.conf"], ["app.properties", "app.properties"], [".env", ".env"], ["design.svg", "design.svg.md"],
  ])("uses a portable Markdown filename for %s", (name, expected) => {
    expect(markdownFilename(name)).toBe(expected);
  });

  it.each([
    ["notes.md", "notes.pdf"], ["C:\\notes\\Research.markdown", "Research.pdf"], ["sheet.csv", "sheet.pdf"],
    ["design.svg", "design.svg.pdf"], ["", "document.pdf"], [".md", "document.pdf"],
    ["bad?name.md", "bad_name.pdf"], ["tab\u0009and\u0085next.md", "tabandnext.pdf"],
    ["ends in dots...md", "ends in dots.pdf"], ["CON.md", "_CON.pdf"], ["com1.notes.md", "_com1.notes.pdf"], ["console.md", "console.pdf"],
  ])("gives %j a PDF name the Windows host accepts", (name, expected) => {
    expect(pdfFilename(name)).toBe(expected);
  });

  it("keeps a long PDF name within 255 UTF-16 units without splitting a character", () => {
    const name = pdfFilename(`${"😀".repeat(200)}.md`);
    expect(name.length).toBeLessThanOrEqual(255);
    expect(name.endsWith("😀.pdf")).toBe(true);
    expect(pdfFilename(`${"a".repeat(300)}.md`)).toBe(`${"a".repeat(251)}.pdf`);
  });

  it("downloads exact source bytes and releases the object URL", async () => {
    vi.useFakeTimers();
    const source = "# Current edit\n\nUnicode: café → λ\n";
    const createObjectURL = vi.fn((_blob: Blob) => "blob:source");
    const revokeObjectURL = vi.fn();
    vi.stubGlobal("URL", { createObjectURL, revokeObjectURL });
    let filename = "";
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) { filename = this.download; });
    downloadMarkdown("notes.md", source);
    expect(filename).toBe("notes.md");
    const blob = createObjectURL.mock.calls[0]?.[0] as unknown as Blob;
    const reader = new FileReader();
    const text = new Promise<string>((resolve) => { reader.onload = () => resolve(String(reader.result)); });
    reader.readAsText(blob);
    await vi.advanceTimersByTimeAsync(1000);
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:source");
    vi.useRealTimers();
    expect(await text).toBe(source);
    expect(document.querySelector("a[download]")).toBeNull();
  });
});
