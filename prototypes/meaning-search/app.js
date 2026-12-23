// The page: getting the model, reading the notes, searching. Note text reaches the screen
// through textContent only, and stays in this page's memory.
import { duration, speedometer } from "./lib/estimate.js";
import { modelText, prepare, wanted } from "./lib/passages.js";
import { dot, fuse, readableLines, searchMeaning, searchWords, wordIndex, wordLine } from "./lib/search.js";
import { CACHE_NAME, downloadBytes, MODEL } from "./models.js";

const $ = (id) => document.getElementById(id);
const node = (tag, className, text) => {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
};
const count = (n, one) => `${n.toLocaleString("en")} ${one}${n === 1 ? "" : "s"}`;
const bytes = (n) => `${n.toLocaleString("en")} bytes (about ${Math.round(n / 1e6)} MB)`;

const TOP = 10; // how far down the meaning list still counts as "same meaning"
const SHOWN = new URLSearchParams(location.search).has("all") ? Infinity : TOP;
const SIZE = downloadBytes(MODEL);
const config = await (await fetch("/config.json")).json();

// ---- The worker that holds the model. ----
let worker = null;
let lastId = 0;
const waiting = new Map();

function startWorker() {
  worker = new Worker("/worker.js", { type: "module" });
  worker.onmessage = ({ data }) => {
    if (data.progress !== undefined) return showProgress(data.progress);
    if (data.stage) return void ($("model-status").textContent = "The files are the expected ones. Starting the model…");
    const request = waiting.get(data.id);
    waiting.delete(data.id);
    if (data.error) request?.reject(new Error(data.error));
    else request?.resolve(data.result);
  };
  // The worker itself failed (a file is missing, or it ran out of memory). Say so, and let the reader start again.
  worker.onerror = async (event) => {
    stopWorker();
    setModel((await isKept()) ? "kept" : "absent", `The model stopped. ${event.message || "Is everything installed (npm ci)?"}`);
  };
}

function stopWorker(why = "Stopped.") {
  worker?.terminate();
  worker = null;
  for (const request of waiting.values()) request.reject(new Error(why));
  waiting.clear();
}

function ask(message) {
  return new Promise((resolve, reject) => {
    waiting.set(++lastId, { resolve, reject });
    worker.postMessage({ id: lastId, ...message });
  });
}

// ---- The model: absent, kept, loading or ready. ----
let model = "absent";
let downloadedNow = 0;

async function isKept() {
  const cache = await caches.open(CACHE_NAME);
  const urls = Object.values(MODEL.files).map((file) => (config.local ? `/local-models/${file.localPath}` : MODEL.base + file.path));
  return (await Promise.all(urls.map((url) => cache.match(url)))).every(Boolean);
}

function setModel(state, message = "") {
  model = state;
  const get = $("get");
  get.hidden = state === "ready";
  get.disabled = state === "loading";
  get.textContent = state === "kept" ? "Use the model kept here"
    : config.local ? `Use the copy on this computer: ${bytes(SIZE)}, no download`
    : `Download ${bytes(SIZE)}`;
  $("delete").hidden = state === "absent";
  $("delete").textContent = state === "loading" ? "Cancel and delete" : "Delete the model";
  $("get-progress").hidden = state !== "loading";
  $("model-status").textContent = message;
  $("model-where").textContent = `Size: ${bytes(SIZE)}, ${config.local ? "copied from a folder on this computer" : "downloaded once from huggingface.co"} and kept in this browser's storage for this page (${location.host}) until you press “Delete the model” or the browser clears it.`;
  showReading();
}

function showProgress(done) {
  $("get-progress").max = SIZE;
  $("get-progress").value = done;
  $("model-status").textContent = `${config.local ? "Copying" : "Downloading"}: ${Math.round(done / 1e6)} of ${Math.round(SIZE / 1e6)} MB`;
}

async function getModel(mayDownload) {
  if (model === "loading" || model === "ready") return;
  setModel("loading", "Getting the model ready…");
  startWorker();
  const mine = worker;
  try {
    const result = await ask({ type: "load", local: config.local, mayDownload });
    if (!config.local) downloadedNow += result.downloaded;
    const note = result.kept ? "" : " This browser could not keep it, so it will be fetched again next time.";
    setModel("ready", `Ready. It uses ${count(result.threads, "processor core")} of this computer.${note}`);
    readOn();
    search();
  } catch (error) {
    if (worker !== mine) return; // cancelled
    stopWorker();
    setModel((await isKept()) ? "kept" : "absent", `That did not work. ${error.message}`);
  }
}

async function deleteModel() {
  model = "absent"; // first, so that reading stops quietly and carries on once the model is back
  stopWorker();
  await caches.delete(CACHE_NAME);
  setModel("absent", "The model is deleted from this browser.");
  search();
}

// ---- The notes. ----
let notes = null;

function useFiles(files, made) {
  const { documents, passages } = prepare(files);
  if (!passages.length) {
    $("notes-status").textContent = "No Markdown text was found there.";
    return;
  }
  $("notes-status").textContent = "";
  const texts = passages.map((p) => modelText(documents[p.doc].path, documents[p.doc].title, p.text));
  notes = {
    documents, passages, texts, made,
    index: wordIndex(documents, passages),
    vectors: [],
    lines: new Map(), // passage and question -> the line that answers best
    next: 0, chars: texts.reduce((sum, t) => sum + t.length, 0), charsRead: 0, cut: 0, ms: 0,
    paused: false, stopped: false, busy: false, over: false, searched: 0,
    speed: speedometer(),
  };
  if ($("passage").open) $("passage").close();
  $("reading").hidden = $("search").hidden = false;
  $("reading").classList.remove("over");
  $("cost").hidden = true;
  $("read-status").textContent = "";
  $("examples").hidden = !made;
  $("examples").open = made;
  document.body.classList.add("has-notes");
  $("q").value = "";
  clearResults();
  document.querySelector("main").append($("setup")); // search first from now on
  $("q").focus();
  showReading();
  if (model === "kept") getModel(false);
  else readOn();
}

function showReading() {
  const s = notes;
  if (!s || s.over) return;
  const total = s.passages.length;
  $("reading-heading").textContent = model !== "ready" ? "Your notes" : s.paused ? "Paused" : "Reading your notes";
  $("counts").textContent = `${count(s.documents.length, s.made ? "made-up file" : "file")}, ${count(total, "passage")}.`;
  $("read-progress").max = total;
  $("read-progress").value = s.next;
  const left = s.speed.secondsLeft(s.chars - s.charsRead);
  const soFar = `${s.next.toLocaleString("en")} of ${total.toLocaleString("en")} read in ${duration(s.ms / 1000)}`;
  $("timing").textContent = model !== "ready" ? "Word search works now. Search by meaning starts once you have the model (below)."
    : s.paused ? `${soFar}.`
    : `${soFar}. Time left: ${left === null ? "measuring…" : `about ${duration(left)}`}`;
  $("run-buttons").hidden = model !== "ready";
  $("pause").textContent = s.paused ? "Resume" : "Pause";
}

/** Read passage after passage until done, paused, stopped or replaced by other notes. */
async function readOn() {
  const s = notes;
  if (!s || s.busy || s.over) return;
  s.busy = true;
  while (notes === s && model === "ready" && !s.paused && !s.stopped && s.next < s.passages.length) {
    const at = s.next;
    const started = performance.now();
    let read;
    try {
      read = await ask({ type: "embed", text: s.texts[at], kind: "passage" });
    } catch (error) {
      if (notes === s && model === "ready") {
        s.paused = true;
        $("read-status").textContent = `Reading paused. ${error.message}`;
      }
      break;
    }
    s.ms += performance.now() - started;
    s.vectors[at] = read.vector;
    s.next = at + 1;
    s.charsRead += s.texts[at].length;
    s.cut += read.cut ? 1 : 0;
    s.speed.add(s.texts[at].length, read.ms);
    if (notes === s) showReading();
    if (notes === s && performance.now() - s.searched > 2000) search(true);
  }
  s.busy = false;
  if (notes === s && !s.over && (s.stopped || s.next === s.passages.length)) finish(s);
}

async function finish(s) {
  s.over = true;
  $("reading").classList.add("over");
  $("reading-heading").textContent = s.stopped ? "Stopped" : "Finished reading";
  $("counts").textContent = `${count(s.documents.length, s.made ? "made-up file" : "file")}, ${count(s.passages.length, "passage")}.`;
  const rows = [
    ["Downloaded", downloadedNow ? bytes(downloadedNow) : config.local ? "nothing (used the copy on this computer)" : "nothing (the model was already kept)"],
    ["Time", duration(s.ms / 1000)],
    ["Read", `${s.next.toLocaleString("en")} of ${count(s.passages.length, "passage")}, ${(s.next / (s.ms / 1000 || 1)).toFixed(1)} a second`],
    ["Memory", "measuring…"],
  ];
  if (s.cut) rows.push(["Too long", `${count(s.cut, "passage")} went past what the model takes; meaning search does not see their ends`]);
  if (s.stopped) rows.push(["Left out", "meaning search covers only what was read; word search covers everything"]);
  const values = rows.map(([, value]) => node("dd", "", value));
  $("cost").replaceChildren(...rows.map(([term], i) => {
    const pair = node("div");
    pair.append(node("dt", "", term), values[i]);
    return pair;
  }));
  $("cost").hidden = false;
  $("read-status").textContent = s.stopped ? "Reading stopped." : "All your notes have been read.";
  search(true);
  const memory = await measureMemory();
  if (notes === s) values[3].textContent = memory;
}

async function measureMemory() {
  try {
    const { bytes: used } = await performance.measureUserAgentSpecificMemory();
    return `${Math.round(used / 1e6).toLocaleString("en")} MB used by this page`;
  } catch {
    return "this browser does not say";
  }
}

// ---- Search. ----
let turn = 0;
let asked = { query: "", vector: null };
const mode = () => document.querySelector('input[name="mode"]:checked').value;

function clearResults() {
  const list = $("results");
  list.replaceChildren();
  for (const name of ["query", "state", "signature"]) delete list.dataset[name];
  $("search-note").textContent = "";
}

/** `again`: the same question, run again because more has been read. */
async function search(again = false) {
  const s = notes;
  const query = $("q").value.trim();
  if (!s) return;
  s.searched = performance.now();
  if (!query) {
    turn++;
    clearResults();
    return;
  }
  const mine = again ? turn : ++turn;
  const known = () => (asked.query === query ? asked.vector : null);
  const wantsMeaning = mode() !== "words" && model === "ready";
  show(s, query, known(), wantsMeaning && !known() ? "waiting" : "done");
  if (!wantsMeaning || known()) return void findLines(s, query, mine);
  try {
    const { vector } = await ask({ type: "embed", text: query, kind: "question" });
    if (mine !== turn || notes !== s) return;
    asked = { query, vector };
    show(s, query, vector, "done");
    findLines(s, query, mine);
  } catch {
    // The model was deleted or stopped; the word results stay.
  }
}

/** Markdown marks that would only be noise in a one-line preview. */
const plain = (line) => line.replace(/^([>#\s]|[-*+] (\[[ x]\] )?|\d+\. )+/, "").replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[*`]|\|/g, " ").replace(/\s+/g, " ").trim();

const lineKey = (hit, query) => `${hit.passage} ${query}`;

function snippet(s, hit, query) {
  const lines = readableLines(s.passages[hit.passage].text);
  let at = wordLine(s.index, lines, query);
  if (at < 0) at = s.lines.get(lineKey(hit, query)) ?? 0;
  return plain(lines.slice(at, at + 2).join(" "));
}

let hits = [];

function show(s, query, vector, state) {
  const chosen = mode();
  const byWords = chosen === "meaning" ? [] : searchWords(s.index, query);
  const byMeaning = chosen === "words" || !vector ? [] : searchMeaning(s.passages, s.vectors, vector);
  hits = (chosen === "both" ? fuse([byWords, byMeaning]) : chosen === "words" ? byWords : byMeaning).slice(0, SHOWN);
  const sameWords = new Set(byWords.map((hit) => hit.doc));
  const sameMeaning = new Set(byMeaning.slice(0, TOP).map((hit) => hit.doc));

  const list = $("results");
  const signature = JSON.stringify([query, chosen, hits.map((hit) => [hit.doc, hit.passage])]);
  list.dataset.query = query;
  list.dataset.state = state;
  if (list.dataset.signature !== signature) {
    list.dataset.signature = signature;
    const focused = list.contains(document.activeElement) ? document.activeElement.dataset.doc : null;
    list.replaceChildren(...hits.map((hit) => {
      const doc = s.documents[hit.doc];
      const open = node("button", "result");
      open.type = "button";
      open.dataset.doc = hit.doc;
      open.dataset.path = doc.path;
      const why = node("span", "why");
      if (sameWords.has(hit.doc)) why.append(node("span", "", "same words"));
      if (sameMeaning.has(hit.doc)) why.append(node("span", "", "same meaning"));
      if (!why.childElementCount) why.append(node("span", "", "loosely related"));
      open.append(node("span", "title", doc.title), node("span", "place", doc.path), node("span", "snippet", snippet(s, hit, query)), why);
      open.addEventListener("click", () => openPassage(s, hit, open));
      const item = node("li");
      item.append(open);
      return item;
    }));
    if (focused !== null) list.querySelector(`[data-doc="${focused}"]`)?.focus();
  }

  const unread = s.next < s.passages.length;
  const note = chosen !== "words" && model !== "ready"
    ? `Search by meaning needs the model (below).${chosen === "both" ? " These are word matches." : ""}`
    : !hits.length ? (state === "waiting" ? "Looking…" : chosen === "words" ? "No note uses those words." : "Nothing yet.")
    : chosen === "words" ? ""
    : unread ? "Search by meaning covers only what has been read so far."
    : "Search by meaning always lists the closest notes, even when none of them answers.";
  if ($("search-note").textContent !== note) $("search-note").textContent = note;
}

/** For results that share no word with the question, ask the model which line comes closest. */
let looking = null; // the question whose lines are being looked at now
async function findLines(s, query, mine) {
  if (model !== "ready" || asked.query !== query || mode() === "words" || looking === mine) return;
  looking = mine;
  try {
    await bestLines(s, query, mine);
  } finally {
    if (looking === mine) looking = null;
  }
}

async function bestLines(s, query, mine) {
  for (const hit of hits.slice(0, TOP)) {
    const key = lineKey(hit, query);
    const lines = readableLines(s.passages[hit.passage].text).slice(0, 24);
    if (s.lines.has(key) || lines.length <= 2 || wordLine(s.index, lines, query) >= 0) continue;
    let best = 0;
    let top = -Infinity;
    for (const [i, line] of lines.entries()) {
      let read;
      try {
        read = await ask({ type: "embed", text: plain(line), kind: "passage" });
      } catch {
        return;
      }
      if (mine !== turn || notes !== s) return;
      const score = dot(asked.vector, read.vector);
      if (score > top) [best, top] = [i, score];
    }
    s.lines.set(key, best);
    const shown = $("results").querySelector(`[data-doc="${hit.doc}"] .snippet`);
    if (shown) shown.textContent = snippet(s, hit, query);
  }
}

// ---- The opened passage. ----
let openedDoc = null;

function openPassage(s, hit, button) {
  const panel = $("passage");
  openedDoc = button.dataset.doc;
  document.querySelector(".result[aria-current]")?.removeAttribute("aria-current");
  button.setAttribute("aria-current", "true");
  $("passage-title").textContent = s.documents[hit.doc].title;
  $("passage-place").textContent = s.documents[hit.doc].path;
  $("passage-text").textContent = s.passages[hit.passage].text;
  $("passage-text").scrollTop = 0;
  if (panel.open) return;
  if (matchMedia("(min-width: 900px)").matches) {
    panel.show();
    document.body.classList.add("with-passage");
  } else panel.showModal();
  $("close").focus();
}

$("passage").addEventListener("close", () => {
  document.body.classList.remove("with-passage");
  document.querySelector(".result[aria-current]")?.removeAttribute("aria-current");
  ($("results").querySelector(`[data-doc="${openedDoc}"]`) ?? $("q")).focus();
});
$("close").addEventListener("click", () => $("passage").close());
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && $("passage").open) {
    event.preventDefault();
    $("passage").close();
  }
});

// ---- Controls. ----
// Only the button that states the size may download; "Use the model kept here" never does.
$("get").addEventListener("click", () => getModel(model === "absent"));
$("delete").addEventListener("click", deleteModel);
$("pause").addEventListener("click", () => {
  if (!notes) return;
  notes.paused = !notes.paused;
  $("read-status").textContent = "";
  showReading();
  readOn();
});
$("stop").addEventListener("click", () => {
  const s = notes;
  if (!s) return;
  s.stopped = true;
  if (!s.busy) finish(s);
});

let typing;
$("q").addEventListener("input", () => {
  $("examples").open = false;
  clearTimeout(typing);
  typing = setTimeout(search, 200);
});
for (const radio of document.querySelectorAll('input[name="mode"]')) radio.addEventListener("change", () => search());

$("folder").addEventListener("change", async () => {
  const picked = [...$("folder").files].filter((file) => wanted(file.webkitRelativePath, file.size));
  $("notes-status").textContent = `Opening ${count(picked.length, "file")}…`;
  const files = [];
  try {
    for (let i = 0; i < picked.length; i += 50) {
      files.push(...(await Promise.all(picked.slice(i, i + 50).map(async (file) => ({ path: file.webkitRelativePath, text: await file.text(), modified: file.lastModified })))));
    }
    useFiles(files, false);
  } catch (error) {
    $("notes-status").textContent = `The folder could not be read. ${error.message}`;
  }
  $("folder").value = "";
});

$("made-up").addEventListener("click", async () => {
  const [text, questions] = await Promise.all([fetch("/notes.md").then((r) => r.text()), fetch("/questions.json").then((r) => r.json())]);
  const parts = text.replace(/\r\n/g, "\n").split(/^=== (.+)\n/m).slice(1);
  const files = [];
  for (let i = 0; i < parts.length; i += 2) files.push({ path: `made-up notes/${parts[i].trim()}`, text: parts[i + 1], modified: -i });
  $("chips").replaceChildren(...questions.map(({ question }) => {
    const chip = node("button", "", question);
    chip.type = "button";
    chip.addEventListener("click", () => {
      $("q").value = question;
      $("examples").open = false;
      search();
    });
    const item = node("li");
    item.append(chip);
    return item;
  }));
  useFiles(files, true);
});

$("model-page").href = MODEL.page;
$("licence").textContent = MODEL.licence;
setModel((await isKept()) ? "kept" : "absent");
if (model === "kept") $("model-status").textContent = "Already kept in this browser, so nothing needs downloading.";
