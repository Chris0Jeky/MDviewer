import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { mountPageTitle } from "../src/app/pageTitle";
import { DocStore } from "../src/app/state";

const OWN = "MDviewer — Markdown to PDF";
afterEach(() => { document.title = ""; });

describe("the web page's title", () => {
  it("names the open document, and prints as its name alone", () => {
    document.title = OWN;
    const store = new DocStore();
    mountPageTitle(store);
    expect(document.title).toBe(OWN);

    const first = store.add("Report 1.2.md", "# R");
    expect(document.title).toBe("Report 1.2.md — MDviewer");
    // The browser takes its suggested file name from the title it sees here.
    window.dispatchEvent(new Event("beforeprint"));
    expect(document.title).toBe("Report 1.2");
    window.dispatchEvent(new Event("afterprint"));
    expect(document.title).toBe("Report 1.2.md — MDviewer");

    const second = store.add("data.csv", "a,b");
    expect(document.title).toBe("data.csv — MDviewer");
    store.setActive(first.id);
    store.rename(first.id, "Final.md");
    expect(document.title).toBe("Final.md — MDviewer");
    store.remove(first.id);
    store.remove(second.id);
    expect(document.title).toBe(OWN);
    window.dispatchEvent(new Event("beforeprint"));
    expect(document.title).toBe(OWN);
    window.dispatchEvent(new Event("afterprint"));
  });

  it("is what the usage counts never see", () => {
    expect(readFileSync("public/pulseboard.js", "utf8")).not.toMatch(/(?:document|doc)\.title|\bog:title/);
  });
});
