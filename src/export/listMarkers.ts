/**
 * html2canvas-pro 2.6 draws a list marker itself, always at the left edge of its item. In a
 * right-to-left list that is the far end of the line, so the disposable clone gets the marker as
 * ordinary text where the browser has it, right of the item, and the renderer's own is switched off.
 */
const BULLETS: Record<string, string> = { disc: "•", circle: "◦", square: "▪" };

export function paintRtlListMarkers(sheet: HTMLElement): void {
  const view = sheet.ownerDocument.defaultView;
  if (!view) return;
  for (const item of sheet.querySelectorAll<HTMLElement>("li")) {
    const style = view.getComputedStyle(item);
    if (style.direction !== "rtl" || style.display !== "list-item" || style.listStylePosition === "inside") continue;
    const type = style.listStyleType;
    // Paged.js numbered every item of an ordered list before it split the list over the pages.
    const number = item.getAttribute("value") ?? item.dataset.itemNum;
    const label = BULLETS[type] ?? (type === "decimal" && number ? `${number}.` : undefined);
    if (!label) continue; // no marker, or a kind only the renderer can count
    const marker = sheet.ownerDocument.createElement("span");
    marker.dataset.rasterListMarker = "";
    marker.setAttribute("aria-hidden", "true");
    marker.textContent = `${label} `;
    marker.style.cssText = "position:absolute;display:block;width:max-content;margin:0;padding:0;border:0;white-space:pre;text-indent:0;left:0;top:0;";
    item.append(marker);
    const box = item.getBoundingClientRect();
    const drawn = marker.getBoundingClientRect(); // measured at its origin, whatever that is
    marker.style.left = `${box.right - drawn.left}px`;
    marker.style.top = `${box.top + (parseFloat(style.paddingTop) || 0) - drawn.top}px`;
    item.style.setProperty("list-style-type", "none", "important");
  }
}
