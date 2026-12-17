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
});
