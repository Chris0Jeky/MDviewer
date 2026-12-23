// A model file is used only when its size and SHA-256 are the pinned ones.

export async function sha256(bytes) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function checkFile(bytes, file) {
  const wrong = (why) => new Error(`${file.label ?? file.path} is not the expected file (${why}), so it was not used.`);
  if (bytes.byteLength !== file.size) throw wrong(`${bytes.byteLength} bytes instead of ${file.size}`);
  if ((await sha256(bytes)) !== file.sha256) throw wrong("its contents differ");
  return bytes;
}

/** Read a response into memory, reporting bytes as they arrive and refusing anything longer than expected. */
export async function readExactly(response, file, onBytes) {
  const out = new Uint8Array(file.size);
  let at = 0;
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (at + value.length > file.size) {
      await reader.cancel();
      throw new Error(`${file.label ?? file.path} is longer than expected, so it was not used.`);
    }
    out.set(value, at);
    at += value.length;
    onBytes?.(value.length);
  }
  return out.subarray(0, at);
}
