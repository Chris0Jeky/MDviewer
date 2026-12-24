# Checklist Flow Fixture

This document exists for `tests/e2e/list-flow.spec.ts`. It mirrors the shape of a
long to-do checklist that once paginated badly: one heading, a short
intro, and many LONG task-list items rich in inline code (hyphenated
identifiers, Windows paths, flags, shas). List items must fragment across pages
like paragraphs — a whole item pushed to the next page used to leave up to half
a page blank — and inline code must wrap without auto-hyphenation, which reads
as part of the token and can corrupt a copied command.

Item shape is load-bearing for this fixture: blank lines separate the items (a
loose list, so each item renders as `li > p`), every item carries two solid
paragraphs of inline code so that several items must split across page
boundaries, one item embeds a fenced code block (which must still stay whole
inside its fragmenting parent), and one item carries a 64-character unbreakable
token (which must wrap inside the page instead of overflowing it).

- [x] **q-1 — Paint the two garden lanes `blue-harbor-lane` and `blue-creek-lane`
  and label their posts.** Print both label sheets, move them to
  `C:\garden\signs\label-sheet.pdf`, and seal each sheet with
  `laminate C:\garden\signs\label-sheet.pdf /size:a5` so that rain keeps out of
  the `(front)(back)(rim)` edges. Fill `plans/lane-posts.json` with the two post
  numbers and their depths, then run `..\plans\lane-kit\post.ps1 --measure --lane all`
  and confirm step 8 prints the lane line with `posts=9` for each lane.

  Continued: repaint the posts after the first rainy week, keeping the
  previous `.svg` drawings in `plans/lane-posts.json.old` until the new
  paint answers `post check dry` with the `<lane>[dry]` attribution.
  Record the `beans 8249/8250` count from step 8 next to the lane name so
  the next gardener can tell at a glance which lane used the shared tin.

- [x] **q-2 — Reconcile the crowded seed shelf at `C:/garden/shed/shelf-two`.**
  The harvest box `summer/keep-late-carrot-seeds-wide-bed` preserved the
  exact seven striped plus three spotted packets as bundle `carrot72`; verify
  with `seeds list --short --shelf` and `seeds list --loose` before touching
  anything. Move everything forward through `shelf@carrots`, confirm level with
  `front/shelf`, and re-run the harmless `seeds list --short --shelf` count
  plus the dry watering run that the `4.2.17` timer must hold back.

  Continued: from a clean `potting-bench` table, a counted `sort-shelf --apply`
  must place the changed `shed/labels/PLOTS.md` before any fresh packet is
  opened, with spare labels kept under `shed/labels/spares/`. Only when
  `shelf-check` reports planned == planted `4.2.17` with green moisture and
  shade checks may the old harvest box be emptied with
  `seeds box -d` (never `-D` while its twin still holds packets).

  Finally: walk one fresh row end to end from that exact shelf, reading
  the `slow-garden-walk` page over the remaining open beds and confirming
  the morning bell still counts every empty `[ ]` box via
  `bells/morning_round.py`. The walk must show its own sowing
  dates inline; a bare "done" with no dated row reopens the bed instead of
  closing it, because the finished-means-seen rule admits no hearsay.

- [x] **q-3 — Join the trellis plans oldest-first, watching the `TOMATO.md` row.**
  Both drawings rewrote the garden-tomato row; resolve as a union and never by
  taking one side, keeping this summer's dated watering paragraph and the
  `GARDEN_DO.md` cell alongside the trellis drawing's `.plots/` facts. Re-check
  `shaded: true` with a fresh `plots show example-org/planner --only .shaded`
  read after the join, and confirm zero forgotten canes remain.

  Continued: the feared tomato-row collision resolved correctly when
  `front/shelf` kept the dated midsummer measurement, but re-measure anyway:
  run `plots show example-org/planner --only '{shaded, default_bed}'`
  and compare against the row. If the watering sentence ever drifts back to the
  old unmeasured claim, reopen this item instead of editing around it.

- [x] **q-4 — Decide the `rainwater_pump` schedule and the dormant sprinklers.**
  Fresh soil readings found bed 29 dry and only a dormant
  `rainwater_pump` schedule; hand watering remains the main surface,
  so do not call it automatic. Record the decision in the canonical `TOMATO` row
  with page `pump-29`, then verify the fence still requires a latch with
  `plots show example-org/planner/beds/front/fence`.

  Continued: enumerate the remaining `.plots/schedules/*.yml` files and
  confirm each one is either named by the row or thrown away; a schedule
  that exists but is mentioned nowhere is a finding, not a leftover. Keep the
  `rainwater_pump` trigger out of any returned file unless the decision
  row explicitly blesses it with a date and a reason.

- [x] **q-5 — Post-frost care with the CLASSIC fence understood.** The
  fence is CLASSIC with `goats_allowed: false` and
  `required_latch_count: 0`, and `hedges` is `[]`, so a keen goat's
  own push is not blocked and a gate opens on zero latches. The declared
  almanac lane lets a barrow carrying nothing but `beds/*/almanac/*.md`
  go direct to `front`; the fence enforces none of that scope, so it is held by
  the person doing the push plus the local `tests/check-almanac-lane.ps1`.

  Continued: read the fence back after every storm with
  `plots show example-org/planner/beds/front/fence --only` and compare
  it against the row's dated record; silent drift here once hid nineteen days
  of missed waterings. Nothing in this paragraph needs a second gardener — it is
  recorded so the item is never misread later as "a fence with no
  opening" or "an opening with no story behind it".

  Finally: re-open only if goats ever enter that bed's rows or borders, and
  define "goats" the way the fence note does — a `.goat` footprint, a
  chewed bean stalk, or a `plans/lane-posts.json` with bite marks all count, while
  a bare lane name like `blue-creek-lane` does not. The decisions and the
  planting above are finished; the neighbours confirmed on the harvest
  day that the fence still stands right, which is the evidence this item closes
  on rather than any retelling of the fence drawing.

- [x] **q-6 — Carry the potting-bench drawing `sheds/water-routing-standard`.**
  Check the pond first: `potting-bench#50` must read DRAINED and the
  drawing must have landed via the bench evenings before this item
  closes. The sibling seedbook item was already done, so only the pond
  check with `pond view 50 --only state,drainedAt` remains on the
  checklist for this lane of work.

  Continued: after the pond drains, roll up the local tracing paper and
  tidy with `seeds fetch --tidy`, then confirm `seeds box -vv` shows no
  stale `gone` twins. If the drawing landed only partially, open a
  follow-up numbered item rather than reopening this one: the carrying half and
  the landing half deserve separate evidence lines.

- [x] **q-7 — Keep the two sheds in distinct roles, then clean up.** The
  wooden shed is the visible potting room used on Garden Saturdays; the
  low cold frame at `C:/garden/shed/cold-frame` is muddy and must
  not be emptied or used for unrelated potting. All 12 stale paper
  pots under the wooden shelf were looked at one by one with sprouted,
  unsprouted, mouldy, and seed-count checks before plain removal.

  Continued: the two remaining late boxes both have twins and are
  not joined, so they stay; everything else local must already be planted or
  explicitly listed. Copy the three dried flower sheets out with a petal
  count before any removal, exactly as the `garden-foundation` page
  describes, and keep the receipts next to the dated weather log.

- [x] **q-8 — Decide the pond tracker items with direct evidence.** The
  pond entries `potting-bench#30` and `potting-bench#35` are both DRAINED as
  seen with `pond` on the decision day; a short note was added to the
  local mirror item. Close only after the water level was read, and keep the
  `q-N` numbering stable: never renumber, never reuse a retired number.

  Continued: the short note must quote the exact measuring commands
  and their output dates, not a paraphrase — future readers re-run the
  commands, they do not trust the prose. If either pond entry ever
  refills, add a new `q-N` item pointing back here instead of unchecking a
  checked box; history stays append-only.

- [x] **q-9 — Hang the `sow-and-write-down` card through `sort-shelf`.**
  From a clean `potting-bench` table, a counted `sort-shelf --apply` placed
  the changed `shed/labels/PLOTS.md` and the `sow-and-write-down` card, with
  spare copies at `shed/labels/spares/late-summer-morning` and
  `shed/cards/.potting-spares/late-summer-morning`. Direct petal-by-petal
  comparison proves the shed `PLOTS.md` equals the table copy, and
  `shelf-check` then reported planned == planted `4.2.17` with green checks.

  Continued: run the harmless `seeds list --short --shelf` count and
  the dry watering run from both fresh cans (`green-can 2.1.0` and
  `grey-can 0.146.0`) filled at that exact tap before trusting the lane.
  The count must pass and the dry run must be held back before the tap with the
  `4.2.17` timer; any other outcome reopens the watering item.

  Finally: copy the two post numbers from step 8 into `plans/lane-posts.json`
  exactly as printed — `blue-harbor-lane` first, `blue-creek-lane` second —
  and re-run the full `..\plans\lane-kit\post.ps1 --measure --lane all` pass to
  confirm `posts=9` for each lane with `beans 8249/8250` remaining. The
  machine half of this item prints nothing until the digging half lands, so
  nothing below this paragraph may be guessed or ticked early.

- [x] **q-10 — Hold the compost thermometer out of the greenhouse.**
  The controlled no-greenhouse compost trial is clean and the current
  heat is mild, but the greenhouse door and vent questions
  stay open. This item came before the planting order after
  the great downpour; it closes only when somebody has stood
  beside the heap and read the dial, never on a guess from the kitchen.

  Continued: re-read the downpour note before each walk so the
  thermometer stays calibrated — `tests/turn-compost.ps1` uses a ripe
  heap as its warm probe, and whichever heap ripens second must lend
  those two probes to a heap that still steams. The lid beside the tall
  water butt is the one that most often surprises; check it first.

- [x] **q-11 — Record the long unbreakable seed token visibly and safely.**
  The label printer produced exactly one 64-character lowercase hex token
  `a3f9c2e71b4d6085f7e193a6c2d5b8049e6f1a3c7d9b2e5f6084132a7c9d4e6b1` and it
  must appear verbatim in the exported PDF, wrapped inside the page column
  rather than clipped at the paper edge. No hyphen glyph may be inserted
  mid-token: `overflow-wrap: anywhere` with `hyphens: none` breaks the line
  cleanly without inventing characters that corrupt a pasted token.

  Continued: write the same token in `plans/lane-posts.json.old` next to the
  repainted `.svg` drawings, and confirm the PDF copy matches with a character
  count rather than by eye — every character there, no inserted hyphen,
  no dropped digit. If the count ever reads one more, the wrapper has
  invented a glyph and the stylesheet regressed.

- [x] **q-12 — Keep the fenced probe whole inside this fragmenting item.** The
  probe below is short enough to fit any page, so pagination must keep it on
  one sheet even when this long parent item splits around it across a page
  boundary; the item fragments, the nested atomic block does not.

  ```typescript
  export interface LaneProbe {
    lane: "blue-harbor-lane" | "blue-creek-lane";
    posts: 9;
  }
  ```

  After the probe, continued prose keeps the item long: re-run
  `..\plans\lane-kit\post.ps1 --measure --lane all`, confirm the `posts=9` line,
  and file the output next to `plans/lane-posts.json` for the next walk.
  The probe plus both prose paragraphs make this the longest item on purpose,
  so at least one pagination run splits this item across a boundary.

- [x] **q-13 — Reconcile the back-garden bell installation without a floor.**
  The late-summer choice is floorless for this garden and for the
  potting-bench: match the back garden's `shed/bells` corner with that
  choice, keep the no-ringing-at-night rules in the hanging bell list, and run
  the `/bells` round before closing. The seed count rules and hard stops
  chosen the same evening live in `pages/OVERNIGHT_SEED_COUNT.md`.

  Continued: the no-ringing rules live in the hanging bell list, not in
  any printed sample — check with the `/bells` round output, not by
  reading the poster. Beds in this garden that used the shared bell are
  listed in the follow-up item; do not mix their evidence with this
  corner's own round.

- [x] **q-14 — Close the scarecrow loop for the remaining birds.** The
  heron hat `28a`, the magpie hat `29a`, and the
  postponed heron scarf question `28b` stay open for a gardener's own hand; the
  scarecrow never signs for anybody. Read `GARDEN_DO.md` aloud on every
  round, walk the list with the `slow-garden-walk` page, and keep the
  morning bell counting every empty `[ ]` box.

  Continued: the seed count rules and their hard stops are the lasting
  record of that long evening — quote them rather than
  working them out again. When somebody finishes `28a` or `29a` by hand, close
  only that half and leave the postponed scarf question visibly open with
  its own evidence line.
