import {
  MARK_LABELS, applyPatches, carryControl, inversePatches, parseActionable, planChange, relocate, spanValue,
  type Control, type ControlAction, type LinePatch,
} from "../../render/actionable";
import type { PatchResult } from "../native";
import type { ReaderDocument } from "../session";
import { controlKey } from "./controls";

/**
 * Actionable Markdown write-back in the reader (A3; contract "Write-back"). A bound document
 * with no unsaved edits saves at once through the host's line-patch command and offers Undo;
 * anything else changes the open text and is saved with the document (always so in the web
 * build). After an outside change a gesture is re-derived once from the file's current text.
 */
export interface Notice {
  text: string;
  /**
   * `keys` names the shortcut that runs the action too (shown beside it and in aria-keyshortcuts).
   * `focusKey` identifies the control the notice is about: focus returns there if the notice
   * closes while focused.
   */
  action?: { label: string; keys?: string; run(): void };
  focusKey?: string;
  /** The notice closed (dismissed, timed out or replaced): drop any state that belonged to it. */
  onDismiss?(): void;
}

export interface WritebackDeps {
  active(): ReaderDocument | undefined;
  /** What the page shows: the controls on it were drawn from this text, which the document may have left behind. */
  painted(): { id: string; text: string } | null;
  native: { available: boolean; patchDocument(token: string, patches: LinePatch[]): Promise<PatchResult> };
  /** The host saved: adopt its text and binding generation (a later Save would be stale otherwise). */
  adopt(doc: ReaderDocument, text: string, generation: number): boolean;
  /** Apply in memory: the document becomes dirty and is saved with the document. */
  setText(doc: ReaderDocument, text: string): void;
  rerender(): void;
  notice(notice: Notice | null): void;
  report(message: string): void;
}

function describe(control: Control, action: ControlAction): string {
  if (action.kind === "mark") return `Marked ${MARK_LABELS[action.to].toLowerCase()}`;
  if (action.kind === "choice") return control.kind === "choice" && control.state === "x" ? "Cleared the choice" : "Selected";
  if (action.kind === "field") return `Saved ${control.kind === "field" ? control.key : "the field"}`;
  return `Set ${control.kind === "chip" ? control.key : "the value"} to ${action.value}`;
}

function label(control: Control, line: string): string {
  if (control.kind === "field" || control.kind === "chip") return control.key;
  return line.slice(control.span[1] + 1).replace(/<!--.*?-->/g, "").trim().slice(0, 60) || "this item";
}

/** A double click asks for the same twice: the second finds its line as the first left it. */
function alreadyDone(shown: string, now: string, control: Control, action: ControlAction): boolean {
  if (shown.split("\n").length !== now.split("\n").length) return false;
  const current = parseActionable(now).controls.find(item => item.line === control.line && item.kind === control.kind);
  const asked = action.kind === "mark" ? action.to : action.kind !== "choice" ? action.value : spanValue(control) === "x" ? " " : "x";
  return !!current && spanValue(current) === asked;
}

interface LastSave {
  docId: string;
  /** The binding the change was saved through: the same id can name another file later. */
  token: string;
  name: string;
  control: Control;
  line: string;
  before: string;
  after: string;
  action: ControlAction;
  undo: LinePatch[];
}

export function createWriteback(deps: WritebackDeps): {
  change(control: Control, action: ControlAction): Promise<void>;
  /** After an outside change was adopted: did another program put the span back? */
  checkOverwritten(doc: ReaderDocument): void;
  /** The Undo notice went away: an overwrite is no longer reported. */
  forget(): void;
  /** Resolves when no host write is in flight and no click waits for one (Edit waits for it before showing the text). */
  settled(): Promise<void>;
  /** Undo the last saved change while its notice could still offer it (Ctrl+Z in the reader, #335). */
  undoLast(): boolean;
} {
  let last: LastSave | null = null;
  let busy = false;
  let waiting = 0;
  let inFlight: Promise<void> = Promise.resolve();
  let release = (): void => {};
  function begin(): void { busy = true; inFlight = new Promise(resolve => { release = resolve; }); }
  function end(): void { busy = false; release(); }

  async function save(doc: ReaderDocument, patches: LinePatch[]): Promise<PatchResult | null> {
    try { return await deps.native.patchDocument(doc.binding!.token, patches); }
    catch (error) { deps.report(`Could not save the change: ${error instanceof Error ? error.message : String(error)}`); return null; }
  }

  /** Apply again and Undo act only on the file they came from, and never over unsaved edits. */
  function sameFile(doc: ReaderDocument | undefined, saved: LastSave): doc is ReaderDocument {
    return !!doc && doc.id === saved.docId && doc.binding?.token === saved.token;
  }

  async function change(control: Control, action: ControlAction, from?: LastSave): Promise<void> {
    const doc = deps.active();
    if (!doc) return;
    if (from && busy) return;
    const shown = deps.painted(); // as the click saw it: the page may be drawn again while it waits
    // A second click while the first is being written waits for it.
    waiting++;
    try { while (busy) await inFlight; } finally { waiting--; }
    if (!from) {
      if (shown?.id !== doc.id || deps.active()?.id !== doc.id) {
        deps.report("This page is no longer open. Nothing was changed.");
        return;
      }
      const found = carryControl(shown.text, doc.text, control.line, control.kind);
      if (!found) {
        if (!alreadyDone(shown.text, doc.text, control, action)) deps.report("This part of the text has changed since. Nothing was changed; try again.");
        return;
      }
      control = found.control;
    }
    if (from && (!sameFile(doc, from) || doc.dirty)) {
      deps.report(`Could not apply the change again: “${from.name}” is no longer the open, saved document. Nothing was written.`);
      return;
    }
    const lines = doc.text.split(/\r\n?|\n/);
    const line = lines[control.line - 1] ?? "";
    const name = label(control, line);
    let patches: LinePatch[];
    try { patches = planChange(doc.text, parseActionable(doc.text), control, action); }
    catch (error) { deps.report(error instanceof Error ? error.message : String(error)); return; }
    if (!patches.length) return;

    if (!deps.native.available || !doc.binding || doc.dirty) {
      deps.setText(doc, applyPatches(doc.text, patches));
      deps.rerender();
      return;
    }
    begin();
    try {
      let result = await save(doc, patches);
      if (result?.outcome === "unplaced") {
        // The file changed outside. Re-derive once from its current text: only the span the reader
        // saw may change, and only if it still holds the value the reader saw.
        // Of two lines that read the same it could be the other one.
        const twin = !control.id && lines.filter(text => text === line).length > 1;
        const found = relocate(result.text, control, line);
        if (!found || (twin && found.control.line !== control.line) || spanValue(found.control) !== spanValue(control)) {
          deps.report(`Could not save “${name}”: it changed in another program. Nothing was written.`);
          return;
        }
        try { patches = planChange(result.text, found.document, found.control, action); }
        catch (error) { deps.report(error instanceof Error ? error.message : String(error)); return; }
        result = await save(doc, patches);
        if (result?.outcome === "unplaced") {
          deps.report(`Could not save “${name}”: it changed in another program. Nothing was written.`);
          return;
        }
      }
      if (!result) return;
      if (result.outcome === "failed") { deps.report(`Could not save “${name}” (${result.code}). Nothing was written.`); return; }
      if (deps.active()?.id === doc.id && deps.adopt(doc, result.text, result.generation)) deps.rerender();
      const patched = patches.find(patch => patch.line === control.line) ?? patches[0]!;
      last = { docId: doc.id, token: doc.binding!.token, name: doc.name, control, line: patched.replace, before: patched.expect, after: patched.replace, action, undo: inversePatches(patches) };
      const saved = last;
      deps.notice({ text: describe(control, action), action: { label: "Undo", keys: "Ctrl+Z", run: () => { void undo(saved); } }, focusKey: controlKey(control) });
    } finally { end(); }
  }

  async function undo(saved: LastSave): Promise<void> {
    const doc = deps.active();
    if (busy) return;
    if (!sameFile(doc, saved) || doc.dirty) {
      deps.report(`Could not undo: “${saved.name}” has unsaved edits or is no longer open. Nothing was written.`);
      return;
    }
    deps.notice(null);
    begin();
    try {
      const result = await save(doc, saved.undo);
      if (!result) return;
      if (result.outcome === "failed") { deps.report(`Could not undo (${result.code}). Nothing was written.`); return; }
      if (result.outcome !== "saved") { deps.report("Could not undo: the file changed in another program. Nothing was written."); return; }
      if (deps.adopt(doc, result.text, result.generation)) deps.rerender();
      if (last === saved) last = null;
    } finally { end(); }
  }

  function checkOverwritten(doc: ReaderDocument): void {
    const saved = last;
    // Only for the document on screen, so the notice and its action name the file the reader sees.
    if (!saved || !sameFile(doc, saved) || deps.active()?.id !== doc.id) return;
    const lines = doc.text.split(/\r\n?|\n/);
    if (lines.includes(saved.after)) return; // still there
    const found = relocate(doc.text, { ...saved.control, line: saved.control.line }, saved.before);
    if (!found || spanValue(found.control) !== spanValue(saved.control)) return;
    // Another program wrote the old value back while the Undo notice could still show.
    last = null;
    deps.notice({ text: "Another program overwrote this change.", action: { label: "Apply again", run: () => { void change(found.control, saved.action, saved); } }, focusKey: controlKey(found.control) });
  }

  return {
    change, checkOverwritten, forget: () => { last = null; }, settled: async () => { while (busy || waiting) await inFlight; },
    undoLast: () => { if (!last || busy) return false; void undo(last); return true; },
  };
}
