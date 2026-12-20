#!/usr/bin/env bash
# Deploy freshness check (.github/workflows/deploy.yml, live job).
# Usage: deploy-is-head.sh <main-head-sha> <this-run-sha>
#
# Uploads only while this run's commit is still main's head: the concurrency queue does not
# guarantee order and an old run can be re-run, so an older build must never replace a newer
# one. Writes latest=true|false to $GITHUB_OUTPUT. An empty or malformed SHA (a failed lookup)
# exits 1 with no verdict, so the job fails and nothing is uploaded.
set -euo pipefail

head="${1:-}"
sha="${2:-}"
full='^[0-9a-f]{40}$'

if [[ ! "$head" =~ $full ]]; then
  echo "::error::Could not read main's head (got '${head}'), so nothing is uploaded."
  exit 1
fi
if [[ ! "$sha" =~ $full ]]; then
  echo "::error::This run's commit is not a full SHA (got '${sha}'), so nothing is uploaded."
  exit 1
fi
: "${GITHUB_OUTPUT:?GITHUB_OUTPUT must be set}"

if [[ "$head" == "$sha" ]]; then
  echo "latest=true" >> "$GITHUB_OUTPUT"
  echo "$sha is main's head; uploading."
else
  echo "latest=false" >> "$GITHUB_OUTPUT"
  echo "::notice::Not uploading $sha: main is now at $head, whose own run deploys it."
fi
