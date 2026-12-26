// @vitest-environment node
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

/**
 * The deploy freshness check runs right before the live upload (deploy.yml): the workflow looks
 * up main's head and passes it, with this run's commit, to scripts/deploy-is-head.sh. These tests
 * run that script exactly as the step does.
 */
const SCRIPT = resolve("scripts/deploy-is-head.sh");
const THIS = "a".repeat(40);
const NEWER = "b".repeat(40);

const scratch: string[] = [];
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function check(head: string, sha = THIS) {
  const dir = mkdtempSync(join(tmpdir(), "mdviewer-is-head-"));
  scratch.push(dir);
  const output = join(dir, "output");
  writeFileSync(output, "");
  const result = spawnSync("bash", [SCRIPT, head, sha], {
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", GITHUB_OUTPUT: output },
  });
  return { status: result.status, stdout: result.stdout, output: readFileSync(output, "utf8") };
}

describe("deploy-is-head.sh", () => {
  it("uploads when this commit is main's head", () => {
    const run = check(THIS);
    expect(run.status).toBe(0);
    expect(run.output).toBe("latest=true\n");
  });

  it("skips with a notice when main has moved past this commit", () => {
    const run = check(NEWER);
    expect(run.status).toBe(0);
    expect(run.output).toBe("latest=false\n");
    expect(run.stdout).toContain(`::notice::Not uploading ${THIS}: main is now at ${NEWER}`);
  });

  it("fails with no verdict when the head lookup failed (empty head)", () => {
    const run = check("");
    expect(run.status).toBe(1);
    expect(run.output).toBe("");
    expect(run.stdout).toContain("::error::Could not read main's head");
  });

  it("fails with no verdict when the lookup returned something other than a commit", () => {
    const run = check("Not Found");
    expect(run.status).toBe(1);
    expect(run.output).toBe("");
  });

  it("fails with no verdict when this run's own SHA is missing or short", () => {
    for (const sha of ["", "abc123"]) {
      const run = check(THIS, sha);
      expect(run.status).toBe(1);
      expect(run.output).toBe("");
      expect(run.stdout).toContain("not a full SHA");
    }
  });
});
