// Word search (BM25), meaning search (cosine) and the two combined (reciprocal rank fusion).
import { fileWords } from "./passages.js";

const COMMON = new Set(
  (
    // English
    "a about after again all also am an and any are as at be because been before being but by can could did do does " +
    "doing done for from get got had has have having he her here hers him his how i if in into is it its just may me " +
    "might mine more most must my no nor not of off on once one only or other our ours out over own shall she should " +
    "so some such than that the their theirs them then there these they this those through to too under until up us " +
    "very was we were what when where which while who whom why will with would you your yours " +
    // Italian
    "ad agli ai al alla alle allo anche che chi ci come con cosa cui da dagli dai dal dalla dalle dallo degli dei del " +
    "della delle dello di dove e ed gli ha hanno ho il in io la le lei li lo loro lui ma mi mio ne negli nei nel nella " +
    "nelle nello noi non o per perche piu quale quando quello questa questo se si sono su sugli sui sul sulla sulle " +
    "sullo suo ti tra tu tutto un una uno vi voi " +
    // Romanian
    "acea aceasta acel acest acesta ai al ale am ar are asa au ca cand care catre ce cel cea cei cele cu cum da dar " +
    "de deci din dupa ei el ele este eu fara fi fie iar iti la le lor lui mai mea mei meu mi ne ni noi nu o ori pe " +
    "pentru peste prin sa sau se si sunt te tot un una unde unei unor unui va voi vor"
  ).split(" "),
);

/** Lower case, accents removed, so that "perché" and "perche" are the same word. */
export const words = (text) =>
  (text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((word) => !COMMON.has(word));

const HEAD_WEIGHT = 3; // a word in the file name or title counts as three in the text

export function wordIndex(documents, passages) {
  const postings = new Map(); // word -> [passage, count, passage, count, ...]
  const lengths = new Float64Array(passages.length);
  passages.forEach((passage, at) => {
    const doc = documents[passage.doc];
    const head = words(`${fileWords(doc.path)} ${doc.title}`);
    const body = words(passage.text);
    const counts = new Map();
    for (const word of body) counts.set(word, (counts.get(word) ?? 0) + 1);
    for (const word of head) counts.set(word, (counts.get(word) ?? 0) + HEAD_WEIGHT);
    for (const [word, count] of counts) {
      if (!postings.has(word)) postings.set(word, []);
      postings.get(word).push(at, count);
    }
    lengths[at] = body.length + head.length;
  });
  const average = lengths.reduce((sum, n) => sum + n, 0) / (passages.length || 1);
  return { postings, lengths, average, passages };
}

export function rarity(index, word) {
  const found = (index.postings.get(word)?.length ?? 0) / 2;
  return Math.log(1 + (index.passages.length - found + 0.5) / (found + 0.5));
}

/** Best passage per document, best document first. */
function perDocument(passages, scores) {
  const best = new Map();
  for (const [at, score] of scores) {
    const doc = passages[at].doc;
    const had = best.get(doc);
    if (!had || score > had.score || (score === had.score && at < had.passage)) best.set(doc, { doc, passage: at, score });
  }
  return [...best.values()].sort((a, b) => b.score - a.score || a.doc - b.doc);
}

export function searchWords(index, query, k1 = 1.2, b = 0.75) {
  const scores = new Map();
  for (const word of new Set(words(query))) {
    const list = index.postings.get(word);
    if (!list) continue;
    const weight = rarity(index, word);
    for (let i = 0; i < list.length; i += 2) {
      const at = list[i];
      const count = list[i + 1];
      const score = (weight * count * (k1 + 1)) / (count + k1 * (1 - b + (b * index.lengths[at]) / index.average));
      scores.set(at, (scores.get(at) ?? 0) + score);
    }
  }
  return perDocument(index.passages, scores);
}

export const dot = (a, b) => {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
  return sum;
};

/** `vectors[i]` is the unit vector of passage i, or missing while it has not been read. */
export function searchMeaning(passages, vectors, query) {
  const scores = [];
  for (let at = 0; at < passages.length; at++) if (vectors[at]) scores.push([at, dot(query, vectors[at])]);
  return perDocument(passages, scores);
}

/** Reciprocal rank fusion. The passage shown comes from the list that ranked the document higher. */
export function fuse(lists, k = 60) {
  const merged = new Map();
  for (const list of lists) {
    list.forEach((hit, i) => {
      const had = merged.get(hit.doc) ?? { doc: hit.doc, passage: hit.passage, score: 0, rank: Infinity };
      had.score += 1 / (k + i + 1);
      if (i + 1 < had.rank) Object.assign(had, { rank: i + 1, passage: hit.passage });
      merged.set(hit.doc, had);
    });
  }
  return [...merged.values()].sort((a, b) => b.score - a.score || a.rank - b.rank || a.doc - b.doc);
}

/** The lines of a passage a reader can be shown: no fences, rules or headings unless there is nothing else. */
export function readableLines(passage) {
  const all = passage.split("\n").map((line) => line.trim()).filter((line) => /[\p{L}\p{N}]/u.test(line) && !/^(```|~~~)/.test(line));
  const body = all.filter((line) => !line.startsWith("#"));
  return body.length ? body : all;
}

/** The line that shares the most telling words with the query, or -1 when none shares any. */
export function wordLine(index, lines, query) {
  const asked = new Set(words(query));
  let best = -1;
  let top = 0;
  lines.forEach((line, i) => {
    let score = 0;
    for (const word of new Set(words(line))) if (asked.has(word)) score += rarity(index, word);
    if (score > top) [best, top] = [i, score];
  });
  return best;
}
