# Search by meaning: a throw-away prototype

A local web page that searches a folder of Markdown files by meaning, wholly on the device. It exists to
find out whether this is worth building into the Windows app. It is **not part of MDviewer**: nothing in the
app imports it, and no build or test of the app includes it. Delete the folder to remove it.

## What it showed

Not ready to build into the app. On the made-up notes below, meaning finds what words cannot. On a larger
private set of real notes and questions, tested apart from this page, this model put the right note first
about as often as word search did, and the two together gained only a little. It also needs a 164 MB download
and, on a busy PC, about 24 minutes to read 1,000 files, every time the page is opened. A larger model did
better on that set but takes longer to read a folder; it is not in this page.

## Start it

Node 24 or newer, in this folder:

```sh
npm ci
node serve.mjs
```

Open <http://127.0.0.1:5199/> in Chrome or Edge. Press the download button once (164,462,521 bytes), then
choose a folder or press **Try it with made-up notes**. `node serve.mjs --port 5200` picks another port; the
kept model belongs to one port's address.

If you already have the model files, `node serve.mjs --models <folder>` copies them from
`<folder>/bekko/model.onnx` and `<folder>/bekko/tokenizer.json` instead of downloading.

## What leaves the computer

- The one download, after the button that states its size: two files of
  [hotchpotch/bekko-embedding-v1-a8m](https://huggingface.co/hotchpotch/bekko-embedding-v1-a8m) (MIT), pinned
  to commit `c721113d59a1d91b447450324f51c4b3332c924a`, from huggingface.co and the hosts it redirects to.
  Each file's size and SHA-256 are checked before every use.
- Nothing else. The server listens on 127.0.0.1 only and sends a Content-Security-Policy that refuses every
  other destination. There is no account and no telemetry.
- Text from your notes, and what is worked out from it, stays in the page's memory and is gone when it closes.
  The only thing kept is the model, in the browser's Cache Storage; **Delete the model** removes it.
- A limit: the policy governs the page, not the browser. In testing, full Chromium called Google by itself
  (`content-autofill.googleapis.com`, its form-filling service, and in one run `www.google.com`). The headless shell,
  which has no such services, made no request at all while the page read and searched.

## How it works

- Files: `.md` and `.markdown`, newest first; `node_modules`, `.git`, `dist`, `build` and files over 2 MB are
  left out. Each is cut at headings and at about 1,800 characters, keeping code blocks whole where they fit.
  The first passage of every file is read before any later passage.
- Words: BM25 over the passages, file name and title counting three times, common English, Italian and
  Romanian words dropped. No stemming.
- Meaning: the model on the processor (onnxruntime-web, WASM, half the logical cores, at most 4), one passage
  at a time in a worker; the closest passage per document.
- Both (the default): reciprocal rank fusion of the two, k = 60.
- Another model: add an entry to `models.js` (files, sizes, hashes, pooling, prefixes) and point `MODEL` at it.

## Result on the made-up notes

60 invented notes (45 English, 10 Italian, 5 Romanian) and 8 questions that share no word with the note they
should find (a unit test holds them to that). The notes were written first and not changed after measuring.
One question was reworded before any measurement, because the test found "someone" in its note.
The number is the rank of the intended note among 60.

| question | intended note | Words | Meaning | Both |
|---|---|---|---|---|
| How do I protect my salad greens from being eaten? | garden/slugs | not found | 7 | 7 |
| Why did our website go down at the weekend? | software/outage-review | not found | 1 | 4 |
| A colleague seems exhausted and overworked | work/burnout-conversation | not found | 1 | 1 |
| What should you do when your dinghy tips over? | sailing-club/capsize-drill | not found | 1 | 1 |
| I've shut myself outside the house. Who can let me in? | household/spare-keys | not found | 1 | 2 |
| Why did the batch refuse to puff up? | bakery/flat-bread-problem | not found | 1 | 1 |
| How long should the meat sauce simmer? (Italian note) | household/ricetta-ragu | not found | 3 | 4 |
| What are we bringing to grandma? (Romanian note) | household/lista-bunica | not found | 1 | 1 |

Meaning: first for 6 of 8, in the first three for 7, in the first ten for all 8. Both: first for 4, first five
for 7. Words finds none, **by construction**: this set shows what meaning adds, not how often words would
have been enough. **Both was never better than Meaning here**: any note sharing a stray word with the question
is lifted above a note that only matches by meaning. The set is small, written by the same hand as the
questions, and each note is a single passage, so treat it as a demonstration and not as a benchmark.

## Measured

On a 20-thread Windows PC that was **busy with other work** (99 to 100% processor load), the model using 4
threads, in full Chromium. Read the speeds as a floor.

1,000 invented files (10 MB of Markdown):

| | |
|---|---|
| Passages | 8,236 |
| Opened and listed (words search works from here) | 2.0 s |
| Reading time | 24 min 25 s, 5.6 passages a second |
| First time estimate shown, 3 s in | about 21 min in total |
| Memory the page reports at the end | 533 MB |
| Private memory of the page's process mid-read, from Windows | 640 to 695 MB |
| A question while reading / after (includes the 200 ms typing pause) | 828 ms / 302 to 310 ms |
| Passages longer than the model takes | 3,786 (46%) |

The invented files are made of nonsense words, which split into many more pieces (2.9 characters each) than
real English (3.6 to 4.3 on this repository's own documents, where 1 of 103 passages is too long). So real
notes should be truncated far less and read faster, but that was not timed on a large real folder.

The 60 made-up notes: 1 to 5 s (11 to 47 passages a second between runs, short passages), 465 MB.

The download (164,462,521 bytes) took 7 s on this connection, from huggingface.co and us.aws.cdn.hf.co.

## Tests

```sh
node --test test/core.test.js
node test/browser.mjs --models <folder>                     # ranks, network check, screenshots in .shots/
node test/browser.mjs --models <folder> --folder <notes>    # what reading a folder costs
node test/browser.mjs --real-download                       # the download itself
```

The browser tests use `@playwright/test` from the repository root (`npm ci` there first). `--shots <folder>`
saves the screenshots elsewhere.

## Weak or unproven

- Nothing is saved, so every visit reads the whole folder again. A real build would need to keep the results
  on disk and re-read only changed files; that is the main work not tried here.
- A passage can be longer than the model is given (512 pieces of text): its end is then found by words only.
  The page reports how many.
- The preview line for a meaning match is picked by asking the model about each line by itself; it can pick
  a poor line, and only the first 24 lines of a passage are considered.
- Meaning search always lists something, even for a question no note answers. There is no "nothing found".
- The tokenizer is the JavaScript library, not the reference one. The model card's example scores come out
  within 0.004, which was the only cross-check.
- Tried in Chromium on one Windows PC. Not tried: Edge, Firefox, Safari, a real phone, a screen reader,
  the folder picker by hand, or a machine with less memory.
