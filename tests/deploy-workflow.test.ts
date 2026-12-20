import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

/**
 * Owner decision 2026-12-20: every push to main deploys automatically. These checks pin the
 * trigger and the locks that keep that safe: live uploads come from main only, through the
 * `production` environment, never overlapping, and never from a commit that main has moved past.
 */
interface Step {
  name?: string;
  id?: string;
  if?: string;
  run?: string;
}

interface Job {
  if?: string;
  environment?: string;
  steps?: Step[];
}

const workflow = parse(readFileSync(".github/workflows/deploy.yml", "utf8")) as {
  on: {
    push?: Record<string, unknown> & { branches?: string[]; paths?: string[] };
    workflow_dispatch?: { inputs?: Record<string, Record<string, unknown>> };
  };
  concurrency: { group: string; "cancel-in-progress": boolean };
  jobs: Record<string, Job>;
};

/** GitHub's `paths` rule for the globs used here: the last matching pattern wins. */
function deploys(file: string): boolean {
  let included = false;
  for (const raw of workflow.on.push?.paths ?? []) {
    const negated = raw.startsWith("!");
    const glob = negated ? raw.slice(1) : raw;
    const source = glob
      .split("**")
      .map((part) => part.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*"))
      .join(".*");
    if (new RegExp(`^${source}$`).test(file)) included = !negated;
  }
  return included;
}

function liveJob(): Job {
  const live = Object.values(workflow.jobs).filter((job) => job.environment === "production");
  expect(live).toHaveLength(1);
  return live[0]!;
}

function step(name: RegExp): { step: Step; index: number } {
  const steps = liveJob().steps ?? [];
  const index = steps.findIndex((s) => name.test(s.name ?? ""));
  if (index < 0) throw new Error(`no live step matches ${name}`);
  return { step: steps[index]!, index };
}

describe("deploy workflow (automatic promotion from main)", () => {
  it("is triggered only by pushes to main and manual dispatch (no tags, PRs or schedules)", () => {
    expect(Object.keys(workflow.on).sort()).toEqual(["push", "workflow_dispatch"]);
    expect(workflow.on.push).toEqual({
      branches: ["main"],
      paths: ["**", "!docs/**", "!autodoc/**", "!*.md", "docs/licenses/**", "THIRD_PARTY_NOTICES.md"],
    });
  });

  it("skips docs-only pushes but deploys every file the build ships", () => {
    // Every repo file under docs/ or at the root that the licence bundle reads into dist/.
    const script = readFileSync("scripts/generate-license-bundle.mjs", "utf8");
    const shippedInputs = [...script.matchAll(/join\(repoRoot, ((?:"[^"]+",? ?)+)\)/g)].map((m) =>
      [...m[1]!.matchAll(/"([^"]+)"/g)].map((part) => part[1]).join("/"),
    );
    expect(shippedInputs).toEqual(
      expect.arrayContaining(["THIRD_PARTY_NOTICES.md", "docs/licenses/PDFIUM_THIRD_PARTY_NOTICES.txt"]),
    );
    for (const file of shippedInputs) expect(deploys(file), file).toBe(true);
    for (const file of ["src/app/App.ts", "package.json", ".github/workflows/deploy.yml"]) {
      expect(deploys(file), file).toBe(true);
    }
    for (const file of ["docs/design/RECOVERY.md", "autodoc/AGENT_INDEX.md", "README.md", "CHANGELOG.md"]) {
      expect(deploys(file), file).toBe(false);
    }
  });

  it("keeps the manual dispatch with a boolean dry_run that defaults to off", () => {
    expect(Object.keys(workflow.on.workflow_dispatch?.inputs ?? {})).toEqual(["dry_run"]);
    expect(workflow.on.workflow_dispatch?.inputs?.dry_run).toMatchObject({
      type: "boolean",
      default: false,
      required: false,
    });
  });

  it("uploads only from main, through the production environment", () => {
    expect(liveJob().if).toBe("${{ !inputs.dry_run && github.ref == 'refs/heads/main' }}");
  });

  it("never runs two promotions at once or cancels an upload", () => {
    expect(workflow.concurrency).toEqual({ group: "pages-direct-upload", "cancel-in-progress": false });
  });

  it("uploads only while this commit is still main's head", () => {
    const guard = step(/still main's head/);
    expect(guard.step.id).toBe("current");
    expect(guard.step.run).toContain('gh api "repos/$REPO/commits/main" --jq .sha');
    expect(guard.step.run).toContain('if [ "$head" = "$GITHUB_SHA" ]');
    const gated = "${{ steps.current.outputs.latest == 'true' }}";
    const upload = step(/^Upload tested dist/);
    const confirm = step(/^Confirm Cloudflare recorded/);
    expect(upload.step.if).toBe(gated);
    expect(confirm.step.if).toBe(gated);
    expect(guard.index).toBe(upload.index - 1);
    // Every step that can reach Cloudflare with the token runs after the guard and behind it.
    for (const s of (liveJob().steps ?? []).slice(guard.index + 1)) {
      if (s.run?.includes("wrangler")) expect(s.if, s.name).toBe(gated);
    }
  });
});
