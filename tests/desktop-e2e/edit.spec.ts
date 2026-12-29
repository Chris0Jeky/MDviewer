import { installFakeHost, fakeCalls } from "./fakeHost";
import { test, expect, documentTabs, openFiles, readyReader, selectDocument } from "./helpers";

declare global {
  interface Window { __redraw: Promise<number> }
}

/** Edit (S5): the source editor beside the live reader, patched block by block as you type. */
const NOTES = ["# Notes", "", "First paragraph.", "", "```ts", "const kept = 1;", "```", "", "Last paragraph.", ""].join("\n");
const edit = (page: import("@playwright/test").Page) => page.locator("#reader-edit #editor-input");

test("Ctrl+E edits the open document beside the reader and typing patches only changed blocks", async ({ page, audit }) => {
  await openFiles(page, [{ name: "notes.md", text: NOTES }, { name: "other.md", text: "# Other\n\nSecond file.\n" }]);
  await readyReader(page, "Notes");
  const doc = page.locator("#reader-document");
  const code = await doc.locator(".reader-code").elementHandle();
  await page.keyboard.press("Control+e");
  await expect(edit(page)).toBeFocused();
  await expect(edit(page)).toHaveValue(NOTES);
  await expect(page.getByRole("button", { name: "Edit", exact: true })).toHaveAttribute("aria-pressed", "true");

  // Type into the first paragraph: the paragraph changes, the highlighted code block is the same node.
  await edit(page).evaluate(input => { (input as HTMLTextAreaElement).setSelectionRange(25, 25); });
  await page.keyboard.type(" Typed here");
  await expect(doc.locator("p").first()).toHaveText("First paragraph. Typed here");
  expect(await doc.locator(".reader-code").evaluate((node, old) => node === old, code)).toBe(true);
  await expect(documentTabs(page)).toHaveText(["notes.md, unsaved changes", "other.md"]);

  // Switching documents shows the other source; switching back keeps the edit.
  await selectDocument(page, "other.md");
  await readyReader(page, "Other");
  await expect(edit(page)).toHaveValue("# Other\n\nSecond file.\n");
  await selectDocument(page, "notes.md, unsaved changes");
  await readyReader(page, "Notes");
  await expect(edit(page)).toHaveValue(NOTES.replace("First paragraph.", "First paragraph. Typed here"));

  // Ctrl+E hides Edit and returns to reading; nothing paginated was loaded.
  await edit(page).focus();
  await page.keyboard.press("Control+e");
  await expect(page.locator("#reader-edit")).toBeHidden();
  await expect(doc).toBeFocused();
  expect(audit.requests.filter(url => /pagedjs|\/assets\/(?:workspace|App)[^/]*\.js$/i.test(url))).toEqual([]);
});

test("an earlier source edit leaves focus on the unchanged reader copy button", async ({ page }) => {
  await openFiles(page, [{ name: "notes.md", text: NOTES }]);
  await readyReader(page, "Notes");
  const button = page.locator("#reader-document .reader-code button").first();
  await expect(button).toBeVisible();
  await page.keyboard.press("Control+e");
  await expect(edit(page)).toBeFocused();
  // Type the edit, then move focus to the reader before the debounced repaint lands.
  // Keep both actions in one task so even a slow CI runner tests the same sequence.
  await edit(page).evaluate((input, value) => {
    (input as HTMLTextAreaElement).value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    document.querySelector<HTMLButtonElement>("#reader-document .reader-code button")!.focus();
  }, NOTES.replace("First paragraph.", "Revised paragraph."));
  await expect(page.locator("#reader-document p").first()).toHaveText("Revised paragraph.");
  await expect(button).toBeFocused();
});

test("source redraw preserves a selection inside an unchanged following paragraph", async ({ page }) => {
  await openFiles(page, [{ name: "notes.md", text: NOTES }]);
  await readyReader(page, "Notes");
  await page.keyboard.press("Control+e");
  await expect(edit(page)).toBeFocused();
  await edit(page).evaluate((input, value) => {
    (input as HTMLTextAreaElement).value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    const text = document.querySelector("#reader-document p:last-of-type")!.firstChild!;
    window.getSelection()!.setBaseAndExtent(text, 0, text, 4);
  }, NOTES.replace("First paragraph.", "Revised paragraph."));
  await expect(page.locator("#reader-document p").first()).toHaveText("Revised paragraph.");
  expect(await page.evaluate(() => window.getSelection()?.toString())).toBe("Last");
});

test("undo history survives hiding and showing Edit", async ({ page }) => {
  await openFiles(page, [{ name: "notes.md", text: NOTES }]);
  await readyReader(page, "Notes");
  await page.keyboard.press("Control+e");
  await expect(edit(page)).toBeFocused();
  await page.keyboard.press("Control+End");
  await page.keyboard.type("\nAdded.");
  await expect(page.locator("#reader-document p").last()).toHaveText("Added.");
  await page.keyboard.press("Control+e");
  await expect(page.locator("#reader-edit")).toBeHidden();
  await page.keyboard.press("Control+e");
  await expect(edit(page)).toBeFocused();
  // Native undo still holds the typing (the browser decides how much one step removes).
  const typed = `${NOTES}\nAdded.`;
  await page.keyboard.press("Control+z");
  await expect.poll(() => edit(page).inputValue()).not.toBe(typed);
  expect(typed.startsWith(await edit(page).inputValue())).toBe(true);
  for (let step = 0; step < 8 && (await edit(page).inputValue()) !== NOTES; step++) await page.keyboard.press("Control+z");
  await expect(edit(page)).toHaveValue(NOTES);
  await expect(page.locator("#reader-document p").last()).toHaveText("Last paragraph.");
});

test("Find and Format work in Edit, and their shortcuts belong to the source", async ({ page }) => {
  await openFiles(page, [{ name: "notes.md", text: NOTES }]);
  await readyReader(page, "Notes");
  await page.keyboard.press("Control+e");
  await expect(edit(page)).toBeFocused();
  await page.keyboard.press("Control+f");
  const query = page.getByRole("searchbox", { name: "Find in Markdown" });
  await expect(query).toBeFocused();
  await page.keyboard.insertText("paragraph");
  await expect(page.locator(".editor-search-status")).toHaveText("1 of 2 matches");
  await query.press("Escape");
  await expect(edit(page)).toBeFocused();
  // Ctrl+B bolds the selection here (it toggles the panel only outside the source).
  await edit(page).evaluate(input => { (input as HTMLTextAreaElement).setSelectionRange(9, 14); });
  await page.keyboard.press("Control+b");
  await expect(edit(page)).toHaveValue(NOTES.replace("First paragraph.", "**First** paragraph."));
  await expect(page.locator("#shell-panel")).toBeHidden();
  await expect(page.locator("#reader-document strong")).toHaveText("First");
});

test("patched diagrams keep distinct SVG ids", async ({ page }) => {
  const source = ["# Diagrams", "", "```mermaid", "flowchart LR", "  A --> B", "```", "", "Between.", "", "```mermaid", "flowchart LR", "  C --> D", "```", ""].join("\n");
  await openFiles(page, [{ name: "diagrams.md", text: source }]);
  await readyReader(page, "Diagrams");
  const doc = page.locator("#reader-document");
  await expect(doc.locator("figure svg")).toHaveCount(2);
  const first = await doc.locator("figure").first().elementHandle();
  await page.keyboard.press("Control+e");
  await expect(edit(page)).toBeFocused();
  // Change the second diagram: the first figure is kept, the second re-rendered.
  await edit(page).evaluate(input => {
    const area = input as HTMLTextAreaElement;
    const at = area.value.indexOf("C --> D");
    area.setSelectionRange(at, at + "C --> D".length);
  });
  await page.keyboard.insertText("C --> E");
  await expect(doc.locator("figure").nth(1)).toContainText("E");
  expect(await doc.locator("figure").first().evaluate((node, old) => node === old, first)).toBe(true);
  const ids = await doc.locator("figure svg").evaluateAll(svgs => svgs.map(svg => svg.id));
  expect(ids).toHaveLength(2);
  expect(new Set(ids).size).toBe(2);
});

test.describe("notepad behaviours in Edit", () => {
  test("Find includes Replace, and both change only the source", async ({ page }) => {
    await page.keyboard.press("Control+n");
    await expect(edit(page)).toBeFocused();
    await page.keyboard.insertText("# Plan\n\nOld word, old word.\n");
    await page.keyboard.press("Control+h");
    await page.getByRole("searchbox", { name: "Find in Markdown" }).fill("old word");
    await page.getByRole("textbox", { name: "Replace with", exact: true }).fill("new word");
    await page.getByRole("button", { name: "Replace all", exact: true }).click();
    await expect(edit(page)).toHaveValue("# Plan\n\nnew word, new word.\n");
    await expect(page.locator("#reader-document p")).toHaveText("new word, new word.");
  });

  test("closing a tab or the window with unsaved text asks first", async ({ page }) => {
    await page.keyboard.press("Control+n");
    await expect(edit(page)).toBeFocused();
    await page.keyboard.insertText("Keep me");
    await expect(documentTabs(page)).toHaveText(["Untitled.md, unsaved changes"]);
    const asked: string[] = [];
    page.once("dialog", dialog => { asked.push(dialog.message()); void dialog.dismiss(); });
    await page.keyboard.press("Control+w");
    await expect.poll(() => asked).toEqual(["Discard unsaved edits to Untitled.md?"]);
    await expect(documentTabs(page)).toHaveText(["Untitled.md, unsaved changes"]);
    await expect(edit(page)).toHaveValue("Keep me");
    // The window: the page refuses to unload while text is unsaved.
    const unload = new Promise<string>(resolve => page.once("dialog", dialog => { resolve(dialog.type()); void dialog.dismiss(); }));
    await page.close({ runBeforeUnload: true });
    expect(await unload).toBe("beforeunload");
  });

  test("the divider drags, by pointer and keyboard, and keeps the ratio", async ({ page }) => {
    await page.setViewportSize({ width: 1200, height: 700 });
    await openFiles(page, [{ name: "notes.md", text: NOTES }]);
    await readyReader(page, "Notes");
    await page.keyboard.press("Control+e");
    const divider = page.getByRole("separator", { name: "Resize the source and preview panes" });
    await expect(divider).toBeVisible();
    const before = (await page.locator("#reader-edit").boundingBox())!.width;
    const grip = (await divider.boundingBox())!;
    await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
    await page.mouse.down();
    await page.mouse.move(grip.x + grip.width / 2 + 200, grip.y + grip.height / 2, { steps: 5 });
    await page.mouse.up();
    const dragged = (await page.locator("#reader-edit").boundingBox())!.width;
    expect(dragged).toBeGreaterThan(before + 150);
    await divider.focus();
    await page.keyboard.press("ArrowLeft");
    expect((await page.locator("#reader-edit").boundingBox())!.width).toBeLessThan(dragged);
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem("mdviewer.settings.v1")!).splitRatio)).toBeGreaterThan(0.5);
    // Stacked (narrow) layout: no side-by-side divider to drag.
    await page.setViewportSize({ width: 600, height: 700 });
    await expect(divider).toBeHidden();
    await page.setViewportSize({ width: 1200, height: 700 });
    await expect(divider).toBeVisible();
    await edit(page).focus();
    await page.keyboard.press("Control+e");
    await expect(divider).toBeHidden();
  });

  test("a checkbox clicked in the preview while editing changes the source in memory", async ({ page }) => {
    await openFiles(page, [{ name: "tasks.md", text: "# Tasks\n\n- [ ] Write the plan\n" }]);
    await readyReader(page, "Tasks");
    await page.keyboard.press("Control+e");
    await expect(edit(page)).toBeFocused();
    await page.locator("#reader-document").getByRole("checkbox", { name: /Write the plan/ }).click();
    await expect(edit(page)).toHaveValue("# Tasks\n\n- [x] Write the plan\n");
    await expect(documentTabs(page)).toHaveText(["tasks.md, unsaved changes"]);
  });

  test("the reader follows the caret when it moves by click or keyboard", async ({ page }) => {
    const long = ["# Top", "", ...Array.from({ length: 80 }, (_, index) => `Paragraph ${index + 1}.\n`), "## Bottom", ""].join("\n");
    await openFiles(page, [{ name: "long.md", text: long }]);
    await readyReader(page, "Top");
    await page.keyboard.press("Control+e");
    await expect(edit(page)).toBeFocused();
    await expect(page.locator("#reader-document h2")).not.toBeInViewport();
    await page.keyboard.press("Control+End");
    await expect(page.locator("#reader-document h2")).toBeInViewport();
    await page.keyboard.press("Control+Home");
    await expect(page.locator("#reader-document h1")).toBeInViewport();
  });
});

test("Ctrl+S on an untitled note in the Windows app opens Save As and binds the file", async ({ page }) => {
  // The shared faked host (fakeHost.ts): Save As answers as the native dialog would.
  await installFakeHost(page, { saveAs: { name: "plan.md", dir: "C:/notes" } });
  await page.goto("/desktop.html");
  await page.keyboard.press("Control+n");
  await expect(edit(page)).toBeFocused();
  await page.keyboard.insertText("# Plan\n");
  await page.keyboard.press("Control+s");
  await expect.poll(async () => (await fakeCalls(page)).filter(cmd => cmd.startsWith("save_document"))).toEqual(["save_document_as"]);
  await expect(documentTabs(page)).toHaveText(["plan.md"]);
  await expect(page.locator("#reader-status")).toContainText("C:/notes/plan.md");
});

test("a file opened while Save As moves its tab to another file gets a tab of its own", async ({ page }) => {
  await installFakeHost(page, { pending: [["a.md", "# A\n"]], saveAs: { name: "moved.md", dir: "C:/notes" }, holdSaveAs: true });
  await page.goto("/desktop.html");
  await readyReader(page, "A");
  await page.keyboard.press("Control+Shift+s");
  await expect.poll(() => fakeCalls(page)).toContain("save_document_as");
  await page.evaluate(() => window.__fake.forward([["a.md", "# A\n"]]));
  await expect(documentTabs(page)).toHaveText(["a.md (1 of 2)", "a.md (2 of 2)"]);
  await page.evaluate(() => window.__fake.closeDialog());
  await expect(documentTabs(page)).toHaveText(["moved.md", "a.md"]);
});

test("after a canceled Save As, opening the file again shows its tab", async ({ page }) => {
  await installFakeHost(page, { pending: [["a.md", "# A\n"], ["b.md", "# B\n"]] });
  await page.goto("/desktop.html");
  await expect(documentTabs(page)).toHaveText(["a.md", "b.md"]);
  await selectDocument(page, "a.md");
  await page.keyboard.press("Control+Shift+s");
  await expect.poll(() => fakeCalls(page)).toContain("save_document_as");
  await selectDocument(page, "b.md");
  await page.evaluate(() => window.__fake.forward([["a.md", "# A\n"]]));
  await expect(documentTabs(page).filter({ hasText: "a.md" })).toHaveAttribute("aria-selected", "true");
  await expect(documentTabs(page)).toHaveText(["a.md", "b.md"]);
});

test("after a slow redraw the reader waits longer before the next one, per document", async ({ page }) => {
  await openFiles(page, [{ name: "slow.md", text: NOTES }, { name: "other.md", text: `# Other\n\n${"Second file.\n\n".repeat(200)}` }]);
  await readyReader(page, "Notes");
  await page.keyboard.press("Control+e");
  await expect(edit(page)).toBeFocused();
  await page.keyboard.press("Control+End");
  // Every redraw marks its end: make it as slow as a very large document's.
  await page.evaluate(() => {
    const mark = performance.mark.bind(performance);
    performance.mark = (name, options) => {
      if (name === "mdv:reader-rich" && document.title.includes("slow.md")) {
        for (const end = performance.now() + 1_500; performance.now() < end;) { /* busy */ }
      }
      return mark(name, options);
    };
  });
  /** Type one letter at the end and measure from the edit to the redraw that shows it. */
  const redrawAfter = async (key: string): Promise<number> => {
    await page.evaluate(letter => {
      const reader = document.querySelector("#reader-document")!;
      const input = document.querySelector("#reader-edit #editor-input")!;
      window.__redraw = new Promise<number>(done => {
        let typedAt = 0;
        input.addEventListener("input", () => { typedAt = performance.now(); }, { once: true });
        const seen = new MutationObserver(() => {
          if (!typedAt || !reader.textContent!.includes(letter)) return;
          seen.disconnect();
          done(performance.now() - typedAt);
        });
        seen.observe(reader, { childList: true, subtree: true, characterData: true });
      });
    }, key);
    await page.keyboard.type(key);
    return page.evaluate(() => window.__redraw);
  };
  await redrawAfter("Q");
  await expect(page.locator("#reader-document")).toHaveAttribute("aria-busy", "false");
  await page.waitForTimeout(2_000); // the slow redraw ends
  expect(await redrawAfter("Z")).toBeGreaterThan(1_450);
  // Another document has not been slow.
  await selectDocument(page, "other.md");
  await readyReader(page, "Other");
  await edit(page).focus();
  await page.keyboard.press("Control+End");
  expect(await redrawAfter("X")).toBeLessThan(1_450);
  // Its own redraw does not make the slow one forget.
  await selectDocument(page, "slow.md");
  await readyReader(page, "Notes");
  await edit(page).focus();
  await page.keyboard.press("Control+End");
  expect(await redrawAfter("J")).toBeGreaterThan(1_450);
  // Leaving a document with a redraw still due: the next one stays where the reader scrolls it.
  await expect(page.locator("#reader-document")).toHaveAttribute("aria-busy", "false");
  await page.keyboard.type("K");
  await selectDocument(page, "other.md");
  await readyReader(page, "Other");
  const scroll = page.locator("#reader-scroll");
  await scroll.evaluate(element => { element.scrollTop = 500; });
  await page.waitForTimeout(3_000);
  expect(await scroll.evaluate(element => element.scrollTop)).toBe(500);
  await selectDocument(page, "slow.md");
  await expect(page.locator("#reader-document")).toContainText("K");
  // The same when the redraw is already under way: switch in the moment its text appears.
  await expect(page.locator("#reader-document")).toHaveAttribute("aria-busy", "false");
  await edit(page).focus();
  await page.evaluate(() => {
    const reader = document.querySelector("#reader-document")!;
    const seen = new MutationObserver(() => {
      if (!reader.textContent!.includes("W")) return;
      seen.disconnect();
      [...document.querySelectorAll<HTMLElement>('#shell-tabs [role="tab"]')].find(tab => tab.textContent!.includes("other.md"))!.click();
    });
    seen.observe(reader, { childList: true, subtree: true, characterData: true });
  });
  await page.keyboard.type("W");
  await readyReader(page, "Other");
  await page.waitForTimeout(2_000);
  expect(await scroll.evaluate(element => element.scrollTop)).toBe(500);
});
