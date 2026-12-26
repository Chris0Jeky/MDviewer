import { describe, expect, it, vi } from "vitest";
import { App } from "../src/app/App";
import { DEFAULT_SETTINGS, SETTINGS_KEY, loadSettings, type Settings } from "../src/app/settings";
import { buildStylesheet } from "../src/paginate/cssBuilder";

describe("App settings updates", () => {
  it("validates patches before notifying listeners, persisting, or rendering", () => {
    localStorage.clear();
    const listener = vi.fn();
    const app = Object.create(App.prototype) as App;
    Object.assign(app, {
      settings: { ...DEFAULT_SETTINGS, paperSize: "letter" },
      settingsListeners: new Set([listener]),
      scheduleRender: vi.fn(),
    });

    app.updateSettings({
      runningHeader: 42, margins: "invalid", fontSizePt: -1, showToc: "yes",
    } as unknown as Partial<Settings>);

    const expected = { ...DEFAULT_SETTINGS, paperSize: "letter" };
    expect(app.settings).toEqual(expected);
    expect(listener).toHaveBeenCalledWith(expected);
    expect(JSON.parse(localStorage.getItem(SETTINGS_KEY)!)).toEqual(expected);
    expect(() => buildStylesheet(app.settings)).not.toThrow();

    app.updateSettings({ runningHeader: "Valid header", margins: "wide" });
    expect(app.settings).toEqual({ ...expected, runningHeader: "Valid header", margins: "wide" });
  });

  const tab = (): App => Object.assign(Object.create(App.prototype) as App, {
    settings: loadSettings(), settingsListeners: new Set(), scheduleRender: vi.fn(),
  });

  it("keeps what another tab saved since this one loaded", () => {
    localStorage.clear();
    const [first, second] = [tab(), tab()];
    second.updateSettings({ screenTheme: "dark", paperSize: "letter" });
    first.updateSettings({ runningHeader: "Draft" });
    expect(loadSettings()).toEqual({ ...DEFAULT_SETTINGS, screenTheme: "dark", paperSize: "letter", runningHeader: "Draft" });
    // The older tab shows what it did; its own choice still wins for the setting it changes.
    expect(first.settings.paperSize).toBe("a4");
    first.updateSettings({ paperSize: "a4" });
    expect(loadSettings()).toMatchObject({ screenTheme: "dark", paperSize: "a4", runningHeader: "Draft" });
  });

  it("saves this tab's settings whole when the stored ones are gone or damaged", () => {
    for (const damage of [() => localStorage.clear(), () => localStorage.setItem(SETTINGS_KEY, "{not json")]) {
      localStorage.clear();
      const app = tab();
      app.updateSettings({ docFont: "sans" });
      damage();
      app.updateSettings({ margins: "wide" });
      expect(loadSettings()).toEqual({ ...DEFAULT_SETTINGS, docFont: "sans", margins: "wide" });
    }
  });
});
