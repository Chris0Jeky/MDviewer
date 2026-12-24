# Search by meaning: plan (work in progress, nothing is built)

An extra beside word search (owner decision `mdviewer-meaning-after-trial-20261223`): off by default, a separate
download with its hash checked, offered only where a graphics card can do the work.

## Model

Two candidates, both run in Edge by WebGPU on one PC (RX 9070 XT). Which one is used waits for a comparison on the
public BEIR sets scifact and nfcorpus, which has not run.

| | Licence | Download | Speed |
|---|---|---|---|
| EmbeddingGemma 300M, q4 | Gemma terms: show the terms and the prohibited uses, ask for an explicit yes, keep the notice | 197 MB and tokenizer | 10,000 to 11,900 tokens a second |
| EmbeddingGemma 2, q4f16 | Apache-2.0 | 190 MB with tokenizer | 19,000 to 23,000 |

If EmbeddingGemma 2 is at least as good, it is used. It is pinned to `onnx-community/embeddinggemma-2-ONNX` at
`daa72c51243991dfcaf9f9137d2c573d8f7790c0`:

| File | Bytes | SHA-256 |
|---|---|---|
| `onnx/model_q4f16.onnx` | 495,298 | `53feeced79582d661e30adeaa9829cea90d92b1c78347e26fd123773580f71d0` |
| `onnx/model_q4f16.onnx_data` | 156,862,464 | `c39fbaa1fb4221f04beb82786a06b81999c514fd39e84fcd58ef79413c87fa56` |
| `tokenizer.json` | 32,170,510 | `4d777ef5bdc1aa36227abdfb77c3e49e7b9c892d16e1b6bda41c393504828be4` |

It needs empty float32 `[0,512]` tensors for `image_features`, `video_features` and `audio_features`. Output
`sentence_embedding`, 768 numbers, cut to 256 and scaled to 8 bits. Prompts: `task: search result | query: ` and
`title: <title or none> | text: `. Texts are cut at 512 tokens.

## Native side

- `src-tauri/src/meaning.rs` (engine, no Tauri): cut a document at headings and about 1,800 bytes with code blocks
  whole (port of `prototypes/meaning-search/lib/passages.js`), at most 200 pieces a document; the next documents without
  numbers, newest first; storing; the nearest documents; merging with word search by rank (k = 60, 100 of each).
- `meaning/meaning.db` in the app's data folder, a file apart from `index.db`: one row a document, keyed by the hash of
  its content, all its pieces in one blob. Open `index.db` with `search::open_reader` and `ATTACH` this file for each
  call, under one lock, so nothing holds the index open when it is deleted. The index schema does not change.
- A file is read only when it is inside a pinned folder and its hash is still the one in the index.
- Numbers of removed documents are deleted, and the file written anew, when idle and at most every ten minutes.
- `src-tauri/src/commands/meaning.rs`: status, download, stop, remove, model file (hash checked at every read), next
  job, store, search. The address, the revision and the hashes are constants; the webview passes none of them. It
  answers a job by its number and never names a document.
- Download: `ureq` with `native-tls` and the platform's certificates, Windows only; redirects followed by hand, only to
  `huggingface.co` and hosts below `hf.co`; exact size, then hash, then rename. No resume inside a file.
- **Turn off** and **Clear library** delete the numbers and the model with the index.

## Page side

- A lazy chunk, loaded only by the Documents panel and left out of the web build. `onnxruntime-web/jspi` 1.31.1 (17.9 MB,
  2.7 MB packed) and `@huggingface/tokenizers` 0.3.0.
- The model runs in a worker started from a `blob:` that imports the real script: a worker loaded from a file would get
  no Content-Security-Policy from Tauri, and a `blob:` worker inherits the page's. The policy gains `worker-src blob:`.
- Offered when WebGPU gives an adapter that is not a fallback, after a short speed test that a chip inside the
  processor should not pass. The limit is not measured.
- Reading starts when the panel is first shown in a run, small batches, with a rest as long as the work while the
  reader is typing or clicking. The worker ends after five idle minutes.
- Word results are drawn at once. For two words or more, the merged list replaces them unless the reader is in the list.

## Before a merge

The new network exception in `AGENTS.md`, `CLAUDE.md`, `README.md` and `DOCUMENT_INDEX.md`, the third-party notices, tests,
a run in Windows Sandbox with a graphics card, two reviews at the exact head. No release and no tag.
