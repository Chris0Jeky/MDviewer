// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  SCAN_DIRS, SCAN_FILES, SCAN_TIME, SCAN_TIME_MS, imageType, isAgentData, isAgentFile, isDeviceName, isMarkdownName, isScanned,
  isSkippedFolder, isTemplate, resolveReference, withMarkdownExtension,
} from "../src/desktop/hosts/paths";

/** The browser host's folder rules (web parity W4), mirroring `assets.rs` and `library.rs`. */
const doc = ["docs", "guide", "intro.md"];

describe("resolveReference: assets::resolve inside the granted folder", () => {
  it("resolves relative paths, imports, separators, encoding, ./ and ../, and drops fragments and queries", () => {
    expect(resolveReference(doc, "next.md")).toEqual(["docs", "guide", "next.md"]);
    expect(resolveReference(doc, "./a/b.md#part")).toEqual(["docs", "guide", "a", "b.md"]);
    expect(resolveReference(doc, "../other.md?x=1")).toEqual(["docs", "other.md"]);
    expect(resolveReference(doc, "@CLAUDE.md")).toEqual(["docs", "guide", "CLAUDE.md"]);
    expect(resolveReference(doc, "..\\..\\README.md")).toEqual(["README.md"]);
    expect(resolveReference(doc, "my%20notes.md")).toEqual(["docs", "guide", "my notes.md"]);
    expect(resolveReference(doc, "img//pic.png")).toEqual(["docs", "guide", "img", "pic.png"]);
  });

  it("never climbs above the granted folder", () => {
    expect(resolveReference(doc, "../../../outside.md")).toBeNull();
    expect(resolveReference(["top.md"], "../x.md")).toBeNull();
    expect(resolveReference(doc, "../../..")).toBeNull();
  });

  it("refuses URLs, drive and rooted forms, control characters, bad encoding and empty references", () => {
    for (const bad of ["https://example.com/x.md", "C:\\x.md", "c:x.md", "/etc/passwd", "\\\\server\\share\\x.md", "%2Fetc%2Fpasswd",
      "%5C%5Cserver%5Cx.md", "a%3Ab.md", "x%00.md", "%E0%A4%A", "bad%FF.md", "bad%C2%85.md", "bad\u0085.md", "", "   ", "#only", "@", "?q"]) {
      expect(resolveReference(doc, bad), bad).toBeNull();
    }
  });

  it("decodes valid percent escapes strictly like percent_decode_str and keeps literal percent signs", () => {
    expect(resolveReference(doc, "100% done.md")).toEqual(["docs", "guide", "100% done.md"]);
    expect(resolveReference(doc, "notes%ZZ.md")).toEqual(["docs", "guide", "notes%ZZ.md"]);
    expect(resolveReference(doc, "100%25.md")).toEqual(["docs", "guide", "100%.md"]);
    expect(resolveReference(doc, "note.")).toEqual(["docs", "guide", "note."]);
    expect(resolveReference(doc, "caf%C3%A9.md")).toEqual(["docs", "guide", "café.md"]);
    expect(resolveReference(doc, "%2e%2e/%2e%2e/%2e%2e/x.md")).toBeNull();
    expect(resolveReference(doc, "%2e%2e/other.md")).toEqual(["docs", "other.md"]);
  });

  it("refuses the native Windows device, ADS and C1-control cases", () => {
    for (const bad of ["CON.md", "NUL.png", "NUL .png", "img/COM1 .png", "LPT³.md", "COM¹.png", "conout$.json", "a.md:evil.json", "a.md:x.md"]) {
      expect(resolveReference(doc, bad), bad).toBeNull();
    }
    for (const name of [
      "NUL", "nul.md", "NUL .png", "COM1.md", "com9", "COM0.txt", "LPT³.md", "COM¹.png", "CONIN$", "conout$.json", "AUX . md",
    ]) {
      expect(isDeviceName(name), name).toBe(true);
    }
    for (const name of ["NULL.md", "COM10.md", "COM.md", "LPT⁴.md", "notes.md", "CONSOLE.md", "a NUL.md"]) {
      expect(isDeviceName(name), name).toBe(false);
    }
    expect([SCAN_DIRS, SCAN_FILES, SCAN_TIME_MS, SCAN_TIME]).toEqual([10_000, 5_000, 5_000, 5_000]);
  });
});

describe("link targets, images and the scan", () => {
  it("adds .md to a wiki name and opens Markdown targets only", () => {
    expect(withMarkdownExtension(["docs", "Plan"])).toEqual(["docs", "Plan.md"]);
    expect(withMarkdownExtension(["notes.markdown"])).toEqual(["notes.markdown"]);
    // Rust `Path::extension()`: a trailing dot is an empty extension (Some("")), a leading dot is none.
    expect(withMarkdownExtension(["docs", "note."])).toEqual(["docs", "note."]);
    expect(withMarkdownExtension(["foo.."])).toEqual(["foo.."]);
    expect(withMarkdownExtension([".md"])).toEqual([".md.md"]);
    expect(["a.md", "B.MARKDOWN"].map(isMarkdownName)).toEqual([true, true]);
    expect(["a.json", "a.txt", "md", ".md", "note."].map(isMarkdownName)).toEqual([false, false, false, false, false]);
    expect(isSkippedFolder(["worktrees"], ".claude")).toBe(true);
    expect(isSkippedFolder(["worktrees"], ".CLAUDE")).toBe(true);
    expect(isSkippedFolder(["worktrees"], "proj")).toBe(false);
    expect(isSkippedFolder(["worktrees"])).toBe(false);
    expect(isSkippedFolder(["a", "worktrees"], ".claude")).toBe(false);
  });

  it("knows the image types and nothing else", () => {
    expect(["a.png", "b.JPG", "c.jpeg", "d.gif", "e.webp", "f.svg"].map(imageType))
      .toEqual(["image/png", "image/jpeg", "image/jpeg", "image/gif", "image/webp", "image/svg+xml"]);
    expect(["a.bmp", "a.html", "png"].map(imageType)).toEqual([null, null, null]);
  });

  it("skips build and dependency folders and the worktree checkouts, and keeps dot-folders", () => {
    for (const skip of [["node_modules"], ["a", ".git"], ["target"], ["dist"], ["build"], [".venv"], [".claude", "worktrees"]]) {
      expect(isSkippedFolder(skip), skip.join("/")).toBe(true);
    }
    for (const keep of [[".claude"], ["docs", "worktrees"], ["src"], [".codex"]]) expect(isSkippedFolder(keep), keep.join("/")).toBe(false);
  });

  it("lists Markdown and agent data, never credential stores", () => {
    expect(isScanned(["docs", "a.md"])).toBe(true);
    expect(isScanned([".claude", "settings.json"])).toBe(true);
    expect(isScanned([".mcp.json"])).toBe(true);
    expect(isScanned(["src", "data.json"])).toBe(false);
    expect(isScanned(["sub", ".mcp.json"])).toBe(false);
    expect(isAgentData([".claude", "credentials.json"])).toBe(false);
    expect(isAgentData([".codex", "auth.json"])).toBe(false);
    expect(isAgentData([".agent-harness", "tier.json"])).toBe(true);
    expect(isScanned([".claude", "hooks", "guard.py"])).toBe(true);
    expect(isAgentData([".codex", "scripts", "run.ts"])).toBe(true);
    expect(isAgentData([".claude", "notes.diff"])).toBe(true);
    expect(isAgentData([".claude", "config.xml"])).toBe(true);
    expect(isAgentData([".codex", "demo.srt"])).toBe(true);
    expect(isAgentData([".agent-harness", "demo.vtt"])).toBe(true);
    expect(isAgentData([".claude", "analysis.ipynb"])).toBe(true);
    expect(isAgentData([".claude", "notes.ini"])).toBe(true);
    expect(isAgentData([".claude", "app.properties"])).toBe(true);
    expect(isAgentData([".claude", ".env"])).toBe(false);
    expect(isAgentData([".claude", "notes.svg"])).toBe(false);
    expect(isAgentData(["src", "index.ts"])).toBe(false);
  });

  it("marks agent files and templates as the native scan does", () => {
    expect(["CLAUDE.md", "AGENTS.md", "x/SKILL.md", "MEMORY.md", "HUMAN_TODO.md", "ACTION_ITEMS.md", "ORCHESTRATOR.md"]
      .map(path => isAgentFile(path.split("/")))).toEqual([true, true, true, true, true, true, true]);
    expect(isAgentFile([".claude", "agents", "reviewer.md"])).toBe(true);
    expect(isAgentFile(["memory", "note.md"])).toBe(true);
    expect(isAgentFile(["docs", "readme.md"])).toBe(false);
    expect(isTemplate(["templates", "Meeting.md"])).toBe(true);
    expect(isTemplate(["Templates", "x.markdown"])).toBe(true);
    expect(isTemplate(["templates", "deep", "x.md"])).toBe(false);
    expect(isTemplate(["docs", "templates", "x.md"])).toBe(false);
    expect(isTemplate(["templates", "x.json"])).toBe(false);
  });
});
