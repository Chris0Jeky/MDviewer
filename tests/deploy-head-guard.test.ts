import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

/**
 * The deploy head guard runs right before the live upload (deploy.yml). These tests run the
 * real script with a stand-in `gh` on PATH, so they prove what the workflow step does.
 */
const SCRIPT = resolve("scripts/deploy-head-guard.mjs");
const THIS = "a".repeat(40);
const NEWER = "b".repeat(40);

const scratch: string[] = [];
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Runs the guard as the workflow does; `gh` prints `head` or fails when `head` is null. */
function runGuard(head: string | null, sha = THIS) {
  const dir = mkdtempSync(join(tmpdir(), "mdviewer-head-guard-"));
  scratch.push(dir);
  const gh = join(dir, "gh");
  writeFileSync(
    gh,
    head === null
      ? "#!/bin/sh\necho 'HTTP 502: Bad Gateway' >&2\nexit 1\n"
      : `#!/bin/sh\n[ "$1 $2 $3 $4" = "api repos/owner/repo/commits/main --jq .sha" ] || exit 9\necho ${head}\n`,
  );
  chmodSync(gh, 0o755);
  const output = join(dir, "output");
  writeFileSync(output, "");
  const result = spawnSync(process.execPath, [SCRIPT], {
    encoding: "utf8",
    env: { PATH: `${dir}:${process.env.PATH ?? ""}`, GITHUB_SHA: sha, REPO: "owner/repo", GITHUB_OUTPUT: output },
  });
  return { status: result.status, stdout: result.stdout, output: readFileSync(output, "utf8") };
}

describe("deploy head guard", () => {
  it("uploads when this commit is still main's head", () => {
    const run = runGuard(THIS);
    expect(run.status).toBe(0);
    expect(run.output).toBe("latest=true\n");
  });

  it("skips with a notice when main has moved past this commit", () => {
    const run = runGuard(NEWER);
    expect(run.status).toBe(0);
    expect(run.output).toBe("latest=false\n");
    expect(run.stdout).toContain(`::notice::Not uploading ${THIS}: main is now at ${NEWER}`);
  });

  it("fails without an upload verdict when main's head cannot be read", () => {
    const run = runGuard(null);
    expect(run.status).toBe(1);
    expect(run.output).toBe("");
    expect(run.stdout).toContain("::error::Deploy head guard: could not read main's head");
  });

  it("fails when the lookup returns something other than a commit", () => {
    const run = runGuard("not-a-sha");
    expect(run.status).toBe(1);
    expect(run.output).toBe("");
  });

  it("rejects a run without a full SHA of its own", () => {
    for (const sha of ["", "abc123"]) {
      const run = runGuard(THIS, sha);
      expect(run.status).toBe(1);
      expect(run.stdout).toContain("not a full commit SHA");
      expect(run.output).toBe("");
    }
  });
});
