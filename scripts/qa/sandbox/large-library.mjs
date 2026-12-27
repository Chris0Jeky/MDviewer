// First hour with the installed app on a large invented library: install, first start, first documents, search,
// open, edit, save, close, start again, uninstall. Windows Sandbox only.
import { chromium } from "@playwright/test";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
if (userInfo().username !== "WDAGUtilityAccount") { console.error("Windows Sandbox only"); process.exit(5); }
const [setup, library, out] = process.argv.slice(2);
mkdirSync(out, { recursive: true });
const local = "C:\\Users\\WDAGUtilityAccount\\AppData\\Local";
const data = join(local, "dev.chris0jeky.mdviewer"), installed = join(local, "MDviewer"), exe = join(installed, "mdviewer.exe");
// Words of the invented library (`src-tauri/src/search_scale_tests.rs`).
const words = {"one rare word": "stevuze ", "one common word": "sababa ", "three words": "sokope brureti balake ", "a question of ten words": "sababa restoba nozeda guraka sufuva sipiki bobrobra runora bestiko stevuze ", "while typing, two letters": "la"};
const sleep = ms => new Promise(done => setTimeout(done, ms));
const ps = (...a) => execFileSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "C:\\g\\helpers.ps1", ...a], { encoding: "utf8" }).trim();
const log = [];
function row(what, ok, seen = "") { log.push({ what, ok, seen }); console.log(`${ok === null ? "INFO" : ok ? "PASS" : "FAIL"} ${what}: ${typeof seen === "string" ? seen : JSON.stringify(seen)}`); writeFileSync(join(out, "rows.json"), JSON.stringify(log, null, 1)); }
async function until(what, read, timeout = 30_000, step = 50) {
  const end = Date.now() + timeout; let last;
  while (Date.now() < end) { try { const v = await read(); if (v) return v; } catch (e) { last = e; } await sleep(step); }
  throw new Error(`Timed out: ${what} ${last ?? ""}`);
}
const PORT = 9334;
execFileSync("reg.exe", ["add", "HKLM\\SOFTWARE\\Policies\\Microsoft\\Edge\\WebView2\\AdditionalBrowserArguments", "/v", "mdviewer.exe", "/d", `--remote-debugging-port=${PORT}`, "/f"], { stdio: "ignore" });
const pids = name => [...execFileSync("tasklist.exe", ["/FO", "CSV", "/NH", "/FI", `IMAGENAME eq ${name}`], { encoding: "utf8" }).matchAll(new RegExp(`^"${name}","(\\d+)"`, "gim"))].map(m => m[1]);
async function start() {
  const at = Date.now();
  const child = spawn(exe, [], { stdio: "ignore" }); const gone = new Promise(done => child.once("exit", done));
  const browser = await until("port", () => chromium.connectOverCDP(`http://127.0.0.1:${PORT}`), 200_000);
  const page = await until("page", () => browser.contexts()[0]?.pages().find(p => /desktop\.html|tauri\.localhost/.test(p.url())));
  page.setDefaultTimeout(60_000);
  const errors = []; page.on("pageerror", e => errors.push(String(e))); 
  await page.locator('html[data-shell="ready"][data-session="ready"]').waitFor({ state: "attached" });
  return { child, gone, browser, page, errors, ms: Date.now() - at };
}
async function close(app) {
  execFileSync("taskkill.exe", ["/PID", String(app.child.pid)], { stdio: "ignore" });
  await Promise.race([app.gone, sleep(30_000).then(() => { throw new Error("did not close when asked"); })]);
  await app.browser.close().catch(() => undefined);
  await until("webview gone", () => ps("webviews") === "0", 60_000, 200);
}
const status = page => page.evaluate(() => window.__TAURI_INTERNALS__.invoke("search_status", { wake: false }));
function digest(dir) { const h = createHash("sha256"); let n = 0; const go = d => { for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : 1)) { const p = join(d, e.name); if (e.isDirectory()) go(p); else { h.update(p); h.update(readFileSync(p)); n++; } } }; go(dir); return { files: n, sha: h.digest("hex") }; }
// Size and time of every file, to see exactly which ones changed.
function stamps(dir) { const all = new Map(); const go = d => { for (const e of readdirSync(d, { withFileTypes: true })) { const p = join(d, e.name); if (e.isDirectory()) go(p); else { const s = statSync(p); all.set(p, `${s.size} ${s.mtimeMs}`); } } }; go(dir); return all; }
const rows = page => page.locator(".shell-docs-open").count();
// The files of the shown results that hold none of the words asked for (in their text, name or folder).
async function wrong(page, text) {
  const asked = text.toLowerCase().split(/\s+/).filter(Boolean);
  const shown = await page.locator(".shell-docs-open").evaluateAll(all => all.map(one => one.title));
  return shown.filter(path => { const held = `${path} ${readFileSync(path, "utf8")}`.toLowerCase(); return !asked.some(word => held.includes(word)); }).length;
}
async function find(page, text) { await page.locator(".shell-docs-box").fill(""); await sleep(400); const at = Date.now(); await page.locator(".shell-docs-box").fill(text); await until("a result", () => page.locator(".shell-docs-line").first().isVisible(), 20_000, 10); return { ms: Date.now() - at, rows: await rows(page) }; }

let fatal = false;
try {
  if (existsSync(installed) || existsSync(data)) throw new Error("not a clean account");
  row("setup file", null, { sha256: createHash("sha256").update(readFileSync(setup)).digest("hex"), bytes: statSync(setup).size });
  execFileSync(setup, ["/S"]);
  row("installs on a clean account", existsSync(exe) && /"1\.0\.0"/.test(ps("apps")), ps("apps"));
  let app = await start();
  await app.page.screenshot({ path: join(out, "1-first-start.png") });
  row("first start shows a window that is ready", true, { ms: app.ms });
  await close(app);
  mkdirSync(data, { recursive: true });
  // The folder picker is Windows' own dialog, so the pinned folder is written where the app keeps it.
  const lib = existsSync(join(data, "library.json")) ? JSON.parse(readFileSync(join(data, "library.json"), "utf8")) : { version: 1 };
  writeFileSync(join(data, "library.json"), JSON.stringify({ ...lib, projects: [{ path: library, at: Date.now() }] }));
  app = await start(); let page = app.page;
  await page.locator("#reader-shell > footer").click();
  await page.keyboard.press("Control+Shift+F");
  await page.getByRole("button", { name: "Turn on", exact: true }).click();
  let at = Date.now();
  await page.locator(".shell-docs-filters").waitFor();
  await page.getByRole("button", { name: "All", exact: true }).click();
  await page.locator(".shell-docs-open").first().waitFor({ timeout: 600_000 });
  const first = Date.now() - at;
  row("first documents within 10 seconds of Turn on", first <= 10_000, { ms: first, rows: await rows(page) });
  await page.screenshot({ path: join(out, "2-first-documents.png") });
  const early = await until("a hit while it reads", async () => find(page, words["one common word"].trim()), 60_000);
  row("search finds documents while the rest is being read", early.rows > 0 && (await status(page)).indexing, early);
  await page.locator(".shell-docs-box").fill("");
  await until("everything read", async () => { const s = await status(page); return !s.indexing && s.version > 0; }, 1_800_000, 500);
  const s = await status(page);
  const readIn = Date.now() - at, untouched = stamps(library), documents = [...untouched.keys()].filter(path => /\.(md|markdown)$/i.test(path)).length;
  row("every document is read", !s.failed && s.done === documents && s.total === documents, { ms: readIn, done: s.done, total: s.total, files: documents });
  for (const [what, text] of Object.entries(words)) { const hit = await find(page, text.trim()); const off = await wrong(page, text); row(`search, ${what}: every result holds a word asked for`, hit.rows > 0 && off === 0 && hit.ms < 2000, { ...hit, wrong: off }); }
  await page.locator(".shell-docs-box").fill("zzqqxxnothing"); await until("no result", async () => (await rows(page)) === 0);
  row("a word no document has finds nothing", true);
  await find(page, words["three words"].trim());
  await page.screenshot({ path: join(out, "3-search.png") });
  const opened = await page.locator(".shell-docs-open").first().getAttribute("title"); // the whole path: many files share a name
  await page.locator(".shell-docs-open").first().click();
  await until("a tab", async () => (await page.locator('#shell-tabs [role="tab"]').count()) === 1);
  await page.locator("#reader-document h1, #reader-document p").first().waitFor();
  const name = (await page.locator('#shell-tabs [role="tab"]').first().textContent()).trim();
  row("a result opens as a page", true, { name });
  await page.keyboard.press("Control+E");
  const editor = page.locator(".editor-input"); await editor.waitFor();
  await editor.focus(); await page.keyboard.press("Control+End"); await page.keyboard.type("\n\nxylophonic marmalade\n");
  await until("the page follows", async () => /xylophonic marmalade/.test(await page.locator("#reader-document").textContent()));
  await page.keyboard.press("Control+S");
  const changed = () => { const now = stamps(library); return { files: now.size, paths: [...now].filter(([path, stamp]) => untouched.get(path) !== stamp).map(([path]) => path) }; };
  await until("the file on disk", () => changed().paths.some(path => /xylophonic marmalade/.test(readFileSync(path, "utf8"))), 60_000, 1000);
  const seen = changed();
  row("an edit saved with Ctrl+S is in the opened file, and no other file changed", seen.paths.length === 1 && seen.paths[0] === opened && seen.files === untouched.size, { changed: seen.paths.length, files: seen.files });
  await until("the edit is searchable", async () => (await page.evaluate(() => window.__TAURI_INTERNALS__.invoke("search_documents", { text: "xylophonic", filter: "all", limit: 5 }))).length === 1, 120_000, 500);
  row("the edit can be found by search", true);
  row("no error on the page", app.errors.length === 0, app.errors.slice(0, 3));
  await page.screenshot({ path: join(out, "4-edited.png") });
  await close(app); row("closes when asked", true);
  app = await start(); page = app.page;
  await until("the tab", async () => (await page.locator('#shell-tabs [role="tab"]').count()) === 1);
  await until("the text", async () => /xylophonic marmalade/.test(await page.locator("#reader-document").textContent()));
  row("started again, it shows the same document with the edit", (await page.locator('#shell-tabs [role="tab"]').first().textContent()).trim() === name, { ms: app.ms });
  await page.locator("#reader-shell > footer").click();
  at = Date.now(); if (!(await page.locator(".shell-docs-box").isVisible())) await page.keyboard.press("Control+Shift+F");
  await page.locator(".shell-docs-filters").waitFor(); await page.getByRole("button", { name: "All", exact: true }).click(); await page.locator(".shell-docs-open").first().waitFor();
  row("the list is there at once in the second run", Date.now() - at < 5000, { ms: Date.now() - at });
  await page.screenshot({ path: join(out, "5-started-again.png") });
  row("no error on the page in the second run", app.errors.length === 0, app.errors.slice(0, 3));
  await close(app);
  const before = digest(library);
  execFileSync(join(installed, "uninstall.exe"), ["/S"]);
  await until("the program gone", () => !existsSync(exe), 60_000, 500);
  await sleep(3000);
  row("uninstall removes the program", !existsSync(exe) && !/MDviewer/.test(ps("apps")), ps("apps"));
  row("left in the app data folder after a silent uninstall", null, existsSync(data) ? readdirSync(data).join(", ") : "gone");
  const after = digest(library);
  row("every document is untouched by the uninstall", before.sha === after.sha && before.files === after.files, { files: after.files });
} catch (error) { fatal = true; row("stopped", false, String(error).slice(0, 600)); try { ps("shot", join(out, "fail.png")); } catch {} }
console.log("DONE", log.filter(r => r.ok === true).length, "PASS", log.filter(r => r.ok === false).length, "FAIL");
process.exit(fatal || log.some(r => r.ok === false) ? 1 : 0);
