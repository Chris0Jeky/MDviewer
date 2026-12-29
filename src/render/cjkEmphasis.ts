/**
 * Bold and struck text in Chinese, Japanese and Korean. Markdown decides by the spaces and signs around a `**` whether
 * it opens or closes, and those languages write none between words: in `**重要：**请` or `한국어 **강조(중요)**입니다` the
 * closing `**` stands between a sign and a letter, closes nothing, and all four asterisks show (on GitHub too).
 *
 * Here the marks of a paragraph are looked at together before they are paired, and two neighbours that Markdown leaves
 * over are paired if the words between them leave little doubt: they end in a sign as in `重要：`, or are one quotation
 * or a path. Every other mark keeps Markdown's rule, since stars mean other things too: `0.45**（p<0.01）`,
 * `张**（女）、李**`, `f(**kwargs)`, `src/**`, a drawn-out `네~~!`. So do a single `*` and every other language.
 */

import type { MarkdownIt } from "markdown-it";

type State = InstanceType<MarkdownIt["inline"]["State"]>;
type Delimiter = State["delimiters"][number];

/** One `**`, `***` or `~~`: the characters around it and its entries in the parser's list. */
interface Run {
  before: string;
  after: string;
  start: number;
  end: number;
  marks: Delimiter[];
  /** How many runs of any length came before it in its list. */
  place: number;
}

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Bopomofo}\u3001-\u303f\u30fb\u30fc\uff01-\uffee]/u;
const LETTER = /[\p{L}\p{N}]/u;
const SPACE = /^\s?$/;
/** Signs that no bold text begins with: they end a clause or a bracket. */
const ENDS = /[\p{Pe}\p{Pf},;:!?，。、；：！？]/u;
/** Signs that no bold text ends with: they open a bracket, or the clause goes on after them. */
const GOES_ON = /[\p{Ps}\p{Pi}\p{Pd},;，、；&|=]/u;
/** A path, a file or a name with a sign in front: `/etc/hosts`, `src/`, `.NET`, `@name`. */
const PATH = /^(?:(?:[/.~$]|[A-Za-z]:\\)?[\w./\\~-]+|[#@][\p{L}\p{N}_]+)$/u;
/** One link or one formula. */
const LINK = /^(?:!?\[[^[\]]*\]\([^()\s]*\)|\$[^$]+\$)$/;
const MATE: Readonly<Record<string, string>> = {
  "(": ")", "（": "）", "[": "]", "［": "］", "【": "】", "「": "」", "『": "』", "《": "》", "〈": "〉", "〔": "〕", "<": ">", "{": "}",
  "“": "”", "‘": "’", "\"": "\"", "'": "'", "`": "`",
};
const MATES = new Set(Object.values(MATE));

/** How the brackets and quotes of a text stand: some are open or closed alone, or one pair encloses it all. */
function brackets(text: string): { balanced: boolean; whole: boolean } {
  const open: string[] = [];
  let whole = Object.hasOwn(MATE, text[0] ?? "");
  for (let at = 0; at < text.length; at++) {
    const char = text[at]!;
    if (char === open.at(-1)) {
      open.pop();
      if (open.length === 0 && at < text.length - 1) whole = false;
    } else if (Object.hasOwn(MATE, char) && !(char === "'" && LETTER.test(text[at - 1] ?? ""))) open.push(MATE[char]!);
    else if (char !== "'" && MATES.has(char)) return { balanced: false, whole: false };
  }
  return { balanced: open.length === 0, whole: whole && open.length === 0 };
}

/** Whether two marks enclose bold or struck text beyond doubt although Markdown's rule does not pair them. */
function encloses(src: string, open: Run, close: Run): boolean {
  if (SPACE.test(open.after) || SPACE.test(close.before) || ENDS.test(open.after) || GOES_ON.test(close.before)) return false;
  // Single stars between them come in pairs, or one of them would take half of a mark.
  if ((close.place - open.place) % 2 === 0) return false;
  if (!CJK.test(src.slice(open.start - open.before.length, close.end + close.after.length))) return false;
  const text = src.slice(open.end, close.start);
  const { balanced, whole } = brackets(text);
  if (whole || LINK.test(text)) return true;
  const path = PATH.test(text);
  if (!balanced || /[\\/]$/.test(open.before) || (/[\\/]$/.test(close.before) && !path)) return false;
  if (!open.marks[0]!.open) return path && CJK.test(open.before);
  // A power, `(1+r)**5`, or a sound drawn out, `네~~`.
  if (/[A-Za-z0-9)\]]/.test(open.before) && /[A-Za-z0-9]/.test(open.after)) return false;
  if (close.before === ")" && /\d/.test(close.after)) return false; // `(y+1)**2`
  return open.marks[0]!.marker === 0x2a || !LETTER.test(open.before);
}

/** How many pairs Markdown's own rule makes of the marks, one inside another included. */
function ownPairs(runs: Run[]): number {
  const open: number[] = [];
  let pairs = 0;
  for (const { marks } of runs) {
    if (marks[0]!.close && open.at(-1) === marks.length) {
      open.pop();
      pairs++;
    } else if (marks[0]!.open) open.push(marks.length);
  }
  return pairs;
}

/** Pairs neighbouring marks so that the fewest are left over. Changes nothing if as many are by Markdown's rule. */
function pair(src: string, runs: Run[]): void {
  const count = runs.length;
  if (count < 2 || runs.every(({ marks }) => marks[0]!.open && marks[0]!.close)) return;
  const score = new Array<number>(count + 2).fill(0);
  const paired = new Array<boolean>(count).fill(false);
  for (let i = count - 2; i >= 0; i--) {
    score[i] = score[i + 1]!;
    const [open, close] = [runs[i]!, runs[i + 1]!];
    const own = open.marks[0]!.open && close.marks[0]!.close;
    if (open.marks.length !== close.marks.length || (!own && !encloses(src, open, close))) continue;
    const taken = score[i + 2]! + count + (own ? 1 : 0);
    if (taken < score[i]!) continue;
    score[i] = taken;
    paired[i] = true;
  }
  const chosen: [Run, Run][] = [];
  let repaired = false;
  for (let i = 0; i < count - 1; i++) {
    if (!paired[i]) continue;
    chosen.push([runs[i]!, runs[i + 1]!]);
    repaired ||= !runs[i]!.marks[0]!.open || !runs[i + 1]!.marks[0]!.close;
    i++;
  }
  // Markdown's rule can pair as many by reading one inside another: `**A。**后**B：**和**C**`. Then all of them must fit here.
  if (!repaired || (chosen.length * 2 < count && chosen.length <= ownPairs(runs))) return;
  for (const [open, close] of chosen) {
    for (const mark of open.marks) [mark.open, mark.close] = [true, false];
    for (const mark of close.marks) [mark.open, mark.close] = [false, true];
  }
}

export function cjkEmphasis(md: MarkdownIt): void {
  const found = new WeakMap<State, {
    runs: { list: Delimiter[]; index: number; start: number; length: number; place: number }[];
    places: Map<Delimiter[], { "*": number; "~": number }>;
  }>();

  md.inline.State = class extends md.inline.State {
    override scanDelims(start: number, canSplitWord: boolean): ReturnType<State["scanDelims"]> {
      const run = super.scanDelims(start, canSplitWord);
      if (canSplitWord) {
        if (!found.has(this)) found.set(this, { runs: [], places: new Map() });
        const { runs, places } = found.get(this)!;
        const kind = this.src[start]!;
        if (!places.has(this.delimiters)) places.set(this.delimiters, { "*": 0, "~": 0 });
        const place = places.get(this.delimiters)![kind as "*" | "~"]++;
        if (run.length === 2 || run.length === 3) runs.push({ list: this.delimiters, index: this.delimiters.length, start, length: run.length, place });
      }
      return run;
    }
  };

  md.inline.ruler2.before("balance_pairs", "cjk_emphasis", (state) => {
    if (!CJK.test(state.src)) return;
    // Marks pair within one list of the parser (a link's text has its own), with neighbours of their own kind and length.
    const groups = new Map<Delimiter[], { "*": Run[]; "~": Run[] }>();
    for (const { list, index, start, length, place } of found.get(state)?.runs ?? []) {
      const marker = state.src[start] as "*" | "~";
      const marks = list.slice(index, index + (marker === "~" ? 1 : length));
      if (marks.length === 0 || (marker === "~" && length !== 2)) continue;
      const end = start + length;
      const run: Run = {
        before: /.?$/su.exec(state.src.slice(Math.max(start - 2, 0), start))![0],
        after: /^.?/su.exec(state.src.slice(end, end + 2))![0],
        start, end, marks, place,
      };
      if (!groups.has(list)) groups.set(list, { "*": [], "~": [] });
      groups.get(list)![marker].push(run);
    }
    for (const kinds of groups.values()) {
      pair(state.src, kinds["*"]);
      pair(state.src, kinds["~"]);
    }
  });
}
