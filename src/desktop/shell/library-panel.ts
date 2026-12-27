import { native, type LibraryEntry, type ProjectFile } from "../native";
import { isMarkdownName } from "../hosts/paths";
import { expandedProjects, openLibraryEntry } from "../library";

/**
 * The Library panel body (S4 panel): Pinned, Recent, Projects and Activity from the native
 * library. A project expands to its Agent files first, then other Markdown files changed
 * since you last looked, then a closed list of all its Markdown. Paths are display text only; opening goes through opaque ids.
 *
 * Two different marks, never colour alone: a tab's filled dot means unsaved changes; here a
 * hollow diamond means the file changed on disk since you last viewed it.
 */
function node<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

const CHANGED = "Changed on disk since you last viewed it";
/** Bound each expanded project group so a large agent tree cannot flood the panel. */
const GROUP_LIMIT = 50;
/** All Markdown shows this many rows at a time: a scan lists up to 5,000 files. */
const ALL_STEP = 200;
/** Rows asked for in each open All Markdown list, by project: like `expandedProjects`, it outlives a re-read. */
const allShown = new Map<string, number>();

function fileButton(label: string, detail: string, open: () => void, changed = false): HTMLElement {
  const item = node("li", "shell-library-item");
  const button = node("button", "shell-library-open");
  button.type = "button";
  button.title = detail ? `${label} — ${detail}` : label;
  button.append(node("span", "shell-library-name", label));
  if (detail) button.append(node("span", "shell-library-detail", detail));
  if (changed) {
    const mark = node("span", "shell-changed");
    mark.setAttribute("role", "img");
    mark.setAttribute("aria-label", CHANGED);
    mark.title = CHANGED;
    button.append(mark);
  }
  button.addEventListener("click", open);
  item.append(button);
  return item;
}

function section(title: string, empty: string): { root: HTMLElement; list: HTMLUListElement; heading: HTMLElement } {
  const root = node("section", "shell-library-section");
  const heading = node("h2", "shell-library-heading", title);
  const list = node("ul", "shell-library-list");
  root.append(heading, list);
  list.dataset.empty = empty;
  return { root, list, heading };
}

function folderOf(entry: LibraryEntry): string {
  return entry.dir.split(/[\\/]/).filter(Boolean).slice(-2).join("\\");
}

export function mountLibrary(host: HTMLElement): () => void {
  if (!native.available) {
    host.append(node("p", "shell-library-note", "Pinned files, recent files and projects need local file access (a Chromium-based browser) or the Windows app."));
    return () => undefined;
  }
  const status = node("p", "shell-library-note");
  status.setAttribute("role", "status");
  host.append(status);
  const fail = (error: unknown): void => { status.textContent = error instanceof Error ? error.message : String(error); };
  const pinned = section("Pinned", "Pin a document from the palette (Ctrl+K).");
  const recent = section("Recent", "Files you open appear here.");
  const projects = section("Projects", "Pin a folder to see its Markdown and agent files.");
  const activity = section("Activity", "Nothing has changed in your projects since you last looked.");
  // A removed row takes its button with it: focus lands on the section heading instead.
  for (const part of [pinned, recent, projects, activity]) part.heading.tabIndex = -1;
  // Announce changes from this panel too (main.ts retries local images and clears folder offers),
  // while suppressing only this panel's own refresh listener because the action refreshes itself.
  let announcing = false;
  const announceChange = (): void => {
    announcing = true;
    try { window.dispatchEvent(new Event("mdviewer:library-changed")); } finally { announcing = false; }
  };
  const addProject = node("button", "shell-library-action", "Pin a project folder…");
  addProject.type = "button";
  addProject.addEventListener("click", async () => {
    try {
      if (await native.library.addProject()) { announceChange(); await refresh(); }
    } catch (error) { fail(error); }
  });
  projects.heading.after(addProject);
  // Activity scans every project, so it runs only while shown.
  const showActivity = node("button", "shell-library-toggle shell-library-subtoggle", "Changed since you looked");
  showActivity.type = "button";
  showActivity.setAttribute("aria-expanded", "false");
  showActivity.addEventListener("click", () => {
    showActivity.setAttribute("aria-expanded", String(showActivity.getAttribute("aria-expanded") !== "true"));
    void loadActivity();
  });
  activity.heading.after(showActivity);
  activity.list.hidden = true;
  host.append(pinned.root, recent.root, projects.root, activity.root);

  const open = (id: string) => () => { void openLibraryEntry(id).then(refresh, () => undefined); };
  /** A small text button beside a row; the library re-reads after it acts and says what happened. */
  function mini(label: string, name: string, heading: HTMLElement, run: () => Promise<string>): HTMLButtonElement {
    const button = node("button", "shell-library-mini", label);
    button.type = "button";
    button.setAttribute("aria-label", `${label} ${name}`);
    button.addEventListener("click", () => {
      const settle = (): void => { if (!host.contains(document.activeElement)) heading.focus(); };
      void run().then(
        done => refresh().then(listed => { if (listed) status.textContent = done; settle(); }),
        error => refresh().then(() => { fail(error); settle(); }),
      );
    });
    return button;
  }

  let activityRun = 0;
  async function loadActivity(): Promise<void> {
    const run = ++activityRun;
    const shown = showActivity.getAttribute("aria-expanded") === "true";
    activity.list.hidden = !shown;
    if (!shown) { activity.list.replaceChildren(); return; }
    if (!activity.list.childElementCount) activity.list.append(node("li", "shell-library-note", "Looking for changes…"));
    let view;
    try { view = await native.library.list(); }
    catch (error) {
      if (run === activityRun) activity.list.replaceChildren(node("li", "shell-library-note", `Activity is unavailable: ${error instanceof Error ? error.message : String(error)}`));
      return;
    }
    const changed: Array<{ file: ProjectFile; project: LibraryEntry }> = [];
    let truncated = false;
    let unreadable = 0;
    for (const project of view.projects) {
      try {
        const scan = await native.library.scan(project.id);
        truncated ||= scan.truncated;
        for (const file of scan.files) if (file.unseen) changed.push({ file, project });
      } catch { unreadable++; }
      if (run !== activityRun) return; // A newer load owns the list.
    }
    changed.sort((a, b) => b.file.modified - a.file.modified);
    activity.list.replaceChildren(...changed.slice(0, 20).map(({ file, project }) =>
      fileButton(file.name, `${project.name}\\${file.relative.replace(/[\\/]?[^\\/]*$/, "")}`.replace(/\\$/, ""), open(file.id), true)));
    if (unreadable) activity.list.append(node("li", "shell-library-note", `${unreadable} ${unreadable === 1 ? "project" : "projects"} could not be read.`));
    if (truncated) activity.list.append(node("li", "shell-library-note", "A project is large; only its first files were scanned."));
  }

  /** Every Markdown file of a project, newest first as the scan gives them; its rows are made when asked for. */
  function allMarkdown(project: LibraryEntry, markdown: readonly ProjectFile[]): HTMLElement {
    const group = node("div", "shell-library-all");
    const label = `All Markdown (${markdown.length.toLocaleString("en-US")})`;
    const toggle = node("button", "shell-library-toggle shell-library-subtoggle", label);
    const more = node("button", "shell-library-action");
    toggle.type = more.type = "button";
    const list = node("ul", "shell-library-list");
    list.setAttribute("aria-label", label);
    const draw = (): void => {
      const shown = Math.min(allShown.get(project.id) ?? 0, markdown.length);
      toggle.setAttribute("aria-expanded", String(shown > 0));
      if (!shown) { list.replaceChildren(); list.remove(); more.remove(); return; }
      for (const file of markdown.slice(list.childElementCount, shown)) list.append(fileRow(file));
      group.append(list);
      more.textContent = `Show ${Math.min(ALL_STEP, markdown.length - shown)} more`;
      if (shown < markdown.length) group.append(more); else more.remove();
    };
    toggle.addEventListener("click", () => {
      if (!allShown.delete(project.id)) allShown.set(project.id, ALL_STEP);
      draw();
    });
    more.addEventListener("click", () => {
      const next = list.childElementCount;
      allShown.set(project.id, next + ALL_STEP);
      draw();
      list.children[next]?.querySelector("button")?.focus();
    });
    group.append(toggle);
    draw();
    return group;
  }
  const fileRow = (file: ProjectFile): HTMLElement =>
    fileButton(file.name, file.relative.replace(/[\\/]?[^\\/]*$/, ""), open(file.id), file.unseen);

  /** The row on show for each project, and its newest scan: a re-read replaces the one and overtakes the other. */
  const rows = new Map<string, { item: HTMLElement; toggle: HTMLButtonElement }>();
  const scans = new Map<string, object>();
  async function expand(project: LibraryEntry, keep = false): Promise<void> {
    const row = rows.get(project.id);
    if (!row) return;
    const expanded = row.toggle.getAttribute("aria-expanded") === "true";
    if (!keep) row.toggle.setAttribute("aria-expanded", String(!expanded));
    const run = {};
    scans.set(project.id, run);
    if (expanded && !keep) {
      row.item.querySelector(".shell-library-files")?.remove();
      expandedProjects.delete(project.id);
      return;
    }
    expandedProjects.add(project.id);
    const files = node("div", "shell-library-files");
    try {
      const scan = await native.library.scan(project.id);
      const agent = scan.files.filter(file => file.agent);
      const changed = scan.files.filter(file => !file.agent && file.unseen);
      const groups: Array<[string, ProjectFile[]]> = [
        ["Agent files", agent.slice(0, GROUP_LIMIT)],
        ["Changed since you looked", changed.slice(0, GROUP_LIMIT)],
      ];
      for (const [title, list] of groups) {
        if (!list.length) continue;
        files.append(node("h3", "shell-library-subheading", title));
        const ul = node("ul", "shell-library-list");
        for (const file of list) ul.append(fileRow(file));
        files.append(ul);
      }
      if (agent.length > GROUP_LIMIT) files.append(node("p", "shell-library-note", `Only the first ${GROUP_LIMIT} of ${agent.length} agent files are listed.`));
      if (changed.length > GROUP_LIMIT) files.append(node("p", "shell-library-note", `Only the first ${GROUP_LIMIT} of ${changed.length} changed files are listed.`));
      // Only what is listed here is marked: the batched command persists every stamp in one write,
      // and files hidden beyond the group cap were never shown.
      const unseen = groups.flatMap(([, list]) => list).filter(file => file.unseen);
      if (unseen.length) {
        const seen = node("button", "shell-library-action", "Mark all as seen");
        seen.type = "button";
        seen.addEventListener("click", () => {
          void native.library.markSeenMany(unseen.map(file => file.id))
            .then(() => expand(project, true))
            .then(() => {
              status.textContent = `Marked ${unseen.length} ${unseen.length === 1 ? "file" : "files"} in ${project.name} as seen.`;
              if (!host.contains(document.activeElement)) rows.get(project.id)?.toggle.focus();
              return showActivity.getAttribute("aria-expanded") === "true" ? loadActivity() : undefined;
            }, fail);
        });
        files.append(seen);
      }
      const markdown = scan.files.filter(file => isMarkdownName(file.name));
      if (markdown.length) files.append(allMarkdown(project, markdown));
      if (!scan.files.length) files.append(node("p", "shell-library-note", "No Markdown or agent files here."));
      if (scan.truncated) files.append(node("p", "shell-library-note", "This folder is large; only the first files were scanned."));
    } catch (error) {
      files.replaceChildren(node("p", "shell-library-note", error instanceof Error ? error.message : String(error)));
    }
    const item = rows.get(project.id)?.item;
    if (!item || scans.get(project.id) !== run) return;
    // The last list stays until this one is there, or the panel would lose its place in a long one.
    const last = item.querySelector(".shell-library-files");
    const held = last?.contains(document.activeElement) ? document.activeElement as HTMLElement : null;
    last?.remove();
    item.append(files);
    if (!held) return;
    // Focus stays on the same file, in the same one of the two lists that can show it.
    const inAll = (button: Element): boolean => !!button.closest(".shell-library-all");
    const all = inAll(held);
    const same = [...files.querySelectorAll("button")].find(button => button.title === held.title && button.className === held.className && inAll(button) === all);
    (same ?? rows.get(project.id)!.toggle).focus({ preventScroll: true });
  }

  /** Re-read the library; false when it could not be listed (the error is shown instead). */
  async function refresh(): Promise<boolean> {
    let view;
    try { view = await native.library.list(); }
    catch (error) { fail(error); return false; }
    status.textContent = "";
    const pinnedIds = new Set(view.pinned.map(entry => entry.id));
    pinned.list.replaceChildren(...view.pinned.map(entry => {
      const item = fileButton(entry.name, folderOf(entry), open(entry.id));
      item.append(mini("Unpin", entry.name, pinned.heading, async () => { await native.library.unpin(entry.id); return `Unpinned ${entry.name}.`; }));
      return item;
    }));
    recent.list.replaceChildren(...view.recent.slice(0, 15).map(entry => {
      const item = fileButton(entry.name, folderOf(entry), open(entry.id));
      if (!pinnedIds.has(entry.id)) {
        item.append(mini("Pin", entry.name, recent.heading, async () => {
          if (!await native.library.pinEntry(entry.id)) {
            throw new Error(`Could not pin ${entry.name}: at most 64 files can be pinned, or it is no longer in the library.`);
          }
          return `Pinned ${entry.name}.`;
        }));
      }
      item.append(mini("Remove", `${entry.name} from Recent`, recent.heading, async () => {
        await native.library.forget(entry.id);
        return `Removed ${entry.name} from Recent.`;
      }));
      return item;
    }));
    const known = new Set(view.projects.map(project => project.id));
    for (const id of expandedProjects) if (!known.has(id)) expandedProjects.delete(id);
    const before = new Map([...rows].map(([id, { item }]) => [id, item.querySelector(".shell-library-files")]));
    rows.clear();
    projects.list.replaceChildren(...view.projects.map(project => {
      const item = node("li", "shell-library-project");
      const row = node("div", "shell-library-item");
      const toggle = node("button", "shell-library-toggle", project.name);
      toggle.type = "button";
      toggle.setAttribute("aria-expanded", "false");
      toggle.title = project.path;
      toggle.addEventListener("click", () => { void expand(project); });
      row.append(toggle, mini("Remove", `project ${project.name}`, projects.heading, async () => {
        await native.library.unpin(project.id);
        announceChange();
        return `Removed the project ${project.name}. No file was deleted.`;
      }));
      item.append(row);
      rows.set(project.id, { item, toggle });
      if (expandedProjects.has(project.id)) {
        toggle.setAttribute("aria-expanded", "true");
        const files = before.get(project.id);
        if (files) item.append(files);
        void expand(project, true);
      }
      return item;
    }));
    // Not awaited: an action is announced without waiting for every project to be scanned.
    if (showActivity.getAttribute("aria-expanded") === "true") void loadActivity();
    return true;
  }

  // The panel stays mounted while hidden (Outline tab, closed sidebar): re-read and scan only while
  // the Library is on screen, and catch up once when it shows again.
  let stale = false;
  const visible = (): boolean => host.getClientRects().length > 0;
  const refreshIfShown = (): void => { if (visible()) { stale = false; void refresh(); } else stale = true; };
  const shown = new IntersectionObserver(entries => { if (stale && entries.some(entry => entry.isIntersecting)) refreshIfShown(); });
  shown.observe(host);
  void refresh();
  // Refresh when the window regains focus (files may have changed) unless the user is in the list,
  // and whenever a pin, project or clear happens elsewhere.
  const onFocus = (): void => { if (!host.contains(document.activeElement)) refreshIfShown(); };
  const onLibraryChanged = (): void => { if (!announcing) refreshIfShown(); };
  window.addEventListener("focus", onFocus);
  window.addEventListener("mdviewer:library-changed", onLibraryChanged);
  return () => {
    shown.disconnect();
    window.removeEventListener("focus", onFocus);
    window.removeEventListener("mdviewer:library-changed", onLibraryChanged);
  };
}
