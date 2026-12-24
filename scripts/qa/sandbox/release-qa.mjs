// Release checks in Windows Sandbox: upgrade, associations, real key presses, screen-reader names, uninstall. Invented files only.
import { chromium } from "@playwright/test";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
if (userInfo().username !== "WDAGUtilityAccount") { console.error("Windows Sandbox only"); process.exit(5); }
const out = "C:\\g\\out\\qa";
mkdirSync(out, { recursive: true });
const home = "C:\\Users\\WDAGUtilityAccount";
const data = join(home, "AppData\\Local\\dev.chris0jeky.mdviewer");
const installed = join(home, "AppData\\Local\\MDviewer");
const docs = join(home, "Documents\\qa files");
const sleep = ms => new Promise(done => setTimeout(done, ms));
const ps = (...args) => execFileSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "C:\\g\\helpers.ps1", ...args], { encoding: "utf8" }).trim();
const sha = path => createHash("sha256").update(readFileSync(path)).digest("hex");
const log = [];
function row(what, ok, seen = "") { log.push({ what, ok, seen }); console.log(`${ok === null ? "INFO" : ok ? "PASS" : "FAIL"} ${what}: ${typeof seen === "string" ? seen : JSON.stringify(seen)}`); writeFileSync(join(out, "rows.json"), JSON.stringify(log, null, 1)); }
async function until(what, read, timeout = 30_000, step = 100) {
  const end = Date.now() + timeout; let last;
  while (Date.now() < end) { try { const v = await read(); if (v) return v; } catch (error) { last = error; } await sleep(step); }
  throw new Error(`Timed out: ${what} ${last ?? ""}`);
}
const PORT = 9333;
execFileSync("reg.exe", ["add", "HKLM\\SOFTWARE\\Policies\\Microsoft\\Edge\\WebView2\\AdditionalBrowserArguments", "/v", "mdviewer.exe", "/d", `--remote-debugging-port=${PORT}`, "/f"], { stdio: "ignore" });
const pids = name => [...execFileSync("tasklist.exe", ["/FO", "CSV", "/NH", "/FI", `IMAGENAME eq ${name}`], { encoding: "utf8" }).matchAll(new RegExp(`^"${name}","(\\d+)"`, "gim"))].map(m => m[1]);
async function attach() {
  const browser = await until("port", () => chromium.connectOverCDP(`http://127.0.0.1:${PORT}`), 200_000, 300);
  const page = await until("page", () => browser.contexts()[0]?.pages().find(p => /desktop\.html|tauri\.localhost/.test(p.url())));
  page.setDefaultTimeout(30_000);
  await page.locator('html[data-shell="ready"]').waitFor({ state: "attached" });
  await sleep(1500);
  return { browser, page };
}
// Windows' own Search may run WebView2 too, so only MDviewer's processes count.
async function shut(app) {
  await app.browser.close().catch(() => undefined);
  for (const pid of pids("mdviewer.exe")) execFileSync("taskkill.exe", ["/PID", pid], { stdio: "ignore" });
  await until("app gone", () => !pids("mdviewer.exe").length, 30_000);
  await until("webview gone", () => ps("webviews") === "0", 60_000);
}
/** End the app at once: unsaved changes would hold a polite close. */
async function end(app) {
  await app.browser.close().catch(() => undefined);
  for (const pid of pids("mdviewer.exe")) execFileSync("taskkill.exe", ["/F", "/PID", pid], { stdio: "ignore" });
  await until("webview gone", () => ps("webviews") === "0", 60_000);
}
const tabs = app => app.page.locator('#shell-tabs [role="tab"]').allTextContents();
const exe = join(installed, "mdviewer.exe");
const OLD = "C:\\g\\v020b\\src-tauri\\target\\release\\bundle\\nsis\\MDviewer_0.2.0_x64-setup.exe";
const NEW = "C:\\g\\new\\src-tauri\\target\\release\\bundle\\nsis\\MDviewer_1.0.0_x64-setup.exe";
const files = { "plan.md": "# Plan\r\n\r\n- [ ] first box\r\n- [ ] second box\r\n", "two words.markdown": "# Two words\n\nText.\n", "résumé 日本 notes.md": "# Unicode name\n\nText.\n", "settings.json": "{\"a\": 1, \"b\": [true, null]}\n", "table.csv": "name,count\nx,1\ny,2\n" };

async function step(name, act) { try { await act(); } catch (error) { row(name, false, String(error).slice(0, 400)); try { ps("shot", join(out, `fail-${name.replace(/\W+/g, "-")}.png`)); } catch { /* no picture */ } for (const pid of pids("mdviewer.exe")) execFileSync("taskkill.exe", ["/F", "/PID", pid], { stdio: "ignore" }); await sleep(4000); } }

// ---- clean start ----
rmSync(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
mkdirSync(docs, { recursive: true });
for (const [name, text] of Object.entries(files)) writeFileSync(join(docs, name), text);
row("place", null, ps("env"));
row("setup files", null, { old: sha(OLD), new: sha(NEW) });

await step("upgrade from 0.2.0", async () => {
  execFileSync(OLD, ["/S"]);
  row("0.2.0 installs without questions", /"0\.2\.0"/.test(ps("apps")), ps("apps"));
  spawn(exe, [join(docs, "plan.md"), join(docs, "résumé 日本 notes.md")], { stdio: "ignore", detached: true }).unref();
  let app = await attach();
  await until("two tabs", async () => (await tabs(app)).length === 2);
  await shut(app);
  const before = readFileSync(join(data, "library.json"), "utf8");
  row("0.2.0 leaves a library with two recent files", JSON.parse(before).recent?.length === 2, { session: JSON.parse(before).session?.length });
  execFileSync(NEW, ["/S"]);
  row("1.0.0 installs over it; Windows lists one MDviewer, at 1.0.0", ps("apps").match(/DisplayVersion/g).length === 1 && /"1\.0\.0"/.test(ps("apps")), ps("apps"));
  row("version of the installed file", /1\.0\.0/.test(ps("ver", exe)), ps("ver", exe));
  const source = path => readFileSync(path, "utf8").match(/tree\/[0-9a-f]{40}/)?.[0];
  row("the installed SOURCE.txt names the same commit as the downloaded build", !!source(join(installed, "SOURCE.txt")) && source(join(installed, "SOURCE.txt")) === source("C:\\g\\new\\desktop-artifacts\\portable\\SOURCE.txt"), source(join(installed, "SOURCE.txt")));
  row("installed files", null, readdirSync(installed).join(", "));
  row("the upgrade does not touch the library", readFileSync(join(data, "library.json"), "utf8") === before);
  spawn(exe, [], { stdio: "ignore", detached: true }).unref();
  app = await attach();
  await until("the session", async () => (await tabs(app)).length === 2);
  const session = (await tabs(app)).map(t => t.trim()).sort();
  await until("a page", () => app.page.locator("#reader-document h1").isVisible());
  row("1.0.0 reopens the 0.2.0 session, both files, and shows one", session.join("|") === ["plan.md", "résumé 日本 notes.md"].sort().join("|") && ["Plan", "Unicode name"].includes(await app.page.locator("#reader-document h1").evaluate(e => e.firstChild?.textContent?.trim() ?? "")), { session, heading: await app.page.locator("#reader-document h1").textContent() });
  await app.page.screenshot({ path: join(out, "after-upgrade.png") });
  await shut(app);
});

await step("associations", async () => {
  for (const ext of [".md", ".markdown"]) { const a = ps("assoc", ext); row(`${ext} opens with MDviewer`, /mdviewer\.exe/i.test(a), a); }
  row(`.json is left alone`, !/mdviewer/i.test(ps("assoc", ".json")), ps("assoc", ".json"));
  row("Windows opens a file with a space in its name", true, ps("open", join(docs, "two words.markdown")));
  const app = await attach();
  await until("the file", async () => (await tabs(app)).some(t => t.includes("two words.markdown")));
  row("double-click: two words.markdown", true, await app.page.locator("#reader-document h1").textContent());
  ps("open", join(docs, "résumé 日本 notes.md"));
  await until("the second file", async () => (await app.page.locator("#reader-document h1").textContent()) === "Unicode name");
  row("double-click: résumé 日本 notes.md goes to the open window", pids("mdviewer.exe").length === 1, { processes: pids("mdviewer.exe").length, tabs: await tabs(app) });
  const same = async () => (await tabs(app)).filter(t => t.includes("notes.md")).length;
  row("a file that is already open keeps one tab", (await same()) === 1, await tabs(app));
  ps("open", join(docs, "two words.markdown"));
  await until("the first file again", async () => (await app.page.locator("#reader-document h1").textContent()) === "Two words");
  writeFileSync(join(docs, "résumé 日本 notes.md"), "# Changed name\n\nText.\n");
  ps("open", join(docs, "résumé 日本 notes.md"));
  await until("the changed text", async () => (await app.page.locator("#reader-document h1").textContent()) === "Changed name");
  row("opened again after a change on disk, it shows the new text in the same tab", (await same()) === 1, await tabs(app));
  // A PDF opened twice from outside: one tab, and page changes that were not saved stay.
  const pdf = join(docs, "one page.pdf");
  const objects = ["<</Type/Catalog/Pages 2 0 R>>", "<</Type/Pages/Kids[3 0 R]/Count 1>>", "<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 400]>>"];
  let body = "%PDF-1.4\n"; const at = objects.map((o, i) => { const start = body.length; body += `${i + 1} 0 obj${o}endobj\n`; return start; });
  writeFileSync(pdf, `${body}xref\n0 4\n0000000000 65535 f \n${at.map(n => `${String(n).padStart(10, "0")} 00000 n \n`).join("")}trailer<</Size 4/Root 1 0 R>>\nstartxref\n${body.length}\n%%EOF\n`);
  const pdfTabs = async () => (await tabs(app)).filter(t => t.includes("one page.pdf")).length;
  execFileSync(exe, [pdf], { timeout: 60_000 });
  await until("the PDF", () => app.page.locator("#reader-pdf .pdf-page").first().isVisible());
  await app.page.getByRole("toolbar", { name: "Pages" }).getByRole("button", { name: "Rotate right" }).click();
  await until("a changed PDF", async () => (await app.page.locator('#shell-tabs [role="tab"]').filter({ hasText: "one page.pdf" }).getAttribute("title"))?.includes("unsaved"));
  ps("open", join(docs, "two words.markdown"));
  await until("the Markdown", () => app.page.locator("#reader-document h1").isVisible());
  execFileSync(exe, [pdf], { timeout: 60_000 });
  await until("the PDF again", () => app.page.locator("#reader-pdf .pdf-page").first().isVisible());
  await sleep(1500);
  const wide = await app.page.locator("#reader-pdf .pdf-page").first().evaluate(e => e.clientWidth > e.clientHeight);
  row("a PDF opened twice keeps one tab and its unsaved page turn", (await pdfTabs()) === 1 && wide, { tabs: await tabs(app), wide });
  writeFileSync(join(docs, "résumé 日本 notes.md"), files["résumé 日本 notes.md"]);
  await sleep(1500);
  await end(app);
});

await step("keyboard", async () => {
  spawn(exe, [join(docs, "plan.md")], { stdio: "ignore", detached: true }).unref();
  const app = await attach();
  const { page } = app;
  const editor = page.locator("#reader-edit #editor-input");
  await until("plan", async () => (await tabs(app)).some(t => t.includes("plan.md")));
  const active = () => page.evaluate(() => { const e = document.activeElement; return `${e?.tagName}#${e?.id} ${e?.getAttribute("aria-label") ?? ""}`; });
  const front = ps("keys", "^e");
  row("key presses reach the window", /front=True/.test(front), front);
  await until("editor", () => editor.isVisible());
  row("Ctrl+E opens the source and puts the cursor in it", /editor-input/.test(await active()), await active());
  ps("keys", "^{END}one two one{ENTER}");
  const typed = await until("typed text", async () => { const v = await editor.inputValue(); return v.includes("one two one") && v; });
  ps("keys", "^z"); await sleep(400);
  row("Ctrl+Z takes typing back", typed.startsWith(await editor.inputValue()) && (await editor.inputValue()).length < typed.length, JSON.stringify(await editor.inputValue()));
  ps("keys", "^y^y^y"); await sleep(400);
  row("Ctrl+Y brings it back", (await editor.inputValue()) === typed, JSON.stringify(await editor.inputValue()));
  ps("keys", "^f"); await sleep(500);
  ps("keys", "one"); await sleep(500);
  row("Ctrl+F finds in the source", /of 2/.test(await page.locator(".editor-search-status").textContent()), await page.locator(".editor-search-status").textContent());
  ps("keys", "{ENTER}"); await sleep(300);
  row("Enter goes to the next match", /^2 of 2/.test(await page.locator(".editor-search-status").textContent()), await page.locator(".editor-search-status").textContent());
  ps("keys", "{ESC}"); await sleep(400);
  row("Escape closes Find and returns to the text", /editor-input/.test(await active()) && !(await page.locator(".editor-search-status").isVisible()), await active());
  ps("keys", "^h"); await sleep(500);
  row("Ctrl+H opens Replace with the cursor in it", /Replace with/.test(await active()), await active());
  ps("keys", "three{ENTER}"); await sleep(500);
  const replaced = await editor.inputValue();
  row("typing a replacement and Enter replaces one match", replaced.split("three").length === 2 && replaced.split("one").length === typed.split("one").length - 1, JSON.stringify(replaced));
  await page.screenshot({ path: join(out, "replace.png") });
  ps("keys", "{ESC}"); await sleep(400);
  ps("keys", "^z"); await sleep(400);
  row("Ctrl+Z takes the replacement back", (await editor.inputValue()) === typed, JSON.stringify(await editor.inputValue()));
  ps("keys", "^s");
  await until("saved", () => readFileSync(join(docs, "plan.md"), "utf8").includes("one two one"));
  const saved = readFileSync(join(docs, "plan.md"), "utf8");
  row("Ctrl+S writes the file and keeps its line endings", saved === files["plan.md"] + "one two one\r\n", JSON.stringify(saved));
  const had = (await tabs(app)).length;
  ps("keys", "^n");
  await until("new", async () => (await tabs(app)).length === had + 1 && (await editor.inputValue()) === "");
  row("Ctrl+N opens an empty document with the cursor in it", /editor-input/.test(await active()), await active());
  ps("keys", "draft");
  await until("draft", async () => (await editor.inputValue()) === "draft");
  ps("keys", "%+p");
  await until("previous", async () => !["draft", ""].includes(await editor.inputValue()));
  ps("keys", "%+n");
  await until("next", async () => (await editor.inputValue()) === "draft");
  row("Alt+Shift+P and N switch documents and keep the draft", true);
  ps("keys", "%+p"); await sleep(500);
  ps("keys", "^e"); await sleep(800);
  row("Ctrl+E closes the source again", !(await editor.isVisible()), await active());

  // What a screen reader gets: names, roles and the order of Tab, from Windows itself.
  for (const mode of ["reading", "editing"]) {
    if (mode === "editing") { ps("keys", "^e"); await until("editor", () => editor.isVisible()); }
    await sleep(1500);
    const tree = ps("uia").split(/\r?\n/).map(line => line.split("\t"));
    writeFileSync(join(out, `uia-${mode}.txt`), tree.map(l => l.join("\t")).join("\n"));
    // An unnamed Pane is WebView2's own frame around the page, not a control.
    const controls = tree.filter(([type, name, focusable]) => focusable === "True" && (name || type !== "Pane"));
    const unnamed = controls.filter(([, name]) => !name);
    row(`${mode}: every control Windows can focus has a name`, controls.length > 10 && unnamed.length === 0, { elements: tree.length, controls: controls.length, unnamed: unnamed.slice(0, 6) });
    if (mode === "reading") {
      const order = [];
      await page.locator("#reader-shell > footer").click();
      for (let n = 0; n < 16; n++) { ps("keys", "{TAB}"); order.push(`${ps("focus").replace("\t", " ")} <${await active()}>`); }
      writeFileSync(join(out, "tab-order-reading.txt"), order.join("\n"));
      const round = order.indexOf(order[0], 1);
      const missed = ["shell-panel-toggle", "reader-edit-toggle", "shell-more", "shell-tab-"].filter(id => !order.some(stop => stop.includes(`#${id}`)));
      row("reading: Tab reaches the panel, the tabs, Edit and More, and comes back to where it began", round > 0 && missed.length === 0, { stops: round, missed, order });
    } else {
      const before = await editor.inputValue();
      ps("keys", "{TAB}"); await sleep(300);
      row("editing: Tab types a tab in the source", (await editor.inputValue()).split("\t").length === before.split("\t").length + 1 && (await editor.inputValue()).length === before.length + 1 && /editor-input/.test(await active()));
      ps("keys", "+{TAB}"); await sleep(300);
      row("editing: Shift+Tab leaves the source, so the keyboard is not trapped", !/editor-input/.test(await active()), `${ps("focus").replace("\t", " ")}`);
    }
    await page.screenshot({ path: join(out, `${mode}.png`) });
  }
  ps("shot", join(out, "window.png"));
  await end(app);
});

await step("uninstall", async () => {
  const before = Object.fromEntries(readdirSync(docs).map(name => [name, sha(join(docs, name))]));
  execFileSync(join(installed, "uninstall.exe"), ["/S"]);
  await until("removed", () => !existsSync(exe), 60_000);
  await sleep(3000);
  row("uninstall removes the program", !existsSync(exe), existsSync(installed) ? readdirSync(installed).join(", ") : "folder gone");
  row("Windows lists no MDviewer", !/MDviewer/.test(ps("apps")), ps("apps"));
  for (const ext of [".md", ".markdown"]) { const a = ps("assoc", ext); row(`${ext} no longer opens with MDviewer`, !/mdviewer/i.test(a), a); }
  const after = Object.fromEntries(readdirSync(docs).map(name => [name, sha(join(docs, name))]));
  row("every document has the same bytes as before", JSON.stringify(after) === JSON.stringify(before) && Object.keys(after).length === Object.keys(files).length + 1, Object.keys(after).join(", "));
  row("app data after a silent uninstall", null, existsSync(data) ? readdirSync(data).join(", ") : "gone");
});

await step("clean install", async () => {
  rmSync(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  execFileSync(NEW, ["/S"]);
  row("a clean install registers .md", /mdviewer\.exe/i.test(ps("assoc", ".md")), ps("assoc", ".md"));
  spawn(exe, [join(docs, "settings.json"), join(docs, "table.csv")], { stdio: "ignore", detached: true }).unref();
  const app = await attach();
  await until("tabs", async () => (await tabs(app)).length === 2);
  await until("a page", async () => /true|count/.test(await app.page.locator("#reader-document").textContent()));
  row("first start of a clean install opens and shows data files", (await tabs(app)).map(t => t.trim()).sort().join("|") === "settings.json|table.csv", { tabs: await tabs(app), page: (await app.page.locator("#reader-document").textContent()).trim().slice(0, 80) });
  await app.page.screenshot({ path: join(out, "clean-install.png") });
  await shut(app);
  execFileSync(join(installed, "uninstall.exe"), ["/S"]);
  await until("removed", () => !existsSync(exe), 60_000);
});
console.log("DONE", log.filter(r => r.ok === false).length, "failed");
process.exit(log.some(r => r.ok === false) ? 1 : 0);
