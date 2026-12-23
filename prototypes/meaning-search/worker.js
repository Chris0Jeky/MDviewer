// Gets the model, checks it, and turns texts into vectors, away from the page so it never freezes.
import * as ort from "/vendor/ort/ort.wasm.min.mjs";
import { Tokenizer } from "/vendor/tokenizers.mjs";
import { CACHE_NAME, MODEL } from "./models.js";
import { embedder } from "./lib/embed.js";
import { checkFile, readExactly } from "./lib/verify.js";

let embed;

/** A file from this browser's storage, or (only when the reader asked) from the network. */
async function fetchFile(cache, url, file, mayDownload, onBytes) {
  const kept = await cache.match(url);
  if (kept) {
    try {
      return { bytes: await checkFile(new Uint8Array(await kept.arrayBuffer()), file), downloaded: 0, kept: true };
    } catch (error) {
      await cache.delete(url);
      if (!mayDownload) throw error;
    }
  }
  if (!mayDownload) throw new Error("The model is no longer kept here.");
  const response = await fetch(url, { credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store" });
  if (!response.ok) throw new Error(`The download failed (${response.status}).`);
  const bytes = await checkFile(await readExactly(response, file, onBytes), file);
  const stored = await cache.put(url, new Response(bytes)).then(() => true, () => false);
  return { bytes, downloaded: bytes.length, kept: stored };
}

async function load({ local, mayDownload }) {
  const cache = await caches.open(CACHE_NAME);
  const got = {};
  let done = 0;
  let downloaded = 0;
  let kept = true;
  for (const [name, file] of Object.entries(MODEL.files)) {
    const url = local ? `/local-models/${file.localPath}` : MODEL.base + file.path;
    const result = await fetchFile(cache, url, file, mayDownload, (bytes) => {
      done += bytes;
      postMessage({ progress: done });
    });
    got[name] = result.bytes;
    downloaded += result.downloaded;
    kept &&= result.kept;
  }
  postMessage({ stage: "starting" });
  const threads = Math.max(1, Math.min(4, Math.floor((navigator.hardwareConcurrency || 2) / 2)));
  ort.env.wasm.numThreads = self.crossOriginIsolated ? threads : 1;
  ort.env.wasm.wasmPaths = "/vendor/ort/";
  const session = await ort.InferenceSession.create(got.model, { executionProviders: ["wasm"] });
  const tokenizer = new Tokenizer(JSON.parse(new TextDecoder().decode(got.tokenizer)), {});
  embed = embedder({ ort, session, tokenizer, model: MODEL });
  return { downloaded, kept, threads: ort.env.wasm.numThreads };
}

async function answer({ type, ...message }) {
  if (type === "load") return load(message);
  const started = performance.now();
  const result = await embed(message.text, message.kind);
  return { ...result, ms: performance.now() - started };
}

let queue = Promise.resolve(); // one request at a time: the model cannot run two at once
onmessage = ({ data: { id, ...message } }) => {
  queue = queue.then(async () => {
    try {
      postMessage({ id, result: await answer(message) });
    } catch (error) {
      console.error(error);
      postMessage({ id, error: String(error?.message ?? error) });
    }
  });
};
