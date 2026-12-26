// Compare two locally served production desktop bundles. No account, OS dialogs or real documents.
import { chromium } from "playwright";

const origins = process.argv.slice(2);
if (origins.length !== 2 || origins.some(s => {
  const u = new URL(s);
  return !["localhost", "127.0.0.1", "[::1]"].includes(u.hostname) || !["http:", "https:"].includes(u.protocol);
})) throw new Error("Usage: node scripts/qa/bench-reader-live-patch.mjs http://127.0.0.1:BASE http://127.0.0.1:CANDIDATE");

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE || undefined });
try {
  const runs = [];
  for (const size of [20, 1200]) {
    for (let pair = 0; pair < 5; pair++) {
      for (const i of (pair % 2 ? [1, 0] : [0, 1])) {
        const context = await browser.newContext();
        try {
          const page = await context.newPage();
          await page.route("**/*", route => {
            const u = new URL(route.request().url());
            return ["http:", "https:"].includes(u.protocol) && u.origin !== new URL(origins[i]).origin
              ? route.abort() : route.continue();
          });
          const paragraphs = Array.from({ length: size }, (_, j) => j % 3 ? "Repeated text." : "Block " + j + ".");
          const source = ["# Bench", "First paragraph.", ...paragraphs, "```ts\nconst kept = 1;\n```", "End of fixture."].join("\n\n") + "\n";
          await page.goto(new URL("/desktop.html", origins[i]).href);
          await page.waitForSelector('html[data-shell="ready"]');
          await page.locator("#reader-file-input").setInputFiles({ name: "bench.md", mimeType: "text/markdown", buffer: Buffer.from(source) });
          await page.waitForFunction(() => document.querySelector('#reader-document[aria-busy="false"] .reader-code button') &&
            document.querySelector("#reader-document > p:last-of-type")?.textContent === "End of fixture.");
          await page.keyboard.press("Control+e");
          await page.waitForSelector("#reader-edit #editor-input:focus");
          const metrics = await page.evaluate(() => new Promise((resolve, reject) => {
            const doc = document.querySelector("#reader-document");
            const edit = document.querySelector("#reader-edit #editor-input");
            const first = doc.querySelector("p");
            const retained = new Set([...doc.children].filter(el => el !== first));
            const button = doc.querySelector(".reader-code button");
            const timeout = setTimeout(() => { observer.disconnect(); reject(new Error("Redraw timed out")); }, 20000);
            const removed = new Set();
            let records = 0;
            const observer = new MutationObserver(batch => {
              records += batch.length;
              for (const record of batch) for (const node of record.removedNodes) if (retained.has(node)) removed.add(node);
              if (doc.querySelector("p")?.textContent !== "Revised paragraph.") return;
              observer.disconnect();
              clearTimeout(timeout);
              resolve({ retained: retained.size, detached: removed.size, records, focusKept: document.activeElement === button,
                inputToDomMs: Math.round((performance.now() - start) * 10) / 10 });
            });
            observer.observe(doc, { childList: true });
            const start = performance.now();
            edit.value = edit.value.replace("First paragraph.", "Revised paragraph.");
            edit.dispatchEvent(new Event("input", { bubbles: true }));
            button.focus();
          }));
          runs.push({ size, pair: pair + 1, build: i ? "candidate" : "base", ...metrics });
        } finally { await context.close(); }
      }
    }
  }
  console.log(JSON.stringify({ chromium: browser.version(), runs }, null, 2));
} finally { await browser.close(); }
