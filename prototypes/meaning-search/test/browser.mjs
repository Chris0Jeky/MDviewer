// The page in a real Chromium (Playwright from the repository root's node_modules).
//   node test/browser.mjs --models <folder> [--shots <folder>]     made-up notes, ranks, network check, screenshots
//   add --full-browser to use the whole Chromium (it can report memory) instead of the headless shell
//   node test/browser.mjs --models <folder> --folder <notes folder>   what reading a real folder costs
//   node test/browser.mjs --real-download                         the download itself, from huggingface.co
import { chromium } from "@playwright/test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "../serve.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const option = (name) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined);
const models = option("--models");
const folder = option("--folder");
const shots = path.resolve(option("--shots") ?? path.join(here, "..", ".shots"));
const questions = JSON.parse(readFileSync(path.join(here, "..", "notes", "questions.json"), "utf8"));
const MINUTE = 60_000;

const listen = (server) => new Promise((done) => server.listen(0, "127.0.0.1", () => done(`http://127.0.0.1:${server.address().port}`)));

/** A proxy that answers nothing: Chromium sends it every request that is not for this computer. */
const escaped = [];
const sink = http.createServer((request, response) => {
  escaped.push(request.url);
  response.writeHead(502).end();
});
sink.on("connect", (request, socket) => {
  escaped.push(request.url);
  socket.destroy();
});

async function open(browser, url, options = {}) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: "light", reducedMotion: "reduce", ...options });
  const page = await context.newPage();
  const requests = [];
  const problems = [];
  context.on("request", (request) => requests.push(request.url()));
  page.on("pageerror", (error) => problems.push(error.message));
  page.on("console", (message) => message.type() === "error" && problems.push(message.text()));
  await page.goto(url);
  await page.locator("#get").filter({ hasText: /./ }).waitFor();
  return { context, page, requests, problems };
}

const waitReady = (page) => page.locator("#model-status", { hasText: "Ready." }).waitFor({ timeout: 10 * MINUTE });
const waitRead = (page, minutes = 10) => page.locator("#read-status", { hasText: "have been read" }).waitFor({ timeout: minutes * MINUTE });
const waitMemory = (page) => page.waitForFunction(() => !document.querySelector("#cost").textContent.includes("measuring"), null, { timeout: 3 * MINUTE });
const costs = (page) => page.locator("#cost").evaluate((dl) => [...dl.querySelectorAll("dt")].map((dt) => `${dt.textContent}: ${dt.nextElementSibling.textContent}`));
const visible = (page, selector) => page.locator(selector).first().evaluate((e) => e.getBoundingClientRect().top < innerHeight - 40);

/** Type a question and wait for its final results. Returns the milliseconds it took. */
async function ask(page, question, mode) {
  if (mode) await page.locator(".segmented label", { hasText: mode }).click();
  await page.locator("#q").fill("");
  await page.locator("#q").fill(question);
  const started = Date.now();
  await page.locator(`#results[data-state="done"][data-query=${JSON.stringify(question)}]`).waitFor({ state: "attached", timeout: MINUTE });
  return Date.now() - started;
}

async function screenshots(page, name) {
  for (const [width, height] of [[1280, 800], [390, 844]]) {
    for (const colorScheme of ["light", "dark"]) {
      await page.setViewportSize({ width, height });
      await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
      const sideways = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      assert.ok(sideways <= 0, `${name} at ${width}: ${sideways}px sideways scroll`);
      if (name === "3-results") assert.ok(await visible(page, ".result"), `the first result is on the first screen at ${width}`);
      await page.screenshot({ path: path.join(shots, `${name}-${width}-${colorScheme}.png`), fullPage: name === "1-start" });
    }
  }
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
}

/** The model card's own example, to show the text is cut into the right pieces and pooled the right way. */
async function modelCard(page) {
  const ours = await page.evaluate(async () => {
    const worker = new Worker("/worker.js", { type: "module" });
    let id = 0;
    const call = (message) => new Promise((resolve, reject) => {
      const mine = ++id;
      const listen = ({ data }) => {
        if (data.id !== mine) return;
        worker.removeEventListener("message", listen);
        if (data.error) reject(new Error(data.error));
        else resolve(data.result);
      };
      worker.addEventListener("message", listen);
      worker.postMessage({ id: mine, ...message });
    });
    await call({ type: "load", local: true, mayDownload: true });
    const embed = async (text) => (await call({ type: "embed", text, kind: "passage" })).vector;
    const query = await embed("What are the characteristics of sushi?");
    const scores = [];
    for (const text of [
      "A warm noodle soup served in broth with sliced toppings.",
      "天ぷらは魚や野菜に衣をつけて揚げた料理です。",
      "Une fine crepe garnie de sucre, de beurre ou de fruits.",
      "A Japanese dish made with vinegared rice, often shaped with seafood, vegetables, or egg.",
    ]) {
      const other = await embed(text);
      scores.push(query.reduce((sum, v, i) => sum + v * other[i], 0));
    }
    worker.terminate();
    return scores;
  });
  const card = [0.3085, 0.2716, 0.275, 0.4738];
  console.log(`model card example: ours ${ours.map((s) => s.toFixed(4)).join(" ")} / card ${card.join(" ")}`);
  ours.forEach((score, i) => assert.ok(Math.abs(score - card[i]) < 0.005, "scores match the model card"));
}

async function madeUp(browser) {
  mkdirSync(shots, { recursive: true });
  const server = createServer({ models });
  const base = await listen(server);

  // The start screen as a reader without a local copy sees it. Nothing is pressed, so nothing is fetched.
  const plain = createServer();
  const start = await open(browser, await listen(plain));
  await screenshots(start.page, "1-start");
  assert.match(await start.page.locator("#get").textContent(), /^Download 164,462,521 bytes/);
  await start.context.close();
  plain.close();

  // Control: the proxy does see a request that leaves this computer.
  const control = await browser.newPage();
  await control.goto("http://control.invalid/").catch(() => {});
  await control.close();
  assert.ok(escaped.some((url) => url.includes("control.invalid")), "the network detector works");
  escaped.length = 0;

  const { context, page, requests, problems } = await open(browser, base);
  assert.ok(await page.evaluate(() => crossOriginIsolated), "cross-origin isolated");
  await modelCard(page);
  await page.locator("#get").click();
  await waitReady(page);
  console.log(await page.locator("#model-status").textContent());

  await page.locator("#made-up").click();
  await page.waitForFunction(() => document.querySelector("#read-progress").value >= 8);
  await screenshots(page, "2-reading");
  await waitRead(page);
  await waitMemory(page);
  console.log([await page.locator("#counts").textContent(), ...(await costs(page))].join("\n  "));

  await ask(page, questions[2].question);
  await page.waitForTimeout(2000); // the closest lines arrive after the results
  await screenshots(page, "3-results");
  for (const [width, height] of [[1280, 800], [390, 844]]) {
    for (const colorScheme of ["light", "dark"]) {
      await page.setViewportSize({ width, height });
      await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
      await page.locator(".result").first().press("Enter");
      await page.locator("#passage[open]").waitFor();
      await page.screenshot({ path: path.join(shots, `4-passage-${width}-${colorScheme}.png`) });
      await page.keyboard.press("Escape");
      await page.locator("#passage").waitFor({ state: "hidden" });
      assert.ok(await page.evaluate(() => document.activeElement.classList.contains("result")), "focus returns to the result");
    }
  }
  await page.setViewportSize({ width: 1280, height: 800 });

  // Ranks, with every result listed.
  await page.goto(`${base}/?all`);
  await page.locator("#made-up").click(); // the kept model loads without a download
  await waitReady(page);
  await waitRead(page);
  console.log("\n| question | note | Words | Meaning | Both |\n|---|---|---|---|---|");
  for (const { question, note } of questions) {
    const ranks = [];
    for (const mode of ["Words", "Meaning", "Both"]) {
      await ask(page, question, mode);
      const paths = await page.locator(".result").evaluateAll((all) => all.map((r) => r.dataset.path));
      const rank = paths.indexOf(`made-up notes/${note}`) + 1;
      ranks.push(rank || "not found");
    }
    console.log(`| ${question} | ${note} | ${ranks.join(" | ")} |`);
  }

  // A page may not call anywhere else, even if it tried.
  assert.equal(await page.evaluate(() => fetch("https://example.com/").then(() => "sent", () => "blocked")), "blocked");

  // Pause holds, Resume carries on, Stop keeps what was read; deleting the model mid-read is quiet.
  const read = () => page.locator("#read-progress").evaluate((p) => p.value);
  const startReading = async () => {
    await page.reload();
    await page.locator("#made-up").click();
    await page.waitForFunction(() => document.querySelector("#read-progress").value >= 3);
  };
  await startReading();
  await page.locator("#pause").click();
  await page.waitForTimeout(1500);
  const held = await read();
  await page.waitForTimeout(1500);
  assert.equal(await read(), held, "nothing is read while paused");
  assert.ok(held < 60, "paused before the end");
  await page.locator("#pause").click();
  await page.waitForFunction((was) => document.querySelector("#read-progress").value > was, held);
  await page.locator("#stop").click();
  await page.locator("#reading-heading", { hasText: "Stopped" }).waitFor();
  assert.match(await page.locator("#cost").textContent(), /Left out/);
  console.log(`pause held at ${held} of 60; stopped at ${await read()} of 60`);
  await startReading();
  await page.locator("#delete").click();
  await page.locator("#model-status", { hasText: "deleted" }).waitFor();
  assert.equal(await page.locator("#read-status").textContent(), "");
  const without = await read();
  await page.locator("#get").click(); // download (here: copy) again, and the reading carries on by itself
  await waitRead(page);
  console.log(`model deleted at ${without} of 60, fetched again, reading finished`);

  // A damaged copy in storage is refused, and the "kept" button does not download it again.
  await page.evaluate(async () => (await caches.open("meaning-search-model")).put("/local-models/bekko/tokenizer.json", new Response("junk")));
  await page.reload();
  await page.locator("#get", { hasText: "Use the model kept here" }).click();
  await page.locator("#model-status", { hasText: "not the expected file" }).waitFor({ timeout: MINUTE });
  console.log(`\ndamaged copy: ${await page.locator("#model-status").textContent()}`);
  await page.locator("#delete").waitFor({ state: "hidden" });
  await page.locator("#get").click();
  await waitReady(page);
  await page.locator("#delete").click();
  await page.locator("#model-status", { hasText: "deleted" }).waitFor();
  assert.equal(await page.evaluate(async () => (await (await caches.open("meaning-search-model")).keys()).length), 0);

  const outside = requests.filter((url) => !url.startsWith(`${base}/`) && !url.startsWith("data:") && url !== "https://example.com/");
  console.log(`requests seen: ${requests.length}; to anywhere but 127.0.0.1: ${outside.length}; reached the network detector: ${escaped.length}`);
  if (fullBrowser) console.log(`  the detector also sees the browser's own services: ${[...new Set(escaped)].join(", ") || "none"}`);
  assert.deepEqual(outside, []);
  if (!fullBrowser) assert.deepEqual(escaped, []);
  // The clear-and-ask-again path shows the results again.
  await page.reload();
  await page.locator("#made-up").click();
  await ask(page, "boats", "Words");
  await page.locator("#q").fill("");
  await page.locator(".result").first().waitFor({ state: "detached" });
  await ask(page, "boats");
  assert.ok((await page.locator(".result").count()) > 0, "the same question shows its results again");
  assert.deepEqual(problems.filter((p) => !p.includes("example.com") && !p.includes("not the expected file")), []);
  await context.close();
  server.close();
}

async function realFolder(browser) {
  const server = createServer({ models });
  const base = await listen(server);
  const { context, page, requests, problems } = await open(browser, base);
  await page.locator("#get").click();
  await waitReady(page);
  const started = Date.now();
  await page.locator("#folder").setInputFiles(folder);
  await page.locator("#counts", { hasText: "passage" }).waitFor({ timeout: 2 * MINUTE });
  console.log(`${await page.locator("#counts").textContent()} (opened and listed in ${((Date.now() - started) / 1000).toFixed(1)} s)`);
  await page.locator("#timing", { hasText: "about" }).waitFor({ timeout: 3 * MINUTE });
  console.log(`first estimate: ${await page.locator("#timing").textContent()}`);
  console.log(`a question asked while reading answered in ${await ask(page, "how long should the dough rest")} ms`);
  await page.waitForTimeout(MINUTE);
  console.log(`a minute later: ${await page.locator("#timing").textContent()}`);
  await waitRead(page, 90);
  await waitMemory(page);
  console.log((await costs(page)).join("\n"));
  for (const question of ["where do we keep the release notes", "a problem with the delivery"]) console.log(`after reading, a question answered in ${await ask(page, question)} ms`);
  const outside = requests.filter((url) => !url.startsWith(`${base}/`) && !url.startsWith("data:"));
  console.log(`requests to anywhere but 127.0.0.1: ${outside.length}; reached the network detector (the browser's own services): ${[...new Set(escaped)].join(", ") || "none"}; page errors: ${problems.length}`);
  await context.close();
  server.close();
}

async function realDownload(browser) {
  const server = createServer();
  const base = await listen(server);
  const { context, page, requests, problems } = await open(browser, base);
  assert.deepEqual(requests.filter((url) => !url.startsWith(`${base}/`) && !url.startsWith("data:")), [], "nothing before the button");
  console.log(`button: ${await page.locator("#get").textContent()}`);
  const started = Date.now();
  await page.locator("#get").click();
  await page.locator("#model-status", { hasText: /Ready\.|did not work/ }).waitFor({ timeout: 20 * MINUTE });
  console.log(`${await page.locator("#model-status").textContent()} (${((Date.now() - started) / 1000).toFixed(0)} s)`);
  assert.match(await page.locator("#model-status").textContent(), /^Ready/);
  const hosts = [...new Set(requests.filter((url) => url.startsWith("http")).map((url) => new URL(url).host))];
  console.log(`hosts contacted: ${hosts.join(", ")}`);
  for (const host of hosts) assert.match(host, /^(127\.0\.0\.1:\d+|huggingface\.co|([\w-]+\.)+hf\.co|([\w-]+\.)+huggingface\.co)$/);
  requests.length = 0;
  await page.reload();
  await page.locator("#get", { hasText: "Use the model kept here" }).click();
  await waitReady(page);
  assert.deepEqual(requests.filter((url) => !url.startsWith(`${base}/`) && !url.startsWith("data:")), [], "the kept model needs no network");
  console.log("reloaded: the kept model started with no request outside 127.0.0.1");
  await page.locator("#delete").click();
  await page.locator("#model-status", { hasText: "deleted" }).waitFor();
  console.log(`page errors: ${problems.length ? problems.join(" | ") : 0}`);
  await context.close();
  server.close();
}

const download = process.argv.includes("--real-download");
assert.ok(download || models, "give --models <folder>, or --real-download");
const sinkUrl = await listen(sink);
// The headless shell has no services of its own, so everything the detector sees is the page's doing. The full
// browser (needed to report memory) also calls Google by itself, about form fields among other things; that is
// outside any page's control, so there the detector's hits are printed and only the page's requests asserted.
const fullBrowser = Boolean(folder) || process.argv.includes("--full-browser");
const args = download ? [] : [`--proxy-server=${sinkUrl}`];
const browser = await chromium.launch({ channel: fullBrowser ? "chromium" : undefined, args });
try {
  if (download) await realDownload(browser);
  else if (folder) await realFolder(browser);
  else await madeUp(browser);
} finally {
  await browser.close();
  sink.close();
}
