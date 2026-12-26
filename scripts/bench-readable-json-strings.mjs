/** Compare two checkouts through their actual reader entry in Chromium, without starting the application or CI. */
import { realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { build } from "vite";

const candidate = fileURLToPath(new URL("../", import.meta.url));
if (process.argv.length !== 3) throw new Error("Usage: node scripts/bench-readable-json-strings.mjs BASELINE_CHECKOUT");
const roots = [resolve(process.argv[2]), candidate];
if (await realpath(roots[0]) === await realpath(roots[1])) throw new Error("Supply two distinct checkouts");
let browser;
try {
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE || undefined });
  const pages = [];
  for (const root of roots) {
    const result = await build({
      root, configFile: false, logLevel: "error", build: {
        write: false, minify: true,
        lib: { entry: join(root, "src/data/index.ts"), name: "mdvBench", formats: ["iife"] },
      },
    });
    const chunks = (Array.isArray(result) ? result : [result]).flatMap(r => r.output ?? []).filter(o => o.type === "chunk");
    if (chunks.length !== 1 || !chunks[0].isEntry) throw new Error("Expected one bundled reader entry");
    const page = await browser.newPage();
    await page.route("**/*", route => route.abort());
    await page.addScriptTag({ content: chunks[0].code });
    await page.evaluate(() => {
      const { toReadable } = window.mdvBench;
      const png = "iVBORw0KGgo" + "A".repeat(1_048_564) + "=";
      const notebook = JSON.stringify({ nbformat: 4, metadata: {}, cells: [{ cell_type: "code", source: ["1"], outputs: [
        { output_type: "display_data", data: { "image/png": png } },
      ] }] });
      const rows = (count, make) => Array.from({ length: count }, (_, i) => JSON.stringify(make(i))).join("\n");
      const fixtures = {
        notebook: [notebook, "notebook", {}, 3],
        budgeted: [rows(128, i => ({ i, text: "word".repeat(2048) })), "jsonl", { maxRecords: 2 }, 3],
        escaped: [rows(48, i => ({ i, text: '"\\\t'.repeat(512) })), "jsonl", { maxRecords: 2 }, 3],
        small: [rows(96, i => ({ n: i, state: "ok" })), "jsonl", { maxRecords: 4 }, 24],
      };
      window.runReader = (name, verify) => {
        const [text, kind, options, repetitions] = fixtures[name];
        const t = performance.now();
        let view;
        for (let i = 0; i < repetitions; i++) view = toReadable(text, kind, options);
        const elapsed = (performance.now() - t) / repetitions;
        if (!verify) return elapsed;
        if (view.problems.length || !view.map.size || view.truncated !== (name !== "notebook"))
          throw new Error(name + ": fixture did not exercise the intended valid reader path");
        if (name === "notebook" && !view.markdown.includes("data:image/png;base64," + png))
          throw new Error("Notebook did not retain its image output");
        return JSON.stringify([view.markdown, [...view.map], view.problems, view.truncated]);
      };
    });
    pages.push(page);
  }
  console.log("Chromium", browser.version(), "| milliseconds per toReadable call; seven pairs, alternating first arm");
  for (const name of ["notebook", "budgeted", "escaped", "small"]) {
    const run = (i, verify) => pages[i].evaluate(([n, v]) => window.runReader(n, v), [name, verify]);
    const outputs = await Promise.all([run(0, true), run(1, true)]);
    if (outputs[0] !== outputs[1]) throw new Error(name + ": Markdown, line map, problems or truncation changed");
    const sums = [[], []];
    for (let pair = -2; pair < 7; pair++) {
      for (const i of Math.abs(pair) % 2 ? [1, 0] : [0, 1]) {
        const ms = await run(i, false);
        if (pair >= 0) sums[i].push(ms);
      }
    }
    const fmt = values => values.map(x => x.toFixed(2)).join(", ");
    const med = values => [...values].sort((a, b) => a - b)[3].toFixed(2);
    console.log(name, "baseline:", fmt(sums[0]), "| candidate:", fmt(sums[1]), "| medians:", med(sums[0]), med(sums[1]), "| identical:", createHash("sha256").update(outputs[0]).digest("hex").slice(0, 16));
  }
} finally {
  await browser?.close();
}
