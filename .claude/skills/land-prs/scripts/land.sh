#!/bin/sh
# usage: sh land.sh <pr> <verified-head-sha>
set -eu
pr=$1; head=$2
cd "$(git rev-parse --show-toplevel)"
[ "$(git branch --show-current)" = main ] || { echo "run from a checkout on main"; exit 1; }
checks=$(gh pr checks "$pr" 2>/dev/null || true)
echo "$checks" | cut -f1,2
# The macos job runs only on push to main, so a PR reports it as skipping.
if echo "$checks" | awk -F'\t' '$2 != "pass" && !($1 == "macos" && $2 == "skipping") {bad=1} END {exit !bad}'; then
  echo "$pr: not all checks pass"; exit 1
fi
git fetch -q origin "refs/pull/$pr/head"
[ "$(git rev-parse FETCH_HEAD)" = "$head" ] || { echo "$pr: head is $(git rev-parse FETCH_HEAD), not the verified $head"; exit 1; }
gh pr merge "$pr" --squash --match-head-commit "$head"
set -- $(gh pr view "$pr" --json state,baseRefName,mergeCommit -q '"\(.state) \(.baseRefName) \(.mergeCommit.oid)"' 2>/dev/null)
[ "$1" = MERGED ] && [ "$2" = main ] || { echo "$pr: not merged into main ($*)"; exit 1; }
merge=$3
git pull --ff-only -q
git merge-base --is-ancestor "$merge" origin/main || { echo "$pr: $merge is not in origin/main"; exit 1; }
echo "in main: $merge"
[ "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)" ] || { echo "$pr: local main is not origin/main"; exit 1; }
echo "local main == origin/main"
git diff --quiet "$head" "$merge" || { echo "$pr: merged content differs from the verified head"; exit 1; }
echo "content == verified head"
