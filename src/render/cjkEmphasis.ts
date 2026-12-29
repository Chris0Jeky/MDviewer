/**
 * Bold and struck text beside Chinese, Japanese and Korean. Markdown decides by the spaces and signs around a `**`
 * whether it opens or closes, and those languages write none between words: in `**重要：**请` or `한국어 **강조(중요)**입니다`
 * the closing `**` stands between a sign and a letter, closed nothing, and all four asterisks showed. Beside such a
 * letter or sign, a sign no longer counts against it. This is the rule of the "Markdown CJK-friendly" proposal.
 *
 * It is not GitHub's: there, too, the asterisks show.
 *
 * Only for two marks or more: a single `*` in such text is often a multiplication, as in `3*（4*5）`.
 */

import type { MarkdownIt } from "markdown-it";

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Bopomofo}\u3001-\u303f\uff01-\uffee]/u;
/** What no mark opens before or closes after: a space, the start or end of the text, and the slash of a path pattern. */
const BARRED = /^[\s/]?$/;

export function cjkEmphasis(md: MarkdownIt): void {
  md.inline.State = class extends md.inline.State {
    override scanDelims(start: number, canSplitWord: boolean): ReturnType<InstanceType<MarkdownIt["inline"]["State"]>["scanDelims"]> {
      const found = super.scanDelims(start, canSplitWord);
      if (!canSplitWord || found.length < 2 || (found.can_open && found.can_close)) return found;
      const end = start + found.length;
      const before = /.?$/u.exec(this.src.slice(Math.max(start - 2, 0), start))![0];
      const after = /^.?/u.exec(this.src.slice(end, Math.min(end + 2, this.posMax)))![0];
      if (!CJK.test(before) && !CJK.test(after)) return found;
      return {
        can_open: found.can_open || !BARRED.test(after),
        can_close: found.can_close || !BARRED.test(before),
        length: found.length,
      };
    }
  };
}
