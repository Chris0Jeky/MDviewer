// Run on two local production bundles, not user documents or public deployments.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { chromium } from "@playwright/test";
import { createStaticServer } from "../serve.mjs";

const [beforeDir, afterDir] = process.argv.slice(2);
if (!beforeDir || !afterDir) throw new Error("Usage: node scripts/bench/editor-find-navigation.mjs BEFORE_DIST AFTER_DIST");
const servers = [];
let browser;
try {
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  const pages = [];
  for (const dir of [beforeDir, afterDir]) {
    const server = createStaticServer({ root: resolve(dir) });
    servers.push(server);
    await new Promise((ok, fail) => { server.once("error", fail); server.listen(0, "127.0.0.1", ok); });
    const page = await browser.newPage({ serviceWorkers: "block", viewport: { width: 1200, height: 800 } });
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    pages.push(page);
  }

  const report = [];
  for (const count of [10, 10_000]) {
    const text = "<!-- " + "x ".repeat(count) + "-->";
    const last = 5 + (count - 1) * 2;
    for (const page of pages) {
      const find = page.getByRole("button", {name: "Close find", exact: true});
      if (await find.isVisible()) await find.click();
      await page.locator("#file-input").setInputFiles({ name: `find-${count}.md`, mimeType: "text/markdown", buffer: Buffer.from(text) });
      const input = page.locator("#editor-input");
      await input.waitFor();
      await page.waitForFunction(t => document.querySelector("#editor-input")?.value === t, text);
      await input.focus();
      await input.press("Control+f");
      await page.getByRole("searchbox", {name:"Find in Markdown"}).fill("x");
      await page.waitForFunction(n => document.querySelector(".editor-search-status")?.textContent === `1 of ${n} matches`, count);
    }

    const sample = async (page, mode) => page.evaluate(({last, count, mode}) => {
      const input = document.querySelector("#editor-input");
      const status = document.querySelector(".editor-search-status");
      const buttons = ["Previous match", "Next match"].map(label => document.querySelector(`button[aria-label="${label}"]`));
      const pointer = new Event("pointerup");
      const position = mode === "off-match-refresh" ? last + 1 : last;
      input.setSelectionRange(position, last + 1);
      input.dispatchEvent(pointer);
      const n = mode === "navigation" ? 30 : 100;
      const start = performance.now();
      for (let i = 0; i < n; i++) {
        if (mode === "navigation") buttons[i % 2].click();
        else input.dispatchEvent(pointer);
      }
      return { msPerAction: (performance.now()-start)/n, status: status.textContent,
        start: input.selectionStart, end: input.selectionEnd, count };
    }, {last, count, mode});
    for (const mode of ["off-match-refresh", "last-match-refresh", "navigation"]) {
      const pairs = [];
      for (let round = -1; round < 7; round++) {
        const result = [];
        for (const i of (round%2 === 0 ? [0,1] : [1,0])) result[i] = await sample(pages[i], mode);
        for (const r of result) {
          assert.equal(r.status, mode === "off-match-refresh" ? `${count} matches` : `${count} of ${count} matches`);
          assert.equal(r.start, mode === "off-match-refresh" ? last+1 : last);
          assert.equal(r.end, last+1);
        }
        if (round >= 0) pairs.push(result.map(r=>r.msPerAction));
      }
      const median = i => pairs.map(pair=>pair[i]).sort((a,b)=>a-b)[3];
      report.push({ count, mode, beforeMsPerAction: median(0), afterMsPerAction: median(1), pairs });
    }
  }
  console.log(JSON.stringify({ browser: browser.version(), report }, null, 2));
} finally {
  await browser?.close();
  for (const s of servers) { s.closeAllConnections(); await new Promise(resolve => s.close(resolve)); }
}
