// @vitest-environment node
import { describe, expect, it } from "vitest";
import { hasPdfSignature, MAX_PDF_TABS, PdfTabs } from "../src/desktop/pdfs";

const header = new TextEncoder().encode("%PDF-1.7\n");

function withMarker(offset: number, length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  bytes.set(new TextEncoder().encode("%PDF-"), offset);
  return bytes;
}

describe("PdfTabs and the native PDF signature boundary", () => {
  it("admits %PDF- starting in the first 1,024 bytes and refuses one starting after it", () => {
    expect(hasPdfSignature(header)).toBe(true);
    expect(hasPdfSignature(withMarker(1023, 1028))).toBe(true);
    expect(hasPdfSignature(withMarker(1024, 1029))).toBe(false);
    expect(hasPdfSignature(new Uint8Array(1028))).toBe(false);
  });

  it("caps open tabs at 16 and refuses a non-PDF before adding a tab", () => {
    const tabs = new PdfTabs();
    for (let index = 0; index < MAX_PDF_TABS; index += 1) {
      expect(tabs.add(`doc-${index}.pdf`, header)).toBeNull();
    }
    expect(tabs.tabs).toHaveLength(MAX_PDF_TABS);
    expect(tabs.add("overflow.pdf", header)).toBe(`Close a PDF first — at most ${MAX_PDF_TABS} PDFs can be open.`);
    expect(tabs.tabs).toHaveLength(MAX_PDF_TABS);

    tabs.close(tabs.tabs[0]!.id);
    expect(tabs.tabs).toHaveLength(MAX_PDF_TABS - 1);
    expect(tabs.add("replacement.pdf", header)).toBeNull();
    const other = new PdfTabs();
    expect(other.add("not.pdf", new TextEncoder().encode("# not a PDF\n"))).toBe("This file is not a PDF.");
    expect(other.tabs).toHaveLength(0);
  });

  it("a copy with the name and bytes of an open tab is that tab, with its unsaved changes; any other is added", () => {
    const tabs = new PdfTabs();
    const first = tabs.addCopy("a.pdf", header);
    tabs.tabs[0]!.dirty = true;
    expect(tabs.addCopy("a.pdf", header.slice())).toBe(first);
    expect(tabs.tabs).toMatchObject([{ id: first, dirty: true }]);
    expect(tabs.addCopy("b.pdf", header)).not.toBe(first);
    expect(tabs.addCopy("a.pdf", new TextEncoder().encode("%PDF-1.7\nnewer\n"))).not.toBe(first);
    expect(tabs.tabs.map(tab => tab.name)).toEqual(["a.pdf", "b.pdf", "a.pdf"]);
    // Pages extracted here are not a file, whatever they are called.
    tabs.tabs[1]!.made = true;
    tabs.addCopy("b.pdf", header);
    expect(tabs.tabs).toHaveLength(4);
    expect(() => tabs.addCopy("c.pdf", new TextEncoder().encode("nope"))).toThrow("This file is not a PDF.");
  });

  describe("a PDF whose file is already open", () => {
    const newer = new TextEncoder().encode("%PDF-1.7\nnewer\n");
    const open = () => {
      const tabs = new PdfTabs();
      tabs.add("a.pdf", header, "1".repeat(32), "C:\\w\\a.pdf");
      tabs.add("b.pdf", header, "2".repeat(32), "C:\\w\\b.pdf");
      tabs.add("c.pdf", header, "3".repeat(32), "C:\\w\\c.pdf");
      return tabs;
    };

    it("keeps a clean tab with the same bytes and offers its token back as unchanged", () => {
      const tabs = open();
      const second = tabs.tabs[1]!;
      expect(tabs.reopen("b.pdf", header.slice(), "9".repeat(32), "C:\\w\\b.pdf")).toEqual({ tab: second, kept: true });
      expect(tabs.tabs.map(tab => tab.id)).toEqual(["pdf-1", "pdf-2", "pdf-3"]);
      expect(second.token).toBe("2".repeat(32));
    });

    it("keeps a tab with unsaved page changes, even when the file differs", () => {
      const tabs = open();
      tabs.tabs[1]!.dirty = true;
      const result = tabs.reopen("b.pdf", newer, "9".repeat(32), "C:\\w\\b.pdf");
      expect(result).toMatchObject({ kept: true, tab: { id: "pdf-2", bytes: header, token: "2".repeat(32), dirty: true } });
      expect(tabs.tabs).toHaveLength(3);
    });

    it("gives a clean tab whose file changed the new bytes, in the same place, with a fresh id", () => {
      const tabs = open();
      tabs.activeId = "pdf-2";
      const old = tabs.tabs[1]!;
      const result = tabs.reopen("b.pdf", newer, "9".repeat(32), "C:\\w\\b.pdf");
      expect(result).toMatchObject({ kept: false, replaced: old, tab: { id: "pdf-4", name: "b.pdf", token: "9".repeat(32), path: "C:\\w\\b.pdf" } });
      expect(tabs.tabs.map(tab => tab.name)).toEqual(["a.pdf", "b.pdf", "c.pdf"]);
      expect(tabs.tabs[1]!.bytes).toBe(newer);
      expect(tabs.activeId).toBe("pdf-4");
      expect(tabs.lastAdded).toBe("pdf-4");
    });

    it("never matches a PDF made here or a file the host did not name", () => {
      const tabs = new PdfTabs();
      tabs.add("made.pdf", header);
      expect(tabs.reopen("made.pdf", header, "9".repeat(32), "C:\\w\\made.pdf")).toMatchObject({ kept: false, tab: { id: "pdf-2" } });
      expect(tabs.reopen("x.pdf", header, "8".repeat(32), "")).toMatchObject({ kept: false, tab: { id: "pdf-3" } });
      expect(tabs.tabs).toHaveLength(3);
    });

    it("does not count an open file against its own tab limit (the Windows host refuses earlier)", () => {
      const tabs = new PdfTabs();
      for (let index = 0; index < MAX_PDF_TABS; index += 1) tabs.add(`d${index}.pdf`, header, "1".repeat(32), `C:\\w\\d${index}.pdf`);
      expect(tabs.reopen("d3.pdf", header, "9".repeat(32), "C:\\w\\d3.pdf")).toMatchObject({ kept: true });
      expect(tabs.reopen("d3.pdf", newer, "9".repeat(32), "C:\\w\\d3.pdf")).toMatchObject({ kept: false });
      expect(tabs.reopen("new.pdf", header, "9".repeat(32), "C:\\w\\new.pdf")).toEqual({ problem: `Close a PDF first — at most ${MAX_PDF_TABS} PDFs can be open.` });
      expect(tabs.tabs).toHaveLength(MAX_PDF_TABS);
    });

    it("leaves the tab as it was when the new bytes are not a PDF", () => {
      const tabs = open();
      expect(tabs.reopen("b.pdf", new TextEncoder().encode("nope"), "9".repeat(32), "C:\\w\\b.pdf")).toEqual({ problem: "This file is not a PDF." });
      expect(tabs.tabs[1]).toMatchObject({ id: "pdf-2", bytes: header });
    });
  });
});
