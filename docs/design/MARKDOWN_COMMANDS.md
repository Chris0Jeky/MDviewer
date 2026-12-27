# Markdown writing commands (#198)

Current merged qualification: [editor follow-up checkpoint](2026-11-05-editor-followup-checkpoint.md). Earlier local receipts below describe their own source revisions.

## Design and boundaries

The source pane offers a collapsed **Format** disclosure beside Find. Opening it
reveals a labelled group of ordinary keyboard-focusable buttons. Bold, Italic,
Code, Code block, H1–H3, Link, Bullets, Numbers, and Tasks cover common writing
operations without a permanent extra toolbar. Escape closes the group and returns
focus to the source. Ctrl/Command+B, I, and K work only in the source textarea;
they retain their browser/application meanings elsewhere.

The native textarea remains the editing host. There is no added editor framework,
document parser, storage, telemetry, or reader dependency. The source text is the
only input to a command. The formatting panel is screen chrome, outside the
rendered document and paged styles. Opening it does not repaginate or change the
preview. Its bounded, wrapping row scrolls when the pane or window is small.
In a short Split window, an open Find or Format panel temporarily gives source
the available workspace; closing both restores the chosen split. The preview
stays measurable while parked, following the existing Find behavior.

At viewport heights up to 600px, Format temporarily hides the toolbar key legend.
Shortcut titles and `aria-keyshortcuts`, the memory warning and Save remain available.
The 560×420 desktop regression opens Find and Format together and requires at least
60px of source, 30px command targets, reachable controls, stable textarea/page
identity and a measurable parked canvas.

## Command behavior

Offsets and selections use the textarea's UTF-16 coordinates. A command refuses
invalid ranges or a boundary inside a surrogate pair; it never slices an emoji
surrogate pair. Existing text, whitespace, indentation, and blank lines remain
unchanged except for the requested Markdown markers. Backward selections remain
backward unless the command explicitly selects a new placeholder.

| Command | Empty selection | Selected text | Existing formatting |
| --- | --- | --- | --- |
| Bold / Italic | Insert `**text**` / `*text*`; select `text`. | Wrap the text of each nonblank selected line after its prefix (see below), leaving surrounding whitespace and blank lines intact. For a single line, keep its content selected without the surrounding whitespace. Multiline and table-row results select the complete replacement. | A single recognized `*` or `_` span can be removed from either a complete or content selection. Nested bold and italic toggle independently. Escaped, unmatched, intraword underscore, and multiple-span boundaries are refused unchanged. In multiline selections, remove markers when every nonblank segment is one recognized span; otherwise add only missing markers. An ambiguous segment refuses the whole command. |
| Inline code | Insert a code span; select `code`. | A single line uses a backtick delimiter longer than any internal run, with CommonMark padding when required. Keep the original content selected. Multiline selections are refused with guidance to use Code block. | Remove delimiters only when they enclose one complete span with no earlier matching closing run. A complete selection containing multiple code spans is safely wrapped with a longer delimiter, preserving the selected source. A selection across the bodies of separate spans, escaped openers, or partial delimiters is refused. Generated padding is removed only when it matches the span's actual padding; literal all-space content is retained. |
| Code block | Fence the current line; on an empty line, leave the caret between the fences. | Expand to complete affected lines and fence them. Use at least three backticks and a longer run than any existing backticks in the body. Select the body. | Remove a complete selected fenced block, or the matching fence lines immediately surrounding the selected body. Backtick/tilde fences and an opening language tag are recognized. |
| H1 / H2 / H3 | Add or toggle a prefix on the current line; preserve the caret's content offset. | Expand to complete affected lines, preserve indentation and blank lines, and select the result. | Remove the requested level when every nonblank affected line uses it; otherwise replace existing ATX opening prefixes with that level. Trailing text, including optional closing hashes, is retained. |
| Link | Insert `[text](url)`; select `text`. | Wrap a plain single-line label and select `url` for replacement. Multiline selections are refused. | A complete `[label](destination)` selection, or its selected label, unwraps to the label. Destination parentheses are balanced and escaped delimiters are respected before any text is removed. Nested labels, optional titles, angle-delimited destinations, images, escaped openers, incomplete links, and selections across multiple links are refused unchanged. |
| Bullets / Numbers / Tasks | Add or toggle the current line's prefix; retain the caret's content offset. | Expand to complete affected lines; preserve blank lines; select the result. Numbered lists count each level of nesting on its own, from 1 inside each parent item. Nested lines move with their item when its marker gets wider or narrower (see below). | If all affected items have the requested kind, remove their prefixes. Otherwise replace existing bullet, ordered, or task prefixes. Converting mixed lines to Tasks preserves checked items and creates unchecked items for the rest. |

A selection ending exactly at the start of another line does not include that
next line in a line command. An empty line is a valid insertion target. Emphasis,
heading, and list commands leave whitespace-only multiline selections unchanged. Commands transform the
selected source without trying to infer surrounding fenced code context, except for the
list commands below; the user chooses the source to format.

Bold and Italic go after what the line opens with, at any nesting: quote markers,
list markers, task and other boxes, footnote labels, alert kinds, heading hashes.
A heading's closing hashes and `{#id}` stay outside too. Rules, heading underlines,
callout fences and `[[toc]]` have no text and are left alone. In a table (a row
that belongs to a delimiter row) each selected cell is styled by itself and the
delimiter row is skipped; a pipe outside a table is ordinary text. A selection that
holds a code or math fence line is refused, because markers there would end the
block. Toggling off looks in the same places.

The list commands read nesting from indentation: a line at or past the column where
an item's content starts belongs to that item. Its own paragraphs and code are not
turned into items: a `- name` inside a fenced block of an item is code, and keeps its
text and its place in the block, also when the selection starts inside that block. When
nothing but such code is selected, it is formatted like any other lines. When a marker changes width, everything inside the item moves by
the same number of columns, including nested lines below the selection, so a
`- parent` that becomes `1. parent` keeps its children. An indent made with tabs
stays as it is while it still reaches the new content column, unless other lines of
the same item had to move. Blank lines of code whose fence stayed at a tab stay too. Only the indentation up to the item's content is replaced:
a tab after it belongs to the text, as in Go code or a Makefile, and stays a tab.
Removing prefixes moves nothing.

### Tab and Shift+Tab

With several lines selected, Tab adds one tab in front of every line that has text,
and Shift+Tab takes one step off: a tab, or as many spaces as the least indented of
the indented lines has, at most four. Deeper lines therefore keep their level where
the lines indent alike. Where some use tabs and others fewer than four spaces, a tab
is still one step and comes off whole, so a deeper line can end up level with the
others. Each is one Undo entry and leaves the same lines selected. A selection that
ends at the start of a line does not include that line.

With no selection, or one inside a line, Tab inserts a tab and Shift+Tab leaves the
source. Shift+Tab also leaves it when none of the selected lines is indented, so
pressing it again always gets a keyboard user out.

Inline toggles use conservative source recognizers, not a complete Markdown
parser. Ambiguous selections produce no edit and no Undo entry. The refusal
opens the Format disclosure with an accurate explanation while retaining source
focus and selection; multiline code/link guidance is reserved for multiline
selections.

Bold, Italic, and Link also refuse a new wrapper when an odd trailing backslash
would escape its closing marker. Emphasis checks the content boundary before
surrounding whitespace on every selected line; one unsafe segment refuses the
whole multiline operation. Even backslash runs remain supported. A trailing
backslash remains valid inside inline code, where it does not escape a backtick.
Bold and Italic also refuse a placeholder at a collapsed caret after an odd
backslash run, which would escape the new opening marker.

Emphasis checks the opening and closing delimiter runs against the surrounding
Unicode code points before adding or removing markers. The checks use Markdown's
whitespace, punctuation, and symbol categories, including astral characters and
underscore's intraword restrictions. A punctuation selection that would stay
literal, such as the hyphen in `foo-bar`, is refused; literal existing markers
such as `foo**-**bar` are not removed. An active opposite-width marker at a
selected edge must belong to one recognized span before another style can be
added. Balanced nested styles and escaped literal edge markers remain supported.
An escaped multi-marker run remains ambiguous because only its first marker is
escaped; the remaining markers can consume part of an outer delimiter. Single
escaped interior markers remain supported. An interior opposite-width run that
can only open or only close is also refused; recognized nested boundaries and
literal runs that flank content on both sides remain supported.
Each trimmed multiline segment must pass these checks before any edit occurs.

Link insertion immediately after an unescaped `!` is refused because the result
would be an image. An escaped `\!` remains a valid link context; the existing
complete-link and selected-label toggle rules are unchanged.

## Transaction and ownership contract

`MarkdownCommands.ts` is a pure transformation from source, selection, and command
to one replacement range plus the desired final selection. `EditorFormatting.ts`
owns disclosure, shortcut handling, a polite refusal status, and cancellation of
pending UI work. It calls `Editor.replaceRange`; it never assigns textarea values.

`replaceRange` retains its existing document identity, edit revision, exact value,
selection revision/direction, focus, composition, abort, attachment, readonly,
disabled, inert, and UTF-8 admission checks. Its optional final selection is
validated before admission and applied synchronously after the one native
`insertText` transaction. The final selection also requires the same textarea,
expected value/revision, source focus, and untouched native insertion caret. The
revision check counts the input events belonging to the native command, because
a multiline insertion may produce more than one event. Re-entrant host callbacks
and nested commands invalidate that count's ownership. The manual fallback owns
one exact Event instance; another listener's synthetic edit-away-and-back cannot
be counted as part of that command, even after the host callback returns. A
re-entrant document switch, edit, or selection change cannot receive an old
command's selection. The first typed-document adoption is the sole ownership
transition allowed to keep that native editing host.

Accepted commands use one native undo entry in supported browser engines. The
existing manual fallback remains for engines without textarea `insertText`; that
fallback cannot supply native history. No synthetic input event or value assignment
is added on the native path; each browser's actual native input events retain their
existing notification behavior. A real document switch
continues to replace the textarea, separating its native undo history even for
equal names and equal contents. Formatting rebinds to the new input and aborts
its old operation. Closing the disclosure also cancels a pending command.

## Implementation plan and validation

1. Add and unit-test the pure transformations, including templates, toggles,
   mixed multiline selections, backtick collision avoidance, Unicode, direction,
   line boundaries, and refused ranges.
2. Add the compact disclosure and source-only shortcuts; integrate it with the
   existing replacement seam and document-switch/destroy lifecycle.
3. Verify admission, IME, passive/switch ownership, stale confirmations, observer
   re-entrancy, placeholder selections, refusal atomicity, and single/multiple
   native input-event sequences without an extra synthetic notification.
4. Exercise the production bundle in real browsers: every command's native Undo,
   consecutive Undo entries, first-command adoption, multiline toggle Undo,
   document switches, keyboard focus, narrow/short geometry, authored headings
   whose IDs match panel names, unchanged preview when opening controls, and print exclusion. The existing reader/layout and
   editor ownership suites remain regression gates.

Local execution uses the installed locked Firefox engine with
`MOZ_DISABLE_CONTENT_SANDBOX=1`, required by this container's user namespace
restriction. Exact locked Chromium coverage is delegated to repository CI; a
local environment restriction is not evidence that Chromium passed.

### Historical isolated local verification

Feature code commit `019cff9a735fcdb3851c105cfe2ca58c551a2052` passes typecheck,
lint, all **908 unit tests**, the clean production build including source/license
notices, and **25 production Firefox tests without retries**. The browser run
includes the 17 formatting cases plus existing native-edit ownership and Find
regressions. The authored-heading test first failed against the unscoped styles
because the preview became hidden with both panels closed; it passes after the
styles and parking selectors are scoped to the actual editor children.

This isolated result did not establish Chromium, native Windows or final combined
qualification. Those later receipts are in the linked follow-up checkpoint.
