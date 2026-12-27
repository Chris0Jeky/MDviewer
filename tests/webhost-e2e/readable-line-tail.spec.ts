import { test, expect, readyReader, writeFile } from "../desktop-e2e/helpers";

test("a bounded log preview can reveal its omitted tail without changing the editor source", async ({ page, browserName }) => {
  // Keep render cost small: 20,000 logical lines, almost all blank, then one unshown marker.
  const name = "bounded.log";
  const source = "FIRST\r\n" + "\n".repeat(19_999) + "TAIL-MARKER";
  const file = { name, mimeType: "text/plain", buffer: Buffer.from(source) };
  if (browserName === "chromium") {
    await writeFile(page, name, file.buffer);
    await page.evaluate(name => { window.__pick = [name]; }, name);
    await page.keyboard.press("Control+o");
  } else {
    const choose = page.waitForEvent("filechooser");
    await page.keyboard.press("Control+o");
    await (await choose).setFiles(file);
  }
  await readyReader(page, name);
  const reader = page.locator("#reader-document");
  await expect(reader).toContainText("Showing 20,000 of 20,001 lines.");
  await expect(reader.locator("pre")).toContainText("FIRST");
  await expect(reader.locator("pre")).not.toContainText("TAIL-MARKER");
  await page.getByRole("button", { name: "Show all", exact: true }).click();
  await expect(reader.locator("pre")).toContainText("TAIL-MARKER");
  await expect(page.getByRole("button", { name: "Show all", exact: true })).toHaveCount(0);
  await page.keyboard.press("Control+e");
  // textarea.value normalises CRLF by browser convention; the full (not the preview) text is editable.
  await expect(page.locator("#reader-edit #editor-input")).toHaveValue(source.replace(/\r\n/g, "\n"));
});
