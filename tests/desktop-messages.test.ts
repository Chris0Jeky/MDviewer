import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sanitizeRenderedHtml } from "../src/render/sanitize";

// The real desktop entry; the host and the layout-dependent render are stubbed.
const host = vi.hoisted(() => ({ open: vi.fn(), external: vi.fn(async () => {}), openRelative: vi.fn(), render: vi.fn(), readPdf: vi.fn(async () => new TextEncoder().encode("%PDF-1.7\n")) }));
vi.mock("../src/desktop/native", () => ({ native: {
  available: true, open: host.open, external: host.external, openRelative: host.openRelative, readPdf: host.readPdf, releaseDocument: vi.fn(async () => {}),
  takePending: vi.fn(async () => ({ documents: [], errors: [], canceled: false })),
  library: { list: async () => ({ recent: [], pinned: [], projects: [] }) },
  onPending: vi.fn(async () => () => {}), onClose: vi.fn(async () => () => {}), onFilesChanged: vi.fn(async () => () => {}),
} }));
vi.mock("../src/desktop/render", () => ({ renderReaderDocument: host.render }));
vi.mock("../src/pdf", () => ({ mountPdf: async (_root: HTMLElement, options: { name: string; status(text: string): void }) => {
  options.status(`${options.name} · page 2 of 3 · PDF`);
  return { showOutline() {}, resume() {}, suspend() {}, destroy() {} };
} }));

const node = (id: string): HTMLElement => document.getElementById(id)!;
const removeListeners: Array<() => void> = [];

beforeEach(async () => {
  vi.resetModules();
  for (const mock of [host.open, host.external, host.openRelative, host.render]) mock.mockClear();
  host.render.mockImplementation(async (text: string) => {
    if (text.includes("broken")) throw new Error("no");
    const rendered = document.createElement("div");
    rendered.className = "doc";
    rendered.innerHTML = sanitizeRenderedHtml(text.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2">$1</a>')).html;
    return { document: rendered, warnings: [] };
  });
  document.body.innerHTML = new DOMParser().parseFromString(readFileSync("desktop.html", "utf8"), "text/html").body.innerHTML;
  for (const target of [window, document]) {
    const add = target.addEventListener.bind(target);
    vi.spyOn(target, "addEventListener").mockImplementation((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
      add(type, listener, options);
      removeListeners.push(() => target.removeEventListener(type, listener, options));
    });
  }
  await import("../src/desktop/main");
});
afterEach(() => {
  removeListeners.splice(0).forEach(remove => remove());
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

async function open(text: string, shown = / words? · /): Promise<void> {
  host.open.mockResolvedValueOnce({ documents: [{ name: "note.md", text, bytes: text.length }], errors: [], canceled: false });
  node("reader-open").click();
  await vi.waitFor(() => expect(node("reader-status").textContent).toMatch(shown));
}
/** Everything a polite live region outside the document would read out. */
const live = (): string => [...document.querySelectorAll("#reader-shell [aria-live], #reader-shell [role=status]")]
  .filter(region => !region.closest("[hidden]")).map(region => region.textContent).join("|");

it("a link that cannot open says what it is and what to do, and still does not open", async () => {
  await open("[root](/docs/guide.md) [mail](mailto:ann@example.com) [login](https://ann@example.com/) [phone](tel:123) [web](https://example.com/)");
  const say = (text: string): string => {
    [...document.querySelectorAll<HTMLAnchorElement>(".doc a")].find(link => link.textContent === text)!.click();
    return node("reader-notice").textContent!;
  };
  expect(say("root")).toMatch(/starts with a slash.*Open files…/);
  expect(say("mail")).toMatch(/email link.*Write to ann@example\.com from your mail app/);
  expect(say("login")).toMatch(/user name or password.*Copy the address without them/);
  expect(say("phone")).toMatch(/only web links.*“tel:”/);
  expect(host.external).not.toHaveBeenCalled();
  expect(host.openRelative).not.toHaveBeenCalled();
  say("web");
  expect(host.external).toHaveBeenCalledWith("https://example.com/");
});

it("a screen reader hears that a document opened or failed, and not its size at every key", async () => {
  await open("one two");
  expect(live()).toContain("Opened note.md");
  expect(live()).not.toContain("words");
  node("reader-edit-toggle").click();
  await vi.waitFor(() => expect(node("editor-input")).not.toBeNull());
  const input = node("editor-input") as HTMLTextAreaElement;
  const before = live();
  input.value = "one two three";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await vi.waitFor(() => expect(node("reader-status").textContent).toContain("3 words"));
  expect(live()).toBe(before);
  node("reader-edit-toggle").click();
  await open("broken", /Rendering failed/);
  expect(live()).toContain("Rendering failed. You can still open Edit & PDF or another file.");
});

it("a screen reader hears each switch back to a document that is still kept", async () => {
  host.open.mockResolvedValueOnce({ documents: [
    { name: "alpha.md", text: "one", bytes: 3 }, { name: "beta.md", text: "one two", bytes: 7 },
    { name: "paper.pdf", text: "", bytes: 9, kind: "pdf", token: "1".repeat(32) }], errors: [], canceled: false });
  node("reader-open").click();
  await vi.waitFor(() => expect(document.querySelectorAll('#shell-tabs [role="tab"]')).toHaveLength(3));
  const show = async (name: string, said: string): Promise<void> => {
    [...document.querySelectorAll<HTMLElement>('#shell-tabs [role="tab"]')].find(tab => tab.textContent!.includes(name))!.click();
    await vi.waitFor(() => expect(live()).toContain(said));
  };
  await show("alpha.md", "Opened alpha.md");
  await show("beta.md", "Opened beta.md");
  const renders = host.render.mock.calls.length;
  await show("alpha.md", "Opened alpha.md");
  await show("beta.md", "Opened beta.md");
  expect(host.render).toHaveBeenCalledTimes(renders); // kept, not rendered again
  await show("paper.pdf", "paper.pdf · page 2 of 3 · PDF");
  await show("alpha.md", "Opened alpha.md");
  await show("paper.pdf", "paper.pdf · page 2 of 3 · PDF");
  expect(node("reader-status").textContent).toBe("paper.pdf · page 2 of 3 · PDF"); // not alpha's size
});
