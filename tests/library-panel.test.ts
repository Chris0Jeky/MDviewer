import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectFile } from "../src/desktop/native";

// The Library panel alone; the host's list and scan are stubbed.
const library = vi.hoisted(() => ({ list: vi.fn(), scan: vi.fn(), markSeenMany: vi.fn(), open: vi.fn() }));
vi.mock("../src/desktop/native", () => ({ native: { available: true, library } }));

const file = (name: string, modified: number, extra: Partial<ProjectFile> = {}): ProjectFile =>
  ({ id: `id-${name}`, name: name.split("/").pop()!, relative: name, path: `C:\\work\\${name}`, modified, agent: false, unseen: false, ...extra });
let files: ProjectFile[] = [];
let host: HTMLElement;
let stop = (): void => {};

const project = { id: "p1", name: "board", dir: "C:\\work", path: "C:\\work\\board", at: 1 };
const button = (name: RegExp): HTMLButtonElement | undefined => [...host.querySelectorAll("button")].find(node => name.test(node.textContent));
const listed = (): string[] => [...host.querySelectorAll(".shell-library-files .shell-library-name")].map(node => node.textContent);
const all = (): HTMLButtonElement => button(/^All Markdown/)!;

beforeEach(async () => {
  vi.resetModules();
  vi.stubGlobal("IntersectionObserver", class { observe(): void {} disconnect(): void {} });
  library.list.mockResolvedValue({ recent: [], pinned: [], projects: [project] });
  library.scan.mockImplementation(async () => ({ files: files.map(item => ({ ...item })), truncated: false }));
  library.markSeenMany.mockImplementation(async (ids: string[]) => { for (const item of files) if (ids.includes(item.id)) item.unseen = false; });
  host = document.createElement("div");
  host.getClientRects = () => [{}] as unknown as DOMRectList; // on screen
  document.body.append(host);
  stop = (await import("../src/desktop/shell/library-panel")).mountLibrary(host);
  await vi.waitFor(() => expect(button(/^board$/)).toBeDefined());
});
afterEach(() => { stop(); host.remove(); vi.unstubAllGlobals(); });

async function expand(): Promise<void> {
  button(/^board$/)!.click();
  await vi.waitFor(() => expect(host.querySelector(".shell-library-files")?.childElementCount).toBeGreaterThan(0));
}

describe("a project in the Library", () => {
  it("still lists all its Markdown, newest first, when everything has been seen", async () => {
    files = [file("docs/new.md", 40, { unseen: true }), file("CLAUDE.md", 30, { agent: true }), file(".claude/settings.json", 25, { agent: true }), file("docs/old.markdown", 20), file("read.md", 10)];
    await expand();
    expect(listed()).toEqual(["CLAUDE.md", "settings.json", "new.md"]);
    button(/^Mark all as seen$/)!.click();
    await vi.waitFor(() => expect(listed()).toEqual(["CLAUDE.md", "settings.json"]));
    expect(host.textContent).not.toContain("No agent files or");

    expect(all().textContent).toBe("All Markdown (4)");
    expect(all().getAttribute("aria-expanded")).toBe("false");
    all().click();
    expect(all().getAttribute("aria-expanded")).toBe("true");
    expect(listed().slice(2)).toEqual(["new.md", "CLAUDE.md", "old.markdown", "read.md"]);
    expect(button(/^old\.markdown/)!.title).toBe("old.markdown — docs");
    all().click();
    expect(all().getAttribute("aria-expanded")).toBe("false");
    expect(listed()).toEqual(["CLAUDE.md", "settings.json"]);
  });

  it("shows a large folder in parts, and moves focus to the first new row", async () => {
    files = Array.from({ length: 450 }, (_, i) => file(`n${i}.md`, 1000 - i));
    await expand();
    expect(host.querySelectorAll(".shell-library-files li")).toHaveLength(0); // nothing is built before it is asked for
    all().click();
    expect(listed()).toHaveLength(200);
    button(/^Show 200 more$/)!.click();
    expect(listed()).toHaveLength(400);
    expect(document.activeElement?.textContent).toBe("n200.md");
    button(/^Show 50 more$/)!.click();
    expect(listed()).toHaveLength(450);
    expect(button(/^Show .* more$/)).toBeUndefined();
  });

  it("keeps the open list in place while the library reads again", async () => {
    files = [file("a.md", 2), file("b.md", 1)];
    await expand();
    all().click();
    let finish = (): void => {};
    library.scan.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ files: [file("c.md", 3), ...files], truncated: false }); }));
    window.dispatchEvent(new Event("mdviewer:library-changed")); // as after opening a file
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(listed(), "a list that vanished would throw the panel back to its top").toEqual(["a.md", "b.md"]);
    finish();
    await vi.waitFor(() => expect(listed()).toEqual(["c.md", "a.md", "b.md"]));
    button(/^board$/)!.click();
    expect(host.querySelector(".shell-library-files")).toBeNull();
  });

  it("keeps focus on the same file when a scan replaces the list under it", async () => {
    files = [file("n7.md", 5000, { agent: true }), ...Array.from({ length: 450 }, (_, i) => file(`n${i}.md`, 1000 - i, { relative: `docs/n${i}.md` }))];
    await expand();
    all().click();
    let finish = (found: unknown[]): void => { void found; };
    const rescan = async (): Promise<void> => {
      library.scan.mockImplementationOnce(() => new Promise(resolve => { finish = found => resolve({ files: found, truncated: false }); }));
      window.dispatchEvent(new Event("mdviewer:library-changed"));
      await new Promise(resolve => setTimeout(resolve, 20));
    };
    await rescan();
    button(/^Show 200 more$/)!.click();
    const before = document.activeElement as HTMLElement;
    expect(before.title).toBe("n199.md — docs");
    finish([file("first.md", 6000), ...files]);
    await vi.waitFor(() => expect(before.isConnected).toBe(false));
    expect((document.activeElement as HTMLElement).title).toBe("n199.md — docs");
    // A list of its own: the same file also stands under Agent files.
    await rescan();
    [...host.querySelectorAll<HTMLElement>(".shell-library-all button")].find(node => node.title === "n7.md")!.focus();
    finish(files);
    await vi.waitFor(() => expect(host.textContent).not.toContain("first.md"));
    expect(document.activeElement!.closest(".shell-library-all")).not.toBeNull();
    expect((document.activeElement as HTMLElement).title).toBe("n7.md");
    // The file is gone; then focus was somewhere else.
    await rescan();
    button(/^n7\.md/)!.focus();
    finish(files.slice(1));
    await vi.waitFor(() => expect(host.textContent).not.toContain("Agent files"));
    expect(document.activeElement).toBe(button(/^board$/));
    await rescan();
    expect(document.activeElement).toBe(document.body);
    finish(files);
    await vi.waitFor(() => expect(host.textContent).toContain("Agent files"));
    expect(document.activeElement).toBe(document.body);
  });

  it("marks files seen from the list on show while the library reads again", async () => {
    files = [file("a.md", 2, { unseen: true })];
    await expand();
    library.scan.mockImplementationOnce(() => new Promise(() => {})); // a slow disk
    window.dispatchEvent(new Event("mdviewer:library-changed"));
    await new Promise(resolve => setTimeout(resolve, 20));
    button(/^Mark all as seen$/)!.click();
    await vi.waitFor(() => expect(host.querySelector("[role=status]")!.textContent).toBe("Marked 1 file in board as seen."));
    expect(listed()).toEqual([]);
  });

  it("says so when a folder holds nothing it lists", async () => {
    files = [];
    await expand();
    expect(host.querySelector(".shell-library-files")!.textContent).toBe("No Markdown or agent files here.");
  });
});
