// @vitest-environment node
import { describe, expect, it } from "vitest";
import { loadEngine, openPdf, unloadEngine } from "../src/pdf/engine";
import { engine, linkedDocument, wasmBinary } from "./helpers/pdfCorpus";

/** Weight (PDF_WORKBENCH.md): the engine is dropped only when no document is open or opening. */
describe("PDF engine unload", () => {
  it("drops an idle engine; the next PDF opens on a fresh instance", async () => {
    const first = await engine();
    (await openPdf(linkedDocument())).close();
    unloadEngine();
    const second = await engine();
    expect(second).not.toBe(first);
    const doc = await openPdf(linkedDocument());
    try { expect(doc.pageText(0)).toContain("Hello PDF world"); } finally { doc.close(); }
  });

  it("waits for the last open document, then drops", async () => {
    const first = await engine();
    const a = await openPdf(linkedDocument());
    const b = await openPdf(linkedDocument());
    unloadEngine();
    a.close();
    expect(await loadEngine()).toBe(first);
    expect(b.pageText(0)).toContain("Hello PDF world");
    b.close();
    expect(await loadEngine(wasmBinary())).not.toBe(first);
  });

  it("waits for a document that is still opening", async () => {
    const first = await engine();
    const opening = openPdf(linkedDocument());
    unloadEngine();
    const doc = await opening;
    expect(await loadEngine()).toBe(first);
    doc.close();
    expect(await loadEngine(wasmBinary())).not.toBe(first);
  });

  it("a PDF opened after the request keeps its engine when it closes", async () => {
    const first = await engine();
    const a = await openPdf(linkedDocument());
    unloadEngine();
    const b = await openPdf(linkedDocument());
    a.close();
    b.close();
    expect(await loadEngine()).toBe(first);
  });

  it("an insert into a closed document fails before it starts any engine work", async () => {
    await engine();
    const doc = await openPdf(linkedDocument());
    doc.close();
    expect(() => doc.insertPdf(new Uint8Array([1, 2, 3]), 0)).toThrow("This PDF is closed.");
  });
});
