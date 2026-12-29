#!/usr/bin/env node
/**
 * Two-process crash and restart tests of crash recovery on Windows (#197, slice R5), on the real
 * executable, its real recovery folder and its real WebView2 window.
 *
 *   node scripts/desktop-crash-recovery.mjs --exe <mdviewer.exe> [--out <folder>] [--only a,b] [--fill-disk] [--measure <workload>]
 *
 * `--measure` adds the cost of the copies while editing, for every workload whose label contains the text ("" for all).
 *
 * A crash is `TerminateProcess` on the host, so no exit handler runs. Each check then reads the
 * folder's bytes independently of the app before the next process starts. The window is driven
 * over the WebView2 debugging port, set only while this script runs.
 *
 * The script clears the app's data, so it refuses to run anywhere but a throw-away account
 * (docs/WINDOWS_DESKTOP.md, "Protect the owner's state"): a GitHub-hosted runner, Windows Sandbox,
 * or the separate QA account. The account name and folders come from the signed-in account, never
 * from environment variables. Every document it opens is invented.
 *
 * Exit codes: 0 all passed, 1 a check failed, 3 an mdviewer is running, 5 not a throw-away account.
 */
import { chromium } from "@playwright/test";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { createInterface } from "node:readline";
import { tmpdir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const { values: options } = parseArgs({ options: {
  exe: { type: "string" },
  out: { type: "string", default: "desktop-artifacts/crash-recovery" },
  only: { type: "string" },
  "fill-disk": { type: "boolean", default: false },
  measure: { type: "string" },
} });

const powershell = command => execFileSync("powershell.exe",
  ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", command], { encoding: "utf8" }).trim();

/** The app-data folder of a throw-away account, or exit 5. */
function throwAwayAppData() {
  if (process.platform !== "win32") { console.error("Windows only."); process.exit(5); }
  const guard = join(import.meta.dirname, "qa", "qa-account.ps1").replaceAll("'", "''");
  const account = JSON.parse(powershell(`$ErrorActionPreference = 'Stop'; . '${guard}'; `
    + "@{ qa = (Test-QaAccount); data = (Get-QaAppDataPath); link = (Get-QaReparsePoint (Join-Path (Get-QaAppDataPath) 'recovery')) } | ConvertTo-Json -Compress"));
  // The token's user name (GetUserNameW), not %USERNAME%. WDAGUtilityAccount is disabled outside Windows Sandbox.
  const user = userInfo().username;
  const allowed = account.qa === true || user === "WDAGUtilityAccount"
    || (user === "runneradmin" && process.env.RUNNER_ENVIRONMENT === "github-hosted");
  if (!allowed || !account.data) {
    console.error(`NOT_A_THROW_AWAY_ACCOUNT: ${user}. Nothing was launched or deleted.`);
    process.exit(5);
  }
  // A junction on the way to the folder would lead the deletions into another account's data.
  if (account.link) {
    console.error(`LINKED_APP_DATA: ${account.link}. Nothing was launched or deleted.`);
    process.exit(5);
  }
  return account.data;
}

const appData = throwAwayAppData();
const folder = join(appData, "recovery");
const exe = resolve(options.exe ?? "src-tauri/target/release/mdviewer.exe");
const out = resolve(options.out);
mkdirSync(out, { recursive: true });
const work = mkdtempSync(join(tmpdir(), "mdviewer crash "));
const sleep = ms => new Promise(done => setTimeout(done, ms));
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");

function check(condition, message) {
  if (!condition) throw new Error(message);
}
function same(actual, expected, message) {
  const [a, b] = [JSON.stringify(actual), JSON.stringify(expected)];
  if (a !== b) throw new Error(`${message}: expected ${b.slice(0, 600)}, got ${a.slice(0, 600)}`);
}
/** Poll until `read` returns something other than undefined, null or false. */
async function until(what, read, timeout = 20_000, step = 50) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try {
      const value = await read();
      if (value !== undefined && value !== null && value !== false) return value;
      last = undefined;
    } catch (error) { last = error; }
    await sleep(step);
  }
  throw new Error(`Timed out after ${timeout} ms waiting for ${what}${last ? ` (${last.message})` : ""}`);
}

// --- The folder, read independently of the app ---

const MAX_DISK_BYTES = 80 * 1024 * 1024;
const files = () => (existsSync(folder) ? readdirSync(folder) : []);
const payloads = () => files().filter(name => /^p-[0-9a-f]{32}\.bin$/.test(name));
const diskBytes = () => files().reduce((sum, name) => sum + lstatSync(join(folder, name)).size, 0);

/** The published generation, each payload verified against its length and digest. */
function onDisk() {
  const path = join(folder, "manifest.json");
  if (!existsSync(path)) return null;
  const manifest = JSON.parse(readFileSync(path, "utf8"));
  return { generation: manifest.generation, entries: manifest.entries.map(entry => {
    const source = readFileSync(join(folder, entry.file));
    check(source.length === entry.length && sha256(source) === entry.sha256, `the payload of ${entry.name} does not match its manifest`);
    return { id: entry.id, name: entry.name, text: source.toString("utf8"), snapshotMs: entry.snapshotMs };
  }) };
}
const kept = () => (onDisk()?.entries ?? []).map(({ name, text }) => ({ name, text })).sort((a, b) => (a.name < b.name ? -1 : 1));
const waitKept = (expected, timeout) => until(`${expected.length} recovery copies with the expected bytes`,
  () => JSON.stringify(kept()) === JSON.stringify(expected), timeout);

/** Write a generation as an earlier crashed run would have left it. */
function seed(entries) {
  mkdirSync(folder, { recursive: true });
  const listed = entries.map(({ name, source, ageMs = 60_000 }) => {
    const file = `p-${randomBytes(16).toString("hex")}.bin`;
    writeFileSync(join(folder, file), source);
    return { id: randomBytes(16).toString("hex"), name, snapshotMs: Date.now() - ageMs, file, length: source.length, sha256: sha256(source) };
  });
  writeFileSync(join(folder, "manifest.json"), JSON.stringify({ version: 1, generation: 1, entries: listed }));
}

function clearState() {
  check(!runningApps().length, "an mdviewer is still running");
  for (const name of ["recovery", "library.json", "index.db", "index.db-wal", "index.db-shm"]) {
    // rmSync removes a link itself and never follows it.
    rmSync(join(appData, name), { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

// --- The app process ---

function runningApps() {
  const list = execFileSync("tasklist.exe", ["/FO", "CSV", "/NH", "/FI", "IMAGENAME eq mdviewer.exe"], { encoding: "utf8" });
  return [...list.matchAll(/^"mdviewer\.exe","(\d+)"/gim)].map(match => Number(match[1]));
}
const freePort = () => new Promise((done, fail) => {
  const server = createServer().once("error", fail).listen(0, "127.0.0.1", () => {
    const { port } = server.address();
    server.close(() => done(port));
  });
});

/**
 * WebView2 ignores the environment variable and HKCU in an elevated process (a hosted runner, Windows
 * Sandbox), so the machine policy for this one executable name carries the port there.
 */
const POLICY = "HKLM\\SOFTWARE\\Policies\\Microsoft\\Edge\\WebView2\\AdditionalBrowserArguments";
/** The value of this script starts with it; the browser ignores a switch it does not know. */
const MARK = "--mdviewer-crash-recovery-test";
/** A value an administrator set, before the script or while it runs, is never replaced or removed. */
function policyIsTheirs() {
  const policy = spawnSync("reg.exe", ["query", POLICY, "/v", "mdviewer.exe"], { encoding: "utf8" });
  // A value that cannot be read (access denied) may be theirs too; only "not found" says there is none.
  return policy.status === 0 ? !new RegExp(`^\\s*mdviewer\\.exe\\s+REG_SZ\\s+${MARK}(\\s|$)`, "m").test(policy.stdout) : !/unable to find/i.test(policy.stderr);
}
function setPolicy(args) {
  if (policyIsTheirs()) return;
  try {
    execFileSync("reg.exe", args === null ? ["delete", POLICY, "/v", "mdviewer.exe", "/f"]
      : ["add", POLICY, "/v", "mdviewer.exe", "/d", args, "/f"], { stdio: "ignore" });
  } catch { /* Not elevated: the environment variable is honoured instead. */ }
}
// However this script ends (a kill apart), no later start of the app gets a debugging port.
let policySet = false;
process.on("exit", () => { if (policySet) setPolicy(null); });
for (const signal of ["SIGINT", "SIGTERM", "SIGBREAK"]) process.on(signal, () => process.exit(1));

let current = null;
let reports = [];
async function launch(...documents) {
  const port = await freePort();
  const debugging = `--remote-debugging-port=${port}`;
  policySet = true;
  setPolicy(`${MARK} ${debugging}`);
  const child = spawn(exe, documents, { stdio: ["ignore", "ignore", "pipe"],
    env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: debugging } });
  const exited = new Promise(done => child.once("exit", done));
  current = { child, exited, browser: null, page: null, dialogs: [] };
  // Which step of a copy failed, and the Windows error code. Nothing else of stderr is kept.
  createInterface({ input: child.stderr }).on("line", line => { if (line.startsWith("MDviewer recovery: ")) reports.push(line); });
  const app = current;
  app.browser = await until("the WebView2 debugging port", () => {
    check(child.exitCode === null && child.signalCode === null, `the app ended with ${child.exitCode ?? child.signalCode} before its window was ready`);
    return chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  }, 45_000, 200);
  app.page = await until("the app's page", () => app.browser.contexts()[0]?.pages().find(page => /desktop\.html|tauri\.localhost/.test(page.url())));
  app.page.setDefaultTimeout(20_000);
  app.page.on("dialog", dialog => { app.dialogs.push(`${dialog.type()}: ${dialog.message()}`); void dialog.accept(); });
  await ready(app);
  return app;
}
async function ready(app) {
  await app.page.locator('html[data-shell="ready"][data-session="ready"]').waitFor({ state: "attached", timeout: 45_000 });
  // The debugging protocol does not focus the web view: without a click the first shortcuts are lost.
  await app.page.locator("#reader-shell > footer").click();
}
/** WebView2 releases its profile a moment after the host is gone; the next launch needs it. */
async function gone(app) {
  await app.exited;
  await app.browser?.close().catch(() => undefined);
  if (current === app) current = null;
  await until("the WebView2 processes to end", () => !/msedgewebview2/i.test(
    execFileSync("tasklist.exe", ["/FO", "CSV", "/NH", "/FI", "IMAGENAME eq msedgewebview2.exe"], { encoding: "utf8" })), 20_000, 200);
}
/** End the host at once: `TerminateProcess`, so no exit code of the app runs. */
async function crash(app) {
  app.child.kill("SIGKILL");
  await gone(app);
}
/** Close the window as the user does (WM_CLOSE); the unsaved-work question is answered with OK. */
async function closeWindow(app) {
  execFileSync("taskkill.exe", ["/PID", String(app.child.pid)], { stdio: "ignore" });
  await Promise.race([gone(app), sleep(20_000).then(() => { throw new Error("the window did not close"); })]);
}

// --- What the user does and sees ---

const editor = app => app.page.locator("#reader-edit #editor-input");
const panel = app => app.page.getByRole("region", { name: "Recovered work" });
const notice = app => app.page.locator("#reader-notice");
const tabs = async app => (await app.page.locator('#shell-tabs [role="tab"]').allTextContents());
async function write(app, text) {
  if (!await editor(app).isVisible()) await app.page.keyboard.press("Control+e");
  await editor(app).waitFor();
  await editor(app).fill(text, { timeout: 60_000 }); // megabytes, perhaps on a busy machine
}
async function newDocument(app, text) {
  await app.page.keyboard.press("Control+n");
  await until("an empty editor", async () => await editor(app).isVisible() && await editor(app).inputValue() === "");
  await editor(app).fill(text);
}
async function offers(app) {
  await panel(app).waitFor();
  return (await panel(app).locator(".recovered-work-name").allTextContents()).sort();
}
async function restore(app, name, text) {
  await panel(app).getByRole("button", { name: `Restore ${name}`, exact: true }).click();
  const recovered = /\(recovered\)/.test(name) ? name : name.replace(/(\.[^.]*)$/, " (recovered)$1");
  await until(`${recovered} to open unsaved`, async () => (await tabs(app)).some(tab => tab.includes(recovered) && tab.includes("unsaved")));
  if (!await editor(app).isVisible()) await app.page.keyboard.press("Control+e");
  await editor(app).waitFor();
  check(await editor(app).inputValue() === text, `the restored text of ${name} differs from what was kept`);
  return recovered;
}
async function command(app, title) {
  await app.page.locator("#reader-shell > footer").click(); // in the editor Ctrl+K makes a link
  await app.page.keyboard.press("Control+k");
  await app.page.getByRole("combobox", { name: "Search commands, sections and files" }).fill(title);
  await app.page.getByRole("option", { name: title }).first().click();
}

// Composed and decomposed accents, CJK, an astral emoji sequence, right-to-left, NBSP and a zero-width space.
const UNICODE = "caf\u00e9 cafe\u0301 \u6587\u4ef6 \u{1f468}\u200d\u{1f469}\u200d\u{1f467} \u05e9\u05dc\u05d5\u05dd a\u00a0b\u200bc \u{1d11e}\n\ttabbed\n\nno final newline";
const SENTENCE = "MDviewer will save copies of your unsaved edits to this Windows account so you can get them back after a crash. "
  + "Anyone or anything that can read this account's files, including administrators and backup tools, could read them. Nothing is sent anywhere.";

const metrics = { exe, startedAtUtc: new Date().toISOString(), scenarios: [], measurements: {} };
const scenarios = {
  /** First unsaved edit, notice, crash, exact bytes, restore, a second crash during review, discard. */
  async "crash-restore-discard"() {
    const file = join(work, "plan caf\u00e9.md");
    const original = "# Plan\r\n\r\nSaved text.\r\n";
    writeFileSync(file, original);
    let app = await launch(file);
    check(!existsSync(join(folder, "manifest.json")), "a clean session wrote a recovery generation");
    const edited = `# Plan\n\nEdited: ${UNICODE}`;
    await write(app, edited);
    const banner = app.page.locator(".recovery-notice");
    await banner.waitFor();
    same(await banner.locator(".recovery-notice-text").textContent(), SENTENCE, "the one-time notice");
    check(await editor(app).evaluate(node => node === document.activeElement), "the notice took focus from the editor");
    await banner.getByRole("button", { name: "OK", exact: true }).click();
    const draft = `# Draft\n\n${UNICODE}`;
    await newDocument(app, draft);
    const both = [{ name: "Untitled.md", text: draft }, { name: "plan caf\u00e9.md", text: edited }];
    await waitKept(both);
    await crash(app);
    same(kept(), both, "the copies after the crash");
    same(readFileSync(file, "utf8"), original, "the original file after the crash");

    app = await launch();
    same(await offers(app), ["Untitled.md", "plan caf\u00e9.md"], "the documents offered after the crash");
    check(await app.page.locator(".recovery-notice").isHidden(), "the one-time notice came back");
    const name = await restore(app, "plan caf\u00e9.md", edited);
    // Dying again while the restored copy is reviewed loses nothing.
    await crash(app);
    app = await launch();
    check((await offers(app)).length === 2, "a crash during review lost an entry");
    const again = (await offers(app)).find(offer => offer.startsWith("plan"));
    await restore(app, again, edited);
    const newer = `${edited}\nand one more line`;
    await write(app, newer);
    await panel(app).getByRole("button", { name: "Discard Untitled.md", exact: true }).click();
    await waitKept([{ name, text: newer }]);
    await crash(app);

    app = await launch();
    same(await offers(app), [name], "the documents offered after a discard");
    await panel(app).getByRole("button", { name: `Discard ${name}`, exact: true }).click();
    await until("the discarded copy to leave the disk", () => onDisk()?.entries.length === 0 && payloads().length === 0);
    await crash(app);
    app = await launch();
    await sleep(1_500);
    check(await panel(app).isHidden(), "a discarded document was offered again");
    same(readFileSync(file, "utf8"), original, "the original file at the end");
    await closeWindow(app);
  },

  /** A clean exit keeps nothing of this run, and keeps an undecided entry from an earlier crash unchanged. */
  async "clean-exit"() {
    seed([{ name: "earlier.md", source: Buffer.from(`# Earlier\n\n${UNICODE}`) }]);
    let app = await launch();
    same(await offers(app), ["earlier.md"], "the seeded entry");
    await panel(app).getByRole("button", { name: "Decide later; the copies are kept" }).click();
    await newDocument(app, "discarded on purpose");
    await until("the new document's copy", () => kept().length === 2);
    await closeWindow(app);
    check(app.dialogs.some(text => text.includes("discard unsaved edits")), `closing did not ask about unsaved edits (${app.dialogs})`);
    same(kept(), [{ name: "earlier.md", text: `# Earlier\n\n${UNICODE}` }], "what a clean exit kept");
    check(payloads().length === 1, `a clean exit left ${payloads().length} payload files`);
    app = await launch();
    same(await offers(app), ["earlier.md"], "the undecided entry at the next launch");
    await closeWindow(app);
  },

  /** Turning recovery off deletes the folder; nothing is written while off, also after a restart. */
  async "turn-off"() {
    seed([{ name: "earlier.md", source: Buffer.from("text") }]);
    let app = await launch();
    await offers(app);
    await newDocument(app, "secret draft");
    await until("the new document's copy", () => kept().length === 2);
    await command(app, "Keep recovery copies of unsaved edits");
    await until("the folder to be deleted", () => !existsSync(folder));
    await until("the confirmation", async () => (await notice(app).textContent()).includes("Recovery copies are off. None are kept."));
    await write(app, "secret draft, more");
    await sleep(3_000);
    check(!existsSync(folder), "the folder came back while recovery is off");
    await crash(app);
    app = await launch();
    await newDocument(app, "still off");
    await sleep(3_000);
    check(await panel(app).isHidden() && !existsSync(folder), "recovery ran after a restart although it is off");
    await crash(app);
  },

  /** Restart after a crash in the middle of turning off: the deletion finishes before anything is admitted. */
  async "interrupted-turn-off"() {
    seed([{ name: "earlier.md", source: Buffer.from("should be deleted") }]);
    let app = await launch();
    await offers(app);
    await command(app, "Keep recovery copies of unsaved edits");
    await until("the folder to be deleted", () => !existsSync(folder));
    await closeWindow(app);
    // As the disk looks when the process dies after "off, deleting" was persisted.
    const library = join(appData, "library.json");
    const state = JSON.parse(readFileSync(library, "utf8"));
    const flag = Object.keys(state).find(key => /recovery.*delet/i.test(key));
    const off = Object.keys(state).find(key => /recovery.*off/i.test(key));
    check(off && state[off] === true, `library.json does not record recovery as off (${Object.keys(state)})`);
    writeFileSync(library, JSON.stringify({ ...state, [flag ?? "recoveryDeleting"]: true }));
    seed([{ name: "left.md", source: Buffer.from("should be deleted") }]);
    app = await launch();
    await until("the interrupted deletion to finish", () => !existsSync(folder));
    check(await panel(app).isHidden(), "copies of a turned-off run were offered");
    await crash(app);
  },

  /** A page reload is not a crash of the host; the text is offered back the same way. */
  async reload() {
    const app = await launch();
    const text = `reload ${UNICODE}`;
    await newDocument(app, text);
    await waitKept([{ name: "Untitled.md", text }]);
    await app.page.reload();
    await ready(app);
    same(await offers(app), ["Untitled.md"], "the documents offered after a page reload");
    await restore(app, "Untitled.md", text);
    await crash(app);
  },

  /** Die while a large document is being written, again and again: never damaged, never stuck. */
  async "crash-during-write"() {
    const earlier = `# Earlier\n\n${UNICODE}`;
    seed([{ name: "earlier.md", source: Buffer.from(earlier) }]);
    const body = `${"x".repeat(9_999)}\n`.repeat(1_600);
    const rounds = [];
    for (let round = 0; round < 7; round += 1) {
      const app = await launch();
      await until(`the launch of round ${round} to remove the last crash's leftovers`,
        () => payloads().length === onDisk().entries.length, 10_000);
      const before = onDisk();
      const names = new Set(payloads());
      const text = `round ${round}\n${body}`;
      await newDocument(app, "");
      // Built in the page: only the crash is under test, not 16 MB over the debugging port.
      await editor(app).evaluate((input, [head, line, count]) => {
        input.value = head + line.repeat(count);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      }, [`round ${round}\n`, `${"x".repeat(9_999)}\n`, 1_600]);
      // The write starts about a second after the edit: die at a different point of it each time.
      await until(`a write to start in round ${round}`, () => payloads().some(name => !names.has(name)), 20_000, 1);
      await sleep(round * 3);
      await crash(app);
      const after = onDisk(); // verifies every payload
      const committed = after.generation !== before.generation;
      check(after.entries.some(entry => entry.name === "earlier.md" && entry.text === earlier), "the earlier entry was lost");
      if (committed) check(after.entries.some(entry => entry.text === text), "a published generation lacks the new text");
      else same(after, before, "the previous generation after an interrupted write");
      // The earlier copy and this round's.
      check(payloads().length <= 2, `${payloads().length} payload files after the crash in round ${round}`);
      check(diskBytes() <= MAX_DISK_BYTES, `the folder holds ${diskBytes()} bytes, over the cap`);
      rounds.push({ round, committed, files: payloads().length, bytes: diskBytes() });
      // Keep the folder as this crash left it, but drop the copy of an earlier round.
      if (committed) { rmSync(folder, { recursive: true }); seed([{ name: "earlier.md", source: Buffer.from(earlier) }]); }
    }
    metrics.measurements.crashDuringWrite = rounds;
    check(rounds.some((round, index) => index > 0 && !round.committed && !rounds[index - 1].committed),
      "no two crashes in a row came before the generation was published, so this proved nothing");
    const app = await launch();
    same(await offers(app), ["earlier.md"], "the entry offered at the end");
    await newDocument(app, "after the crashes");
    await until("recovery to work after repeated crashes", () => kept().some(entry => entry.text === "after the crashes"), 15_000);
    check(!/Recovery paused/.test(await notice(app).textContent()), "recovery is paused after repeated crashes");
    check(payloads().length === 2, `${payloads().length} payload files are left`);
    await crash(app);
  },

  /** Another process holds the folder, or library.json cannot be read: visible pause, nothing written or deleted. */
  async "locked-folder"() {
    seed([{ name: "theirs.md", source: Buffer.from("held by the other process") }]);
    const before = files();
    const lock = join(folder, "recovery.lock").replaceAll("'", "''");
    const holder = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      `$f = [IO.File]::Open('${lock}', 'OpenOrCreate', 'ReadWrite', 'ReadWrite'); $f.Lock(0, [long]::MaxValue); 'held'; [Console]::In.ReadLine() | Out-Null; $f.Dispose()`],
    { stdio: ["pipe", "pipe", "inherit"] });
    try {
      await new Promise(done => holder.stdout.once("data", done));
      const app = await launch();
      await until("the pause to be shown", async () => (await notice(app).textContent()).includes("another MDviewer window holds it"));
      await newDocument(app, "not protected yet");
      await sleep(3_000);
      same(files().filter(name => name !== "recovery.lock"), before, "the files while another process holds the folder");
      holder.stdin.end("\n");
      await new Promise(done => holder.once("exit", done));
      // Then a program that only reads the list, as a virus scanner does: Windows refuses to replace it meanwhile.
      const reader = openSync(join(folder, "manifest.json"), "r");
      try {
        const old = new Set(payloads());
        await command(app, "Retry recovery copies");
        await until("the copy to be written", () => payloads().some(name => !old.has(name)));
        await sleep(1_000);
        check(!kept().some(entry => entry.text === "not protected yet"), "the list was replaced while it was held, so this proved nothing");
      } finally { closeSync(reader); }
      await until("the unsaved text to be kept after Retry", () => kept().some(entry => entry.text === "not protected yet"));
      same(await offers(app), ["theirs.md"], "the entry offered after Retry");
      await crash(app);
    } finally { holder.kill(); }
    // Recovery may have been turned off in a library.json that cannot be read, here because it is a folder.
    clearState();
    seed([{ name: "maybe off.md", source: Buffer.from("text") }]);
    const untouched = files();
    mkdirSync(join(appData, "library.json"));
    const app = await launch();
    await until("the pause to be shown", async () => (await notice(app).textContent()).includes("cannot be read now"));
    await newDocument(app, "not protected");
    await sleep(3_000);
    same(files(), untouched, "the files while the setting is unknown");
    await crash(app);
  },

  /** Damaged and foreign files: the good entry is offered, the bad ones are only counted. */
  async "damaged-entries"() {
    seed([{ name: "good.md", source: Buffer.from("good") }, { name: "bad.md", source: Buffer.from("will change") }, { name: "missing.md", source: Buffer.from("gone") }]);
    const manifest = JSON.parse(readFileSync(join(folder, "manifest.json"), "utf8"));
    writeFileSync(join(folder, manifest.entries[1].file), "WILL CHANGE");
    rmSync(join(folder, manifest.entries[2].file));
    const app = await launch();
    same(await offers(app), ["good.md"], "the readable entry");
    check((await panel(app).textContent()).includes("2 copies could not be read"), "the damaged entries are not reported");
    await crash(app);
  },
};

if (options["fill-disk"]) {
  /** The system drive is really full: visible pause, the previous generation stands, Retry works once there is room. */
  scenarios["disk-full"] = async () => {
    const app = await launch();
    await newDocument(app, "kept before the disk filled");
    await waitKept([{ name: "Untitled.md", text: "kept before the disk filled" }]);
    const filler = join(work, "filler.bin");
    const large = `${"x".repeat(9_999)}\n`.repeat(800);
    const { bavail, bsize } = statfsSync(work);
    execFileSync("fsutil.exe", ["file", "createnew", filler, String(bavail * bsize - 4_000_000)], { stdio: "ignore" });
    try {
      await write(app, large);
      await until("the pause to be shown", async () => (await notice(app).textContent()).includes("copies could not be written"), 30_000);
      same(kept(), [{ name: "Untitled.md", text: "kept before the disk filled" }], "the previous generation on a full disk");
      check(await editor(app).inputValue() === large, "the editor lost text on a full disk");
      metrics.measurements.diskFull = { files: payloads().length, bytes: diskBytes() };
    } finally { rmSync(filler, { force: true }); }
    await command(app, "Retry recovery copies");
    await waitKept([{ name: "Untitled.md", text: large }]);
    await crash(app);
  };
}

// --- What the copies cost while editing (recorded, not asserted) ---

/** CPU time, private memory and bytes written of the host and its WebView2 processes, summed. */
function processes() {
  const rows = JSON.parse(powershell("ConvertTo-Json -Compress @(Get-CimInstance Win32_Process -Filter \"Name='mdviewer.exe' OR Name='msedgewebview2.exe'\" "
    + "| ForEach-Object { @{ host = ($_.Name -eq 'mdviewer.exe'); cpu = ($_.KernelModeTime + $_.UserModeTime) / 10000; bytes = $_.PrivatePageCount; written = $_.WriteTransferCount } })"));
  const sum = (key, only = () => true) => rows.filter(only).reduce((total, row) => total + Number(row[key]), 0);
  return { cpuMs: sum("cpu"), privateMb: sum("bytes") / 1e6, hostPrivateMb: sum("bytes", row => row.host) / 1e6, hostWritten: sum("written", row => row.host) };
}
const round = value => Math.round(value * 10) / 10;
async function measureEditing(text, name, on, carried) {
  clearState();
  if (carried) seed([{ name: "carried.md", source: Buffer.alloc(carried, "An undecided copy. ") }]);
  const file = join(work, name);
  writeFileSync(file, text);
  const app = await launch(file);
  if (!on) await command(app, "Keep recovery copies of unsaved edits");
  await app.page.keyboard.press("Control+e");
  await editor(app).waitFor();
  await editor(app).focus();
  await app.page.keyboard.press("Control+End");
  await sleep(6_000); // the first render, before anything is timed
  await app.page.evaluate(() => {
    const record = { keys: [], tasks: [], renders: 0, calls: [] };
    window.__recoveryCost = record;
    // Key press to the frame after the one that shows it.
    addEventListener("keydown", () => { const at = performance.now(); requestAnimationFrame(() => setTimeout(() => record.keys.push(performance.now() - at))); }, true);
    new PerformanceObserver(list => { for (const task of list.getEntries()) record.tasks.push(task.duration); }).observe({ type: "longtask" });
    // Every finished render of the reader writes this attribute.
    new MutationObserver(changes => { record.renders += changes.length; })
      .observe(document.getElementById("reader-document"), { attributeFilter: ["aria-busy"] });
    // A snapshot leaves the page as one request holding the documents' text.
    const { fetch } = window;
    window.fetch = (...call) => {
      const [, command] = /ipc.*\/(recovery_\w+)/.exec(String(call[0]?.url ?? call[0])) ?? [];
      const at = performance.now();
      const answer = fetch(...call);
      if (command) {
        const entry = { command, blockedMs: performance.now() - at };
        record.calls.push(entry);
        void answer.finally(() => { entry.totalMs = performance.now() - at; });
      }
      return answer;
    };
  });
  const before = processes();
  const generation = onDisk()?.generation ?? 0;
  const started = Date.now();
  // Bursts with a pause longer than the idle time, so every burst asks for a snapshot.
  for (let burst = 0; burst < 12; burst += 1) {
    await app.page.keyboard.type("twenty typed letters", { delay: 80 });
    await sleep(1_500);
  }
  const typedMs = Date.now() - started;
  await sleep(6_000);
  const after = processes();
  const generations = (onDisk()?.generation ?? 0) - generation;
  const cost = await app.page.evaluate(() => window.__recoveryCost);
  await sleep(20_000);
  const idle = processes();
  const idleGenerations = (onDisk()?.generation ?? 0) - generation - generations;
  await crash(app);
  const calls = command => {
    const made = cost.calls.filter(call => call.command === command);
    const worst = key => round(Math.max(0, ...made.map(call => call[key] ?? 0)));
    return { count: made.length, maxBlockedMs: worst("blockedMs"), maxTotalMs: worst("totalMs") };
  };
  const keys = cost.keys.sort((a, b) => a - b);
  const percentile = share => round(keys[Math.min(keys.length - 1, Math.floor(keys.length * share))]);
  return {
    recovery: on, sourceBytes: Buffer.byteLength(text), carriedBytes: carried ?? 0, typedMs, generations, renders: cost.renders,
    stage: calls("recovery_stage"), commit: calls("recovery_commit"),
    key: { count: keys.length, p50: percentile(0.5), p95: percentile(0.95), max: percentile(1) },
    longTasks: { count: cost.tasks.length, totalMs: round(cost.tasks.reduce((sum, ms) => sum + ms, 0)), maxMs: round(Math.max(0, ...cost.tasks)) },
    cpuMs: round(after.cpuMs - before.cpuMs), hostWrittenMb: round((after.hostWritten - before.hostWritten) / 1e6),
    privateMb: round(after.privateMb), hostPrivateMb: round(after.hostPrivateMb),
    idle20s: { cpuMs: round(idle.cpuMs - after.cpuMs), generations: idleGenerations, hostWrittenMb: round((idle.hostWritten - after.hostWritten) / 1e6) },
  };
}
if (options.measure !== undefined) {
  scenarios.measure = async () => {
    const { generateLargeDoc } = await import("../tests/perf/generateLargeDoc.ts");
    const rows = metrics.measurements.editing = [];
    const prose = "# Notes\n\n" + "An ordinary paragraph of invented prose, typed on an ordinary day.\n\n".repeat(150);
    const workloads = [["prose 10 kB", prose], ["mixed 100 kB", generateLargeDoc(100_000)], ["mixed 1 MB", generateLargeDoc(1_000_000)],
      ["prose 10 kB beside a 20 MB undecided copy", prose, 20_000_000]];
    for (const [label, text, carried] of workloads.filter(([label]) => label.includes(options.measure))) {
      for (const on of carried ? [true] : [true, false]) {
        const row = { label, ...await measureEditing(text, "measure.md", on, carried) };
        rows.push(row);
        console.log(JSON.stringify(row));
      }
    }
  };
}

if (runningApps().length) { console.error("ALREADY_RUNNING"); process.exit(3); }
if (policyIsTheirs()) { console.error("POLICY_IN_USE"); process.exit(3); }
const chosen = options.only ? options.only.split(",") : Object.keys(scenarios);
let failed = 0;
for (const name of chosen) {
  const started = Date.now();
  const result = { name, status: "passed" };
  reports = [];
  try {
    check(scenarios[name], `unknown scenario ${name}`);
    clearState();
    await scenarios[name]();
  } catch (error) {
    failed += 1;
    Object.assign(result, { status: "failed", error: error.message.slice(0, 2_000) });
    // Invented text only: a picture of the window, and the folder's names and sizes.
    await current?.page?.screenshot({ path: join(out, `${name}.png`), timeout: 5_000 }).catch(() => undefined);
    result.files = files().map(file => `${file} ${lstatSync(join(folder, file)).size}`);
    if (current) await crash(current).catch(() => undefined);
    await sleep(500); // the last lines of its stderr
    result.reports = reports;
  }
  result.ms = Date.now() - started;
  metrics.scenarios.push(result);
  console.log(`${result.status === "passed" ? "PASS" : "FAIL"} ${name} (${result.ms} ms)${result.error ? `: ${[result.error, ...result.reports].join(" | ")}` : ""}`);
}
try { clearState(); } catch (error) { failed += 1; console.error(`Cleanup: ${error.message}`); }
rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
writeFileSync(join(out, "results.json"), `${JSON.stringify(metrics, null, 2)}\n`);
console.log(`${chosen.length - failed} of ${chosen.length} passed. ${join(out, "results.json")}`);
process.exit(failed ? 1 : 0);
