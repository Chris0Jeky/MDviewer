// Standalone diagnostic; not part of the product, CI, or normal Playwright test selection.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "@playwright/test";
import { createServer } from "vite";

const cacheDir = await mkdtemp(join(tmpdir(), "mdv-handoff-vite-"));
let server, browser;
const report = { chromium: "", cases: [] };
try {
  server = await createServer({ cacheDir, server: { host: "127.0.0.1", port: 0, hmr: false }, logLevel: "error" });
  await server.listen();
  const origin = server.resolvedUrls.local[0];
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN || undefined });
  report.chromium = browser.version();
  for (const mode of ["baseline", "retained-sibling"]) {
    for (const scenario of ["edit-export", "switch", "error"]) {
      const page = await browser.newPage({ viewport: { width: 1100, height: 780 }, serviceWorkers: "block" });
      page.setDefaultTimeout(30000);
      await page.route("**/*", r => r.request().url().startsWith(origin) || !/^https?:/.test(r.request().url()) ? r.continue() : r.abort());
      try {
        await page.goto(origin);
        await page.locator("#file-input").setInputFiles([
          { name: "A.md", mimeType: "text/markdown", buffer: Buffer.from("# Original\n\nFirst[^one]. Again[^one].\n\n[^one]: Original note.") },
          { name: "B.md", mimeType: "text/markdown", buffer: Buffer.from("# Switched\n\nDocument B only.") }
        ]);
        const ready = title => page.waitForFunction(t => document.querySelector("#paged-output .doc h1")?.textContent === t && !document.querySelector(".is-paginating"), title);
        await ready("Original");
        const before = await page.evaluate(mode => {
          const host = document.querySelector("#paged-output");
          const sheet = host.querySelector(".pagedjs_page");
          const styles = [...document.querySelectorAll("style[data-pagedjs-inserted-styles]")];
          const geometry = () => ({ pages: host.querySelectorAll(".pagedjs_page").length, zoom: getComputedStyle(document.querySelector("#canvas")).getPropertyValue("--preview-zoom").trim(), width: Math.round(sheet.getBoundingClientRect().width) });
          const refs = [...host.querySelectorAll("sup.footnote-ref a")].map(a => a.getAttribute("href").slice(1));
          const noteTargets = (ids = refs) => ids.map(id => [...document.querySelectorAll("[id]")].filter(e => e.id === id && e.hasAttribute("data-footnote-marker")).length);
          const initial = { ...geometry(), styles: styles.length, noteTargets: noteTargets() };
          let sibling;
          if (mode === "retained-sibling") {
            // Deliberate negative control: a separate connected host, not a product implementation.
            // Kept off-screen and inert. CSS/fragment IDs still belong to the same document.
            sibling = document.createElement("div");
            sibling.inert = true;
            sibling.style.cssText = "position:fixed;left:-300vw;top:0;pointer-events:none";
            sibling.append(host.firstElementChild.cloneNode(true));
            document.body.append(sibling);
          }
          initial.targetsAfterClone = noteTargets();
          initial.siblingWidthAfterClone = Math.round(sibling?.querySelector(".pagedjs_page")?.getBoundingClientRect().width ?? 0);
          const observedHeadings = new Set();
          const record = () => { const h = host.querySelector("h1")?.textContent; if (h) observedHeadings.add(h); };
          new MutationObserver(record).observe(host, {subtree:true,childList:true,characterData:true});
          const gate = { armed: true, held: false, release: null, printed: [],
            read: () => ({ ...geometry(), originalNodeConnected: sheet.isConnected,
              originalStylesConnected: styles.filter(s => s.isConnected).length, originalNoteTargets: noteTargets(),
              liveNoteTargets: noteTargets([...host.querySelectorAll("sup.footnote-ref a")].map(a => a.getAttribute("href").slice(1))), observedHeadings: [...observedHeadings],
              siblingPages: sibling?.querySelectorAll(".pagedjs_page").length ?? 0,
              siblingWidth: Math.round(sibling?.querySelector(".pagedjs_page")?.getBoundingClientRect().width ?? 0),
              siblingHeading: sibling?.querySelector("h1")?.textContent ?? null,
              liveHeading: host.querySelector("h1")?.textContent ?? null
            }) };
          window.__handoff = gate;
          window.print = () => gate.printed.push(host.querySelector("h1")?.textContent ?? null);
          // Hold exactly the next Paged.js CSS Blob read, AFTER old pages and styles are removed.
          const css = new Set(), requests = new WeakMap();
          const create = URL.createObjectURL, revoke = URL.revokeObjectURL;
          URL.createObjectURL = function(blob) { const url = create.call(this, blob); if (blob.type === "text/css") css.add(url); return url; };
          URL.revokeObjectURL = function(url) { css.delete(url); return revoke.call(this, url); };
          const open = XMLHttpRequest.prototype.open, send = XMLHttpRequest.prototype.send;
          XMLHttpRequest.prototype.open = function(...args) { requests.set(this, String(args[1])); return open.apply(this, args); };
          XMLHttpRequest.prototype.send = function(...args) {
            if (!gate.armed || !css.has(requests.get(this))) return send.apply(this, args);
            gate.armed = false; gate.held = true;
            gate.release = (fail) => {
              gate.held = false;
              if (fail) { this.dispatchEvent(new ProgressEvent("error")); } else send.apply(this, args);
            };
          };
          return initial;
        }, mode);
        assert.equal(before.pages, 1); assert.ok(before.styles > 0); assert.deepEqual(before.noteTargets, [1,1]); assert.ok(+before.zoom > 0 && +before.zoom < 1);
        assert.deepEqual(before.targetsAfterClone, mode === "baseline" ? [1,1] : [2,2]);
        const input = page.locator("#editor-input");
        const middle = "# Intermediate\n\nA middle revision.";
        const final = "# Committed\n\nFirst[^one]. Again[^one].\n\n[^one]: Final note.";
        await input.fill(middle);
        await page.waitForFunction(() => window.__handoff.held);
        const held = await page.evaluate(() => window.__handoff.read());
        assert.equal(held.pages, 0); assert.equal(held.originalStylesConnected, 0);
        const picker = page.getByRole("combobox", {name:"Active document",exact:true});
        if (scenario === "edit-export") await input.fill(final);
        if (scenario === "switch") await picker.selectOption({label:"B.md"});
        const pending = await page.evaluate(() => window.__handoff.read());
        if (scenario === "edit-export") await page.locator(".export-primary").first().click();
        await page.evaluate(fail => window.__handoff.release(fail), scenario === "error");
        if (scenario === "error") {
          await page.waitForFunction(() => document.querySelector("#error-card")?.textContent?.includes("Render failed:"));
        } else await ready(scenario === "switch" ? "Switched" : "Committed");
        if (scenario === "edit-export") await page.waitForFunction(() => window.__handoff.printed.length !== 0);
        if (scenario === "error") {
          // Export retries the selected input under its lease. If layout fails again, old pages must not print.
          await page.evaluate(() => { window.__handoff.armed = true; });
          await page.locator(".export-primary").first().click();
          await page.waitForFunction(() => window.__handoff.held);
          await page.evaluate(() => window.__handoff.release(true));
          await page.waitForFunction(() => document.querySelector("#error-card")?.textContent?.includes("Print export failed:"));
        }
        const after = await page.evaluate(() => ({...window.__handoff.read(), printed: window.__handoff.printed}));
        if (scenario === "edit-export") { assert.deepEqual(after.printed, ["Committed"]); assert.deepEqual(after.liveNoteTargets, [1,1]); }
        if (scenario === "switch") assert.equal(after.liveHeading, "Switched");
        if (scenario === "error") { assert.equal(after.pages, 0); assert.deepEqual(after.printed, []); }
        if (scenario === "edit-export") {
          // Headless Chromium's real print compositor, separately from the app's print callback.
          const pdf = await page.pdf({printBackground:true, preferCSSPageSize:true});
          after.pdfPages = (pdf.toString("latin1").match(/\/Type\s*\/Page\b/g) ?? []).length;
          if (mode === "baseline") assert.equal(after.pdfPages, after.pages);
        }
        report.cases.push({ mode, scenario, before, held, pending, after });
      } finally { await page.close(); }
    }
  }
  // Natural redraw, no XHR gate or cloned content. Counts animation-frame observations,
  // not compositor presentations; durations are local diagnostics, not a benchmark gate.
  const framePage = await browser.newPage({viewport:{width:1100, height:780},serviceWorkers:"block"});
  try {
    await framePage.route("**/*", r => r.request().url().startsWith(origin) || !/^https?:/.test(r.request().url()) ? r.continue() : r.abort());
    await framePage.goto(origin);
    const body = Array.from({length:24}, (_,n) => "## Section "+n+"\n\n"+("Synthetic pagination sample. ".repeat(30))+"\n\n").join("");
    await framePage.locator("#file-input").setInputFiles({ name:"samples.md",mimeType:"text/markdown",buffer:Buffer.from("# Warmup\n\n"+body) });
    await framePage.waitForFunction(() => document.querySelector("#paged-output h1")?.textContent === "Warmup" && !document.querySelector(".is-paginating"));
    report.naturalSamples = [];
    for (let n=1; n<=3; n++) {
      const title = "Revision "+n;
      await framePage.evaluate(() => {
        const host = document.querySelector("#paged-output");
        const samples = [];
        let raf;
        const sample = () => {
          const hidden = getComputedStyle(host).visibility === "hidden" || !host.querySelector(".pagedjs_page");
          samples.push({t:performance.now(), hidden});
          raf=requestAnimationFrame(sample);
        };
        sample();
        window.__stopSamples = () => {
          cancelAnimationFrame(raf);
          const hiddenSamples = samples.filter(s => s.hidden);
          return {frameObservations:samples.length, withoutVisibleSheets:hiddenSamples.length,
            observedSpanMs:hiddenSamples.length > 1 ? Math.round(hiddenSamples.at(-1).t-hiddenSamples[0].t) : 0,
            pages:host.querySelectorAll(".pagedjs_page").length};
        };
      });
      await framePage.locator("#editor-input").fill("# "+title+"\n\n"+body);
      await framePage.waitForFunction(t => document.querySelector("#paged-output h1")?.textContent===t && !document.querySelector(".is-paginating"), title);
      report.naturalSamples.push(await framePage.evaluate(() => window.__stopSamples()));
    }
  } finally { await framePage.close(); }
  console.log(JSON.stringify(report, null, 2));
} finally {
  await browser?.close(); await server?.close(); await rm(cacheDir, {recursive:true,force:true});
}
