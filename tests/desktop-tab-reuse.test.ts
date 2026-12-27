import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenBatch } from "../src/desktop/native";
import { tabTexts } from "./helpers/desktopTabs";

// S9: switching back to the document just left swaps its kept DOM instead of rendering again.
const boundary = vi.hoisted(() => ({ pending: vi.fn(), open: vi.fn(), render: vi.fn() }));
vi.mock("../src/desktop/native", () => ({ native: {
  available: true, open: boundary.open, takePending: boundary.pending, releaseDocument: vi.fn(async () => {}),
  onPending: vi.fn(async () => () => {}), onClose: vi.fn(async () => () => {}), onFilesChanged: vi.fn(async () => () => {}),
} }));
vi.mock("../src/desktop/workspace", () => ({ startWorkspace: vi.fn() }));
vi.mock("../src/desktop/render", () => ({ renderReaderDocument: boundary.render }));

const html = readFileSync("desktop.html", "utf8");
const removeListeners: Array<() => void> = [];
const shown = () => document.getElementById("reader-document")!.textContent;
const tab = (label: string) => [...document.querySelectorAll<HTMLElement>('#shell-tabs [role="tab"]')].find(item => item.textContent?.includes(label))!;
const ready = () => document.getElementById("reader-document")!.getAttribute("aria-busy") === "false";

beforeEach(async () => {
  vi.resetModules();
  localStorage.clear();
  for (const mock of Object.values(boundary)) mock.mockReset();
  boundary.pending.mockResolvedValue({ documents: [], errors: [], canceled: false });
  boundary.render.mockImplementation(async (text: string) => {
    const rendered = document.createElement("div"); rendered.textContent = text;
    return { document: rendered, warnings: [] };
  });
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
afterEach(() => { removeListeners.splice(0).forEach(remove => remove()); document.body.replaceChildren(); });

describe("tab switch reuse", () => {
  it("switching back swaps the kept DOM instead of rendering, both ways", async () => {
    const batch: OpenBatch = { documents: [{ name: "a.md", text: "# A", bytes: 3 }, { name: "b.md", text: "# B", bytes: 3 }], errors: [], canceled: false };
    boundary.open.mockResolvedValueOnce(batch);
    document.getElementById("reader-open")!.click();
    await vi.waitFor(() => expect(tabTexts()).toHaveLength(2));
    await vi.waitFor(() => expect(ready()).toBe(true));
    const first = shown();
    const other = first === "# A" ? "b.md" : "a.md";
    const back = first === "# A" ? "a.md" : "b.md";
    const firstNode = document.getElementById("reader-document")!.firstChild;
    tab(other).click();
    await vi.waitFor(() => expect(shown()).not.toBe(first));
    await vi.waitFor(() => expect(ready()).toBe(true));
    const renders = boundary.render.mock.calls.length;
    tab(back).click();
    await vi.waitFor(() => expect(shown()).toBe(first));
    expect(boundary.render).toHaveBeenCalledTimes(renders); // no new render
    expect(document.getElementById("reader-document")!.firstChild).toBe(firstNode); // the same nodes
    expect(ready()).toBe(true);
    // Switching again keeps working both ways.
    tab(other).click();
    await vi.waitFor(() => expect(shown()).not.toBe(first));
    expect(boundary.render).toHaveBeenCalledTimes(renders);
  });

  it("declines after a settings change, and re-reports the kept document's warnings", async () => {
    boundary.render.mockImplementation(async (text: string) => {
      const rendered = document.createElement("div"); rendered.textContent = text;
      return { document: rendered, warnings: text === "# A" ? ["Code highlighting is unavailable."] : [] };
    });
    boundary.open.mockResolvedValueOnce({ documents: [{ name: "a.md", text: "# A", bytes: 3 }, { name: "b.md", text: "# B", bytes: 3 }], errors: [], canceled: false });
    document.getElementById("reader-open")!.click();
    await vi.waitFor(() => expect(tabTexts()).toHaveLength(2));
    tab("a.md").click();
    await vi.waitFor(() => expect(shown()).toBe("# A"));
    await vi.waitFor(() => expect(ready()).toBe(true));
    tab("b.md").click();
    await vi.waitFor(() => expect(shown()).toBe("# B"));
    await vi.waitFor(() => expect(ready()).toBe(true));
    let renders = boundary.render.mock.calls.length;
    tab("a.md").click(); // reused: no render, but its warning is shown again
    await vi.waitFor(() => expect(shown()).toBe("# A"));
    expect(boundary.render).toHaveBeenCalledTimes(renders);
    expect(document.getElementById("reader-notice")!.textContent).toContain("Code highlighting is unavailable.");
    tab("b.md").click();
    await vi.waitFor(() => expect(shown()).toBe("# B"));
    await vi.waitFor(() => expect(ready()).toBe(true));
    const { runCommand } = await import("../src/desktop/commands");
    runCommand("view.theme.dark"); // settings changed while A is kept
    await vi.waitFor(() => expect(ready()).toBe(true));
    renders = boundary.render.mock.calls.length;
    tab("a.md").click();
    await vi.waitFor(() => expect(boundary.render.mock.calls.length).toBeGreaterThan(renders)); // rendered again
  });

  it("still swaps after a text size change, and the size is there at the next launch", async () => {
    const page = () => document.getElementById("reader-document")!;
    const size = () => page().style.getPropertyValue("--reader-text-size");
    const press = (key: string) => window.dispatchEvent(new KeyboardEvent("keydown", { key, ctrlKey: true, bubbles: true, cancelable: true }));
    expect(size()).toBe("17px");
    boundary.open.mockResolvedValueOnce({ documents: [{ name: "a.md", text: "# A", bytes: 3 }, { name: "b.md", text: "# B", bytes: 3 }], errors: [], canceled: false });
    document.getElementById("reader-open")!.click();
    await vi.waitFor(() => expect(tabTexts()).toHaveLength(2));
    await vi.waitFor(() => expect(ready()).toBe(true));
    const first = shown();
    tab(first === "# A" ? "b.md" : "a.md").click();
    await vi.waitFor(() => expect(shown()).not.toBe(first));
    await vi.waitFor(() => expect(ready()).toBe(true));
    for (const key of ["=", "=", "=", "-"]) press(key);
    expect(size()).toBe("19px");
    const renders = boundary.render.mock.calls.length;
    tab(first === "# A" ? "a.md" : "b.md").click();
    await vi.waitFor(() => expect(shown()).toBe(first));
    expect(boundary.render).toHaveBeenCalledTimes(renders);

    removeListeners.splice(0).forEach(remove => remove());
    vi.resetModules();
    document.body.innerHTML = new DOMParser().parseFromString(html, "text/html").body.innerHTML;
    await import("../src/desktop/main");
    expect(size()).toBe("19px");
    for (let i = 0; i < 20; i++) press("=");
    expect(size()).toBe("26px");
    expect(JSON.parse(localStorage.getItem("mdviewer.settings.v1")!)).toMatchObject({ readerTextSize: 26, screenTheme: "light" });
  });

  it("does not keep a page whose code never got its colours", async () => {
    boundary.render.mockImplementation(async (text: string) => {
      const rendered = document.createElement("div");
      rendered.innerHTML = `<pre class="reader-pending">${text}</pre>`;
      return { document: rendered, warnings: ["Code highlighting is unavailable."] };
    });
    boundary.open.mockResolvedValueOnce({ documents: [{ name: "a.md", text: "# A", bytes: 3 }, { name: "b.md", text: "# B", bytes: 3 }], errors: [], canceled: false });
    document.getElementById("reader-open")!.click();
    await vi.waitFor(() => expect(tabTexts()).toHaveLength(2));
    tab("a.md").click();
    await vi.waitFor(() => { expect(shown()).toBe("# A"); expect(ready()).toBe(true); });
    tab("b.md").click();
    await vi.waitFor(() => { expect(shown()).toBe("# B"); expect(ready()).toBe(true); });
    const renders = boundary.render.mock.calls.length;
    tab("a.md").click();
    await vi.waitFor(() => { expect(shown()).toBe("# A"); expect(ready()).toBe(true); });
    expect(boundary.render).toHaveBeenCalledTimes(renders + 1);
  });

  it("does not keep a page that shows an edit undone while it was still being highlighted", async () => {
    boundary.open.mockResolvedValueOnce({ documents: [{ name: "a.md", text: "# A", bytes: 3 }, { name: "b.md", text: "# B", bytes: 3 }], errors: [], canceled: false });
    document.getElementById("reader-open")!.click();
    await vi.waitFor(() => expect(tabTexts()).toHaveLength(2));
    tab("a.md").click();
    await vi.waitFor(() => expect(shown()).toBe("# A"));
    await vi.waitFor(() => expect(ready()).toBe(true));
    const { runCommand } = await import("../src/desktop/commands");
    runCommand("edit.toggle");
    const input = await vi.waitFor(() => {
      const found = document.querySelector<HTMLTextAreaElement>(".editor-input");
      expect(found?.value).toBe("# A");
      return found!;
    });
    const type = (text: string): void => { input.value = text; input.dispatchEvent(new Event("input", { bubbles: true })); };

    // The edit's text is painted, but its highlighting does not finish before the switch.
    let finish = (): void => undefined;
    boundary.render.mockImplementationOnce(async (text: string, _settings, _name, paint: (first: HTMLElement) => HTMLElement | null) => {
      const first = document.createElement("div"); first.textContent = text;
      const painted = paint(first);
      await new Promise<void>(resolve => { finish = resolve; });
      return { document: painted ?? first, warnings: [] };
    });
    type("# A edited");
    await vi.waitFor(() => expect(shown()).toBe("# A edited"));
    type("# A"); // undone; the page would follow a moment later
    tab("b.md").click();
    finish();
    await vi.waitFor(() => expect(shown()).toBe("# B"));
    await vi.waitFor(() => expect(ready()).toBe(true));
    tab("a.md").click();
    await vi.waitFor(() => expect(ready()).toBe(true));
    await vi.waitFor(() => expect(shown()).toBe("# A"));
  });
});
