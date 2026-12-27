import type { Page } from "@playwright/test";
import { test, expect, documentTabs, readyReader, writeFile } from "../desktop-e2e/helpers";

/**
 * The persisted Library and session on the browser host (web parity W5). Chromium stores File
 * System Access handles and display metadata in the IndexedDB handle store (`mdviewer.library.v1`)
 * and reopens bound files after reload; the shared picker override hands the app OPFS handles.
 * Firefox has no File System Access API: the panel says so and nothing opens IndexedDB.
 */
const panel = (page: Page) => page.locator("#shell-panel");

async function openLibrary(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Library and outline" }).click();
  await page.getByRole("tab", { name: "Library" }).click();
  await expect(panel(page).getByRole("heading", { name: "Recent" })).toBeVisible();
}

async function runCommand(page: Page, text: string): Promise<void> {
  await page.keyboard.press("Control+K");
  await page.getByRole("combobox", { name: "Search commands, sections and files" }).fill(text);
  await page.keyboard.press("Enter");
}

async function pinProject(page: Page, folder: string): Promise<void> {
  await page.evaluate(name => { window.__folder = name; }, folder);
  await runCommand(page, "Pin a project folder");
  await expect(page.locator("#reader-notice")).toContainText("Project pinned to the library.");
}

async function openPicked(page: Page, path: string, heading: string): Promise<void> {
  await page.evaluate(picked => { window.__pick = [picked]; }, path);
  await page.keyboard.press("Control+O");
  await readyReader(page, heading);
}

interface RecordSummary {
  revision: number;
  state: {
    version: number;
    clearEpoch: number;
    sessionEpoch: number;
    sessionActive?: string;
    restoreOff: boolean;
    recent: Array<Record<string, unknown>>;
    pinned: Array<Record<string, unknown>>;
    projects: Array<Record<string, unknown>>;
    seen: Array<{ key: string; at: number }>;
    session: Array<Record<string, unknown>>;
  };
}

/** Read the single stored record, projecting handles to their kind/name/methods (structured clones are not serializable). */
async function libraryRecord(page: Page): Promise<RecordSummary | null> {
  return page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("mdviewer.library.v1");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      if (!db.objectStoreNames.contains("state")) return null;
      const record = await new Promise<{ revision: number; state: unknown } | undefined>((resolve, reject) => {
        const tx = db.transaction("state", "readonly");
        const get = tx.objectStore("state").get("library");
        get.onsuccess = () => resolve(get.result as { revision: number; state: unknown } | undefined);
        get.onerror = () => reject(get.error);
      });
      if (!record) return null;
      const project = (value: unknown): unknown => {
        if (Array.isArray(value)) return value.map(project);
        if (value && typeof value === "object") {
          const item = value as Record<string, unknown> & { kind?: string; name?: string };
          if (item.kind === "file" || item.kind === "directory") {
            const methods = ["isSameEntry", "queryPermission", "requestPermission", item.kind === "file" ? "getFile" : "entries"];
            return { handle: item.kind, name: item.name, methods: methods.filter(method => typeof (item as Record<string, unknown>)[method] === "function") };
          }
          return Object.fromEntries(Object.entries(item).map(([key, nested]) => [key, project(nested)]));
        }
        return value;
      };
      return { revision: record.revision, state: project(record.state) } as RecordSummary;
    } finally {
      db.close();
    }
  });
}

const entryKeys = ["at", "dir", "handle", "id", "name", "path"];
function expectNoContent(record: RecordSummary): void {
  expect(Object.keys(record.state).sort()).toEqual(["clearEpoch", "pinned", "projects", "recent", "restoreOff", "seen", "session", "sessionEpoch", "version"]);
  for (const entry of [...record.state.recent, ...record.state.pinned, ...record.state.session]) {
    for (const forbidden of ["text", "bytes", "digest", "size", "encoding", "eol", "content"]) expect(entry).not.toHaveProperty(forbidden);
    for (const key of entryKeys) expect(entry, key).toHaveProperty(key);
    const handle = entry.handle as { handle: string; methods: string[] };
    expect(handle.handle).toBe("file");
    expect(handle.methods).toContain("getFile");
  }
  for (const project of record.state.projects) {
    const handle = project.handle as { handle: string; methods: string[] };
    expect(handle.handle).toBe("directory");
    expect(handle.methods).toContain("entries");
  }
}

test.describe("Chromium: persisted library and session (W5)", () => {
  test.skip(({ browserName }) => browserName !== "chromium", "File System Access API");

  test("Recent, Pinned and a project survive reload, session restore reopens the bound file, and no content is stored", async ({ page }) => {
    await writeFile(page, "proj/index.md", Buffer.from("# Index\n\nPRIVATE-CONTENT-MARKER\n"));
    await writeFile(page, "proj/notes.md", Buffer.from("# Notes\n"));
    await writeFile(page, "proj/AGENTS.md", Buffer.from("# Agents\n"));

    await pinProject(page, "proj");
    await openPicked(page, "proj/index.md", "Index");

    // Wait for both the recent write and the debounced session record to land in IndexedDB.
    await expect.poll(async () => (await libraryRecord(page))?.state.recent.map(entry => entry.name)).toEqual(["index.md"]);
    await expect.poll(async () => (await libraryRecord(page))?.state.session.map(entry => entry.name)).toEqual(["index.md"]);

    await openLibrary(page);
    const recent = panel(page).locator("section", { has: page.getByRole("heading", { name: "Recent" }) });
    const pinned = panel(page).locator("section", { has: page.getByRole("heading", { name: "Pinned" }) });
    const projects = panel(page).locator("section", { has: page.getByRole("heading", { name: "Projects" }) });
    await expect(recent.getByRole("button", { name: /^index\.md/ })).toBeVisible();
    await expect(recent.locator(".shell-library-detail")).toHaveText(["proj"]);
    await recent.getByRole("button", { name: "Pin index.md" }).click();
    await expect(panel(page).getByRole("status")).toHaveText("Pinned index.md.");
    await expect(pinned.getByRole("button", { name: /^index\.md/ })).toBeVisible();

    const stored = (await libraryRecord(page))!;
    expect(stored.state.recent).toHaveLength(1);
    expect(stored.state.pinned).toHaveLength(1);
    expect(stored.state.recent[0]!.projectId).toBe(stored.state.projects[0]!.id);
    expect(stored.state.pinned[0]!.id).toBe(stored.state.recent[0]!.id);
    expect(JSON.stringify(stored)).not.toContain("PRIVATE-CONTENT-MARKER");
    expectNoContent(stored);

    // Reload: the store is read lazily, startup restore queries (never prompts) and reopens the file.
    await page.reload();
    await readyReader(page, "Index");
    await expect(documentTabs(page)).toHaveText(["index.md"]);
    await expect(page.locator("#reader-document")).toContainText("PRIVATE-CONTENT-MARKER");
    await openLibrary(page);
    await expect(pinned.getByRole("button", { name: /^index\.md/ })).toBeVisible();
    await expect(recent.getByRole("button", { name: /^index\.md/ })).toBeVisible();
    await projects.getByRole("button", { name: "proj", exact: true }).click();
    const files = projects.locator(".shell-library-files");
    await expect(files.getByRole("heading", { name: "Agent files" })).toBeVisible();
    await expect(files.getByRole("heading", { name: "Changed since you looked" })).toBeVisible();
    expect(await files.locator(".shell-library-name").allTextContents()).toEqual(expect.arrayContaining(["AGENTS.md", "index.md", "notes.md"]));
  });

  test("seen marks persist; Mark all as seen batches; a file added later is unseen after reload", async ({ page }) => {
    await writeFile(page, "proj/a.md", Buffer.from("# A\n"));
    await writeFile(page, "proj/b.md", Buffer.from("# B\n"));
    await writeFile(page, "proj/AGENTS.md", Buffer.from("# Agents\n"));
    await pinProject(page, "proj");
    await openLibrary(page);
    const projects = panel(page).locator("section", { has: page.getByRole("heading", { name: "Projects" }) });
    await projects.getByRole("button", { name: "proj", exact: true }).click();
    const files = projects.locator(".shell-library-files");
    await expect(files.getByRole("heading", { name: "Agent files" })).toBeVisible();
    await expect(files.getByRole("heading", { name: "Changed since you looked" })).toBeVisible();
    await expect(files.locator(".shell-changed")).toHaveCount(3); // a.md, b.md and the unseen agent file

    // Opening a file through the Library marks it seen and records it as recent; the panel re-reads.
    await files.getByRole("button", { name: /^a\.md/ }).click();
    await readyReader(page, "A");
    await expect(files.locator(".shell-changed")).toHaveCount(2);
    await expect(files.getByRole("button", { name: "Mark all as seen" })).toBeVisible();
    await files.getByRole("button", { name: "Mark all as seen" }).click();
    await expect(panel(page).getByRole("status")).toHaveText("Marked 2 files in proj as seen.");
    await expect(files.getByRole("heading", { name: "Changed since you looked" })).toHaveCount(0);
    await expect(files.locator(".shell-changed")).toHaveCount(0);
    await expect(files.locator(".shell-library-name")).toHaveText(["AGENTS.md"]);
    const activity = panel(page).locator("section", { has: page.getByRole("heading", { name: "Activity" }) });
    await activity.getByRole("button", { name: "Changed since you looked" }).click();
    await expect(activity.locator("li")).toHaveCount(0);

    // A file added after the seen stamps is unseen on the next visit, while the old stamps survived.
    await writeFile(page, "proj/c.md", Buffer.from("# C\n"));
    await expect.poll(async () => (await libraryRecord(page))?.state.session.map(entry => entry.name)).toEqual(["a.md"]);
    const stored = (await libraryRecord(page))!;
    expect(stored.state.seen).toHaveLength(3); // a.md on open, then AGENTS.md and b.md batched
    expectNoContent(stored);

    await page.reload();
    await readyReader(page, "A");
    await openLibrary(page);
    await projects.getByRole("button", { name: "proj", exact: true }).click();
    const reloaded = projects.locator(".shell-library-files");
    await expect(reloaded.locator(".shell-library-name")).toHaveText(["AGENTS.md", "c.md"]);
    await expect(reloaded.locator(".shell-changed")).toHaveCount(1);
    await expect(reloaded.getByRole("button", { name: "Mark all as seen" })).toBeVisible();
    await reloaded.getByRole("button", { name: "Mark all as seen" }).click();
    await expect(panel(page).getByRole("status")).toHaveText("Marked 1 file in proj as seen.");
  });

  test("restore off persists, and Clear library empties the store but keeps the reopen preference", async ({ page }) => {
    await writeFile(page, "proj/index.md", Buffer.from("# Index\n"));
    await pinProject(page, "proj");
    await openPicked(page, "proj/index.md", "Index");
    await openLibrary(page);
    const recent = panel(page).locator("section", { has: page.getByRole("heading", { name: "Recent" }) });
    await recent.getByRole("button", { name: "Pin index.md" }).click();
    await expect(panel(page).getByRole("status")).toHaveText("Pinned index.md.");
    await expect.poll(async () => (await libraryRecord(page))?.state.session.map(entry => entry.name)).toEqual(["index.md"]);

    // Turn reopen-on-launch off: the stored session is dropped and the preference is written.
    await runCommand(page, "Reopen last session");
    await expect(page.locator("#reader-notice")).toContainText("MDviewer will start empty next time.");
    await expect.poll(async () => (await libraryRecord(page))?.state.restoreOff).toBe(true);
    expect((await libraryRecord(page))!.state.session).toEqual([]);

    // Clear asks first; accepting empties Recent, Pinned, Projects, seen and session but keeps restoreOff.
    const asked = new Promise<string>(resolve => page.once("dialog", dialog => { resolve(dialog.message()); void dialog.accept(); }));
    await runCommand(page, "Clear library");
    expect(await asked).toContain("No file is deleted.");
    await expect(page.locator("#reader-notice")).toContainText("Library cleared.");
    await expect(panel(page).getByRole("listitem")).toHaveCount(0);
    await expect.poll(async () => {
      const record = await libraryRecord(page);
      return record ? [record.state.recent.length, record.state.pinned.length, record.state.projects.length, record.state.seen.length, record.state.session.length, record.state.restoreOff, record.state.clearEpoch] : null;
    }).toEqual([0, 0, 0, 0, 0, true, 1]);

    // Reload: reopen stays off so nothing is restored, the cleared library stays empty, and the preference persists.
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("data-shell", "ready");
    await expect(page.locator("html")).toHaveAttribute("data-session", "ready");
    await expect(page.locator("#reader-empty")).toBeVisible();
    await expect(documentTabs(page)).toHaveCount(0);
    await expect(page.locator("#reader-notice")).toBeHidden();
    await openLibrary(page);
    await expect(panel(page).getByRole("listitem")).toHaveCount(0);
    // The setting stayed off through Clear and reload, so the first toggle turns it back on.
    await runCommand(page, "Reopen last session");
    await expect(page.locator("#reader-notice")).toContainText("MDviewer will reopen your open files next time.");
    await expect.poll(async () => (await libraryRecord(page))?.state.restoreOff).toBe(false);
    await runCommand(page, "Reopen last session");
    await expect(page.locator("#reader-notice")).toContainText("MDviewer will start empty next time.");
    await expect.poll(async () => (await libraryRecord(page))?.state.restoreOff).toBe(true);
  });

  test("a reload shows the document that was shown last, not the first tab", async ({ page }) => {
    await writeFile(page, "one.md", Buffer.from("# One\n"));
    await writeFile(page, "two.md", Buffer.from("# Two\n"));
    await openPicked(page, "one.md", "One");
    await openPicked(page, "two.md", "Two");
    await expect.poll(async () => {
      const state = (await libraryRecord(page))?.state;
      return state?.session.find(entry => entry.id === state.sessionActive)?.name;
    }).toBe("two.md");
    await page.reload();
    await readyReader(page, "Two");
    await expect(documentTabs(page)).toHaveText(["one.md", "two.md"]);
  });

  test("startup restore only queries permission; a Library click requests it and opens the file", async ({ page }) => {
    await page.addInitScript(() => {
      const state = { queries: 0, requests: 0 };
      (window as unknown as { __perm: typeof state }).__perm = state;
      const proto = FileSystemHandle.prototype as FileSystemHandle & {
        queryPermission(options: { mode: string }): Promise<PermissionState>;
        requestPermission(options: { mode: string }): Promise<PermissionState>;
      };
      const query = proto.queryPermission;
      const request = proto.requestPermission;
      proto.queryPermission = function (this: FileSystemHandle, options: { mode: string }) {
        if (this.name === "blocked.md") { state.queries += 1; return Promise.resolve("prompt"); }
        return query.call(this, options);
      };
      proto.requestPermission = function (this: FileSystemHandle, options: { mode: string }) {
        if (this.name === "blocked.md") { state.requests += 1; return Promise.resolve("granted"); }
        return request.call(this, options);
      };
    });
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("data-shell", "ready");

    await writeFile(page, "blocked.md", Buffer.from("# Blocked\n\nText.\n"));
    await openPicked(page, "blocked.md", "Blocked"); // a user open may request permission
    expect(await page.evaluate(() => (window as unknown as { __perm: { requests: number } }).__perm.requests)).toBe(1);
    await expect.poll(async () => (await libraryRecord(page))?.state.session.map(entry => entry.name)).toEqual(["blocked.md"]);

    // Reload: startup restore must not prompt. The blocked file is reported and nothing opens.
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("data-shell", "ready");
    await expect(page.locator("#reader-notice")).toContainText("1 file(s) could not be reopened.");
    await expect(page.locator("#reader-empty")).toBeVisible();
    await expect(documentTabs(page)).toHaveCount(0);
    const afterRestore = await page.evaluate(() => (window as unknown as { __perm: { queries: number; requests: number } }).__perm);
    expect(afterRestore.requests).toBe(0);
    expect(afterRestore.queries).toBeGreaterThan(0);

    // Clicking the Recent entry is a user action: it requests permission and opens the document.
    await openLibrary(page);
    const recent = panel(page).locator("section", { has: page.getByRole("heading", { name: "Recent" }) });
    await recent.getByRole("button", { name: /^blocked\.md/ }).click();
    await readyReader(page, "Blocked");
    expect(await page.evaluate(() => (window as unknown as { __perm: { requests: number } }).__perm.requests)).toBe(1);
  });
});

test.describe("Firefox: no File System Access API", () => {
  test.skip(({ browserName }) => browserName !== "firefox", "fallback path");

  test("the Library tab is not offered and its storage is not opened", async ({ page }) => {
    await page.addInitScript(() => {
      const original = indexedDB.open.bind(indexedDB);
      (window as unknown as { __idbOpens: number }).__idbOpens = 0;
      indexedDB.open = ((...args: Parameters<IDBFactory["open"]>) => {
        // Copies of unsaved text have their own store, in every browser (recovery.spec.ts).
        if (args[0] !== "mdviewer.recovery.v1") (window as unknown as { __idbOpens: number }).__idbOpens += 1;
        return original(...args);
      }) as IDBFactory["open"];
    });
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("data-shell", "ready");
    // Without File System Access the shell registers no Library tab and no library command.
    await page.getByRole("button", { name: "Library and outline" }).click();
    await expect(page.getByRole("tab", { name: "Outline" })).toBeVisible();
    await expect(page.getByRole("tab", { name: "Library" })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await page.keyboard.press("Control+K");
    await page.getByRole("combobox", { name: "Search commands, sections and files" }).fill("Pin a project folder");
    await expect(page.getByText("No matching command, section or file")).toBeVisible();
    await page.keyboard.press("Escape");

    // Opening through the fallback file input and refreshing still touches no library storage.
    const chooser = page.waitForEvent("filechooser");
    await page.keyboard.press("Control+O");
    await (await chooser).setFiles([{ name: "notes.md", mimeType: "text/markdown", buffer: Buffer.from("# Notes\n") }]);
    await readyReader(page, "Notes");
    await page.evaluate(() => { window.dispatchEvent(new Event("focus")); window.dispatchEvent(new Event("mdviewer:library-changed")); });
    await page.waitForTimeout(400);
    expect(await page.evaluate(() => (window as unknown as { __idbOpens: number }).__idbOpens)).toBe(0);
  });
});
