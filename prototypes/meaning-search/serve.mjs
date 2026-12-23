// A small local server: 127.0.0.1 only, a fixed list of files, no dependencies.
//   node serve.mjs [--port 5199] [--models <folder with a copy of the model files>]
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MODELS } from "./models.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const ortDist = "node_modules/onnxruntime-web/dist";

const PAGES = {
  "/": "index.html",
  "/index.html": "index.html",
  "/app.css": "app.css",
  "/app.js": "app.js",
  "/worker.js": "worker.js",
  "/models.js": "models.js",
  "/lib/passages.js": "lib/passages.js",
  "/lib/search.js": "lib/search.js",
  "/lib/verify.js": "lib/verify.js",
  "/lib/estimate.js": "lib/estimate.js",
  "/lib/embed.js": "lib/embed.js",
  "/notes.md": "notes/notes.md",
  "/questions.json": "notes/questions.json",
  "/vendor/tokenizers.mjs": "node_modules/@huggingface/tokenizers/dist/tokenizers.min.mjs",
  "/vendor/ort/ort.wasm.min.mjs": `${ortDist}/ort.wasm.min.mjs`,
  "/vendor/ort/ort-wasm-simd-threaded.mjs": `${ortDist}/ort-wasm-simd-threaded.mjs`,
  "/vendor/ort/ort-wasm-simd-threaded.wasm": `${ortDist}/ort-wasm-simd-threaded.wasm`,
};

const TYPES = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".mjs": "text/javascript", ".json": "application/json", ".md": "text/markdown", ".wasm": "application/wasm" };

// The page may talk to this server and, for the one download, to Hugging Face and the hosts it redirects to.
export const CSP = [
  "default-src 'none'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self'",
  "img-src data:",
  "worker-src 'self'",
  "connect-src 'self' https://huggingface.co https://*.huggingface.co https://*.hf.co https://*.xethub.hf.co",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

const HEADERS = {
  "Content-Security-Policy": CSP,
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "Cache-Control": "no-store",
};

export function createServer({ models } = {}) {
  const files = new Map(Object.entries(PAGES).map(([url, file]) => [url, path.join(here, file)]));
  if (models) {
    for (const model of Object.values(MODELS)) {
      for (const file of Object.values(model.files)) files.set(`/local-models/${file.localPath}`, path.resolve(models, file.localPath));
    }
  }
  return http.createServer(async (request, response) => {
    const url = (request.url ?? "/").split("?")[0];
    const send = (status, type, body) => response.writeHead(status, { ...HEADERS, "Content-Type": `${type}; charset=utf-8` }).end(body);
    if (url === "/config.json") return send(200, "application/json", JSON.stringify({ local: Boolean(models) }));
    const file = files.get(url);
    const found = file && (await stat(file).catch(() => null));
    if (!found) return send(404, "text/plain", "Not found");
    const type = TYPES[path.extname(file)] ?? "application/octet-stream";
    response.writeHead(200, { ...HEADERS, "Content-Type": type, "Content-Length": found.size });
    createReadStream(file).on("error", () => response.destroy()).pipe(response);
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const option = (name) => {
    const at = process.argv.indexOf(name);
    return at > 0 ? process.argv[at + 1] : undefined;
  };
  const port = Number(option("--port") ?? 5199);
  const models = option("--models");
  createServer({ models }).listen(port, "127.0.0.1", () => {
    console.log(`Meaning search prototype: http://127.0.0.1:${port}/${models ? "  (using the model copy on this computer)" : ""}`);
  });
}
