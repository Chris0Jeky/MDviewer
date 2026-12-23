import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { duration, speedometer } from "../lib/estimate.js";
import { pool, truncate } from "../lib/embed.js";
import { documentTitle, modelText, prepare, splitPassages, wanted } from "../lib/passages.js";
import { fuse, searchMeaning, searchWords, wordIndex, wordLine, words } from "../lib/search.js";
import { checkFile, readExactly, sha256 } from "../lib/verify.js";

const file = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("passages are cut at headings; a heading is never left on its own", () => {
  assert.deepEqual(splitPassages("# One\n\n## Two\n\ntext\n\n## Three\nmore"), ["# One\n\n## Two\n\ntext", "## Three\nmore"]);
});

test("long text is cut near the limit and nothing is lost", () => {
  const paragraphs = Array.from({ length: 12 }, (_, i) => `Paragraph ${i} ${"word ".repeat(60)}`.trim());
  const cuts = splitPassages(paragraphs.join("\n\n"), 1000);
  assert.ok(cuts.length > 1 && cuts.every((c) => c.length <= 1000));
  assert.equal(cuts.join(" ").split(/\s+/).join(" "), paragraphs.join(" ").split(/\s+/).join(" "));
});

test("one very long line is cut at spaces", () => {
  const cuts = splitPassages("word ".repeat(1000), 300);
  assert.ok(cuts.every((c) => c.length <= 300 && /^(word ?)+$/.test(c)));
});

test("a code fence stays whole, and a # inside it is not a heading", () => {
  const fence = `\`\`\`sh\n# not a heading\n${"echo hello\n".repeat(20)}\`\`\``;
  const cuts = splitPassages(`${"intro ".repeat(40)}\n\n${fence}\n\nafter`, 300);
  assert.ok(cuts.some((cut) => cut.startsWith(fence)), "the fence is whole, in one passage");
});

test("a fence longer than a passage is cut at line ends", () => {
  const cuts = splitPassages(`~~~\n${"a line of code\n".repeat(100)}~~~`, 200);
  assert.ok(cuts.length > 1);
  for (const cut of cuts) assert.ok(cut.length <= 200 && cut.split("\n").every((l) => ["~~~", "a line of code"].includes(l)));
});

test("titles, what is skipped, and what the model is given", () => {
  assert.equal(documentTitle("```\n# no\n```\n## Sub\n# Real title #", "a/x.md"), "Real title");
  assert.equal(documentTitle("just text", "a/meeting-notes_2024.md"), "meeting notes 2024");
  assert.equal(modelText("a/boat_log.md", "Log", "body"), "boat log | Log\nbody");
  assert.ok(wanted("dist/a.MD", 10), "the picked folder itself may be called anything");
  for (const path of ["n/node_modules/a.md", "n/.git/a.md", "n/x/build/a.md", "n/a.txt"]) assert.ok(!wanted(path, 10), path);
  assert.ok(!wanted("n/a.markdown", 3 * 1024 * 1024));
});

test("reading order: newest first, and every file's first passage before any later one", () => {
  const long = `# A\n\n${"x ".repeat(100)}\n\n## B\n\ny`;
  const { documents, passages } = prepare([{ path: "n/old.md", text: long, modified: 1 }, { path: "n/new.md", text: long, modified: 2 }, { path: "n/empty.md", text: " \n", modified: 3 }]);
  assert.deepEqual(documents.map((d) => d.path), ["n/new.md", "n/old.md"]);
  assert.deepEqual(passages.map((p) => p.doc), [0, 1, 0, 1]);
});

const sample = () => prepare([
  { path: "n/boat.md", text: "# Winter\n\nDrain the engine.", modified: 3 },
  { path: "n/engine.md", text: "# Engine\n\nOil and filters.", modified: 2 },
  { path: "n/bread.md", text: "# Bread\n\nFlour, water, the engine of a bakery is its oven.", modified: 1 },
]);

test("BM25: file name and title count more, common words are dropped, accents do not matter", () => {
  const { documents, passages } = sample();
  const index = wordIndex(documents, passages);
  assert.equal(searchWords(index, "the engine")[0].doc, 1);
  assert.equal(searchWords(index, "engine").length, 3);
  assert.deepEqual(searchWords(index, "what is the"), []);
  assert.deepEqual(words("Perché è così?"), words("perche e cosi"));
  assert.equal(wordLine(index, ["Flour and water", "the oven"], "which oven"), 1);
  assert.equal(wordLine(index, ["Flour and water"], "which oven"), -1);
});

test("meaning: the best passage of each document, unread passages left out", () => {
  const passages = [{ doc: 0 }, { doc: 1 }, { doc: 0 }, { doc: 2 }];
  const hits = searchMeaning(passages, [[0.1, 0], [0.5, 0], [0.9, 0]], [1, 0]);
  assert.deepEqual(hits.map((h) => [h.doc, h.passage]), [[0, 2], [1, 1]]);
});

test("fusion adds 1/(60+rank) and shows the better-ranked passage", () => {
  const words_ = [{ doc: 1, passage: 10 }, { doc: 2, passage: 20 }];
  const meaning = [{ doc: 2, passage: 21 }, { doc: 3, passage: 30 }, { doc: 1, passage: 11 }];
  const hits = fuse([words_, meaning]);
  assert.deepEqual(hits.map((h) => h.doc), [2, 1, 3]);
  assert.equal(hits[0].passage, 21);
  assert.equal(hits[0].score, 1 / 62 + 1 / 61);
});

test("a file with the wrong size or contents is refused", async () => {
  const good = new TextEncoder().encode("the model");
  const expected = { path: "model", size: good.length, sha256: await sha256(good) };
  assert.equal(await checkFile(good, expected), good);
  await assert.rejects(checkFile(good.slice(1), expected), /bytes instead of/);
  const corrupt = good.slice();
  corrupt[0] ^= 1;
  await assert.rejects(checkFile(corrupt, expected), /contents differ/);
  await assert.rejects(readExactly(new Response("the model and more"), expected), /longer than expected/);
  assert.equal((await readExactly(new Response("the"), expected)).length, 3);
});

test("no time estimate until there is a measurement, then from the measured speed", () => {
  const speed = speedometer();
  speed.add(1000, 60_000); // the warm-up passage is not counted
  assert.equal(speed.secondsLeft(5000), null);
  for (let i = 0; i < 3; i++) speed.add(1000, 1000);
  assert.equal(speed.secondsLeft(5000), null, "three passages are not enough");
  speed.add(1000, 1000);
  assert.equal(speed.secondsLeft(5000), 5);
  assert.equal(speed.secondsLeft(0), 0);
  assert.deepEqual([duration(4.4), duration(75), duration(3725)], ["4 s", "1 min 15 s", "1 h 2 min"]);
});

test("average pooling gives a unit vector, and a long text keeps its closing mark", () => {
  const vector = pool(Float32Array.from([3, 0, 0, 4]), [1, 2, 2], "mean");
  assert.deepEqual(Array.from(vector, (v) => v.toFixed(2)), ["0.60", "0.80"]);
  assert.deepEqual(Array.from(pool(Float32Array.from([2, 0, 0, 4]), [1, 2, 2], "cls")), [1, 0]);
  assert.deepEqual(truncate([2, 5, 6, 7, 1], 4), [2, 5, 6, 1]);
});

test("the made-up notes: about 60, and no question shares a word with the note it should find", () => {
  const parts = file("notes/notes.md").split(/^=== (.+)\r?\n/m).slice(1);
  const notes = new Map();
  for (let i = 0; i < parts.length; i += 2) notes.set(parts[i], parts[i + 1]);
  assert.equal(notes.size, 60);
  const questions = JSON.parse(file("notes/questions.json"));
  assert.equal(questions.length, 8);
  for (const { question, note } of questions) {
    const text = notes.get(note);
    assert.ok(text, note);
    const found = new Set(words(`${modelText(note, documentTitle(text, note), text)} ${note}`));
    assert.deepEqual(words(question).filter((w) => found.has(w)), [], question);
  }
});
