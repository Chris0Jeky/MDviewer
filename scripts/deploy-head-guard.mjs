#!/usr/bin/env node
// Deploy head guard (.github/workflows/deploy.yml, live job): upload only while this run's
// commit is still main's head. The concurrency queue does not guarantee order and an old run
// can be re-run, so an older build must never replace a newer one on the live site.
//
// Writes `latest=true|false` to $GITHUB_OUTPUT. If main's head cannot be read, it exits 1:
// the job fails visibly and nothing is uploaded.
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const SHA = /^[0-9a-f]{40}$/;

/** Whether `sha` may upload, given main's current `head`. */
export function decide(sha, head) {
  if (!SHA.test(sha)) throw new Error(`not a full commit SHA: ${JSON.stringify(sha)}`);
  if (!SHA.test(head)) throw new Error(`main's head is not a full commit SHA: ${JSON.stringify(head)}`);
  if (head === sha) return { latest: true, message: `${sha} is main's head; uploading.` };
  return { latest: false, message: `Not uploading ${sha}: main is now at ${head}, whose own run deploys it.` };
}

/** Reads main's head through the GitHub CLI (GH_TOKEN from the workflow). */
function mainHead(repo) {
  return execFileSync("gh", ["api", `repos/${repo}/commits/main`, "--jq", ".sha"], { encoding: "utf8" }).trim();
}

function run() {
  const { GITHUB_SHA: sha = "", REPO: repo = "", GITHUB_OUTPUT: output = "" } = process.env;
  if (!repo || !output) throw new Error("REPO and GITHUB_OUTPUT must be set");
  let head;
  try {
    head = mainHead(repo);
  } catch (error) {
    throw new Error(`could not read main's head, so nothing is uploaded: ${error.message}`);
  }
  const verdict = decide(sha, head);
  appendFileSync(output, `latest=${verdict.latest}\n`);
  console.log(verdict.latest ? verdict.message : `::notice::${verdict.message}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    run();
  } catch (error) {
    console.log(`::error::Deploy head guard: ${error.message}`);
    process.exit(1);
  }
}
