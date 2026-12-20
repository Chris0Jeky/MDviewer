import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// Static guards for the Windows QA scripts (docs/WINDOWS_DESKTOP.md, "Protect the owner's state").
// The behaviour itself is tested on Windows by scripts/qa/test-qa-account.ps1 in the Windows
// Desktop workflow; these keep the two properties visible on every platform's unit run.
const qa = (name: string): string => readFileSync(join(__dirname, "..", "scripts", "qa", name), "utf8");
const code = (text: string): string => text.split("\n").filter(line => !line.trimStart().startsWith("#")).join("\n");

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
    }
  });
});
