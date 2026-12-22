import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// Static guards for the Windows QA scripts (docs/WINDOWS_DESKTOP.md, "Protect the owner's state").
// The behaviour itself is tested on Windows by scripts/qa/test-qa-account.ps1 in the Windows
// Desktop workflow; these keep the two properties visible on every platform's unit run.
const qa = (name: string): string => readFileSync(join(__dirname, "..", "scripts", "qa", name), "utf8");
const code = (text: string): string => text.split(/\r?\n/).filter(line => !line.trimStart().startsWith("#")).join("\n");

describe("Windows QA scripts", () => {
  it("take the profile, user name and app-data path from the account, never from the environment", () => {
    // A process on the owner's account could point these variables at a folder holding a QA
    // marker, pass the guard, and let run-all.ps1 clear the owner's library.
    for (const name of ["qa-account.ps1", "run-all.ps1"]) {
      expect(code(qa(name)), name).not.toMatch(/\$env:(USERPROFILE|USERNAME|LOCALAPPDATA)\b/i);
    }
    const guard = code(qa("qa-account.ps1"));
    expect(guard).toContain("[Environment]::UserName");
    expect(guard).toContain("SpecialFolder]::UserProfile");
    expect(guard).toContain("SpecialFolder]::LocalApplicationData");
    expect(code(qa("run-all.ps1"))).toContain("$appData = Get-QaAppDataPath");
  });

  it("refuse outside the QA account before any launch, and fail with a non-zero exit", () => {
    for (const name of ["writeback-check.ps1", "edit-check.ps1", "data-check.ps1"]) {
      const text = code(qa(name));
      const guard = text.indexOf("Assert-QaAccount");
      expect(guard, name).toBeGreaterThan(0);
      expect(guard, name).toBeLessThan(text.indexOf("Start-Process"));
      // A printed `visible=False` or `file_unchanged=False` alone read as a pass in run-all.ps1.
      expect(text, name).toMatch(/if \(\$failures\.Count\) \{ "CHECK_FAILED: [^"]*"; exit 1 \}/);
      // A window that stays open fails the check, and a check that passes says so with exit 0.
      expect(text, name).toContain("if (-not (Close-QaApp $p)) { $failures.Add('the window stayed open') }");
      expect(text.trimEnd().endsWith("exit 0"), name).toBe(true);
    }
  });

  it("stop on any error, and refuse with exit 5 when the guard itself cannot run", () => {
    // Without Stop, a qa-account.ps1 that failed to load left Assert-QaAccount undefined: the call
    // printed an error and the script went on to launch the app on the owner's account.
    for (const name of ["run-all.ps1", "writeback-check.ps1", "edit-check.ps1", "data-check.ps1"]) {
      const text = code(qa(name));
      const stop = text.indexOf("$ErrorActionPreference = 'Stop'");
      const guard = text.indexOf("try { . (Join-Path $PSScriptRoot 'qa-account.ps1'); Assert-QaAccount }");
      expect(stop, name).toBeGreaterThan(0);
      expect(guard, name).toBeGreaterThan(stop);
      // Only the parameter block comes before them.
      expect(text.slice(0, stop).trim(), name).toMatch(/^param\(.*\)$/);
      expect(text.slice(0, stop).trim().split(/\r?\n/), name).toHaveLength(1);
      expect(text.slice(guard).split(/\r?\n/)[1], name).toMatch(/^catch \{ 'NOT_QA_ACCOUNT'; .*exit 5 \}$/);
    }
  });

  it("crash tests refuse any account that is not thrown away, before they touch the app's data", () => {
    const script = readFileSync(join(__dirname, "..", "scripts", "desktop-crash-recovery.mjs"), "utf8");
    // The token's user name and the known folder, never variables a process on the owner's account could set.
    expect(script).toContain("userInfo().username");
    expect(script).not.toMatch(/env\.(USERPROFILE|USERNAME|LOCALAPPDATA)\b/);
    // The refusal really ends the script, and so does a link on the way to the folder.
    expect(script).toMatch(/if \(!allowed \|\| !account\.data\) \{\s+console\.error\([^\n]+\);\s+process\.exit\(5\);\s+\}/);
    expect(script).toContain("Get-QaReparsePoint (Join-Path (Get-QaAppDataPath) 'recovery')");
    expect(script).toMatch(/if \(account\.link\) \{\s+console\.error\([^\n]+\);\s+process\.exit\(5\);\s+\}/);
    const guard = script.indexOf("const appData = throwAwayAppData();");
    expect(guard).toBeGreaterThan(0);
    for (const use of ["rmSync(", "writeFileSync(", "spawn(exe"]) expect(script.indexOf(use), use).toBeGreaterThan(guard);
  });

  it("the uninstall test refuses any account that is not thrown away before it installs or deletes", () => {
    const script = code(readFileSync(join(__dirname, "..", "scripts", "test-desktop-uninstall.ps1"), "utf8"));
    expect(script).toContain("[Environment]::UserName");
    expect(script).not.toMatch(/\$env:(USERPROFILE|USERNAME|LOCALAPPDATA)\b/i);
    expect(script).toMatch(/^if \(-not \$throwAway\) \{ [^\n]*; exit 5 \}$/m);
    expect(script).toMatch(/^if \(Get-QaReparsePoint \(Join-Path \(Get-QaAppDataPath\) 'recovery'\)\) \{ [^\n]*; exit 5 \}$/m);
    const guard = script.indexOf("if (Get-QaReparsePoint");
    expect(guard).toBeGreaterThan(script.indexOf("catch { $throwAway = $false }"));
    for (const use of ["Start-Process", "WriteAllText", "Remove-Item"]) expect(script.indexOf(use), use).toBeGreaterThan(guard);
  });

  it("hold on a CRLF checkout", () => {
    // Git on Windows can check these files out with CRLF line endings; the order checks must still read them.
    for (const name of ["run-all.ps1", "data-check.ps1"]) {
      const text = code(qa(name).replace(/\r?\n/g, "\r\n"));
      expect(text.split("\n").some(line => line.endsWith("\r")), name).toBe(false);
      expect(text, name).toMatch(/^catch \{ 'NOT_QA_ACCOUNT'; .*exit 5 \}$/m);
    }
  });

  it("run-all checks the account before it reads or deletes anything", () => {
    const text = code(qa("run-all.ps1"));
    const guard = text.indexOf("Assert-QaAccount");
    for (const step of ["Get-Process", "OUTSTANDING_BACKUP", "Get-ChildItem", "Remove-Item", "Directory]::Delete", "Copy-Item"]) {
      const at = text.indexOf(step);
      expect(at, step).toBeGreaterThan(guard);
    }
  });

  it("run-all refuses junctions and links before any delete, and opens only fixture names", () => {
    const text = code(qa("run-all.ps1"));
    // A junction from a QA folder to the owner's would make a delete follow it.
    expect(text).toContain("Get-QaReparsePoint $appData");
    expect(text).toContain("Get-QaReparsePoint $live");
    expect(text).toContain("Get-QaReparsePoint $work");
    expect(text).toContain("Get-QaReparsePoint $path");
    expect(text).toContain("Get-QaReparsePoint (Doc $name)");
    // Fixtures are checked before the copy and the copies before any is opened.
    const source = text.indexOf("Get-StagingProblem $source");
    const copy = text.indexOf("Copy-Item -LiteralPath $source");
    const copies = text.indexOf("Get-StagingProblem $work");
    const firstCheck = text.indexOf("Invoke-Check \"writeback");
    expect(source).toBeGreaterThan(0);
    expect(copy).toBeGreaterThan(source);
    expect(copies).toBeGreaterThan(copy);
    expect(firstCheck).toBeGreaterThan(copies);
    // A linked work folder found mid-run exits 6, not an escaped error (exit 1).
    expect(text).not.toMatch(/throw 'REPARSE_POINT/);
    // Every delete names its path literally ($work can hold wildcard characters).
    expect(text).not.toMatch(/Remove-Item(?! -LiteralPath)/);
    expect(text).not.toMatch(/Copy-Item(?! -LiteralPath)/);
    // Extra arguments are plain names inside native-check/, never paths.
    expect(text).toContain("GetInvalidFileNameChars()");
    const guard = code(qa("qa-account.ps1"));
    expect(guard).toContain("function Get-QaReparsePoint");
    expect(guard).toContain("[IO.FileAttributes]::ReparsePoint");
  });
});
