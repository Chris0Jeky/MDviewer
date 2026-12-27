/**
 * The letter a shortcut means. Russian, Greek, Arabic or Hebrew layouts put their own letter in
 * `event.key`, so Ctrl+S would never match; then the key's place on the keyboard decides. A Latin
 * letter always wins, which keeps Dvorak and AZERTY right, and AltGr types characters, not shortcuts.
 * Punctuation (Hebrew KeyW types ') stays itself: it says nothing about which script the layout has.
 */
export function shortcutKey(event: KeyboardEvent): string {
  // Arabic KeyB gives two letters (lam-alef), and Shift gives vowel marks on others.
  const foreign = /^(?:(?!\p{Script=Latin})[\p{L}\p{M}])+$/u.test(event.key);
  const place = foreign && !event.getModifierState("AltGraph") ? /^Key([A-Z])$/.exec(event.code)?.[1] : undefined;
  return (place ?? event.key).toLowerCase();
}

/** Shortcuts a browser tab acts on itself (Ctrl+W closes it, Ctrl+N opens a window), so nothing here may offer them. */
let kept: readonly string[] = [];

/** The shell calls this once, in a browser. An installed app has its own window, where the page does get these keys. */
export function leaveToBrowserTab(...keys: string[]): void {
  const ownWindow = ["standalone", "minimal-ui", "window-controls-overlay"]
    .some(mode => window.matchMedia?.(`(display-mode: ${mode})`).matches);
  kept = ownWindow ? [] : keys;
}

export function reachesPage(key: string): boolean {
  return !kept.includes(key);
}
