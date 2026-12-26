import assert from "node:assert/strict";
import { once } from "node:events";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createStaticServer } from "./serve.mjs";

// Run after npm run build. Vite preview and mocked responses cannot validate
// the headers emitted by the local production server used by npm start.
test("serves the built PDFium engine as stream-compilable WebAssembly", async (t) => {
  const root = fileURLToPath(new URL("../dist/", import.meta.url));
  const assets = join(root, "assets");
  const wasm = (await readdir(assets)).filter((file) => /^pdfium-.+\.wasm$/.test(file));
  assert.ok(wasm.length > 0, "Expected a built PDFium .wasm in dist/assets");

  const server = createStaticServer({ root });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve, reject) => {
    server.close((err) => err ? reject(err) : resolve());
    server.closeAllConnections(); // Do not spend CI time waiting for the test client's keep-alive.
  }));
  for (const file of wasm) {
    const url = `http://127.0.0.1:${server.address().port}/assets/${encodeURIComponent(file)}`;
    const head = await fetch(url, { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get("content-length"), String((await stat(join(assets, file))).size));
    assert.equal(head.headers.get("content-type"), "application/wasm");
    assert.equal((await head.arrayBuffer()).byteLength, 0);

    const response = await fetch(url);
    assert.equal(response.status, 200);
    // This also catches a corrupt or wrong asset with the right MIME type.
    await WebAssembly.compileStreaming(response);
  }
});
