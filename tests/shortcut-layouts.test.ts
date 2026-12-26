import { afterEach, describe, expect, it, vi } from "vitest";
import { leaveToBrowserTab, reachesPage, shortcutKey } from "../src/app/shortcutKey";
import { commandForEvent, registerCommand } from "../src/desktop/commands";
import { mountMenu } from "../src/desktop/shell/menu";
import { mountTabs } from "../src/desktop/shell/tabs";
import { mountDocumentShortcuts } from "../src/ui/DocumentShortcuts";
import { mountEditor } from "../src/ui/Editor";

const cleanups: Array<() => void> = [];
afterEach(() => {
  cleanups.splice(0).forEach(clean => clean());
  leaveToBrowserTab();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

function press(key: string, code: string, init: KeyboardEventInit = {}, target: EventTarget = window): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { key, code, ctrlKey: true, bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
}

function toolbar(): HTMLElement {
  const root = document.createElement("div");
  root.innerHTML = `<div class="workspace-actions"><button data-document-command="new">New</button>
    <button data-document-command="open">Open</button></div>
    <div class="workspace-session"><span class="workspace-privacy"></span><button data-document-command="save">Save</button></div>`;
  document.body.append(root);
  cleanups.push(mountDocumentShortcuts(root));
  return root;
}

describe("shortcuts on other keyboard layouts", () => {
  it.each([["Russian", "ы"], ["Greek", "σ"], ["Arabic", "س"], ["Hebrew", "ד"], ["Russian with Caps Lock", "Ы"]])(
    "Ctrl+S on a %s layout saves instead of opening the browser's save dialog", (_layout, key) => {
      const save = toolbar().querySelector<HTMLButtonElement>('[data-document-command="save"]')!;
      const clicked = vi.fn();
      save.addEventListener("click", clicked);
      expect(press(key, "KeyS").defaultPrevented).toBe(true);
      expect(clicked).toHaveBeenCalledOnce();
    });

  it("reaches the shell's commands, also with Shift and where one key gives two letters", () => {
    for (const [id, keys] of [["t.saveAs", "Mod+Shift+S"], ["t.panel", "Mod+B"], ["t.next", "Alt+Shift+N"]] as const) {
      cleanups.push(registerCommand({ id, title: id, keys: [keys], run: () => {} }));
    }
    expect(commandForEvent(press("Ы", "KeyS", { shiftKey: true }))?.id).toBe("t.saveAs");
    expect(commandForEvent(press("ٍ", "KeyS", { shiftKey: true }))?.id).toBe("t.saveAs");
    expect(commandForEvent(press("لا", "KeyB"))?.id).toBe("t.panel");
    expect(commandForEvent(press("Т", "KeyN", { ctrlKey: false, altKey: true, shiftKey: true }))?.id).toBe("t.next");
  });

  it("formats and finds in the editor", async () => {
    const editor = mountEditor(document.body, { codeTheme: "github", onInput: () => {} });
    cleanups.push(() => editor.destroy());
    editor.setDocument({ id: "a", name: "a.md", text: "слово" });
    editor.input.focus();
    editor.input.setSelectionRange(0, 5);
    expect(press("и", "KeyB", {}, editor.input).defaultPrevented).toBe(true);
    await vi.waitFor(() => expect(editor.input.value).toBe("**слово**"));
    expect(press("а", "KeyF", {}, editor.input).defaultPrevented).toBe(true);
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Find in Markdown");
  });

  it("does not guess where the key types punctuation, which looks the same on a Latin layout", () => {
    // Hebrew KeyW, Arabic Shift+KeyF, and Dvorak, where the comma is on KeyW.
    for (const [key, code] of [["'", "KeyW"], ["[", "KeyF"], [",", "KeyW"]] as const) {
      expect(shortcutKey(new KeyboardEvent("keydown", { key, code })), code).toBe(key);
    }
  });

  it("goes by the letter, not the place, wherever the letter is Latin", () => {
    // Dvorak: "o" is on KeyS and "s" on Semicolon. AZERTY: "a" is on KeyQ. Polish: "ś" is no "s".
    for (const [key, code, letter] of [["o", "KeyS", "o"], ["s", "Semicolon", "s"], ["a", "KeyQ", "a"], ["ś", "KeyS", "ś"],
      ["Dead", "KeyE", "dead"], ["Process", "KeyS", "process"], ["=", "Equal", "="], ["ж", "Semicolon", "ж"]] as const) {
      expect(shortcutKey(new KeyboardEvent("keydown", { key, code })), key).toBe(letter);
    }
  });

  it("leaves AltGr to typing", () => {
    const save = toolbar().querySelector<HTMLButtonElement>('[data-document-command="save"]')!;
    const clicked = vi.fn();
    save.addEventListener("click", clicked);
    expect(press("ы", "KeyS", { modifierAltGraph: true }).defaultPrevented).toBe(false);
    expect(press("ы", "KeyS", { altKey: true }).defaultPrevented).toBe(false);
    expect(clicked).not.toHaveBeenCalled();
  });
});

describe("shortcuts a browser tab keeps for itself", () => {
  const display = (mode: string) => vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === `(display-mode: ${mode})` }));

  function shell(): { menu: HTMLElement; close: HTMLElement } {
    for (const [id, title, keys] of [["t.new", "New document", "Mod+N"], ["t.close", "Close document", "Mod+W"], ["t.open", "Open files…", "Mod+O"]] as const) {
      cleanups.push(registerCommand({ id, title, keys: [keys], run: () => {} }));
    }
    const button = document.createElement("button");
    const menu = document.createElement("div");
    const host = document.createElement("div");
    document.body.append(button, menu, host);
    mountMenu(button, menu, [{ command: "t.new" }, { command: "t.close" }, { command: "t.open" }]);
    mountTabs(host, { activate: () => {}, close: () => {} }).render([{ id: "a", label: "a.md", dirty: false }], "a", false);
    return { menu, close: host.querySelector(".shell-tab-close")! };
  }
  const hints = (menu: HTMLElement) => [...menu.querySelectorAll("button")].map(item => [item.querySelector(".shell-menu-keys")?.textContent, item.getAttribute("aria-keyshortcuts")]);

  it("are not offered in a tab, and still work where the page gets them", () => {
    display("browser");
    leaveToBrowserTab("Mod+N", "Mod+W");
    const { menu, close } = shell();
    expect(hints(menu)).toEqual([[undefined, null], [undefined, null], ["Ctrl+O", "Control+O"]]);
    expect(close.title).toBe("Close a.md");
    expect(commandForEvent(press("w", "KeyW"))?.id).toBe("t.close");
    const root = toolbar();
    const create = root.querySelector<HTMLButtonElement>('[data-document-command="new"]')!;
    expect([create.title, create.getAttribute("aria-keyshortcuts")]).toEqual(["", null]);
    expect(root.querySelector(".workspace-shortcuts")!.textContent).toBe("Ctrl/Cmd+O/S: open/save Markdown");
  });

  it("stay on offer in the installed app's own window and in the Windows app", () => {
    display("standalone");
    leaveToBrowserTab("Mod+N", "Mod+W");
    const { menu, close } = shell();
    expect(hints(menu)[1]).toEqual(["Ctrl+W", "Control+W"]);
    expect(close.title).toBe("Close a.md (Ctrl+W)");
    leaveToBrowserTab(); // Windows never leaves any key to a browser
    expect(reachesPage("Mod+N")).toBe(true);
  });
});
