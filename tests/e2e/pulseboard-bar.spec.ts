import { readFileSync } from "node:fs";
import { test, expect } from "@playwright/test";

const SDK_SOURCE = readFileSync("public/pulseboard.js", "utf8");

/**
 * The preview pane marks itself as the SDK's scroll source: since SDK 3.2 the
 * SDK measures page.engaged scroll depth on [data-pulseboard-scroll] instead of
 * the full-height window (which always read about 100%). If this attribute is
 * ever lost, engagement depth silently goes wrong again with no other test failing.
 */
test("the preview pane carries data-pulseboard-scroll for SDK engagement", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.locator("#canvas")).toHaveAttribute(
    "data-pulseboard-scroll",
    "",
  );
});

/**
 * The documented content-blocker opt-out (README "How to turn it off") must leave
 * MDviewer working unchanged: when /pulseboard.js never loads, the SDK can't run
 * its own placeholder release, so the script's onerror fallback releases it and
 * #app keeps the full viewport height instead of a dead 2.5rem strip.
 */
test("a blocked SDK releases the bar placeholder and keeps full-height #app", async ({
  page,
}) => {
  await page.route("**/pulseboard.js", (route) => route.abort());
  await page.goto("/");
  await expect(page.locator("[data-pulseboard-bar]")).toBeHidden();
  await expect(page.locator("#empty-state")).toBeVisible();
  const viewport = page.viewportSize()!;
  const appHeight = await page
    .locator("#app")
    .evaluate((el) => (el as HTMLElement).offsetHeight);
  expect(appHeight).toBeGreaterThanOrEqual(viewport.height - 1);
});

/**
 * The skip link is the first child of <body>, so the first Tab exposes the bypass
 * control even when the production bar inserts focusable buttons into the
 * placeholder. The SDK is inert off-origin, so this simulates its buttons.
 */
test("skip link precedes simulated bar buttons in tab order", async ({ page }) => {
  await page.goto("/");
  await page.locator("[data-pulseboard-bar]").evaluate((el) => {
    el.removeAttribute("hidden");
    (el as HTMLElement).style.minHeight = "2.5rem";
    el.innerHTML = `<button type="button">Choose</button><button type="button">OK</button>`;
  });
  // Start from a known unfocused state: the app may focus a control after boot.
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.keyboard.press("Tab");
  await expect(page.locator(".skip-link")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.locator("[data-pulseboard-bar] button").first()).toBeFocused();
});

/**
 * The Beta pill renders inline in the session strip ([data-pulseboard-slot]) instead of
 * floating bottom-left over the editor and the page chip. The SDK is inert off-origin, so
 * this simulates its pill and panel exactly as it appends them (element.style, no classes
 * of ours) and checks the host CSS places them in the strip, in view, and out of print.
 */
test("the Beta pill and panel render inside the session strip, never over the canvas", async ({ page }) => {
  await page.goto("/");
  const slot = page.locator(".workspace-session [data-pulseboard-slot]");
  await expect(slot).toHaveCount(1);
  expect(await slot.evaluate((el) => el.childElementCount)).toBe(0);
  await slot.evaluate((el) => {
    const pill = document.createElement("button");
    pill.className = "pb-pill";
    pill.type = "button";
    pill.textContent = "Beta";
    const panel = document.createElement("div");
    panel.className = "pb-panel";
    Object.assign(panel.style, { maxWidth: "320px", marginTop: "6px", padding: "10px 12px" });
    panel.textContent = "Beta — choose what MDviewer may collect.";
    el.append(pill, panel);
  });
  const strip = await page.locator(".workspace-session").boundingBox();
  const pill = await page.locator(".pb-pill").boundingBox();
  const panel = await page.locator(".pb-panel").boundingBox();
  const canvas = await page.locator("#canvas").boundingBox();
  expect(pill && strip && pill.y >= strip.y && pill.y + pill.height <= strip.y + strip.height).toBe(true);
  // The panel wraps onto its own row inside the strip, below the pill, above the canvas.
  expect(panel && pill && panel.y >= pill.y + pill.height).toBe(true);
  expect(panel && strip && panel.y + panel.height <= strip.y + strip.height + 0.5).toBe(true);
  expect(panel && canvas && panel.y + panel.height <= canvas.y + 0.5).toBe(true);
  await page.emulateMedia({ media: "print" });
  await expect(page.locator(".pb-pill")).toBeHidden();
  await expect(page.locator(".pb-panel")).toBeHidden();
});

/**
 * The vendored SDK is inert on localhost and under automation, so serve its real code on its
 * registered production origin through routes. This exercises the actual consent panel:
 * OK collapses to the inline Beta button, the button reopens the panel, and Escape closes it
 * and returns focus to the button.
 */
test("the real SDK privacy panel closes on Escape and returns focus to the Beta button", async ({
  page,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(Navigator.prototype, "webdriver", {
      configurable: true,
      get: () => false,
    });
  });
  await page.route("https://mdviewer-c9r.pages.dev/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/") {
      await route.fulfill({
        contentType: "text/html",
        body: '<!doctype html><html><body><div data-pulseboard-bar></div><div data-pulseboard-slot></div><script defer src="/pulseboard.js"></script></body></html>',
      });
    } else if (path === "/pulseboard.js") {
      await route.fulfill({ contentType: "application/javascript", body: SDK_SOURCE });
    } else {
      await route.abort();
    }
  });
  await page.route(
    "https://pulseboard-observatory.commit-atlas.workers.dev/**",
    (route) => route.fulfill({ contentType: "application/json", body: '{"v":1,"region":"other"}' }),
  );
  await page.goto("https://mdviewer-c9r.pages.dev/");

  const bar = page.locator("[data-pulseboard-bar]");
  await bar.getByRole("button", { name: "OK", exact: true }).click();
  const pill = page.locator("[data-pulseboard-slot] .pb-pill");
  await expect(pill).toBeVisible();
  await expect(pill).toBeFocused();
  await expect(pill).toHaveAttribute("aria-expanded", "false");

  await pill.click();
  const panel = page.locator("[data-pulseboard-slot] .pb-panel");
  await expect(panel).toBeVisible();
  await expect(pill).toHaveAttribute("aria-expanded", "true");
  await expect(panel.locator("input").first()).toBeFocused();

  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  await expect(pill).toHaveAttribute("aria-expanded", "false");
  await expect(pill).toBeFocused();
});
