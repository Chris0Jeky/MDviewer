/**
 * Bold and struck text in Chinese, Japanese and Korean. Markdown decides by the spaces and signs around a `**` whether
 * it opens or closes, and those languages write none between words: in `**重要：**请` or `한국어 **강조(중요)**입니다` the
 * closing `**` stands between a sign and a letter, closes nothing, and all four asterisks show (on GitHub too).
 *
 * Here the marks of a paragraph are looked at together before they are paired. Where Markdown's own rule leaves marks
 * over and reading them two by two leaves fewer, they are read so. Stars that mean something else (`0.45**（p<0.01）`,
 * `张**、李**`, `**kwargs`, `src/**`, a drawn-out `네~~!`) keep Markdown's rule, as does every other text and a single `*`.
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
}

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Bopomofo}\u3001-\u303f\u30fb\u30fc\uff01-\uffee]/u;
const LETTER = /[\p{L}\p{N}]/u;
const NUMERAL = /[A-Za-z0-9]/;
const SPACE = /^\s?$/;
/** Signs that bold text begins with, and those that end a clause or a bracket, so that a mark before them opens none. */
const BEGINS = /^(?:[\p{Ps}\p{Pi}"'`#@$<]|[./~][\w./]|[A-Z]:)/u;
const ENDS = /^[\p{Pe}\p{Pf},;:!?，。、；：！？]/u;
const SYMBOL = /^\p{S}/u;
const OPENS_BRACKET = /[\p{Ps}\p{Pi}]$/u;
const SLASH = /[\\/]$/;
const MATE: Record<string, string> = {
  "(": ")", "（": "）", "[": "]", "［": "］", "【": "】", "「": "」", "『": "』", "《": "》", "〈": "〉", "〔": "〕", "<": ">",
  "“": "”", "‘": "’", "\"": "\"", "'": "'", "`": "`",
};

/** Whether two marks can enclose bold text although Markdown's rule does not pair them. */
function encloses(src: string, open: Run, close: Run): boolean {
  const next = src.slice(open.end, open.end + 2);
  if (SPACE.test(open.after) || SPACE.test(close.before) || SLASH.test(open.before)) return false;
  if (ENDS.test(next) || OPENS_BRACKET.test(close.before)) return false;
  if (open.after === "/" && close.before === "/") return false; // `**/a and b/**`: two path patterns.
  if (NUMERAL.test(open.before) && NUMERAL.test(open.after)) return false; // `2**10`: a power.
  if (!open.marks[0]!.open) {
    // After a Latin letter or a digit it is more often a footnote's star or a power: only around a whole quotation.
    const whole = MATE[open.after] === close.before;
    if (!whole && !CJK.test(open.before)) return false;
    if (!whole && !BEGINS.test(next) && !(open.marks[0]!.marker === 0x2a && SYMBOL.test(next))) return false;
  }
  // The same sign after both, `张**（女）和李**（男）`: they follow their words.
  if (open.after === close.after && !LETTER.test(open.after)) return false;
  return CJK.test(src.slice(open.start - open.before.length, close.end + close.after.length));
}

/** Pairs neighbouring marks so that the fewest are left over, then so that the fewest go against Markdown's rule. */
function pair(src: string, runs: Run[]): void {
  const count = runs.length;
  if (count < 2 || runs.every(({ marks }) => marks[0]!.open && marks[0]!.close)) return;
  const score = new Array<number>(count + 2).fill(0);
  const paired = new Array<boolean>(count).fill(false);
  let repaired = false;
  for (let i = count - 2; i >= 0; i--) {
    score[i] = score[i + 1]!;
    const [open, close] = [runs[i]!, runs[i + 1]!];
    const own = open.marks[0]!.open && close.marks[0]!.close;
    if (open.marks.length !== close.marks.length || (!own && !encloses(src, open, close))) continue;
    const repairs = Number(!open.marks[0]!.open) + Number(!close.marks[0]!.close);
    const taken = score[i + 2]! + count * 3 - repairs;
    if (taken < score[i]!) continue;
    score[i] = taken;
    paired[i] = true;
  }
  const chosen: [Run, Run][] = [];
  for (let i = 0; i < count - 1; i++) {
    if (!paired[i]) continue;
    chosen.push([runs[i]!, runs[i + 1]!]);
    repaired ||= !runs[i]!.marks[0]!.open || !runs[i + 1]!.marks[0]!.close;
    i++;
  }
  if (!repaired) return;
  for (const [open, close] of chosen) {
    for (const mark of open.marks) [mark.open, mark.close] = [true, false];
    for (const mark of close.marks) [mark.open, mark.close] = [false, true];
  }
}

export function cjkEmphasis(md: MarkdownIt): void {
  const found = new WeakMap<State, { list: Delimiter[]; index: number; start: number; length: number }[]>();

  md.inline.State = class extends md.inline.State {
    override scanDelims(start: number, canSplitWord: boolean): ReturnType<State["scanDelims"]> {
      const run = super.scanDelims(start, canSplitWord);
      if (canSplitWord && (run.length === 2 || run.length === 3)) {
        if (!found.has(this)) found.set(this, []);
        found.get(this)!.push({ list: this.delimiters, index: this.delimiters.length, start, length: run.length });
      }
      return run;
    }
  };

  md.inline.ruler2.before("balance_pairs", "cjk_emphasis", (state) => {
    if (!CJK.test(state.src)) return;
    // Marks pair within one list of the parser (a link's text has its own), with neighbours of their own kind and length.
    const groups = new Map<Delimiter[], { "*": Run[]; "~": Run[] }>();
    for (const { list, index, start, length } of found.get(state) ?? []) {
      const marker = state.src[start] as "*" | "~";
      const marks = list.slice(index, index + (marker === "~" ? 1 : length));
      if (marks.length === 0 || (marker === "~" && length !== 2)) continue;
      const end = start + length;
      const run: Run = {
        before: /.?$/su.exec(state.src.slice(Math.max(start - 2, 0), start))![0],
        after: /^.?/su.exec(state.src.slice(end, end + 2))![0],
        start, end, marks,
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
