import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { registerCommand } from "../src/desktop/commands";
import { openPalette } from "../src/desktop/shell/palette";

// As in browsers: close() gives focus back at once, and the close event comes in a later task.
const prototype = HTMLDialogElement.prototype;
const { showModal, close } = prototype;
const cleanups: Array<() => void> = [];
const node = (id: string): HTMLElement => document.getElementById(id)!;

beforeEach(() => {
  let before: HTMLElement | null = null;
  prototype.showModal = function () { before = document.activeElement as HTMLElement; this.setAttribute("open", ""); };
  prototype.close = function () { this.removeAttribute("open"); before?.focus(); setTimeout(() => this.dispatchEvent(new Event("close"))); };
  document.body.innerHTML = '<article id="doc" tabindex="-1"></article><textarea id="source"></textarea>' +
    '<div id="shell-tabs"><div role="tab" aria-selected="true" tabindex="0" id="tab"></div></div>';
  node("doc").focus();
});
afterEach(() => { cleanups.splice(0).forEach(clean => clean()); prototype.showModal = showModal; prototype.close = close; });

async function choose(title: string, run: () => void | Promise<void>): Promise<void> {
  cleanups.push(registerCommand({ id: `t.${title}`, title, run }));
  await openPalette({ documents: () => [], recent: async () => [], activate: () => {}, openRecent: () => {} });
  const input = document.querySelector<HTMLInputElement>(".shell-palette-input")!;
  input.value = title;
  input.dispatchEvent(new Event("input"));
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", cancelable: true }));
  await vi.waitFor(() => expect(document.querySelector(".shell-palette")).toBeNull());
}

it("leaves focus where the chosen command put it", async () => {
  await choose("Go to the document tabs", () => node("tab").focus());
  expect(document.activeElement).toBe(node("tab"));
  node("doc").focus();
  await choose("Edit the source", async () => { await Promise.resolve(); node("source").focus(); });
  expect(document.activeElement).toBe(node("source"));
});

it("gives focus back after a command that does not move it", async () => {
  await choose("Larger text", () => {});
  expect(document.activeElement).toBe(node("doc"));
});

it("goes to the active tab when the command removed what had focus", async () => {
  await choose("Close document", () => node("doc").remove());
  expect(document.activeElement).toBe(node("tab"));
});

it("gives focus back when dismissed", async () => {
  await openPalette({ documents: () => [], recent: async () => [], activate: () => {}, openRecent: () => {} });
  node("source").focus(); // a press on the backdrop may already have moved it
  document.querySelector<HTMLDialogElement>(".shell-palette")!.dispatchEvent(new Event("close"));
  expect(document.activeElement).toBe(node("doc"));
});

it("lists a section whose title starts with the query, however many others only contain it", async () => {
  const labels = [...Array.from({ length: 60 }, (_, at) => `Part ${at}: introduction`), "Introduction"];
  await openPalette({ documents: () => [], recent: async () => [], activate: () => {}, openRecent: () => {}, sections: () => labels.map(label => ({ label, run: () => {} })) });
  const input = document.querySelector<HTMLInputElement>(".shell-palette-input")!;
  input.value = "introduction";
  input.dispatchEvent(new Event("input"));
  expect(document.querySelector('[role="option"]')?.textContent).toMatch(/^Introduction/);
  document.querySelector<HTMLDialogElement>(".shell-palette")!.dispatchEvent(new Event("close"));
});
