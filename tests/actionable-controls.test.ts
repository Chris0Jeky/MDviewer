import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS } from "../src/app/settings";
import { renderReaderDocument } from "../src/desktop/render";
import { closeMenu, setControlHandler } from "../src/desktop/reader/controls";

/** jsdom's own events are never trusted; these listeners see what a real press gives them. */
function trusted<T extends Event>(event: T): T {
  return new Proxy(event, { get: (target, key) => key === "isTrusted" ? true : typeof Reflect.get(target, key, target) === "function" ? (Reflect.get(target, key, target) as () => unknown).bind(target) : Reflect.get(target, key, target) as unknown });
}
const add = EventTarget.prototype.addEventListener;
async function page(text: string): Promise<HTMLElement> {
  vi.spyOn(EventTarget.prototype, "addEventListener").mockImplementation(function (this: EventTarget, type, listener, options) {
    add.call(this, type, typeof listener === "function" ? event => { listener.call(this, trusted(event)); } : listener, options);
  });
  const { document: shown } = await renderReaderDocument(text, DEFAULT_SETTINGS);
  document.body.replaceChildren(shown);
  return shown;
}
afterEach(() => { vi.restoreAllMocks(); setControlHandler(null); document.body.replaceChildren(); });

describe("editing a field on the page", () => {
  const open = (shown: HTMLElement): HTMLInputElement => {
    shown.querySelector<HTMLElement>(".am-field-value")!.click();
    return shown.querySelector<HTMLInputElement>(".am-input")!;
  };

  it("keeps what was typed when the reader clicks elsewhere, until it is saved or given up", async () => {
    const act = vi.fn();
    setControlHandler(act);
    const shown = await page("owner:: Sam\n\nText\n");
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    let input = open(shown);
    input.value = "Kit Marlowe";
    input.dispatchEvent(new FocusEvent("blur"));
    expect(shown.querySelector(".am-input")).toBeNull();
    input = open(shown);
    expect(input.value).toBe("Kit Marlowe");
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(open(shown).value).toBe("Sam");
    expect(act).not.toHaveBeenCalled();
  });

  it("stays open while another window is in front", async () => {
    const shown = await page("owner:: Sam\n");
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    const input = open(shown);
    input.dispatchEvent(new FocusEvent("blur"));
    expect(shown.contains(input)).toBe(true);
  });

  it("does not save on the Enter that picks a word of an input method", async () => {
    const act = vi.fn();
    setControlHandler(act);
    const input = open(await page("owner:: Sam\n"));
    input.value = "にほ";
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true }));
    expect(act).not.toHaveBeenCalled();
    input.value = "日本";
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(act).toHaveBeenCalledWith(expect.objectContaining({ kind: "field", line: 1 }), { kind: "field", value: "日本" });
  });

  it("a menu closes on request and gives the focus back", async () => {
    const shown = await page("- [ ] one\n");
    const mark = shown.querySelector<HTMLElement>(".am-mark")!;
    mark.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    expect(document.querySelector(".am-menu")).not.toBeNull();
    closeMenu(document.body);
    expect(document.querySelector(".am-menu")).toBeNull();
    expect(document.activeElement).toBe(mark);
  });

  it("a menu that closes takes no focus from where the reader types", async () => {
    const shown = await page("- [ ] one\n");
    const mark = shown.querySelector<HTMLElement>(".am-mark")!;
    mark.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    const editor = document.body.appendChild(document.createElement("textarea"));
    editor.focus();
    expect(closeMenu(document.body, true)).toBe(false); // its item is still there
    expect(document.querySelector(".am-menu")).not.toBeNull();
    mark.remove();
    expect(closeMenu(document.body, true)).toBe(false);
    expect(document.querySelector(".am-menu")).toBeNull();
    expect(document.activeElement).toBe(editor);
  });
});
