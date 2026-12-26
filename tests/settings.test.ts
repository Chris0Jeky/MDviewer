import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  DEFAULT_SETTINGS,
  MARGIN_MM,
  SETTINGS_KEY,
  SPLIT_RATIO_MAX,
  SPLIT_RATIO_MIN,
  VIEW_MODES,
  clampSplitRatio,
  loadSettings,
  migrateSettings,
  saveSettings,
  type Settings,
} from "../src/app/settings";

describe("settings: defaults and constants", () => {
  it("DEFAULT_SETTINGS has schemaVersion 1 and the documented baseline", () => {
    expect(DEFAULT_SETTINGS.schemaVersion).toBe(1);
    expect(DEFAULT_SETTINGS.paperSize).toBe("a4");
    expect(DEFAULT_SETTINGS.margins).toBe("normal");
    expect(DEFAULT_SETTINGS.codeTheme).toBe("github");
    expect(DEFAULT_SETTINGS.docFont).toBe("serif");
    expect(DEFAULT_SETTINGS.fontSizePt).toBe(11);
    expect(DEFAULT_SETTINGS.showToc).toBe(true);
    expect(DEFAULT_SETTINGS.showPageNumbers).toBe(true);
    // BUG-9: the title-page convention became a setting rather than a hardcoded
    // `@page :first` rule. `true` is the default so existing documents are unchanged.
    expect(DEFAULT_SETTINGS.titlePage).toBe(true);
    expect(DEFAULT_SETTINGS.runningHeader).toBe("");
    expect(DEFAULT_SETTINGS.showLineNumbers).toBe(false);
    expect(DEFAULT_SETTINGS.zoom).toBe("fit");
    // The workspace opens with both panes visible: editing is a first-class path,
    // not a mode the user has to discover.
    expect(DEFAULT_SETTINGS.viewMode).toBe("split");
    expect(DEFAULT_SETTINGS.splitRatio).toBeGreaterThanOrEqual(SPLIT_RATIO_MIN);
    expect(DEFAULT_SETTINGS.splitRatio).toBeLessThanOrEqual(SPLIT_RATIO_MAX);
  });

  it("VIEW_MODES lists exactly the three workspace layouts", () => {
    expect([...VIEW_MODES]).toEqual(["editor", "split", "preview"]);
  });

  it("MARGIN_MM maps the three presets to millimetres", () => {
    expect(MARGIN_MM.narrow).toBeCloseTo(12.7, 5);
    expect(MARGIN_MM.normal).toBe(20);
    expect(MARGIN_MM.wide).toBe(30);
  });
});

describe("settings: migrateSettings", () => {
  it("returns a fresh defaults copy for non-object input", () => {
    for (const bad of [null, undefined, 42, "x", true, []] as unknown[]) {
      const out = migrateSettings(bad);
      expect(out).toEqual(DEFAULT_SETTINGS);
    }
  });

  it("does not return the DEFAULT_SETTINGS reference (no shared mutable state)", () => {
    const a = migrateSettings(null);
    const b = migrateSettings(null);
    expect(a).not.toBe(DEFAULT_SETTINGS);
    expect(a).not.toBe(b);
    a.fontSizePt = 13;
    expect(DEFAULT_SETTINGS.fontSizePt).toBe(11);
    expect(b.fontSizePt).toBe(11);
  });

  it("merges partial objects over the defaults", () => {
    const out = migrateSettings({ codeTheme: "nord", showLineNumbers: true });
    expect(out.codeTheme).toBe("nord");
    expect(out.showLineNumbers).toBe(true);
    // untouched fields stay at default
    expect(out.paperSize).toBe(DEFAULT_SETTINGS.paperSize);
    expect(out.docFont).toBe(DEFAULT_SETTINGS.docFont);
  });

  it("preserves all known Settings fields when extra keys are present", () => {
    // The merge spreads the raw object over defaults; the contract that matters is
    // that every documented Settings field is present and valid afterwards (extra,
    // unknown keys are harmless and ignored by consumers that read typed fields).
    const out = migrateSettings({ codeTheme: "one", bogus: "ignored", x: 1 });
    expect(out.codeTheme).toBe("one");
    for (const key of Object.keys(DEFAULT_SETTINGS) as Array<keyof typeof DEFAULT_SETTINGS>) {
      expect(out[key], `field ${key} present`).not.toBeUndefined();
    }
    expect(out.schemaVersion).toBe(1);
  });

  it("always pins schemaVersion to 1 even if the stored value is wrong", () => {
    const out = migrateSettings({ schemaVersion: 99 } as unknown);
    expect(out.schemaVersion).toBe(1);
  });

  it("upgrades a pre-editor settings blob to the split workspace", () => {
    // A store written before the editor existed has neither field; the user should
    // land in the new default layout rather than an undefined one.
    const out = migrateSettings({ schemaVersion: 1, codeTheme: "nord", zoom: "fit" });
    expect(out.viewMode).toBe("split");
    expect(out.splitRatio).toBe(DEFAULT_SETTINGS.splitRatio);
  });

  it("keeps a valid persisted layout", () => {
    const out = migrateSettings({ viewMode: "editor", splitRatio: 0.66 });
    expect(out.viewMode).toBe("editor");
    expect(out.splitRatio).toBe(0.66);
  });

  it("rejects an unknown view mode instead of writing it into the DOM", () => {
    for (const bad of ["", "both", "EDITOR", 3, null, {}] as unknown[]) {
      expect(migrateSettings({ viewMode: bad }).viewMode).toBe(DEFAULT_SETTINGS.viewMode);
    }
  });

  it("clamps a corrupt split ratio so a pane can never be stranded off-screen", () => {
    expect(migrateSettings({ splitRatio: 0 }).splitRatio).toBe(SPLIT_RATIO_MIN);
    expect(migrateSettings({ splitRatio: 1 }).splitRatio).toBe(SPLIT_RATIO_MAX);
    expect(migrateSettings({ splitRatio: -12 }).splitRatio).toBe(SPLIT_RATIO_MIN);
    for (const bad of [NaN, Infinity, "wide", null, {}] as unknown[]) {
      expect(migrateSettings({ splitRatio: bad }).splitRatio).toBe(DEFAULT_SETTINGS.splitRatio);
    }
  });

  it("remembers a closed layout panel, and opens it for an older or damaged store", () => {
    expect(migrateSettings({ layoutOpen: false }).layoutOpen).toBe(false);
    for (const bad of [undefined, "no", 0, null] as unknown[]) expect(migrateSettings({ layoutOpen: bad }).layoutOpen).toBe(true);
  });

  it("keeps the reader's text size within reach of its commands, and the default for a damaged one", () => {
    expect(migrateSettings({ readerTextSize: 21 }).readerTextSize).toBe(21);
    expect([500, -3].map(readerTextSize => migrateSettings({ readerTextSize }).readerTextSize)).toEqual([26, 13]);
    for (const bad of [undefined, "20", NaN, null] as unknown[]) expect(migrateSettings({ readerTextSize: bad }).readerTextSize).toBe(17);
  });

  // BUG-9: titlePage drives a CSS branch in buildStylesheet, so it is validated rather
  // than spread — a truthy non-boolean must not reach the stylesheet builder.
  it("defaults titlePage to true for a store written before the setting existed", () => {
    expect(migrateSettings({ schemaVersion: 1, codeTheme: "nord" }).titlePage).toBe(true);
  });

  it("keeps an explicitly persisted titlePage value in both directions", () => {
    expect(migrateSettings({ titlePage: false }).titlePage).toBe(false);
    expect(migrateSettings({ titlePage: true }).titlePage).toBe(true);
  });

  it("rejects a non-boolean titlePage instead of coercing it", () => {
    for (const bad of ["false", 0, 1, null, {}, []] as unknown[]) {
      expect(migrateSettings({ titlePage: bad }).titlePage).toBe(DEFAULT_SETTINGS.titlePage);
    }
  });
});

describe("settings: clampSplitRatio", () => {
  it("passes through values inside the range", () => {
    expect(clampSplitRatio(0.5)).toBe(0.5);
    expect(clampSplitRatio(SPLIT_RATIO_MIN)).toBe(SPLIT_RATIO_MIN);
    expect(clampSplitRatio(SPLIT_RATIO_MAX)).toBe(SPLIT_RATIO_MAX);
  });

  it("falls back to the default for anything non-numeric", () => {
    expect(clampSplitRatio(undefined)).toBe(DEFAULT_SETTINGS.splitRatio);
    expect(clampSplitRatio("x")).toBe(DEFAULT_SETTINGS.splitRatio);
  });
});

describe("settings: load/save round-trip", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it("loadSettings returns defaults when storage is empty", () => {
    expect(loadSettings()).toEqual(DEFAULT_SETTINGS);
  });

  it("saveSettings writes JSON under the v1 key that loadSettings reads back", () => {
    const custom: Settings = {
      ...DEFAULT_SETTINGS,
      paperSize: "letter",
      margins: "wide",
      codeTheme: "catppuccin",
      runningHeader: "My Paper",
      showLineNumbers: true,
      zoom: 0.5,
    };
    saveSettings(custom);

    const raw = localStorage.getItem(SETTINGS_KEY);
    expect(raw).toBeTypeOf("string");
    expect(JSON.parse(raw as string).paperSize).toBe("letter");

    const loaded = loadSettings();
    expect(loaded).toEqual(custom);
  });

  it("loadSettings tolerates corrupt JSON and returns defaults", () => {
    localStorage.setItem(SETTINGS_KEY, "{ this is : not json ");
    expect(loadSettings()).toEqual(DEFAULT_SETTINGS);
  });

  it("loadSettings merges a partial stored object over the defaults", () => {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ docFont: "slab" }));
    const loaded = loadSettings();
    expect(loaded.docFont).toBe("slab");
    expect(loaded.fontSizePt).toBe(DEFAULT_SETTINGS.fontSizePt);
    expect(loaded.schemaVersion).toBe(1);
  });

  it("loadSettings never throws when localStorage.getItem throws (private mode)", () => {
    const spy = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("denied", "SecurityError");
    });
    expect(() => loadSettings()).not.toThrow();
    expect(loadSettings()).toEqual(DEFAULT_SETTINGS);
    spy.mockRestore();
  });

  it("saveSettings never throws when localStorage.setItem throws (quota / private mode)", () => {
    const spy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("quota", "QuotaExceededError");
    });
    expect(() => saveSettings(DEFAULT_SETTINGS)).not.toThrow();
    spy.mockRestore();
  });
});
