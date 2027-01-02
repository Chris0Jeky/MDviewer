// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { keepPageInOneColumn } from "../src/export/download";

/** A sheet whose content needs `needed` px in a column of 1,000 px, and is 600 px wide while it fits. */
function sheet(needed: number, style = "height:1000px"): { root: HTMLElement; column: HTMLElement } {
  const root = document.createElement("div");
  root.innerHTML = `<div class="pagedjs_page_content" style="${style}"></div>`;
  document.body.append(root);
  const column = root.firstElementChild as HTMLElement;
  Object.defineProperty(column, "clientHeight", { value: 1_000 });
  Object.defineProperty(column, "scrollWidth", { get: () => (parseFloat(column.style.height) >= needed ? 600 : 1_300) });
  return { root, column };
}

describe("the column of a page in Download PDF", () => {
  it.each([
    [1_000, 1], [1_000.02, 1], [1_003, 4], [1_020, 24],
    [5_000, 1], // too wide for another reason
  ])("gets room for content of %i px: %i px more", (needed, room) => {
    const { root, column } = sheet(needed);
    keepPageInOneColumn(root, sheet(0).root);
    expect([column.style.height, column.style.marginBottom]).toEqual([`${1_000 + room}px`, `-${room}px`]);
  });

  it("leaves the notes below where the correction of a shrunk listing has put them", () => {
    const { root, column } = sheet(1_127, "height:1127px;margin-bottom:-127px");
    keepPageInOneColumn(root, sheet(0).root);
    expect([column.style.height, column.style.marginBottom]).toEqual(["1128px", "-128px"]);
  });
});
