import { reachesPage, shortcutKey } from "../app/shortcutKey";

/** Keyboard access to the existing local document actions, never a second save path. */
export function mountDocumentShortcuts(root: HTMLElement, options: { ownedSave?: boolean } = {}): () => void {
  const open = root.querySelectorAll<HTMLButtonElement>('.workspace-actions > button[data-document-command="open"]');
  const save = root.querySelectorAll<HTMLButtonElement>('.workspace-session > button[data-document-command="save"]');
  const create = root.querySelectorAll<HTMLButtonElement>('.workspace-actions > button[data-document-command="new"]');
  const privacy = root.querySelector<HTMLElement>(".workspace-session > .workspace-privacy");
  const target = root.ownerDocument.defaultView;
  if (open.length !== 1 || save.length !== 1 || create.length > 1 || !privacy || !target) {
    throw new Error("MDviewer: local document shortcut controls failed to mount.");
  }
  // When the host owns Save (Windows: Ctrl+S saves the file in place), the copy
  // button must not advertise or receive Ctrl+S.
  const actions = new Map<string, HTMLButtonElement>([["o", open[0]!]]);
  if (!options.ownedSave) actions.set("s", save[0]!);
  if (create[0]) actions.set("n", create[0]);
  const previous = [...actions.values()].map((button) => ({
    button, title: button.getAttribute("title"), keys: button.getAttribute("aria-keyshortcuts"),
  }));
  // In a browser tab Ctrl+N opens a window: New keeps its button and gets no hint.
  const offersNew = create.length > 0 && reachesPage("Mod+N");
  for (const [key, button] of actions) {
    if (key === "n" && !offersNew) continue;
    button.setAttribute("aria-keyshortcuts", `Control+${key} Meta+${key}`);
    const hint = `Ctrl/Cmd+${key.toUpperCase()}`;
    button.title = button.title ? `${button.title} (${hint})` : hint;
  }
  const hint = root.ownerDocument.createElement("span");
  hint.className = "workspace-shortcuts";
  hint.textContent = options.ownedSave
    ? `Ctrl+${offersNew ? "N/O: new/open" : "O: open"} · Ctrl+S: save · Ctrl+Shift+S: save as`
    : offersNew
      ? "Ctrl/Cmd+N/O/S: new/open/save Markdown"
      : "Ctrl/Cmd+O/S: open/save Markdown";
  const navigationHint = privacy.querySelector<HTMLElement>(".workspace-navigation-shortcuts");
  if (navigationHint) hint.append(" · ", navigationHint);
  privacy.append(hint);
  // Below a wide window the style sheet keeps this line for screen readers only; the
  // session chip then carries it as a tooltip (workspace.css).
  const chip = root.querySelector<HTMLElement>(".workspace-session > .workspace-local");
  if (chip) chip.title = hint.textContent ?? "";

  function onKeyDown(event: KeyboardEvent): void {
    if (!root.isConnected || event.defaultPrevented || event.isComposing ||
      event.altKey || event.shiftKey || event.ctrlKey === event.metaKey) return;
    const button = actions.get(shortcutKey(event));
    if (!button) return;
    // App teardown can remove Toolbar while leaving its root connected.
    if (!button.isConnected || !root.contains(button)) return;
    // Even with no document or a held key, never fall through to saving app HTML.
    event.preventDefault();
    if (!event.repeat && !button.disabled) button.click();
  }
  target.addEventListener("keydown", onKeyDown);
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    target.removeEventListener("keydown", onKeyDown);
    if (navigationHint?.isConnected) privacy.append(navigationHint);
    hint.remove();
    chip?.removeAttribute("title");
    for (const { button, title, keys } of previous) {
      if (title === null) button.removeAttribute("title");
      else button.setAttribute("title", title);
      if (keys === null) button.removeAttribute("aria-keyshortcuts");
      else button.setAttribute("aria-keyshortcuts", keys);
    }
  };
}
