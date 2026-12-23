import { openLibraryEntry } from "../library";
import { native, type DocumentFilter, type DocumentHit, type DocumentSearch, type DocumentStatus } from "../native";

/**
 * The Documents panel: one search box and one list over every Markdown file in the pinned project
 * folders (docs/design/DOCUMENT_INDEX.md). With an empty box it lists documents by the time their
 * text last changed; with words in it, the best matches. The index is native, off until the reader
 * turns it on, and asked only while this panel is on screen. Document text and names reach the
 * page through `textContent` only, and opening goes through opaque ids.
 */
function node<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function button(className: string, text: string, run: () => void): HTMLButtonElement {
  const element = node("button", className, text);
  element.type = "button";
  element.addEventListener("click", run);
  return element;
}

const FILTERS: Array<[DocumentFilter, string, string]> = [
  ["reports", "Reports and plans", "No reports or plans in your project folders yet."],
  ["unread", "Unread", "Nothing new or changed since you last looked."],
  ["all", "All", "No Markdown files in your project folders yet."],
];
const PAGE = 100;
const MATCHES = 30;
/** Wait for a pause in typing, and look for news while the panel is on screen. */
const TYPING_MS = 120;
const POLL_BUSY_MS = 1_000;
const POLL_MS = 5_000;

const DAY = 86_400_000;
const startOfDay = (at: number): number => new Date(at).setHours(0, 0, 0, 0);

/** The heading a document is listed under: "Today", "Yesterday" or its date. */
export function dayLabel(at: number, now: number): string {
  // Rounded: a day with a clock change is 23 or 25 hours long.
  const days = Math.round((startOfDay(now) - startOfDay(at)) / DAY);
  if (days <= 0) return "Today";
  if (days === 1) return "Yesterday";
  const year = new Date(at).getFullYear() === new Date(now).getFullYear() ? undefined : "numeric";
  return new Intl.DateTimeFormat(undefined, { weekday: days < 7 ? "long" : undefined, day: "numeric", month: "long", year }).format(at);
}

const timeOf = (at: number): string => new Intl.DateTimeFormat(undefined, { timeStyle: "short" }).format(at);

const count = (n: number, one: string): string => `${n.toLocaleString()} ${one}${n === 1 ? "" : "s"}`;

/** Asked for before the panel is drawn or its state is known: kept until it can be done. */
let focusWanted = false;
let focusBox: (() => void) | null = null;
/** Put the cursor in the search box (Ctrl+Shift+F). */
export function focusDocuments(): void { focusWanted = true; focusBox?.(); }

export function mountDocuments(host: HTMLElement, search: DocumentSearch): () => void {
  const status = node("p", "shell-library-note shell-docs-status");
  status.setAttribute("role", "status");
  const off = node("div", "shell-docs-off");
  const on = node("div", "shell-docs-on");
  off.hidden = on.hidden = true;
  host.append(off, on, status);

  // ---- Turned off: say what turning it on does. ----
  const turnOn = button("shell-library-action", "Turn on", () => { void turn(true); });
  const addFolder = (): HTMLButtonElement => button("shell-library-action", "Add a folder…", () => {
    void native.library.addProject().then(async added => {
      if (!added) return;
      window.dispatchEvent(new Event("mdviewer:library-changed"));
      await look(true);
    }).catch(fail);
  });
  off.append(
    node("p", "shell-library-note", "See the Markdown in all your project folders in one list, newest first, and search all of it from one box."),
    node("p", "shell-library-note", "MDviewer keeps a word index of those files on this PC. Nothing is sent anywhere, and turning it off deletes the index."),
    turnOn,
  );

  // ---- Turned on. ----
  const box = node("input", "shell-docs-box");
  box.type = "search";
  box.placeholder = "Search all documents";
  box.setAttribute("aria-label", "Search all documents");
  box.maxLength = 500;
  box.spellcheck = false;
  const filters = node("div", "shell-docs-filters");
  filters.setAttribute("role", "group");
  filters.setAttribute("aria-label", "Show");
  const results = node("div", "shell-docs-results");
  const more = button("shell-library-action", "Show more", () => { limit += PAGE; void ask(); });
  more.hidden = true;
  const foot = node("div", "shell-docs-foot");
  foot.append(
    addFolder(),
    button("shell-library-action", "Mark all as read", () => {
      void search.markRead().then(() => { say("Everything is marked as read."); return ask(); }).catch(fail);
    }),
    button("shell-library-action", "Turn off", () => { void turn(false); }),
  );
  on.append(box, filters, results, more, foot);

  let filter: DocumentFilter = "reports";
  let limit = PAGE;
  let version = -1;
  let hasFolders = true;
  /** A message the next progress line must not wipe at once. */
  let saidUntil = 0;
  const say = (text: string): void => { status.textContent = text; saidUntil = Date.now() + 4_000; };
  const fail = (error: unknown): void => say(error instanceof Error ? error.message : String(error));

  for (const [id, label] of FILTERS) {
    const choice = button("shell-docs-filter", label, () => {
      filter = id;
      limit = PAGE;
      for (const other of filters.children) other.setAttribute("aria-pressed", String(other === choice));
      void ask();
    });
    choice.setAttribute("aria-pressed", String(id === filter));
    filters.append(choice);
  }

  function row(hit: DocumentHit, searching: boolean): HTMLLIElement {
    const item = node("li", "shell-docs-item");
    const open = node("button", "shell-library-open shell-docs-open");
    open.type = "button";
    open.dataset.id = hit.id;
    open.title = hit.path;
    const head = node("span", "shell-docs-head");
    head.append(node("span", "shell-docs-title", hit.title || hit.name));
    if (hit.mark) head.append(node("span", "shell-docs-mark", hit.mark === "new" ? "New" : "Changed"));
    const place = [hit.project, ...hit.folder.split(/[\\/]/)].filter(Boolean);
    // The file name is worth its space only when the title does not say it.
    if (hit.title) place.push(hit.name);
    const when = searching ? dayLabel(hit.changed, Date.now()) : timeOf(hit.changed);
    open.append(head, node("span", "shell-docs-place", `${when} · ${place.join(" › ")}`));
    open.addEventListener("click", () => {
      void openLibraryEntry(hit.id).then(opened => { if (opened) open.querySelector(".shell-docs-mark")?.remove(); }, fail);
    });
    item.append(open);
    return item;
  }

  function draw(hits: DocumentHit[], searching: boolean): void {
    // A redraw keeps the reader's place in the list.
    const focused = (document.activeElement as HTMLElement | null)?.closest<HTMLElement>(".shell-docs-open");
    const id = focused && results.contains(focused) ? focused.dataset.id : undefined;
    const parts: HTMLElement[] = [];
    let list: HTMLElement | null = null;
    let day = "";
    for (const hit of hits) {
      const label = searching ? "Best matches" : dayLabel(hit.changed, Date.now());
      if (!list || label !== day) {
        day = label;
        list = node("ul", "shell-library-list");
        parts.push(node("h2", "shell-library-heading", label), list);
      }
      list.append(row(hit, searching));
    }
    results.replaceChildren(...parts);
    if (!hits.length) results.append(node("p", "shell-library-note", emptyText(searching)));
    if (id) [...results.querySelectorAll<HTMLElement>(".shell-docs-open")].find(open => open.dataset.id === id)?.focus();
  }

  function emptyText(searching: boolean): string {
    if (!hasFolders) return "Add a folder that holds your projects to fill this list.";
    if (searching) return "No document has these words.";
    return FILTERS.find(([id]) => id === filter)![2];
  }

  // ---- One question at a time: typing on replaces the waiting one, never queues more. ----
  let asking = false;
  let again = false;
  async function ask(): Promise<void> {
    if (asking) { again = true; return; }
    asking = true;
    try {
      do {
        again = false;
        const text = box.value.trim() ? box.value : "";
        const searching = text !== "";
        filters.hidden = searching;
        try {
          const wanted = searching ? MATCHES : limit;
          const hits = await search.documents(text, filter, wanted);
          if (again) continue;
          draw(hits, searching);
          more.hidden = searching || hits.length < wanted;
          if (searching && hits.length) void quote(hits, text);
        } catch (error) { if (!again) fail(error); }
      } while (again);
    } finally { asking = false; }
  }

  /** The matching line of each result follows the list: it is read from the files themselves. */
  async function quote(hits: DocumentHit[], text: string): Promise<void> {
    const lines = await search.snippets(hits.map(hit => hit.id), text).catch(() => []);
    if (box.value !== text) return;
    const rows = new Map([...results.querySelectorAll<HTMLElement>(".shell-docs-open")].map(open => [open.dataset.id, open]));
    hits.forEach((hit, at) => {
      const line = lines[at];
      const open = rows.get(hit.id);
      if (!line?.length || !open || open.querySelector(".shell-docs-line")) return;
      const quoted = node("span", "shell-docs-line");
      for (const [part, matched] of line) quoted.append(matched ? node("mark", "", part) : part);
      open.append(quoted);
    });
  }

  let typing = 0;
  box.addEventListener("input", () => {
    window.clearTimeout(typing);
    typing = window.setTimeout(() => void ask(), TYPING_MS);
  });
  const rows = (): HTMLElement[] => [...results.querySelectorAll<HTMLElement>(".shell-docs-open")];
  box.addEventListener("keydown", event => {
    if (event.key === "Escape" && box.value) {
      event.preventDefault();
      box.value = "";
      void ask();
    } else if (event.key === "ArrowDown" && rows().length) {
      event.preventDefault();
      rows()[0]!.focus();
    }
  });
  results.addEventListener("keydown", event => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const all = rows();
    const at = all.indexOf(document.activeElement as HTMLElement);
    if (at < 0) return;
    event.preventDefault();
    (event.key === "ArrowUp" && at === 0 ? box : all[at + (event.key === "ArrowDown" ? 1 : -1)])?.focus();
  });

  async function turn(next: boolean): Promise<void> {
    if (!next && !window.confirm("Turn off the document list? Its index is deleted. Your files are not touched.")) return;
    turnOn.disabled = true;
    try {
      await search.turn(next);
      box.value = "";
      version = -1;
      results.replaceChildren();
      await look(true);
      turnOn.disabled = false; // A disabled button cannot take focus.
      (next ? box : turnOn).focus();
    } catch (error) { fail(error); } finally { turnOn.disabled = false; }
  }

  // ---- Follow the index while the panel is on screen, and only then. ----
  function tell(state: DocumentStatus): void {
    if (Date.now() < saidUntil) return;
    const text = !state.on ? ""
      : state.failed ? "The document list stopped working. Turn it off and on again to rebuild it."
      : !state.indexing ? ""
      : state.total ? `Reading ${state.done.toLocaleString()} of ${count(state.total, "changed file")}…`
      : "Looking through your folders…";
    // Assigned only on a change, so a screen reader is not told the same thing every second.
    if (status.textContent !== text) status.textContent = text;
  }

  let timer = 0;
  let closed = false;
  const visible = (): boolean => !document.hidden && host.getClientRects().length > 0;
  /** Read the index's state, and the list again when documents changed; `wake` checks the folders. */
  async function look(wake: boolean): Promise<void> {
    window.clearTimeout(timer);
    if (closed || !visible()) return;
    let next = POLL_MS;
    try {
      const state = await search.status(wake);
      if (closed) return;
      off.hidden = state.on;
      on.hidden = !state.on;
      if (focusWanted) focusBox?.();
      if (state.on && wake) hasFolders = (await native.library.list()).projects.length > 0;
      tell(state);
      if (state.indexing) next = POLL_BUSY_MS;
      // Never move a list the reader is pointing at or stepping through, unless they just came back.
      const inUse = results.childElementCount > 0 && (results.matches(":hover") || results.contains(document.activeElement));
      if (state.on && (version < 0 || (state.version !== version && !inUse))) {
        version = state.version;
        await ask();
      }
    } catch (error) { fail(error); }
    window.clearTimeout(timer);
    if (!closed) timer = window.setTimeout(() => void look(false), next);
  }

  const shown = new IntersectionObserver(entries => { if (entries.some(entry => entry.isIntersecting)) void look(true); });
  shown.observe(host);
  const wake = (): void => { void look(true); };
  const forget = (): void => { version = -1; void look(true); };
  document.addEventListener("visibilitychange", wake);
  window.addEventListener("mdviewer:library-changed", forget);
  focusBox = () => {
    if (on.hidden && off.hidden) return; // Just mounted: `look` comes back here once it knows.
    focusWanted = false;
    if (on.hidden) turnOn.focus();
    else { box.focus(); box.select(); }
  };
  return () => {
    closed = true;
    focusBox = null;
    window.clearTimeout(timer);
    window.clearTimeout(typing);
    shown.disconnect();
    document.removeEventListener("visibilitychange", wake);
    window.removeEventListener("mdviewer:library-changed", forget);
  };
}
