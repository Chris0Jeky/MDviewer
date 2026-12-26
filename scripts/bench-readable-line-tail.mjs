// Opt-in, synthetic probe: build the actual public data reader, then run it once per fresh
// V8 process. Compare identical options across revisions; this is not a CI time threshold.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const [mode, entry, kind] = process.argv.slice(2);
if (mode === "--sample") {
  const { toReadable } = await import(pathToFileURL(entry).href);
  const source = "note\n".repeat(2_000_000);
  const fileName = kind === "code" ? "sample.py" : "sample.log";
  const start = performance.now();
  const view = toReadable(source, kind, { fileName });
  const elapsedMs = performance.now() - start;
  assert.equal(view.truncated, true);
  assert.deepEqual(view.problems, []);
  assert.match(view.markdown, /Showing 20,000 of 2,000,000 lines\./);
  assert.equal(view.markdown.match(/^note$/gm)?.length, 20_000);
  const digest = createHash("sha256").update(view.markdown).digest("hex");
  console.log(JSON.stringify({ kind, lines: 2_000_000, shown: 20_000, bytes: source.length,
    elapsedMs: +elapsedMs.toFixed(1), maxRssKiB: process.resourceUsage().maxRSS, digest }));
} else {
  const { build } = await import("vite");
  const dir = mkdtempSync(join(process.cwd(), ".mdv-line-tail-"));
  try {
    // Build below this package so its installed external dependencies resolve.
    await build({ configFile: false, publicDir: false, logLevel: "error", build: {
      ssr: "src/data/index.ts", outDir: dir, emptyOutDir: false,
      rolldownOptions: { output: { entryFileNames: "reader.mjs" } },
    } });
    const mb = process.env.MDV_LINE_HEAP_MB ?? "192";
    const samples = Number(process.env.MDV_LINE_SAMPLES ?? 3);
    assert.ok(Number.isSafeInteger(samples) && samples > 0 && samples <= 20);
    assert.ok(/^\d+$/.test(mb) && +mb >= 32 && +mb <= 1024);
    for (let n = 0; n < samples; n++) for (const k of ["text", "code"]) {
      const run = spawnSync(process.execPath, [`--max-old-space-size=${mb}`, fileURLToPath(import.meta.url),
        "--sample", join(dir, "reader.mjs"), k], { encoding: "utf8" });
      if (run.status !== 0) {
        console.error(k, run.error?.message ?? run.signal ?? run.status, run.stderr.slice(-1800));
        process.exitCode = 1;
      } else process.stdout.write(run.stdout);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
