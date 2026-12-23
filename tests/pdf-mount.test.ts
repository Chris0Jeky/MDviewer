// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { mountPdf } from "../src/pdf/view";

describe("PDF mount", () => {
  it("a mount superseded before it runs leaves the newer view on screen", async () => {
    const host = document.createElement("div");
    host.append("the newer view");
    const abort = new AbortController();
    abort.abort();
    const view = await mountPdf(host, {
      name: "late.pdf", bytes: new Uint8Array(), outline: document.createElement("nav"),
      openExternal: () => {}, status: () => {}, signal: abort.signal,
    });
    expect(host.textContent).toBe("the newer view");
    view.destroy();
    expect(host.textContent).toBe("the newer view");
  });
});
