import {
  MARKS, MARK_LABELS, nextMark, nextOption, type ActionableDocument, type Control, type ControlAction, type Mark,
} from "../../render/actionable";

/**
 * Actionable controls in the reading view (A3). Built from the parsed source, never from
 * authored HTML: marks are checkboxes (a click steps the document's cycle; right click, the
 * context-menu key or Shift+F10 opens all six marks, keys 1-6), choices are radios (arrows move,
 * Space selects), fields edit in place (Enter commits, Escape cancels) and chips step their
 * options. Every write needs a trusted gesture.
 */
export type ControlHandler = (control: Control, action: ControlAction) => void;
let handler: ControlHandler | null = null;
export function setControlHandler(next: ControlHandler | null): void { handler = next; }
/** The registered handler (tests drive write-back through it without a real gesture). */
export function controlHandler(): ControlHandler | null { return handler; }
/** What the desktop reader passes to `decorateControls`: its one module-level handler, read at gesture time. */
export const desktopControlHandler: ControlHandler = (control, action) => handler?.(control, action);

const MARK_CHECKED: Record<Mark, "true" | "false" | "mixed"> = { " ": "false", x: "true", "/": "mixed", "-": "false", "!": "false", "?": "false" };

/** The `data-am-key` a rendered control carries, so focus can return to it after a re-render. */
export function controlKey(control: Control): string {
  return `${control.kind}-${control.line}`;
}

function itemLabel(li: HTMLElement): string {
  const copy = li.cloneNode(true) as HTMLElement;
  copy.querySelectorAll("ul, ol, button, .am-box, .am-radio, input").forEach(node => node.remove());
  return (copy.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 80) || "Item";
}

/** Where a menu is appended: the page's body (desktop) or one element's shadow root (the embed). */
export type MenuHost = HTMLElement | ShadowRoot;

const opened = new WeakMap<Element, { anchor: HTMLElement; close(): boolean }>();
/** Close the open menu, if there is one: with `orphaned`, only when what it was opened on has left the page. True if it held the focus. */
export function closeMenu(host: MenuHost, orphaned = false): boolean {
  const menu = opened.get(host.querySelector(".am-menu") ?? document.body);
  return !!menu && !(orphaned && menu.anchor.isConnected) && menu.close();
}

/** A small menu of choices under `anchor`; digits pick, Escape returns focus. */
function openMenu(
  host: MenuHost, anchor: HTMLElement, title: string, items: Array<{ label: string; current: boolean; pick(event: Event): void }>,
): void {
  const scope = host.getRootNode() as Document | ShadowRoot; // `document` for the body, the shadow root itself otherwise
  closeMenu(host);
  const menu = document.createElement("div");
  menu.className = "am-menu";
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", title);
  const close = (refocus = true): void => { menu.remove(); document.removeEventListener("pointerdown", outside, true); if (refocus) anchor.focus(); };
  opened.set(menu, { anchor, close: () => { const focused = menu.contains(scope.activeElement); close(false); if (focused && anchor.isConnected) anchor.focus({ preventScroll: true }); return focused; } });
  // The path, not the target: a press inside a shadow root is retargeted to its host at `document`.
  const outside = (event: Event): void => { if (!event.composedPath().includes(menu)) close(false); };
  items.forEach((item, index) => {
    const entry = document.createElement("button");
    entry.type = "button";
    entry.className = "am-menu-item";
    entry.setAttribute("role", "menuitemradio");
    entry.setAttribute("aria-checked", String(item.current));
    entry.tabIndex = -1;
    const check = document.createElement("span");
    check.className = "am-menu-check";
    check.textContent = item.current ? "✓" : "";
    check.setAttribute("aria-hidden", "true");
    const text = document.createElement("span");
    text.textContent = item.label;
    const key = document.createElement("kbd");
    key.textContent = String(index + 1);
    key.setAttribute("aria-hidden", "true");
    entry.append(check, text, key);
    entry.addEventListener("click", event => { close(); item.pick(event); });
    menu.append(entry);
  });
  menu.addEventListener("keydown", event => {
    const entries = [...menu.querySelectorAll<HTMLButtonElement>(".am-menu-item")];
    const at = entries.indexOf(scope.activeElement as HTMLButtonElement);
    const move = (to: number): void => { event.preventDefault(); entries[(to + entries.length) % entries.length]?.focus(); };
    if (event.key === "ArrowDown") move(at + 1);
    else if (event.key === "ArrowUp") move(at - 1);
    else if (event.key === "Home") move(0);
    else if (event.key === "End") move(entries.length - 1);
    else if (event.key === "Escape" || event.key === "Tab") { event.preventDefault(); close(); }
    // Pick with the key press itself: a synthetic click is untrusted and would not write.
    else if (/^[1-9]$/.test(event.key) && items[Number(event.key) - 1]) { event.preventDefault(); close(); items[Number(event.key) - 1]!.pick(event); }
  });
  // Position against whatever contains the menu (the page, or the element's positioned wrapper).
  menu.style.left = "0px";
  menu.style.top = "0px";
  host.append(menu);
  const origin = menu.getBoundingClientRect();
  const box = anchor.getBoundingClientRect();
  menu.style.left = `${Math.round(box.left - origin.left)}px`;
  menu.style.top = `${Math.round(box.bottom - origin.top + 4)}px`;
  document.addEventListener("pointerdown", outside, true);
  (menu.querySelector<HTMLElement>('[aria-checked="true"]') ?? menu.querySelector<HTMLElement>(".am-menu-item"))?.focus();
}

function wantsMenu(event: KeyboardEvent): boolean {
  return event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey);
}

/**
 * `onAction` receives every gesture on a control (the host decides what to do with it: the
 * desktop reader writes back, the embedded element dispatches a change event); `menuHost` holds
 * the mark and option menus. Nothing here is shared between callers.
 */
export function decorateControls(root: HTMLElement, actionable: ActionableDocument, onAction: ControlHandler, menuHost: MenuHost): void {
  const act = (event: Event, control: Control, action: ControlAction): void => {
    if (event.isTrusted) onAction(control, action); // Only a real click or key press may write.
  };
  const byLine = new Map(actionable.controls.map(control => [control.line, control]));
  for (const li of root.querySelectorAll<HTMLElement>("li[data-src]")) {
    const control = byLine.get(Number(li.dataset.src!.split("-")[0]));
    if (!control || (control.kind !== "mark" && control.kind !== "choice")) continue;
    const glyph = [...li.querySelectorAll<HTMLElement>(".task-list-item-checkbox, .am-box, .am-radio")].find(node => node.closest("li") === li);
    if (!glyph) continue;
    const button = document.createElement("button");
    button.type = "button";
    button.dataset.amKey = controlKey(control);
    const name = itemLabel(li);
    if (control.kind === "mark") {
      button.className = "am-mark";
      button.setAttribute("role", "checkbox");
      button.setAttribute("aria-checked", MARK_CHECKED[control.state]);
      button.setAttribute("aria-label", `${name} (${MARK_LABELS[control.state]})`);
      const next = nextMark(control.state, actionable.cycle);
      button.title = next ? `${MARK_LABELS[control.state]}: click for ${MARK_LABELS[next].toLowerCase()}; right-click for all marks`
        : `${MARK_LABELS[control.state]}: click or right-click to choose a mark`;
      const box = document.createElement("span");
      box.className = "am-box";
      box.dataset.mark = control.state;
      box.setAttribute("aria-hidden", "true");
      button.append(box);
      const menu = (): void => openMenu(menuHost, button, `Mark ${name}`, MARKS.map(mark => ({
        label: MARK_LABELS[mark], current: mark === control.state, pick: event => act(event, control, { kind: "mark", to: mark }),
      })));
      button.addEventListener("click", event => {
        if (next) act(event, control, { kind: "mark", to: next });
        else if (event.isTrusted) menu();
      });
      button.addEventListener("contextmenu", event => { event.preventDefault(); if (event.isTrusted) menu(); });
      button.addEventListener("keydown", event => { if (wantsMenu(event)) { event.preventDefault(); if (event.isTrusted) menu(); } });
    } else {
      button.className = "am-choice";
      button.setAttribute("role", "radio");
      button.setAttribute("aria-checked", String(control.state === "x"));
      button.setAttribute("aria-label", name);
      button.dataset.group = String(control.group);
      button.title = control.state === "x" ? "Selected: click to clear" : "Click to select";
      const dot = document.createElement("span");
      dot.className = control.state === "x" ? "am-radio am-checked" : "am-radio";
      dot.setAttribute("aria-hidden", "true");
      button.append(dot);
      button.addEventListener("click", event => act(event, control, { kind: "choice" }));
      button.addEventListener("keydown", event => {
        if (!["ArrowDown", "ArrowRight", "ArrowUp", "ArrowLeft"].includes(event.key)) return;
        event.preventDefault();
        // `root` is a staging element whose children move into the page, so query the live tree
        // (the page, or this element's shadow root: another element's group is never reached).
        const group = [...(button.getRootNode() as Document | ShadowRoot).querySelectorAll<HTMLButtonElement>(`.am-choice[data-group="${control.group}"]`)];
        const step = event.key === "ArrowDown" || event.key === "ArrowRight" ? 1 : -1;
        group[(group.indexOf(button) + step + group.length) % group.length]?.focus();
      });
    }
    glyph.replaceWith(button);
    li.classList.add("am-live");
  }
  // One tab stop per choice group: the selected item, or the first.
  const groups = new Map<string, HTMLButtonElement[]>();
  for (const radio of root.querySelectorAll<HTMLButtonElement>(".am-choice")) {
    groups.set(radio.dataset.group!, [...(groups.get(radio.dataset.group!) ?? []), radio]);
  }
  for (const radios of groups.values()) {
    const current = radios.find(radio => radio.getAttribute("aria-checked") === "true") ?? radios[0]!;
    for (const radio of radios) radio.tabIndex = radio === current ? 0 : -1;
    const list = radios[0]!.closest("ul, ol");
    if (list && radios.every(radio => radio.closest("ul, ol") === list)) {
      list.setAttribute("role", "radiogroup");
      list.setAttribute("aria-label", "Choose one");
    }
  }

  for (const field of root.querySelectorAll<HTMLElement>(".am-field[data-am-line]")) {
    const control = byLine.get(Number(field.dataset.amLine));
    const value = field.querySelector<HTMLElement>(".am-field-value");
    if (!control || control.kind !== "field" || !value) continue;
    value.tabIndex = 0;
    value.dataset.amKey = controlKey(control);
    value.setAttribute("role", "button");
    value.setAttribute("aria-label", `Edit ${control.key}: ${control.value || "empty"}`);
    value.title = "Click or press Enter to edit";
    if (!control.value) value.classList.add("is-empty");
    /** What was typed and neither saved nor given up: a click elsewhere, or a change of window. */
    let draft: string | null = null;
    const edit = (): void => {
      const input = document.createElement("input");
      input.type = "text";
      input.className = "am-input";
      input.value = draft ?? control.value;
      input.setAttribute("aria-label", `${control.key} (Enter saves, Escape cancels)`);
      value.hidden = true;
      value.after(input);
      input.focus();
      input.select();
      let done = false;
      const finish = (event: Event | null): void => {
        if (done) return;
        done = true;
        draft = event ? input.value : null; // there again if the write fails
        input.remove();
        value.hidden = false;
        value.focus();
        if (event) act(event, control, { kind: "field", value: input.value });
      };
      input.addEventListener("keydown", event => {
        if (event.isComposing) return; // Enter and Escape belong to the input method (Japanese, Chinese, Korean).
        if (event.key === "Enter") { event.preventDefault(); finish(event); }
        else if (event.key === "Escape") { event.preventDefault(); finish(null); }
      });
      input.addEventListener("blur", () => {
        if (done || !input.ownerDocument.hasFocus()) return; // only another window: the reader comes back to it
        done = true;
        draft = input.value === control.value ? null : input.value;
        input.remove();
        value.hidden = false;
      });
    };
    value.addEventListener("click", event => { if (event.isTrusted) edit(); });
    value.addEventListener("keydown", event => {
      if ((event.key === "Enter" || event.key === " ") && event.isTrusted) { event.preventDefault(); edit(); }
    });
  }

  for (const chip of root.querySelectorAll<HTMLElement>(".am-chip[data-src]")) {
    const control = byLine.get(Number(chip.dataset.src!.split("-")[0]));
    if (!control || control.kind !== "chip") continue;
    const next = nextOption(control.value, control.options);
    chip.tabIndex = 0;
    chip.dataset.amKey = controlKey(control);
    chip.setAttribute("role", "button");
    chip.setAttribute("aria-label", `${control.key}: ${control.value || "none"}. Click for ${next}; right-click for all options`);
    chip.classList.add("am-live");
    const menu = (): void => openMenu(menuHost, chip, control.key, control.options.map(option => ({
      label: option, current: option === control.value, pick: event => act(event, control, { kind: "chip", value: option }),
    })));
    chip.addEventListener("click", event => act(event, control, { kind: "chip", value: next }));
    chip.addEventListener("contextmenu", event => { event.preventDefault(); if (event.isTrusted) menu(); });
    chip.addEventListener("keydown", event => {
      if (wantsMenu(event)) { event.preventDefault(); if (event.isTrusted) menu(); }
      else if (event.key === "Enter" || event.key === " ") { event.preventDefault(); act(event, control, { kind: "chip", value: next }); }
    });
  }
}
