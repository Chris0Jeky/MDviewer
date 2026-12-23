// One text in, one unit vector out. Used by the worker.

/** Keep the closing mark when a text is longer than the model takes. */
export const truncate = (ids, max) => (ids.length > max ? [...ids.slice(0, max - 1), ids[ids.length - 1]] : ids);

export function pool(data, dims, how) {
  const size = dims[dims.length - 1];
  const out = new Float32Array(size);
  // Texts are given one at a time, so there is no padding and every position counts.
  const rows = how === "mean" ? dims[1] : 1;
  for (let row = 0; row < rows; row++) for (let i = 0; i < size; i++) out[i] += data[row * size + i];
  let length = 0;
  for (let i = 0; i < size; i++) length += out[i] * out[i];
  length = Math.sqrt(length) || 1;
  for (let i = 0; i < size; i++) out[i] /= length;
  return out;
}

export function embedder({ ort, session, tokenizer, model }) {
  return async (text, kind) => {
    const all = tokenizer.encode(model.prefix[kind] + text).ids;
    const ids = truncate(all, model.maxLength);
    const shape = [1, ids.length];
    const feeds = {
      input_ids: new ort.Tensor("int64", BigInt64Array.from(ids, (id) => BigInt(id)), shape),
      attention_mask: new ort.Tensor("int64", new BigInt64Array(ids.length).fill(1n), shape),
    };
    const output = (await session.run(feeds))[model.output];
    /** `cut`: the text was longer than the model takes, so its end was left out. */
    return { vector: pool(output.data, output.dims, model.pooling), cut: ids.length < all.length };
  };
}
