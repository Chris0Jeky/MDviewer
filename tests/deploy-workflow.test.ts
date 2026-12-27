// @vitest-environment node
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
  env?: Record<string, string>;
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
    push?: Record<string, unknown>;
    workflow_dispatch?: { inputs?: Record<string, Record<string, unknown>> };
  };
  concurrency: { group: string; "cancel-in-progress": boolean };
  jobs: Record<string, Job>;
};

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
  it("is triggered by every push to main and by manual dispatch only (no tags, paths, PRs or schedules)", () => {
    expect(Object.keys(workflow.on).sort()).toEqual(["push", "workflow_dispatch"]);
    // No path filter: a filtered docs push could supersede an app build that then never uploads.
    expect(workflow.on.push).toEqual({ branches: ["main"] });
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
    // The check's behaviour is tested by running it: tests/deploy-is-head.test.ts.
    expect(guard.step.run).toBe(
      'head="$(gh api "repos/$REPO/commits/main" --jq .sha)" || head=""\n' +
        'bash scripts/deploy-is-head.sh "$head" "$GITHUB_SHA"\n',
    );
    expect(guard.step.env).toEqual({ GH_TOKEN: "${{ github.token }}", REPO: "${{ github.repository }}" });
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
