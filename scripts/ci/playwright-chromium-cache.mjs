// Only the identical Chromium-only Linux hosted jobs share this cache. Unknown image
// or custom executable directory? Skip the optimization; the pinned installer still runs.
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";

function key() {
  const image = process.env.ImageOS ?? "";
  if (process.platform !== "linux" || !/^(x64|arm64)$/.test(process.arch) ||
      !/^ubuntu[0-9]{2}$/.test(image) || process.env.PLAYWRIGHT_BROWSERS_PATH) return "";

  const require = createRequire(import.meta.url);
  // Resolve the actual installed driver, not a range in package.json.
  const packagePath = require.resolve("playwright-core/package.json");
  const { version } = JSON.parse(readFileSync(packagePath, "utf8"));
  if (typeof version !== "string" || !/^[0-9]+\.[0-9]+\.[0-9]+$/.test(version)) return "";
  // The manifest pins Chromium, its headless-shell binary and FFmpeg revisions.
  const digest = createHash("sha256").update(readFileSync(join(dirname(packagePath), "browsers.json"))).digest("hex");
  return `mdviewer-chromium-v2-linux-${process.arch}-${image}-${version}-${digest}`;
}

console.log(`key=${key()}`);
