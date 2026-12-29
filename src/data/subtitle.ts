import { cellText, fence } from "./escape";
import { budget, count, type Lens } from "./lens";
import type { Problem, Readable, ReadableOptions } from "./types";

/**
 * SubRip (`.srt`) and WebVTT (`.vtt`) subtitles as a readable timeline (READABLE_DATA.md, D7).
 * Cues become one bullet each: its index or identifier, its start and end times, any cue
 * settings, and its text (line breaks shown as `<br>`, the format's own markup tags left out, never
 * interpreted, anything else in angle brackets kept). The overview counts every cue and gives the span of the valid ones; WebVTT
 * `NOTE`, `STYLE` and `REGION` blocks are skipped and counted. Invalid cue blocks are counted
 * in the overview and listed with line and column in a Problems section; text cut off from its
 * cue by a blank line is one of them, and still shown with that cue. A timing line starts a new cue
 * also without the blank line before it. A file with no valid
 * cue shows the first problem and the raw text. Cue text is escaped with `cellText` like every
 * other data value, so it cannot create Markdown or HTML structure. The `maxRecords` budget
 * (default 500 cues) and the value budget bound the list.
 */

interface Cue {
  label?: string;
  start: number;
  end: number;
  settings: string;
  text: string;
}

interface ParsedSubtitles {
  cues: Cue[];
  problems: Problem[];
  problemCount: number;
  invalidCues: number;
  notes: number;
  styles: number;
  regions: number;
}

/** Only the first 100 problems are kept; the full count is reported in the Problems section. */
const MAX_PROBLEMS = 100;

/** Parse a timestamp token to milliseconds; null when malformed. SRT requires hours. */
function parseStamp(token: string, format: "srt" | "vtt"): number | null {
  const match = /^(?:(\d{1,4}):)?(\d{1,2}):(\d{1,2})(?:[.,](\d{1,3}))?$/.exec(token);
  if (!match) return null;
  const hasHours = match[1] !== undefined;
  if (format === "srt" && !hasHours) return null;
  const hours = hasHours ? Number(match[1]) : 0;
  const minutes = Number(match[2]);
  const seconds = Number(match[3]);
  if (minutes >= 60 || seconds >= 60) return null;
  const millis = match[4] === undefined ? 0 : Number(match[4].padEnd(3, "0"));
  return ((hours * 60 + minutes) * 60 + seconds) * 1000 + millis;
}

interface Timing { start: number; end: number; settings: string }
type TimingResult = { timing: Timing } | { error: string; column: number; backwards?: true };

function parseTiming(line: string, format: "srt" | "vtt"): TimingResult {
  const arrow = line.indexOf("-->");
  if (arrow < 0) return { error: "Missing timing arrow \"-->\".", column: 1 };
  const left = line.slice(0, arrow).trim();
  const startColumn = Math.max(1, line.indexOf(left) + 1);
  const start = parseStamp(left, format);
  if (start === null) return { error: `Invalid start time "${left}".`, column: startColumn };
  const right = line.slice(arrow + 3);
  const match = /^\s*(\S+)(?:\s+(.*))?$/.exec(right);
  if (!match) return { error: "Missing end time.", column: arrow + 4 };
  const endToken = match[1]!;
  const end = parseStamp(endToken, format);
  if (end === null) return { error: `Invalid end time "${endToken}".`, column: line.indexOf(endToken, arrow + 3) + 1 };
  if (end < start) return { error: "The cue ends before it starts.", column: startColumn, backwards: true };
  return { timing: { start, end, settings: (match[2] ?? "").trim() } };
}

function parseSubtitles(text: string, format: "srt" | "vtt"): ParsedSubtitles {
  const source = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const cues: Cue[] = [];
  const problems: Problem[] = [];
  let problemCount = 0;
  let invalidCues = 0;
  let notes = 0;
  let styles = 0;
  let regions = 0;
  let index = 0;
  const addProblem = (problem: Problem): void => {
    problemCount++;
    if (problems.length < MAX_PROBLEMS) problems.push(problem);
  };
  if (source.trim() === "") return { cues, problems, problemCount, invalidCues, notes, styles, regions };
  const lines = source.split("\n");

  if (format === "vtt") {
    if (lines[0] !== undefined && /^WEBVTT(?:[ \t].*)?$/.test(lines[0])) {
      index = 1;
      // Header metadata is skipped until the blank line, but a cue timing line is never swallowed.
      while (index < lines.length && lines[index]!.trim() !== "" && !lines[index]!.includes("-->")) index++;
      if (index < lines.length && lines[index]!.trim() !== "" && lines[index]!.includes("-->")) {
        addProblem({ message: "Missing blank line after the WEBVTT header.", line: index + 1, column: 1 });
      }
    } else {
      addProblem({ message: "Missing WEBVTT header.", line: 1, column: 1 });
    }
  }

  const timed = (at: number): boolean => lines[at]?.includes("-->") ?? false;
  /** WebVTT ends a block at an empty line only: a line of spaces is text, unless the next cue follows it. */
  const blank = (at: number): boolean => lines[at]!.trim() === ""
    && (format === "srt" || lines[at] === "" || timed(at + 1) || (timed(at + 2) && lines[at + 1]!.trim() !== ""));
  /**
   * Where the next cue starts if line `at` is its timing with no blank line before it; `from` and `timing`
   * are where this block and its own timing start. Its number is a line of digits before the timing, or in
   * WebVTT a line like this cue's own identifier (`cue-1`, `cue-2`); other words there belong to the cue
   * above, as in browsers.
   */
  const cueStart = (from: number, timing: number, at: number): number | undefined => {
    if (!timed(at)) return undefined;
    const parsed = parseTiming(lines[at]!, format);
    if ("error" in parsed && !parsed.backwards) return undefined; // text, such as `A --> B`
    const line = lines[at - 1]!;
    const shape = (id: string): string => id.trim().replace(/\d+/g, "0");
    const number = at - 1 > timing && (/^\s*\d+\s*$/.test(line)
      || (format === "vtt" && timing === from + 1 && /\d/.test(line) && shape(line) === shape(lines[from]!)));
    return number ? at - 1 : at;
  };
  let before: Cue | undefined; // the cue just before this block
  let number: string | undefined; // a cue number that a blank line parts from its timing (double-spaced files)
  while (index < lines.length) {
    while (index < lines.length && lines[index]!.trim() === "") index++;
    if (index >= lines.length) break;
    const blockStart = index;
    let timing = -1;
    while (index < lines.length && !blank(index)) {
      const start = timing < 0 ? undefined : cueStart(blockStart, timing, index);
      if (start !== undefined) { index = start; break; }
      if (timing < 0 && timed(index)) timing = index;
      index++;
    }
    const owner = before;
    before = undefined;
    const ownNumber = number;
    number = undefined;
    const block = lines.slice(blockStart, index);
    const first = block[0]!;
    const timingIndex = block.findIndex(line => line.includes("-->"));
    if (format === "vtt") {
      const keyword = /^NOTE(?:[ \t]|$)/.test(first) ? "NOTE"
        : first.trim() === "STYLE" ? "STYLE"
          : first.trim() === "REGION" ? "REGION" : "";
      if (keyword) {
        if (timingIndex < 0) {
          if (keyword === "NOTE") notes++; else if (keyword === "STYLE") styles++; else regions++;
          continue;
        }
        // A NOTE/STYLE/REGION block without its blank separator must not swallow the cue.
        addProblem({
          message: `A ${keyword} block is not separated from the following cue by a blank line.`,
          line: blockStart + timingIndex + 1,
          column: 1,
        });
        const parsed = parseTiming(block[timingIndex]!, format);
        if ("error" in parsed) {
          addProblem({ message: parsed.error, line: blockStart + timingIndex + 1, column: parsed.column });
          invalidCues++;
          continue;
        }
        before = {
          label: undefined,
          start: parsed.timing.start,
          end: parsed.timing.end,
          settings: parsed.timing.settings,
          text: block.slice(timingIndex + 1).join("\n"),
        };
        cues.push(before);
        continue;
      }
    }
    if (block.length === 1 && /^\s*\d+\s*$/.test(first)) {
      let next = index;
      while (next < lines.length && lines[next]!.trim() === "") next++;
      if (timed(next)) { number = first; continue; }
    }
    if (timingIndex < 0) {
      addProblem({ message: `Cue has no timing line.${owner ? " Its text is shown with the cue before it." : ""}`, line: blockStart + 1, column: 1 });
      if (owner) { owner.text += `\n\n${block.join("\n")}`; before = owner; }
      invalidCues++;
      continue;
    }
    if (timingIndex > 1) {
      addProblem({ message: "Unexpected text before the timing line.", line: blockStart + 1, column: 1 });
    }
    const label = (timingIndex === 1 ? first : ownNumber)?.trim();
    const timingLineNumber = blockStart + timingIndex + 1;
    const parsed = parseTiming(block[timingIndex]!, format);
    if ("error" in parsed) {
      addProblem({ message: parsed.error, line: timingLineNumber, column: parsed.column });
      invalidCues++;
      continue;
    }
    before = {
      label: label === "" ? undefined : label,
      start: parsed.timing.start,
      end: parsed.timing.end,
      settings: parsed.timing.settings,
      text: block.slice(timingIndex + 1).join("\n"),
    };
    cues.push(before);
  }
  return { cues, problems, problemCount, invalidCues, notes, styles, regions };
}

/**
 * The tags each format defines, which only style or time the words. Whatever else stands in angle brackets
 * is text, also a tag's name followed by words it cannot have (`<i love you>`).
 */
const SRT_TAG = /<\/?[biu]\s*>|<\/?font\s*>|<font\s[^<>=]*=[^<>]*>/gi;
const VTT_MARKUP = /<(?:\d+:)?\d\d:\d\d\.\d{3}>|<\/?(?:[bciuv]|ruby|rt|lang)(?:\.[^\s<>]*)?\s*>|<lang(?:\.[^\s<>]*)?\s+[\w-]+\s*>|<v(?:\.[^\s<>]*)?\s([^<>]+)>|&(?:lt|gt|amp|nbsp|lrm|rlm);/gi;
const ENTITIES: Record<string, string> = { "&lt;": "<", "&gt;": ">", "&amp;": "&", "&nbsp;": "\u00A0", "&lrm;": "\u200E", "&rlm;": "\u200F" };

/** The words of a cue, as text: a voice tag leaves the name of who speaks. */
function cueWords(text: string, format: "srt" | "vtt"): string {
  if (format === "srt") return text.replace(SRT_TAG, "").trim();
  return text.replace(VTT_MARKUP, (found: string, speaker?: string) => {
    if (speaker === undefined) return ENTITIES[found.toLowerCase()] ?? "";
    const name = cueWords(speaker, format).replace(/\s+/g, " ").replace(/:$/, "");
    return name && `${name}: `;
  }).trim();
}

function clock(millis: number): string {
  const total = Math.max(0, Math.floor(millis));
  const hours = Math.floor(total / 3_600_000);
  const minutes = Math.floor((total % 3_600_000) / 60_000);
  const seconds = Math.floor((total % 60_000) / 1000);
  const milli = total % 1000;
  const two = (n: number): string => String(n).padStart(2, "0");
  const base = hours > 0 ? `${hours}:${two(minutes)}:${two(seconds)}` : `${two(minutes)}:${two(seconds)}`;
  return milli > 0 ? `${base}.${String(milli).padStart(3, "0")}` : base;
}

function problemLines(problems: readonly Problem[], total: number): string[] {
  const lines = problems.slice(0, MAX_PROBLEMS).map(p => `Line ${p.line}, column ${p.column}: ${cellText(p.message)}`);
  if (total > MAX_PROBLEMS) lines.push(`And ${count(total - MAX_PROBLEMS, "more problem")}.`);
  return lines;
}

export function subtitleView(text: string, size: string, lens: Lens, options: ReadableOptions): Readable {
  const format = /\.vtt$/i.test(options.fileName ?? "") ? "vtt" : "srt";
  const formatLabel = format === "vtt" ? "WebVTT" : "SRT";
  const parsed = parseSubtitles(text, format);
  const { cues, problems } = parsed;

  if (!cues.length && parsed.problemCount) {
    const first = problems[0]!;
    lens.line(`${formatLabel} · ${size} · invalid document`);
    lens.line();
    lens.line(`Line ${first.line}, column ${first.column}: ${cellText(first.message)}`);
    lens.line();
    lens.line(fence(text));
    return { markdown: lens.finish(), problems, truncated: false, map: lens.map };
  }

  const totalCues = cues.length + parsed.invalidCues;
  const facts = [`${formatLabel} · ${size} · ${count(totalCues, "cue")}${parsed.invalidCues ? `, ${parsed.invalidCues} not valid` : ""}`];
  if (cues.length) {
    let first = Infinity;
    let last = 0;
    for (const cue of cues) {
      first = Math.min(first, cue.start);
      last = Math.max(last, cue.end);
    }
    facts.push(`span ${clock(last - first)}`);
  }
  if (parsed.notes) facts.push(count(parsed.notes, "note"));
  if (parsed.styles) facts.push(count(parsed.styles, "style block"));
  if (parsed.regions) facts.push(count(parsed.regions, "region"));
  lens.line(facts.join(" · "));
  lens.line();

  const maxRecords = budget(options.maxRecords, 500);
  let shown = 0;
  for (const [index, cue] of cues.entries()) {
    if (shown >= maxRecords) { lens.truncated = true; break; }
    if (!lens.take(1)) break;
    shown++;
    const label = cue.label ?? String(index + 1);
    const settings = cue.settings ? ` (${cellText(cue.settings)})` : "";
    const body = cueWords(cue.text, format);
    const content = body ? ` — ${cellText(body)}` : "";
    lens.line(`- **${cellText(label)}** · ${clock(cue.start)} → ${clock(cue.end)}${settings}${content}`, `$[${index}]`);
  }
  if (lens.truncated) {
    lens.line();
    lens.line(`Showing ${shown.toLocaleString("en-US")} of ${cues.length.toLocaleString("en-US")} cues.`);
  }
  if (parsed.problemCount) {
    lens.line();
    lens.line("## Problems", "$");
    lens.line();
    for (const line of problemLines(problems, parsed.problemCount)) lens.line(`- ${line}`, "$");
  }
  return { markdown: lens.finish(), problems, truncated: lens.truncated, map: lens.map };
}
